import { describe, expect, it } from "vitest";
import { detectFormat, parseBicep, parseNetworkText, parseTerraform, toBicep, toTerraform, validate, type Topology } from "../src/index";
import { hubAndSpoke, withSpokeRouting } from "./fixtures";

/** A topology with ids replaced by names, and without what a template can't carry. */
export function canonical(t: Topology) {
  const vnet = (id: string) => t.vnets.find((v) => v.id === id)?.name;
  const subnet = (id: string | undefined) => {
    for (const v of t.vnets) for (const s of v.subnets) if (s.id === id) return `${v.name}/${s.name}`;
    return undefined;
  };
  const nsg = (id?: string) => t.nsgs.find((n) => n.id === id)?.name;
  const rt = (id?: string) => t.routeTables.find((r) => r.id === id)?.name;
  return {
    vnets: t.vnets.map((v) => ({ ...v, id: undefined, subnets: v.subnets.map((s) => ({ ...s, id: undefined, nsgId: nsg(s.nsgId), routeTableId: rt(s.routeTableId), privateEndpointNetworkPolicies: s.privateEndpointNetworkPolicies === "Disabled" ? undefined : s.privateEndpointNetworkPolicies, defaultOutboundAccess: s.defaultOutboundAccess || undefined })) })),
    peerings: t.peerings.map((p) => ({ ...p, id: undefined, localVnetId: vnet(p.localVnetId), remoteVnetId: vnet(p.remoteVnetId), allowVirtualNetworkAccess: p.allowVirtualNetworkAccess === false ? false : undefined, allowForwardedTraffic: p.allowForwardedTraffic || undefined })),
    nsgs: t.nsgs.map((n) => ({ ...n, id: undefined, rules: n.rules.map((r) => ({ ...r, sourcePorts: r.sourcePorts === "*" ? undefined : r.sourcePorts, destinationPorts: r.destinationPorts.replace(/\s+/g, "") })) })),
    routeTables: t.routeTables.map((r) => ({ ...r, id: undefined, disableBgpRoutePropagation: r.disableBgpRoutePropagation || undefined })),
    vms: t.vms.map((v) => ({ name: v.name, os: v.os ?? "Linux", subnet: subnet(v.subnetId), privateIp: v.privateIp, nicNsg: nsg(v.nicNsgId), nicDns: v.nicDnsServers?.length ? v.nicDnsServers : undefined, fwd: v.ipForwarding || undefined })),
    firewalls: (t.firewalls ?? []).map((f) => ({ name: f.name, subnet: subnet(f.subnetId), policy: t.firewallPolicies?.find((p) => p.id === f.policyId)?.name })),
    policies: (t.firewallPolicies ?? []).map((p) => ({ ...p, id: undefined, dnsSettings: p.dnsSettings?.enableProxy || p.dnsSettings?.servers?.length ? { enableProxy: p.dnsSettings.enableProxy || undefined, servers: p.dnsSettings.servers?.length ? p.dnsSettings.servers : undefined } : undefined,
      ruleCollectionGroups: [...p.ruleCollectionGroups].sort((a, b) => a.priority - b.priority).map((g) => ({ ...g, collections: g.collections.map((c) => (c.kind === "Dnat" ? { ...c, rules: c.rules.map((r) => ({ ...r, destinationAddress: "pip" })) } : c)) })) })),
    zones: (t.privateDnsZones ?? []).map((z) => ({ ...z, id: undefined, records: z.records.map((r) => ({ ...r, ttl: r.ttl ?? 3600 })), links: z.links.map((l) => ({ ...l, vnetId: vnet(l.vnetId), registrationEnabled: l.registrationEnabled || undefined, resolutionPolicy: l.resolutionPolicy === "NxDomainRedirect" ? l.resolutionPolicy : undefined })) })),
    storage: (t.storageAccounts ?? []).map((s) => ({ name: s.name, pna: s.publicNetworkAccess === "Disabled" ? "Disabled" : undefined })),
    pes: (t.privateEndpoints ?? []).map((p) => ({ name: p.name, subnet: subnet(p.subnetId), ip: p.privateIp, st: t.storageAccounts?.find((s) => s.id === p.storageAccountId)?.name, zones: (p.privateDnsZoneIds ?? []).map((id) => t.privateDnsZones?.find((z) => z.id === id)?.name) })),
  };
}

const strip = (x: unknown) => JSON.parse(JSON.stringify(x));

/** A bit of everything: NSGs on subnet and NIC, UDRs, a firewall with DNAT/network/app rules, DNS, a private endpoint. */
export function rich(): Topology {
  const t = withSpokeRouting(hubAndSpoke());
  t.nsgs.push({ id: "n1", name: "nsg-app", rules: [
    { name: "allow-web", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.1.0.0/16", destination: "*", destinationPorts: "80,443" },
    { name: "deny-rest", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "10.0.0.0/8,192.168.0.0/16", destination: "VirtualNetwork", destinationPorts: "*", sourcePorts: "1024-65535" },
    { name: "dns-out", priority: 200, direction: "Outbound", access: "Allow", protocol: "Udp", source: "*", destination: "AzurePlatformDNS", destinationPorts: "53" },
  ] });
  t.vnets[2].subnets[0].nsgId = "n1";
  t.vms[2].nicNsgId = "n1";
  t.vms[1].nicDnsServers = ["10.0.1.4"];
  t.vms[1].os = "Windows";
  t.vnets[1].dnsServers = ["10.0.1.4", "168.63.129.16"];
  t.vnets[0].subnets.push({ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.250.0/26" }, { id: "pe", name: "snet-pe", prefix: "10.0.2.0/24", privateEndpointNetworkPolicies: "Enabled", defaultOutboundAccess: false });
  t.routeTables[0].disableBgpRoutePropagation = true;
  t.routeTables[0].routes.push({ name: "blackhole", prefix: "192.168.0.0/16", nextHopType: "None" });
  t.peerings[0].allowVirtualNetworkAccess = false;
  t.firewallPolicies = [{ id: "p", name: "afwp-hub", dnsSettings: { enableProxy: true, servers: ["10.0.1.4"] }, ruleCollectionGroups: [
    { name: "DefaultNetworkRuleCollectionGroup", priority: 200, collections: [
      { kind: "Network", name: "net", priority: 100, action: "Allow", rules: [
        { name: "icmp", protocols: ["Icmp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: ["10.2.0.0/16"], destinationPorts: ["*"] },
        { name: "sftp", protocols: ["Tcp"], sourceAddresses: ["*"], destinationAddresses: [], destinationFqdns: ["sftp.files.packetwalk.lab"], destinationPorts: ["22"] },
      ] },
    ] },
    { name: "DefaultDnatRuleCollectionGroup", priority: 100, collections: [
      { kind: "Dnat", name: "dnat", priority: 100, rules: [{ name: "rdp", sourceAddresses: ["*"], protocols: ["Tcp"], destinationAddress: "203.0.113.10", destinationPort: 3389, translatedAddress: "10.1.1.4", translatedPort: 3389 }] },
    ] },
    { name: "DefaultApplicationRuleCollectionGroup", priority: 300, collections: [
      { kind: "Application", name: "web", priority: 100, action: "Deny", rules: [{ name: "bad", sourceAddresses: ["*"], protocols: [{ type: "Https", port: 443 }, { type: "Http", port: 80 }], targetFqdns: ["*.example.com"] }] },
    ] },
  ] }];
  t.firewalls = [{ id: "f", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.10", policyId: "p" }];
  t.storageAccounts = [{ id: "st", name: "stpacketwalk", publicNetworkAccess: "Disabled" }, { id: "st2", name: "stopen" }];
  t.privateDnsZones = [
    { id: "z", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "hub", vnetId: "hub", resolutionPolicy: "NxDomainRedirect" }] },
    { id: "z2", name: "packetwalk.lab", records: [{ name: "sftp.files", type: "A", values: ["10.2.1.5", "10.2.1.6"], ttl: 300 }, { name: "www", type: "CNAME", values: ["web01.packetwalk.lab"] }, { name: "*", type: "A", values: ["10.0.1.4"] }, { name: "@", type: "A", values: ["10.0.1.5"] }],
      links: [{ name: "spoke1", vnetId: "spoke1", registrationEnabled: true }] },
  ];
  t.privateEndpoints = [{ id: "pe1", name: "pe-stpacketwalk-blob", subnetId: "pe", privateIp: "10.0.2.4", storageAccountId: "st", subresource: "blob", privateDnsZoneIds: ["z"] }];
  return t;
}

describe("Bicep import", () => {
  it("round-trips our own export", () => {
    for (const t of [hubAndSpoke(), withSpokeRouting(hubAndSpoke()), rich()]) {
      const r = parseBicep(toBicep(t));
      expect(r.errors).toEqual([]);
      expect(strip(canonical(r.topology))).toEqual(strip(canonical(t)));
      expect(validate(r.topology).filter((i) => i.severity === "error")).toEqual([]);
    }
  });

  it("gives DNAT rules the firewall's simulated public IP", () => {
    const r = parseBicep(toBicep(rich()));
    const fw = r.topology.firewalls![0];
    expect(fw.publicIp).toMatch(/^203\.0\.113\./);
    const dnat = r.topology.firewallPolicies![0].ruleCollectionGroups.flatMap((g) => g.collections).find((c) => c.kind === "Dnat");
    expect(dnat?.kind === "Dnat" && dnat.rules[0].destinationAddress).toBe(fw.publicIp);
  });

  it("notes what a template can't carry", () => {
    const r = parseBicep(toBicep(rich()));
    expect(r.notes.join("\n")).toMatch(/listening ports/);
    expect(r.notes.join("\n")).toMatch(/simulated ones: afw-hub 203\.0\.113\.10/);
  });

  it("reads hand-written Bicep: params, vars, interpolation, child resources, one-line objects", () => {
    const src = `
targetScope = 'resourceGroup'
@description('Prefix for names')
param prefix string = 'lab'
param location string = resourceGroup().location
var hubSpace = '10.10.0.0/16'

/* The hub */
resource hub 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '\${prefix}-hub'
  location: location
  properties: {
    addressSpace: { addressPrefixes: [ hubSpace ] }
  }
}

resource web 'Microsoft.Network/virtualNetworks/subnets@2024-05-01' = {
  parent: hub
  name: 'snet-web'
  properties: { addressPrefix: '10.10.1.0/24', networkSecurityGroup: { id: nsg.id } }
}

resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: 'nsg-web'
  location: location
}

resource ssh 'Microsoft.Network/networkSecurityGroups/securityRules@2024-05-01' = {
  parent: nsg
  name: 'allow-ssh'
  properties: {
    priority: 100
    direction: 'Inbound'
    access: 'Allow'
    protocol: 'Tcp'
    sourceAddressPrefix: 'VirtualNetwork'
    sourcePortRange: '*'
    destinationAddressPrefix: '*'
    destinationPortRange: '22'
  }
}

resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: 'web01-nic'
  location: location
  properties: {
    ipConfigurations: [
      {
        name: 'ipconfig1'
        properties: {
          subnet: { id: web.id }
          privateIPAllocationMethod: 'Dynamic'
        }
      }
    ]
  }
}

resource vm 'Microsoft.Compute/virtualMachines@2024-07-01' = {
  name: 'web01'
  location: location
  properties: {
    osProfile: { computerName: 'web01', adminUsername: 'x', windowsConfiguration: {} }
    networkProfile: { networkInterfaces: [ { id: nic.id } ] }
  }
}

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'law'
  location: location
}

output hubId string = hub.id
`;
    expect(detectFormat(src)).toBe("bicep");
    const r = parseBicep(src);
    expect(r.errors).toEqual([]);
    const t = r.topology;
    expect(t.vnets[0]).toMatchObject({ name: "lab-hub", addressSpaces: ["10.10.0.0/16"] });
    expect(t.vnets[0].subnets[0]).toMatchObject({ name: "snet-web", prefix: "10.10.1.0/24", nsgId: t.nsgs[0].id });
    expect(t.nsgs[0].rules[0]).toMatchObject({ name: "allow-ssh", source: "VirtualNetwork", destinationPorts: "22" });
    expect(t.vms[0]).toMatchObject({ name: "web01", os: "Windows", privateIp: "10.10.1.4" });
    expect(r.notes.some((n) => n.includes("Microsoft.OperationalInsights/workspaces"))).toBe(true);
  });

  it("reports syntax and reference errors with line numbers", () => {
    expect(parseBicep("resource v 'Microsoft.Network/virtualNetworks@2024-05-01' = {\n  name: 'x'\n").errors[0]).toMatchObject({ line: 1, message: expect.stringMatching(/Missing "}"/) });
    const bad = parseBicep(`resource v 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'v'
  properties: {
    addressSpace: { addressPrefixes: [ '10.0.0.0/16' ] }
    subnets: [ { name: 's', properties: { addressPrefix: '10.0.0.0/24', routeTable: { id: missing.id } } } ]
  }
}`);
    expect(bad.errors[0]).toMatchObject({ line: 5, message: expect.stringMatching(/"missing", which isn't declared/) });
    const loop = parseBicep("resource v 'Microsoft.Network/virtualNetworks@2024-05-01' = [for i in range(0, 2): {\n  name: 'v'\n}]\n");
    expect(loop.errors[0].message).toMatch(/loops/);
  });

  it("detects quick-build text and keeps it working", () => {
    expect(detectFormat("vnet hub 10.0.0.0/16")).toBe("quick-build");
    const r = parseNetworkText("vnet hub 10.0.0.0/16\nsubnet hub/a 10.0.1.0/24\nvm hub/a x");
    expect(r.format).toBe("quick-build");
    expect(r.errors).toEqual([]);
    expect(r.topology.vms[0].privateIp).toBe("10.0.1.4");
  });
});

describe("Terraform import", () => {
  it("round-trips our own export", () => {
    for (const t of [hubAndSpoke(), withSpokeRouting(hubAndSpoke()), rich()]) {
      const text = toTerraform(t);
      expect(detectFormat(text)).toBe("terraform");
      const r = parseTerraform(text);
      expect(r.errors).toEqual([]);
      expect(strip(canonical(r.topology))).toEqual(strip(canonical(t)));
      expect(validate(r.topology).filter((i) => i.severity === "error")).toEqual([]);
    }
  });

  it("gives DNAT rules the firewall's simulated public IP and notes the rest", () => {
    const r = parseTerraform(toTerraform(rich()));
    const fw = r.topology.firewalls![0];
    const dnat = r.topology.firewallPolicies![0].ruleCollectionGroups.flatMap((g) => g.collections).find((c) => c.kind === "Dnat");
    expect(dnat?.kind === "Dnat" && dnat.rules[0].destinationAddress).toBe(fw.publicIp);
    expect(r.notes.join("\n")).toMatch(/guest settings/);
  });

  it("reads hand-written azurerm: variables, locals, interpolation, inline subnets, separate rules, provider defaults", () => {
    const src = `
variable "prefix" {
  type    = string
  default = "lab"
}
locals {
  hub_space = "10.20.0.0/16"
}
resource "azurerm_resource_group" "rg" {
  name     = "rg-\${var.prefix}"
  location = "uksouth"
}
resource "azurerm_network_security_group" "web" {
  name                = "nsg-web"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
}
resource "azurerm_network_security_rule" "ssh" {
  name                        = "allow-ssh"
  priority                    = 100
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = "22"
  source_address_prefix       = "VirtualNetwork"
  destination_address_prefix  = "*"
  resource_group_name         = azurerm_resource_group.rg.name
  network_security_group_name = azurerm_network_security_group.web.name
}
/* hub with an inline subnet */
resource "azurerm_virtual_network" "hub" {
  name                = "\${var.prefix}-hub"
  address_space       = [local.hub_space]
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  subnet {
    name             = "snet-inline"
    address_prefixes = ["10.20.9.0/24"]
    security_group   = azurerm_network_security_group.web.id
  }
}
resource "azurerm_subnet" "web" {
  name                 = "snet-web"
  resource_group_name  = azurerm_resource_group.rg.name
  virtual_network_name = azurerm_virtual_network.hub.name
  address_prefixes     = ["10.20.1.0/24"]
}
resource "azurerm_network_interface" "web01" {
  name                = "web01-nic"
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  ip_configuration {
    name                          = "internal"
    subnet_id                     = azurerm_subnet.web.id
    private_ip_address_allocation = "Dynamic"
  }
}
resource "azurerm_windows_virtual_machine" "web01" {
  name                  = "web01"
  resource_group_name   = azurerm_resource_group.rg.name
  location              = azurerm_resource_group.rg.location
  size                  = "Standard_B2s"
  admin_username        = "x"
  admin_password        = "y"
  network_interface_ids = [azurerm_network_interface.web01.id]
  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Standard_LRS"
  }
}
resource "azurerm_log_analytics_workspace" "law" {
  name = "law"
}
output "hub_id" {
  value = azurerm_virtual_network.hub.id
}
`;
    expect(detectFormat(src)).toBe("terraform");
    const r = parseTerraform(src);
    expect(r.errors).toEqual([]);
    const t = r.topology;
    expect(t.vnets[0]).toMatchObject({ name: "lab-hub", addressSpaces: ["10.20.0.0/16"] });
    expect(t.vnets[0].subnets.map((s) => s.name)).toEqual(["snet-inline", "snet-web"]);
    expect(t.vnets[0].subnets[0].nsgId).toBe(t.nsgs[0].id);
    // azurerm_subnet default_outbound_access_enabled defaults to true.
    expect(t.vnets[0].subnets[1].defaultOutboundAccess).toBe(true);
    expect(t.nsgs[0].rules[0]).toMatchObject({ name: "allow-ssh", source: "VirtualNetwork", destinationPorts: "22" });
    expect(t.vms[0]).toMatchObject({ name: "web01", os: "Windows", privateIp: "10.20.1.4" });
    expect(r.notes.some((n) => n.includes("azurerm_log_analytics_workspace.law"))).toBe(true);
  });

  it("reports errors with line numbers", () => {
    expect(parseTerraform('resource "azurerm_virtual_network" "v" {\n  name = "v"\n').errors[0].message).toMatch(/Missing "}"/);
    const bad = parseTerraform(`resource "azurerm_subnet" "s" {
  name                 = "s"
  virtual_network_name = azurerm_virtual_network.nope.name
  address_prefixes     = ["10.0.0.0/24"]
}`);
    expect(bad.errors[0]).toMatchObject({ line: 3, message: expect.stringMatching(/azurerm_virtual_network.nope, which isn't declared/) });
    const counted = parseTerraform(`resource "azurerm_virtual_network" "v" {
  count         = 2
  name          = "v"
  address_space = ["10.0.0.0/16"]
}`);
    expect(counted.errors[0].message).toMatch(/count and for_each/);
  });
});
