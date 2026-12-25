import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { parseSandbox } from "../../../../apps/web/src/aws/saves";
import { awsSearch } from "../../../../apps/web/src/aws/search";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const tcp = (from: number, to = from) => ({ protocol: "tcp", from, to });
const all = { protocol: "-1" };
const from = (cidr: string) => ({ peer: { cidr } });

/** A VPC with one subnet and a security group called web. */
function network() {
  let t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
  const vpc = t.vpcs[0];
  t = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: "10.0.1.0/24" }));
  t = ok(aws.createSecurityGroup(t, { vpcId: vpc.id, name: "web", description: "Web servers" }));
  return { t, vpc, subnet: t.subnets[0], def: t.securityGroups[0], web: t.securityGroups[1] };
}
const group = (t: aws.AwsTopology, id: string) => t.securityGroups.find((g) => g.id === id)!;
const acl = (t: aws.AwsTopology, id: string) => t.networkAcls.find((a) => a.id === id)!;

describe("AWS security groups", () => {
  it("a VPC's default group allows its own members in and everything out (the documented rules)", () => {
    const { t, def, vpc } = network();
    expect(def).toMatchObject({ name: "default", vpcId: vpc.id, inbound: [{ protocol: "-1", peer: { groupId: def.id } }], outbound: [{ protocol: "-1", peer: { cidr: "0.0.0.0/0" } }] });
    const at = { protocol: "tcp", port: 22, remoteIp: "10.0.1.9" };
    expect(aws.securityGroupVerdict(t, [def], "inbound", at).allowed).toBe(false);
    expect(aws.securityGroupVerdict(t, [def], "inbound", { ...at, remoteGroups: [def.id] }).allowed).toBe(true);
    expect(aws.securityGroupVerdict(t, [def], "outbound", at).allowed).toBe(true);
    expect(code(aws.deleteSecurityGroup(t, def.id))).toBe("CannotDelete");
  });

  it("a new group lets nothing in and everything out", () => {
    const { web } = network();
    expect([web.inbound.length, web.outbound.length]).toEqual([0, 1]);
    expect(web.outbound[0]).toMatchObject({ protocol: "-1", peer: { cidr: "0.0.0.0/0" } });
  });

  it("allow the union of every rule in every group, with no order and no deny", () => {
    let { t, web, vpc } = network();
    t = ok(aws.createSecurityGroup(t, { vpcId: vpc.id, name: "admin", description: "SSH" }));
    const admin = t.securityGroups[2];
    t = ok(aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(443), ...from("0.0.0.0/0") }));
    t = ok(aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(443), ...from("10.0.0.0/8") }));
    t = ok(aws.addSecurityGroupRule(t, admin.id, "inbound", { ...tcp(22), ...from("203.0.113.1/32") }));
    const verdict = (ids: string[], port: number, remoteIp: string) => { const v = aws.securityGroupVerdict(t, ids.map((id) => group(t, id)), "inbound", { protocol: "tcp", port, remoteIp }); return [v.allowed, v.matches.length]; };
    expect(verdict([web.id], 22, "203.0.113.1")).toEqual([false, 0]);
    expect(verdict([web.id, admin.id], 22, "203.0.113.1")).toEqual([true, 1]);
    expect(verdict([web.id, admin.id], 22, "203.0.113.2")).toEqual([false, 0]);
    expect(verdict([admin.id, web.id], 443, "10.0.1.9")).toEqual([true, 2]);
    expect(verdict([], 443, "10.0.1.9")).toEqual([false, 0]);
  });

  it("without outbound rules nothing gets out", () => {
    let { t, web } = network();
    t = ok(aws.deleteSecurityGroupRule(t, web.id, "outbound", web.outbound[0].id));
    expect(aws.securityGroupVerdict(t, [group(t, web.id)], "outbound", { protocol: "tcp", port: 443, remoteIp: "8.8.8.8" }).allowed).toBe(false);
    expect(code(aws.deleteSecurityGroupRule(t, web.id, "outbound", web.outbound[0].id))).toBe("InvalidSecurityGroupRuleId.NotFound");
  });

  it("names are unique in a VPC whatever their case, and can't be default or start with sg-", () => {
    const { t, vpc } = network();
    const make = (name: string, description = "x", vpcId = vpc.id, at = t) => code(aws.createSecurityGroup(at, { vpcId, name, description }));
    expect(make("WEB")).toBe("InvalidGroup.Duplicate");
    expect(make("default")).toBe("InvalidGroup.Reserved");
    expect(make("sg-web")).toBe("InvalidParameterValue");
    expect(make("")).toBe("MissingParameter");
    expect(make("db", "")).toBe("MissingParameter");
    expect(make("a".repeat(256))).toBe("InvalidParameterValue");
    expect(make("café")).toBe("InvalidParameterValue");
    expect(make("a".repeat(255), "._-:/()#,@[]+=&;{}!$*")).toBeUndefined();
    const two = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    expect(make("web", "x", two.vpcs[1].id, two)).toBeUndefined();
    expect(make("web", "x", "vpc-x")).toBe("InvalidVpcID.NotFound");
  });

  it("rules take one source, need ports for TCP, and are stored in canonical form", () => {
    const { t, web } = network();
    const add = (input: aws.SecurityGroupRuleInput) => aws.addSecurityGroupRule(t, web.id, "inbound", input);
    // The documented example.
    const kept = ok(add({ ...tcp(80), ...from("100.68.0.18/18") }));
    expect(group(kept, web.id).inbound[0]).toMatchObject({ protocol: "tcp", from: 80, to: 80, peer: { cidr: "100.68.0.0/18" } });
    expect(code(aws.addSecurityGroupRule(kept, web.id, "inbound", { ...tcp(80), ...from("100.68.0.0/18"), description: "again" }))).toBe("InvalidPermission.Duplicate");
    for (const bad of [{ protocol: "tcp" }, tcp(90, 80), tcp(0, 65536), tcp(-1), { protocol: "tcp", from: 1.5, to: 2 }, { protocol: "icmp" }, { protocol: "icmp", from: -1, to: 0 }, { protocol: "256" }, { protocol: "nope" }]) expect(code(add({ ...bad, ...from("0.0.0.0/0") })), JSON.stringify(bad)).toBe("InvalidPermission.Malformed");
    for (const c of ["10.0.0.1", "::/0", "", "10.0.0.0/33"]) expect(code(add({ ...tcp(80), ...from(c) })), c).toBe("InvalidPermission.Malformed");
    expect(code(add({ ...tcp(80), peer: { groupId: "sg-x" } }))).toBe("InvalidGroup.NotFound");
    expect(code(add({ ...tcp(80), peer: { prefixListId: "pl-x" } }))).toBe("InvalidPrefixListID.NotFound");
    expect(code(add({ ...tcp(80), ...from("0.0.0.0/0"), description: "é" }))).toBe("InvalidParameterValue");
    // Protocol numbers, and ports that don't count for other protocols.
    expect(group(ok(add({ protocol: "06", from: 1, to: 2, ...from("0.0.0.0/0") })), web.id).inbound[0].protocol).toBe("tcp");
    const esp = group(ok(add({ protocol: "50", from: 1, to: 2, ...from("0.0.0.0/0") })), web.id).inbound[0];
    expect([esp.protocol, esp.from]).toEqual(["50", undefined]);
  });

  it("can name a group only in the same VPC, and that group can't then be deleted", () => {
    let { t, vpc, web } = network();
    t = ok(aws.createSecurityGroup(t, { vpcId: vpc.id, name: "db", description: "Databases" }));
    const db = t.securityGroups[2];
    t = ok(aws.addSecurityGroupRule(t, db.id, "inbound", { ...tcp(5432), peer: { groupId: web.id } }));
    const at = { protocol: "tcp", port: 5432, remoteIp: "10.0.1.9" };
    expect(aws.securityGroupVerdict(t, [group(t, db.id)], "inbound", { ...at, remoteGroups: [web.id] }).allowed).toBe(true);
    expect(aws.securityGroupVerdict(t, [group(t, db.id)], "inbound", { ...at, remoteGroups: [db.id] }).allowed).toBe(false);
    expect(code(aws.deleteSecurityGroup(t, web.id))).toBe("DependencyViolation");
    // Its own rules don't hold a group back.
    t = ok(aws.addSecurityGroupRule(t, db.id, "inbound", { ...all, peer: { groupId: db.id } }));
    t = ok(aws.deleteSecurityGroup(ok(aws.deleteSecurityGroup(t, db.id)), web.id));
    expect(t.securityGroups.map((g) => g.name)).toEqual(["default"]);
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    expect(code(aws.addSecurityGroupRule(t, t.securityGroups[0].id, "inbound", { ...all, peer: { groupId: t.securityGroups[1].id } }))).toBe("InvalidGroup.NotFound");
  });

  it("a rule can be edited, except the kind of source", () => {
    let { t, web } = network();
    const added = aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(80), ...from("0.0.0.0/0") });
    t = ok(added);
    const id = (added as { id: string }).id;
    const edit = (input: aws.SecurityGroupRuleInput) => aws.modifySecurityGroupRule(t, web.id, "inbound", id, input);
    expect(group(ok(edit({ ...tcp(8080), ...from("10.0.0.0/8"), description: "inside" })), web.id).inbound).toEqual([{ id, protocol: "tcp", from: 8080, to: 8080, peer: { cidr: "10.0.0.0/8" }, description: "inside" }]);
    expect(code(edit({ ...tcp(80), ...from("0.0.0.0/0") }))).toBeUndefined();
    expect(code(edit({ ...tcp(80), peer: { groupId: web.id } }))).toBe("InvalidParameterValue");
  });

  it("hold 60 rules in each direction, a prefix list counting as its maximum size (the documented example)", () => {
    let { t, web } = network();
    t = ok(aws.createPrefixList(t, { name: "offices", maxEntries: 20 }));
    const pl = t.prefixLists[0].id;
    t = ok(aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(22), peer: { prefixListId: pl } }));
    expect(aws.ruleCount(t, group(t, web.id).inbound)).toBe(20);
    for (let i = 0; i < 40; i++) t = ok(aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(1000 + i), ...from("0.0.0.0/0") }));
    expect(code(aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(9), ...from("0.0.0.0/0") }))).toBe("RulesPerSecurityGroupLimitExceeded");
    expect(code(aws.addSecurityGroupRule(t, web.id, "outbound", { ...tcp(9), ...from("0.0.0.0/0") }))).toBeUndefined();
    expect(code(aws.resizePrefixList(t, pl, 21))).toBe("RulesPerSecurityGroupLimitExceeded");
    expect(aws.ruleCount(ok(aws.resizePrefixList(t, pl, 5)), group(t, web.id).inbound)).toBe(45);
    expect(aws.validate(t)).toEqual([]);
  });
});

describe("AWS prefix lists", () => {
  it("rules follow the latest entries, and a list in use can't be deleted", () => {
    let { t, web } = network();
    t = ok(aws.createPrefixList(t, { name: "offices", maxEntries: 2, entries: [{ cidr: "203.0.113.9/24", description: "London" }] }));
    const pl = t.prefixLists[0];
    expect([pl.entries, pl.version]).toEqual([[{ cidr: "203.0.113.0/24", description: "London" }], 1]);
    t = ok(aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(22), peer: { prefixListId: pl.id } }));
    const may = (remoteIp: string) => aws.securityGroupVerdict(t, [group(t, web.id)], "inbound", { protocol: "tcp", port: 22, remoteIp }).allowed;
    expect([may("203.0.113.7"), may("198.51.100.7")]).toEqual([true, false]);
    t = ok(aws.setPrefixListEntries(t, pl.id, [{ cidr: "198.51.100.0/24" }]));
    expect([may("203.0.113.7"), may("198.51.100.7"), t.prefixLists[0].version]).toEqual([false, true, 2]);
    expect(code(aws.deletePrefixList(t, pl.id))).toBe("DependencyViolation");
    expect(ok(aws.deletePrefixList(ok(aws.deleteSecurityGroupRule(t, web.id, "inbound", group(t, web.id).inbound[0].id)), pl.id)).prefixLists).toEqual([]);
  });

  it("have a name, a size and IPv4 blocks", () => {
    const { t } = network();
    const make = (name: string, maxEntries: number, cidrs: string[] = []) => code(aws.createPrefixList(t, { name, maxEntries, entries: cidrs.map((cidr) => ({ cidr })) }));
    expect(make("", 1)).toBe("MissingParameter");
    for (const [n, m, c] of [["com.amazonaws.x", 1, []], ["a", 0, []], ["a", 1001, []], ["a", 1.5, []], ["a", 1, ["10.0.0.0/8", "11.0.0.0/8"]], ["a", 1, ["x"]], ["a", 1, ["::/0"]]] as const) expect(make(n, m, [...c]), `${n} ${m} ${c}`).toBe("InvalidParameterValue");
    expect(make("a", 1000, ["10.0.0.0/8"])).toBeUndefined();
    const two = ok(aws.createPrefixList(t, { name: "a", maxEntries: 2, entries: [{ cidr: "10.0.0.0/8" }, { cidr: "11.0.0.0/8" }] }));
    expect(code(aws.resizePrefixList(two, two.prefixLists[0].id, 1))).toBe("InvalidParameterValue");
  });
});

describe("AWS network ACLs", () => {
  const sample = (port: number, remoteIp = "192.0.2.5", protocol = "tcp") => ({ protocol, port, remoteIp });

  it("the default one allows everything and is every subnet's until another is associated", () => {
    let { t, vpc, subnet } = network();
    const def = aws.networkAclFor(t, subnet)!;
    expect(def.id).toBe(vpc.defaultNetworkAclId);
    for (const d of ["inbound", "outbound"] as const) {
      expect(aws.entriesOf(def, d).map((e) => [aws.entryLabel(e), e.protocol, e.cidr, e.action])).toEqual([["100", "-1", "0.0.0.0/0", "allow"], ["*", "-1", "0.0.0.0/0", "deny"]]);
      expect(aws.networkAclVerdict(def, d, sample(443))).toMatchObject({ allowed: true, entry: { number: 100 } });
    }
    t = ok(aws.createNetworkAcl(t, { vpcId: vpc.id, name: "strict" }));
    const strict = t.networkAcls[1];
    t = ok(aws.associateNetworkAcl(t, subnet.id, strict.id));
    expect([aws.networkAclFor(t, t.subnets[0])!.id, aws.subnetsOfAcl(t, def).length, aws.subnetsOfAcl(t, strict).length]).toEqual([strict.id, 0, 1]);
    expect(code(aws.deleteNetworkAcl(t, strict.id))).toBe("DependencyViolation");
    expect(code(aws.deleteNetworkAcl(t, def.id))).toBe("OperationNotPermitted");
    t = ok(aws.associateNetworkAcl(t, subnet.id, undefined));
    expect(aws.networkAclFor(t, t.subnets[0])!.id).toBe(def.id);
    expect(ok(aws.deleteNetworkAcl(t, strict.id)).networkAcls).toHaveLength(1);
  });

  it("a custom one denies everything until rules are added", () => {
    let { t, vpc } = network();
    t = ok(aws.createNetworkAcl(t, { vpcId: vpc.id }));
    const made = t.networkAcls[1];
    for (const d of ["inbound", "outbound"] as const) {
      const v = aws.networkAclVerdict(made, d, sample(443));
      expect([v.allowed, aws.entryLabel(v.entry), aws.entriesOf(made, d).length]).toEqual([false, "*", 1]);
    }
  });

  it("the first match decides, in number order (the documented example)", () => {
    let { t, vpc } = network();
    t = ok(aws.createNetworkAcl(t, { vpcId: vpc.id }));
    const id = t.networkAcls[1].id;
    const add = (number: number, port: [number, number], cidr: string, action: "allow" | "deny" = "allow") => { t = ok(aws.addNetworkAclEntry(t, id, "inbound", { number, protocol: "tcp", from: port[0], to: port[1], cidr, action })); };
    // Added out of order on purpose.
    add(140, [32768, 65535], "0.0.0.0/0"); add(120, [22, 22], "192.0.2.0/24"); add(110, [443, 443], "0.0.0.0/0"); add(100, [80, 80], "0.0.0.0/0");
    const hit = (port: number, ip?: string, protocol?: string) => aws.entryLabel(aws.networkAclVerdict(acl(t, id), "inbound", sample(port, ip, protocol)).entry);
    expect([hit(80), hit(443), hit(22), hit(22, "198.51.100.1"), hit(40000), hit(139), hit(443, undefined, "udp")]).toEqual(["100", "110", "120", "*", "140", "*", "*"]);
    // A lower deny beats a higher allow, and a higher one doesn't matter.
    add(200, [80, 80], "0.0.0.0/0", "deny");
    expect(aws.networkAclVerdict(acl(t, id), "inbound", sample(80)).allowed).toBe(true);
    add(90, [80, 80], "192.0.2.0/24", "deny");
    expect(aws.networkAclVerdict(acl(t, id), "inbound", sample(80)).allowed).toBe(false);
    expect(aws.networkAclVerdict(acl(t, id), "inbound", sample(80, "198.51.100.1")).allowed).toBe(true);
  });

  it("are stateless: the reply needs a rule for the client's ephemeral port (the documented SSH example)", () => {
    let { t, vpc } = network();
    t = ok(aws.createNetworkAcl(t, { vpcId: vpc.id }));
    const id = t.networkAcls[1].id;
    t = ok(aws.addNetworkAclEntry(t, id, "inbound", { number: 100, ...tcp(22), cidr: "172.31.1.2/32", action: "allow" }));
    expect(aws.networkAclVerdict(acl(t, id), "inbound", sample(22, "172.31.1.2")).allowed).toBe(true);
    expect(aws.networkAclVerdict(acl(t, id), "outbound", sample(50000, "172.31.1.2")).allowed).toBe(false);
    t = ok(aws.addNetworkAclEntry(t, id, "outbound", { number: 100, ...tcp(1024, 65535), cidr: "172.31.1.2/32", action: "allow" }));
    expect(aws.networkAclVerdict(acl(t, id), "outbound", sample(50000, "172.31.1.2")).allowed).toBe(true);
  });

  it("rules are numbered 1 to 32766, each once per direction, 20 at most", () => {
    let { t, vpc } = network();
    const id = vpc.defaultNetworkAclId;
    const entry = (number: number, cidr = "10.0.0.0/8", more = {}) => ({ number, ...tcp(80), cidr, action: "allow" as const, ...more });
    for (const n of [0, -1, 32767, 1.5, NaN]) expect(code(aws.addNetworkAclEntry(t, id, "inbound", entry(n))), String(n)).toBe("InvalidParameterValue");
    expect(code(aws.addNetworkAclEntry(t, id, "inbound", entry(100)))).toBe("NetworkAclEntryAlreadyExists");
    expect(code(aws.addNetworkAclEntry(t, id, "inbound", entry(5, "sg-1")))).toBe("InvalidParameterValue");
    expect(code(aws.addNetworkAclEntry(t, id, "inbound", entry(5, "10.0.0.0/8", { from: undefined })))).toBe("InvalidParameterValue");
    t = ok(aws.addNetworkAclEntry(t, id, "inbound", entry(1, "100.68.0.18/18")));
    expect(acl(t, id).inbound.find((e) => e.number === 1)!.cidr).toBe("100.68.0.0/18");
    for (let n = 2; n <= 19; n++) t = ok(aws.addNetworkAclEntry(t, id, "inbound", entry(n)));
    expect(code(aws.addNetworkAclEntry(t, id, "inbound", entry(32766)))).toBe("NetworkAclEntryLimitExceeded");
    expect(code(aws.addNetworkAclEntry(t, id, "outbound", entry(32766)))).toBeUndefined();
    // Editing a full list still works, a number that's taken doesn't.
    const moved = ok(aws.editNetworkAclEntry(t, id, "inbound", 1, entry(50)));
    expect(aws.entriesOf(acl(moved, id), "inbound").map(aws.entryLabel).slice(-3)).toEqual(["50", "100", "*"]);
    expect(code(aws.editNetworkAclEntry(t, id, "inbound", 1, entry(2)))).toBe("NetworkAclEntryAlreadyExists");
    expect(code(aws.deleteNetworkAclEntry(t, id, "inbound", 32767))).toBe("InvalidNetworkAclEntry.NotFound");
    expect(acl(ok(aws.deleteNetworkAclEntry(t, id, "inbound", 100)), id).inbound).toHaveLength(19);
  });

  it("belong to one VPC", () => {
    let { t, subnet } = network();
    t = ok(aws.createVpc(t, { cidr: "10.1.0.0/16" }));
    expect(code(aws.associateNetworkAcl(t, subnet.id, t.vpcs[1].defaultNetworkAclId))).toBe("InvalidParameterValue");
    expect(code(aws.associateNetworkAcl(t, subnet.id, "acl-x"))).toBe("InvalidNetworkAclID.NotFound");
    // Removing a VPC removes its own, and leaves prefix lists, which belong to the Region.
    t = ok(aws.createPrefixList(t, { name: "p", maxEntries: 1 }));
    t = ok(aws.deleteVpc(t, t.vpcs[0].id));
    expect([t.networkAcls.length, t.securityGroups.length, t.prefixLists.length, aws.validate(t).length]).toEqual([1, 1, 1, 0]);
  });
});

describe("rule matching", () => {
  it("ICMP goes by type and code", () => {
    const m = (from: number, to: number, icmpType: number, icmpCode = 0) => aws.matchesTraffic({ protocol: "icmp", from, to }, { protocol: "icmp", icmpType, icmpCode, remoteIp: "1.1.1.1" });
    expect([m(-1, -1, 8), m(8, -1, 8), m(8, 0, 8), m(8, 0, 0), m(3, 4, 3, 4), m(3, 4, 3, 1)]).toEqual([true, true, true, false, true, false]);
    expect(aws.matchesTraffic({ protocol: "tcp", from: 0, to: 65535 }, { protocol: "icmp", icmpType: 8, remoteIp: "1.1.1.1" })).toBe(false);
  });

  it("labels rules as the console does", () => {
    expect([aws.ruleType(tcp(22)), aws.ruleType(tcp(80, 90)), aws.ruleType(all), aws.ruleType({ protocol: "icmp", from: 8, to: -1 }), aws.ruleType({ protocol: "50" })]).toEqual(["SSH", "Custom TCP", "All traffic", "Custom ICMP - IPv4", "Custom Protocol"]);
    expect([aws.portLabel(tcp(22)), aws.portLabel(tcp(1024, 65535)), aws.portLabel(all), aws.portLabel({ protocol: "icmp", from: 8, to: -1 })]).toEqual(["22", "1024-65535", "All", "Type 8, all codes"]);
  });
});

describe("saves from before step 1.2", () => {
  const old = JSON.stringify({ startId: "empty", visited: [], topology: {
    region: "eu-west-2", vpcs: [{ id: "vpc-0abcdef0123456789", tags: [], cidrs: ["10.0.0.0/16"], mainRouteTableId: "rtb-1" }],
    subnets: [{ id: "subnet-1", tags: [], vpcId: "vpc-0abcdef0123456789", az: "eu-west-2a", cidr: "10.0.0.0/24" }], routeTables: [{ id: "rtb-1", tags: [], vpcId: "vpc-0abcdef0123456789", routes: [] }],
  } });

  it("get each VPC's default group and network ACL, the same ones every time", () => {
    const { topology: t } = parseSandbox(old);
    expect(t.securityGroups.map((g) => [g.id, g.name, g.inbound.length, g.outbound.length])).toEqual([["sg-0abcdef0123456789", "default", 1, 1]]);
    expect(aws.networkAclFor(t, t.subnets[0])!.id).toBe("acl-0abcdef0123456789");
    expect(aws.validate(t)).toEqual([]);
    expect(parseSandbox(old).topology).toEqual(t);
    // Saved and read again, nothing is added twice.
    expect(aws.normaliseTopology(JSON.parse(JSON.stringify(t)))).toEqual(t);
  });
});

describe("security resources", () => {
  it("validate finds what the actions would have refused", () => {
    const { t, web, vpc } = network();
    const broken = {
      ...t, prefixLists: [{ id: "pl-1", tags: [], name: "p", maxEntries: 1, version: 1, entries: [{ cidr: "x" }] }],
      securityGroups: [{ ...web, inbound: [{ id: "r", ...tcp(1), peer: { groupId: "gone" } }] }],
      networkAcls: t.networkAcls.map((a) => ({ ...a, inbound: [...a.inbound, ...a.inbound] })),
      subnets: t.subnets.map((s) => ({ ...s, networkAclId: "gone" })),
    };
    expect(aws.validate(broken).map((e) => e.code)).toEqual(["InvalidGroup.NotFound", "InvalidGroup.NotFound", "NetworkAclEntryAlreadyExists", "InvalidNetworkAclID.NotFound", "InvalidParameterValue"]);
    expect(aws.validate({ ...t, vpcs: [{ ...vpc, defaultNetworkAclId: "gone" }] }).map((e) => e.code)).toEqual(["InvalidNetworkAclID.NotFound"]);
  });

  it("can be tagged, and are found in the AWS search", () => {
    let { t, web, vpc } = network();
    t = ok(aws.createPrefixList(t, { name: "offices", maxEntries: 1, entries: [{ cidr: "203.0.113.0/24" }] }));
    for (const id of [web.id, vpc.defaultNetworkAclId, t.prefixLists[0].id]) t = ok(aws.setTags(t, id, [{ key: "Name", value: `tag-${id}` }]));
    expect(awsSearch(`tag-${web.id}`, t).map((h) => h.to)).toEqual([`#/aws/securitygroups/${web.id}`]);
    expect(awsSearch("web servers", t).map((h) => h.name)).toEqual([`web (${web.id})`]);
    expect(awsSearch(vpc.defaultNetworkAclId, t).map((h) => h.type)).toEqual(["Network ACL"]);
    expect(awsSearch("203.0.113", t).map((h) => h.to)).toEqual([`#/aws/prefixlists/${t.prefixLists[0].id}`]);
  });

  it("actions never change the topology they're given", () => {
    const { t, web, vpc, subnet } = network();
    const before = JSON.stringify(t);
    aws.addSecurityGroupRule(t, web.id, "inbound", { ...tcp(80), ...from("0.0.0.0/0") });
    aws.deleteSecurityGroup(t, web.id);
    aws.addNetworkAclEntry(t, vpc.defaultNetworkAclId, "inbound", { number: 1, ...tcp(80), cidr: "0.0.0.0/0", action: "deny" });
    aws.associateNetworkAcl(t, subnet.id, undefined);
    aws.entriesOf(t.networkAcls[0], "inbound");
    expect(JSON.stringify(t)).toBe(before);
  });
});
