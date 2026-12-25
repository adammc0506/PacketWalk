import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { awsSearch } from "../../../../apps/web/src/aws/search";

const { emptyTopology } = aws;
/** The new topology, or a failure naming the refusal. */
function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const vpcWith = (cidr = "10.0.0.0/16") => { const t = ok(aws.createVpc(emptyTopology(), { name: "app", cidr })); return { t, vpc: t.vpcs[0] }; };
const addSubnet = (t: aws.AwsTopology, cidr: string, az = "eu-west-2a", vpcId = t.vpcs[0].id) => ok(aws.createSubnet(t, { vpcId, cidr, az }));

describe("AWS VPC CIDR blocks", () => {
  it("are /16 to /28", () => {
    for (const c of ["10.0.0.0/16", "10.0.0.0/28"]) expect(aws.vpcCidrProblem(c), c).toBeNull();
    for (const c of ["10.0.0.0/15", "10.0.0.0/29", "0.0.0.0/0"]) expect(aws.vpcCidrProblem(c)?.code, c).toBe("InvalidVpcRange");
  });

  it("must be CIDR blocks, and are stored in canonical form", () => {
    for (const c of ["", "10.0.0.0", "10.0.0.0/", "10.0.0/16", "10.0.0.256/24", "10.0.0.0/33", "a/16", "10.0.0.0/16/16", "fd00::/56"]) expect(aws.vpcCidrProblem(c)?.code, c).toBe("InvalidParameterValue");
    // The documented example.
    expect(aws.canonicalCidr("100.68.0.18/18")).toBe("100.68.0.0/18");
    expect(vpcWith(" 100.68.0.18/18 ").vpc.cidrs).toEqual(["100.68.0.0/18"]);
  });

  it("can't use the reserved ranges, but can be publicly routable", () => {
    for (const c of ["0.1.0.0/16", "127.0.0.0/16", "169.254.0.0/16", "224.0.0.0/16", "239.255.0.0/24"]) expect(aws.vpcCidrProblem(c)?.code, c).toBe("InvalidParameterValue");
    for (const c of ["203.0.112.0/20", "100.64.0.0/16", "198.19.0.0/16", "172.31.0.0/16", "192.168.0.0/20"]) expect(aws.vpcCidrProblem(c), c).toBeNull();
  });

  it("follow the association restrictions table", () => {
    const allowed: [string[], string][] = [
      [["10.2.0.0/16"], "10.0.0.0/16"], [["10.0.0.0/16"], "10.1.0.0/16"], [["10.0.0.0/16"], "100.64.0.0/16"], [["10.0.0.0/16"], "203.0.112.0/20"],
      [["172.16.0.0/16"], "172.17.0.0/16"], [["172.16.0.0/16"], "100.64.0.0/16"], [["192.168.0.0/24"], "192.168.1.0/24"],
      [["198.19.0.0/16"], "100.64.0.0/16"], [["100.64.0.0/16"], "100.65.0.0/16"], [["100.64.0.0/16"], "203.0.112.0/20"],
    ];
    const refused: [string[], string][] = [
      [["10.0.0.0/16"], "172.16.0.0/16"], [["10.0.0.0/16"], "192.168.0.0/16"], [["10.0.0.0/16"], "198.19.0.0/16"],
      [["10.1.0.0/16"], "10.0.0.0/16"], [["10.1.0.0/16"], "10.0.5.0/24"], [["10.0.0.0/24"], "10.0.1.0/24"],
      [["172.16.0.0/16"], "172.31.0.0/16"], [["172.16.0.0/16"], "10.0.0.0/16"], [["172.16.0.0/16"], "198.19.0.0/24"],
      [["192.168.0.0/24"], "10.0.0.0/16"], [["198.19.0.0/16"], "10.0.0.0/16"],
      [["100.64.0.0/16"], "10.0.0.0/16"], [["203.0.112.0/20"], "198.19.0.0/16"],
      // The last row: an RFC 1918 block has to come before the others.
      [["10.0.0.0/16", "100.64.0.0/16"], "10.2.0.0/16"],
    ];
    for (const [have, add] of allowed) expect(aws.vpcCidrProblem(add, have), `${have} + ${add}`).toBeNull();
    for (const [have, add] of refused) expect(aws.vpcCidrProblem(add, have)?.message, `${have} + ${add}`).toMatch(/restricted/);
    expect(aws.vpcCidrProblem("10.0.128.0/20", ["10.0.0.0/16"])?.message).toMatch(/overlaps/);
  });

  it("can't be the same as or larger than an existing route's destination (the documented example)", () => {
    const { t, vpc } = vpcWith("10.2.0.0/16");
    const routed = { ...t, routeTables: t.routeTables.map((r) => ({ ...r, routes: [{ destination: "10.0.0.0/24", target: { type: "nat-gateway" as const, id: "nat-1" } }] })) };
    for (const c of ["10.0.0.0/16", "10.0.0.0/24"]) expect(code(aws.associateVpcCidr(routed, vpc.id, c)), c).toBe("InvalidParameterValue");
    expect(ok(aws.associateVpcCidr(routed, vpc.id, "10.0.0.0/25")).vpcs[0].cidrs).toEqual(["10.2.0.0/16", "10.0.0.0/25"]);
  });

  it("number five at most, the primary included", () => {
    let { t, vpc } = vpcWith("10.2.0.0/16");
    for (const n of [3, 4, 5, 6]) t = ok(aws.associateVpcCidr(t, vpc.id, `10.${n}.0.0/16`));
    expect(code(aws.associateVpcCidr(t, vpc.id, "10.7.0.0/16"))).toBe("ResourceLimitExceeded");
  });

  it("can be removed, except the primary one or one with subnets", () => {
    let { t, vpc } = vpcWith("10.2.0.0/16");
    t = addSubnet(ok(aws.associateVpcCidr(t, vpc.id, "10.3.0.0/16")), "10.3.1.0/24");
    expect(code(aws.disassociateVpcCidr(t, vpc.id, "10.2.0.0/16"))).toBe("OperationNotPermitted");
    expect(code(aws.disassociateVpcCidr(t, vpc.id, "10.3.0.0/16"))).toBe("DependencyViolation");
    t = ok(aws.disassociateVpcCidr(ok(aws.deleteSubnet(t, t.subnets[0].id)), vpc.id, "10.3.0.0/16"));
    expect(t.vpcs[0].cidrs).toEqual(["10.2.0.0/16"]);
  });
});

describe("AWS subnets", () => {
  it("are /16 to /28, inside one of the VPC's blocks, and never overlap", () => {
    let { t, vpc } = vpcWith("10.2.0.0/20");
    t = ok(aws.associateVpcCidr(t, vpc.id, "10.2.16.0/20"));
    const at = (cidr: string) => code(aws.createSubnet(t, { vpcId: vpc.id, cidr }));
    expect(at("10.2.0.0/29")).toBe("InvalidSubnet.Range");
    expect(at("10.2.0.0/15")).toBe("InvalidSubnet.Range");
    expect(at("10.9.0.0/24")).toBe("InvalidSubnet.Range");
    // Two blocks that touch still aren't one: a subnet can't span them.
    expect(at("10.2.0.0/19")).toBe("InvalidSubnet.Range");
    expect(at("nonsense")).toBe("InvalidParameterValue");
    t = addSubnet(t, "10.2.0.0/24");
    expect(at("10.2.0.128/25")).toBe("InvalidSubnet.Conflict");
    expect(at("10.2.1.0/28")).toBeUndefined();
    expect(at("10.2.16.0/20")).toBeUndefined();
  });

  it("sit in one zone of the Region", () => {
    const { t, vpc } = vpcWith();
    expect(code(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.0.0/24", az: "us-east-1a" }))).toBe("InvalidZone.NotFound");
    expect(aws.AVAILABILITY_ZONES).toContain(ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.0.0/24" })).subnets[0].az);
  });

  it("lose five addresses (the documented example)", () => {
    expect(aws.reservedAddresses("10.0.0.0/24").map((r) => r.ip)).toEqual(["10.0.0.0", "10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.255"]);
    expect(aws.usableAddresses("10.0.0.0/24")).toBe(251);
    expect(aws.usableAddresses("10.0.0.0/28")).toBe(11);
  });

  it("find DNS at the primary block's base plus two", () => {
    const { t, vpc } = vpcWith("10.2.0.0/16");
    expect(aws.dnsServerIp(ok(aws.associateVpcCidr(t, vpc.id, "10.0.0.0/16")).vpcs[0])).toBe("10.2.0.2");
  });
});

describe("AWS route tables", () => {
  const twoSubnets = () => {
    let { t, vpc } = vpcWith("10.2.0.0/16");
    t = addSubnet(addSubnet(t, "10.2.0.0/24"), "10.2.1.0/24", "eu-west-2b");
    const made = aws.createRouteTable(t, { vpcId: vpc.id, name: "private" });
    t = ok(made);
    return { t, vpc: t.vpcs[0], a: t.subnets[0], b: t.subnets[1], custom: t.routeTables[1].id };
  };

  it("a new VPC has a main one with only the local route", () => {
    const { t, vpc } = vpcWith();
    expect(t.routeTables.map((r) => r.id)).toEqual([vpc.mainRouteTableId]);
    expect(aws.routesOf(t, t.routeTables[0])).toEqual([{ destination: "10.0.0.0/16", target: { type: "local" } }]);
  });

  it("a subnet's effective routes: the main table until one is associated, and again after", () => {
    let { t, a, b, custom, vpc } = twoSubnets();
    t = { ...t, routeTables: t.routeTables.map((r) => (r.id === custom ? { ...r, routes: [{ destination: "0.0.0.0/0", target: { type: "nat-gateway" as const, id: "nat-1" } }] } : r)) };
    const used = (s: aws.Subnet) => { const e = aws.effectiveRoutes(t, t.subnets.find((x) => x.id === s.id)!)!; return [e.table.id, e.explicit, e.routes.map((r) => `${r.destination} ${aws.targetLabel(r)}`)]; };
    const local = "10.2.0.0/16 local";
    expect(used(a)).toEqual([vpc.mainRouteTableId, false, [local]]);
    t = ok(aws.associateRouteTable(t, a.id, custom));
    expect(used(a)).toEqual([custom, true, [local, "0.0.0.0/0 nat-1"]]);
    expect(used(b)).toEqual([vpc.mainRouteTableId, false, [local]]);
    t = ok(aws.associateRouteTable(t, a.id, undefined));
    expect(used(a)).toEqual([vpc.mainRouteTableId, false, [local]]);
    // Explicitly associated with the main table: same routes, but it stays put when the main table changes.
    t = ok(aws.associateRouteTable(t, a.id, vpc.mainRouteTableId));
    t = ok(aws.setMainRouteTable(t, custom));
    expect(used(a)).toEqual([vpc.mainRouteTableId, true, [local]]);
    expect(used(b)).toEqual([custom, false, [local, "0.0.0.0/0 nat-1"]]);
    expect(aws.associationsOf(t, t.routeTables[1])).toMatchObject({ explicit: [], implicit: [{ id: b.id }] });
    expect(aws.associationsOf(t, t.routeTables[0])).toMatchObject({ explicit: [{ id: a.id }], implicit: [] });
  });

  it("every table gets a local route for each CIDR block", () => {
    let { t, vpc } = twoSubnets();
    t = ok(aws.associateVpcCidr(t, vpc.id, "10.3.0.0/16"));
    for (const rt of t.routeTables) expect(aws.routesOf(t, rt).map((r) => r.destination)).toEqual(["10.2.0.0/16", "10.3.0.0/16"]);
  });

  it("the most specific route wins (the documented example)", () => {
    const { t, vpc } = vpcWith();
    const rt = { ...t.routeTables[0], routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway" as const, id: "igw-1" } }, { destination: "172.31.0.0/16", target: { type: "nat-gateway" as const, id: "nat-1" } }] };
    const routes = aws.routesOf(t, rt);
    const to = (ip: string) => { const r = aws.matchRoute(routes, ip); return r && aws.targetLabel(r); };
    expect([to("10.0.4.4"), to("172.31.9.9"), to("8.8.8.8")]).toEqual(["local", "nat-1", "igw-1"]);
    expect(aws.matchRoute(aws.routesOf(t, t.routeTables[0]), "8.8.8.8")).toBeUndefined();
    expect(vpc.mainRouteTableId).toBe(rt.id);
  });

  it("the main table, and one in use, can't be deleted", () => {
    const { t, a, custom, vpc } = twoSubnets();
    expect(code(aws.deleteRouteTable(t, vpc.mainRouteTableId))).toBe("DependencyViolation");
    const used = ok(aws.associateRouteTable(t, a.id, custom));
    expect(code(aws.deleteRouteTable(used, custom))).toBe("DependencyViolation");
    expect(ok(aws.deleteRouteTable(t, custom)).routeTables).toHaveLength(1);
  });

  it("belong to one VPC", () => {
    const { t, a } = twoSubnets();
    const other = ok(aws.createVpc(t, { cidr: "10.9.0.0/16" }));
    expect(code(aws.associateRouteTable(other, a.id, other.vpcs[1].mainRouteTableId))).toBe("InvalidParameterValue");
  });
});

describe("AWS resources", () => {
  it("deleting a VPC takes its subnets and route tables, and no one else's", () => {
    let { t, vpc } = vpcWith();
    t = addSubnet(t, "10.0.0.0/24");
    t = ok(aws.createVpc(t, { cidr: "10.0.0.0/16" })); // VPCs may overlap each other
    t = addSubnet(t, "10.0.0.0/24", "eu-west-2c", t.vpcs[1].id);
    t = ok(aws.deleteVpc(t, vpc.id));
    expect([t.vpcs.length, t.subnets.length, t.routeTables.length]).toEqual([1, 1, 1]);
    expect(aws.validate(t)).toEqual([]);
  });

  it("five VPCs per Region", () => {
    let t = emptyTopology();
    for (let i = 0; i < 5; i++) t = ok(aws.createVpc(t, { cidr: "10.0.0.0/16" }));
    expect(code(aws.createVpc(t, { cidr: "10.0.0.0/16" }))).toBe("VpcLimitExceeded");
  });

  it("actions never change the topology they're given, and name what's missing", () => {
    const { t, vpc } = vpcWith();
    const before = JSON.stringify(t);
    aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.0.0/24" });
    aws.setTags(t, vpc.id, []);
    aws.associateVpcCidr(t, vpc.id, "10.1.0.0/16");
    aws.deleteVpc(t, vpc.id);
    expect(JSON.stringify(t)).toBe(before);
    expect(code(aws.deleteVpc(t, "vpc-x"))).toBe("InvalidVpcID.NotFound");
    expect(code(aws.deleteSubnet(t, "x"))).toBe("InvalidSubnetID.NotFound");
    expect(code(aws.setMainRouteTable(t, "x"))).toBe("InvalidRouteTableID.NotFound");
  });

  it("ids look like AWS's, and a name is only a tag", () => {
    const { t, vpc } = vpcWith();
    expect(vpc.id).toMatch(/^vpc-0[0-9a-f]{16}$/);
    expect(aws.nameOf(vpc)).toBe("app");
    const bare = ok(aws.setTags(t, vpc.id, [{ key: "name", value: "x" }])).vpcs[0];
    expect([aws.nameOf(bare), aws.labelOf(bare)]).toEqual(["", vpc.id]);
  });

  it("tags have AWS's limits", () => {
    const tag = (key: string, value = "") => ({ key, value });
    expect(aws.tagProblem([tag("Name"), tag("name")])).toBeNull();
    expect(aws.tagProblem([tag("k".repeat(128), "v".repeat(256))])).toBeNull();
    for (const bad of [[tag("")], [tag("a"), tag("a")], [tag("aws:x")], [tag("k".repeat(129))], [tag("k", "v".repeat(257))]]) expect(aws.tagProblem(bad)?.code).toBe("InvalidParameterValue");
    expect(aws.tagProblem(Array.from({ length: 51 }, (_, i) => tag(`k${i}`)))?.code).toBe("TagLimitExceeded");
  });

  it("validate finds what the actions would have refused", () => {
    const { t, vpc } = vpcWith();
    const subnet = (id: string, cidr: string, more = {}): aws.Subnet => ({ id, tags: [], vpcId: vpc.id, az: "eu-west-2a", cidr, ...more });
    const broken = { ...t, subnets: [subnet("a", "10.0.0.0/24"), subnet("b", "10.0.0.0/25"), subnet("c", "10.0.9.0/24", { az: "x", routeTableId: "gone" }), subnet("d", "10.0.8.0/24", { vpcId: "gone" })] };
    expect(aws.validate(broken).map((e) => e.code)).toEqual(["InvalidSubnet.Conflict", "InvalidZone.NotFound", "InvalidRouteTableID.NotFound", "InvalidVpcID.NotFound"]);
  });

  it("are found by name, id and CIDR block in the AWS search", () => {
    const { t, vpc } = vpcWith();
    const s = addSubnet(t, "10.0.7.0/24");
    expect(awsSearch("app", s).map((h) => h.to)).toEqual([`#/aws/vpcs/${vpc.id}`]);
    expect(awsSearch(s.subnets[0].id, s).map((h) => h.to)).toEqual([`#/aws/subnets/${s.subnets[0].id}`]);
    expect(awsSearch("10.0.7.0", s)).toHaveLength(1);
    expect(awsSearch(vpc.mainRouteTableId, s).map((h) => h.type)).toEqual(["Route table"]);
  });
});
