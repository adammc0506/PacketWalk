import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl, show } from "../../src/shared/hcl";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";
const tcp = (port: number) => ({ protocol: "tcp", from: port, to: port });

/** A network that changes with each action, which returns the new id. */
function builder(t = aws.emptyTopology()) {
  const b = { t, go: (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  return b;
}

/** VPCs with one instance (.1.10 in zone a, on TCP 80) and a small attachment subnet in zone a (.9.0/28), whose default group lets everything in. */
function vpcs(cidrs = ["10.1.0.0/16", "10.2.0.0/16", "10.3.0.0/16"]) {
  const b = builder();
  const ends = cidrs.map((cidr, i) => {
    const name = "abcde"[i], net = cidr.split(".").slice(0, 2).join(".");
    const vpc = b.go((t) => aws.createVpc(t, { name, cidr }));
    const subnet = b.go((t) => aws.createSubnet(t, { name: `${name}-work`, vpcId: vpc, cidr: `${net}.1.0/24`, az: "eu-west-2a" }));
    const door = b.go((t) => aws.createSubnet(t, { name: `${name}-tgw`, vpcId: vpc, cidr: `${net}.9.0/28`, az: "eu-west-2a" }));
    const group = b.t.securityGroups.find((g) => g.vpcId === vpc)!.id;
    b.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
    const ip = `${net}.1.10`;
    const instance = b.go((t) => aws.runInstance(t, { name: `${name}1`, subnetId: subnet, privateIp: ip, listening: [{ protocol: "tcp", port: 80 }, { protocol: "udp", port: 80 }] }));
    const v = b.t.vpcs.find((x) => x.id === vpc)!;
    return { vpc, subnet, door, group, ip, instance, cidr, net, table: v.mainRouteTableId, acl: v.defaultNetworkAclId };
  });
  return { b, ends };
}
type End = ReturnType<typeof vpcs>["ends"][number];

/** All of them attached to one transit gateway with its defaults on, and 10.0.0.0/8 routed to it. */
function hub(cidrs?: string[]) {
  const { b, ends } = vpcs(cidrs);
  const tgw = b.go((t) => aws.createTransitGateway(t, { name: "hub" }));
  const table = b.t.transitGateways[0].associationDefaultRouteTableId!;
  const attachments = ends.map((e) => b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: e.vpc, subnetIds: [e.door] })));
  for (const e of ends) b.go((t) => aws.createRoute(t, e.table, { destination: "10.0.0.0/8", transitGatewayId: tgw }));
  return { b, ends, tgw, table, attachments };
}
const http = (t: aws.AwsTopology, from: End, ip: string) => aws.walk(t, { source: from.instance, destinationIp: ip, protocol: "tcp", port: 80 });
const last = (tr: aws.AwsTrace) => tr.steps[tr.steps.length - 1];
const table = (t: aws.AwsTopology, id: string) => t.transitGatewayRouteTables.find((r) => r.id === id)!;
const routes = (t: aws.AwsTopology, id: string) => aws.tgwRoutesOf(t, table(t, id)).map((r) => `${r.destination} ${r.type} ${r.state}`);

// https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
describe("transit gateways and attachments", () => {
  it("come with a default route table, unless association and propagation are both off", () => {
    const make = (defaultAssociation: boolean, defaultPropagation: boolean) => ok(aws.createTransitGateway(aws.emptyTopology(), { defaultAssociation, defaultPropagation }));
    const both = make(true, true);
    expect(both.transitGateways[0]).toMatchObject({ associationDefaultRouteTableId: both.transitGatewayRouteTables[0].id, propagationDefaultRouteTableId: both.transitGatewayRouteTables[0].id });
    expect(make(true, false).transitGatewayRouteTables).toHaveLength(1);
    expect(make(true, false).transitGateways[0].propagationDefaultRouteTableId).toBeUndefined();
    expect(make(false, false).transitGatewayRouteTables).toEqual([]);
    expect(both.transitGateways[0].id).toMatch(/^tgw-0[0-9a-f]{16}$/);
  });
  it("attach with one subnet per zone, once per VPC, taking an address in each", () => {
    const { b, ends: [a, c] } = vpcs();
    const tgw = b.go((t) => aws.createTransitGateway(t, {}));
    const attach = (vpcId: string, subnetIds: string[]) => aws.createVpcAttachment(b.t, { transitGatewayId: tgw, vpcId, subnetIds });
    expect(code(attach(a.vpc, []))).toBe("MissingParameter");
    expect(attach(a.vpc, [a.subnet, a.door]).error?.message).toContain("one subnet per Availability Zone");
    expect(code(attach(a.vpc, [c.door]))).toBe("InvalidParameterValue");
    const free = aws.availableAddresses(b.t, b.t.subnets.find((s) => s.id === a.door)!);
    const id = b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: a.vpc, subnetIds: [a.door] }));
    expect(id).toMatch(/^tgw-attach-0/);
    expect(aws.availableAddresses(b.t, b.t.subnets.find((s) => s.id === a.door)!)).toBe(free - 1);
    expect(code(attach(a.vpc, [a.subnet]))).toBe("Resource.AlreadyAssociated");
    expect(aws.validate(b.t)).toEqual([]);
  });
  it("keep their interface when a zone is added", () => {
    const { b, ends: [a], attachments: [id] } = hub();
    const second = b.go((t) => aws.createSubnet(t, { vpcId: a.vpc, cidr: "10.1.10.0/28", az: "eu-west-2b" }));
    const before = b.t.transitGatewayAttachments[0].interfaces[0];
    b.go((t) => aws.modifyVpcAttachment(t, id, { subnetIds: [a.door, second], applianceMode: true }));
    expect(b.t.transitGatewayAttachments[0].interfaces[0]).toEqual(before);
    expect(b.t.transitGatewayAttachments[0]).toMatchObject({ applianceMode: true, interfaces: [{}, { subnetId: second }] });
    expect(code(aws.modifyVpcAttachment(b.t, id, { subnetIds: [] }))).toBe("MissingParameter");
  });
  it("stop the transit gateway, the VPC and the subnet from being deleted", () => {
    const { b, ends: [a], tgw, attachments, table: main } = hub();
    expect(code(aws.deleteTransitGateway(b.t, tgw))).toBe("DependencyViolation");
    expect(code(aws.deleteSubnet(b.t, a.door))).toBe("DependencyViolation");
    b.go((t) => aws.terminateInstance(t, a.instance));
    expect(aws.deleteVpc(b.t, a.vpc).error?.message).toContain(attachments[0]);
    expect(code(aws.deleteTgwRouteTable(b.t, main))).toBe("OperationNotPermitted");
    for (const id of attachments) b.go((t) => aws.deleteVpcAttachment(t, id));
    expect(aws.routeState(b.t, b.t.routeTables.find((r) => r.id === a.table)!, b.t.routeTables.find((r) => r.id === a.table)!.routes[0])).toBe("blackhole");
    b.go((t) => aws.deleteTransitGateway(t, tgw));
    expect(b.t.transitGatewayRouteTables).toEqual([]);
    expect(aws.validate(b.t)).toEqual([]);
  });
  it("keep to the quotas", () => {
    const b = builder();
    for (let i = 0; i < 5; i++) b.go((t) => aws.createTransitGateway(t, {}));
    expect(code(aws.createTransitGateway(b.t, {}))).toBe("ResourceLimitExceeded");
    const [{ id }] = b.t.transitGateways;
    for (let i = 1; i < 20; i++) b.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: id }));
    expect(code(aws.createTgwRouteTable(b.t, { transitGatewayId: id }))).toBe("ResourceLimitExceeded");
  });
  it("must exist in the VPC before a route can use them, and only for addresses outside it", () => {
    const { b, ends: [a] } = vpcs();
    const tgw = b.go((t) => aws.createTransitGateway(t, {}));
    expect(aws.createRoute(b.t, a.table, { destination: ALL, transitGatewayId: tgw }).error?.message).toContain("Attach the VPC first");
    b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: a.vpc, subnetIds: [a.door] }));
    expect(aws.createRoute(b.t, a.table, { destination: "10.1.1.0/24", transitGatewayId: tgw }).error?.message).toContain("can't go to a transit gateway");
    b.go((t) => aws.createRoute(t, a.table, { destination: ALL, transitGatewayId: tgw }));
  });
});

describe("transit gateway route tables", () => {
  it("get each VPC's blocks by propagation, also ones added later", () => {
    const { b, ends: [a], table: main } = hub();
    expect(routes(b.t, main)).toEqual(["10.1.0.0/16 propagated active", "10.2.0.0/16 propagated active", "10.3.0.0/16 propagated active"]);
    b.go((t) => aws.associateVpcCidr(t, a.vpc, "10.11.0.0/16"));
    expect(routes(b.t, main)).toContain("10.11.0.0/16 propagated active");
  });
  it("let a static route replace the propagated one for the same block, and bring that back", () => {
    const { b, table: main, attachments: [, , c] } = hub();
    b.go((t) => aws.createTgwRoute(t, main, { destination: "10.2.0.0/16" }));
    expect(routes(b.t, main)).toEqual(expect.arrayContaining(["10.2.0.0/16 static blackhole"]));
    expect(routes(b.t, main)).toHaveLength(3);
    expect(code(aws.createTgwRoute(b.t, main, { destination: "10.2.0.0/16", attachmentId: c }))).toBe("RouteAlreadyExists");
    b.go((t) => aws.deleteTgwRoute(t, main, "10.2.0.0/16"));
    expect(routes(b.t, main)).toContain("10.2.0.0/16 propagated active");
    expect(code(aws.deleteTgwRoute(b.t, main, "10.2.0.0/16"))).toBe("InvalidRoute.NotFound");
  });
  it("take no propagated routes from a VPC that overlaps one attached before it", () => {
    const { b, table: main, attachments } = hub(["10.1.0.0/16", "10.1.0.0/16"]);
    expect(routes(b.t, main)).toEqual(["10.1.0.0/16 propagated active"]);
    expect(aws.tgwRoutesOf(b.t, table(b.t, main))[0].attachmentId).toBe(attachments[0]);
    expect(aws.propagationBlocked(b.t, b.t.transitGatewayAttachments[1])?.id).toBe(b.t.vpcs[0].id);
  });
  it("have one association per attachment, to be deleted before the next, and any number of propagations", () => {
    const { b, table: main, tgw, attachments: [a] } = hub();
    const other = b.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw, name: "other" }));
    expect(code(aws.associateTgwRouteTable(b.t, other, a))).toBe("Resource.AlreadyAssociated");
    b.go((t) => aws.disassociateTgwRouteTable(t, main, a));
    b.go((t) => aws.associateTgwRouteTable(t, other, a));
    b.go((t) => aws.setTgwPropagation(t, other, a, true));
    expect(b.t.transitGatewayRouteTables.map((r) => r.propagatingIds.includes(a))).toEqual([true, true]);
    expect(code(aws.setTgwPropagation(b.t, other, a, true))).toBe("InvalidParameterValue");
    expect(code(aws.deleteTgwRouteTable(b.t, other))).toBe("DependencyViolation");
    b.go((t) => aws.disassociateTgwRouteTable(t, other, a));
    b.go((t) => aws.deleteTgwRouteTable(t, other));
  });
  it("belong to one transit gateway", () => {
    const { b, attachments: [a] } = hub();
    b.go((t) => aws.createTransitGateway(t, {}));
    const foreign = b.t.transitGatewayRouteTables[1].id;
    for (const r of [aws.associateTgwRouteTable(b.t, foreign, a), aws.setTgwPropagation(b.t, foreign, a, true), aws.createTgwRoute(b.t, foreign, { destination: ALL, attachmentId: a })]) expect(r.error?.message).toContain("different transit gateways");
  });
});

describe("the walk through a transit gateway", () => {
  it("connects every VPC to every other, addresses unchanged", () => {
    const { b, ends, tgw } = hub();
    for (const x of ends) for (const y of ends) if (x !== y) {
      const tr = http(b.t, x, y.ip);
      expect(tr).toMatchObject({ ok: true, path: [x.instance, tgw, y.instance], delivered: { sourceIp: x.ip } });
    }
    const kinds = http(b.t, ends[0], ends[1].ip).steps.filter((s) => !s.reply).map((s) => s.kind);
    expect(kinds).toEqual(["security-group", "network-acl", "route-table", "network-acl", "transit-gateway-attachment", "transit-gateway-route-table", "transit-gateway-attachment", "network-acl", "route-table", "network-acl", "security-group", "instance"]);
  });
  it("needs routes in both VPCs", () => {
    const { b, ends: [a, c] } = hub();
    const without = (id: string) => ok(aws.deleteRoute(b.t, id, "10.0.0.0/8"));
    expect(last(http(without(a.table), a, c.ip))).toMatchObject({ code: "NO_ROUTE_TO_DESTINATION" });
    expect(last(http(without(c.table), a, c.ip))).toMatchObject({ code: "NO_ROUTE_TO_DESTINATION", reply: true });
  });
  it("only takes traffic from zones the attachment has a subnet in, but delivers to all", () => {
    const { b, ends: [a, c], tgw } = hub();
    const subnet = b.go((t) => aws.createSubnet(t, { name: "a-b", vpcId: a.vpc, cidr: "10.1.2.0/24", az: "eu-west-2b" }));
    const id = b.go((t) => aws.runInstance(t, { name: "far", subnetId: subnet, privateIp: "10.1.2.10", listening: [{ protocol: "tcp", port: 80 }] }));
    const out = aws.walk(b.t, { source: id, destinationIp: c.ip, protocol: "tcp", port: 80 });
    expect(last(out)).toMatchObject({ code: "TGW_ROUTE_AZ_RESTRICTION", kind: "transit-gateway-attachment" });
    // It can be reached, but its reply hits the same wall.
    const back = http(b.t, c, "10.1.2.10");
    expect(back.delivered?.instanceId).toBe(id);
    expect(last(back)).toMatchObject({ code: "TGW_ROUTE_AZ_RESTRICTION", reply: true });
    const door = b.go((t) => aws.createSubnet(t, { vpcId: a.vpc, cidr: "10.1.10.0/28", az: "eu-west-2b" }));
    b.go((t) => aws.modifyVpcAttachment(t, b.t.transitGatewayAttachments[0].id, { subnetIds: [a.door, door] }));
    const now = aws.walk(b.t, { source: id, destinationIp: c.ip, protocol: "tcp", port: 80 });
    expect(now).toMatchObject({ ok: true, path: [id, tgw, c.instance] });
    expect(now.steps.some((s) => s.detail.includes("the attachment isn't in eu-west-2b"))).toBe(true);
    expect(http(b.t, c, "10.1.2.10").ok).toBe(true);
  });
  it("stops at a missing association, a missing route and a blackhole", () => {
    const { b, ends: [a, c], table: main, attachments: [x, y] } = hub();
    expect(last(http(ok(aws.disassociateTgwRouteTable(b.t, main, x)), a, c.ip))).toMatchObject({ code: "TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION", id: x });
    expect(last(http(ok(aws.setTgwPropagation(b.t, main, y, false)), a, c.ip))).toMatchObject({ code: "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT", id: main });
    // The reply uses the table of the attachment it comes from.
    expect(last(http(ok(aws.setTgwPropagation(b.t, main, x, false)), a, c.ip))).toMatchObject({ code: "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT", reply: true });
    expect(last(http(ok(aws.createTgwRoute(b.t, main, { destination: `${c.ip}/32` })), a, c.ip))).toMatchObject({ code: "TGW_RTB_BAD_STATE_ROUTE" });
    const gone = ok(aws.deleteVpcAttachment(ok(aws.createTgwRoute(b.t, main, { destination: c.cidr, attachmentId: y })), y));
    expect(last(http(gone, a, c.ip)).code).toBe("TGW_RTB_BAD_STATE_ROUTE");
    // A less specific blackhole does nothing to the propagated routes.
    expect(http(ok(aws.createTgwRoute(b.t, main, { destination: "10.0.0.0/8" })), a, c.ip).ok).toBe(true);
  });
  // "Example: Isolated VPCs with shared services", same page.
  it("isolates VPCs from each other but not from shared services, with two route tables", () => {
    const { b, ends: [a, c, shared], tgw, table: main, attachments: [x, y, z] } = hub();
    const spokes = b.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw, name: "spokes" }));
    for (const id of [x, y]) { b.go((t) => aws.disassociateTgwRouteTable(t, main, id)); b.go((t) => aws.associateTgwRouteTable(t, spokes, id)); }
    b.go((t) => aws.setTgwPropagation(t, spokes, z, true));
    for (const e of [a, c]) { expect(http(b.t, e, shared.ip).ok).toBe(true); expect(http(b.t, shared, e.ip).ok).toBe(true); }
    expect(last(http(b.t, a, c.ip))).toMatchObject({ code: "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT", id: spokes });
    expect(last(http(b.t, c, a.ip)).code).toBe("TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT");
  });

  // https://docs.aws.amazon.com/vpc/latest/tgw/tgw-nacls.html
  describe("and network ACLs", () => {
    /** Gives a subnet an ACL that allows everything but what's denied. */
    const guard = (t: aws.AwsTopology, vpcId: string, subnetId: string, deny: { direction: aws.Direction; cidr: string }) => {
      const b = builder(t);
      const acl = b.go((t) => aws.createNetworkAcl(t, { vpcId }));
      for (const direction of ["inbound", "outbound"] as const) b.go((t) => aws.addNetworkAclEntry(t, acl, direction, { number: 100, protocol: "-1", cidr: ALL, action: "allow" }));
      b.go((t) => aws.addNetworkAclEntry(t, acl, deny.direction, { number: 50, protocol: "-1", cidr: deny.cidr, action: "deny" }));
      b.go((t) => aws.associateNetworkAcl(t, subnetId, acl));
      return b.t;
    };
    it("checks the sender's attachment subnet inbound, and the receiver's outbound", () => {
      const { b, ends: [a, c] } = hub();
      expect(last(http(guard(b.t, a.vpc, a.door, { direction: "inbound", cidr: a.cidr }), a, c.ip))).toMatchObject({ kind: "network-acl", code: "SUBNET_ACL_RESTRICTION" });
      expect(last(http(guard(b.t, c.vpc, c.door, { direction: "outbound", cidr: c.cidr }), a, c.ip))).toMatchObject({ kind: "network-acl", code: "SUBNET_ACL_RESTRICTION" });
      // "Outbound rules are not used to evaluate traffic from the instances to the transit gateway", nor inbound ones for what comes from it.
      expect(http(guard(b.t, a.vpc, a.door, { direction: "outbound", cidr: c.cidr }), a, c.ip).ok).toBe(true);
      expect(http(guard(b.t, c.vpc, c.door, { direction: "inbound", cidr: a.cidr }), a, c.ip).ok).toBe(true);
    });
    it("checks nothing on the way from the transit gateway to an instance in the attachment's own subnet", () => {
      const { b, ends: [a, c] } = vpcs();
      const tgw = b.go((t) => aws.createTransitGateway(t, {}));
      for (const e of [a, c]) { b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: e.vpc, subnetIds: [e.subnet] })); b.go((t) => aws.createRoute(t, e.table, { destination: "10.0.0.0/8", transitGatewayId: tgw })); }
      expect(http(b.t, a, c.ip).ok).toBe(true);
      const denyIn = guard(b.t, c.vpc, c.subnet, { direction: "inbound", cidr: a.cidr });
      expect(http(denyIn, a, c.ip).ok).toBe(true);
      // The other way both directions count: "Outbound rules use the destination IP address", "Inbound rules use the source IP address".
      expect(last(http(guard(b.t, a.vpc, a.subnet, { direction: "inbound", cidr: a.cidr }), a, c.ip)).kind).toBe("network-acl");
      expect(last(http(guard(b.t, a.vpc, a.subnet, { direction: "outbound", cidr: c.cidr }), a, c.ip)).kind).toBe("network-acl");
    });
  });

  // "Example: Centralized outbound routing to the internet", same page as the first.
  function egress() {
    const h = hub();
    const { b, ends: [, , c], tgw, table: main, attachments: [, , z] } = h;
    const igw = b.go((t) => aws.createInternetGateway(t, {}));
    b.go((t) => aws.attachInternetGateway(t, igw, c.vpc));
    const pub = b.go((t) => aws.createSubnet(t, { name: "pub", vpcId: c.vpc, cidr: "10.3.0.0/24", az: "eu-west-2a" }));
    const pubTable = b.go((t) => aws.createRouteTable(t, { name: "public", vpcId: c.vpc }));
    b.go((t) => aws.associateRouteTable(t, pub, pubTable));
    b.go((t) => aws.createRoute(t, pubTable, { destination: ALL, gatewayId: igw }));
    b.go((t) => aws.createRoute(t, pubTable, { destination: "10.0.0.0/8", transitGatewayId: tgw }));
    const eip = b.go((t) => aws.allocateAddress(t, {}));
    const nat = b.go((t) => aws.createNatGateway(t, { subnetId: pub, allocationId: eip }));
    b.go((t) => aws.createRoute(t, c.table, { destination: ALL, natGatewayId: nat }));
    b.go((t) => aws.createTgwRoute(t, main, { destination: ALL, attachmentId: z }));
    b.go((t) => aws.createRoute(t, h.ends[0].table, { destination: ALL, transitGatewayId: tgw }));
    return { ...h, igw, nat, pubTable, publicIp: b.t.elasticIps[0].publicIp };
  }
  const web = (t: aws.AwsTopology, e: End) => aws.walk(t, { source: e.instance, destinationIp: "198.51.100.80", protocol: "tcp", port: 443 });
  it("shares one VPC's NAT gateway, whose subnet needs a route back", () => {
    const { b, ends: [a, , c], tgw, igw, nat, pubTable, publicIp } = egress();
    expect(web(b.t, a)).toMatchObject({ ok: true, egressIp: publicIp, path: [a.instance, tgw, nat, igw, aws.INTERNET] });
    expect(last(web(ok(aws.deleteRoute(b.t, pubTable, "10.0.0.0/8")), a))).toMatchObject({ kind: "route-table", reply: true });
    // Attached through a subnet that goes straight to the internet gateway: "the internet gateway drops the traffic".
    const direct = ok(aws.replaceRoute(b.t, c.table, ALL, igw));
    expect(last(web(direct, a))).toMatchObject({ kind: "internet-gateway", code: "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS" });
    // Or back to the transit gateway.
    expect(last(web(ok(aws.replaceRoute(b.t, c.table, ALL, { transitGatewayId: tgw })), a)).code).toBe("NO_PATH");
  });
  it("carries what a public NAT gateway sends, from the gateway's private address", () => {
    const { b, ends: [a, , c], tgw, nat } = egress();
    b.go((t) => aws.deleteRoute(t, c.table, "10.0.0.0/8"));
    const natIp = (b.t.natGateways[0] as aws.ZonalNatGateway).privateIp;
    expect(http(b.t, c, a.ip)).toMatchObject({ ok: true, path: [c.instance, nat, tgw, a.instance], delivered: { sourceIp: natIp } });
  });
  it("says what isn't simulated: a regional NAT gateway behind it, and its own interfaces", () => {
    const { b, ends: [a, , c] } = egress();
    const regional = b.go((t) => aws.createNatGateway(t, { availabilityMode: "regional", vpcId: c.vpc }));
    expect(last(web(ok(aws.replaceRoute(b.t, c.table, ALL, { natGatewayId: regional })), a)).code).toBe("not-simulated");
    expect(last(http(b.t, a, b.t.transitGatewayAttachments[2].interfaces[0].privateIp)).code).toBe("not-simulated");
  });

  // "Enable communication between overlapping networks": https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-scenarios.html, with an instance in place of its load balancer.
  it("lets VPCs with the same addresses talk through a private NAT gateway", () => {
    const { b, ends: [a, c] } = vpcs(["10.0.0.0/16", "10.0.0.0/16"]);
    const [routableA, routableB] = [[a, "100.64.1.0/24"], [c, "100.64.2.0/24"]].map(([e, cidr]) => {
      b.go((t) => aws.associateVpcCidr(t, (e as End).vpc, cidr as string));
      return b.go((t) => aws.createSubnet(t, { vpcId: (e as End).vpc, cidr: cidr as string, az: "eu-west-2a" }));
    });
    const tgw = b.go((t) => aws.createTransitGateway(t, { defaultPropagation: false }));
    const main = b.t.transitGatewayRouteTables[0].id;
    const x = b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: a.vpc, subnetIds: [routableA] }));
    const y = b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: c.vpc, subnetIds: [routableB] }));
    b.go((t) => aws.createTgwRoute(t, main, { destination: "100.64.1.0/24", attachmentId: x }));
    b.go((t) => aws.createTgwRoute(t, main, { destination: "100.64.2.0/24", attachmentId: y }));
    // No internet gateway, and no Elastic IP address.
    expect(code(aws.createNatGateway(b.t, { subnetId: routableA }))).toBe("MissingParameter");
    const nat = b.go((t) => aws.createNatGateway(t, { subnetId: routableA, connectivityType: "private" }));
    const table = b.go((t) => aws.createRouteTable(t, { vpcId: a.vpc }));
    b.go((t) => aws.associateRouteTable(t, routableA, table));
    b.go((t) => aws.createRoute(t, table, { destination: "100.64.2.0/24", transitGatewayId: tgw }));
    b.go((t) => aws.createRoute(t, a.table, { destination: "100.64.2.0/24", natGatewayId: nat }));
    b.go((t) => aws.createRoute(t, c.table, { destination: "100.64.1.0/24", transitGatewayId: tgw }));
    const server = b.go((t) => aws.runInstance(t, { subnetId: routableB, privateIp: "100.64.2.10", listening: [{ protocol: "tcp", port: 80 }] }));
    expect(aws.validate(b.t)).toEqual([]);
    const natIp = (b.t.natGateways[0] as aws.ZonalNatGateway).privateIp;
    expect(http(b.t, a, "100.64.2.10")).toMatchObject({ ok: true, path: [a.instance, nat, tgw, server], delivered: { sourceIp: natIp } });
    expect(aws.toCloudFormation(b.t)).toContain("ConnectivityType: private");
    expect(aws.toTerraform(b.t)).toMatch(/connectivity_type += "private"/);
    // "If you route traffic from the private NAT gateway to the internet gateway, the internet gateway drops the traffic."
    const igw = b.go((t) => aws.createInternetGateway(t, {}));
    b.go((t) => aws.attachInternetGateway(t, igw, a.vpc));
    b.go((t) => aws.createRoute(t, table, { destination: ALL, gatewayId: igw }));
    b.go((t) => aws.createRoute(t, a.table, { destination: ALL, natGatewayId: nat }));
    expect(last(aws.walk(b.t, { source: a.instance, destinationIp: "198.51.100.80", protocol: "tcp", port: 443 }))).toMatchObject({ kind: "internet-gateway", code: "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS" });
    b.go((t) => aws.detachInternetGateway(t, igw));
    const eip = b.go((t) => aws.allocateAddress(t, {}));
    expect(code(aws.createNatGateway(b.t, { subnetId: routableA, connectivityType: "private", allocationId: eip }))).toBe("InvalidParameterValue");
  });

  it("can bring a reply back that went out over peering", () => {
    const { b, ends: [a, c], tgw } = hub();
    const pcx = b.go((t) => aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: c.vpc }));
    b.go((t) => aws.acceptPeeringConnection(t, pcx));
    b.go((t) => aws.createRoute(t, a.table, { destination: c.cidr, vpcPeeringConnectionId: pcx }));
    expect(http(b.t, a, c.ip)).toMatchObject({ ok: true, path: [a.instance, pcx, c.instance] });
    expect(http(b.t, c, a.ip)).toMatchObject({ ok: true, path: [c.instance, tgw, a.instance] });
  });
  it("doesn't carry security group membership", () => {
    const { b, ends: [a, c] } = hub();
    const pcx = b.go((t) => aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: c.vpc }));
    b.go((t) => aws.acceptPeeringConnection(t, pcx));
    const g = b.t.securityGroups.find((s) => s.id === c.group)!;
    b.go((t) => aws.addSecurityGroupRule(t, g.id, "inbound", { ...tcp(80), peer: { groupId: a.group } }));
    b.go((t) => aws.deleteSecurityGroupRule(t, g.id, "inbound", g.inbound.find((r) => "cidr" in r.peer)!.id));
    expect(last(http(b.t, a, c.ip)).code).toBe("ENI_SG_RULES_MISMATCH");
    b.go((t) => aws.createRoute(t, a.table, { destination: c.cidr, vpcPeeringConnectionId: pcx }));
    expect(http(b.t, a, c.ip).ok).toBe(true);
  });
  it("says that a flow hash picks the zone in appliance mode", () => {
    const { b, ends: [a, c], attachments: [, y] } = hub();
    const [work, door] = [["10.2.2.0/24", "eu-west-2b"], ["10.2.10.0/28", "eu-west-2b"]].map(([cidr, az]) => b.go((t) => aws.createSubnet(t, { vpcId: c.vpc, cidr, az })));
    b.go((t) => aws.runInstance(t, { subnetId: work, privateIp: "10.2.2.10", listening: [{ protocol: "tcp", port: 80 }] }));
    b.go((t) => aws.modifyVpcAttachment(t, y, { subnetIds: [c.door, door], applianceMode: true }));
    const says = (ip: string) => http(b.t, a, ip).steps.some((s) => s.detail.includes("flow hash"));
    expect(says("10.2.2.10")).toBe(true);
    // "Scenario 1: Intra-Availability Zone Traffic" stays in its zone.
    expect(says(c.ip)).toBe(false);
  });
});

describe("Reachability Analyzer through a transit gateway", () => {
  const analyze = (t: aws.AwsTopology, source: string, destination: string, protocol: "tcp" | "udp" = "udp") => aws.analyzeReachability(t, { source, destination, protocol, port: 80 });
  it("lists the attachments and the transit gateway route table", () => {
    const { b, ends: [a, c], table: main, attachments: [x, y] } = hub();
    const r = analyze(b.t, a.instance, c.instance);
    expect(r.status).toBe("reachable");
    expect(r.forward.filter((p) => p.kind.startsWith("transit")).map((p) => p.id)).toEqual([x, main, y]);
    expect(r.back.filter((p) => p.kind.startsWith("transit")).map((p) => p.id)).toEqual([y, main, x]);
  });
  // "With the TCP protocol, when a network path traverses a transit gateway route table, only forward traffic is analyzed": https://docs.aws.amazon.com/vpc/latest/reachability/how-reachability-analyzer-works.html
  it("looks at the reply with UDP, but not with TCP", () => {
    const { b, ends: [a, c], table: main, attachments: [x, y] } = hub();
    expect(analyze(b.t, a.instance, c.instance, "tcp")).toMatchObject({ status: "reachable", back: [], notes: [expect.stringContaining("Only the way there was analyzed")] });
    b.go((t) => aws.deleteRoute(t, c.table, "10.0.0.0/8"));
    expect(http(b.t, a, c.ip).ok).toBe(false);
    const r = analyze(b.t, a.instance, c.instance, "tcp");
    expect(r.status).toBe("reachable");
    expect(r.forward.filter((p) => p.kind.startsWith("transit")).map((p) => p.id)).toEqual([x, main, y]);
    expect(analyze(b.t, a.instance, c.instance)).toMatchObject({ status: "not-reachable", explanation: { code: "NO_ROUTE_TO_DESTINATION", path: "return" } });
  });
  it("agrees with the walk on random networks", () => {
    const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
    const seen = new Map<string, number>();
    for (let seed = 1; seed <= 250; seed++) {
      const next = random(seed);
      const { b, ends } = vpcs();
      const tgw = b.go((t) => aws.createTransitGateway(t, { defaultPropagation: next() < 0.8 }));
      const main = b.t.transitGatewayRouteTables[0].id;
      const other = b.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw }));
      const zoneB = ends.map((e) => (next() < 0.3 ? b.go((t) => aws.createSubnet(t, { vpcId: e.vpc, cidr: `${e.net}.10.0/28`, az: "eu-west-2b" })) : undefined));
      ends.forEach((e, i) => {
        if (next() < 0.1) return;
        const subnetIds = zoneB[i] && next() < 0.5 ? [zoneB[i]!] : [next() < 0.7 ? e.door : e.subnet];
        const id = b.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: e.vpc, subnetIds, applianceMode: next() < 0.2 }));
        if (next() < 0.9) b.go((t) => aws.createRoute(t, e.table, { destination: next() < 0.5 ? ALL : "10.0.0.0/8", transitGatewayId: tgw }));
        if (next() < 0.3) { b.go((t) => aws.disassociateTgwRouteTable(t, main, id)); if (next() < 0.8) b.go((t) => aws.associateTgwRouteTable(t, other, id)); }
        if (next() < 0.7) b.go((t) => aws.setTgwPropagation(t, other, id, true));
      });
      if (next() < 0.2) b.go((t) => aws.createTgwRoute(t, next() < 0.5 ? main : other, { destination: ends[1].cidr }));
      if (next() < 0.2) {
        const acl = ends[Math.floor(next() * 3)].acl;
        b.go((t) => aws.addNetworkAclEntry(t, acl, next() < 0.5 ? "inbound" : "outbound", { number: 50, protocol: "-1", cidr: ends[Math.floor(next() * 3)].cidr, action: "deny" }));
      }
      if (next() < 0.15 && b.t.transitGatewayAttachments.length) b.go((t) => aws.deleteVpcAttachment(t, b.t.transitGatewayAttachments[0].id));
      expect(aws.validate(b.t), `seed ${seed}`).toEqual([]);
      for (const x of ends) for (const y of ends) {
        if (x === y) continue;
        const a = analyze(b.t, x.instance, y.ip), w = aws.walk(b.t, { source: x.instance, destinationIp: y.ip, protocol: "udp", port: 80 });
        const at = `seed ${seed}: ${a.summary} / ${w.summary}`;
        expect(a.status === "reachable", at).toBe(w.ok);
        // With TCP only the way there counts for the analyzer.
        const h = http(b.t, x, y.ip);
        expect(h.ok, at).toBe(w.ok);
        expect(analyze(b.t, x.instance, y.ip, "tcp").status === "reachable", at).toBe(h.ok || !!last(h).reply);
        const c = a.explanation?.code ?? a.status;
        seen.set(c, (seen.get(c) ?? 0) + 1);
        if (!w.ok && c !== "not-simulated") expect(a.explanation, at).toMatchObject({ code: last(w).code, path: last(w).reply ? "return" : "forward" });
      }
    }
    for (const c of ["reachable", "BAD_STATE_ROUTE", "NO_ROUTE_TO_DESTINATION", "SUBNET_ACL_RESTRICTION", "TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION", "TGW_ROUTE_AZ_RESTRICTION", "TGW_RTB_BAD_STATE_ROUTE", "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT"]) expect(seen.get(c) ?? 0, c).toBeGreaterThan(5);
  });
});

// Property names: aws-resource-ec2-transitgateway.html and its neighbours in the CloudFormation template reference. Arguments: the provider's ec2_transit_gateway pages.
describe("exports", () => {
  function exported() {
    const { b, ends, tgw, table: main, attachments: [x, y, z] } = hub();
    const other = b.go((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw, name: "spokes" }));
    b.go((t) => aws.setTgwPropagation(t, other, x, true));
    b.go((t) => aws.createTgwRoute(t, other, { destination: ALL, attachmentId: y }));
    b.go((t) => aws.createTgwRoute(t, other, { destination: "10.0.0.0/8" }));
    b.go((t) => aws.createTgwRoute(t, main, { destination: "10.99.0.0/16", attachmentId: z }));
    b.go((t) => aws.deleteVpcAttachment(t, z));
    return { t: b.t, ends };
  }
  it("write out every table, association, propagation and route as CloudFormation", () => {
    const { Resources } = yamlToJs(parseYaml(aws.toCloudFormation(exported().t))) as { Resources: Record<string, { Type: string; DependsOn?: string; Properties?: Record<string, any> }> };
    const of = (type: string) => Object.entries(Resources).filter(([, r]) => r.Type === `AWS::EC2::${type}`);
    expect(of("TransitGateway")[0][1].Properties).toEqual({ DefaultRouteTableAssociation: "disable", DefaultRouteTablePropagation: "disable", Tags: [{ Key: "Name", Value: "hub" }] });
    expect(of("TransitGatewayVpcAttachment").map(([, r]) => Object.keys(r.Properties!))).toEqual([["TransitGatewayId", "VpcId", "SubnetIds", "Options"], ["TransitGatewayId", "VpcId", "SubnetIds", "Options"]]);
    expect([of("TransitGatewayRouteTable"), of("TransitGatewayRouteTableAssociation"), of("TransitGatewayRouteTablePropagation")].map((x) => x.length)).toEqual([2, 2, 3]);
    expect(of("TransitGatewayRoute").map(([, r]) => [r.Properties!.DestinationCidrBlock, !!r.Properties!.Blackhole, !!r.Properties!.TransitGatewayAttachmentId])).toEqual([["10.99.0.0/16", true, false], ["0.0.0.0/0", false, true], ["10.0.0.0/8", true, false]]);
    // The VPC routes wait for the attachment; the third VPC's is a blackhole, so it's left out.
    const vpcRoutes = of("Route");
    expect(vpcRoutes.map(([, r]) => r.DependsOn)).toEqual(of("TransitGatewayVpcAttachment").map(([id]) => id));
    const refs = (v: unknown): string[] => (v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => (k === "Ref" ? [x as string] : refs(x))) : []);
    for (const r of Object.values(Resources)) for (const id of refs(r.Properties)) if (!/^(InstanceType|.*Image)$/.test(id)) expect(Object.keys(Resources)).toContain(id);
  });
  it("and as Terraform", () => {
    const text = aws.toTerraform(exported().t);
    const list = parseHcl(text).blocks.filter((x) => x.type === "resource").map((x) => ({ type: x.labels[0], name: x.labels[1], body: x.body }));
    const of = (type: string) => list.filter((r) => r.type === `aws_ec2_transit_gateway${type}`);
    expect([of(""), of("_vpc_attachment"), of("_route_table"), of("_route_table_association"), of("_route_table_propagation"), of("_route")].map((x) => x.length)).toEqual([1, 2, 2, 2, 3, 3]);
    const known: Record<string, string> = {
      "": "description default_route_table_association default_route_table_propagation tags", _route_table: "transit_gateway_id tags",
      _vpc_attachment: "transit_gateway_id vpc_id subnet_ids appliance_mode_support transit_gateway_default_route_table_association transit_gateway_default_route_table_propagation tags",
      _route_table_association: "transit_gateway_attachment_id transit_gateway_route_table_id", _route_table_propagation: "transit_gateway_attachment_id transit_gateway_route_table_id",
      _route: "destination_cidr_block blackhole transit_gateway_attachment_id transit_gateway_route_table_id",
    };
    for (const [type, args] of Object.entries(known)) for (const r of of(type)) expect(args.split(" ")).toEqual(expect.arrayContaining([...r.body.attrs.keys()]));
    const addresses = list.map((r) => `${r.type}.${r.name}`);
    expect(new Set(addresses).size).toBe(addresses.length);
    for (const [address] of text.replace(/"(?:[^"\\]|\\.)*"/g, "").matchAll(/\baws_\w+\.\w+/g)) expect(addresses).toContain(address);
    const main = list.filter((r) => r.type === "aws_default_route_table");
    expect(main.map((r) => show(r.body.attrs.get("depends_on")!))).toEqual(of("_vpc_attachment").map((r) => `[aws_ec2_transit_gateway_vpc_attachment.${r.name}]`));
  });
});
