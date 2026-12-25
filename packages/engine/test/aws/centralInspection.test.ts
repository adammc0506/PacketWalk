import { describe, expect, it } from "vitest";
import { aws } from "../../src";

const ALL = "0.0.0.0/0";
const ZONES = ["eu-west-2a", "eu-west-2b", "eu-west-2c"];
const OUTSIDE = "198.51.100.200";

/**
 * Central inspection as AWS draws it (nwfw-combined.html in its reference architectures): spokes A (10.1.0.0/16) and B (10.2.0.0/16), and an inspection VPC (10.9.0.0/16) with a transit gateway subnet, a firewall subnet and a public subnet with
 * a NAT gateway in each of zones a and b. The spokes' attachments use the table `pre` (everything to the inspection VPC), the inspection VPC's uses `post` (the spokes, propagated).
 * Each spoke has an instance and an attachment subnet in every one of `spokeZones`: a-0 is A's in zone a, b-1 is B's in zone b.
 */
function build({ applianceMode = true, propagate = true, spokeZones = [0, 1], doors = [0, 1] } = {}) {
  const n = { t: aws.emptyTopology(), go: (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(n.t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); n.t = r.topology; return r.id ?? ""; } };
  const vpcOf = (name: string, cidr: string) => n.go((t) => aws.createVpc(t, { name, cidr }));
  const subnet = (vpcId: string, name: string, cidr: string, zone: number) => n.go((t) => aws.createSubnet(t, { vpcId, name, cidr, az: ZONES[zone] }));
  const table = (vpcId: string, name: string, subnetId: string) => { const id = n.go((t) => aws.createRouteTable(t, { vpcId, name })); n.go((t) => aws.associateRouteTable(t, subnetId, id)); return id; };
  const route = (tableId: string, destination: string, to: aws.TargetInput) => n.go((t) => aws.createRoute(t, tableId, { destination, ...to }));
  const mainOf = (vpc: string) => n.t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
  const tgw = n.go((t) => aws.createTransitGateway(t, { name: "hub", defaultAssociation: false, defaultPropagation: false }));
  const pre = n.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw, name: "pre" })), post = n.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw, name: "post" }));

  const instances: Record<string, string> = {};
  const spoke = (name: string, net: string) => {
    const vpc = vpcOf(name, `${net}.0.0/16`);
    const group = n.t.securityGroups.find((g) => g.vpcId === vpc)!.id;
    n.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
    const subnetIds = spokeZones.map((z) => {
      const work = subnet(vpc, `${name}-work-${z}`, `${net}.${z}.0/24`, z);
      instances[`${name}-${z}`] = n.go((t) => aws.runInstance(t, { name: `${name}-${z}`, subnetId: work, privateIp: `${net}.${z}.10`, listening: [{ protocol: "tcp", port: 443 }, { protocol: "udp", port: 443 }] }));
      return subnet(vpc, `${name}-tgw-${z}`, `${net}.9.${z * 16}/28`, z);
    });
    const attachment = n.go((t) => aws.createVpcAttachment(t, { name, transitGatewayId: tgw, vpcId: vpc, subnetIds }));
    route(mainOf(vpc), ALL, { transitGatewayId: tgw });
    return { vpc, attachment };
  };
  const a = spoke("a", "10.1"), b = spoke("b", "10.2");

  const vpc = vpcOf("inspection", "10.9.0.0/16");
  const igw = n.go((t) => aws.createInternetGateway(t, { name: "igw" }));
  n.go((t) => aws.attachInternetGateway(t, igw, vpc));
  const zones = doors.map((z) => ({ z, door: subnet(vpc, `inspection-tgw-${z}`, `10.9.0.${z * 16}/28`, z), fw: subnet(vpc, `firewall-${z}`, `10.9.1.${z * 16}/28`, z), pub: subnet(vpc, `public-${z}`, `10.9.${10 + z}.0/24`, z) }));
  const policy = n.go((t) => aws.createFirewallPolicy(t, { name: "policy", ruleOrder: "DEFAULT_ACTION_ORDER", statelessDefaultAction: "forward" }));
  const firewall = n.go((t) => aws.createFirewall(t, { name: "inspect", vpcId: vpc, subnetIds: zones.map((x) => x.fw), policyId: policy }));
  const inspection = n.go((t) => aws.createVpcAttachment(t, { name: "inspection", transitGatewayId: tgw, vpcId: vpc, subnetIds: zones.map((x) => x.door), applianceMode }));
  const ways = zones.map(({ z, door, fw, pub }) => {
    const endpoint = n.t.networkFirewalls[0].interfaces.find((x) => x.subnetId === fw)!.endpointId;
    const eip = n.go((t) => aws.allocateAddress(t));
    const nat = n.go((t) => aws.createNatGateway(t, { name: `nat-${z}`, subnetId: pub, allocationId: eip }));
    const tables = { door: table(vpc, `tgw-${z}`, door), fw: table(vpc, `firewall-${z}`, fw), pub: table(vpc, `public-${z}`, pub) };
    route(tables.door, ALL, { vpcEndpointId: endpoint });
    route(tables.fw, ALL, { natGatewayId: nat });
    route(tables.fw, "10.0.0.0/8", { transitGatewayId: tgw });
    route(tables.pub, ALL, { gatewayId: igw });
    route(tables.pub, "10.0.0.0/8", { vpcEndpointId: endpoint });
    return { z, door, fw, pub, endpoint, nat, tables };
  });
  for (const x of [a.attachment, b.attachment]) n.go((t) => aws.associateTgwRouteTable(t, pre, x));
  n.go((t) => aws.associateTgwRouteTable(t, post, inspection));
  n.go((t) => aws.createTgwRoute(t, pre, { destination: ALL, attachmentId: inspection }));
  if (propagate) for (const x of [a.attachment, b.attachment]) n.go((t) => aws.setTgwPropagation(t, post, x, true));
  else { n.go((t) => aws.createTgwRoute(t, post, { destination: "10.1.0.0/16", attachmentId: a.attachment })); n.go((t) => aws.createTgwRoute(t, post, { destination: "10.2.0.0/16", attachmentId: b.attachment })); }

  const ipOf = (name: string) => n.t.instances.find((i) => i.id === instances[name])!.networkInterface.privateIp;
  const test = (from: string, to: string, protocol: "tcp" | "udp" = "tcp") => aws.walk(n.t, { source: instances[from], destinationIp: instances[to] ? ipOf(to) : to, protocol, port: 443 });
  const analyze = (from: string, to: string, protocol: "tcp" | "udp" = "udp") => aws.analyzeReachability(n.t, { source: instances[from], destination: instances[to], protocol, port: 443 });
  return Object.assign(n, { a, b, vpc, igw, tgw, pre, post, policy, firewall, inspection, ways, instances, ipOf, route, subnet, test, analyze });
}
const last = (tr: aws.AwsTrace) => tr.steps[tr.steps.length - 1];
const appliance = (n: ReturnType<typeof build>, on: boolean) => n.go((t) => aws.modifyVpcAttachment(t, n.inspection, { applianceMode: on }));

describe("from one VPC to another through an inspection VPC", () => {
  it("goes to the firewall and back to the transit gateway, both ways", () => {
    const n = build(), [w] = n.ways, tr = n.test("a-0", "b-0");
    expect(aws.validate(n.t)).toEqual([]);
    expect(tr).toMatchObject({ ok: true, hops: [n.tgw, w.endpoint, n.tgw], path: [n.instances["a-0"], n.tgw, w.endpoint, n.tgw, n.instances["b-0"]], delivered: { instanceId: n.instances["b-0"], sourceIp: "10.1.0.10" } });
    const way = ["route-table", "network-acl", "transit-gateway-attachment", "transit-gateway-route-table", "transit-gateway-attachment", "network-acl", "route-table", "network-acl", "network-firewall", "network-acl", "route-table",
      "network-acl", "transit-gateway-attachment", "transit-gateway-route-table", "transit-gateway-attachment", "network-acl", "route-table", "network-acl"];
    const kinds = (reply: boolean) => tr.steps.filter((s) => !!s.reply === reply && !["security-group", "instance"].includes(s.kind)).map((s) => s.kind);
    // On the way there the network ACL comes before the route table.
    expect(kinds(false)).toEqual(["network-acl", "route-table", "network-acl", ...way.slice(2, 6), "route-table", "network-acl", "network-firewall", "network-acl", "route-table", "network-acl", ...way.slice(12)]);
    expect(kinds(true)).toEqual(["network-acl", ...way]);
  });

  // how-transit-gateways-work.html, "Behavior when appliance mode is not enabled", and scenarios 1 and 2 of tgw-vpc-attachments.html.
  it("needs appliance mode when the two are in different zones", () => {
    const n = build({ applianceMode: false });
    for (const [x, y] of [["a-0", "b-0"], ["a-1", "b-1"], ["b-1", "a-1"]]) expect(n.test(x, y).ok, `${x} ${y}`).toBe(true);
    for (const [x, y, there, back] of [["a-0", "b-1", "eu-west-2a", "eu-west-2b"], ["b-1", "a-0", "eu-west-2b", "eu-west-2a"]]) {
      const tr = n.test(x, y);
      expect(tr).toMatchObject({ ok: false, symptom: "timeout", summary: `The request goes through the firewall inspect in ${there}, but the reply comes back in ${back}, to another endpoint. Appliance mode keeps both in one zone.` });
      expect(last(tr)).toMatchObject({ kind: "transit-gateway-attachment", id: n.inspection, reply: true, code: "TGW_ATTACH_VPC_AZ_RESTRICTION" });
      expect(tr.delivered).toBeDefined();
    }
    appliance(n, true);
    for (const [x, y] of [["a-0", "b-0"], ["a-0", "b-1"], ["b-1", "a-0"]]) expect(n.test(x, y).ok, `${x} ${y}`).toBe(true);
    const says = (x: string, y: string, text: string) => n.test(x, y).steps.some((s) => s.detail.includes(text));
    expect(says("a-0", "b-1", "a flow hash picks the zone")).toBe(true);
    expect(says("a-0", "b-1", "the same one as for the request")).toBe(true);
    expect(says("a-0", "b-0", "flow hash")).toBe(false);
  });

  it("works without appliance mode when both zones lead to one endpoint", () => {
    const n = build({ applianceMode: false }), [w, v] = n.ways;
    n.go((t) => aws.replaceRoute(t, v.tables.door, ALL, { vpcEndpointId: w.endpoint }));
    expect(n.test("a-0", "b-1").ok).toBe(true);
    expect(n.test("b-1", "a-0").ok).toBe(true);
  });

  // "Without propagation, the transit gateway cannot determine the source and destination Availability Zones. All traffic—including the same-Availability-Zone flows described in Scenario 1—falls back to flow-hash-based Availability Zone selection."
  it("picks every zone by flow hash without route propagation", () => {
    const n = build({ propagate: false }), tr = n.test("a-0", "b-0");
    expect(tr.ok).toBe(true);
    expect(tr.steps.some((s) => s.detail.includes("because no routes are propagated"))).toBe(true);
    expect(n.test("a-0", OUTSIDE).steps.some((s) => s.detail.includes("because no routes are propagated"))).toBe(true);
  });

  // "Internally route that traffic to a random Availability Zone where the attachment is present."
  it("can't count on a zone picked at random", () => {
    const n = build({ applianceMode: false, spokeZones: [2], doors: [0, 1] });
    expect(last(n.test("a-2", "b-2"))).toMatchObject({ code: "TGW_ATTACH_VPC_AZ_RESTRICTION", detail: expect.stringContaining("at random") });
    appliance(n, true);
    expect(n.test("a-2", "b-2").ok).toBe(true);
    // With one zone there's nothing to pick.
    expect(build({ applianceMode: false, spokeZones: [2], doors: [0] }).test("a-2", "b-2").ok).toBe(true);
  });

  it("needs both directions in the transit gateway's route tables", () => {
    const n = build();
    // B's VPC goes straight to A: the firewall doesn't see the reply.
    n.go((t) => aws.createTgwRoute(t, n.pre, { destination: "10.1.0.0/16", attachmentId: n.a.attachment }));
    const tr = n.test("a-0", "b-0");
    expect(tr.summary).toBe("The request goes through the firewall inspect, but the reply goes around it. AWS doesn't support that.");
    expect(last(tr).detail).toContain("route tables have to lead both directions through inspection");
    // The other way round the firewall gets a reply to a request it never saw.
    const back = n.test("b-0", "a-0");
    expect(back.ok).toBe(false);
    expect(last(back)).toMatchObject({ reply: true, detail: expect.stringContaining("which never saw the request") });
  });

  it("follows the firewall's rules, for the spokes' own addresses", () => {
    const n = build();
    const group = n.go((t) => aws.createFirewallRuleGroup(t, { name: "keep-apart", type: "STATEFUL", ruleOrder: "DEFAULT_ACTION_ORDER", capacity: 10 }));
    n.go((t) => aws.saveStatefulRule(t, group, { action: "DROP", protocol: "TCP", source: "10.1.0.0/16", sourcePort: "ANY", direction: "FORWARD", destination: "10.2.0.0/16", destinationPort: "443" }));
    n.go((t) => aws.addRuleGroupToPolicy(t, n.policy, group));
    expect(n.test("a-0", "b-1").summary).toBe("The firewall inspect blocks TCP 443 to 10.2.1.10.");
    expect(n.test("b-1", "a-0").ok).toBe(true);
    expect(n.test("a-0", OUTSIDE).ok).toBe(true);
  });

  it("reaches something in the inspection VPC itself, through the firewall", () => {
    const n = build(), [w] = n.ways;
    const group = n.t.securityGroups.find((g) => g.vpcId === n.vpc)!.id;
    n.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
    n.instances.tool = n.go((t) => aws.runInstance(t, { name: "tool", subnetId: w.pub, privateIp: "10.9.10.10", listening: [{ protocol: "tcp", port: 443 }] }));
    // The attachment's subnet has a local route for it, which wins from 0.0.0.0/0: "intra-VPC traffic" needs a more specific one.
    expect(n.test("a-0", "tool").summary).toContain("sends the reply elsewhere");
    n.route(w.tables.door, "10.9.10.0/24", { vpcEndpointId: w.endpoint });
    expect(n.test("a-0", "tool")).toMatchObject({ ok: true, hops: [n.tgw, w.endpoint] });
  });

  it("stops where a route or a subnet is wrong", () => {
    const n = build(), [w] = n.ways;
    n.go((t) => aws.replaceRoute(t, w.tables.fw, "10.0.0.0/8", { vpcEndpointId: w.endpoint }));
    expect(n.test("a-0", "b-0").summary).toBe("The firewall subnet firewall-0 sends 10.2.0.10 back to its own firewall endpoint.");
    n.go((t) => aws.replaceRoute(t, w.tables.fw, "10.0.0.0/8", { transitGatewayId: n.tgw }));
    // The inspection VPC's attachment with the spokes' own table: back to where it came from.
    n.go((t) => aws.disassociateTgwRouteTable(t, n.post, n.inspection));
    n.go((t) => aws.associateTgwRouteTable(t, n.pre, n.inspection));
    expect(last(n.test("a-0", "b-0"))).toMatchObject({ kind: "transit-gateway-route-table", code: "not-simulated" });
    // An attachment in the firewall's own subnet.
    const m = build({ doors: [0] });
    m.go((t) => aws.modifyVpcAttachment(t, m.inspection, { subnetIds: [m.ways[0].fw] }));
    m.go((t) => aws.replaceRoute(t, m.ways[0].tables.fw, "10.0.0.0/8", { vpcEndpointId: m.ways[0].endpoint }));
    expect(m.test("a-0", "b-0").summary).toContain("shares firewall-0 with the firewall endpoint");
  });
});

// using-nat-gateway-with-firewall.html: "the AWS Network Firewall endpoint is a default route table target in the transit gateway attachments subnet route table for the egress VPC".
describe("to the internet through an inspection VPC", () => {
  it("goes to the firewall, then the NAT gateway, and back the same way", () => {
    // "This case doesn't require Transit Gateway appliance mode."
    for (const applianceMode of [true, false]) {
      const n = build({ applianceMode });
      for (const z of [0, 1]) expect(n.test(`a-${z}`, OUTSIDE)).toMatchObject({ ok: true, hops: [n.tgw, n.ways[z].endpoint, n.ways[z].nat, n.igw] });
    }
  });

  it("needs the way back in the NAT gateway's subnet to lead to the same endpoint", () => {
    const n = build(), [w, v] = n.ways;
    n.go((t) => aws.replaceRoute(t, w.tables.pub, "10.0.0.0/8", { transitGatewayId: n.tgw }));
    const tr = n.test("a-0", OUTSIDE);
    expect(tr.summary).toBe("The request goes through the firewall inspect, but the reply goes around it. AWS doesn't support that.");
    expect(last(tr).detail).toContain(`In the route table of public-0, send 10.1.0.10 to ${w.endpoint}.`);
    n.go((t) => aws.replaceRoute(t, w.tables.pub, "10.0.0.0/8", { vpcEndpointId: v.endpoint }));
    expect(last(n.test("a-0", OUTSIDE)).detail).toContain(`sends the reply to another endpoint, ${v.endpoint}`);
  });

  it("not straight to an internet gateway", () => {
    const n = build();
    n.go((t) => aws.replaceRoute(t, n.ways[0].tables.fw, ALL, { gatewayId: n.igw }));
    expect(last(n.test("a-0", OUTSIDE))).toMatchObject({ kind: "internet-gateway", code: "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS", detail: expect.stringContaining("to a NAT gateway instead") });
  });

  // HOME_NET is "the CIDR of your inspection VPC" unless the policy says otherwise.
  it("domain lists look at the spokes' requests once HOME_NET has their addresses", () => {
    const n = build();
    const group = n.go((t) => aws.createFirewallRuleGroup(t, { name: "sites", type: "STATEFUL", ruleOrder: "DEFAULT_ACTION_ORDER", capacity: 100, domainList: { action: "DENYLIST", protocols: ["TLS_SNI"], domains: [".example.com"] } }));
    n.go((t) => aws.addRuleGroupToPolicy(t, n.policy, group));
    const curl = () => aws.walk(n.t, { source: n.instances["a-0"], destinationIp: OUTSIDE, protocol: "tcp", port: 443, web: { type: "TLS_SNI", host: "www.example.com" } });
    expect(curl().ok).toBe(true);
    n.t = { ...n.t, firewallPolicies: n.t.firewallPolicies.map((p) => ({ ...p, homeNet: ["10.0.0.0/8"] })) };
    expect(curl().summary).toBe("The connection opens, but a domain list of the firewall inspect blocks the request for www.example.com.");
  });
});

describe("a firewall in the sender's own VPC, in front of a transit gateway", () => {
  it("needs the reply sent through it again from the attachment's subnet", () => {
    const n = build({ doors: [0], spokeZones: [0] });
    const fw = n.subnet(n.a.vpc, "a-firewall", "10.1.200.0/28", 0);
    const firewall = n.go((t) => aws.createFirewall(t, { name: "own", vpcId: n.a.vpc, subnetIds: [fw], policyId: n.policy }));
    const endpoint = n.t.networkFirewalls.find((f) => f.id === firewall)!.interfaces[0].endpointId;
    const table = (name: string, subnetId: string) => { const id = n.go((t) => aws.createRouteTable(t, { vpcId: n.a.vpc, name })); n.go((t) => aws.associateRouteTable(t, subnetId, id)); return id; };
    const work = table("a-work", n.t.subnets.find((s) => aws.nameOf(s) === "a-work-0")!.id), door = table("a-door", n.t.subnets.find((s) => aws.nameOf(s) === "a-tgw-0")!.id);
    n.route(work, ALL, { vpcEndpointId: endpoint });
    // Two firewalls on one stretch stay "not simulated".
    expect(last(n.test("a-0", "b-0"))).toMatchObject({ code: "not-simulated" });
    for (const [table, to] of [["10.1.0.0/16", n.a.attachment], ["10.2.0.0/16", n.b.attachment]]) n.go((t) => aws.createTgwRoute(t, n.pre, { destination: table, attachmentId: to }));
    expect(last(n.test("a-0", "b-0")).detail).toContain(`In the route table of a-tgw-0, send 10.1.0.0/24, the subnet of a-0, to ${endpoint}.`);
    n.route(door, "10.1.0.0/24", { vpcEndpointId: endpoint });
    expect(n.test("a-0", "b-0")).toMatchObject({ ok: true, hops: [endpoint, n.tgw] });
    expect(n.test("b-0", "a-0")).toMatchObject({ ok: true, hops: [n.tgw, endpoint] });
  });
});

describe("Reachability Analyzer through an inspection VPC", () => {
  it("shows the zones only with UDP: with TCP it doesn't look at the reply", () => {
    const n = build({ applianceMode: false });
    expect(n.analyze("a-0", "b-1")).toMatchObject({ status: "not-reachable", explanation: { code: "TGW_ATTACH_VPC_AZ_RESTRICTION", kind: "transit-gateway-attachment", id: n.inspection, path: "return" } });
    expect(n.analyze("a-0", "b-1", "tcp")).toMatchObject({ status: "reachable", notes: [expect.stringContaining("Only the way there")] });
    appliance(n, true);
    const r = n.analyze("a-0", "b-1");
    expect(r.status).toBe("reachable");
    for (const list of [r.forward, r.back]) expect(list.filter((c) => c.kind === "network-firewall").length).toBe(1);
  });

  it("agrees with the walk on random inspection VPCs, both protocols", () => {
    let seed = 11;
    const pick = <T>(list: readonly T[]): T => list[(seed = (seed * 48271) % 2147483647) % list.length];
    const count = { ok: 0, zones: 0, other: 0 };
    for (let k = 0; k < 60; k++) {
      const n = build({ applianceMode: pick([true, false]), propagate: pick([true, true, false]), doors: pick([[0, 1], [0, 1], [0], [1]]) });
      const w = pick(n.ways), v = pick(n.ways);
      if (pick([true, false, false])) n.go((t) => aws.replaceRoute(t, w.tables.door, ALL, { vpcEndpointId: v.endpoint }));
      if (pick([true, false, false, false, false])) n.go((t) => aws.deleteRoute(t, w.tables.fw, "10.0.0.0/8"));
      if (pick([true, false, false, false])) n.go((t) => aws.createTgwRoute(t, n.pre, { destination: "10.1.0.0/16", attachmentId: n.a.attachment }));
      expect(aws.validate(n.t)).toEqual([]);
      for (const [x, y] of [["a-0", "b-0"], ["a-0", "b-1"], ["b-1", "a-0"], ["b-0", "a-0"]]) {
        const udp = n.test(x, y, "udp"), tcp = n.test(x, y), at = `${k} ${x} ${y}: ${udp.summary}`;
        expect(tcp.ok, at).toBe(udp.ok);
        expect(n.analyze(x, y).status === "reachable", at).toBe(udp.ok);
        expect(n.analyze(x, y, "tcp").status === "reachable", at).toBe(tcp.ok || !!last(tcp).reply);
        count[udp.ok ? "ok" : last(udp).code === "TGW_ATTACH_VPC_AZ_RESTRICTION" ? "zones" : "other"]++;
      }
    }
    for (const c of Object.values(count)) expect(c).toBeGreaterThan(10);
  });
});
