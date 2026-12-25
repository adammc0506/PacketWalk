import { describe, expect, it } from "vitest";
import { aws } from "../../src";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const ALL = "0.0.0.0/0";
const EVERYTHING = { protocol: "-1", peer: { cidr: ALL } } as const;
const OUTSIDE = "198.51.100.7";

/** Subnet `pub` holds `web`, `web2` (public addresses) and a NAT gateway; `priv` holds `db` and routes through it. Everything is allowed. */
function network(regional = false) {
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
  const launch = (name: string, subnetId: string, privateIp: string, associatePublicIp = false) => {
    t = ok(aws.runInstance(t, { name, subnetId, privateIp, associatePublicIp, listening: [{ protocol: "tcp", port: 80 }, { protocol: "udp", port: 80 }] }));
    return t.instances[t.instances.length - 1].id;
  };
  const web = launch("web", pub.id, "10.0.1.10", true), web2 = launch("web2", pub.id, "10.0.1.11", true), db = launch("db", priv.id, "10.0.2.10");
  if (regional) t = ok(aws.createNatGateway(t, { name: "nat", availabilityMode: "regional", vpcId: vpc.id }));
  else {
    t = ok(aws.allocateAddress(t));
    t = ok(aws.createNatGateway(t, { name: "nat", subnetId: pub.id, allocationId: t.elasticIps[0].id, privateIp: "10.0.1.20" }));
  }
  const nat = t.natGateways[0].id;
  t = ok(aws.createRoute(t, table, { destination: ALL, natGatewayId: nat }));
  const get = (id: string) => t.instances.find((i) => i.id === id)!;
  return { t, vpc, pub, priv, igw, table, open, web, web2, db, nat, webIp: aws.publicIpOf(t, get(web))!, web2Ip: aws.publicIpOf(t, get(web2))!, eni: (id: string) => get(id).networkInterface.id, acl: vpc.defaultNetworkAclId };
}
type Rule = [number, "in" | "out", "allow" | "deny", string, number?, number?, string?];
function withAcl(t: aws.AwsTopology, subnet: aws.Subnet, rules: Rule[]) {
  t = ok(aws.createNetworkAcl(t, { name: "strict", vpcId: subnet.vpcId }));
  const acl = t.networkAcls[t.networkAcls.length - 1].id;
  for (const [number, way, action, protocol, from, to, cidr = ALL] of rules) t = ok(aws.addNetworkAclEntry(t, acl, way === "in" ? "inbound" : "outbound", { number, action, protocol, from, to, cidr }));
  return ok(aws.associateNetworkAcl(t, subnet.id, acl));
}
const run = (t: aws.AwsTopology, source: string, destination: string, more: Partial<aws.AnalysisRequest> = {}) => aws.analyzeReachability(t, { source, destination, protocol: "tcp", port: 80, ...more });
const kinds = (path: aws.PathComponent[]) => path.map((c) => c.kind);
const code = (a: aws.Analysis) => a.explanation?.code ?? a.status;

describe("a reachable path", () => {
  it("has the components of the guide's example, there and back", () => {
    // getting-started-cli.html, "Example 2": from an internet gateway to an instance.
    const n = network();
    const a = run(n.t, n.igw, n.web, { port: 22 });
    expect(a.status).toBe("reachable");
    expect(a.forward.map((c) => c.id)).toEqual([n.igw, n.acl, n.open, n.eni(n.web), n.web]);
    expect(a.back.map((c) => c.id)).toEqual([n.web, n.eni(n.web), n.open, n.acl, n.vpc.mainRouteTableId, n.igw]);
    // Nothing listens on port 22, which the analyzer doesn't look at.
    expect(a.notes.join()).toContain("Nothing listens on TCP 22 on web");
  });

  it("goes through a NAT gateway to the internet gateway", () => {
    const n = network();
    const a = run(n.t, n.db, n.igw, { port: 443 });
    expect(a.status).toBe("reachable");
    expect(kinds(a.forward)).toEqual(["instance", "network-interface", "security-group", "network-acl", "route-table", "network-acl", "nat-gateway", "network-acl", "route-table", "internet-gateway"]);
    expect(kinds(a.back)).toEqual(["internet-gateway", "network-acl", "nat-gateway", "network-acl", "route-table", "network-acl", "security-group", "network-interface", "instance"]);
    expect(a.walked.trace.path).toEqual([n.db, n.nat, n.igw]);
  });

  it("starts and ends at network interfaces when those are chosen, and takes a private address", () => {
    const n = network();
    const a = run(n.t, n.eni(n.web), n.eni(n.web2));
    expect(kinds(a.forward)).toEqual(["network-interface", "security-group", "security-group", "network-interface"]);
    expect(kinds(a.back)).toEqual(["network-interface", "security-group", "security-group", "network-interface"]);
    expect(run(n.t, n.web, "10.0.2.10").forward).toEqual(run(n.t, n.web, n.db).forward);
  });

  it("doesn't look at the instance's state, and says so", () => {
    const n = network();
    const a = run(ok(aws.stopInstance(n.t, n.db)), n.web, n.db);
    expect(a.status).toBe("reachable");
    expect(a.notes[0]).toContain("db is stopped");
  });

  it("needs one source port that works, not all of them", () => {
    const n = network();
    const reply = (from: number, to: number): Rule[] => [[100, "in", "allow", "tcp", 80, 80], [100, "out", "allow", "tcp", from, to]];
    const narrow = withAcl(n.t, n.priv, reply(40000, 40000));
    expect(run(narrow, n.web, n.db).status).toBe("reachable");
    expect(aws.walk(narrow, { source: n.web, destinationIp: "10.0.2.10", protocol: "tcp", port: 80 }).ok).toBe(false);
    // The same port has to get past both network ACLs.
    const both = (from: number) => withAcl(narrow, n.pub, [[100, "out", "allow", "tcp", 80, 80], [100, "in", "allow", "tcp", from, 65535]]);
    expect(run(both(40000), n.web, n.db).status).toBe("reachable");
    expect(run(both(40001), n.web, n.db)).toMatchObject({ status: "not-reachable", explanation: { code: "SUBNET_ACL_RESTRICTION", path: "return" } });
  });

  it("replies to a NAT gateway on 1024-65535 only", () => {
    const n = network();
    const t = (to: number) => withAcl(n.t, n.pub, [[100, "out", "allow", "-1"], [100, "in", "allow", "tcp", 443, 443, "10.0.2.0/24"], [110, "in", "allow", "tcp", 0, to, "198.51.100.0/24"]]);
    expect(run(t(1024), n.db, n.igw, { port: 443 }).status).toBe("reachable");
    expect(code(run(t(1023), n.db, n.igw, { port: 443 }))).toBe("SUBNET_ACL_RESTRICTION");
  });
});

describe("explanation codes", () => {
  it("name the blocking component", () => {
    const n = network();
    const closed = ok(aws.createSecurityGroup(n.t, { vpcId: n.vpc.id, name: "closed", description: "x" }));
    const group = closed.securityGroups[closed.securityGroups.length - 1].id;
    const sg = run(ok(aws.setInstanceSecurityGroups(closed, n.db, [group])), n.web, n.db);
    expect(sg).toMatchObject({ status: "not-reachable", back: [], explanation: { code: "ENI_SG_RULES_MISMATCH", kind: "security-group", id: group, path: "forward" } });
    expect(kinds(sg.forward)).toEqual(["instance", "network-interface", "security-group", "network-acl", "route-table", "network-acl"]);

    const strict = withAcl(n.t, n.priv, [[100, "in", "allow", "tcp", 80, 80]]);
    expect(run(strict, n.web, n.db).explanation).toMatchObject({ code: "SUBNET_ACL_RESTRICTION", kind: "network-acl", id: strict.networkAcls[1].id, path: "return" });
    expect(run(strict, n.web, n.db, { port: 81 }).explanation).toMatchObject({ code: "SUBNET_ACL_RESTRICTION", path: "forward" });
  });

  it("cover routes", () => {
    const n = network();
    const none = ok(aws.deleteRoute(n.t, n.vpc.mainRouteTableId, ALL));
    expect(run(none, n.web, n.igw).explanation).toMatchObject({ code: "NO_ROUTE_TO_DESTINATION", kind: "route-table", id: n.vpc.mainRouteTableId, path: "forward" });
    expect(run(none, n.igw, n.web).explanation).toMatchObject({ code: "NO_ROUTE_TO_DESTINATION", path: "return" });
    expect(code(run(ok(aws.deleteNatGateway(n.t, n.nat)), n.db, n.igw))).toBe("BAD_STATE_ROUTE");
    // A public address in a private subnet: the reply's route leads to the NAT gateway.
    const lost = ok(aws.associateRouteTable(n.t, n.pub.id, n.table));
    expect(code(run(lost, n.igw, n.web))).toBe("NO_ROUTE_TO_DESTINATION");
    expect(code(run(lost, n.db, n.igw))).toBe("NO_PATH");
    const beaten = ok(aws.createRoute(n.t, n.vpc.mainRouteTableId, { destination: "198.51.100.0/24", natGatewayId: n.nat }));
    expect(code(run(beaten, n.igw, n.web))).toBe("MORE_SPECIFIC_ROUTE");
  });

  it("cover internet gateways", () => {
    const n = network();
    expect(code(run(n.t, n.igw, n.db))).toBe("IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS");
    expect(code(run(n.t, n.igw, "203.0.113.250"))).toBe("IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS");
    expect(run(n.t, n.igw, n.webIp).status).toBe("reachable");
    expect(code(run(n.t, n.igw, "10.0.1.10"))).toBe("IGW_EXPECTS_PUBLIC_ADDRESS");
    for (const internetIp of ["10.9.9.9", "100.64.0.1", "127.0.0.1"]) for (const [a, b] of [[n.igw, n.web], [n.web, n.igw]]) expect(code(run(n.t, a, b, { internetIp }))).toBe("IGW_EXPECTS_PUBLIC_ADDRESS");
    expect(code(run(n.t, n.web, "192.168.1.1"))).toBe("IGW_DESTINATION_ADDRESS_NOT_IN_RFC1918_EGRESS");
    expect(code(run(n.t, n.web, "100.64.0.1"))).toBe("IGW_DESTINATION_ADDRESS_NOT_IN_RFC6598_EGRESS");
    expect(code(run(n.t, n.web, n.web2Ip))).toBe("IGW_NAT_REFLECTION");
    expect(code(run(n.t, n.igw, n.t.elasticIps[0].publicIp))).toBe("NGW_REQUIRES_SOURCE_IN_VPC");
    const bare = ok(aws.runInstance(n.t, { name: "bare", subnetId: n.pub.id, associatePublicIp: false }));
    expect(code(run(bare, bare.instances[3].id, n.igw))).toBe("IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS");
  });

  it("cover resources that aren't connected", () => {
    const n = network();
    let t = ok(aws.createInternetGateway(n.t, { name: "loose" }));
    const loose = t.internetGateways[1].id;
    expect(run(t, n.web, loose).explanation).toMatchObject({ code: "UNASSOCIATED_COMPONENT", kind: "internet-gateway", id: loose });
    // Another VPC with the same addresses: its instance isn't confused with the one here.
    t = ok(aws.createVpc(t, { name: "twin", cidr: "10.0.0.0/16" }));
    t = ok(aws.createSubnet(t, { vpcId: t.vpcs[1].id, cidr: "10.0.1.0/24" }));
    t = ok(aws.runInstance(t, { subnetId: t.subnets[2].id, privateIp: "10.0.1.11" }));
    const twin = t.instances[3].id;
    expect(code(run(t, n.web, twin))).toBe("DISCONNECTED_VPCS");
    expect(code(run(t, twin, n.igw))).toBe("DISCONNECTED_VPCS");
    expect(code(run(t, n.web, "10.0.1.99"))).toBe("NO_PATH");
    expect(code(run(t, n.web, "10.0.1.1"))).toBe("NO_PATH");
  });

  it("all have a meaning to show", () => {
    for (const text of Object.values(aws.EXPLANATIONS)) expect(text).toMatch(/\.$/);
  });
});

describe("what AWS's documentation doesn't settle", () => {
  it("is called not simulated", () => {
    const n = network();
    for (const to of [OUTSIDE, n.web, n.eni(n.web), "10.0.1.10", "10.0.1.20", "10.0.0.2", "169.254.169.254", "nonsense"]) {
      expect(run(n.t, n.web, to), to).toMatchObject({ status: "not-simulated", forward: [], back: [] });
      expect(aws.analysisMarks(run(n.t, n.web, to))).toEqual([]);
    }
    expect(run(n.t, "i-gone", n.web).status).toBe("not-simulated");
  });
});

it("leaves marks of its own, not those of a connection", () => {
  const n = network();
  expect(aws.analysisMarks(run(n.t, n.web, n.db))).toEqual([`analyzed:${n.web}:${n.db}:tcp-80:reachable`]);
  expect(aws.analysisMarks(run(n.t, n.igw, n.db))).toEqual([`analyzed:${n.igw}:${n.db}:tcp-80:IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS`]);
});

describe("next to the packet walk", () => {
  /** A repeatable random number generator (mulberry32). */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };

  it("agrees across networks with random rules, routes and addresses", () => {
    const seen = new Set<string>();
    let reachable = 0, partial = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
      const n = network(next() < 0.3);
      let t = n.t;
      const cidrs = [ALL, "10.0.0.0/16", "10.0.1.0/24", "10.0.2.0/24", "198.51.100.0/24"];
      const ports: [number, number][] = [[80, 80], [443, 443], [1024, 65535], [32768, 61000], [0, 65535], [40000, 50000]];
      for (const s of [n.pub, n.priv]) {
        if (next() < 0.5) continue;
        const rules: Rule[] = [];
        for (const way of ["in", "out"] as const) for (let k = 1; k <= 4; k++) if (next() < 0.8) rules.push([k * 10, way, next() < 0.8 ? "allow" : "deny", pick(["tcp", "tcp", "udp"]), ...pick(ports), pick(cidrs)]);
        t = withAcl(t, s, rules);
      }
      for (const id of [n.web, n.db]) {
        if (next() < 0.6) continue;
        t = ok(aws.createSecurityGroup(t, { vpcId: n.vpc.id, name: `g-${id}`, description: "x" }));
        const g = t.securityGroups[t.securityGroups.length - 1];
        if (next() < 0.5) t = ok(aws.deleteSecurityGroupRule(t, g.id, "outbound", g.outbound[0].id));
        for (const d of ["inbound", "outbound"] as const) if (next() < 0.7) t = ok(aws.addSecurityGroupRule(t, g.id, d, { protocol: "tcp", from: 80, to: 80, peer: next() < 0.4 ? { groupId: n.open } : { cidr: pick(cidrs) } }));
        t = ok(aws.setInstanceSecurityGroups(t, id, [g.id]));
      }
      if (next() < 0.15) t = ok(aws.deleteRoute(t, pick([n.table, n.vpc.mainRouteTableId]), ALL));
      if (next() < 0.15) t = ok(aws.createRoute(t, n.table, { destination: n.pub.cidr, natGatewayId: n.nat }));
      if (next() < 0.1) t = ok(aws.associateRouteTable(t, n.pub.id, n.table));
      if (next() < 0.1) t = ok(aws.deleteNatGateway(t, n.nat));

      const ends = [n.web, n.web2, n.db, n.igw];
      for (const protocol of ["tcp", "udp"] as const) for (const source of ends) for (const destination of ends) {
        if (source === destination) continue;
        const a = run(t, source, destination, { protocol, internetIp: OUTSIDE });
        const inst = t.instances.find((i) => i.id === destination);
        const destinationIp = !inst ? OUTSIDE : source === n.igw ? aws.publicIpOf(t, inst) ?? "10.0.2.10" : inst.networkInterface.privateIp;
        const w = aws.walk(t, { source: source === n.igw ? aws.INTERNET : source, sourceIp: OUTSIDE, destinationIp, protocol, port: 80 });
        const at = `seed ${seed}, ${protocol} ${source} to ${destination}: ${a.summary} / ${w.summary}`;
        if (a.status === "not-simulated") { expect(w.summary, at).toContain("doesn't simulate"); continue; }
        seen.add(code(a));
        if (a.status === "reachable") {
          reachable++;
          // The one difference: some of the client's ports work and others don't.
          if (!w.ok) { partial++; const last = w.steps[w.steps.length - 1]; expect(last, at).toMatchObject({ kind: "network-acl", reply: true }); expect(last.code, at).toBe("SUBNET_ACL_RESTRICTION"); }
        } else {
          expect(w.ok, at).toBe(false);
          const last = w.steps[w.steps.length - 1];
          // The same component is to blame, unless the walk stopped earlier on a port the analyzer can do without, or never got as far as the gateway.
          if (last.code !== "SUBNET_ACL_RESTRICTION" && source !== n.igw) expect(a.explanation, at).toMatchObject({ code: last.code, path: last.reply ? "return" : "forward" });
        }
      }
    }
    // The random networks did exercise the rules.
    expect(reachable).toBeGreaterThan(1000);
    expect(partial).toBeGreaterThan(10);
    for (const c of ["reachable", "ENI_SG_RULES_MISMATCH", "SUBNET_ACL_RESTRICTION", "NO_ROUTE_TO_DESTINATION", "BAD_STATE_ROUTE", "MORE_SPECIFIC_ROUTE", "NO_PATH"]) expect(seen, c).toContain(c);
  });
});
