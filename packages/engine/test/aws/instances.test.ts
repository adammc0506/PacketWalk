import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { parseSandbox } from "../../../../apps/web/src/aws/saves";
import { awsSearch } from "../../../../apps/web/src/aws/search";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";

/** A VPC with two subnets and an attached internet gateway, but no route to it. */
function network() {
  let t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
  const vpc = t.vpcs[0];
  for (const cidr of ["10.0.1.0/24", "10.0.2.0/24"]) t = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr }));
  t = ok(aws.createInternetGateway(t, { name: "edge" }));
  t = ok(aws.attachInternetGateway(t, t.internetGateways[0].id, vpc.id));
  return { t, vpc, a: t.subnets[0], b: t.subnets[1], igw: t.internetGateways[0], main: t.routeTables[0].id };
}
const last = (t: aws.AwsTopology) => t.instances[t.instances.length - 1];
const byId = (t: aws.AwsTopology, id: string) => t.instances.find((i) => i.id === id)!;
const ipOf = (t: aws.AwsTopology, id: string) => aws.publicIpOf(t, byId(t, id));

describe("AWS internet gateways", () => {
  it("start detached, and join one VPC, which takes one", () => {
    let { t, vpc, igw } = network();
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    t = ok(aws.createInternetGateway(t));
    const spare = t.internetGateways[1];
    expect(spare.vpcId).toBeUndefined();
    expect(code(aws.attachInternetGateway(t, igw.id, t.vpcs[1].id))).toBe("Resource.AlreadyAssociated");
    expect(aws.attachInternetGateway(t, spare.id, vpc.id).error?.message).toMatch(/already has an internet gateway/);
    expect(aws.gatewayOf(ok(aws.attachInternetGateway(t, spare.id, t.vpcs[1].id)), t.vpcs[1].id)?.id).toBe(spare.id);
    expect(code(aws.attachInternetGateway(t, "igw-x", vpc.id))).toBe("InvalidInternetGatewayID.NotFound");
    expect(code(aws.attachInternetGateway(t, spare.id, "vpc-x"))).toBe("InvalidVpcID.NotFound");
  });

  it("must be detached before they're deleted", () => {
    let { t, igw } = network();
    expect(code(aws.deleteInternetGateway(t, igw.id))).toBe("DependencyViolation");
    t = ok(aws.detachInternetGateway(t, igw.id));
    expect(code(aws.detachInternetGateway(t, igw.id))).toBe("Gateway.NotAttached");
    expect(ok(aws.deleteInternetGateway(t, igw.id)).internetGateways).toEqual([]);
  });

  it("can't be detached while a running instance has a public address", () => {
    let { t, a, igw } = network();
    t = ok(aws.runInstance(t, { subnetId: a.id }));
    ok(aws.detachInternetGateway(t, igw.id));
    t = ok(aws.runInstance(t, { subnetId: a.id, associatePublicIp: true }));
    expect(code(aws.detachInternetGateway(t, igw.id))).toBe("DependencyViolation");
    ok(aws.detachInternetGateway(ok(aws.stopInstance(t, last(t).id)), igw.id));
  });

  it("number five per Region", () => {
    let { t } = network();
    for (let i = 0; i < 4; i++) t = ok(aws.createInternetGateway(t));
    expect(code(aws.createInternetGateway(t))).toBe("InternetGatewayLimitExceeded");
  });
});

describe("AWS routes to an internet gateway", () => {
  const add = (t: aws.AwsTopology, table: string, destination: string, gatewayId: string) => aws.createRoute(t, table, { destination, gatewayId });

  it("make a subnet public, and nothing else does", () => {
    let { t, a, b, igw, vpc } = network();
    // A name, an auto-assign setting, an attached gateway and an instance with a public address don't.
    t = ok(aws.setTags(t, a.id, [{ key: "Name", value: "public-a" }]));
    t = ok(aws.setAutoAssignPublicIp(t, a.id, true));
    t = ok(aws.runInstance(t, { subnetId: a.id }));
    expect(ipOf(t, last(t).id)).toBeDefined();
    const isPublic = (id: string) => aws.isPublicSubnet(t, t.subnets.find((s) => s.id === id)!);
    expect(isPublic(a.id)).toBe(false);
    t = ok(aws.createRouteTable(t, { vpcId: vpc.id }));
    const own = t.routeTables[1].id;
    t = ok(add(t, own, ALL, igw.id));
    expect(isPublic(a.id)).toBe(false);
    t = ok(aws.associateRouteTable(t, a.id, own));
    expect([isPublic(a.id), isPublic(b.id)]).toEqual([true, false]);
    // Subnet b follows the main table.
    t = ok(add(t, vpc.mainRouteTableId, ALL, igw.id));
    expect(isPublic(b.id)).toBe(true);
  });

  it("become blackholes when the gateway is detached or deleted, and recover when it's attached again", () => {
    let { t, a, vpc, igw, main } = network();
    t = ok(add(t, main, ALL, igw.id));
    const state = () => { const rt = t.routeTables[0]; return aws.routesOf(t, rt).map((r) => aws.routeState(t, rt, r)); };
    expect(state()).toEqual(["active", "active"]);
    t = ok(aws.detachInternetGateway(t, igw.id));
    expect(state()).toEqual(["active", "blackhole"]);
    expect(aws.isPublicSubnet(t, a)).toBe(false);
    expect(aws.isPublicSubnet(ok(aws.attachInternetGateway(t, igw.id, vpc.id)), a)).toBe(true);
    t = ok(aws.deleteInternetGateway(t, igw.id));
    expect(state()).toEqual(["active", "blackhole"]);
    expect(aws.validate(t)).toEqual([]);
    // Point it at a new gateway.
    t = ok(aws.createInternetGateway(t));
    const next = t.internetGateways[0].id;
    expect(code(aws.replaceRoute(t, main, ALL, next))).toBe("Gateway.NotAttached");
    t = ok(aws.replaceRoute(ok(aws.attachInternetGateway(t, next, vpc.id)), main, ALL, next));
    expect(state()).toEqual(["active", "active"]);
  });

  it("need a gateway attached to the table's own VPC", () => {
    let { t, igw, main } = network();
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    t = ok(aws.createInternetGateway(t));
    expect(code(add(t, main, ALL, "igw-x"))).toBe("InvalidInternetGatewayID.NotFound");
    expect(code(add(t, main, ALL, t.internetGateways[1].id))).toBe("Gateway.NotAttached");
    expect(add(t, t.vpcs[1].mainRouteTableId, ALL, igw.id).error?.message).toMatch(/different VPCs/);
    expect(code(add(t, "rtb-x", ALL, igw.id))).toBe("InvalidRouteTableID.NotFound");
  });

  it("have one route per destination, in canonical form", () => {
    let { t, igw, main } = network();
    t = ok(add(t, main, "100.68.0.18/18", igw.id));
    expect(t.routeTables[0].routes[0].destination).toBe("100.68.0.0/18");
    expect(code(add(t, main, "100.68.0.0/18", igw.id))).toBe("RouteAlreadyExists");
    expect(code(add(t, main, "10.0.0.0/16", igw.id))).toBe("RouteAlreadyExists");
    for (const bad of ["", "0.0.0.0", "10.0.0/8", "::/0"]) expect(code(add(t, main, bad, igw.id)), bad).toBe("InvalidParameterValue");
  });

  it("can't be more specific than the local route, or inside 169.254.168.0/22", () => {
    const { t, igw, main } = network();
    expect(add(t, main, "10.0.1.0/24", igw.id).error?.message).toMatch(/more specific than the local route/);
    for (const c of ["169.254.168.0/22", "169.254.169.254/32"]) expect(add(t, main, c, igw.id).error?.message, c).toMatch(/reserves/);
    // Wider is allowed, but doesn't carry packets for that range.
    const wide = ok(add(t, main, "169.254.0.0/16", igw.id));
    const routes = aws.routesOf(wide, wide.routeTables[0]);
    expect(aws.matchRoute(routes, "169.254.1.1")?.destination).toBe("169.254.0.0/16");
    expect(aws.matchRoute(routes, "169.254.169.254")).toBeUndefined();
    ok(add(t, main, "10.0.0.0/8", igw.id));
  });

  it("can be removed, but local routes can't", () => {
    let { t, igw, main } = network();
    t = ok(add(t, main, ALL, igw.id));
    expect(ok(aws.deleteRoute(t, main, ALL)).routeTables[0].routes).toEqual([]);
    expect(code(aws.deleteRoute(t, main, "10.0.0.0/16"))).toBe("InvalidParameterValue");
    expect(code(aws.deleteRoute(t, main, "10.9.0.0/16"))).toBe("InvalidRoute.NotFound");
  });

  it("number 500 per table", () => {
    let { t, igw, main } = network();
    const routes = Array.from({ length: 500 }, (_, i) => ({ destination: `100.${64 + (i >> 8)}.${i & 255}.0/24`, target: { type: "internet-gateway" as const, id: igw.id } }));
    t = { ...t, routeTables: t.routeTables.map((r) => ({ ...r, routes })) };
    expect(code(add(t, main, ALL, igw.id))).toBe("RouteLimitExceeded");
  });

  it("number 500 with the local routes, so a new CIDR block needs room as well", () => {
    const { t, igw, main } = network();
    const filled = (n: number) => ({ ...t, routeTables: t.routeTables.map((r) => ({ ...r, routes: Array.from({ length: n }, (_, i) => ({ destination: `100.${64 + (i >> 8)}.${i & 255}.0/24`, target: { type: "internet-gateway" as const, id: igw.id } })) })) });
    const vpcId = t.vpcs[0].id;
    // One local route: 498 more leave room for one, 499 for none.
    ok(add(filled(498), main, ALL, igw.id));
    ok(aws.associateVpcCidr(filled(498), vpcId, "10.200.0.0/16"));
    expect(code(add(filled(499), main, ALL, igw.id))).toBe("RouteLimitExceeded");
    expect(code(aws.associateVpcCidr(filled(499), vpcId, "10.200.0.0/16"))).toBe("RouteLimitExceeded");
  });
});

describe("EC2 instances", () => {
  it("get the lowest free private address, the default group and no public address", () => {
    let { t, a } = network();
    t = ok(aws.runInstance(t, { subnetId: a.id, name: "web-1" }));
    const i = last(t);
    expect(i.networkInterface).toMatchObject({ privateIp: "10.0.1.4", securityGroupIds: [t.securityGroups[0].id], autoAssignPublicIp: false });
    expect(aws.publicIpOf(t, i)).toBeUndefined();
    t = ok(aws.runInstance(t, { subnetId: a.id }));
    expect(last(t).networkInterface.privateIp).toBe("10.0.1.5");
    expect(aws.availableAddresses(t, a)).toBe(249);
    expect([i.id, i.networkInterface.id].map((x) => x.replace(/[0-9a-f]{17}$/, ""))).toEqual(["i-", "eni-"]);
  });

  it("follow the subnet's public address setting unless the launch says otherwise", () => {
    let { t, a } = network();
    t = ok(aws.setAutoAssignPublicIp(t, a.id, true));
    const launch = (associatePublicIp?: boolean) => { const r = ok(aws.runInstance(t, { subnetId: a.id, associatePublicIp })); return !!aws.publicIpOf(r, last(r)); };
    expect([launch(), launch(false), launch(true)]).toEqual([true, false, true]);
    t = ok(aws.setAutoAssignPublicIp(t, a.id, false));
    expect([launch(), launch(false), launch(true)]).toEqual([false, false, true]);
  });

  it("can ask for a free address of the subnet that isn't reserved", () => {
    let { t, a } = network();
    const launch = (privateIp: string) => aws.runInstance(t, { subnetId: a.id, privateIp });
    t = ok(launch("10.0.1.20"));
    expect(code(launch("10.0.1.20"))).toBe("InvalidIPAddress.InUse");
    for (const ip of ["10.0.2.20", "10.0.1", "x", "10.0.1.300", "10.0.1.0", "10.0.1.1", "10.0.1.2", "10.0.1.3", "10.0.1.255"]) expect(code(launch(ip)), ip).toBe("InvalidParameterValue");
  });

  it("run out of addresses in a full subnet, and stopping doesn't free any", () => {
    let { t, vpc } = network();
    t = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.3.0/28" }));
    const subnetId = t.subnets[2].id;
    for (let n = 0; n < 11; n++) t = ok(aws.runInstance(t, { subnetId }));
    expect(aws.availableAddresses(t, t.subnets[2])).toBe(0);
    t = ok(aws.stopInstance(t, last(t).id));
    expect(code(aws.runInstance(t, { subnetId }))).toBe("InsufficientFreeAddressesInSubnet");
    ok(aws.runInstance(ok(aws.terminateInstance(t, last(t).id)), { subnetId }));
  });

  it("keep the private address over a stop and start, but get a different public one", () => {
    let { t, a } = network();
    t = ok(aws.runInstance(t, { subnetId: a.id, associatePublicIp: true }));
    const before = last(t);
    const first = ipOf(t, before.id);
    t = ok(aws.stopInstance(t, before.id));
    expect([byId(t, before.id).state, ipOf(t, before.id)]).toEqual(["stopped", undefined]);
    t = ok(aws.stopInstance(t, before.id));
    t = ok(aws.startInstance(t, before.id));
    expect(ipOf(t, before.id)).toBeDefined();
    expect(ipOf(t, before.id)).not.toBe(first);
    expect(byId(t, before.id).networkInterface.privateIp).toBe(before.networkInterface.privateIp);
    // Starting a running instance changes nothing.
    expect(ok(aws.startInstance(t, before.id)).instances).toEqual(t.instances);
  });

  it("use one to five security groups of their own VPC", () => {
    let { t, a } = network();
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    const foreign = t.securityGroups[1].id;
    for (const n of [1, 2, 3, 4, 5]) t = ok(aws.createSecurityGroup(t, { vpcId: a.vpcId, name: `g${n}`, description: "d" }));
    const own = t.securityGroups.filter((g) => g.vpcId === a.vpcId).map((g) => g.id);
    expect(own).toHaveLength(6);
    expect(code(aws.runInstance(t, { subnetId: a.id, securityGroupIds: own }))).toBe("SecurityGroupsPerInterfaceLimitExceeded");
    expect(code(aws.runInstance(t, { subnetId: a.id, securityGroupIds: [foreign] }))).toBe("InvalidGroup.NotFound");
    t = ok(aws.runInstance(t, { subnetId: a.id, securityGroupIds: [own[1], own[1]] }));
    const id = last(t).id;
    expect(last(t).networkInterface.securityGroupIds).toEqual([own[1]]);
    expect(code(aws.setInstanceSecurityGroups(t, id, []))).toBe("InvalidParameterValue");
    expect(code(aws.setInstanceSecurityGroups(t, id, [foreign]))).toBe("InvalidGroup.NotFound");
    expect(code(aws.deleteSecurityGroup(t, own[1]))).toBe("DependencyViolation");
    t = ok(aws.setInstanceSecurityGroups(t, id, own.slice(1)));
    t = ok(aws.setInstanceSecurityGroups(t, id, [own[0]]));
    ok(aws.deleteSecurityGroup(t, own[1]));
  });

  it("keep their subnet and VPC from being deleted, also when stopped", () => {
    let { t, a, vpc } = network();
    t = ok(aws.runInstance(t, { subnetId: a.id }));
    t = ok(aws.stopInstance(t, last(t).id));
    expect(code(aws.deleteSubnet(t, a.id))).toBe("DependencyViolation");
    expect(code(aws.deleteVpc(t, vpc.id))).toBe("DependencyViolation");
    t = ok(aws.terminateInstance(t, last(t).id));
    ok(aws.deleteSubnet(t, a.id));
    // The console deletes the internet gateway with the VPC.
    expect(ok(aws.deleteVpc(t, vpc.id))).toEqual(aws.emptyTopology());
  });

  it("listen on the ports typed for them", () => {
    expect(aws.parseListening(" 80, 443 53/udp,80 ")).toEqual([{ protocol: "tcp", port: 80 }, { protocol: "tcp", port: 443 }, { protocol: "udp", port: 53 }]);
    expect(aws.parseListening("")).toEqual([]);
    expect(aws.listeningText(aws.parseListening("80 53/udp")!)).toBe("80, 53/udp");
    for (const bad of ["0", "65536", "http", "80/icmp", "80-90"]) expect(aws.parseListening(bad), bad).toBeUndefined();
  });
});

describe("Elastic IP addresses", () => {
  /** Two instances: the first set to get a public address, the second not. */
  function pair() {
    const n = network();
    let t = ok(aws.runInstance(n.t, { subnetId: n.a.id, associatePublicIp: true }));
    t = ok(aws.runInstance(t, { subnetId: n.a.id }));
    t = ok(aws.allocateAddress(t, { name: "site" }));
    return { ...n, t, one: t.instances[0].id, two: t.instances[1].id, eip: t.elasticIps[0] };
  }

  it("replace the auto-assigned address, and survive a stop", () => {
    let { t, one, eip } = pair();
    const auto = ipOf(t, one);
    t = ok(aws.associateAddress(t, eip.id, one));
    expect(ipOf(t, one)).toBe(eip.publicIp);
    expect(byId(t, one).networkInterface.autoPublicIp).toBeUndefined();
    t = ok(aws.startInstance(ok(aws.stopInstance(t, one)), one));
    expect(ipOf(t, one)).toBe(eip.publicIp);
    expect(byId(t, one).networkInterface.autoPublicIp).toBeUndefined();
    // Taking it away brings a new address, not the old one.
    t = ok(aws.disassociateAddress(t, eip.id));
    expect([auto, eip.publicIp, undefined]).not.toContain(ipOf(t, one));
    expect(ok(aws.disassociateAddress(t, eip.id))).toEqual(t);
  });

  it("move between instances", () => {
    let { t, one, two, eip } = pair();
    t = ok(aws.associateAddress(t, eip.id, one));
    t = ok(aws.associateAddress(t, eip.id, two));
    expect(ipOf(t, two)).toBe(eip.publicIp);
    expect(ipOf(t, one)).toBeDefined();
    expect(ipOf(t, one)).not.toBe(eip.publicIp);
    // A second one pushes the first off, back to the account. An instance that isn't set to get an address then has none.
    t = ok(aws.associateAddress(ok(aws.allocateAddress(t)), eip.id, two));
    const second = t.elasticIps[1];
    t = ok(aws.associateAddress(t, second.id, two));
    expect([t.elasticIps[0].instanceId, ipOf(t, two)]).toEqual([undefined, second.publicIp]);
    expect(ipOf(ok(aws.disassociateAddress(t, second.id)), two)).toBeUndefined();
  });

  it("need an internet gateway on the VPC", () => {
    let { t, igw, two, one, eip } = pair();
    t = ok(aws.detachInternetGateway(ok(aws.terminateInstance(t, one)), igw.id));
    expect(code(aws.associateAddress(t, eip.id, two))).toBe("Gateway.NotAttached");
  });

  it("stay in the account until released, which needs them disassociated", () => {
    let { t, two, eip } = pair();
    t = ok(aws.associateAddress(t, eip.id, two));
    expect(code(aws.releaseAddress(t, eip.id))).toBe("InvalidIPAddress.InUse");
    t = ok(aws.terminateInstance(t, two));
    expect(t.elasticIps).toEqual([eip]);
    expect(ok(aws.releaseAddress(t, eip.id)).elasticIps).toEqual([]);
    expect(code(aws.releaseAddress(t, "eipalloc-x"))).toBe("InvalidAddressID.NotFound");
    expect(code(aws.associateAddress(t, "eipalloc-x", two))).toBe("InvalidAllocationID.NotFound");
    expect(code(aws.associateAddress(t, eip.id, "i-x"))).toBe("InvalidInstanceID.NotFound");
  });

  it("number five per Region, all different from every other public address", () => {
    let { t } = pair();
    for (let i = 0; i < 4; i++) t = ok(aws.allocateAddress(t));
    expect(code(aws.allocateAddress(t))).toBe("AddressLimitExceeded");
    const all = [...t.elasticIps.map((e) => e.publicIp), ipOf(t, t.instances[0].id)];
    expect(new Set(all).size).toBe(6);
  });
});

describe("whole networks with instances", () => {
  it("validate: right as built, and wrong when edited by hand", () => {
    let { t, a, igw, main } = network();
    t = ok(aws.createRoute(t, main, { destination: ALL, gatewayId: igw.id }));
    t = ok(aws.runInstance(t, { subnetId: a.id }));
    t = ok(aws.allocateAddress(t));
    t = ok(aws.associateAddress(t, t.elasticIps[0].id, last(t).id));
    expect(aws.validate(t)).toEqual([]);
    const codes = (x: aws.AwsTopology) => aws.validate(x).map((e) => e.code);
    expect(codes({ ...t, instances: [...t.instances, { ...last(t), id: "i-2" }] })).toEqual(["InvalidIPAddress.InUse"]);
    expect(codes({ ...t, instances: [{ ...last(t), subnetId: "subnet-x" }] })).toEqual(["InvalidSubnetID.NotFound"]);
    expect(codes({ ...t, internetGateways: [igw, { ...igw, id: "igw-2" }] })).toEqual(["InvalidParameterValue"]);
    expect(codes({ ...t, elasticIps: [{ id: "eipalloc-1", tags: [], publicIp: "203.0.113.9", instanceId: "i-x" }] })).toEqual(["InvalidInstanceID.NotFound"]);
    expect(codes({ ...t, routeTables: t.routeTables.map((r) => ({ ...r, routes: [...r.routes, r.routes[0]] })) })).toEqual(["RouteAlreadyExists"]);
  });

  it("never change the topology they're given, and load from saves made before instances", () => {
    const { t, a, igw, main } = network();
    const before = structuredClone(t);
    aws.runInstance(t, { subnetId: a.id, associatePublicIp: true });
    aws.createRoute(t, main, { destination: ALL, gatewayId: igw.id });
    aws.detachInternetGateway(t, igw.id);
    expect(t).toEqual(before);
    const { internetGateways: _g, instances: _i, elasticIps: _e, ...old } = t;
    expect(parseSandbox(JSON.stringify({ topology: old })).topology).toEqual({ ...t, internetGateways: [], instances: [], elasticIps: [] });
  });

  it("tags and search reach the new resources", () => {
    let { t, a, igw } = network();
    t = ok(aws.runInstance(t, { subnetId: a.id, name: "web-1" }));
    t = ok(aws.allocateAddress(t, { name: "site" }));
    t = ok(aws.setTags(t, igw.id, [{ key: "Name", value: "front-door" }]));
    const hits = (q: string) => awsSearch(q, t).map((h) => h.to);
    expect(hits("web-1")).toEqual([`#/aws/instances/${last(t).id}`]);
    expect(hits("10.0.1.4")).toEqual([`#/aws/instances/${last(t).id}`]);
    expect(hits("front-door")).toEqual([`#/aws/internetgateways/${igw.id}`]);
    expect(hits(t.elasticIps[0].publicIp)).toEqual([`#/aws/elasticips/${t.elasticIps[0].id}`]);
  });
});
