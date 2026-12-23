import { describe, expect, it } from "vitest";
import {
  azurermType, circuitEdge, completeModeDeletes, defaultDirectory, deployTemplate, erConnectionStatus, exportedRoleAssignments, parseBicep, parseQuickBuild, parseTerraform,
  resourceScopeByName, terraformPlan, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology,
} from "../src/index";
import { erNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const ping = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: t.vms.find((v) => v.name === from)!.id, destinationIp: to, protocol: "Icmp" });

/** ExpressRoute resources by name, so different importers compare equal. */
function shape(t: Topology) {
  const vn = (id: string) => t.vnets.find((v) => v.id === id)?.name ?? id;
  return {
    circuits: (t.erCircuits ?? []).map((c) => ({ name: c.name, provider: c.serviceProvider, loc: c.peeringLocation, bw: c.bandwidthMbps, tier: c.tier, family: c.family, state: c.providerState, peering: c.privatePeering && { ...c.privatePeering, state: c.privatePeering.state ?? "Enabled" } })),
    gateways: (t.erGateways ?? []).map((g) => ({ name: g.name, vnet: vn(g.vnetId), sku: g.sku })),
    conns: (t.erConnections ?? []).map((c) => ({ name: c.name, gw: t.erGateways!.find((g) => g.id === c.erGatewayId)!.name, circuit: t.erCircuits!.find((x) => x.id === c.circuitId)!.name })),
  };
}

/** Templates don't carry the edge router's in-guest BGP: put it back from the original network. */
function withEdgeBgp(t: Topology, from: Topology): Topology {
  return { ...t, vms: t.vms.map((v) => ({ ...v, bgp: from.vms.find((x) => x.name === v.name)?.bgp })) };
}

describe("ExpressRoute export", () => {
  it("writes Bicep circuits, private peering, gateways and connections", () => {
    const b = toBicep(erNet());
    expect(b).not.toMatch(/Not exported/);
    expect(b).toMatch(/resource erc_er_london 'Microsoft\.Network\/expressRouteCircuits@2024-05-01' = \{\n\s+name: 'er-london'\n\s+location: location\n\s+sku: \{ name: 'Standard_MeteredData', tier: 'Standard', family: 'MeteredData' \}\n\s+properties: \{\n\s+serviceProviderProperties: \{ serviceProviderName: 'Simulated Carrier', peeringLocation: 'London', bandwidthInMbps: 1000 \}/);
    expect(b).toMatch(/resource ercp_er_london 'Microsoft\.Network\/expressRouteCircuits\/peerings@2024-05-01' = \{\n\s+parent: erc_er_london\n\s+name: 'AzurePrivatePeering'\n\s+properties: \{\n\s+peeringType: 'AzurePrivatePeering'\n\s+peerASN: 65020\n\s+primaryPeerAddressPrefix: '172\.16\.0\.0\/30'\n\s+secondaryPeerAddressPrefix: '172\.16\.0\.4\/30'\n\s+vlanId: 100\n/);
    expect(b).toMatch(/resource vgw_ergw_hub 'Microsoft\.Network\/virtualNetworkGateways@2024-05-01' = \{\n\s+name: 'ergw-hub'\n\s+location: location\n\s+properties: \{\n\s+gatewayType: 'ExpressRoute'\n\s+sku: \{ name: 'ErGw1AZ', tier: 'ErGw1AZ' \}/);
    expect(b).toMatch(/resource pip_ergw_hub_pip [^]*?zones: \[ '1', '2', '3' \]/);
    expect(b).toMatch(/resource cn_hub_er_london 'Microsoft\.Network\/connections@2024-05-01' = \{[^]*?connectionType: 'ExpressRoute'\n\s+virtualNetworkGateway1: \{ id: vgw_ergw_hub\.id, properties: \{\} \}\n\s+peer: \{ id: erc_er_london\.id \}\n\s+\}\n\s+dependsOn: \[ ercp_er_london \]/);
    // Gateway transit waits for the ExpressRoute gateway.
    expect(b).toMatch(/name: 'hub-to-spoke1'\n\s+dependsOn: \[ vgw_ergw_hub \]/);
  });

  it("writes Terraform azurerm_express_route_circuit, peering, gateway and connection", () => {
    const t = erNet();
    t.erCircuits![0].privatePeering!.state = "Disabled";
    const tf = toTerraform(t);
    expect(tf).toMatch(/resource "azurerm_express_route_circuit" "erc_er_london" \{[^]*?service_provider_name\s+= "Simulated Carrier"\n\s+peering_location\s+= "London"\n\s+bandwidth_in_mbps\s+= 1000\n\s+allow_classic_operations = false\n\n\s+sku \{\n\s+tier\s+= "Standard"\n\s+family = "MeteredData"/);
    expect(tf).toMatch(/resource "azurerm_express_route_circuit_peering" "ercp_er_london" \{\n\s+peering_type\s+= "AzurePrivatePeering"\n\s+express_route_circuit_name\s+= azurerm_express_route_circuit\.erc_er_london\.name[^}]*peer_asn\s+= 65020[^}]*vlan_id\s+= 100\n\s+ipv4_enabled\s+= false/);
    expect(tf).toMatch(/resource "azurerm_virtual_network_gateway" "vgw_ergw_hub" \{[^]*?type\s+= "ExpressRoute"\n\s+sku\s+= "ErGw1AZ"/);
    expect(tf).toMatch(/resource "azurerm_virtual_network_gateway_connection" "cn_hub_er_london" \{[^}]*type\s+= "ExpressRoute"\n\s+virtual_network_gateway_id = azurerm_virtual_network_gateway\.vgw_ergw_hub\.id\n\s+express_route_circuit_id\s+= azurerm_express_route_circuit\.erc_er_london\.id\n\n\s+depends_on = \[azurerm_express_route_circuit_peering\.ercp_er_london\]/);
  });

  it("exports role assignments on circuits, ExpressRoute gateways and connections", () => {
    const t = erNet();
    const d = defaultDirectory();
    const role = d.roleAssignments[0].roleDefinitionId;
    d.roleAssignments.push(
      { id: "ra-a", principalId: d.users[1].id, roleDefinitionId: role, scope: resourceScopeByName("ercircuits", "er-london") },
      { id: "ra-b", principalId: d.users[1].id, roleDefinitionId: role, scope: resourceScopeByName("vpngateways", "ergw-hub") },
      { id: "ra-c", principalId: d.users[1].id, roleDefinitionId: role, scope: resourceScopeByName("connections", "cn-hub-er-london") },
    );
    t.directory = d;
    expect(exportedRoleAssignments(t).skipped.join("\n")).not.toMatch(/er-london|ergw-hub/);
    const tf = toTerraform(t);
    expect(tf).toMatch(/scope\s+= azurerm_express_route_circuit\.erc_er_london\.id/);
    expect(tf).toMatch(/scope\s+= azurerm_virtual_network_gateway\.vgw_ergw_hub\.id/);
    expect(tf).toMatch(/scope\s+= azurerm_virtual_network_gateway_connection\.cn_hub_er_london\.id/);
    const b = toBicep(t);
    expect(b).toMatch(/scope: erc_er_london\n/);
    expect(b).toMatch(/scope: vgw_ergw_hub\n/);
  });
});

describe("ExpressRoute import", () => {
  it("round-trips through Bicep, Terraform and quick-build, and traffic still crosses the circuit", () => {
    const t = erNet();
    const want = shape(t);
    expect(ping(t, "vm-spoke1", "192.168.1.4").ok).toBe(true);
    for (const [label, res] of [["bicep", parseBicep(toBicep(t))], ["terraform", parseTerraform(toTerraform(t))], ["quick-build", parseQuickBuild(toQuickBuild(t))]] as const) {
      expect(res.errors, label).toEqual([]);
      expect(errors(res.topology), label).toEqual([]);
      expect(shape(res.topology), label).toEqual(want);
      for (const c of res.topology.erConnections!) expect(erConnectionStatus(res.topology, c).state, label).toBe("Connected");
      const net = label === "quick-build" ? res.topology : withEdgeBgp(res.topology, t);
      expect(circuitEdge(net, net.erCircuits![0]).up, label).toBe(true);
      expect(ping(net, "vm-spoke1", "192.168.1.4").ok, label).toBe(true);
    }
    expect(toQuickBuild(t)).not.toMatch(/ExpressRoute/);
  });

  it("quick-build statements: defaults, options and errors", () => {
    const ok = parseQuickBuild([
      "vnet hub 10.0.0.0/16", "subnet hub/GatewaySubnet 10.0.255.0/27",
      "erc er-a Amsterdam", "erc er-b London bw 200 tier premium unlimited provisioned peering 65010:172.16.1.0/30,172.16.1.4/30 vlan 200 peeringoff",
      "ergw ergw-hub hub sku ErGw2AZ", "erconn cn-a ergw-hub er-b",
    ].join("\n"));
    expect(ok.errors).toEqual([]);
    const [a, b] = ok.topology.erCircuits!;
    expect(a).toMatchObject({ peeringLocation: "Amsterdam", bandwidthMbps: 1000, tier: "Standard", family: "MeteredData", providerState: "NotProvisioned", serviceProvider: "Simulated Carrier" });
    expect(a.privatePeering).toBeUndefined();
    expect(b).toMatchObject({ bandwidthMbps: 200, tier: "Premium", family: "UnlimitedData", providerState: "Provisioned", privatePeering: { peerAsn: 65010, primaryPrefix: "172.16.1.0/30", secondaryPrefix: "172.16.1.4/30", vlanId: 200, state: "Disabled" } });
    expect(ok.topology.erGateways![0].sku).toBe("ErGw2AZ");
    expect(ok.topology.erConnections![0]).toMatchObject({ name: "cn-a", erGatewayId: "qb-ergw-ergw-hub", circuitId: b.id });
    expect(parseQuickBuild(toQuickBuild(ok.topology)).topology.erCircuits).toEqual(ok.topology.erCircuits);

    const bad = parseQuickBuild(["vnet hub 10.0.0.0/16", "erc er-x London peering 65010:bad", "ergw gw hub", "erconn cn gw er-x", "erc er-y London vlan 5"].join("\n"));
    expect(bad.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/"peering" needs <asn>/),
      expect.stringMatching(/GatewaySubnet/),
      expect.stringMatching(/No ExpressRoute gateway called "gw"/),
      expect.stringMatching(/"vlan" and "peeringoff" go with "peering"/),
    ]);
  });

  it("reads hand-written Bicep (Learn's quickstart shape, inline peerings) and refuses Microsoft peering", () => {
    const res = parseBicep(`
param erCircuitName string = 'er-ckt01'
param erSKU_Tier string = 'Premium'
param erSKU_Family string = 'MeteredData'
var erSKU_Name = '\${erSKU_Tier}_\${erSKU_Family}'
resource erCircuit 'Microsoft.Network/expressRouteCircuits@2023-09-01' = {
  name: erCircuitName
  location: 'uksouth'
  sku: { name: erSKU_Name, tier: erSKU_Tier, family: erSKU_Family }
  properties: {
    serviceProviderProperties: { serviceProviderName: 'Equinix', peeringLocation: 'Washington DC', bandwidthInMbps: 50 }
    allowClassicOperations: false
    peerings: [
      { name: 'AzurePrivatePeering', properties: { peeringType: 'AzurePrivatePeering', peerASN: 65001, primaryPeerAddressPrefix: '192.168.10.16/30', secondaryPeerAddressPrefix: '192.168.10.20/30', vlanId: 100 } }
    ]
  }
}
resource ms 'Microsoft.Network/expressRouteCircuits/peerings@2023-09-01' = {
  parent: erCircuit
  name: 'MicrosoftPeering'
  properties: { peeringType: 'MicrosoftPeering', peerASN: 65001, primaryPeerAddressPrefix: '203.0.113.0/30', secondaryPeerAddressPrefix: '203.0.113.4/30', vlanId: 200 }
}
`);
    expect(res.topology.erCircuits!.map((c) => `${c.name} ${c.tier} ${c.serviceProvider} ${c.peeringLocation} ${c.bandwidthMbps} ${c.privatePeering?.peerAsn}`)).toEqual(["er-ckt01 Premium Equinix Washington DC 50 65001"]);
    expect(res.errors.map((e) => e.message).join("\n")).toMatch(/MicrosoftPeering isn't simulated/);
    expect(res.notes.join("\n")).toMatch(/simulated provider provisioned it/);
  });

  it("Terraform refuses Microsoft peering and ExpressRoute Direct", () => {
    const res = parseTerraform(`
resource "azurerm_express_route_circuit" "a" {
  name                  = "er-a"
  resource_group_name   = "rg"
  location              = "uksouth"
  service_provider_name = "Simulated Carrier"
  peering_location      = "London"
  bandwidth_in_mbps     = 100
  sku {
    tier   = "Local"
    family = "UnlimitedData"
  }
}
resource "azurerm_express_route_circuit" "d" {
  name                  = "er-direct"
  resource_group_name   = "rg"
  location              = "uksouth"
  express_route_port_id = "x"
  bandwidth_in_gbps     = 10
  sku {
    tier   = "Standard"
    family = "MeteredData"
  }
}
resource "azurerm_express_route_circuit_peering" "m" {
  peering_type                  = "MicrosoftPeering"
  express_route_circuit_name    = "er-a"
  resource_group_name           = "rg"
  peer_asn                      = 65001
  primary_peer_address_prefix   = "203.0.113.0/30"
  secondary_peer_address_prefix = "203.0.113.4/30"
  vlan_id                       = 300
}
`);
    expect(res.topology.erCircuits!.map((c) => `${c.name} ${c.tier} ${c.family}`)).toEqual(["er-a Local UnlimitedData"]);
    const msgs = res.errors.map((e) => e.message).join("\n");
    expect(msgs).toMatch(/ExpressRoute Direct/);
    expect(msgs).toMatch(/MicrosoftPeering isn't simulated/);
  });
});

describe("ExpressRoute deployments", () => {
  it("redeploying the exported template changes nothing and keeps the provider's state and service key", () => {
    const t = erNet();
    for (const tpl of [parseBicep(toBicep(t)).topology, parseTerraform(toTerraform(t)).topology]) {
      const r = deployTemplate(t, tpl);
      expect(r.errors).toEqual([]);
      expect(r.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore").map((c) => `${c.change} ${c.name}`)).toEqual([]);
    }
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.erCircuits![0].bandwidthMbps = 2000;
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    const ch = r.changes.find((c) => c.name === "er-london")!;
    expect(ch.change).toBe("Modify");
    expect(azurermType(ch)).toBe("azurerm_express_route_circuit");
    expect(r.after.erCircuits![0]).toMatchObject({ bandwidthMbps: 2000, serviceKey: t.erCircuits![0].serviceKey, providerState: "Provisioned" });
  });

  it("a circuit the deployment creates isn't provisioned, so its private peering is refused", () => {
    const t = erNet();
    const empty: Topology = { ...t, erCircuits: [], erGateways: [], erConnections: [] };
    const r = deployTemplate(empty, parseBicep(toBicep(t)).topology);
    expect(r.errors.join("\n")).toMatch(/private peering can be configured only after the provider has provisioned the circuit/);
    // Without the peering and connection, the circuit and gateway deploy (NotProvisioned).
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.erCircuits![0].privatePeering = undefined;
    tpl.erConnections = [];
    const ok = deployTemplate(empty, tpl);
    expect(ok.errors).toEqual([]);
    expect(ok.after.erCircuits![0].providerState).toBe("NotProvisioned");
    expect(ok.changes.filter((c) => c.change === "Create").map((c) => c.name).sort()).toEqual(["er-london", "ergw-hub"]);
  });

  it("incremental keeps private peering the template leaves out; complete mode deletes the ExpressRoute resources it lacks", () => {
    const t = erNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.erCircuits![0].privatePeering = undefined;
    expect(deployTemplate(t, tpl).after.erCircuits![0].privatePeering).toEqual(t.erCircuits![0].privatePeering);
    expect(deployTemplate(t, tpl, { mode: "Complete" }).after.erCircuits![0].privatePeering).toEqual(t.erCircuits![0].privatePeering);
    const base = "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network";
    expect(completeModeDeletes(`${base}/expressRouteCircuits/c`)).toBe(true);
    expect(completeModeDeletes(`${base}/expressRouteCircuits/c/peerings/AzurePrivatePeering`)).toBe(false);
    // Gateway transit needs a gateway, so the template drops it from the peerings too.
    const none = parseBicep(toBicep({ ...t, erCircuits: [], erGateways: [], erConnections: [], peerings: t.peerings.map((p) => ({ ...p, allowGatewayTransit: false, useRemoteGateways: false })) })).topology;
    const r = deployTemplate(t, none, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.changes.filter((c) => c.change === "Delete").map((c) => c.name).sort()).toEqual(["AzurePrivatePeering", "cn-hub-er-london", "er-london", "ergw-hub"]);
    expect(r.after.erCircuits).toEqual([]);
  });

  it("refuses to delete GatewaySubnet while the ExpressRoute gateway is in it", () => {
    const t = erNet();
    const tpl = parseBicep(toBicep(t)).topology;
    const hub = tpl.vnets.find((v) => v.name === "vnet-hub")!;
    hub.subnets = hub.subnets.filter((s) => s.name !== "GatewaySubnet");
    tpl.erGateways = [];
    tpl.erConnections = [];
    expect(deployTemplate(t, tpl).errors[0]).toMatch(/InUseSubnetCannotBeDeleted: Subnet GatewaySubnet is in use by .*virtualNetworkGateways\/ergw-hub\/ipConfigurations\/default/);
  });

  it("Terraform destroys a connection removed from the configuration", () => {
    const t = erNet();
    const cfg = parseTerraform(toTerraform(t)).topology;
    cfg.erConnections = [];
    const state = deployTemplate(t, parseTerraform(toTerraform(t)).topology).changes.map((c) => c.id);
    const plan = terraformPlan(t, cfg, state);
    expect(plan.errors).toEqual([]);
    expect(plan.destroy).toBe(1);
    expect(plan.after.erConnections).toEqual([]);
  });
});
