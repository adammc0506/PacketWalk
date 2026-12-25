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
const last = <T,>(list: T[]) => list[list.length - 1];

/** A public subnet in zone a (10.0.1.0/24), a private one in zone b (10.0.2.0/24, with a table of its own), an internet gateway and an Elastic IP address. */
function network() {
  let t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
  const vpc = t.vpcs[0];
  t = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.1.0/24", az: "eu-west-2a" }));
  t = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.2.0/24", az: "eu-west-2b" }));
  t = ok(aws.createInternetGateway(t));
  const igw = t.internetGateways[0];
  t = ok(aws.attachInternetGateway(t, igw.id, vpc.id));
  t = ok(aws.createRoute(t, vpc.mainRouteTableId, { destination: ALL, gatewayId: igw.id }));
  t = ok(aws.createRouteTable(t, { vpcId: vpc.id, name: "private" }));
  const own = t.routeTables[1].id;
  t = ok(aws.associateRouteTable(t, t.subnets[1].id, own));
  t = ok(aws.allocateAddress(t));
  const [a, b] = t.subnets;
  return { t, vpc, a, b, igw, own, eip: t.elasticIps[0] };
}
/** The network with a zonal NAT gateway in the public subnet. */
function withZonal() {
  const n = network();
  const t = ok(aws.createNatGateway(n.t, { subnetId: n.a.id, allocationId: n.eip.id, name: "nat-a" }));
  return { ...n, t, nat: t.natGateways[0] as aws.ZonalNatGateway };
}
function withRegional() {
  const n = network();
  const t = ok(aws.createNatGateway(n.t, { availabilityMode: "regional", vpcId: n.vpc.id }));
  return { ...n, t, nat: t.natGateways[0] as aws.RegionalNatGateway };
}

describe("zonal NAT gateways", () => {
  it("take an Elastic IP address and a private address of their subnet", () => {
    const { t, a, eip, nat, vpc } = withZonal();
    expect(nat).toMatchObject({ availabilityMode: "zonal", vpcId: vpc.id, subnetId: a.id, privateIp: "10.0.1.4" });
    expect([nat.id, nat.networkInterfaceId].map((x) => x.replace(/[0-9a-f]{17}$/, ""))).toEqual(["nat-", "eni-"]);
    expect(aws.natElasticIp(t, nat)?.id).toBe(eip.id);
    expect(aws.availableAddresses(t, a)).toBe(250);
    expect(last(ok(aws.runInstance(t, { subnetId: a.id })).instances).networkInterface.privateIp).toBe("10.0.1.5");
    expect(code(aws.runInstance(t, { subnetId: a.id, privateIp: "10.0.1.4" }))).toBe("InvalidIPAddress.InUse");
    expect(aws.validate(t)).toEqual([]);
  });

  it("can ask for a private address", () => {
    const { t, a, eip } = network();
    const make = (privateIp: string) => aws.createNatGateway(t, { subnetId: a.id, allocationId: eip.id, privateIp });
    expect(ok(make(" 10.0.1.50 ")).natGateways[0]).toMatchObject({ privateIp: "10.0.1.50" });
    for (const ip of ["10.0.2.50", "10.0.1.1", "10.0.1.255", "x"]) expect(code(make(ip)), ip).toBe("InvalidParameterValue");
  });

  it("are refused with the codes on the NatGateway API page", () => {
    const { t, vpc, a, b, eip } = network();
    const make = (x: aws.AwsTopology, subnetId: string, allocationId?: string) => aws.createNatGateway(x, { subnetId, allocationId });
    expect(code(make(t, "subnet-x", eip.id))).toBe("InvalidSubnetID.NotFound");
    expect(code(make(t, a.id))).toBe("MissingParameter");
    expect(code(make(t, a.id, "eipalloc-x"))).toBe("InvalidAllocationID.NotFound");
    const taken = ok(make(t, a.id, eip.id));
    expect(make(taken, a.id, eip.id).error).toEqual({ code: "Resource.AlreadyAssociated", message: `Elastic IP address ${eip.id} is already associated` });
    let busy = ok(aws.runInstance(t, { subnetId: a.id }));
    busy = ok(aws.associateAddress(busy, eip.id, busy.instances[0].id));
    expect(code(make(busy, a.id, eip.id))).toBe("Resource.AlreadyAssociated");
    const bare = ok(aws.detachInternetGateway(t, t.internetGateways[0].id));
    expect(make(bare, a.id, eip.id).error).toEqual({ code: "Gateway.NotAttached", message: `Network ${vpc.id} has no Internet gateway attached` });
    let full = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.3.0/28" }));
    for (let n = 0; n < 11; n++) full = ok(aws.runInstance(full, { subnetId: full.subnets[2].id }));
    expect(code(make(full, full.subnets[2].id, eip.id))).toBe("InsufficientFreeAddressesInSubnet");
    // AWS doesn't refuse a private subnet.
    ok(make(t, b.id, eip.id));
  });

  it("number five per Availability Zone, whatever the VPC", () => {
    const { t, a, b, eip, nat } = withZonal();
    const natGateways = [0, 1, 2, 3, 4].map((n) => ({ ...nat, id: `nat-${n}`, privateIp: `10.0.1.${n + 10}` }));
    const full = ok(aws.allocateAddress({ ...t, natGateways, elasticIps: [{ ...eip, natGatewayId: undefined }] }));
    expect(code(aws.createNatGateway(full, { subnetId: a.id, allocationId: eip.id }))).toBe("NatGatewayLimitExceeded");
    ok(aws.createNatGateway(full, { subnetId: b.id, allocationId: eip.id }));
  });

  it("only have a way out from a public subnet", () => {
    const { t, b, eip, igw, nat } = withZonal();
    expect(aws.natWayOut(t, nat)?.id).toBe(igw.id);
    const wrong = ok(aws.createNatGateway(ok(aws.deleteNatGateway(t, nat.id)), { subnetId: b.id, allocationId: eip.id }));
    expect(aws.natWayOut(wrong, wrong.natGateways[0])).toBeUndefined();
  });

  it("keep their Elastic IP address until they're deleted, and then give it back", () => {
    let { t, a, eip, nat } = withZonal();
    t = ok(aws.runInstance(t, { subnetId: a.id }));
    expect(code(aws.disassociateAddress(t, eip.id))).toBe("OperationNotPermitted");
    expect(code(aws.releaseAddress(t, eip.id))).toBe("InvalidIPAddress.InUse");
    expect(code(aws.associateAddress(t, eip.id, t.instances[0].id))).toBe("Resource.AlreadyAssociated");
    t = ok(aws.deleteNatGateway(t, nat.id));
    expect(t.elasticIps).toEqual([eip]);
    expect(aws.availableAddresses(t, a)).toBe(250);
    ok(aws.releaseAddress(t, eip.id));
    expect(code(aws.deleteNatGateway(t, nat.id))).toBe("NatGatewayNotFound");
  });
});

describe("regional NAT gateways", () => {
  it("need no subnet and no Elastic IP address of yours", () => {
    const { t, nat, vpc, eip, a, igw } = withRegional();
    expect(nat).toMatchObject({ availabilityMode: "regional", vpcId: vpc.id });
    expect(t.elasticIps).toEqual([eip]);
    expect(aws.availableAddresses(t, a)).toBe(251);
    // A private-only VPC will do: it has a route to the internet gateway of its own.
    const hidden = ok(aws.deleteRoute(t, vpc.mainRouteTableId, ALL));
    expect(hidden.subnets.some((s) => aws.isPublicSubnet(hidden, s))).toBe(false);
    expect(aws.natWayOut(hidden, nat)?.id).toBe(igw.id);
    expect(aws.validate(hidden)).toEqual([]);
  });

  it("cover the zones that have network interfaces, each with its own address", () => {
    let { t, nat, a, b } = withRegional();
    const zones = () => aws.coveredZones(t, nat);
    expect(zones()).toEqual([]);
    t = ok(aws.runInstance(t, { subnetId: b.id }));
    expect(zones().map((z) => z.az)).toEqual(["eu-west-2b"]);
    t = ok(aws.runInstance(t, { subnetId: a.id, associatePublicIp: true }));
    expect(zones().map((z) => z.az)).toEqual(["eu-west-2a", "eu-west-2b"]);
    const all = [...Object.values(nat.zoneIps), t.elasticIps[0].publicIp, aws.publicIpOf(t, t.instances[1])];
    expect(new Set(all).size).toBe(5);
    t = ok(aws.terminateInstance(t, t.instances[0].id));
    expect(zones().map((z) => z.az)).toEqual(["eu-west-2a"]);
    // Another VPC's instances don't count.
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    t = ok(aws.createSubnet(t, { vpcId: t.vpcs[1].id, cidr: "10.1.0.0/24", az: "eu-west-2c" }));
    t = ok(aws.runInstance(t, { subnetId: last(t.subnets).id }));
    expect(zones().map((z) => z.az)).toEqual(["eu-west-2a"]);
  });

  it("number five per VPC, which needs an internet gateway", () => {
    let { t, vpc } = withRegional();
    const make = (x: aws.AwsTopology, vpcId: string) => aws.createNatGateway(x, { availabilityMode: "regional", vpcId });
    expect(code(make(t, "vpc-x"))).toBe("InvalidVpcID.NotFound");
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    expect(code(make(t, t.vpcs[1].id))).toBe("Gateway.NotAttached");
    for (let n = 0; n < 4; n++) t = ok(make(t, vpc.id));
    expect(code(make(t, vpc.id))).toBe("NatGatewayLimitExceeded");
    expect(aws.validate(t)).toEqual([]);
  });
});

describe("routes to a NAT gateway", () => {
  const cases = [["zonal", withZonal], ["regional", withRegional]] as const;

  it.each(cases)("give a private subnet a default route, and it stays private: %s", (_kind, build) => {
    let { t, own, b, nat } = build();
    t = ok(aws.createRoute(t, own, { destination: ALL, natGatewayId: nat.id }));
    const { routes, table } = aws.effectiveRoutes(t, b)!;
    expect(aws.matchRoute(routes, "198.51.100.7")?.target).toEqual({ type: "nat-gateway", id: nat.id });
    expect(aws.matchRoute(routes, "10.0.1.9")?.target).toEqual({ type: "local" });
    expect(routes.map((r) => aws.routeState(t, table, r))).toEqual(["active", "active"]);
    expect(aws.isPublicSubnet(t, b)).toBe(false);
    expect(aws.validate(t)).toEqual([]);
  });

  it.each(cases)("become blackholes when it's deleted, until they point somewhere else: %s", (_kind, build) => {
    let { t, own, nat, vpc } = build();
    t = ok(aws.createRoute(t, own, { destination: ALL, natGatewayId: nat.id }));
    t = ok(aws.deleteNatGateway(t, nat.id));
    const state = () => { const rt = t.routeTables[1]; return aws.routeState(t, rt, rt.routes[0]); };
    expect(state()).toBe("blackhole");
    expect(aws.validate(t)).toEqual([]);
    t = ok(aws.createNatGateway(t, { availabilityMode: "regional", vpcId: vpc.id }));
    t = ok(aws.replaceRoute(t, own, ALL, { natGatewayId: t.natGateways[0].id }));
    expect(state()).toBe("active");
  });

  it("need one that exists, in the table's own VPC", () => {
    let { t, own, nat } = withZonal();
    expect(code(aws.createRoute(t, own, { destination: ALL, natGatewayId: "nat-x" }))).toBe("InvalidNatGatewayID.NotFound");
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    expect(aws.createRoute(t, t.vpcs[1].mainRouteTableId, { destination: ALL, natGatewayId: nat.id }).error?.message).toMatch(/different VPCs/);
  });

  it("may be more specific than the local route, for a whole subnet's block only", () => {
    let { t, own, a, b, nat, igw } = withZonal();
    const add = (destination: string) => aws.createRoute(t, own, { destination, natGatewayId: nat.id });
    for (const part of ["10.0.1.0/25", "10.0.0.0/20", "10.0.9.0/24"]) expect(add(part).error?.message, part).toMatch(/whole CIDR block/);
    expect(code(add("10.0.0.0/16"))).toBe("RouteAlreadyExists");
    t = ok(add(a.cidr));
    expect(aws.matchRoute(aws.effectiveRoutes(t, b)!.routes, "10.0.1.9")?.target).toEqual({ type: "nat-gateway", id: nat.id });
    // An internet gateway can't take it over.
    expect(aws.replaceRoute(t, own, a.cidr, igw.id).error?.message).toMatch(/can't go to an internet gateway/);
    expect(aws.validate(t)).toEqual([]);
  });
});

describe("what NAT gateways hold in place", () => {
  it.each([["zonal", withZonal], ["regional", withRegional]] as const)("the internet gateway and the VPC: %s", (_kind, build) => {
    let { t, igw, vpc, nat } = build();
    expect(code(aws.detachInternetGateway(t, igw.id))).toBe("DependencyViolation");
    expect(aws.deleteVpc(t, vpc.id).error?.message).toContain(`Delete ${aws.labelOf(nat)} first.`);
    t = ok(aws.deleteNatGateway(t, nat.id));
    ok(aws.detachInternetGateway(t, igw.id));
    expect(ok(aws.deleteVpc(t, vpc.id)).vpcs).toEqual([]);
  });

  it("the subnet of a zonal one, but no subnet for a regional one", () => {
    const z = withZonal();
    expect(code(aws.deleteSubnet(z.t, z.a.id))).toBe("DependencyViolation");
    ok(aws.deleteSubnet(z.t, z.b.id));
    const r = withRegional();
    ok(aws.deleteSubnet(r.t, r.a.id));
  });
});

describe("whole networks with NAT gateways", () => {
  it("validate: wrong when edited by hand", () => {
    const { t, nat, igw } = withZonal();
    const codes = (x: Partial<aws.AwsTopology>) => aws.validate({ ...t, ...x }).map((e) => e.code);
    expect(codes({ elasticIps: [] })).toEqual(["MissingParameter"]);
    expect(codes({ natGateways: [] })).toEqual(["InvalidNatGatewayID.NotFound"]);
    expect(codes({ natGateways: [{ ...nat, subnetId: "subnet-x" }] })).toEqual(["InvalidSubnetID.NotFound"]);
    expect(codes({ natGateways: [{ ...nat, privateIp: "10.0.2.4" }] })).toEqual(["InvalidParameterValue"]);
    expect(codes({ internetGateways: [{ id: igw.id, tags: [] }] })).toEqual(["Gateway.NotAttached"]);
    const busy = ok(aws.runInstance(t, { subnetId: nat.subnetId }));
    expect(aws.validate({ ...busy, natGateways: [{ ...nat, privateIp: busy.instances[0].networkInterface.privateIp }] }).map((e) => e.code)).toEqual(["InvalidIPAddress.InUse"]);
  });

  it("never change the topology they're given, and load from saves made before NAT gateways", () => {
    const { t, a, eip, vpc } = network();
    const before = structuredClone(t);
    aws.createNatGateway(t, { subnetId: a.id, allocationId: eip.id });
    aws.createNatGateway(t, { availabilityMode: "regional", vpcId: vpc.id });
    expect(t).toEqual(before);
    const { natGateways: _n, ...old } = t;
    expect(parseSandbox(JSON.stringify({ topology: old })).topology).toEqual(t);
  });

  it("tags and search reach them", () => {
    const z = withZonal();
    const t = ok(aws.setTags(z.t, z.nat.id, [{ key: "Name", value: "way-out" }]));
    const hits = (q: string) => awsSearch(q, t).map((h) => h.to);
    for (const q of ["way-out", z.nat.id, "10.0.1.4", z.nat.networkInterfaceId]) expect(hits(q), q).toEqual([`#/aws/natgateways/${z.nat.id}`]);
    expect(hits(z.eip.publicIp)).toEqual([`#/aws/natgateways/${z.nat.id}`, `#/aws/elasticips/${z.eip.id}`]);
    const r = withRegional();
    expect(awsSearch(r.nat.zoneIps["eu-west-2c"], r.t).map((h) => h.to)).toEqual([`#/aws/natgateways/${r.nat.id}`]);
  });
});
