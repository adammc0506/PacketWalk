import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

const ALL = "0.0.0.0/0", DC = "192.168.0.0/16", BAD = "DirectConnectClientException";
const code = (r: aws.Result) => r.error?.code;
const last = (tr: aws.AwsTrace) => tr.steps.filter((s) => s.verdict === "fail").pop();
const at = (tr: aws.AwsTrace) => { const s = last(tr); return s && [s.kind, !!s.reply, s.code]; };
const text = (tr: aws.AwsTrace) => tr.steps.map((s) => s.detail).join("\n");
/** Which links a trace used, for the request and for the reply. */
const links = (tr: aws.AwsTrace) => tr.steps.filter((s) => s.kind === "virtual-interface" || s.kind === "vpn-connection").map((s) => s.kind);

/** Two VPCs, app 10.0.0.0/16 and data 10.2.0.0/16 as in allowed-to-prefixes.html, on one transit gateway with a data centre, 192.168.0.0/16, over Direct Connect. */
function hub(o: { allowed?: string[]; up?: boolean; associate?: boolean } = {}) {
  let t = aws.emptyTopology();
  const go = (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); t = r.topology; return r.id ?? ""; };
  const tgw = go((x) => aws.createTransitGateway(x, { name: "hub" }));
  const place = (name: string, n: number) => {
    const vpc = go((x) => aws.createVpc(x, { name, cidr: `10.${n}.0.0/16` }));
    const subnet = go((x) => aws.createSubnet(x, { name: `${name}-a`, vpcId: vpc, cidr: `10.${n}.1.0/24` }));
    const link = go((x) => aws.createSubnet(x, { name: `${name}-tgw`, vpcId: vpc, cidr: `10.${n}.9.0/28` }));
    const attachment = go((x) => aws.createVpcAttachment(x, { name, transitGatewayId: tgw, vpcId: vpc, subnetIds: [link] }));
    go((x) => aws.createRoute(x, t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId, { destination: ALL, transitGatewayId: tgw }));
    go((x) => aws.addSecurityGroupRule(x, t.securityGroups.find((g) => g.vpcId === vpc)!.id, "inbound", { protocol: "-1", peer: { cidr: DC } }));
    const instance = go((x) => aws.runInstance(x, { name: `${name}-1`, subnetId: subnet, privateIp: `10.${n}.1.10`, listening: [{ protocol: "tcp", port: 443 }] }));
    return { vpc, attachment, instance, ip: `10.${n}.1.10` };
  };
  const app = place("app", 0), data = place("data", 2);
  const site = (name: string, ipAddress: string) => go((x) => aws.createCustomerGateway(x, { name, ipAddress, siteCidrs: [DC] }));
  const cgw = site("dc", "198.51.100.77");
  const host = go((x) => aws.addSiteHost(x, cgw, { name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }));
  const line = go((x) => aws.createDxConnection(x, { name: "dc-line", bandwidth: "1Gbps" }));
  const dxg = go((x) => aws.createDxGateway(x, { name: "to-hub", amazonSideAsn: 65030 }));
  const attachment = o.associate === false ? "" : go((x) => aws.associateDxGateway(x, dxg, tgw, o.allowed ?? ["10.0.0.0/8"]));
  const addVif = (name: string, vlan: number, more: Partial<aws.TransitVifInput> = {}) => { const id = go((x) => aws.createTransitVif(x, { name, connectionId: line, vlan, bgpAsn: 65020, customerGatewayId: cgw, dxGatewayId: dxg, ...more })); go((x) => aws.setVifBgp(x, id, true)); return id; };
  const vif = addVif("dc-vif", 899);
  if (o.up !== false) go((x) => aws.setDxLink(x, line, true));
  const main = t.transitGatewayRouteTables[0].id;
  return {
    get t() { return t; }, go, tgw, app, data, cgw, host, line, dxg, vif, attachment, main, site, addVif,
    routes: (id = main) => aws.tgwRoutesOf(t, t.transitGatewayRouteTables.find((r) => r.id === id)!),
    learned: () => aws.deviceRoutesOf(t, t.customerGateways[0]).map((r) => r.destination),
    out: (source = app.instance, ip = "192.168.1.20", port = 445) => aws.walk(t, { source, destinationIp: ip, protocol: "tcp", port }),
    inn: (ip = app.ip, port = 443) => aws.walk(t, { source: host, destinationIp: ip, protocol: "tcp", port }),
    vpn: (fixed = false) => { const id = go((x) => aws.createVpnConnection(x, { name: "backup", customerGatewayId: cgw, transitGatewayId: tgw, staticRoutesOnly: fixed })); go((x) => aws.setTunnels(x, id, [true, true])); return { id, attachment: t.transitGatewayVpnAttachments.find((a) => a.vpnConnectionId === id)!.id }; },
  };
}
type Hub = ReturnType<typeof hub>;

// https://docs.aws.amazon.com/directconnect/latest/APIReference/API_CreateTransitVirtualInterface.html and https://docs.aws.amazon.com/directconnect/latest/UserGuide/limits.html
describe("transit virtual interfaces", () => {
  const make = (h: Hub, more: Partial<aws.TransitVifInput> = {}) => aws.createTransitVif(h.t, { name: "second", connectionId: h.line, vlan: 900, bgpAsn: 65020, customerGatewayId: h.cgw, dxGatewayId: h.dxg, ...more });
  it("ends at a Direct Connect gateway, with another ASN than its own", () => {
    const h = hub();
    expect(h.t.virtualInterfaces[0]).toMatchObject({ type: "transit", dxGatewayId: h.dxg, vlan: 899 });
    expect(make(h).error).toBeUndefined();
    for (const more of [{ dxGatewayId: "" }, { dxGatewayId: "gone" }, { bgpAsn: 65030 }, { vlan: 899 }, { vlan: 4095 }]) expect(code(make(h, more)), JSON.stringify(more)).toBe(BAD);
    const vgw = h.go((t) => aws.createVpnGateway(t));
    expect(code(aws.createTransitVif(h.t, { name: "x", connectionId: h.line, vlan: 900, bgpAsn: 65020, customerGatewayId: h.cgw, dxGatewayId: "", vpnGatewayId: vgw } as aws.TransitVifInput))).toBe(BAD);
  });
  it("is there 4 times on a connection at most, and 51 times together with private ones", () => {
    const h = hub();
    for (let i = 1; i < 4; i++) h.addVif(`t${i}`, 899 + i);
    expect(make(h, { vlan: 950 }).error?.message).toContain("at most 4 transit");
    const vgw = h.go((t) => aws.createVpnGateway(t));
    const one = (n: number) => aws.createPrivateVif(h.t, { name: `p${n}`, connectionId: h.line, vlan: n, bgpAsn: 65020, customerGatewayId: h.cgw, vpnGatewayId: vgw });
    for (let n = 1; n <= 47; n++) h.go(() => one(n));
    expect(one(48).error?.message).toContain("at most 51");
    expect(aws.validate(h.t)).toEqual([]);
  });
});

// https://docs.aws.amazon.com/directconnect/latest/UserGuide/direct-connect-transit-gateways.html
describe("a transit gateway with a Direct Connect gateway", () => {
  it("gets an attachment, by its own defaults", () => {
    const h = hub();
    expect(h.t.transitGatewayDxAttachments).toEqual([{ id: h.attachment, tags: [], transitGatewayId: h.tgw, dxGatewayId: h.dxg, allowedPrefixes: ["10.0.0.0/8"], routeTableId: h.main }]);
    expect(h.t.transitGatewayRouteTables[0].propagatingIds).toContain(h.attachment);
    expect(aws.validate(h.t)).toEqual([]);
  });
  it("needs another ASN: \"if you use the default ASN 64512 for both\" the request fails", () => {
    const h = hub();
    const same = h.go((t) => aws.createDxGateway(t, { name: "default" }));
    expect(aws.associateDxGateway(h.t, same, h.tgw, ["10.0.0.0/8"]).error).toMatchObject({ code: BAD, message: expect.stringContaining("64512") });
  });
  it("doesn't share it with virtual private gateways or private virtual interfaces", () => {
    const h = hub({ associate: false });
    const vgw = h.go((t) => aws.createVpnGateway(t, { amazonSideAsn: 64600 }));
    h.go((t) => aws.attachVpnGateway(t, vgw, h.app.vpc));
    const privately = (dxGatewayId: string) => aws.createPrivateVif(h.t, { name: "p", connectionId: h.line, vlan: 5, bgpAsn: 65020, customerGatewayId: h.cgw, dxGatewayId });
    // The transit virtual interface is enough to rule the others out.
    expect(code(aws.associateDxGateway(h.t, h.dxg, vgw, ["10.0.0.0/8"]))).toBe(BAD);
    expect(code(privately(h.dxg))).toBe(BAD);
    h.go((t) => aws.associateDxGateway(t, h.dxg, h.tgw, ["10.0.0.0/8"]));
    expect(aws.associateDxGateway(h.t, h.dxg, vgw, ["10.0.0.0/8"]).error?.message).toContain("transit gateway");
    expect(privately(h.dxg).error?.message).toContain("transit gateway");
    // And the other way round.
    const other = h.go((t) => aws.createDxGateway(t, { name: "other", amazonSideAsn: 65031 }));
    h.go(() => privately(other));
    expect(aws.associateDxGateway(h.t, other, h.tgw, ["10.0.0.0/8"]).error?.message).toContain("private virtual interface");
    h.go((t) => aws.associateDxGateway(t, other, vgw, ["10.0.0.0/8"]));
    h.go((t) => aws.deleteVif(t, t.virtualInterfaces[1].id));
    expect(aws.associateDxGateway(h.t, other, h.tgw, ["10.0.0.0/8"]).error?.message).toContain("virtual private gateway");
    expect(code(aws.createTransitVif(h.t, { name: "x", connectionId: h.line, vlan: 6, bgpAsn: 65020, customerGatewayId: h.cgw, dxGatewayId: other }))).toBe(BAD);
  });
  it("has allowed prefixes: at least one, at most 200, and none that overlaps with another transit gateway's", () => {
    const h = hub({ allowed: ["10.0.0.0/16"] });
    const many = (n: number) => Array.from({ length: n }, (_, i) => `10.0.${i}.0/24`);
    for (const wrong of [[], ["nonsense"], many(201)]) expect(code(aws.setAllowedPrefixes(h.t, h.dxg, h.tgw, wrong))).toBe(BAD);
    expect(aws.setAllowedPrefixes(h.t, h.dxg, h.tgw, many(200)).error).toBeUndefined();
    const second = h.go((t) => aws.createTransitGateway(t, { name: "second" }));
    expect(code(aws.associateDxGateway(h.t, h.dxg, second, [ALL]))).toBe(BAD);
    h.go((t) => aws.associateDxGateway(t, h.dxg, second, ["10.9.0.0/16"]));
    expect(code(aws.setAllowedPrefixes(h.t, h.dxg, h.tgw, ["10.0.0.0/8"]))).toBe(BAD);
    expect(code(aws.associateDxGateway(h.t, h.dxg, second, ["10.10.0.0/16"]))).toBe(BAD);
    expect(aws.validate(h.t)).toEqual([]);
  });
  it("takes six transit gateways at most", () => {
    const h = hub({ allowed: ["10.0.0.0/16"] });
    const more = Array.from({ length: 6 }, (_, i) => ({ id: `tgw-${i}`, tags: [], }));
    const t = { ...h.t, transitGateways: [...h.t.transitGateways, ...more], transitGatewayDxAttachments: [...h.t.transitGatewayDxAttachments, ...more.slice(0, 5).map((g, i) => ({ id: `a${i}`, tags: [], transitGatewayId: g.id, dxGatewayId: h.dxg, allowedPrefixes: [`172.16.${i}.0/24`] }))] };
    expect(aws.associateDxGateway(t, h.dxg, "tgw-5", ["172.17.0.0/24"]).error?.message).toContain("at most 6");
  });
  it("keeps both gateways until they're disassociated, and then leaves static routes as blackholes", () => {
    const h = hub();
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: "172.16.0.0/12", attachmentId: h.attachment }));
    expect(code(aws.deleteTransitGateway(h.t, h.tgw))).toBe("DependencyViolation");
    h.go((t) => aws.deleteVif(t, h.vif));
    expect(aws.deleteDxGateway(h.t, h.dxg).error?.message).toContain(h.tgw);
    h.go((t) => aws.disassociateDxGateway(t, h.dxg, h.tgw));
    expect(h.t.transitGatewayDxAttachments).toEqual([]);
    expect(h.t.transitGatewayRouteTables[0].propagatingIds).not.toContain(h.attachment);
    expect(h.routes().find((r) => r.destination === "172.16.0.0/12")?.state).toBe("blackhole");
    h.go((t) => aws.deleteDxGateway(t, h.dxg));
    expect(aws.validate(h.t)).toEqual([]);
  });
});

// The three examples under "Transit Gateway associations", for a VPC 10.0.0.0/16: https://docs.aws.amazon.com/directconnect/latest/UserGuide/allowed-to-prefixes.html
describe("allowed prefixes, with a transit gateway", () => {
  for (const prefix of ["22.0.0.0/24", "10.0.0.0/24", "10.0.0.0/8"]) it(`advertises ${prefix} as it is`, () => expect(hub({ allowed: [prefix] }).learned()).toEqual([prefix]));
  it("breaks both directions when none includes the VPC's address, and says which are advertised", () => {
    const h = hub({ allowed: ["10.0.0.0/24"] });
    expect(at(h.inn())).toEqual(["direct-connect-gateway", false, "NO_PATH"]);
    expect(at(h.out())).toEqual(["direct-connect-gateway", true, "NO_PATH"]);
    expect(last(h.inn())?.detail).toContain("advertises 10.0.0.0/24");
    h.go((t) => aws.setAllowedPrefixes(t, h.dxg, h.tgw, ["10.0.0.0/16"]));
    expect(h.inn().ok && h.out().ok).toBe(true);
    // The other VPC needs one too.
    expect(at(h.inn(h.data.ip))).toEqual(["direct-connect-gateway", false, "NO_PATH"]);
  });
  it("brings traffic to the transit gateway for an address no VPC has, which has no route for it", () => {
    expect(at(hub().inn("10.77.0.5"))).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
  });
});

describe("traffic over a transit virtual interface", () => {
  it("goes both ways, between the data centre and every VPC", () => {
    const h = hub();
    for (const tr of [h.out(), h.out(h.data.instance), h.inn(), h.inn(h.data.ip)]) { expect(tr.summary).toBeTruthy(); expect(tr.ok).toBe(true); expect(links(tr)).toEqual(["virtual-interface", "virtual-interface"]); }
    expect(text(h.out())).toContain("transit virtual interface, VLAN 899");
    expect(h.routes().find((r) => r.destination === DC)).toMatchObject({ type: "propagated", attachmentId: h.attachment, state: "active" });
  });
  it("needs the link and the BGP session: without them nothing is propagated", () => {
    const h = hub({ up: false });
    expect(h.routes().some((r) => r.destination === DC)).toBe(false);
    expect(at(h.out())).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
    expect(last(h.out())?.detail).toContain("dc-vif is down");
    expect(at(h.inn())).toEqual(["virtual-interface", false, "NO_PATH"]);
  });
  it("follows the transit gateway's route tables, in both directions", () => {
    const h = hub();
    h.go((t) => aws.setTgwPropagation(t, h.main, h.attachment, false));
    expect(at(h.out())).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
    expect(at(h.inn())).toEqual(["transit-gateway-route-table", true, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
    h.go((t) => aws.setTgwPropagation(t, h.main, h.attachment, true));
    // A table of its own for what comes from on premises, with the way to app only.
    const own = h.go((t) => aws.createTgwRouteTable(t, { name: "from-dc", transitGatewayId: h.tgw }));
    h.go((t) => aws.disassociateTgwRouteTable(t, h.main, h.attachment));
    expect(at(h.inn())).toEqual(["transit-gateway-attachment", false, "TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION"]);
    h.go((t) => aws.associateTgwRouteTable(t, own, h.attachment));
    h.go((t) => aws.setTgwPropagation(t, own, h.app.attachment, true));
    expect(h.inn().ok && h.out().ok).toBe(true);
    expect(at(h.inn(h.data.ip))).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
    expect(at(h.out(h.data.instance))).toEqual(["transit-gateway-route-table", true, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
  });
  it("takes a static route to the Direct Connect gateway, but only as far as the routers there advertise", () => {
    const h = hub();
    h.go((t) => aws.setTgwPropagation(t, h.main, h.attachment, false));
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: ALL, attachmentId: h.attachment }));
    expect(h.out().ok && h.inn().ok).toBe(true);
    expect(at(h.out(h.app.instance, "172.16.0.9"))).toEqual(["direct-connect-gateway", false, "NO_PATH"]);
    h.go((t) => aws.setVifBgp(t, h.vif, false));
    expect(at(h.out())).toEqual(["virtual-interface", false, "NO_PATH"]);
  });
  it("shares traffic between two virtual interfaces of one Direct Connect gateway", () => {
    const h = hub();
    h.addVif("dc-vif-2", 900);
    expect(h.out().ok && h.inn().ok).toBe(true);
    expect(text(h.out())).toContain("ECMP");
    h.go((t) => aws.setVifBgp(t, h.vif, false));
    expect(h.out().ok && h.inn().ok).toBe(true);
    expect(text(h.out())).toContain("dc-vif-2");
  });
  it("shares it between two Direct Connect gateways only when the AS paths are the same", () => {
    const pair = (asn: number) => { const h = hub(); const g = h.go((t) => aws.createDxGateway(t, { name: "to-hub-2", amazonSideAsn: asn })); const a = h.go((t) => aws.associateDxGateway(t, g, h.tgw, ["10.0.0.0/8"])); h.addVif("dc-vif-2", 900, { dxGatewayId: g }); return { h, a }; };
    const same = pair(65030), other = pair(65031);
    expect(same.h.routes().find((r) => r.destination === DC)?.also).toEqual([same.a]);
    expect(other.h.routes().find((r) => r.destination === DC)).toMatchObject({ attachmentId: other.h.attachment });
    expect(other.h.routes().find((r) => r.destination === DC)?.also).toBeUndefined();
    for (const { h } of [same, other]) expect(h.out().ok && h.inn().ok).toBe(true);
    expect(text(same.h.out())).toContain("ECMP");
  });
  it("doesn't guess between two sites with the same block", () => {
    const h = hub();
    h.addVif("twin-vif", 900, { customerGatewayId: h.site("twin", "198.51.100.88") });
    expect(at(h.out())).toEqual(["direct-connect-gateway", false, "not-simulated"]);
    expect(at(h.inn())).toEqual(["direct-connect-gateway", true, "not-simulated"]);
  });
  it("isn't analyzed by Reachability Analyzer, and is offered in the terminal", () => {
    const h = hub();
    expect(aws.analyzeReachability(h.t, { source: h.app.instance, destination: "192.168.1.20", protocol: "tcp", port: 445 }).status).toBe("not-simulated");
    expect(aws.exampleCommands(h.t, h.t.instances[0])).toContain("nc -zv 192.168.1.20 445");
  });
});

// "Direct Connect gateway-propagated routes" before "Site-to-Site VPN-propagated routes": https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
describe("with a VPN connection on the same transit gateway", () => {
  it("prefers Direct Connect for the same prefixes, shows only that route, and falls back on the VPN", () => {
    // "Advertise the same prefix" on both: https://repost.aws/knowledge-center/dx-configure-dx-and-vpn-failover-tgw
    const h = hub({ allowed: ["10.0.0.0/16", "10.2.0.0/16"] });
    const v = h.vpn();
    expect(h.routes().filter((r) => r.destination === DC).map((r) => r.attachmentId)).toEqual([h.attachment]);
    for (const tr of [h.out(), h.inn(), h.inn(h.data.ip)]) { expect(tr.ok).toBe(true); expect(links(tr)).toEqual(["virtual-interface", "virtual-interface"]); }
    expect(text(h.out())).toContain("Direct Connect is preferred over VPN");
    h.go((t) => aws.setDxLink(t, h.line, false));
    expect(h.routes().filter((r) => r.destination === DC).map((r) => r.attachmentId)).toEqual([v.attachment]);
    for (const tr of [h.out(), h.inn(), h.inn(h.data.ip)]) { expect(tr.ok).toBe(true); expect(links(tr)).toEqual(["vpn-connection", "vpn-connection"]); }
    expect(aws.validate(h.t)).toEqual([]);
  });
  it("lets the router prefer the VPN when the allowed prefix is wider than what the VPN advertises", () => {
    // "The CIDRs advertised over VPN are more specific than the CIDRs advertised over Direct Connect", so "the customer gateway prioritizes the VPN".
    const h = hub({ allowed: ["10.0.0.0/8"] });
    h.vpn();
    for (const [tr, way] of [[h.inn(), ["vpn-connection", "virtual-interface"]], [h.out(), ["virtual-interface", "vpn-connection"]]] as const) {
      expect(tr.ok).toBe(true);
      expect(links(tr)).toEqual(way);
      expect(text(tr)).toContain("asymmetric");
    }
  });
  it("puts a static route to the VPN connection before what Direct Connect propagates", () => {
    const h = hub({ allowed: ["10.0.0.0/16"] });
    const v = h.vpn(true);
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: DC, attachmentId: v.attachment }));
    expect(h.routes().find((r) => r.destination === DC)).toMatchObject({ type: "static", attachmentId: v.attachment });
    expect(links(h.out())).toEqual(["vpn-connection", "virtual-interface"]);
    expect(h.out().ok).toBe(true);
  });
  it("sends the reply by the route table of the attachment it comes in on", () => {
    const h = hub({ allowed: ["10.0.0.0/16"] });
    const v = h.vpn(true);
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: DC, attachmentId: v.attachment }));
    const empty = h.go((t) => aws.createTgwRouteTable(t, { name: "empty", transitGatewayId: h.tgw }));
    h.go((t) => aws.disassociateTgwRouteTable(t, h.main, h.attachment));
    h.go((t) => aws.associateTgwRouteTable(t, empty, h.attachment));
    expect(at(h.out())).toEqual(["transit-gateway-route-table", true, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
  });
  it("doesn't tell a router over VPN what it said itself over Direct Connect", () => {
    const h = hub();
    h.vpn();
    expect(h.learned()).not.toContain(DC);
  });
});

describe("a way through each kind of gateway", () => {
  it("says that a reply by the other kind isn't simulated", () => {
    const h = hub({ allowed: ["10.0.0.0/8"] });
    const vgw = h.go((t) => aws.createVpnGateway(t, { amazonSideAsn: 64600 }));
    h.go((t) => aws.attachVpnGateway(t, vgw, h.app.vpc));
    h.go((t) => aws.createPrivateVif(t, { name: "direct", connectionId: h.line, vlan: 7, bgpAsn: 65020, customerGatewayId: h.cgw, vpnGatewayId: vgw }));
    h.go((t) => aws.setVifBgp(t, t.virtualInterfaces[1].id, true));
    // Out by the default route to the transit gateway, back by the VPC's own, more specific block.
    expect(at(h.out())).toEqual(["customer-gateway", true, "not-simulated"]);
  });
});

// https://docs.aws.amazon.com/directconnect/latest/UserGuide/direct-connect-gateways-intro.html: it "does not prevent traffic from being sent from one gateway association back to the gateway association itself"
describe("VPCs kept apart by the transit gateway, and a wide block from on premises", () => {
  it("can still meet at the Direct Connect gateway, which isn't simulated", () => {
    const h = hub();
    h.go((t) => aws.setTgwPropagation(t, h.main, h.data.attachment, false));
    expect(h.out(h.app.instance, h.data.ip, 443).ok).toBe(false);
    expect(last(h.out(h.app.instance, h.data.ip, 443))?.code).not.toBe("not-simulated");
    expect(aws.dxGatewayWarnings(h.t, h.t.dxGateways[0])).toEqual([]);
    h.go((t) => aws.setSiteCidrs(t, h.cgw, ["10.0.0.0/8", DC]));
    expect(last(h.out(h.app.instance, h.data.ip, 443))).toMatchObject({ kind: "direct-connect-gateway", code: "not-simulated" });
    expect(aws.dxGatewayWarnings(h.t, h.t.dxGateways[0])[0]).toContain("blackhole");
    expect(h.out().ok).toBe(true);
  });
});

describe("saves and exports", () => {
  it("fills in what a save from before 6.2b lacks", () => {
    const { transitGatewayDxAttachments: _none, ...old } = aws.emptyTopology();
    expect(aws.normaliseTopology(old)).toEqual(aws.emptyTopology());
  });
  it("finds what the actions would never have made", () => {
    const h = hub();
    const broken = structuredClone(h.t);
    broken.dxGateways[0].amazonSideAsn = 64512;
    broken.transitGatewayDxAttachments[0].routeTableId = "tgw-rtb-gone";
    expect(aws.validate(broken)).toHaveLength(2);
    expect(aws.validate({ ...h.t, transitGatewayDxAttachments: [] }).length).toBeGreaterThan(0);
  });
  it("writes CloudFormation, with the attachment's id as a parameter", () => {
    const h = hub();
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: "172.16.0.0/12", attachmentId: h.attachment }));
    const out = aws.toCloudFormation(h.t);
    survives(h.t);
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/dx-transit.yaml`, out);
    const { Resources: r, Parameters: p } = yamlToJs(parseYaml(out)) as { Parameters: Record<string, { Default?: string }>; Resources: Record<string, { Type: string; Condition?: string; Properties: Record<string, unknown> }> };
    const of = (type: string) => Object.entries(r).filter(([, x]) => x.Type === `AWS::${type}`);
    const [[gateway]] = of("DirectConnect::DirectConnectGateway");
    expect(of("DirectConnect::TransitVirtualInterface")[0][1].Properties).toMatchObject({ VirtualInterfaceName: "dc-vif", Vlan: "899", DirectConnectGatewayId: { "Fn::GetAtt": [gateway, "DirectConnectGatewayId"] }, BgpPeers: [{ AddressFamily: "ipv4", Asn: "65020" }] });
    expect(of("DirectConnect::DirectConnectGatewayAssociation")[0][1].Properties).toMatchObject({ AssociatedGatewayId: { Ref: of("EC2::TransitGateway")[0][0] }, AllowedPrefixesToDirectConnectGateway: ["10.0.0.0/8"] });
    const given = Object.keys(p).find((k) => k.endsWith("AttachmentId"))!;
    expect(p[given].Default).toBe("");
    const uses = Object.values(r).filter((x) => JSON.stringify(x.Properties).includes(given));
    expect(uses.map((x) => x.Type.split("::")[2]).sort()).toEqual(["TransitGatewayRoute", "TransitGatewayRouteTableAssociation", "TransitGatewayRouteTablePropagation"]);
    expect(uses.every((x) => x.Condition)).toBe(true);
  });
  it("writes Terraform, tags of the attachment included", () => {
    const h = hub();
    h.go((t) => aws.setTags(t, h.attachment, [{ key: "Name", value: "dc" }]));
    const out = aws.toTerraform(h.t);
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/dx-transit.tf`, out);
    expect(() => parseHcl(out)).not.toThrow();
    expect(out).toContain('resource "aws_dx_transit_virtual_interface" "dc_vif"');
    expect(out).toMatch(/associated_gateway_id\s+= aws_ec2_transit_gateway\.hub\.id/);
    expect(out.match(/= aws_dx_gateway_association\.to_hub_hub\.transit_gateway_attachment_id/g)).toHaveLength(3);
  });
});
