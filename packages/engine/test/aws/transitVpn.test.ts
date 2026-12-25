import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

const ALL = "0.0.0.0/0", OFFICE = "192.168.0.0/16";
const code = (r: aws.Result) => r.error?.code;
const last = (tr: aws.AwsTrace) => tr.steps.filter((s) => s.verdict === "fail").pop();
const at = (tr: aws.AwsTrace) => { const s = last(tr); return s && [s.kind, !!s.reply, s.code]; };

/** Two VPCs, app 10.1.0.0/16 and data 10.2.0.0/16, on one transit gateway with an office, 192.168.0.0/16. Everybody reaches everybody, unless told otherwise. */
function hub(o: { static?: boolean; up?: boolean; routes?: boolean; defaults?: boolean; ecmp?: boolean } = {}) {
  let t = aws.emptyTopology();
  const go = (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); t = r.topology; return r.id ?? ""; };
  const tgw = go((x) => aws.createTransitGateway(x, { name: "hub", ...(o.defaults === false ? { defaultAssociation: false, defaultPropagation: false } : {}), vpnEcmp: o.ecmp }));
  const place = (name: string, n: number) => {
    const vpc = go((x) => aws.createVpc(x, { name, cidr: `10.${n}.0.0/16` }));
    const subnet = go((x) => aws.createSubnet(x, { name: `${name}-a`, vpcId: vpc, cidr: `10.${n}.1.0/24` }));
    const link = go((x) => aws.createSubnet(x, { name: `${name}-tgw`, vpcId: vpc, cidr: `10.${n}.9.0/28` }));
    const attachment = go((x) => aws.createVpcAttachment(x, { name, transitGatewayId: tgw, vpcId: vpc, subnetIds: [link] }));
    const table = t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
    if (o.routes !== false) go((x) => aws.createRoute(x, table, { destination: ALL, transitGatewayId: tgw }));
    const group = t.securityGroups.find((g) => g.vpcId === vpc)!.id;
    go((x) => aws.addSecurityGroupRule(x, group, "inbound", { protocol: "-1", peer: { cidr: OFFICE } }));
    const instance = go((x) => aws.runInstance(x, { name: `${name}-1`, subnetId: subnet, privateIp: `10.${n}.1.10`, listening: [{ protocol: "tcp", port: 443 }] }));
    return { vpc, subnet, link, attachment, table, group, instance, ip: `10.${n}.1.10` };
  };
  const app = place("app", 1), data = place("data", 2);
  const cgw = go((x) => aws.createCustomerGateway(x, { name: "office", ipAddress: "198.51.100.77", siteCidrs: [OFFICE] }));
  const host = go((x) => aws.addSiteHost(x, cgw, { name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }));
  const vpn = go((x) => aws.createVpnConnection(x, { name: "to-office", customerGatewayId: cgw, transitGatewayId: tgw, staticRoutesOnly: !!o.static }));
  if (o.up !== false) go((x) => aws.setTunnels(x, vpn, [true, true]));
  const attachment = t.transitGatewayVpnAttachments[0].id;
  const main = t.transitGatewayRouteTables[0]?.id;
  if (o.static) go((x) => aws.createTgwRoute(x, main, { destination: OFFICE, attachmentId: attachment }));
  return {
    get t() { return t; }, go, tgw, app, data, cgw, host, vpn, attachment, main,
    routes: (id = main) => aws.tgwRoutesOf(t, t.transitGatewayRouteTables.find((r) => r.id === id)!),
    out: (source = app.instance, port = 445, flow?: number) => aws.walk(t, { source, destinationIp: "192.168.1.20", protocol: "tcp", port, flow }),
    inn: (ip = app.ip, port = 443) => aws.walk(t, { source: host, destinationIp: ip, protocol: "tcp", port }),
  };
}

// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpnConnection.html and https://docs.aws.amazon.com/vpc/latest/tgw/tgw-vpn-attachments.html
describe("a VPN connection on a transit gateway", () => {
  it("comes with an attachment, by the transit gateway's defaults", () => {
    const h = hub();
    expect(h.t.transitGatewayVpnAttachments).toEqual([{ id: h.attachment, tags: [], transitGatewayId: h.tgw, vpnConnectionId: h.vpn, routeTableId: h.main }]);
    expect(h.t.transitGatewayRouteTables[0].propagatingIds).toContain(h.attachment);
    expect(aws.validate(h.t)).toEqual([]);
    const bare = hub({ defaults: false });
    expect(bare.t.transitGatewayVpnAttachments[0].routeTableId).toBeUndefined();
  });
  it("needs one of the two gateways, and has no static routes of its own", () => {
    const h = hub({ static: true });
    const vgw = h.go((t) => aws.createVpnGateway(t));
    const base = { customerGatewayId: h.cgw };
    expect(code(aws.createVpnConnection(h.t, { ...base, vpnGatewayId: vgw, transitGatewayId: h.tgw }))).toBe("InvalidParameterCombination");
    expect(code(aws.createVpnConnection(h.t, base))).toBe("MissingParameter");
    expect(code(aws.createVpnConnection(h.t, { ...base, transitGatewayId: "tgw-0" }))).toBe("InvalidParameterValue");
    expect(code(aws.createVpnConnection(h.t, { ...base, transitGatewayId: h.tgw, staticRoutesOnly: true, staticRoutes: [OFFICE] }))).toBe("InvalidParameterValue");
    expect(code(aws.setVpnStaticRoutes(h.t, h.vpn, [OFFICE]))).toBe("InvalidParameterValue");
  });
  it("can be there twice for one customer gateway", () => {
    const h = hub();
    h.go((t) => aws.createVpnConnection(t, { customerGatewayId: h.cgw, transitGatewayId: h.tgw }));
    expect(h.t.transitGatewayVpnAttachments).toHaveLength(2);
    expect(aws.validate(h.t)).toEqual([]);
  });
  it("takes its attachment along when it goes, and leaves a static route as a blackhole", () => {
    const h = hub({ static: true });
    expect(code(aws.deleteTransitGateway(h.t, h.tgw))).toBe("DependencyViolation");
    h.go((t) => aws.deleteVpnConnection(t, h.vpn));
    expect(h.t.transitGatewayVpnAttachments).toEqual([]);
    expect(h.t.transitGatewayRouteTables[0].propagatingIds).toEqual([h.app.attachment, h.data.attachment]);
    expect(h.routes().find((r) => r.destination === OFFICE)?.state).toBe("blackhole");
    expect(at(h.out())).toEqual(["transit-gateway-route-table", false, "TGW_RTB_BAD_STATE_ROUTE"]);
    expect(aws.validate(h.t)).toEqual([]);
  });
  it("can be associated with another table, and tagged", () => {
    const h = hub();
    const other = h.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: h.tgw }));
    expect(code(aws.associateTgwRouteTable(h.t, other, h.attachment))).toBe("Resource.AlreadyAssociated");
    h.go((t) => aws.disassociateTgwRouteTable(t, h.main, h.attachment));
    expect(at(h.inn())).toEqual(["customer-gateway", false, "NO_ROUTE_TO_DESTINATION"]);
    h.go((t) => aws.associateTgwRouteTable(t, other, h.attachment));
    expect(code(aws.deleteTgwRouteTable(h.t, other))).toBe("DependencyViolation");
    h.go((t) => aws.setTags(t, h.attachment, [{ key: "Name", value: "office" }]));
    expect(h.t.transitGatewayVpnAttachments[0]).toMatchObject({ routeTableId: other, tags: [{ key: "Name", value: "office" }] });
  });
  it("is reported when something is missing", () => {
    const h = hub();
    expect(aws.validate({ ...h.t, transitGatewayVpnAttachments: [] }).length).toBeGreaterThan(0);
    expect(aws.validate({ ...h.t, vpnConnections: [] }).length).toBeGreaterThan(0);
  });
});

// https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html, "Route propagation" and "Route evaluation order"
describe("routes of a transit gateway over VPN", () => {
  it("are propagated with BGP, while the connection is up", () => {
    const h = hub();
    // The guide's example of a centralized router: every VPC and the VPN propagated.
    expect(h.routes().map((r) => [r.destination, r.type, r.attachmentId])).toEqual([["10.1.0.0/16", "propagated", h.app.attachment], ["10.2.0.0/16", "propagated", h.data.attachment], [OFFICE, "propagated", h.attachment]]);
    h.go((t) => aws.setTunnels(t, h.vpn, [false, true]));
    expect(h.routes()).toHaveLength(3);
    h.go((t) => aws.setTunnels(t, h.vpn, [false, false]));
    expect(h.routes()).toHaveLength(2);
  });
  it("aren't propagated with static routing", () => {
    const h = hub({ static: true });
    expect(h.routes().find((r) => r.destination === OFFICE)).toMatchObject({ type: "static", attachmentId: h.attachment, state: "active" });
    h.go((t) => aws.deleteTgwRoute(t, h.main, OFFICE));
    expect(h.routes().map((r) => r.destination)).toEqual(["10.1.0.0/16", "10.2.0.0/16"]);
    expect(at(h.out())).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
    expect(at(h.inn())).toEqual(["transit-gateway-route-table", true, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
  });
  it("lose to a static route and to a VPC's for the same block", () => {
    const h = hub();
    h.go((t) => aws.setSiteCidrs(t, h.cgw, [OFFICE, "10.2.0.0/16"]));
    expect(h.routes().filter((r) => r.destination === "10.2.0.0/16")).toEqual([{ destination: "10.2.0.0/16", type: "propagated", attachmentId: h.data.attachment, state: "active" }]);
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: OFFICE }));
    expect(h.routes().filter((r) => r.destination === OFFICE)).toEqual([{ destination: OFFICE, type: "static", state: "blackhole" }]);
  });
  it("are what the device learns with BGP: those of the associated table", () => {
    const h = hub();
    const learned = () => aws.deviceRoutesOf(h.t, h.t.customerGateways[0]).map((r) => r.destination);
    expect(learned()).toEqual(["10.1.0.0/16", "10.2.0.0/16"]);
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: "10.0.0.0/8", attachmentId: h.app.attachment }));
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: "10.9.0.0/16" }));
    expect(learned()).toEqual(["10.1.0.0/16", "10.2.0.0/16", "10.0.0.0/8"]);
    // Another office's blocks too, unless it has the same ASN: then the device sees its own in the AS path.
    const branch = (ip: string, bgpAsn: number, cidr: string) => { const c = h.go((t) => aws.createCustomerGateway(t, { ipAddress: ip, bgpAsn, siteCidrs: [cidr] })); const v = h.go((t) => aws.createVpnConnection(t, { customerGatewayId: c, transitGatewayId: h.tgw })); h.go((t) => aws.setTunnels(t, v, [true, true])); };
    branch("198.51.100.78", 65001, "172.16.0.0/16");
    branch("198.51.100.79", 65000, "172.17.0.0/16");
    expect(learned()).toContain("172.16.0.0/16");
    expect(learned()).not.toContain("172.17.0.0/16");
  });
  it("share the traffic when two connections advertise a block with one ASN and ECMP is on", () => {
    for (const ecmp of [true, false]) {
      const h = hub({ ecmp });
      const second = h.go((t) => aws.createVpnConnection(t, { customerGatewayId: h.cgw, transitGatewayId: h.tgw }));
      h.go((t) => aws.setTunnels(t, second, [true, true]));
      const other = h.t.transitGatewayVpnAttachments[1].id;
      const office = h.routes().filter((r) => r.destination === OFFICE);
      expect(office).toEqual([{ destination: OFFICE, type: "propagated", attachmentId: h.attachment, ...(ecmp ? { also: [other] } : {}), state: "active" }]);
      for (const tr of [h.out(), h.inn()]) expect(tr.ok, tr.summary).toBe(true);
      expect(h.out().steps.some((s) => s.detail.includes("ECMP"))).toBe(ecmp);
      // Which tunnel the device takes is its own business.
      expect(h.inn().steps.filter((s) => !s.reply && s.detail.includes("ECMP"))).toEqual([]);
      // One fails over to the other.
      h.go((t) => aws.setTunnels(t, h.vpn, [false, false]));
      expect(h.routes().find((r) => r.destination === OFFICE)?.attachmentId).toBe(other);
      for (const tr of [h.out(), h.inn()]) expect(tr.ok, tr.summary).toBe(true);
    }
  });
  it("don't use ECMP over different ASNs, and say so when two separate networks would share", () => {
    for (const [asn, ok] of [[65001, true], [65000, false]] as const) {
      const h = hub();
      const c = h.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.78", bgpAsn: asn, siteCidrs: [OFFICE] }));
      const v = h.go((t) => aws.createVpnConnection(t, { customerGatewayId: c, transitGatewayId: h.tgw }));
      h.go((t) => aws.setTunnels(t, v, [true, true]));
      expect(h.out().ok, String(asn)).toBe(ok);
      if (!ok) expect(last(h.out())?.code).toBe("not-simulated");
    }
  });
});

// https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html, its examples with a VPN attachment
describe("between on premises and several VPCs", () => {
  it("works both ways for both VPCs, with BGP and with static routing", () => {
    for (const s of [false, true]) {
      const h = hub({ static: s });
      for (const v of [h.app, h.data]) {
        const out = h.out(v.instance), inn = h.inn(v.ip);
        expect(out.ok, out.summary).toBe(true);
        expect(out.onPremises).toEqual({ hostId: h.host, sourceIp: v.ip });
        expect(out.hops).toEqual([h.tgw, h.vpn]);
        expect(out.path).toEqual([v.instance, h.tgw, h.cgw, h.host]);
        expect(inn.ok, inn.summary).toBe(true);
        expect(inn.delivered).toEqual({ instanceId: v.instance, sourceIp: "192.168.1.20" });
        expect(inn.path).toEqual([h.host, h.cgw, h.tgw, v.instance]);
        expect(inn.hops).toEqual([h.vpn, h.tgw]);
      }
      expect(h.out(h.app.instance, 80).symptom).toBe("refused");
      expect(h.inn(h.app.ip, 80).symptom).toBe("refused");
    }
  });
  it("keeps one VPC away from the office by the route tables", () => {
    const h = hub();
    // app only knows the office, and data only app: two tables of their own.
    const [forData, forVpn] = ["data", "vpn"].map((name) => h.go((t) => aws.createTgwRouteTable(t, { name, transitGatewayId: h.tgw })));
    const move = (attachment: string, to: string) => { h.go((t) => aws.disassociateTgwRouteTable(t, h.main, attachment)); h.go((t) => aws.associateTgwRouteTable(t, to, attachment)); };
    move(h.data.attachment, forData);
    move(h.attachment, forVpn);
    for (const table of [forData, forVpn]) h.go((t) => aws.setTgwPropagation(t, table, h.app.attachment, true));
    expect(h.out().ok).toBe(true);
    expect(h.inn().ok).toBe(true);
    expect(at(h.out(h.data.instance))).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
    // BGP doesn't even tell the device about it.
    expect(at(h.inn(h.data.ip))).toEqual(["customer-gateway", false, "NO_ROUTE_TO_DESTINATION"]);
    // Known on premises, but no way back.
    h.go((t) => aws.setTgwPropagation(t, forVpn, h.data.attachment, true));
    expect(at(h.inn(h.data.ip))).toEqual(["transit-gateway-route-table", true, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
  });
  it("says which connection is down", () => {
    const s = hub({ static: true, up: false });
    expect(at(s.out())).toEqual(["vpn-connection", false, "BAD_STATE_VPN"]);
    expect(at(s.inn())).toEqual(["vpn-connection", false, "BAD_STATE_VPN"]);
    expect(s.routes().find((r) => r.destination === OFFICE)?.state).toBe("blackhole");
    // With BGP the route isn't there any more.
    expect(hub({ up: false }).out().summary).toContain("The VPN connection to-office is down.");
    expect(at(hub({ up: false }).out())).toEqual(["transit-gateway-route-table", false, "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]);
  });
  it("needs a route in the VPC, and one on the device with static routing", () => {
    const h = hub({ static: true, routes: false });
    expect(at(h.out())).toEqual(["route-table", false, "NO_ROUTE_TO_DESTINATION"]);
    expect(at(h.inn())).toEqual(["route-table", true, "NO_ROUTE_TO_DESTINATION"]);
    const d = hub({ static: true });
    expect(d.t.vpnConnections[0].deviceRoutes).toEqual(["10.1.0.0/16", "10.2.0.0/16"]);
    d.go((t) => aws.setDeviceRoutes(t, d.vpn, ["10.2.0.0/16"]));
    expect(at(d.out())).toEqual(["customer-gateway", true, "NO_ROUTE_TO_DESTINATION"]);
    expect(d.out(d.data.instance).ok).toBe(true);
  });
  it("only leaves a zone where the VPC is attached, also for a reply", () => {
    const h = hub();
    const b = h.go((t) => aws.createSubnet(t, { vpcId: h.app.vpc, cidr: "10.1.2.0/24", az: "eu-west-2b" }));
    const i = h.go((t) => aws.runInstance(t, { subnetId: b, privateIp: "10.1.2.10", listening: [{ protocol: "tcp", port: 443 }] }));
    expect(at(h.out(i))).toEqual(["transit-gateway-attachment", false, "TGW_ROUTE_AZ_RESTRICTION"]);
    expect(at(h.inn("10.1.2.10"))).toEqual(["transit-gateway-attachment", true, "TGW_ROUTE_AZ_RESTRICTION"]);
  });
  // https://docs.aws.amazon.com/vpc/latest/tgw/tgw-nacls.html
  it("meets the network ACLs of the attachment's subnet and the instance's, both ways", () => {
    const h = hub();
    const make = (subnetId: string, blocked: "inbound" | "outbound", cidr: string) => {
      const acl = h.go((t) => aws.createNetworkAcl(t, { vpcId: h.app.vpc }));
      for (const d of ["inbound", "outbound"] as const) h.go((t) => aws.addNetworkAclEntry(t, acl, d, { number: 100, protocol: "-1", cidr: ALL, action: "allow" }));
      h.go((t) => aws.addNetworkAclEntry(t, acl, blocked, { number: 50, protocol: "-1", cidr, action: "deny" }));
      return aws.associateNetworkAcl(h.t, subnetId, acl);
    };
    const tests = (r: aws.Result) => { if (r.error) throw new Error(r.error.message); return [{ source: h.app.instance, destinationIp: "192.168.1.20", port: 445 }, { source: h.host, destinationIp: h.app.ip, port: 443 }].map((q) => at(aws.walk(r.topology, { ...q, protocol: "tcp" }))); };
    const fails = (reply: boolean) => ["network-acl", reply, "SUBNET_ACL_RESTRICTION"];
    // Into the transit gateway: the attachment subnet's inbound rules. Out of it: its outbound ones.
    expect(tests(make(h.app.link, "inbound", "10.1.1.0/24"))).toEqual([fails(false), fails(true)]);
    expect(tests(make(h.app.link, "outbound", "10.1.1.0/24"))).toEqual([fails(true), fails(false)]);
    expect(tests(make(h.app.link, "outbound", OFFICE))).toEqual([undefined, undefined]);
    expect(tests(make(h.app.subnet, "inbound", OFFICE))).toEqual([fails(true), fails(false)]);
    expect(tests(make(h.app.subnet, "outbound", OFFICE))).toEqual([fails(false), fails(true)]);
  });
  it("works for an instance in the attachment's own subnet", () => {
    const h = hub();
    const i = h.go((t) => aws.runInstance(t, { subnetId: h.app.link, privateIp: "10.1.9.10", listening: [{ protocol: "tcp", port: 443 }] }));
    expect(h.out(i).ok).toBe(true);
    expect(h.inn("10.1.9.10").ok).toBe(true);
  });
  it("checks the instance's security group", () => {
    const h = hub();
    const rule = h.t.securityGroups.find((g) => g.id === h.app.group)!.inbound.find((r) => "cidr" in r.peer && r.peer.cidr === OFFICE)!;
    h.go((t) => aws.deleteSecurityGroupRule(t, h.app.group, "inbound", rule.id));
    expect(at(h.inn())?.[0]).toBe("security-group");
    expect(h.out().ok).toBe(true);
  });
  it("shows the office the address of a private NAT gateway, and the reply gets back through it", () => {
    const h = hub();
    const nat = h.go((t) => aws.createNatGateway(t, { subnetId: h.app.link, connectivityType: "private" }));
    const table = h.go((t) => aws.createRouteTable(t, { vpcId: h.app.vpc }));
    h.go((t) => aws.createRoute(t, table, { destination: ALL, natGatewayId: nat }));
    h.go((t) => aws.associateRouteTable(t, h.app.subnet, table));
    const tr = h.out();
    expect(tr.ok, tr.summary).toBe(true);
    const { privateIp } = h.t.natGateways[0] as aws.ZonalNatGateway;
    expect(tr.onPremises?.sourceIp).toBe(privateIp);
    // A new connection from the office has no way back: that subnet's replies go to the NAT gateway.
    expect(at(h.inn())?.slice(0, 2)).toEqual(["route-table", true]);
  });
  it("says what isn't simulated or can't be reached", () => {
    const h = hub();
    // A static default route through app, whose attachment subnet sends it on to an internet gateway.
    h.go((t) => aws.createTgwRoute(t, h.main, { destination: ALL, attachmentId: h.app.attachment }));
    expect(h.inn("203.0.113.9").ok).toBe(false);
    expect(at(h.inn("10.1.1.2"))?.[0]).toBe("instance");
    expect(h.inn("10.1.1.77").ok).toBe(false);
    const back = hub({ static: true });
    back.go((t) => aws.setDeviceRoutes(t, back.vpn, ["10.0.0.0/8", "172.16.0.0/12"]));
    back.go((t) => aws.createTgwRoute(t, back.main, { destination: "172.16.0.0/12", attachmentId: back.attachment }));
    expect(last(back.inn("172.16.0.1"))?.code).toBe("not-simulated");
  });
  it("is left to the terminal by Reachability Analyzer, which offers the office as an example there", () => {
    const h = hub();
    const r = aws.analyzeReachability(h.t, { source: h.app.instance, destination: "192.168.1.20", protocol: "tcp", port: 445 });
    expect(JSON.stringify(r)).toContain("doesn't say what the result is for 192.168.1.20");
    expect(aws.exampleCommands(h.t, h.t.instances[0])).toContain("ping 192.168.1.20");
  });
});

it("a save from before there were such attachments loads as it was", () => {
  const { transitGatewayVpnAttachments: _none, ...old } = aws.emptyTopology();
  expect(aws.normaliseTopology(old)).toEqual(aws.emptyTopology());
});

describe("export of a VPN connection on a transit gateway", () => {
  it("CloudFormation: takes the attachment's id as a parameter, and leaves out what needs it until it's there", () => {
    const h = hub({ static: true, ecmp: false });
    const y = yamlToJs(parseYaml(aws.toCloudFormation(h.t))) as { Parameters: Record<string, { Default: string }>; Conditions: Record<string, unknown>; Resources: Record<string, { Type: string; Condition?: string; Properties: Record<string, unknown> }> };
    survives(h.t);
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/transit-vpn.yaml`, aws.toCloudFormation(h.t));
    const parameter = Object.keys(y.Parameters).find((p) => p.endsWith("AttachmentId"))!;
    expect(y.Parameters[parameter].Default).toBe("");
    const [condition] = Object.keys(y.Conditions);
    const of = (type: string) => Object.values(y.Resources).filter((r) => r.Type === `AWS::EC2::${type}`);
    const [vpn] = of("VPNConnection");
    expect(vpn.Properties.TransitGatewayId).toBeTruthy();
    expect(vpn.Properties.VpnGatewayId).toBeUndefined();
    expect(vpn.Condition).toBeUndefined();
    expect(of("TransitGateway")[0].Properties.VpnEcmpSupport).toBe("disable");
    for (const [type, n] of [["TransitGatewayRouteTableAssociation", 3], ["TransitGatewayRouteTablePropagation", 3], ["TransitGatewayRoute", 1]] as const) {
      expect(of(type), type).toHaveLength(n);
      const conditional = of(type).filter((r) => r.Condition === condition);
      expect(conditional, type).toHaveLength(1);
      expect(JSON.stringify(conditional[0].Properties.TransitGatewayAttachmentId)).toContain(parameter);
    }
  });
  it("Terraform: uses the connection's transit_gateway_attachment_id", () => {
    const h = hub({ static: true });
    h.go((t) => aws.setTags(t, h.attachment, [{ key: "Name", value: "office" }]));
    const text = aws.toTerraform(h.t);
    expect(parseHcl(text)).toBeTruthy();
    expect(text).toMatch(/transit_gateway_id\s+= aws_ec2_transit_gateway\.hub\.id/);
    expect(text).not.toContain("vpn_gateway_id");
    expect(text).not.toContain("vpn_ecmp_support");
    // The association, the propagation, the static route and the tag.
    expect(text.match(/= aws_vpn_connection\.to_office\.transit_gateway_attachment_id/g)).toHaveLength(4);
    const addresses = [...text.matchAll(/^resource "(\w+)" "(\w+)"/gm)].map((m) => `${m[1]}.${m[2]}`);
    expect(new Set(addresses).size).toBe(addresses.length);
  });
});
