import { describe, expect, it } from "vitest";
import { defaultDirectory, deployTemplate, exportedRoleAssignments, parseBicep, parseQuickBuild, parseTerraform, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology } from "../src/index";
import { natNet } from "./fixtures";

/** NAT gateways with ids replaced by subnet names. */
function nats(t: Topology) {
  return (t.natGateways ?? []).map((n) => ({
    name: n.name,
    ips: n.publicIps.length,
    idle: n.idleTimeoutMinutes ?? 4,
    subnets: t.vnets.flatMap((v) => v.subnets.filter((s) => s.natGatewayId === n.id).map((s) => `${v.name}/${s.name}`)),
  }));
}
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);

/** natNet with two IPs and a longer idle timeout. */
function richNat(): Topology {
  const t = natNet();
  t.natGateways![0].publicIps.push("203.0.113.151");
  t.natGateways![0].idleTimeoutMinutes = 10;
  return t;
}

describe("NAT gateway export", () => {
  it("writes Bicep: public IPs, the NAT gateway and the subnet's natGateway reference", () => {
    const b = toBicep(richNat());
    expect(b).not.toMatch(/Not exported yet/);
    expect(b).toMatch(/resource pip_ng_app_pip1 'Microsoft\.Network\/publicIPAddresses@2024-05-01'/);
    expect(b).toMatch(/resource ng_app 'Microsoft\.Network\/natGateways@2024-05-01' = \{\n\s+name: 'ng-app'\n\s+location: location\n\s+sku: \{ name: 'Standard' \}/);
    expect(b).toMatch(/idleTimeoutInMinutes: 10/);
    expect(b).toMatch(/publicIpAddresses: \[ \{ id: pip_ng_app_pip1\.id \}, \{ id: pip_ng_app_pip2\.id \} \]/);
    expect(b).toMatch(/natGateway: \{ id: ng_app\.id \}/);
  });

  it("writes Terraform: azurerm_nat_gateway with IP and subnet associations", () => {
    const tf = toTerraform(richNat());
    expect(tf).toMatch(/resource "azurerm_nat_gateway" "ng_app" \{/);
    expect(tf).toMatch(/sku_name\s+= "Standard"/);
    expect(tf).toMatch(/idle_timeout_in_minutes = 10/);
    expect(tf.match(/resource "azurerm_nat_gateway_public_ip_association"/g)).toHaveLength(2);
    expect(tf).toMatch(/resource "azurerm_subnet_nat_gateway_association" "snet_vnet_app_snet_app" \{\n\s+subnet_id\s+= azurerm_subnet\.snet_vnet_app_snet_app\.id\n\s+nat_gateway_id = azurerm_nat_gateway\.ng_app\.id/);
  });

  it("exports role assignments on a NAT gateway", () => {
    const t = natNet();
    const d = defaultDirectory();
    d.roleAssignments = [{ id: "ra1", principalId: d.users[0].id, roleDefinitionId: "4d97b98b-1d4f-4787-a291-c67834d212e7", scope: "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-packetwalk/providers/Microsoft.Network/natGateways/ng-app" }];
    t.directory = d;
    const { assignments, skipped } = exportedRoleAssignments(t);
    expect(skipped).toEqual([]);
    expect(assignments[0].scope).toMatchObject({ level: "Resource", kind: "natgateways", name: "ng-app" });
    expect(toBicep(t)).toMatch(/scope: ng_app\n/);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_nat_gateway\.ng_app\.id/);
  });
});

describe("NAT gateway import", () => {
  it("round-trips Bicep and Terraform", () => {
    for (const parse of [(t: Topology) => parseBicep(toBicep(t)), (t: Topology) => parseTerraform(toTerraform(t))]) {
      const r = parse(richNat());
      expect(r.errors).toEqual([]);
      expect(nats(r.topology)).toEqual(nats(richNat()));
      expect(r.topology.natGateways![0].publicIps.every((ip) => ip.startsWith("203.0.113."))).toBe(true);
      expect(r.notes.join("\n")).toMatch(/ng-app got simulated ones/);
      expect(errors(r.topology)).toEqual([]);
      // The imported network still leaves through the NAT gateway.
      const web = r.topology.vms.find((v) => v.name === "web01")!;
      expect(walk(r.topology, { sourceVmId: web.id, destinationIp: "192.0.2.250", protocol: "Tcp", port: 443 }).egressIp).toBeOneOf(r.topology.natGateways![0].publicIps);
    }
  });

  it("reads a hand-written Bicep NAT gateway with a child subnet", () => {
    const r = parseBicep(`
resource pip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'pip-nat'
  location: 'uksouth'
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static' }
}
resource nat 'Microsoft.Network/natGateways@2024-05-01' = {
  name: 'nat-app'
  location: 'uksouth'
  sku: { name: 'Standard' }
  properties: {
    publicIpAddresses: [ { id: pip.id } ]
  }
}
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-app'
  location: 'uksouth'
  properties: { addressSpace: { addressPrefixes: [ '10.5.0.0/16' ] } }
}
resource snet 'Microsoft.Network/virtualNetworks/subnets@2024-05-01' = {
  parent: vnet
  name: 'snet-app'
  properties: {
    addressPrefix: '10.5.1.0/24'
    natGateway: { id: nat.id }
  }
}`);
    expect(r.errors).toEqual([]);
    expect(nats(r.topology)).toEqual([{ name: "nat-app", ips: 1, idle: 4, subnets: ["vnet-app/snet-app"] }]);
  });

  it("says when a subnet points at something that isn't a NAT gateway", () => {
    const r = parseBicep(`
resource rt 'Microsoft.Network/routeTables@2024-05-01' = {
  name: 'rt'
  location: 'uksouth'
  properties: { routes: [] }
}
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-app'
  location: 'uksouth'
  properties: {
    addressSpace: { addressPrefixes: [ '10.5.0.0/16' ] }
    subnets: [ { name: 'a', properties: { addressPrefix: '10.5.1.0/24', natGateway: { id: rt.id } } } ]
  }
}`);
    expect(r.errors.map((e) => e.message).join("\n")).toMatch(/natGateway references rt, a .*routeTables, not a natgateways/);
  });

  it("reads hand-written Terraform with provider defaults", () => {
    const r = parseTerraform(`
resource "azurerm_virtual_network" "v" {
  name                = "vnet-app"
  location            = "uksouth"
  resource_group_name = "rg"
  address_space       = ["10.5.0.0/16"]
}
resource "azurerm_subnet" "s" {
  name                 = "snet-app"
  resource_group_name  = "rg"
  virtual_network_name = azurerm_virtual_network.v.name
  address_prefixes     = ["10.5.1.0/24"]
}
resource "azurerm_public_ip" "p" {
  name                = "pip-nat"
  location            = "uksouth"
  resource_group_name = "rg"
  allocation_method   = "Static"
  sku                 = "Standard"
}
resource "azurerm_nat_gateway" "n" {
  name                = "nat-app"
  location            = "uksouth"
  resource_group_name = "rg"
}
resource "azurerm_nat_gateway_public_ip_association" "a" {
  nat_gateway_id       = azurerm_nat_gateway.n.id
  public_ip_address_id = azurerm_public_ip.p.id
}
resource "azurerm_subnet_nat_gateway_association" "b" {
  subnet_id      = azurerm_subnet.s.id
  nat_gateway_id = azurerm_nat_gateway.n.id
}`);
    expect(r.errors).toEqual([]);
    expect(nats(r.topology)).toEqual([{ name: "nat-app", ips: 1, idle: 4, subnets: ["vnet-app/snet-app"] }]);
  });
});

describe("NAT gateway quick-build", () => {
  it("parses nat statements", () => {
    const r = parseQuickBuild("vnet app 10.5.0.0/16\nsubnet app/a 10.5.1.0/24\nsubnet app/b 10.5.2.0/24\nnat ng1 app/a,b ips 2 idle 10");
    expect(r.errors).toEqual([]);
    expect(nats(r.topology)).toEqual([{ name: "ng1", ips: 2, idle: 10, subnets: ["app/a", "app/b"] }]);
    expect(new Set(r.topology.natGateways![0].publicIps).size).toBe(2);
  });

  it("refuses bad options and a subnet with two NAT gateways", () => {
    const r = parseQuickBuild("vnet app 10.5.0.0/16\nsubnet app/a 10.5.1.0/24\nnat ng1 app/a\nnat ng2 app/a\nnat ng3 ips 40\nnat ng4 app/zzz");
    expect(r.errors.map((e) => `${e.line}: ${e.message}`)).toEqual([
      "4: Subnet \"a\" already has a NAT gateway (one per subnet).",
      "5: \"ips\" needs a count from 0 to 16, e.g. ips 2.",
      "6: vnet \"app\" has no subnet called \"zzz\".",
    ]);
  });

  it("round-trips through toQuickBuild", () => {
    const text = toQuickBuild(richNat());
    expect(text).toMatch(/^nat ng-app vnet-app\/snet-app ip 203\.0\.113\.150,203\.0\.113\.151 idle 10$/m);
    expect(text).not.toMatch(/NAT gateway\(s\)/);
    const r = parseQuickBuild(text);
    expect(r.errors).toEqual([]);
    expect(nats(r.topology)).toEqual(nats(richNat()));
    expect(r.topology.natGateways![0].publicIps).toEqual(["203.0.113.150", "203.0.113.151"]);
  });
});

describe("NAT gateway deployments", () => {
  it("a redeployed template keeps the subnet association and the gateway's public IPs", () => {
    const t = natNet();
    const tpl = parseBicep(toBicep(t)).topology;
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    expect(r.changes.filter((c) => c.change !== "NoChange")).toEqual([]);
    expect(nats(r.after)).toEqual(nats(t));
  });

  it("adds a NAT gateway from a template and keeps the existing one's address", () => {
    const t = natNet();
    const next = natNet();
    next.natGateways!.push({ id: "ng2", name: "ng-db", publicIps: ["203.0.113.150"] });
    next.vnets[0].subnets[1].natGatewayId = "ng2";
    const r = deployTemplate(t, parseBicep(toBicep(next)).topology);
    expect(r.errors).toEqual([]);
    const create = r.changes.find((c) => c.name === "ng-db");
    expect(create?.change).toBe("Create");
    expect(r.after.natGateways!.find((n) => n.name === "ng-app")!.publicIps).toEqual(["203.0.113.150"]);
    expect(r.after.natGateways!.find((n) => n.name === "ng-db")!.publicIps[0]).not.toBe("203.0.113.150");
    expect(nats(r.after).find((n) => n.name === "ng-db")!.subnets).toEqual(["vnet-app/snet-db"]);
  });

  it("refuses to delete a NAT gateway a subnet still uses", () => {
    const t = natNet();
    const r = deployTemplate(t, { ...t, natGateways: [] }, { mode: "Complete" });
    expect(r.errors.join("\n")).toMatch(/NAT gateway ng-app is in use and cannot be deleted.*vnet-app\/subnets\/snet-app/);
  });

  it("complete mode deletes a NAT gateway along with its association", () => {
    const t = natNet();
    const tpl = structuredClone(t);
    tpl.natGateways = [];
    delete tpl.vnets[0].subnets[0].natGatewayId;
    const r = deployTemplate(t, tpl, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.changes.find((c) => c.name === "ng-app")?.change).toBe("Delete");
    expect(r.after.natGateways).toEqual([]);
  });
});
