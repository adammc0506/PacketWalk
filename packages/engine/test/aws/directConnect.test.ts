import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

const code = (r: aws.Result) => r.error?.code;
const last = (tr: aws.AwsTrace) => tr.steps.filter((s) => s.verdict === "fail").pop();
const text = (tr: aws.AwsTrace) => tr.steps.map((s) => s.detail).join("\n");
const BAD = "DirectConnectClientException";

/** Actions one after the other; each has to be accepted. */
function network(t = aws.emptyTopology()) {
  const n = { t, go: (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(n.t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); n.t = r.topology; return r.id ?? ""; } };
  return n;
}
type Net = ReturnType<typeof network>;

/** A VPC with one instance on TCP 443, and a virtual private gateway whose routes are propagated. */
function vpcWith(n: Net, name: string, second: number, cidr = `10.${second}.0.0/16`) {
  const vpc = n.go((t) => aws.createVpc(t, { name, cidr }));
  const at = cidr.split(".").slice(0, 2).join(".");
  const subnet = n.go((t) => aws.createSubnet(t, { name: `${name}-a`, vpcId: vpc, cidr: `${at}.1.0/24` }));
  const table = n.t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
  const group = n.t.securityGroups.find((g) => g.vpcId === vpc)!.id;
  n.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: "192.168.0.0/16" } }));
  const app = n.go((t) => aws.runInstance(t, { name: `${name}-1`, subnetId: subnet, privateIp: `${at}.1.10`, listening: [{ protocol: "tcp", port: 443 }] }));
  const vgw = n.go((t) => aws.createVpnGateway(t, { name: `${name}-vgw`, amazonSideAsn: 64600 }));
  n.go((t) => aws.attachVpnGateway(t, vgw, vpc));
  n.go((t) => aws.setVgwRoutePropagation(t, table, vgw, true));
  return { vpc, subnet, table, app, vgw };
}

/** VPC 10.1.0.0/16 and a data centre 192.168.0.0/16 with files-1 (192.168.1.20, TCP 445), over Direct Connect. `direct`: the virtual interface ends at the virtual private gateway itself. */
function dc(o: { direct?: boolean; allowed?: string[]; up?: boolean } = {}) {
  const n = network();
  const a = vpcWith(n, "app", 1);
  const cgw = n.go((t) => aws.createCustomerGateway(t, { name: "dc", ipAddress: "198.51.100.77", siteCidrs: ["192.168.0.0/16"] }));
  const host = n.go((t) => aws.addSiteHost(t, cgw, { name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }));
  const line = n.go((t) => aws.createDxConnection(t, { name: "dc-line", bandwidth: "1Gbps" }));
  const dxg = n.go((t) => aws.createDxGateway(t, { name: "dc-gateway" }));
  if (!o.direct) n.go((t) => aws.associateDxGateway(t, dxg, a.vgw, o.allowed ?? ["10.1.0.0/16"]));
  const vif = n.go((t) => aws.createPrivateVif(t, { name: "dc-vif", connectionId: line, vlan: 101, bgpAsn: 65000, customerGatewayId: cgw, ...(o.direct ? { vpnGatewayId: a.vgw } : { dxGatewayId: dxg }) }));
  if (o.up !== false) { n.go((t) => aws.setDxLink(t, line, true)); n.go((t) => aws.setVifBgp(t, vif, true)); }
  return { n, ...a, cgw, host, line, dxg, vif,
    out: (source = a.app, ip = "192.168.1.20", port = 445) => aws.walk(n.t, { source, destinationIp: ip, protocol: "tcp", port }),
    inn: (ip = "10.1.1.10", port = 443) => aws.walk(n.t, { source: host, destinationIp: ip, protocol: "tcp", port }),
    vpn: (more: Partial<aws.VpnConnectionInput> = {}) => { const id = n.go((t) => aws.createVpnConnection(t, { name: "backup", customerGatewayId: cgw, vpnGatewayId: a.vgw, ...more })); n.go((t) => aws.setTunnels(t, id, [true, true])); return id; } };
}

// https://docs.aws.amazon.com/directconnect/latest/UserGuide/dedicated_connection.html and deleteconnection.html
describe("connections", () => {
  it("starts without a link, with an id like AWS's", () => {
    const n = network();
    const id = n.go((t) => aws.createDxConnection(t, { name: "Connection to AWS", bandwidth: "10Gbps" }));
    expect(id).toMatch(/^dxcon-[a-z0-9]{8}$/);
    expect(n.t.dxConnections[0]).toMatchObject({ location: "EqLD5", linkUp: false });
    expect(aws.dxConnectionState(n.t.dxConnections[0])).toBe("pending or down");
  });
  it("has one of the four port speeds, a location code and a name", () => {
    const t = aws.emptyTopology();
    for (const bandwidth of aws.DX_BANDWIDTHS) expect(aws.createDxConnection(t, { name: "x", bandwidth }).error).toBeUndefined();
    expect(code(aws.createDxConnection(t, { name: "x", bandwidth: "2Gbps" as "1Gbps" }))).toBe(BAD);
    expect(code(aws.createDxConnection(t, { name: " ", bandwidth: "1Gbps" }))).toBe(BAD);
    expect(code(aws.createDxConnection(t, { name: "x", location: "some where", bandwidth: "1Gbps" }))).toBe(BAD);
  });
  it("is limited to 10 per location", () => {
    const n = network();
    for (let i = 0; i < 10; i++) n.go((t) => aws.createDxConnection(t, { name: `c${i}`, bandwidth: "1Gbps" }));
    expect(code(aws.createDxConnection(n.t, { name: "one more", bandwidth: "1Gbps" }))).toBe(BAD);
    expect(aws.createDxConnection(n.t, { name: "elsewhere", location: "Other1", bandwidth: "1Gbps" }).error).toBeUndefined();
  });
  it("can't be deleted while it has virtual interfaces", () => {
    const o = dc();
    expect(code(aws.deleteDxConnection(o.n.t, o.line))).toBe(BAD);
    o.n.go((t) => aws.deleteVif(t, o.vif));
    o.n.go((t) => aws.deleteDxConnection(t, o.line));
    expect(o.n.t.dxConnections).toEqual([]);
  });
});

// https://docs.aws.amazon.com/directconnect/latest/UserGuide/WorkingWithVirtualInterfaces.html
describe("private virtual interfaces", () => {
  const make = (o: ReturnType<typeof dc>, more: Partial<aws.PrivateVifInput> = {}) => aws.createPrivateVif(o.n.t, { name: "second", connectionId: o.line, vlan: 102, bgpAsn: 65000, customerGatewayId: o.cgw, dxGatewayId: o.dxg, ...more });
  it("needs a VLAN from 1 to 4094 that's free on its connection", () => {
    const o = dc();
    for (const vlan of [1, 4094]) expect(make(o, { vlan }).error).toBeUndefined();
    for (const vlan of [0, 4095, 1.5, 101]) expect(code(make(o, { vlan })), String(vlan)).toBe(BAD);
    const other = o.n.go((t) => aws.createDxConnection(t, { name: "other", bandwidth: "1Gbps" }));
    expect(make(o, { vlan: 101, connectionId: other }).error).toBeUndefined();
  });
  it("needs another ASN than the gateway it ends at", () => {
    const o = dc();
    for (const bgpAsn of [1, 4294967294]) expect(make(o, { bgpAsn }).error).toBeUndefined();
    for (const bgpAsn of [0, 4294967295, 64512]) expect(code(make(o, { bgpAsn })), String(bgpAsn)).toBe(BAD);
    expect(make(o, { bgpAsn: 64512, dxGatewayId: undefined, vpnGatewayId: o.vgw }).error).toBeUndefined();
    expect(code(make(o, { bgpAsn: 64600, dxGatewayId: undefined, vpnGatewayId: o.vgw }))).toBe(BAD);
  });
  it("ends at one gateway: of either kind, not both", () => {
    const o = dc();
    expect(code(make(o, { vpnGatewayId: o.vgw }))).toBe(BAD);
    expect(code(make(o, { dxGatewayId: undefined }))).toBe(BAD);
    expect(code(make(o, { dxGatewayId: "gone" }))).toBe(BAD);
  });
  it("gets a /29 of 169.254.0.0/16 for its BGP session, each its own", () => {
    const o = dc();
    o.n.go(() => make(o));
    const [a, b] = o.n.t.virtualInterfaces;
    expect(a).toMatchObject({ amazonAddress: "169.254.100.1/29", customerAddress: "169.254.100.2/29" });
    expect(b).toMatchObject({ amazonAddress: "169.254.100.9/29", customerAddress: "169.254.100.10/29" });
    expect(a.id).toMatch(/^dxvif-[a-z0-9]{8}$/);
  });
  it("keeps the gateway and the simulated network it needs", () => {
    const o = dc({ direct: true });
    expect(code(aws.deleteCustomerGateway(o.n.t, o.cgw))).toBe("DependencyViolation");
    o.n.go((t) => aws.detachVpnGateway(t, o.vgw));
    expect(code(aws.deleteVpnGateway(o.n.t, o.vgw))).toBe("DependencyViolation");
  });
});

// https://docs.aws.amazon.com/directconnect/latest/UserGuide/virtualgateways.html
describe("Direct Connect gateways", () => {
  it("has a private ASN, 64512 unless given another one", () => {
    const n = network();
    n.go((t) => aws.createDxGateway(t, { name: "g" }));
    expect(n.t.dxGateways[0].amazonSideAsn).toBe(64512);
    expect(n.t.dxGateways[0].id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    for (const amazonSideAsn of [65534, 4200000000]) expect(aws.createDxGateway(n.t, { name: "h", amazonSideAsn }).error).toBeUndefined();
    for (const amazonSideAsn of [65000 - 1000, 65535]) expect(code(aws.createDxGateway(n.t, { name: "h", amazonSideAsn }))).toBe(BAD);
  });
  it("takes virtual private gateways that are attached, and in no other Direct Connect gateway", () => {
    const o = dc();
    const loose = o.n.go((t) => aws.createVpnGateway(t, { name: "loose" }));
    expect(aws.associateDxGateway(o.n.t, o.dxg, loose, ["10.0.0.0/8"]).error?.message).toContain("isn't attached to a VPC");
    const second = o.n.go((t) => aws.createDxGateway(t, { name: "second" }));
    expect(aws.associateDxGateway(o.n.t, second, o.vgw, ["10.0.0.0/8"]).error?.message).toContain("already associated");
  });
  it("refuses VPCs that overlap", () => {
    const o = dc();
    const twin = vpcWith(o.n, "twin", 1);
    expect(aws.associateDxGateway(o.n.t, o.dxg, twin.vgw, ["10.0.0.0/8"]).error?.message).toContain("overlaps");
  });
  it("needs allowed prefixes", () => {
    const o = dc();
    expect(code(aws.setAllowedPrefixes(o.n.t, o.dxg, o.vgw, []))).toBe(BAD);
    expect(code(aws.setAllowedPrefixes(o.n.t, o.dxg, o.vgw, ["nonsense"]))).toBe(BAD);
  });
  it("can go once nothing is attached or associated", () => {
    const o = dc();
    expect(aws.deleteDxGateway(o.n.t, o.dxg).error?.message).toContain("virtual interfaces");
    o.n.go((t) => aws.deleteVif(t, o.vif));
    expect(aws.deleteDxGateway(o.n.t, o.dxg).error?.message).toContain("associated");
    o.n.go((t) => aws.disassociateDxGateway(t, o.dxg, o.vgw));
    o.n.go((t) => aws.deleteDxGateway(t, o.dxg));
    expect(o.n.t.dxGateways).toEqual([]);
  });
  it("loses a virtual private gateway that's detached from its VPC, or whose VPC is deleted", () => {
    const o = dc();
    expect(((r) => (r as { topology: aws.AwsTopology }).topology.dxGateways[0].associations)(aws.detachVpnGateway(o.n.t, o.vgw))).toEqual([]);
    o.n.go((t) => aws.terminateInstance(t, o.app));
    expect(((r) => (r as { topology: aws.AwsTopology }).topology.dxGateways[0].associations)(aws.deleteVpc(o.n.t, o.vpc))).toEqual([]);
  });
});

// The three examples of https://docs.aws.amazon.com/directconnect/latest/UserGuide/allowed-to-prefixes.html, for the VPC 10.1.0.0/16 instead of 10.0.0.0/16.
describe("allowed prefixes, with a virtual private gateway", () => {
  const learned = (allowed: string[]) => { const o = dc({ allowed }); return aws.deviceRoutesOf(o.n.t, o.n.t.customerGateways[0]).map((r) => r.destination); };
  it("lets the VPC's block through when it's the same or inside", () => {
    expect(learned(["10.1.0.0/16"])).toEqual(["10.1.0.0/16"]);
    expect(learned(["10.0.0.0/15"])).toEqual(["10.1.0.0/16"]);
    expect(learned(["0.0.0.0/0"])).toEqual(["10.1.0.0/16"]);
  });
  it("lets nothing through for a part of the block, or another one", () => {
    expect(learned(["10.1.0.0/24"])).toEqual([]);
    expect(learned(["22.0.0.0/24"])).toEqual([]);
  });
  it("breaks both directions: the router on premises has no route", () => {
    const o = dc({ allowed: ["10.1.0.0/24"] });
    expect(last(o.inn())).toMatchObject({ kind: "direct-connect-gateway" });
    expect(last(o.out())).toMatchObject({ kind: "direct-connect-gateway", reply: true });
    o.n.go((t) => aws.setAllowedPrefixes(t, o.dxg, o.vgw, ["10.0.0.0/8"]));
    expect(o.inn().ok && o.out().ok).toBe(true);
  });
  it("has no filter straight to a virtual private gateway", () => {
    const o = dc({ direct: true });
    expect(o.inn().ok && o.out().ok).toBe(true);
    expect(aws.advertisedOver(o.n.t, o.n.t.virtualInterfaces[0])).toEqual([{ destination: "10.1.0.0/16", vpnGatewayId: o.vgw, filtered: false }]);
  });
});

describe("traffic over Direct Connect", () => {
  it("goes both ways, with route propagation, and through the Direct Connect gateway", () => {
    const o = dc();
    expect(aws.routesOf(o.n.t, o.n.t.routeTables[0]).find((r) => r.propagated)?.destination).toBe("192.168.0.0/16");
    expect(o.out()).toMatchObject({ ok: true });
    expect(o.inn()).toMatchObject({ ok: true });
    expect(text(o.out())).toContain("by way of the Direct Connect gateway dc-gateway");
    expect(aws.validate(o.n.t)).toEqual([]);
  });
  it("needs the cross connect and the BGP session", () => {
    const o = dc({ up: false });
    expect(aws.routesOf(o.n.t, o.n.t.routeTables[0]).some((r) => r.propagated)).toBe(false);
    expect(last(o.inn())).toMatchObject({ kind: "virtual-interface" });
    expect(last(o.inn())?.detail).toContain("no link");
    o.n.go((t) => aws.setDxLink(t, o.line, true));
    expect(last(o.inn())?.detail).toContain("BGP session is down");
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "192.168.0.0/16", gatewayId: o.vgw }));
    expect(last(o.out())).toMatchObject({ kind: "virtual-interface" });
    o.n.go((t) => aws.setVifBgp(t, o.vif, true));
    expect(o.inn().ok && o.out().ok).toBe(true);
  });
  it("reaches several VPCs from one virtual interface, and not one VPC from another", () => {
    const o = dc();
    const data = vpcWith(o.n, "data", 2);
    o.n.go((t) => aws.associateDxGateway(t, o.dxg, data.vgw, ["10.2.0.0/16"]));
    expect(o.inn().ok && o.inn("10.2.1.10").ok && o.out(data.app).ok).toBe(true);
    // "Direct communication between the VPCs that are associated with a single Direct Connect gateway" isn't supported (virtualgateways.html).
    expect(o.out(o.app, "10.2.1.10", 443).ok).toBe(false);
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "10.2.0.0/16", gatewayId: o.vgw }));
    expect(last(o.out(o.app, "10.2.1.10", 443))).toMatchObject({ kind: "vpn-gateway" });
  });
  it("says so when a block added later makes two of the VPCs overlap", () => {
    const o = dc();
    const data = vpcWith(o.n, "data", 2);
    o.n.go((t) => aws.associateDxGateway(t, o.dxg, data.vgw, ["10.0.0.0/8"]));
    o.n.go((t) => aws.setAllowedPrefixes(t, o.dxg, o.vgw, ["10.0.0.0/8"]));
    for (const id of [o.vpc, data.vpc]) o.n.go((t) => aws.associateVpcCidr(t, id, "10.9.0.0/16"));
    expect(last(o.inn("10.9.1.10"))?.code).toBe("not-simulated");
    expect(o.inn().ok).toBe(true);
    expect(aws.validate(o.n.t)).toEqual([]);
  });
  it("shares the traffic between two virtual interfaces with the same route", () => {
    const o = dc();
    const line = o.n.go((t) => aws.createDxConnection(t, { name: "second-line", bandwidth: "1Gbps" }));
    const vif = o.n.go((t) => aws.createPrivateVif(t, { name: "second-vif", connectionId: line, vlan: 101, bgpAsn: 65000, customerGatewayId: o.cgw, dxGatewayId: o.dxg }));
    o.n.go((t) => aws.setDxLink(t, line, true)); o.n.go((t) => aws.setVifBgp(t, vif, true));
    expect(o.out().ok && o.inn().ok).toBe(true);
    expect(text(o.out())).toContain("ECMP");
    o.n.go((t) => aws.setDxLink(t, o.line, false));
    expect(o.out().ok && o.inn().ok).toBe(true);
    expect(text(o.out())).toContain("second-vif");
  });
});

describe("two sites with the same block", () => {
  it("doesn't guess which one AWS sends to", () => {
    const o = dc();
    const twin = o.n.go((t) => aws.createCustomerGateway(t, { name: "twin", ipAddress: "198.51.100.88", siteCidrs: ["192.168.0.0/16"] }));
    const vif = o.n.go((t) => aws.createPrivateVif(t, { name: "twin-vif", connectionId: o.line, vlan: 102, bgpAsn: 65001, customerGatewayId: twin, dxGatewayId: o.dxg }));
    o.n.go((t) => aws.setVifBgp(t, vif, true));
    expect(last(o.out())).toMatchObject({ kind: "vpn-gateway", code: "not-simulated" });
    expect(last(o.inn())).toMatchObject({ kind: "vpn-gateway", code: "not-simulated", reply: true });
  });
});

// "BGP propagated routes from an Direct Connect connection", then static VPN routes, then VPN routes by BGP: https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-route-priority.html
describe("with a VPN connection beside it", () => {
  for (const fixed of [true, false]) it(`prefers Direct Connect over ${fixed ? "static" : "BGP"} routes, and falls back on the VPN`, () => {
    const o = dc();
    o.vpn(fixed ? { staticRoutesOnly: true, staticRoutes: ["192.168.0.0/16"] } : {});
    expect(aws.vpnGatewayRoutes(o.n.t, o.vgw).map((r) => r.connection.id.split("-")[0])).toEqual(["dxvif", "vpn"]);
    for (const tr of [o.out(), o.inn()]) { expect(tr.ok).toBe(true); expect(tr.steps.some((s) => s.kind === "vpn-connection")).toBe(false); }
    expect(text(o.out())).toContain("Direct Connect is preferred over VPN");
    o.n.go((t) => aws.setDxLink(t, o.line, false));
    for (const tr of [o.out(), o.inn()]) { expect(tr.ok).toBe(true); expect(tr.steps.some((s) => s.kind === "virtual-interface")).toBe(false); }
    expect(aws.validate(o.n.t)).toEqual([]);
  });
  it("lets a more specific VPN route win, and the reply take the other way", () => {
    const o = dc();
    o.vpn({ staticRoutesOnly: true, staticRoutes: ["192.168.1.0/24"] });
    const tr = o.out();
    expect(tr.ok).toBe(true);
    expect(tr.steps.filter((s) => s.kind === "vpn-connection").map((s) => !!s.reply)).toEqual([false]);
    expect(tr.steps.filter((s) => s.kind === "virtual-interface").map((s) => !!s.reply)).toEqual([true]);
    expect(text(tr)).toContain("asymmetric");
    expect(o.inn().ok).toBe(true);
  });
  it("isn't analyzed by Reachability Analyzer, which says so", () => {
    const o = dc();
    expect(aws.analyzeReachability(o.n.t, { source: o.app, destination: "192.168.1.20", protocol: "tcp", port: 445 }).status).toBe("not-simulated");
  });
  it("is there for an instance's terminal", () => {
    const o = dc();
    expect(aws.exampleCommands(o.n.t, o.n.t.instances[0])).toContain("nc -zv 192.168.1.20 445");
  });
});

// https://docs.aws.amazon.com/directconnect/latest/UserGuide/direct-connect-gateways-intro.html, "An exception to this rule, implemented in November 2021"
describe("two VPCs behind one Direct Connect gateway", () => {
  /** app (10.1.0.0/16) and data (10.2.0.0/16), and a data centre that advertises `cidrs`. */
  const two = (cidrs: string[]) => {
    const o = dc(), b = vpcWith(o.n, "data", 2);
    o.n.go((t) => aws.associateDxGateway(t, o.dxg, b.vgw, ["10.2.0.0/16"]));
    o.n.go((t) => aws.setSiteCidrs(t, o.cgw, cidrs));
    return { ...o, b, warnings: () => aws.dxGatewayWarnings(o.n.t, o.n.t.dxGateways[0]) };
  };
  it("can't reach each other when the site advertises only its own blocks", () => {
    const o = two(["192.168.0.0/16"]);
    expect(last(o.out(o.app, "10.2.1.10", 443))).toMatchObject({ kind: "route-table", code: "NO_ROUTE_TO_DESTINATION" });
    expect(o.warnings()).toEqual([]);
  });
  it("can when it advertises a block that includes both, which isn't simulated, and the gateway's page warns", () => {
    const o = two(["10.0.0.0/8", "192.168.0.0/16"]);
    const tr = o.out(o.app, "10.2.1.10", 443);
    expect(last(tr)).toMatchObject({ kind: "direct-connect-gateway", id: o.dxg, code: "not-simulated" });
    expect(tr.summary).toContain("another VPC behind the Direct Connect gateway");
    expect(o.warnings()).toHaveLength(1);
    expect(o.warnings()[0]).toContain("10.0.0.0/8");
    // The site itself, and an address that no VPC has, are as before.
    expect(o.out().ok).toBe(true);
    expect(last(o.out(o.app, "10.9.1.10", 443))).toMatchObject({ kind: "on-premises", code: "NO_PATH" });
  });
  it("isn't about a more specific block, or about a virtual interface straight to the virtual private gateway", () => {
    const o = two(["10.2.1.0/24", "192.168.0.0/16"]);
    expect(last(o.out(o.app, "10.2.1.10", 443))?.kind).toBe("on-premises");
    expect(o.warnings()).toEqual([]);
    const d = dc({ direct: true });
    vpcWith(d.n, "data", 2);
    d.n.go((t) => aws.setSiteCidrs(t, d.cgw, ["10.0.0.0/8", "192.168.0.0/16"]));
    expect(last(d.out(d.app, "10.2.1.10", 443))?.kind).toBe("on-premises");
  });
});

describe("saves and exports", () => {
  it("fills in what a save from before 6.2 lacks", () => {
    const { dxConnections: _c, virtualInterfaces: _v, dxGateways: _g, ...old } = aws.emptyTopology();
    expect(aws.normaliseTopology(old)).toEqual(aws.emptyTopology());
  });
  it("finds what the actions would never have made", () => {
    const o = dc();
    const broken = structuredClone(o.n.t);
    broken.virtualInterfaces[0].vlan = 5000;
    broken.dxGateways[0].associations[0].vpnGatewayId = "vgw-gone";
    expect(aws.validate(broken).map((e) => e.code)).toEqual([BAD, BAD]);
  });
  it("writes CloudFormation, with propagation after the association", () => {
    const o = dc();
    const { Resources: r } = yamlToJs(parseYaml(aws.toCloudFormation(o.n.t))) as { Resources: Record<string, { Type: string; DependsOn?: string | string[]; Properties: Record<string, unknown> }> };
    survives(o.n.t);
    const of = (type: string) => Object.entries(r).find(([, x]) => x.Type === `AWS::${type}`)!;
    const [line, connection] = of("DirectConnect::Connection"), [gateway, dxg] = of("DirectConnect::DirectConnectGateway"), [association, made] = of("DirectConnect::DirectConnectGatewayAssociation");
    expect(connection.Properties).toMatchObject({ ConnectionName: "dc-line", Location: "EqLD5", Bandwidth: "1Gbps" });
    expect(dxg.Properties).toMatchObject({ DirectConnectGatewayName: "dc-gateway", AmazonSideAsn: "64512" });
    expect(made.Properties).toMatchObject({ AssociatedGatewayId: { Ref: of("EC2::VPNGateway")[0] }, AllowedPrefixesToDirectConnectGateway: ["10.1.0.0/16"] });
    expect(of("DirectConnect::PrivateVirtualInterface")[1].Properties).toMatchObject({
      VirtualInterfaceName: "dc-vif", Vlan: "101", ConnectionId: { "Fn::GetAtt": [line, "ConnectionId"] }, DirectConnectGatewayId: { "Fn::GetAtt": [gateway, "DirectConnectGatewayId"] },
      BgpPeers: [{ AddressFamily: "ipv4", Asn: "65000", AmazonAddress: "169.254.100.1/29", CustomerAddress: "169.254.100.2/29" }],
    });
    expect(of("EC2::VPNGatewayRoutePropagation")[1].DependsOn).toContain(association);
  });
  it("writes Terraform", () => {
    const o = dc();
    const direct = dc({ direct: true });
    const out = aws.toTerraform(o.n.t);
    expect(() => parseHcl(out)).not.toThrow();
    for (const s of ['resource "aws_dx_connection" "dc_line"', 'resource "aws_dx_gateway" "dc_gateway"', 'resource "aws_dx_gateway_association" "dc_gateway_app_vgw"', 'resource "aws_dx_private_virtual_interface" "dc_vif"']) expect(out).toContain(s);
    expect(out).toMatch(/dx_gateway_id\s+= aws_dx_gateway\.dc_gateway\.id/);
    expect(out).toMatch(/depends_on\s+= \[aws_dx_gateway_association\.dc_gateway_app_vgw\]/);
    expect(aws.toTerraform(direct.n.t)).toMatch(/vpn_gateway_id\s+= aws_vpn_gateway\.app_vgw\.id/);
  });
});
