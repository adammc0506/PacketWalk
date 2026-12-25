import { describe, expect, it } from "vitest";
import { aws } from "../../src";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const ALL = "0.0.0.0/0";
const EVERYTHING = { protocol: "-1", peer: { cidr: ALL } } as const;
const failed = (tr: aws.AwsTrace) => tr.steps.filter((s) => s.verdict === "fail").map((s) => s.kind);
/** The steps as "kind", with "<" in front on the way back. */
const kinds = (tr: aws.AwsTrace) => tr.steps.map((s) => (s.reply ? "<" : "") + s.kind);

/**
 * One VPC. Subnet `pub` (10.0.1.0/24, zone a) is public and holds `web`, `web2` and a zonal NAT gateway. Subnet `priv` (10.0.2.0/24, zone b) holds `db`,
 * and its default route goes to the NAT gateway. Every security group lets everything in and out, and both subnets use the default network ACL.
 */
function network() {
  let t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
  const vpc = t.vpcs[0];
  t = ok(aws.createSubnet(t, { name: "pub", vpcId: vpc.id, cidr: "10.0.1.0/24", az: "eu-west-2a" }));
  t = ok(aws.createSubnet(t, { name: "priv", vpcId: vpc.id, cidr: "10.0.2.0/24", az: "eu-west-2b" }));
  const [pub, priv] = t.subnets;
  t = ok(aws.createInternetGateway(t, { name: "igw" }));
  const igw = t.internetGateways[0].id;
  t = ok(aws.attachInternetGateway(t, igw, vpc.id));
  t = ok(aws.createRoute(t, vpc.mainRouteTableId, { destination: ALL, gatewayId: igw }));
  t = ok(aws.createRouteTable(t, { vpcId: vpc.id, name: "private" }));
  const table = t.routeTables[1].id;
  t = ok(aws.associateRouteTable(t, priv.id, table));
  const open = t.securityGroups[0].id;
  t = ok(aws.addSecurityGroupRule(t, open, "inbound", EVERYTHING));
  const launch = (name: string, subnetId: string, privateIp: string, extra: Partial<aws.LaunchInput> = {}) => {
    const r = aws.runInstance(t, { name, subnetId, privateIp, listening: [{ protocol: "tcp", port: 80 }], ...extra });
    t = ok(r);
    return t.instances[t.instances.length - 1].id;
  };
  const web = launch("web", pub.id, "10.0.1.10", { associatePublicIp: true });
  const web2 = launch("web2", pub.id, "10.0.1.11", { associatePublicIp: true });
  const db = launch("db", priv.id, "10.0.2.10");
  t = ok(aws.allocateAddress(t));
  t = ok(aws.createNatGateway(t, { name: "nat", subnetId: pub.id, allocationId: t.elasticIps[0].id, privateIp: "10.0.1.20" }));
  const nat = t.natGateways[0].id;
  t = ok(aws.createRoute(t, table, { destination: ALL, natGatewayId: nat }));
  const pubIp = (id: string) => aws.publicIpOf(t, t.instances.find((i) => i.id === id)!)!;
  return { t, vpc, pub, priv, igw, table, open, web, web2, db, nat, natIp: t.elasticIps[0].publicIp, webIp: pubIp(web), web2Ip: pubIp(web2) };
}

/** Give a subnet a network ACL of its own. Each rule: number, "in" or "out", action, protocol, first and last port (or ICMP type and code), and the CIDR block. */
type Rule = [number, "in" | "out", "allow" | "deny", string, number?, number?, string?];
function withAcl(t: aws.AwsTopology, subnet: aws.Subnet, rules: Rule[]) {
  t = ok(aws.createNetworkAcl(t, { name: "strict", vpcId: subnet.vpcId }));
  const acl = t.networkAcls[t.networkAcls.length - 1].id;
  for (const [number, way, action, protocol, from, to, cidr = ALL] of rules) t = ok(aws.addNetworkAclEntry(t, acl, way === "in" ? "inbound" : "outbound", { number, action, protocol, from, to, cidr }));
  return ok(aws.associateNetworkAcl(t, subnet.id, acl));
}
/** Put an instance in a new security group with only these rules. */
function withGroup(t: aws.AwsTopology, instanceId: string, rules: { inbound?: aws.SecurityGroupRuleInput[]; outbound?: aws.SecurityGroupRuleInput[] }) {
  const vpcId = t.vpcs[0].id;
  t = ok(aws.createSecurityGroup(t, { vpcId, name: `g${t.securityGroups.length}`, description: "test" }));
  const group = t.securityGroups[t.securityGroups.length - 1];
  t = ok(aws.deleteSecurityGroupRule(t, group.id, "outbound", group.outbound[0].id));
  for (const d of ["inbound", "outbound"] as const) for (const r of rules[d] ?? []) t = ok(aws.addSecurityGroupRule(t, group.id, d, r));
  return ok(aws.setInstanceSecurityGroups(t, instanceId, [group.id]));
}
const http = (peer: aws.RulePeer): aws.SecurityGroupRuleInput => ({ protocol: "tcp", from: 80, to: 80, peer });
const tcp = (source: string, destinationIp: string, port = 80) => ({ source, destinationIp, protocol: "tcp" as const, port });
const ping = (source: string, destinationIp: string) => ({ source, destinationIp, protocol: "icmp" as const });

describe("inside a subnet", () => {
  it("ignores network ACLs: only security groups count", () => {
    const n = network();
    const t = withAcl(n.t, n.pub, []);
    const tr = aws.walk(t, tcp(n.web, "10.0.1.11"));
    expect(tr).toMatchObject({ ok: true, symptom: "reply", hops: [], delivered: { instanceId: n.web2, sourceIp: "10.0.1.10" } });
    expect(tr.steps.find((s) => s.kind === "network-acl")).toMatchObject({ verdict: "info" });
    // The same ACL, which denies everything, does stop traffic that leaves the subnet.
    expect(failed(aws.walk(t, tcp(n.web, "10.0.2.10")))).toEqual(["network-acl"]);
  });

  it("goes straight there, whatever a route for the subnet's own block says", () => {
    const n = network();
    const t = ok(aws.createRoute(n.t, n.vpc.mainRouteTableId, { destination: n.pub.cidr, natGatewayId: n.nat }));
    expect(aws.walk(t, tcp(n.web, "10.0.1.11"))).toMatchObject({ ok: true, hops: [] });
  });
});

describe("between subnets", () => {
  it("checks in AWS's order, there and back", () => {
    const n = network();
    const tr = aws.walk(n.t, tcp(n.web, "10.0.2.10"));
    expect(tr).toMatchObject({ ok: true, summary: "TCP 80 on db (10.0.2.10) answers." });
    expect(kinds(tr)).toEqual([
      "security-group", "network-acl", "route-table", "network-acl", "security-group", "instance",
      "<security-group", "<network-acl", "<route-table", "<network-acl",
    ]);
  });

  it("needs both security groups, and neither for the reply", () => {
    const n = network();
    let t = withGroup(n.t, n.web, { outbound: [http({ cidr: "10.0.2.10/32" })] });
    t = withGroup(t, n.db, { inbound: [http({ cidr: "10.0.1.10/32" })] });
    expect(aws.walk(t, tcp(n.web, "10.0.2.10")).ok).toBe(true);
    expect(aws.walk(t, tcp(n.web, "10.0.2.10", 81))).toMatchObject({ ok: false, symptom: "timeout", summary: "The security groups of web don't allow outbound TCP 81 to 10.0.2.10." });
    // The other way round neither side allows it.
    expect(aws.walk(t, tcp(n.db, "10.0.1.10")).ok).toBe(false);
    expect(aws.walk(withGroup(n.t, n.db, {}), tcp(n.web, "10.0.2.10")).summary).toBe("The security groups of db don't allow inbound TCP 80 from 10.0.1.10.");
  });

  it("matches rules that name a security group by the other end's groups", () => {
    const n = network();
    const t = withGroup(n.t, n.db, { inbound: [http({ groupId: n.open })], outbound: [http({ groupId: n.open })] });
    expect(aws.walk(t, tcp(n.web, "10.0.2.10")).ok).toBe(true);
    expect(aws.walk(t, tcp(n.db, "10.0.1.10")).ok).toBe(true);
    const moved = withGroup(t, n.web, { inbound: [EVERYTHING], outbound: [EVERYTHING] });
    expect(failed(aws.walk(moved, tcp(n.web, "10.0.2.10")))).toEqual(["security-group"]);
    expect(failed(aws.walk(moved, tcp(n.db, "10.0.1.10")))).toEqual(["security-group"]);
  });

  it("loses the reply when a network ACL doesn't let it out, or back in", () => {
    const n = network();
    const out = aws.walk(withAcl(n.t, n.priv, [[100, "in", "allow", "tcp", 80, 80]]), tcp(n.web, "10.0.2.10"));
    expect(out).toMatchObject({ ok: false, symptom: "timeout", summary: "The request arrives, but the network ACL of priv drops the reply (outbound rule *)." });
    expect(out.steps[out.steps.length - 1]).toMatchObject({ kind: "network-acl", verdict: "fail", reply: true });
    const back = aws.walk(withAcl(n.t, n.pub, [[100, "out", "allow", "tcp", 80, 80]]), tcp(n.web, "10.0.2.10"));
    expect(back.summary).toBe("The request arrives, but the network ACL of pub drops the reply (inbound rule *).");
    expect(aws.walk(withAcl(n.t, n.priv, [[100, "in", "allow", "tcp", 80, 80], [100, "out", "allow", "tcp", 1024, 65535]]), tcp(n.web, "10.0.2.10")).ok).toBe(true);
  });

  it("needs every port the client may pick, which depends on its operating system", () => {
    const n = network();
    const reply = (from: number, to: number, more: Rule[] = []) => withAcl(n.t, n.priv, [[100, "in", "allow", "tcp", 80, 80], [100, "out", "allow", "tcp", from, to], ...more]);
    const fromWeb = (t: aws.AwsTopology) => aws.walk(t, tcp(n.web, "10.0.2.10"));
    // Linux: 32768-61000. Windows: 49152-65535.
    expect(fromWeb(reply(32768, 61000)).ok).toBe(true);
    for (const [a, b, port] of [[32769, 61000, 32768], [32768, 60999, 61000], [49152, 65535, 32768]]) {
      const tr = fromWeb(reply(a, b));
      expect(tr.ok, `${a}-${b}`).toBe(false);
      expect(tr.steps[tr.steps.length - 1].detail).toContain(`port ${port} is denied. Other ports in that range get through`);
    }
    const hole = fromWeb(reply(1024, 65535, [[90, "out", "deny", "tcp", 40000, 40010]]));
    expect(hole.steps[hole.steps.length - 1].detail).toContain("Outbound rule 90 denies TCP 32768-61000");
    expect(hole.steps[hole.steps.length - 1].detail).toContain("port 40000 is denied");
    const windows = (t: aws.AwsTopology) => aws.walk({ ...t, instances: t.instances.map((i) => ({ ...i, os: "Windows" as const })) }, tcp(n.web, "10.0.2.10"));
    expect(windows(reply(49152, 65535)).ok).toBe(true);
    expect(windows(reply(32768, 61000)).ok).toBe(false);
  });

  it("treats a ping as an echo request out and an echo reply back", () => {
    const n = network();
    const acl = (replyType: number) => withAcl(n.t, n.priv, [[100, "in", "allow", "icmp", 8, -1], [100, "out", "allow", "icmp", replyType, -1]]);
    expect(aws.walk(acl(0), ping(n.web, "10.0.2.10"))).toMatchObject({ ok: true, summary: "Reply from db (10.0.2.10)." });
    expect(aws.walk(acl(8), ping(n.web, "10.0.2.10"))).toMatchObject({ ok: false, symptom: "timeout" });
    const only = (type: number) => withGroup(n.t, n.db, { inbound: [{ protocol: "icmp", from: type, to: -1, peer: { cidr: ALL } }] });
    expect(aws.walk(only(8), ping(n.web, "10.0.2.10")).ok).toBe(true);
    expect(aws.walk(only(0), ping(n.web, "10.0.2.10")).ok).toBe(false);
  });
});

describe("at the far end", () => {
  it("is refused on a closed TCP port, unless the refusal gets lost too", () => {
    const n = network();
    expect(aws.walk(n.t, tcp(n.web, "10.0.2.10", 81))).toMatchObject({ ok: false, symptom: "refused", summary: "Connection refused: db has nothing on TCP 81." });
    expect(aws.walk(withAcl(n.t, n.priv, [[100, "in", "allow", "-1"]]), tcp(n.web, "10.0.2.10", 81)).symptom).toBe("timeout");
    expect(aws.walk(n.t, { source: n.web, destinationIp: "10.0.2.10", protocol: "udp", port: 53 }).symptom).toBe("timeout");
  });

  it("gets nothing from stopped instances, unused and reserved addresses", () => {
    const n = network();
    const t = ok(aws.stopInstance(n.t, n.db));
    expect(aws.walk(t, tcp(n.web, "10.0.2.10"))).toMatchObject({ ok: false, symptom: "timeout", summary: "db is stopped." });
    expect(aws.walk(t, tcp(n.db, "10.0.1.10")).ok).toBe(false);
    for (const ip of ["10.0.2.99", "10.0.9.9", "10.0.2.1", "10.0.1.255", "nonsense", "10.0.1"]) expect(aws.walk(n.t, ping(n.web, ip)), ip).toMatchObject({ ok: false, symptom: "timeout" });
    expect(aws.walk(n.t, tcp("i-x", "10.0.1.10")).ok).toBe(false);
  });

  it("reaches itself without any rule", () => {
    const n = network();
    expect(aws.walk(withGroup(withAcl(n.t, n.pub, []), n.web, {}), tcp(n.web, "10.0.1.10")).ok).toBe(true);
  });
});

describe("services on the host", () => {
  it("answer whatever the rules and routes say", () => {
    const n = network();
    const shut = withGroup(withAcl(n.t, n.priv, []), n.db, {});
    expect(aws.walk(shut, tcp(n.db, "169.254.169.254")).ok).toBe(true);
    for (const ip of ["169.254.169.253", "10.0.0.2"]) expect(aws.walk(shut, { source: n.db, destinationIp: ip, protocol: "udp", port: 53 }).ok, ip).toBe(true);
    expect(aws.walk(shut, { source: n.db, destinationIp: "169.254.169.123", protocol: "udp", port: 123 }).ok).toBe(true);
    expect(aws.walk(shut, tcp(n.db, "169.254.169.250", 1688)).ok).toBe(true);
    expect(aws.walk(n.t, ping(n.web, "169.254.169.254")).ok).toBe(false);
  });

  it("are the only thing in 169.254.168.0/22: nothing there is forwarded", () => {
    const n = network();
    expect(failed(aws.walk(n.t, tcp(n.web, "169.254.170.2")))).toEqual(["route-table"]);
  });
});

describe("the internet gateway", () => {
  it("lets an instance with a public address out, and shows that address", () => {
    const n = network();
    expect(aws.walk(n.t, tcp(n.web, "198.51.100.7", 443))).toMatchObject({ ok: true, egressIp: n.webIp, hops: [n.igw] });
  });

  it("drops traffic from an instance without one", () => {
    const n = network();
    const t = ok(aws.runInstance(n.t, { name: "bare", subnetId: n.pub.id, associatePublicIp: false }));
    const tr = aws.walk(t, tcp(t.instances[t.instances.length - 1].id, "198.51.100.7", 443));
    expect(tr).toMatchObject({ ok: false, symptom: "timeout", summary: "bare has no public IPv4 address, so it can't use the internet gateway." });
    expect(failed(tr)).toEqual(["internet-gateway"]);
  });

  it("rejects private destinations", () => {
    const n = network();
    for (const ip of ["192.168.1.1", "172.31.0.9", "10.1.0.1", "100.64.0.1"]) expect(failed(aws.walk(n.t, tcp(n.web, ip))), ip).toEqual(["internet-gateway"]);
    for (const ip of ["224.0.0.5", "127.0.0.1", "169.254.1.1", "192.0.2.77"]) expect(failed(aws.walk(n.t, tcp(n.web, ip))), ip).toEqual(["internet"]);
  });

  it("brings clients in by the public address", () => {
    const n = network();
    const tr = aws.walk(n.t, tcp(aws.INTERNET, n.webIp));
    expect(tr).toMatchObject({ ok: true, hops: [n.igw], delivered: { instanceId: n.web, sourceIp: aws.INTERNET_CLIENT_IP } });
    // db has no public address, and private ones can't be reached.
    for (const ip of ["10.0.2.10", "10.0.1.10", "203.0.113.250"]) expect(aws.walk(n.t, tcp(aws.INTERNET, ip)).ok, ip).toBe(false);
    expect(aws.walk(n.t, { ...tcp(aws.INTERNET, n.webIp), sourceIp: "192.168.0.4" }).ok).toBe(false);
  });

  it("works with the example network ACL in AWS's guide", () => {
    // custom-network-acl.html, its IPv4 rules.
    const n = network();
    const t = withAcl(n.t, n.pub, [
      [100, "in", "allow", "tcp", 80, 80], [110, "in", "allow", "tcp", 443, 443], [120, "in", "allow", "tcp", 22, 22, "192.0.2.0/24"], [140, "in", "allow", "tcp", 32768, 65535],
      [100, "out", "allow", "tcp", 80, 80], [110, "out", "allow", "tcp", 443, 443], [120, "out", "allow", "tcp", 1024, 65535, "192.0.2.0/24"], [140, "out", "allow", "tcp", 32768, 65535],
    ]);
    const from = (sourceIp: string, port: number) => aws.walk({ ...t, instances: t.instances.map((i) => ({ ...i, listening: [{ protocol: "tcp" as const, port: 22 }, ...i.listening] })) }, { ...tcp(aws.INTERNET, n.webIp, port), sourceIp });
    expect(from("198.51.100.10", 80).ok).toBe(true);
    expect(from("192.0.2.200", 22).ok).toBe(true);
    expect(failed(from("198.51.100.10", 22))).toEqual(["network-acl"]);
    expect(aws.walk(t, tcp(n.web, "198.51.100.7", 443)).ok).toBe(true);
    expect(failed(aws.walk(t, tcp(n.web, "198.51.100.7", 22)))).toEqual(["network-acl"]);
  });

  it("can't help a public address in a private subnet: the reply takes the subnet's own route", () => {
    const n = network();
    let t = ok(aws.allocateAddress(n.t));
    const eip = t.elasticIps[1];
    t = ok(aws.associateAddress(t, eip.id, n.db));
    const tr = aws.walk(t, tcp(aws.INTERNET, eip.publicIp));
    expect(tr).toMatchObject({ ok: false, symptom: "timeout", summary: "The request arrives, but the route table of priv sends the reply elsewhere." });
    expect(aws.walk(ok(aws.deleteRoute(t, n.table, ALL)), tcp(aws.INTERNET, eip.publicIp)).summary).toBe("priv has no route to 198.51.100.10.");
  });

  it("carries traffic between instances that use public addresses, which security groups see as public", () => {
    const n = network();
    expect(aws.walk(n.t, tcp(n.web, n.web2Ip))).toMatchObject({ ok: true, delivered: { instanceId: n.web2, sourceIp: n.webIp } });
    const t = withGroup(n.t, n.web2, { inbound: [http({ groupId: n.open })] });
    expect(aws.walk(t, tcp(n.web, "10.0.1.11")).ok).toBe(true);
    expect(failed(aws.walk(t, tcp(n.web, n.web2Ip)))).toEqual(["security-group"]);
    expect(aws.walk(n.t, tcp(n.web, n.webIp)).summary).toContain("doesn't simulate");
  });

  it("is no use once its route is a blackhole, or without a route", () => {
    const n = network();
    const gone = { ...n.t, internetGateways: [] };
    expect(aws.walk(gone, tcp(n.web, "198.51.100.7")).summary).toBe("The route for 198.51.100.7 in pub is a blackhole.");
    expect(aws.walk(gone, tcp(aws.INTERNET, n.webIp)).ok).toBe(false);
    expect(aws.walk(ok(aws.deleteRoute(n.t, n.vpc.mainRouteTableId, ALL)), tcp(n.web, "198.51.100.7")).summary).toBe("pub has no route to 198.51.100.7.");
  });
});

describe("a zonal NAT gateway", () => {
  it("takes a private instance out with its Elastic IP address", () => {
    const n = network();
    const tr = aws.walk(n.t, tcp(n.db, "198.51.100.7", 443));
    expect(tr).toMatchObject({ ok: true, egressIp: n.natIp, hops: [n.nat, n.igw] });
    expect(kinds(tr)).toEqual([
      "security-group", "network-acl", "route-table", "network-acl", "nat-gateway", "network-acl", "route-table", "internet-gateway", "internet",
      "<network-acl", "<network-acl", "<route-table", "<network-acl",
    ]);
    expect(aws.walk(n.t, tcp(n.db, n.webIp))).toMatchObject({ ok: true, delivered: { sourceIp: n.natIp } });
    expect(aws.walk(n.t, ping(n.db, "198.51.100.7")).ok).toBe(true);
  });

  it("meets its own subnet's network ACL four times, on ports 1024-65535", () => {
    const n = network();
    const rules: Rule[] = [
      [100, "in", "allow", "tcp", 443, 443, "10.0.2.0/24"], [110, "in", "allow", "tcp", 1024, 65535],
      [100, "out", "allow", "tcp", 443, 443], [110, "out", "allow", "tcp", 32768, 61000, "10.0.2.0/24"],
    ];
    const run = (r: Rule[]) => aws.walk(withAcl(n.t, n.pub, r), tcp(n.db, "198.51.100.7", 443));
    expect(run(rules).ok).toBe(true);
    for (const skip of rules.keys()) expect(failed(run(rules.filter((_, i) => i !== skip))), `without rule ${skip}`).toEqual(["network-acl"]);
    const narrow = run(rules.map((r): Rule => (r[4] === 1024 ? [110, "in", "allow", "tcp", 32768, 65535] : r)));
    expect(narrow.steps[narrow.steps.length - 1].detail).toContain("port 1024 is denied");
  });

  it("sends the reply on from the original address, so the private subnet's network ACL sees that one", () => {
    const n = network();
    const run = (cidr: string) => aws.walk(withAcl(n.t, n.priv, [[100, "out", "allow", "tcp", 443, 443], [100, "in", "allow", "tcp", 1024, 65535, cidr]]), tcp(n.db, "198.51.100.7", 443));
    expect(run("198.51.100.0/24").ok).toBe(true);
    expect(run("10.0.0.0/16").ok).toBe(false);
  });

  it("goes nowhere from a private subnet", () => {
    const n = network();
    const t = ok(aws.associateRouteTable(n.t, n.pub.id, n.table));
    expect(aws.walk(t, tcp(n.db, "198.51.100.7")).summary).toContain("nat has no way out");
  });

  it("lets nobody in, and doesn't answer for itself", () => {
    const n = network();
    for (const tr of [aws.walk(n.t, tcp(aws.INTERNET, n.natIp)), aws.walk(n.t, ping(n.db, n.natIp)), aws.walk(n.t, ping(n.web, "10.0.1.20")), aws.walk(n.t, ping(n.db, "10.0.1.20"))]) {
      expect(tr).toMatchObject({ ok: false, symptom: "timeout" });
      expect(failed(tr)).toEqual(["nat-gateway"]);
    }
  });

  it("isn't behind a network ACL for instances in its own subnet", () => {
    const n = network();
    const t = ok(aws.createRoute(n.t, n.vpc.mainRouteTableId, { destination: "198.51.100.0/24", natGatewayId: n.nat }));
    // The NAT gateway's subnet uses that route too, so it would send the traffic to itself.
    const tr = aws.walk(t, tcp(n.web, "198.51.100.7"));
    expect(tr.summary).toContain("nat has no way out");
    expect(tr.steps[1]).toMatchObject({ kind: "network-acl", verdict: "info" });
  });

  it("hides the sender when a route for a subnet's block sends traffic inside the VPC through it", () => {
    const n = network();
    let t = ok(aws.createSubnet(n.t, { name: "app", vpcId: n.vpc.id, cidr: "10.0.3.0/24" }));
    t = ok(aws.runInstance(t, { name: "app", subnetId: t.subnets[2].id, privateIp: "10.0.3.10", listening: [{ protocol: "tcp", port: 80 }] }));
    const app = t.instances[t.instances.length - 1].id;
    t = ok(aws.createRoute(t, n.table, { destination: "10.0.3.0/24", natGatewayId: n.nat }));
    expect(aws.walk(t, tcp(n.db, "10.0.3.10"))).toMatchObject({ ok: true, hops: [n.nat], delivered: { sourceIp: "10.0.1.20" } });
    // A rule that names the sender's group no longer matches; one with the NAT gateway's address does.
    expect(failed(aws.walk(withGroup(t, app, { inbound: [http({ groupId: n.open })] }), tcp(n.db, "10.0.3.10")))).toEqual(["security-group"]);
    expect(aws.walk(withGroup(t, app, { inbound: [http({ cidr: "10.0.1.20/32" })] }), tcp(n.db, "10.0.3.10")).ok).toBe(true);
    // The other way the request goes straight to db, but db's reply goes to the NAT gateway.
    const back = aws.walk(t, tcp(app, "10.0.2.10"));
    expect(back).toMatchObject({ ok: false, symptom: "timeout" });
    expect(back.steps[back.steps.length - 1]).toMatchObject({ kind: "route-table", reply: true });
  });
});

describe("a regional NAT gateway", () => {
  function regional() {
    const n = network();
    let t = ok(aws.createNatGateway(n.t, { name: "wide", availabilityMode: "regional", vpcId: n.vpc.id }));
    const wide = t.natGateways[1] as aws.RegionalNatGateway;
    t = ok(aws.replaceRoute(t, n.table, ALL, { natGatewayId: wide.id }));
    return { ...n, t, wide };
  }

  it("uses the address of the sender's zone, and meets no network ACL of its own", () => {
    const n = regional();
    const tr = aws.walk(withAcl(n.t, n.pub, []), tcp(n.db, "198.51.100.7", 443));
    expect(tr).toMatchObject({ ok: true, egressIp: n.wide.zoneIps["eu-west-2b"], hops: [n.wide.id, n.igw] });
    expect(aws.walk(n.t, tcp(aws.INTERNET, n.wide.zoneIps["eu-west-2b"])).ok).toBe(false);
  });

  it("isn't simulated for traffic inside the VPC, and says so", () => {
    const n = regional();
    const t = ok(aws.createRoute(n.t, n.table, { destination: n.pub.cidr, natGatewayId: n.wide.id }));
    expect(aws.walk(t, tcp(n.db, "10.0.1.10")).summary).toContain("doesn't simulate");
  });
});
