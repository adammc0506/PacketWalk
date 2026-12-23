import { describe, expect, it } from "vitest";
import {
  azurermType, completeModeDeletes, connectionStatus, defaultDirectory, deployTemplate, exportedRoleAssignments, parseBicep, parseQuickBuild, parseTerraform, resourceScopeByName,
  terraformPlan, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology,
} from "../src/index";
import { vpnNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const ping = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: t.vms.find((v) => v.name === from)!.id, destinationIp: to, protocol: "Icmp" });

/** VPN resources by name, so different importers compare equal. */
function shape(t: Topology) {
  const vn = (id: string) => t.vnets.find((v) => v.id === id)?.name ?? id;
  return {
    gateways: (t.vpnGateways ?? []).map((g) => ({ name: g.name, vnet: vn(g.vnetId), sku: g.sku, aa: !!g.activeActive, bgp: !!g.enableBgp, asn: g.asn ?? 65515, ips: g.publicIps })),
    lngs: (t.localNetworkGateways ?? []).map((l) => ({ name: l.name, ip: l.gatewayIp, prefixes: l.addressPrefixes, bgp: l.bgp })),
    conns: (t.vpnConnections ?? []).map((c) => ({ name: c.name, gw: t.vpnGateways!.find((g) => g.id === c.vpnGatewayId)!.name, lng: t.localNetworkGateways!.find((l) => l.id === c.localNetworkGatewayId)!.name, key: c.sharedKey, bgp: !!c.enableBgp })),
    transit: t.peerings.filter((p) => p.allowGatewayTransit || p.useRemoteGateways).map((p) => `${vn(p.localVnetId)}->${vn(p.remoteVnetId)}`).sort(),
  };
}

/** vpnNet with BGP on both sides (different ASNs). */
function bgpNet(): Topology {
  const t = vpnNet();
  t.vpnGateways![0].enableBgp = true; t.vpnGateways![0].asn = 65010;
  t.vpnGateways![1].enableBgp = true; t.vpnGateways![1].asn = 65020;
  t.localNetworkGateways![0].bgp = { asn: 65020, peerIp: "192.168.255.30" };
  t.localNetworkGateways![1].bgp = { asn: 65010, peerIp: "10.0.255.30" };
  t.vpnConnections!.forEach((c) => { c.enableBgp = true; });
  return t;
}

describe("VPN gateway export", () => {
  it("writes Bicep gateways, local network gateways and connections, with a secure key parameter", () => {
    const b = toBicep(bgpNet());
    expect(b).not.toMatch(/Not exported/);
    expect(b).toMatch(/resource pip_vgw_hub_pip1 'Microsoft\.Network\/publicIPAddresses@2024-05-01' = \{\n\s+name: 'vgw-hub-pip1'\n\s+location: location\n\s+sku: \{ name: 'Standard' \}\n\s+zones: \[ '1', '2', '3' \]/);
    expect(b).toMatch(/resource vgw_hub 'Microsoft\.Network\/virtualNetworkGateways@2024-05-01' = \{\n\s+name: 'vgw-hub'\n\s+location: location\n\s+properties: \{\n\s+gatewayType: 'Vpn'\n\s+vpnType: 'RouteBased'\n\s+sku: \{ name: 'VpnGw1AZ', tier: 'VpnGw1AZ' \}\n\s+activeActive: false\n\s+enableBgp: true\n\s+bgpSettings: \{ asn: 65010 \}/);
    expect(b).toMatch(/name: 'vnetGatewayConfig1'\n\s+properties: \{\n\s+privateIPAllocationMethod: 'Dynamic'\n\s+subnet: \{ id: resourceId\('Microsoft\.Network\/virtualNetworks\/subnets', vnet_hub\.name, 'GatewaySubnet'\) \}\n\s+publicIPAddress: \{ id: pip_vgw_hub_pip1\.id \}/);
    expect(b).toMatch(/resource lgw_onprem 'Microsoft\.Network\/localNetworkGateways@2024-05-01' = \{[^}]*gatewayIpAddress: pip_vgw_onprem_pip1\.properties\.ipAddress\n\s+localNetworkAddressSpace: \{ addressPrefixes: \[ '192\.168\.0\.0\/16' \] \}\n\s+bgpSettings: \{ asn: 65020, bgpPeeringAddress: '192\.168\.255\.30' \}/);
    expect(b).toMatch(/@secure\(\)\n@description\('Pre-shared key for cn-hub-to-onprem, cn-onprem-to-hub[^\n]*\)\nparam vpnSharedKey string = 'PacketWalk123'/);
    expect(b).toMatch(/resource cn_hub_to_onprem 'Microsoft\.Network\/connections@2024-05-01' = \{\n\s+name: 'cn-hub-to-onprem'\n\s+location: location\n\s+properties: \{\n\s+connectionType: 'IPsec'\n\s+virtualNetworkGateway1: \{ id: vgw_hub\.id, properties: \{\} \}\n\s+localNetworkGateway2: \{ id: lgw_onprem\.id, properties: \{\} \}\n\s+sharedKey: vpnSharedKey\n\s+enableBgp: true/);
    // Gateway transit needs the gateway first.
    expect(b).toMatch(/name: 'hub-to-spoke1'\n\s+dependsOn: \[ vgw_hub \]/);
    expect(b).toMatch(/name: 'spoke1-to-hub'\n\s+dependsOn: \[ vgw_hub, peer_hub_to_spoke1 \]/);
  });

  it("active-active gets two IP configurations and public IPs; VpnGw4/5 are Generation2; different keys get their own parameters", () => {
    const t = vpnNet();
    t.vpnGateways![0].activeActive = true;
    t.vpnGateways![0].sku = "VpnGw4AZ";
    t.vpnGateways![0].publicIps = ["203.0.113.220", "203.0.113.221"];
    t.vpnGateways![1].publicIps = ["203.0.113.222"];
    t.localNetworkGateways![0].gatewayIp = "203.0.113.222";
    t.vpnConnections![1].sharedKey = "Other$Key1";
    const b = toBicep(t);
    expect(b).toMatch(/vpnGatewayGeneration: 'Generation2'\n\s+sku: \{ name: 'VpnGw4AZ', tier: 'VpnGw4AZ' \}\n\s+activeActive: true/);
    expect(b).toMatch(/name: 'vnetGatewayConfig2'[\s\S]*?publicIPAddress: \{ id: pip_vgw_hub_pip2\.id \}/);
    expect(b).toMatch(/param vpnSharedKey2 string = 'Other\$Key1'/);
    const tf = toTerraform(t);
    expect(tf).toMatch(/generation\s+= "Generation2"\n\s+active_active\s+= true/);
    expect(tf).toMatch(/variable "vpn_shared_key_2" \{[^}]*sensitive\s+= true\n\s+default\s+= "Other\$Key1"/);
    for (const res of [parseBicep(b), parseTerraform(tf)]) {
      expect(res.errors).toEqual([]);
      expect(shape(res.topology)).toEqual(shape(t));
    }
  });

  it("writes Terraform azurerm_virtual_network_gateway, local network gateway and connection", () => {
    const tf = toTerraform(bgpNet());
    expect(tf).toMatch(/resource "azurerm_public_ip" "pip_vgw_hub_pip1" \{[^}]*zones\s+= \["1", "2", "3"\]/);
    expect(tf).toMatch(/resource "azurerm_virtual_network_gateway" "vgw_hub" \{[^]*?type\s+= "Vpn"\n\s+vpn_type\s+= "RouteBased"\n\s+sku\s+= "VpnGw1AZ"\n\s+active_active\s+= false\n\s+bgp_enabled\s+= true\n\n\s+bgp_settings \{\n\s+asn = 65010\n\s+\}\n\n\s+ip_configuration \{\n\s+name\s+= "vnetGatewayConfig1"\n\s+public_ip_address_id\s+= azurerm_public_ip\.pip_vgw_hub_pip1\.id\n\s+private_ip_address_allocation = "Dynamic"\n\s+subnet_id\s+= azurerm_subnet\.snet_vnet_hub_GatewaySubnet\.id/);
    expect(tf).toMatch(/resource "azurerm_local_network_gateway" "lgw_onprem" \{[^]*?gateway_address\s+= azurerm_public_ip\.pip_vgw_onprem_pip1\.ip_address\n\s+address_space\s+= \["192\.168\.0\.0\/16"\]\n\n\s+bgp_settings \{\n\s+asn\s+= 65020\n\s+bgp_peering_address = "192\.168\.255\.30"/);
    expect(tf).toMatch(/resource "azurerm_virtual_network_gateway_connection" "cn_hub_to_onprem" \{[^}]*type\s+= "IPsec"\n\s+virtual_network_gateway_id = azurerm_virtual_network_gateway\.vgw_hub\.id\n\s+local_network_gateway_id\s+= azurerm_local_network_gateway\.lgw_onprem\.id\n\s+shared_key\s+= var\.vpn_shared_key\n\s+bgp_enabled\s+= true/);
    expect(tf).toMatch(/"peer_spoke1_to_hub" \{[^}]*depends_on = \[azurerm_virtual_network_gateway\.vgw_hub, azurerm_virtual_network_peering\.peer_hub_to_spoke1\]/);
  });

  it("a local network gateway for a real on-premises device keeps its literal address", () => {
    const t = vpnNet();
    t.localNetworkGateways![0].gatewayIp = "198.51.100.7";
    expect(toBicep(t)).toMatch(/gatewayIpAddress: '198\.51\.100\.7'/);
    expect(toTerraform(t)).toMatch(/gateway_address\s+= "198\.51\.100\.7"/);
  });

  it("exports role assignments on gateways, local network gateways and connections", () => {
    const t = vpnNet();
    const d = defaultDirectory();
    const role = d.roleAssignments[0].roleDefinitionId;
    d.roleAssignments.push(
      { id: "ra-a", principalId: d.users[1].id, roleDefinitionId: role, scope: resourceScopeByName("vpngateways", "vgw-hub") },
      { id: "ra-b", principalId: d.users[1].id, roleDefinitionId: role, scope: resourceScopeByName("localgateways", "lgw-onprem") },
      { id: "ra-c", principalId: d.users[1].id, roleDefinitionId: role, scope: resourceScopeByName("connections", "cn-hub-to-onprem") },
    );
    t.directory = d;
    const { skipped } = exportedRoleAssignments(t);
    expect(skipped.join("\n")).not.toMatch(/vgw-hub|lgw-onprem|cn-hub/);
    const tf = toTerraform(t);
    expect(tf).toMatch(/scope\s+= azurerm_virtual_network_gateway\.vgw_hub\.id/);
    expect(tf).toMatch(/scope\s+= azurerm_local_network_gateway\.lgw_onprem\.id/);
    expect(tf).toMatch(/scope\s+= azurerm_virtual_network_gateway_connection\.cn_hub_to_onprem\.id/);
    const b = toBicep(t);
    expect(b).toMatch(/scope: vgw_hub\n/);
    expect(b).toMatch(/scope: cn_hub_to_onprem\n/);
  });
});

describe("VPN gateway import", () => {
  it("round-trips through Bicep, Terraform and quick-build, and the tunnel still works", () => {
    for (const t of [vpnNet(), bgpNet()]) {
      const want = shape(t);
      for (const [label, res] of [["bicep", parseBicep(toBicep(t))], ["terraform", parseTerraform(toTerraform(t))], ["quick-build", parseQuickBuild(toQuickBuild(t))]] as const) {
        expect(res.errors, label).toEqual([]);
        expect(errors(res.topology), label).toEqual([]);
        expect(shape(res.topology), label).toEqual(want);
        for (const c of res.topology.vpnConnections!) expect(connectionStatus(res.topology, c).state, label).toBe("Connected");
        expect(ping(res.topology, "vm-spoke1", "192.168.1.4").ok, label).toBe(true);
      }
    }
  });

  it("quick-build statements: defaults, gateway names as addresses, and errors", () => {
    const ok = parseQuickBuild([
      "vnet hub 10.0.0.0/16", "subnet hub/GatewaySubnet 10.0.255.0/27",
      "vnet branch 192.168.0.0/16", "subnet branch/GatewaySubnet 192.168.255.0/27",
      "vpngw vgw-hub hub activeactive bgp asn 65010", "vpngw vgw-branch branch sku VpnGw2AZ",
      "lgw lgw-branch vgw-branch prefixes 192.168.0.0/16", "lgw lgw-hub 203.0.113.220 bgp 65010@10.0.255.4",
      "s2s cn-a vgw-hub lgw-branch key Abc123 bgp", "s2s cn-b vgw-branch lgw-hub key Abc123",
    ].join("\n"));
    expect(ok.errors).toEqual([]);
    const [hub, branch] = ok.topology.vpnGateways!;
    expect(hub).toMatchObject({ sku: "VpnGw1AZ", activeActive: true, enableBgp: true, asn: 65010, publicIps: ["203.0.113.220", "203.0.113.221"] });
    expect(branch).toMatchObject({ sku: "VpnGw2AZ", publicIps: ["203.0.113.222"] });
    expect(ok.topology.localNetworkGateways![0].gatewayIp).toBe("203.0.113.222");
    expect(ok.topology.localNetworkGateways![1].bgp).toEqual({ asn: 65010, peerIp: "10.0.255.4" });
    expect(ok.topology.vpnConnections!.map((c) => `${c.name} ${c.sharedKey} ${!!c.enableBgp}`)).toEqual(["cn-a Abc123 true", "cn-b Abc123 false"]);
    expect(toQuickBuild(ok.topology)).not.toMatch(/VPN gateway\(s\)|connection\(s\)/);

    const bad = parseQuickBuild(["vnet hub 10.0.0.0/16", "vpngw vgw hub", "lgw lgw nowhere", "s2s cn vgw lgw key x"].join("\n"));
    expect(bad.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/GatewaySubnet/),
      expect.stringMatching(/neither an IP nor a VPN gateway/),
      expect.stringMatching(/No VPN gateway called "vgw"/),
    ]);
  });

  it("reads hand-written Bicep and refuses what isn't simulated", () => {
    const res = parseBicep(`
param key string
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-hub'
  location: 'uksouth'
  properties: {
    addressSpace: { addressPrefixes: [ '10.0.0.0/16' ] }
    subnets: [ { name: 'GatewaySubnet', properties: { addressPrefix: '10.0.255.0/27' } } ]
  }
}
resource pip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'gw-pip'
  location: 'uksouth'
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static' }
}
resource gw 'Microsoft.Network/virtualNetworkGateways@2024-05-01' = {
  name: 'vgw'
  location: 'uksouth'
  properties: {
    sku: { name: 'VpnGw2AZ', tier: 'VpnGw2AZ' }
    ipConfigurations: [ { name: 'default', properties: { subnet: { id: '\${vnet.id}/subnets/GatewaySubnet' }, publicIPAddress: { id: pip.id } } } ]
  }
}
resource er 'Microsoft.Network/virtualNetworkGateways@2024-05-01' = {
  name: 'ergw'
  location: 'uksouth'
  properties: { gatewayType: 'ExpressRoute', sku: { name: 'ErGw1AZ' } }
}
resource lng 'Microsoft.Network/localNetworkGateways@2024-05-01' = {
  name: 'lgw-branch'
  location: 'uksouth'
  properties: { gatewayIpAddress: '198.51.100.7', localNetworkAddressSpace: { addressPrefixes: [ '192.168.0.0/16' ] } }
}
resource cn 'Microsoft.Network/connections@2024-05-01' = {
  name: 'cn-branch'
  location: 'uksouth'
  properties: { connectionType: 'IPsec', virtualNetworkGateway1: { id: gw.id }, localNetworkGateway2: { id: lng.id }, sharedKey: key }
}
resource v2v 'Microsoft.Network/connections@2024-05-01' = {
  name: 'cn-v2v'
  location: 'uksouth'
  properties: { connectionType: 'Vnet2Vnet', virtualNetworkGateway1: { id: gw.id }, sharedKey: 'x' }
}
`);
    expect(res.topology.vpnGateways!.map((g) => `${g.name} ${g.sku} ${g.publicIps.join(",")}`)).toEqual(["vgw VpnGw2AZ 203.0.113.220"]);
    expect(res.topology.localNetworkGateways![0].gatewayIp).toBe("198.51.100.7");
    const msgs = res.errors.map((e) => e.message).join("\n");
    expect(msgs).toMatch(/ergw: an ExpressRoute gateway needs an ipConfigurations entry/);
    expect(msgs).toMatch(/sharedKey comes from parameter key, which has no default value/);
    expect(msgs).toMatch(/Vnet2Vnet connections aren't simulated yet/);
  });

  it("Terraform accepts the deprecated enable_bgp spelling and refuses a key variable without a default", () => {
    const tf = toTerraform(bgpNet()).replace(/bgp_enabled(\s+)=/g, "enable_bgp $1=");
    const res = parseTerraform(tf);
    expect(res.errors).toEqual([]);
    expect(res.topology.vpnGateways!.every((g) => g.enableBgp)).toBe(true);
    expect(res.topology.vpnConnections!.every((c) => c.enableBgp)).toBe(true);
    const noDefault = parseTerraform(toTerraform(vpnNet()).replace(/\n\s+default\s+= "PacketWalk123"/, ""));
    expect(noDefault.errors.map((e) => e.message).join("\n")).toMatch(/shared_key comes from var\.vpn_shared_key, which has no default/);
  });
});

describe("VPN gateway deployments", () => {
  it("a pipeline redeploy of the exported template is a no-op and keeps the public IPs", () => {
    const t = bgpNet();
    for (const tpl of [parseBicep(toBicep(t)).topology, parseTerraform(toTerraform(t)).topology]) {
      const r = deployTemplate(t, tpl);
      expect(r.errors).toEqual([]);
      expect(r.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore")).toEqual([]);
      expect(r.after).toBe(t);
    }
  });

  it("a template with a different key is a Modify that brings the tunnel down", () => {
    const t = vpnNet();
    const tpl = parseBicep(toBicep(t).replace("param vpnSharedKey string = 'PacketWalk123'", "param vpnSharedKey string = 'PacketWalk123'\nparam otherKey string = 'Changed9'").replace(/(name: 'cn-onprem-to-hub'[\s\S]*?sharedKey: )vpnSharedKey/, "$1otherKey")).topology;
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    const ch = r.changes.find((c) => c.name === "cn-onprem-to-hub")!;
    expect(ch.change).toBe("Modify");
    expect(azurermType(ch)).toBe("azurerm_virtual_network_gateway_connection");
    expect(connectionStatus(r.after, r.after.vpnConnections![0]).state).toBe("NotConnected");
  });

  it("gateways keep the IPs Azure gave them, new ones get fresh simulated IPs, and local network gateways follow", () => {
    // In the current network Azure gave vgw-hub .221; the template's simulated IPs are .220 (hub) and .221 (on-premises).
    const t = vpnNet();
    t.vpnGateways = [{ ...t.vpnGateways![0], publicIps: ["203.0.113.221"] }];
    t.localNetworkGateways = [];
    t.vpnConnections = [];
    const r = deployTemplate(t, parseBicep(toBicep(vpnNet())).topology);
    expect(r.errors).toEqual([]);
    const ips = Object.fromEntries(r.after.vpnGateways!.map((g) => [g.name, g.publicIps[0]]));
    expect(ips).toEqual({ "vgw-hub": "203.0.113.221", "vgw-onprem": "203.0.113.220" });
    expect(Object.fromEntries(r.after.localNetworkGateways!.map((l) => [l.name, l.gatewayIp]))).toEqual({ "lgw-onprem": "203.0.113.220", "lgw-azure": "203.0.113.221" });
    for (const c of r.after.vpnConnections!) expect(connectionStatus(r.after, c).state).toBe("Connected");
  });

  it("refuses to delete GatewaySubnet while the gateway is in it", () => {
    const t = vpnNet();
    const tpl = parseBicep(toBicep(t)).topology;
    const hub = tpl.vnets.find((v) => v.name === "vnet-hub")!;
    hub.subnets = hub.subnets.filter((s) => s.name !== "GatewaySubnet");
    tpl.vpnGateways = tpl.vpnGateways!.filter((g) => g.name !== "vgw-hub");
    tpl.vpnConnections = tpl.vpnConnections!.filter((c) => c.name !== "cn-hub-to-onprem");
    const r = deployTemplate(t, tpl);
    expect(r.errors[0]).toMatch(/InUseSubnetCannotBeDeleted: Subnet GatewaySubnet is in use by .*virtualNetworkGateways\/vgw-hub\/ipConfigurations\/vnetGatewayConfig1/);
  });

  it("complete mode deletes gateways, local network gateways and connections the template lacks", () => {
    const base = "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network";
    for (const x of ["virtualNetworkGateways/g", "localNetworkGateways/l", "connections/c"]) expect(completeModeDeletes(`${base}/${x}`)).toBe(true);
    const t = vpnNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.vpnGateways = tpl.vpnGateways!.filter((g) => g.name === "vgw-hub");
    tpl.localNetworkGateways = tpl.localNetworkGateways!.filter((l) => l.name === "lgw-onprem");
    tpl.vpnConnections = tpl.vpnConnections!.filter((c) => c.name === "cn-hub-to-onprem");
    const r = deployTemplate(t, tpl, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.changes.filter((c) => c.change === "Delete").map((c) => c.name).sort()).toEqual(["cn-onprem-to-hub", "lgw-azure", "vgw-onprem"]);
    expect(connectionStatus(r.after, r.after.vpnConnections![0]).state).toBe("NotConnected");
  });

  it("Terraform destroys a connection removed from the configuration", () => {
    const t = vpnNet();
    const cfg = parseTerraform(toTerraform(t)).topology;
    cfg.vpnConnections = cfg.vpnConnections!.filter((c) => c.name !== "cn-onprem-to-hub");
    const state = deployTemplate(t, parseTerraform(toTerraform(t)).topology).changes.map((c) => c.id);
    const plan = terraformPlan(t, cfg, state);
    expect(plan.errors).toEqual([]);
    expect(plan.destroy).toBe(1);
    expect(plan.after.vpnConnections!.map((c) => c.name)).toEqual(["cn-hub-to-onprem"]);
  });
});
