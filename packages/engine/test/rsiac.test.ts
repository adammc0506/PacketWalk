import { describe, expect, it } from "vitest";
import {
  azurermType, completeModeDeletes, defaultDirectory, deployTemplate, exportedRoleAssignments, lookupRoute, parseBicep, parseQuickBuild, parseTerraform, resourceScopeByName,
  terraformPlan, toBicep, toQuickBuild, toTerraform, validate, type Topology,
} from "../src/index";
import { rsNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);

/** Route Servers and transit flags by name, so different importers compare equal. */
function shape(t: Topology) {
  const sub = (id: string) => { for (const v of t.vnets) for (const s of v.subnets) if (s.id === id) return `${v.name}/${s.name}`; return id; };
  const vn = (id: string) => t.vnets.find((v) => v.id === id)?.name ?? id;
  return {
    routeServers: (t.routeServers ?? []).map((r) => ({ name: r.name, subnet: sub(r.subnetId), b2b: !!r.branchToBranch, peers: r.peers.map((p) => `${p.name} ${p.peerIp} ${p.peerAsn}`) })),
    transit: t.peerings.filter((p) => p.allowGatewayTransit || p.useRemoteGateways).map((p) => `${vn(p.localVnetId)}->${vn(p.remoteVnetId)}${p.allowGatewayTransit ? " transit" : ""}${p.useRemoteGateways ? " useremote" : ""}`).sort(),
  };
}

/** rsNet with branch-to-branch on and a second NVA peer. */
function richRs(): Topology {
  const t = rsNet();
  t.routeServers![0].branchToBranch = true;
  t.routeServers![0].peers.push({ name: "nva02", peerIp: "10.0.2.5", peerAsn: 65002 });
  return t;
}

const vm1 = (t: Topology) => t.vms.find((v) => v.name === "vm-spoke1")!;

describe("Route Server export", () => {
  it("writes Bicep virtualHubs + ipConfigurations + bgpConnections and peering transit", () => {
    const b = toBicep(richRs());
    expect(b).not.toMatch(/Not exported yet/);
    expect(b).toMatch(/resource pip_rs_hub_pip 'Microsoft\.Network\/publicIPAddresses@2024-05-01' = \{\n\s+name: 'rs-hub-pip'\n\s+location: location\n\s+sku: \{ name: 'Standard' \}\n\s+properties: \{ publicIPAllocationMethod: 'Static' \}/);
    expect(b).toMatch(/resource rs_hub 'Microsoft\.Network\/virtualHubs@2024-05-01' = \{\n\s+name: 'rs-hub'\n\s+location: location\n\s+properties: \{\n\s+sku: 'Standard'\n\s+allowBranchToBranchTraffic: true/);
    expect(b).toMatch(/'Microsoft\.Network\/virtualHubs\/ipConfigurations@2024-05-01' = \{\n\s+parent: rs_hub\n\s+name: 'ipconfig1'\n\s+properties: \{\n\s+subnet: \{ id: resourceId\('Microsoft\.Network\/virtualNetworks\/subnets', vnet_hub\.name, 'RouteServerSubnet'\) \}\n\s+publicIPAddress: \{ id: pip_rs_hub_pip\.id \}/);
    expect(b).toMatch(/resource rsbgp_rs_hub_nva01 'Microsoft\.Network\/virtualHubs\/bgpConnections@2024-05-01' = \{\n\s+parent: rs_hub\n\s+name: 'nva01'\n\s+dependsOn: \[ rsip_rs_hub \]\n\s+properties: \{\n\s+peerIp: '10\.0\.2\.4'\n\s+peerAsn: 65001/);
    // One update at a time: the second connection waits for the first.
    expect(b).toMatch(/name: 'nva02'\n\s+dependsOn: \[ rsbgp_rs_hub_nva01 \]/);
    expect(b).toMatch(/name: 'hub-to-spoke1'\n\s+dependsOn: \[ rsip_rs_hub \][\s\S]*?allowGatewayTransit: true\n\s+useRemoteGateways: false/);
    expect(b).toMatch(/name: 'spoke1-to-hub'\n\s+dependsOn: \[ rsip_rs_hub, peer_hub_to_spoke1 \][\s\S]*?allowGatewayTransit: false\n\s+useRemoteGateways: true/);
    expect(b).toMatch(/\/\/ nva01 runs a BGP router: .*router bgp 65001; neighbor 10\.0\.1\.4 remote-as 65515; .*network 10\.1\.0\.0\/16/);
  });

  it("writes Terraform azurerm_route_server + bgp connections and peering transit", () => {
    const tf = toTerraform(richRs());
    expect(tf).toMatch(/resource "azurerm_route_server" "rs_hub" \{[^}]*sku\s+= "Standard"\n\s+public_ip_address_id\s+= azurerm_public_ip\.pip_rs_hub_pip\.id\n\s+subnet_id\s+= azurerm_subnet\.snet_vnet_hub_RouteServerSubnet\.id\n\s+branch_to_branch_traffic_enabled = true/);
    expect(tf).toMatch(/resource "azurerm_route_server_bgp_connection" "rsbgp_rs_hub_nva01" \{\n\s+name\s+= "nva01"\n\s+route_server_id = azurerm_route_server\.rs_hub\.id\n\s+peer_asn\s+= 65001\n\s+peer_ip\s+= "10\.0\.2\.4"/);
    expect(tf).toMatch(/"rsbgp_rs_hub_nva02" \{[^}]*depends_on = \[azurerm_route_server_bgp_connection\.rsbgp_rs_hub_nva01\]/);
    expect(tf).toMatch(/"peer_hub_to_spoke1" \{[^}]*allow_gateway_transit\s+= true[^}]*depends_on = \[azurerm_route_server\.rs_hub\]/);
    expect(tf).toMatch(/"peer_spoke1_to_hub" \{[^}]*use_remote_gateways\s+= true[^}]*depends_on = \[azurerm_route_server\.rs_hub, azurerm_virtual_network_peering\.peer_hub_to_spoke1\]/);
  });

  it("exports role assignments on Route Servers", () => {
    const t = rsNet();
    const d = defaultDirectory();
    d.roleAssignments.push({ id: "ra-x", principalId: d.users[1].id, roleDefinitionId: d.roleAssignments[0].roleDefinitionId, scope: resourceScopeByName("routeservers", "rs-hub") });
    t.directory = d;
    const { assignments, skipped } = exportedRoleAssignments(t);
    expect(skipped.join("\n")).not.toMatch(/rs-hub/);
    expect(assignments.some((a) => a.scope.level === "Resource" && a.scope.kind === "routeservers")).toBe(true);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_route_server\.rs_hub\.id/);
    expect(toBicep(t)).toMatch(/scope: rs_hub/);
  });
});

describe("Route Server import", () => {
  it("round-trips through Bicep, Terraform and quick-build", () => {
    const t = richRs();
    const want = shape(t);
    for (const [label, res] of [["bicep", parseBicep(toBicep(t))], ["terraform", parseTerraform(toTerraform(t))], ["quick-build", parseQuickBuild(toQuickBuild(t))]] as const) {
      expect(res.errors, label).toEqual([]);
      expect(errors(res.topology), label).toEqual([]);
      expect(shape(res.topology), label).toEqual(want);
      expect(res.topology.routeServers![0].publicIp, label).toMatch(/^203\.0\.113\.\d+$/);
    }
  });

  it("quick-build carries the NVA's BGP router, so routes are injected again", () => {
    const t = rsNet();
    const text = toQuickBuild(t);
    expect(text).toMatch(/^rs rs-hub vnet-hub ip 203\.0\.113\.200 peer nva01:10\.0\.2\.4@65001$/m);
    expect(text).toMatch(/^bgp nva01 asn 65001 neighbor 10\.0\.1\.4,10\.0\.1\.5 network 10\.1\.0\.0\/16,10\.2\.0\.0\/16$/m);
    expect(text).toMatch(/^peer vnet-hub vnet-spoke1 forwarded transit$/m);
    expect(text).not.toMatch(/Route Server\(s\)|BGP router|gateway transit/);
    const back = parseQuickBuild(text);
    expect(back.errors).toEqual([]);
    expect(back.topology.vms.find((v) => v.name === "nva01")!.bgp).toEqual(t.vms.find((v) => v.name === "nva01")!.bgp);
    const r = lookupRoute(back.topology, vm1(back.topology).subnetId, "10.2.1.4");
    expect(r?.nextHopIp).toBe("10.0.2.4");
  });

  it("quick-build statements: defaults, transit-only, oneway and errors", () => {
    const ok = parseQuickBuild([
      "vnet hub 10.0.0.0/16", "subnet hub/RouteServerSubnet 10.0.1.0/26", "subnet hub/snet-nva 10.0.2.0/24", "vm hub/snet-nva nva01 forwarding ip 10.0.2.4",
      "vnet spoke 10.1.0.0/16", "vnet spoke2 10.2.0.0/16",
      "rs rs-hub hub peer 10.0.2.4@65001,10.0.2.9@65009",
      "bgp nva01 asn 65001 neighbor 10.0.1.4,10.0.1.5@65515 network 10.1.0.0/16@10.0.2.5:65010-65010",
      "peer hub spoke transit-only", "peer spoke2 hub oneway useremote",
    ].join("\n"));
    expect(ok.errors).toEqual([]);
    const rs = ok.topology.routeServers![0];
    expect(rs.publicIp).toBe("203.0.113.200");
    expect(rs.peers.map((p) => p.name)).toEqual(["nva01", "peer-10-0-2-9"]);
    expect(ok.topology.vms[0].bgp).toEqual({ asn: 65001, neighbors: [{ ip: "10.0.1.4", remoteAsn: 65515 }, { ip: "10.0.1.5", remoteAsn: 65515 }], networks: [{ prefix: "10.1.0.0/16", nextHop: "10.0.2.5", asPath: [65010, 65010] }] });
    const flags = Object.fromEntries(ok.topology.peerings.map((p) => [p.name, [!!p.allowGatewayTransit, !!p.useRemoteGateways]]));
    expect(flags).toEqual({ "hub-to-spoke": [true, false], "spoke-to-hub": [false, false], "spoke2-to-hub": [false, true] });
    expect(toQuickBuild(ok.topology)).toMatch(/^peer hub spoke transit-only$/m);
    expect(toQuickBuild(ok.topology)).toMatch(/^peer spoke2 hub oneway useremote$/m);

    const bad = parseQuickBuild(["vnet hub 10.0.0.0/16", "vnet spoke 10.1.0.0/16", "rs rs-hub hub", "bgp nva01 asn 1", "peer hub spoke useremote"].join("\n"));
    expect(bad.errors).toHaveLength(3);
    expect(bad.errors.map((e) => e.message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/RouteServerSubnet/),
      expect.stringMatching(/useremote.*oneway/),
      expect.stringMatching(/No VM called "nva01"/),
    ]));
  });

  it("reads hand-written Bicep with 'parent/child' names and notes Virtual WAN hubs", () => {
    const res = parseBicep(`
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-hub'
  location: 'uksouth'
  properties: {
    addressSpace: { addressPrefixes: [ '10.0.0.0/16' ] }
    subnets: [ { name: 'RouteServerSubnet', properties: { addressPrefix: '10.0.1.0/26' } } ]
  }
}
resource pip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'rs-pip'
  location: 'uksouth'
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static' }
}
resource hub 'Microsoft.Network/virtualHubs@2024-05-01' = {
  name: 'routeserver'
  location: 'uksouth'
  properties: { sku: 'Standard' }
}
resource ipc 'Microsoft.Network/virtualHubs/ipConfigurations@2024-05-01' = {
  name: 'routeserver/ipconfig1'
  properties: {
    subnet: { id: '\${vnet.id}/subnets/RouteServerSubnet' }
    publicIPAddress: { id: pip.id }
  }
}
resource conn 'Microsoft.Network/virtualHubs/bgpConnections@2024-05-01' = {
  name: 'routeserver/nva'
  dependsOn: [ ipc ]
  properties: { peerIp: '10.0.2.4', peerAsn: 65001 }
}
resource wanHub 'Microsoft.Network/virtualHubs@2024-05-01' = {
  name: 'vwan-hub'
  location: 'uksouth'
  properties: { virtualWan: { id: 'x' }, addressPrefix: '10.100.0.0/24' }
}
resource lonely 'Microsoft.Network/virtualHubs@2024-05-01' = {
  name: 'no-ipconfig'
  location: 'uksouth'
  properties: { sku: 'Standard' }
}
`);
    expect(res.topology.routeServers!.map((r) => `${r.name} ${r.peers.map((p) => p.name).join(",")}`)).toEqual(["routeserver nva"]);
    expect(res.notes.join("\n")).toMatch(/vwan-hub is a Virtual WAN hub/);
    expect(res.errors.map((e) => e.message).join("\n")).toMatch(/no-ipconfig: a Route Server needs a virtualHubs\/ipConfigurations child/);
  });
});

describe("Route Server deployments", () => {
  it("a pipeline redeploy of the exported Bicep is a no-op and keeps transit, peers and the NVA's BGP", () => {
    const t = rsNet();
    for (const tpl of [parseBicep(toBicep(t)).topology, parseTerraform(toTerraform(t)).topology]) {
      const r = deployTemplate(t, tpl);
      expect(r.errors).toEqual([]);
      expect(r.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore")).toEqual([]);
      expect(r.after).toBe(t);
    }
  });

  it("a template that drops gateway transit is a Modify, and the spokes lose the BGP routes", () => {
    const t = rsNet();
    const tpl = parseBicep(toBicep(t)).topology;
    for (const p of tpl.peerings) { delete p.allowGatewayTransit; delete p.useRemoteGateways; }
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    const mods = r.changes.filter((c) => c.change === "Modify").map((c) => c.name).sort();
    expect(mods).toEqual(["hub-to-spoke1", "hub-to-spoke2", "spoke1-to-hub", "spoke2-to-hub"]);
    expect(lookupRoute(t, vm1(t).subnetId, "10.2.1.4")?.nextHopIp).toBe("10.0.2.4");
    expect(lookupRoute(r.after, vm1(r.after).subnetId, "10.2.1.4")?.nextHopIp).toBeUndefined();
  });

  it("adds a BGP connection from the template; incremental keeps ones it doesn't name", () => {
    const t = rsNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.routeServers![0].peers = [{ name: "nva02", peerIp: "10.0.2.5", peerAsn: 65002 }];
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    const ch = r.changes.find((c) => c.name === "nva02");
    expect(ch?.change).toBe("Create");
    expect(ch?.type).toMatch(/virtualHubs\/rs-hub\/bgpConnections/);
    expect(azurermType(ch!)).toBe("azurerm_route_server_bgp_connection");
    expect(r.after.routeServers![0].peers.map((p) => p.name).sort()).toEqual(["nva01", "nva02"]);
    expect(r.after.routeServers![0].publicIp).toBe("203.0.113.200");
  });

  it("Terraform destroys a BGP connection removed from the configuration", () => {
    const t = rsNet();
    const cfg = parseTerraform(toTerraform(t)).topology;
    cfg.routeServers![0].peers = [];
    const state = deployTemplate(t, parseTerraform(toTerraform(t)).topology).changes.map((c) => c.id);
    const plan = terraformPlan(t, cfg, state);
    expect(plan.errors).toEqual([]);
    expect(plan.destroy).toBe(1);
    expect(plan.after.routeServers![0].peers).toEqual([]);
  });

  it("refuses to delete RouteServerSubnet while the Route Server is in it", () => {
    const t = rsNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.vnets[0].subnets = tpl.vnets[0].subnets.filter((s) => s.name !== "RouteServerSubnet");
    tpl.routeServers = [];
    const r = deployTemplate(t, tpl);
    expect(r.errors[0]).toMatch(/InUseSubnetCannotBeDeleted: Subnet RouteServerSubnet is in use by .*virtualHubs\/rs-hub\/ipConfigurations\/ipconfig1/);
  });

  it("complete mode deletes the Route Server (Learn's table: virtualHubs Yes), children go with it", () => {
    const base = "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network";
    expect(completeModeDeletes(`${base}/virtualHubs/rs`)).toBe(true);
    expect(completeModeDeletes(`${base}/virtualHubs/rs/bgpConnections/nva`)).toBe(false);
    expect(completeModeDeletes(`${base}/virtualHubs/rs/ipConfigurations/ipconfig1`)).toBe(false);
    const t = rsNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.routeServers = [];
    for (const p of tpl.peerings) { delete p.allowGatewayTransit; delete p.useRemoteGateways; }
    const r = deployTemplate(t, tpl, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.after.routeServers).toEqual([]);
    expect(r.changes.filter((c) => c.change === "Delete").map((c) => c.name).sort()).toEqual(["ipconfig1", "nva01", "rs-hub"]);
  });
});
