import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { pathLines, type Spot } from "../../../../apps/web/src/aws/mapPath";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";
const tcp = (port: number) => ({ protocol: "tcp", from: port, to: port });

/** VPCs, each with one subnet (.1.0/24), one instance (.1.10, listening on TCP 80) and a default group that lets everything in. */
function network(cidrs = ["10.1.0.0/16", "10.2.0.0/16", "10.3.0.0/16"]) {
  let t = aws.emptyTopology();
  const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(t); t = ok(r); return (r as { id?: string }).id!; };
  const ends = cidrs.map((cidr, i) => {
    const vpc = go((t) => aws.createVpc(t, { name: "abcde"[i], cidr }));
    const net = cidr.split(".").slice(0, 2).join(".");
    const subnet = go((t) => aws.createSubnet(t, { name: `${"abcde"[i]}-1`, vpcId: vpc, cidr: `${net}.1.0/24` }));
    const group = t.securityGroups.find((g) => g.vpcId === vpc)!.id;
    go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
    const ip = `${net}.1.10`;
    const instance = go((t) => aws.runInstance(t, { name: `${"abcde"[i]}1`, subnetId: subnet, privateIp: ip, listening: [{ protocol: "tcp", port: 80 }] }));
    return { vpc, subnet, group, ip, instance, cidr, table: t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId };
  });
  return { t, ends };
}
type End = ReturnType<typeof network>["ends"][number];
/** Peer two VPCs, with routes both ways unless told otherwise. */
function peer(t: aws.AwsTopology, a: End, b: End, routes: "both" | "there" | "none" = "both") {
  const r = aws.createPeeringConnection(t, { name: "p", vpcId: a.vpc, peerVpcId: b.vpc });
  const id = (r as { id: string }).id;
  t = ok(aws.acceptPeeringConnection(ok(r), id));
  if (routes !== "none") t = ok(aws.createRoute(t, a.table, { destination: b.cidr, vpcPeeringConnectionId: id }));
  if (routes === "both") t = ok(aws.createRoute(t, b.table, { destination: a.cidr, vpcPeeringConnectionId: id }));
  return { t, id };
}
const http = (t: aws.AwsTopology, a: End, ip: string) => aws.walk(t, { source: a.instance, destinationIp: ip, protocol: "tcp", port: 80 });
const last = (tr: aws.AwsTrace) => tr.steps[tr.steps.length - 1];

// https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html
describe("the life of a VPC peering connection", () => {
  it("starts pending, and only the accepter's yes makes it active", () => {
    const { t, ends: [a, b] } = network();
    const r = aws.createPeeringConnection(t, { name: "ab", vpcId: a.vpc, peerVpcId: b.vpc });
    const id = (r as { id: string }).id;
    let n = ok(r);
    expect(id).toMatch(/^pcx-[0-9a-f]{17}$/);
    expect(n.peeringConnections).toEqual([{ id, tags: [{ key: "Name", value: "ab" }], requesterVpcId: a.vpc, accepterVpcId: b.vpc, status: "pending-acceptance" }]);
    expect(aws.activePeering(n, a.vpc, b.vpc)).toBeUndefined();
    n = ok(aws.acceptPeeringConnection(n, id));
    expect(aws.activePeering(n, b.vpc, a.vpc)?.id).toBe(id);
    expect(code(aws.acceptPeeringConnection(n, id))).toBe("InvalidStateTransition");
    // "either of the VPC owners can delete the VPC peering connection, but cannot reject it"
    expect(code(aws.rejectPeeringConnection(n, id))).toBe("InvalidStateTransition");
    expect(ok(aws.deletePeeringConnection(n, id)).peeringConnections).toEqual([]);
    expect(aws.validate(n)).toEqual([]);
  });
  it("can be rejected or withdrawn while it waits", () => {
    const { t, ends: [a, b] } = network();
    const n = ok(aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc }));
    const id = n.peeringConnections[0].id;
    expect(ok(aws.rejectPeeringConnection(n, id)).peeringConnections).toEqual([]);
    expect(ok(aws.deletePeeringConnection(n, id)).peeringConnections).toEqual([]);
  });
  it("fails when any of the blocks overlap, and then can't be accepted, rejected or deleted", () => {
    const { t, ends: [a, b] } = network(["10.1.0.0/16", "10.2.0.0/16"]);
    const wide = ok(aws.associateVpcCidr(ok(aws.associateVpcCidr(t, a.vpc, "10.9.0.0/20")), b.vpc, "10.9.8.0/24"));
    const n = ok(aws.createPeeringConnection(wide, { vpcId: a.vpc, peerVpcId: b.vpc }));
    const [p] = n.peeringConnections;
    expect(p.status).toBe("failed");
    expect(aws.overlapBetween(n.vpcs[0], n.vpcs[1])).toEqual(["10.9.0.0/20", "10.9.8.0/24"]);
    for (const f of [aws.acceptPeeringConnection, aws.rejectPeeringConnection, aws.deletePeeringConnection]) expect(code(f(n, p.id))).toBe("InvalidStateTransition");
    expect(code(aws.createRoute(n, a.table, { destination: "10.2.0.0/16", vpcPeeringConnectionId: p.id }))).toBe("InvalidStateTransition");
    // It doesn't stand in the way of another try.
    expect(aws.validate(ok(aws.createPeeringConnection(n, { vpcId: a.vpc, peerVpcId: b.vpc })))).toEqual([]);
    expect(ok(aws.skipFailedPeering(n, p.id)).peeringConnections).toEqual([]);
  });
  it("refuses a second one between the same VPCs, a VPC with itself, and VPCs that aren't there", () => {
    const { t, ends: [a, b, c] } = network();
    const n = ok(aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc }));
    expect(code(aws.createPeeringConnection(n, { vpcId: b.vpc, peerVpcId: a.vpc }))).toBe("VpcPeeringConnectionAlreadyExists");
    expect(code(aws.createPeeringConnection(n, { vpcId: a.vpc, peerVpcId: a.vpc }))).toBe("InvalidParameterValue");
    expect(code(aws.createPeeringConnection(n, { vpcId: a.vpc, peerVpcId: "vpc-x" }))).toBe("InvalidVpcID.NotFound");
    for (const f of [aws.acceptPeeringConnection, aws.rejectPeeringConnection, aws.deletePeeringConnection, aws.skipFailedPeering]) expect(code(f(n, "pcx-x"))).toBe("InvalidVpcPeeringConnectionID.NotFound");
    expect(code(aws.skipFailedPeering(n, n.peeringConnections[0].id))).toBe("InvalidStateTransition");
    expect(ok(aws.createPeeringConnection(n, { vpcId: a.vpc, peerVpcId: c.vpc })).peeringConnections).toHaveLength(2);
  });
  it("goes with either of its VPCs, and leaves blackhole routes and stale rules in the other", () => {
    const { t, ends: [a, b] } = network();
    let { t: n } = peer(t, a, b);
    n = ok(aws.addSecurityGroupRule(n, a.group, "inbound", { ...tcp(80), peer: { groupId: b.group } }));
    n = ok(aws.terminateInstance(n, b.instance));
    n = ok(aws.deleteVpc(n, b.vpc));
    expect(n.peeringConnections).toEqual([]);
    const table = n.routeTables.find((r) => r.id === a.table)!;
    expect(table.routes.map((r) => aws.routeState(n, table, r))).toEqual(["blackhole"]);
    const g = n.securityGroups.find((x) => x.id === a.group)!;
    expect(g.inbound.map((r) => aws.isStaleRule(n, g, r))).toEqual([false, false, true]);
    expect(aws.validate(n)).toEqual([]);
  });
  it("validate finds what the actions would never have made", () => {
    const { t, ends: [a, b] } = network();
    const { t: n } = peer(t, a, b, "none");
    const [p] = n.peeringConnections;
    const codes = (...list: aws.VpcPeeringConnection[]) => aws.validate({ ...n, peeringConnections: list }).map((e) => e.code);
    expect(codes(p, { ...p, id: "pcx-2" })).toEqual(["VpcPeeringConnectionAlreadyExists"]);
    expect(codes({ ...p, accepterVpcId: a.vpc })).toEqual(["InvalidParameterValue"]);
    expect(codes({ ...p, accepterVpcId: "gone" })).toEqual(["InvalidVpcID.NotFound"]);
    expect(aws.validate({ ...n, vpcs: n.vpcs.map((v) => (v.id === b.vpc ? { ...v, cidrs: [...v.cidrs, "10.1.128.0/20"] } : v)) }).map((e) => e.code)).toEqual(["InvalidParameterValue"]);
  });
});

// https://docs.aws.amazon.com/vpc/latest/userguide/vpc-cidr-blocks.html
describe("adding a CIDR block to a VPC with a peering connection", () => {
  it("active: any block that doesn't overlap the peer's", () => {
    const { t, ends: [a, b] } = network();
    const { t: n } = peer(t, a, b);
    expect(code(aws.associateVpcCidr(n, a.vpc, "10.2.128.0/20"))).toBe("InvalidParameterValue");
    expect(code(aws.associateVpcCidr(n, b.vpc, "10.7.0.0/16"))).toBeUndefined();
  });
  it("pending: none for the requester, and an overlapping one for the accepter ends the request", () => {
    const { t, ends: [a, b] } = network();
    const n = ok(aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc }));
    expect(code(aws.associateVpcCidr(n, a.vpc, "10.7.0.0/16"))).toBe("OperationNotPermitted");
    expect(ok(aws.associateVpcCidr(n, b.vpc, "10.7.0.0/16")).peeringConnections[0].status).toBe("pending-acceptance");
    const failed = ok(aws.associateVpcCidr(ok(aws.associateVpcCidr(t, a.vpc, "10.7.0.0/16")), b.vpc, "10.8.0.0/16"));
    const asked = ok(aws.createPeeringConnection(failed, { vpcId: a.vpc, peerVpcId: b.vpc }));
    expect(ok(aws.associateVpcCidr(asked, b.vpc, "10.7.4.0/24")).peeringConnections[0].status).toBe("failed");
  });
});

// https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-routing.html
describe("routes to a peering connection", () => {
  it("can be added before it's accepted, and are blackholes until then", () => {
    const { t, ends: [a, b, c] } = network();
    let n = ok(aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc }));
    const id = n.peeringConnections[0].id;
    n = ok(aws.createRoute(n, a.table, { destination: b.cidr, vpcPeeringConnectionId: id }));
    const state = (x: aws.AwsTopology) => { const rt = x.routeTables.find((r) => r.id === a.table)!; return aws.routeState(x, rt, rt.routes[0]); };
    expect(state(n)).toBe("blackhole");
    expect(last(http(n, a, b.ip))).toMatchObject({ kind: "route-table", code: "BAD_STATE_ROUTE" });
    expect(state(ok(aws.acceptPeeringConnection(n, id)))).toBe("active");
    expect(state(ok(aws.deletePeeringConnection(n, id)))).toBe("blackhole");
    expect(code(aws.createRoute(n, c.table, { destination: b.cidr, vpcPeeringConnectionId: id }))).toBe("InvalidParameterValue");
    expect(code(aws.createRoute(n, a.table, { destination: "10.9.0.0/16", vpcPeeringConnectionId: "pcx-x" }))).toBe("InvalidVpcPeeringConnectionID.NotFound");
    // More specific than the local route: only for a NAT gateway, network interface or Gateway Load Balancer endpoint (subnet-route-tables.html).
    expect(code(aws.createRoute(n, a.table, { destination: "10.1.1.0/24", vpcPeeringConnectionId: id }))).toBe("InvalidParameterValue");
  });
  it("can be for a part of the peer's block, down to one address", () => {
    const { t, ends: [a, b] } = network();
    let { t: n, id } = peer(t, a, b, "none");
    n = ok(aws.createRoute(n, a.table, { destination: `${b.ip}/32`, vpcPeeringConnectionId: id }));
    n = ok(aws.createRoute(n, b.table, { destination: "10.1.1.0/24", vpcPeeringConnectionId: id }));
    expect(http(n, a, b.ip).ok).toBe(true);
    expect(last(http(n, a, "10.2.1.11"))).toMatchObject({ code: "NO_ROUTE_TO_DESTINATION" });
  });
});

// https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-security-groups.html
describe("security groups across a peering connection", () => {
  const byGroup = (t: aws.AwsTopology, b: End, group: string) => ok(aws.addSecurityGroupRule(ok(aws.deleteSecurityGroupRule(t, b.group, "inbound", t.securityGroups.find((g) => g.id === b.group)!.inbound[1].id)), b.group, "inbound", { ...tcp(80), peer: { groupId: group } }));
  it("can name a group in the peer VPC only while the connection is active", () => {
    const { t, ends: [a, b, c] } = network();
    const rule = { ...tcp(80), peer: { groupId: a.group } };
    expect(code(aws.addSecurityGroupRule(t, b.group, "inbound", rule))).toBe("InvalidGroup.NotFound");
    const pending = ok(aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc }));
    expect(code(aws.addSecurityGroupRule(pending, b.group, "inbound", rule))).toBe("InvalidGroup.NotFound");
    const { t: n } = peer(t, a, b);
    const withRule = byGroup(n, b, a.group);
    expect(withRule.securityGroups.find((g) => g.id === b.group)!.inbound.at(-1)!.peer).toEqual({ groupId: a.group, vpcId: a.vpc });
    expect(code(aws.addSecurityGroupRule(withRule, b.group, "inbound", rule))).toBe("InvalidPermission.Duplicate");
    expect(code(aws.addSecurityGroupRule(n, c.group, "inbound", rule))).toBe("InvalidGroup.NotFound");
    expect(http(withRule, a, b.ip).ok).toBe(true);
    expect(aws.validate(withRule)).toEqual([]);
  });
  it("lets an outbound rule name one too", () => {
    const { t, ends: [a, b] } = network();
    let { t: n } = peer(t, a, b);
    n = ok(aws.deleteSecurityGroupRule(n, a.group, "outbound", n.securityGroups.find((g) => g.id === a.group)!.outbound[0].id));
    expect(last(http(n, a, b.ip))).toMatchObject({ kind: "security-group", id: a.group });
    n = ok(aws.addSecurityGroupRule(n, a.group, "outbound", { ...tcp(80), peer: { groupId: b.group } }));
    expect(http(n, a, b.ip).ok).toBe(true);
  });
  it("become stale with the connection, and work again when the VPCs are peered again", () => {
    const { t, ends: [a, b] } = network();
    const { t: n, id } = peer(t, a, b);
    const cut = ok(aws.deletePeeringConnection(byGroup(n, b, a.group), id));
    const stale = (x: aws.AwsTopology) => { const g = x.securityGroups.find((s) => s.id === b.group)!; return aws.isStaleRule(x, g, g.inbound.at(-1)!); };
    expect(stale(cut)).toBe(true);
    expect(aws.validate(cut)).toEqual([]);
    const again = ok(aws.createPeeringConnection(cut, { vpcId: b.vpc, peerVpcId: a.vpc }));
    expect(stale(again)).toBe(true);
    expect(stale(ok(aws.acceptPeeringConnection(again, again.peeringConnections[0].id)))).toBe(false);
  });
  it("don't stop the other VPC from deleting its group", () => {
    const { t, ends: [a, b] } = network();
    let { t: n } = peer(t, a, b);
    n = ok(aws.createSecurityGroup(n, { vpcId: a.vpc, name: "web", description: "x" }));
    const web = n.securityGroups.at(-1)!.id;
    n = ok(aws.addSecurityGroupRule(n, b.group, "inbound", { ...tcp(80), peer: { groupId: web } }));
    n = ok(aws.deleteSecurityGroup(n, web));
    const g = n.securityGroups.find((x) => x.id === b.group)!;
    expect(aws.isStaleRule(n, g, g.inbound.at(-1)!)).toBe(true);
    expect(code(aws.modifySecurityGroupRule(n, b.group, "inbound", g.inbound.at(-1)!.id, { ...tcp(81), peer: { groupId: web } }))).toBe("InvalidGroup.NotFound");
    expect(code(aws.deleteSecurityGroupRule(n, b.group, "inbound", g.inbound.at(-1)!.id))).toBeUndefined();
  });
});

describe("walking across a peering connection", () => {
  it("passes both VPCs' checks, there and back, with private addresses", () => {
    const { t, ends: [a, b] } = network();
    const { t: n, id } = peer(t, a, b);
    const tr = http(n, a, b.ip);
    expect(tr.ok).toBe(true);
    expect(tr.steps.map((s) => (s.reply ? "<" : "") + s.kind)).toEqual(["security-group", "network-acl", "route-table", "vpc-peering-connection", "network-acl", "security-group", "instance",
      "<security-group", "<network-acl", "<route-table", "<vpc-peering-connection", "<network-acl"]);
    expect(tr).toMatchObject({ hops: [id], path: [a.instance, id, b.instance], delivered: { instanceId: b.instance, sourceIp: a.ip } });
    expect(tr.egressIp).toBeUndefined();
    expect(aws.walk(n, { source: b.instance, destinationIp: a.ip, protocol: "icmp" }).ok).toBe(true);
    expect(http(n, a, "10.2.1.99").summary).toContain("Nothing answers at 10.2.1.99");
    expect(http(n, a, "10.2.77.1").summary).toBe("Nothing in the peer VPC has the address 10.2.77.1.");
  });
  it("needs the route back", () => {
    const { t, ends: [a, b] } = network();
    const { t: n } = peer(t, a, b, "there");
    expect(last(http(n, a, b.ip))).toMatchObject({ kind: "route-table", reply: true, code: "NO_ROUTE_TO_DESTINATION", id: b.table });
  });
  it("isn't transitive, and doesn't lend out the peer's internet gateway", () => {
    const { t, ends: [a, b, c] } = network();
    const one = peer(t, a, b);
    let n = peer(one.t, b, c).t;
    expect(last(http(n, a, c.ip))).toMatchObject({ kind: "route-table", code: "NO_ROUTE_TO_DESTINATION" });
    n = ok(aws.createRoute(n, a.table, { destination: ALL, vpcPeeringConnectionId: one.id }));
    n = ok(aws.createInternetGateway(n, {}));
    n = ok(aws.attachInternetGateway(n, n.internetGateways[0].id, b.vpc));
    n = ok(aws.createRoute(n, b.table, { destination: ALL, gatewayId: n.internetGateways[0].id }));
    for (const ip of [c.ip, "198.51.100.20"]) expect(last(http(n, a, ip)), ip).toMatchObject({ kind: "vpc-peering-connection", id: one.id, code: "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR" });
  });
  it("doesn't reach the peer's Amazon DNS server", () => {
    const { t, ends: [a, b] } = network();
    const { t: n } = peer(t, a, b);
    const r = aws.runAwsCommand(n, a.instance, "nslookup example.com 10.2.0.2");
    expect(r.lines.join()).toContain("no servers could be reached");
    expect(last(r.test!.trace)).toMatchObject({ kind: "vpc-peering-connection" });
  });
  // https://docs.aws.amazon.com/vpc/latest/peering/peering-configurations-partial-access.html, "Routing for response traffic": B and C have matching blocks.
  it("sends a reply where the routes say, not where the request came from", () => {
    const { t, ends: [a, b, c] } = network(["172.16.0.0/16", "10.0.0.0/16", "10.0.0.0/16"]);
    const ab = peer(t, a, b, "none"), ac = peer(ab.t, a, c, "none");
    let n = ok(aws.createRoute(ac.t, b.table, { destination: "172.16.0.0/24", vpcPeeringConnectionId: ab.id }));
    n = ok(aws.createRoute(n, b.table, { destination: "172.16.1.0/24", vpcPeeringConnectionId: ab.id }));
    n = ok(aws.createRoute(n, a.table, { destination: "10.0.0.0/16", vpcPeeringConnectionId: ac.id }));
    expect(last(http(n, b, a.ip))).toMatchObject({ kind: "route-table", id: a.table, reply: true });
    // "you can add a specific route to the VPC A route table with the CIDR of subnet 2 in VPC B"
    n = ok(aws.createRoute(n, a.table, { destination: "10.0.1.0/24", vpcPeeringConnectionId: ab.id }));
    expect(http(n, b, a.ip).ok).toBe(true);
    expect(http(n, a, b.ip).delivered?.instanceId).toBe(b.instance);
  });

  // https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-basics.html
  describe("with a NAT gateway", () => {
    function withNat() {
      const { t, ends: [a, b] } = network();
      let n = t;
      const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(n); n = ok(r); return (r as { id?: string }).id!; };
      const igw = go((t) => aws.createInternetGateway(t, {}));
      go((t) => aws.attachInternetGateway(t, igw, a.vpc));
      const pub = go((t) => aws.createSubnet(t, { name: "nat", vpcId: a.vpc, cidr: "10.1.2.0/24" }));
      const pubTable = go((t) => aws.createRouteTable(t, { vpcId: a.vpc }));
      go((t) => aws.associateRouteTable(t, pub, pubTable));
      go((t) => aws.createRoute(t, pubTable, { destination: ALL, gatewayId: igw }));
      const eip = go((t) => aws.allocateAddress(t, {}));
      const nat = go((t) => aws.createNatGateway(t, { subnetId: pub, allocationId: eip, privateIp: "10.1.2.20" }));
      const p = peer(n, a, b, "none");
      n = p.t;
      go((t) => aws.createRoute(t, a.table, { destination: ALL, natGatewayId: nat }));
      go((t) => aws.createRoute(t, pubTable, { destination: b.cidr, vpcPeeringConnectionId: p.id }));
      return { t: n, a, b, nat, pcx: p.id, pub };
    }
    it("client, NAT, peering, destination works, also without a route back", () => {
      const { t, a, b, nat, pcx } = withNat();
      const tr = http(t, a, b.ip);
      expect(tr).toMatchObject({ ok: true, hops: [nat, pcx], delivered: { sourceIp: "10.1.2.20" } });
      expect(aws.analyzeReachability(t, { source: a.instance, destination: b.instance, protocol: "tcp", port: 80 }).status).toBe("reachable");
    });
    it("a network ACL can still stop the return traffic", () => {
      const { t, a, b } = withNat();
      let n = ok(aws.createNetworkAcl(t, { vpcId: b.vpc }));
      const acl = n.networkAcls.at(-1)!.id;
      n = ok(aws.addNetworkAclEntry(n, acl, "inbound", { number: 100, protocol: "-1", cidr: ALL, action: "allow" }));
      n = ok(aws.associateNetworkAcl(n, b.subnet, acl));
      expect(last(http(n, a, b.ip))).toMatchObject({ kind: "network-acl", id: acl, reply: true });
    });
    it("client, peering, NAT, internet doesn't", () => {
      const { t, b, pcx } = withNat();
      const n = ok(aws.createRoute(t, b.table, { destination: ALL, vpcPeeringConnectionId: pcx }));
      expect(last(http(n, b, "198.51.100.20"))).toMatchObject({ kind: "vpc-peering-connection", code: "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR" });
    });
  });
});

describe("Reachability Analyzer across a peering connection", () => {
  const analyze = (t: aws.AwsTopology, source: string, destination: string) => aws.analyzeReachability(t, { source, destination, protocol: "tcp", port: 80 });
  it("lists the connection both ways, and calls VPCs without one disconnected", () => {
    const { t, ends: [a, b, c] } = network();
    const { t: n, id } = peer(t, a, b);
    const r = analyze(n, a.instance, b.instance);
    expect(r.status).toBe("reachable");
    const kinds = ["instance", "network-interface", "security-group", "network-acl", "route-table", "vpc-peering-connection", "network-acl", "security-group", "network-interface", "instance"];
    expect(r.forward.map((x) => x.kind)).toEqual(kinds);
    expect(r.back.map((x) => x.kind)).toEqual(kinds);
    expect(r.forward[5].id).toBe(id);
    expect(analyze(n, a.instance, c.instance).explanation?.code).toBe("DISCONNECTED_VPCS");
    expect(analyze(ok(aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc })), a.instance, b.instance).explanation?.code).toBe("DISCONNECTED_VPCS");
    const third = ok(aws.createRoute(n, a.table, { destination: c.cidr, vpcPeeringConnectionId: id }));
    expect(analyze(third, a.instance, c.ip).explanation).toMatchObject({ code: "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR", kind: "vpc-peering-connection", id });
  });
  it("doesn't get to or from the peer's internet gateway", () => {
    const { t, ends: [a, b] } = network();
    let { t: n, id } = peer(t, a, b);
    n = ok(aws.createInternetGateway(n, {}));
    const igw = n.internetGateways[0].id;
    n = ok(aws.attachInternetGateway(n, igw, b.vpc));
    n = ok(aws.createRoute(n, a.table, { destination: ALL, vpcPeeringConnectionId: id }));
    expect(analyze(n, a.instance, igw).explanation?.code).toBe("PCX_REQUIRES_ADDRESS_IN_VPC_CIDR");
    expect(analyze(n, igw, a.instance).explanation?.code).toBe("IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS");
  });
  it("agrees with the walk on random peered networks", () => {
    const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed);
      const { t, ends } = network();
      let n = t;
      const ids: string[] = [];
      for (const [x, y] of [[0, 1], [1, 2]]) {
        if (next() < 0.15) continue;
        n = ok(aws.createPeeringConnection(n, { vpcId: ends[x].vpc, peerVpcId: ends[y].vpc }));
        const { id } = n.peeringConnections.at(-1)!;
        if (next() < 0.9) n = ok(aws.acceptPeeringConnection(n, id));
        ids.push(id);
        for (const [from, to] of [[x, y], [y, x]]) if (next() < 0.8) n = ok(aws.createRoute(n, ends[from].table, { destination: next() < 0.8 ? ends[to].cidr : `${ends[to].ip}/32`, vpcPeeringConnectionId: id }));
      }
      // Now and then a route that hopes for a way through.
      if (ids[0] && next() < 0.3) { const r = aws.createRoute(n, ends[0].table, { destination: ends[2].cidr, vpcPeeringConnectionId: ids[0] }); if (!r.error) n = r.topology; }
      for (const e of ends) if (next() < 0.3) {
        const g = n.securityGroups.find((s) => s.id === e.group)!;
        n = ok(aws.deleteSecurityGroupRule(n, g.id, "inbound", g.inbound[1].id));
        const r = aws.addSecurityGroupRule(n, g.id, "inbound", { ...tcp(80), peer: { groupId: ends[Math.floor(next() * 3)].group } });
        if (!r.error) n = r.topology;
      }
      if (ids[0] && next() < 0.1) n = ok(aws.deletePeeringConnection(n, ids[0]));
      expect(aws.validate(n), `seed ${seed}`).toEqual([]);
      for (const x of ends) for (const y of ends) {
        if (x === y) continue;
        const a = analyze(n, x.instance, y.ip), w = http(n, x, y.ip);
        const at = `seed ${seed}: ${a.summary} / ${w.summary}`;
        expect(a.status === "reachable", at).toBe(w.ok);
        const code = a.explanation?.code ?? a.status;
        seen.set(code, (seen.get(code) ?? 0) + 1);
        if (!w.ok) expect(a.explanation, at).toMatchObject({ code: last(w).code, path: last(w).reply ? "return" : "forward" });
      }
    }
    for (const c of ["reachable", "BAD_STATE_ROUTE", "NO_ROUTE_TO_DESTINATION", "ENI_SG_RULES_MISMATCH", "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR"]) expect(seen.get(c) ?? 0, c).toBeGreaterThan(5);
  });
});

describe("the map's line over a peering connection", () => {
  it("goes from one VPC's badge to the other's through the gaps between columns", () => {
    const at = (vpcId: string, y: number, strip: number): Spot => ({ in: "column", vpcId, column: 0, strip, left: 26, right: 240, y });
    const found = pathLines([at("a", 200, 50), at("a", 74, 50), at("b", 374, 350), at("b", 500, 350)], (n) => 21 + n * 224, 708)!;
    expect(found.lines).toHaveLength(3);
    for (const p of found.lines.flat()) expect([240, 245]).toContain(p.x);
  });
});
