import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { awsSearch } from "../../../../apps/web/src/aws/search";
import { survives } from "./roundTrip";

const ALL = "0.0.0.0/0";
const ANY = { source: "ANY", sourcePort: "ANY", direction: "FORWARD", destination: "ANY", destinationPort: "ANY" } as const;
const stateful = (action: aws.StatefulAction, protocol: aws.StatefulRule["protocol"], more: Partial<aws.StatefulRule> = {}): Omit<aws.StatefulRule, "sid"> => ({ ...ANY, action, protocol, ...more });
const stateless = (priority: number, action: aws.StatelessAction, more: Partial<aws.StatelessRule> = {}): aws.StatelessRule => ({ priority, action, protocols: [], sources: [], destinations: [], sourcePorts: [], destinationPorts: [], ...more });

/**
 * One VPC, a zone a and a zone b. `app` in 10.0.1.0/24 reaches the internet by the firewall endpoint, then the NAT gateway in the public subnet 10.0.2.0/24, and the reply comes back the same way. Traffic between `app` and `db` (10.0.3.0/24) goes
 * through the endpoint as well. The endpoint has 10.0.0.0/28 for itself. Security groups let everything in and out.
 */
function build(order: aws.FirewallRuleOrder = "DEFAULT_ACTION_ORDER", more: Partial<aws.FirewallPolicyInput> = {}) {
  const n = { t: aws.emptyTopology(), go: (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(n.t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); n.t = r.topology; return r.id ?? ""; } };
  const vpc = n.go((t) => aws.createVpc(t, { name: "app", cidr: "10.0.0.0/16" }));
  const subnet = (name: string, cidr: string, az = "eu-west-2a") => n.go((t) => aws.createSubnet(t, { vpcId: vpc, name, cidr, az }));
  const fw = subnet("firewall", "10.0.0.0/28"), fwB = subnet("firewall-b", "10.0.0.16/28", "eu-west-2b"), work = subnet("work", "10.0.1.0/24"), pub = subnet("public", "10.0.2.0/24"), data = subnet("data", "10.0.3.0/24", "eu-west-2b");
  const igw = n.go((t) => aws.createInternetGateway(t, { name: "igw" }));
  n.go((t) => aws.attachInternetGateway(t, igw, vpc));
  const table = (name: string, subnetId: string) => { const id = n.go((t) => aws.createRouteTable(t, { vpcId: vpc, name })); n.go((t) => aws.associateRouteTable(t, subnetId, id)); return id; };
  const tables = { fw: table("firewall", fw), fwB: table("firewall-b", fwB), work: table("work", work), pub: table("public", pub), data: table("data", data) };
  n.go((t) => aws.createRoute(t, tables.pub, { destination: ALL, gatewayId: igw }));
  const eip = n.go((t) => aws.allocateAddress(t));
  const nat = n.go((t) => aws.createNatGateway(t, { name: "nat", subnetId: pub, allocationId: eip }));
  const group = n.t.securityGroups[0].id;
  n.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
  const launch = (name: string, subnetId: string, privateIp: string) => n.go((t) => aws.runInstance(t, { name, subnetId, privateIp, listening: [{ protocol: "tcp", port: 5432 }, { protocol: "udp", port: 53 }] }));
  const app = launch("app", work, "10.0.1.10"), db = launch("db", data, "10.0.3.10");
  const policy = n.go((t) => aws.createFirewallPolicy(t, { name: "policy", ruleOrder: order, statelessDefaultAction: "forward", ...more }));
  const firewall = n.go((t) => aws.createFirewall(t, { name: "inspect", vpcId: vpc, subnetIds: [fw], policyId: policy }));
  const endpoint = n.t.networkFirewalls[0].interfaces[0].endpointId;
  const route = (tableId: string, destination: string, to: aws.TargetInput) => n.go((t) => aws.createRoute(t, tableId, { destination, ...to }));
  route(tables.work, ALL, { vpcEndpointId: endpoint });
  route(tables.fw, ALL, { natGatewayId: nat });
  route(tables.pub, "10.0.1.0/24", { vpcEndpointId: endpoint });
  route(tables.work, "10.0.3.0/24", { vpcEndpointId: endpoint });
  route(tables.data, "10.0.1.0/24", { vpcEndpointId: endpoint });
  /** A stateful group with these rules in the policy. */
  const rules = (...list: Omit<aws.StatefulRule, "sid">[]) => {
    const id = n.go((t) => aws.createFirewallRuleGroup(t, { name: `stateful-${n.t.firewallRuleGroups.length}`, type: "STATEFUL", ruleOrder: order, capacity: 100 }));
    for (const r of list) n.go((t) => aws.saveStatefulRule(t, id, r));
    n.go((t) => aws.addRuleGroupToPolicy(t, policy, id));
    return id;
  };
  const statelessRules = (...list: aws.StatelessRule[]) => {
    const id = n.go((t) => aws.createFirewallRuleGroup(t, { name: `stateless-${n.t.firewallRuleGroups.length}`, type: "STATELESS", capacity: 100 }));
    for (const r of list) n.go((t) => aws.saveStatelessRule(t, id, r));
    n.go((t) => aws.addRuleGroupToPolicy(t, policy, id));
    return id;
  };
  const out = (port = 443, destinationIp = "198.51.100.200") => aws.walk(n.t, { source: app, destinationIp, protocol: "tcp", port });
  const toDb = (port = 5432) => out(port, "10.0.3.10");
  const ping = (destinationIp = "10.0.3.10") => aws.walk(n.t, { source: app, destinationIp, protocol: "icmp" });
  return Object.assign(n, { vpc, fw, fwB, work, pub, data, igw, nat, tables, group, app, db, policy, firewall, endpoint, route, rules, statelessRules, out, toDb, ping });
}
type Net = ReturnType<typeof build>;
const refusal = (n: Net, f: (t: aws.AwsTopology) => aws.Result) => { const r = f(n.t); return r.error ? `${r.error.code}: ${r.error.message}` : "done"; };
const kinds = (tr: aws.AwsTrace) => tr.steps.map((s) => (s.reply ? "<" : "") + s.kind);
const last = (tr: aws.AwsTrace) => tr.steps[tr.steps.length - 1];

describe("the way through a firewall", () => {
  it("to the internet and back, by the endpoint, its own route table and the NAT gateway", () => {
    const n = build(), tr = n.out();
    expect(aws.validate(n.t)).toEqual([]);
    expect(tr).toMatchObject({ ok: true, hops: [n.endpoint, n.nat, n.igw], path: [n.app, n.endpoint, n.nat, n.igw, aws.INTERNET] });
    expect(kinds(tr)).toEqual([
      "security-group", "network-acl", "route-table", "network-acl", "network-firewall", "network-acl", "route-table", "network-acl", "nat-gateway", "network-acl", "route-table", "internet-gateway", "internet",
      "<network-acl", "<network-acl", "<route-table", "<network-acl", "<network-firewall", "<network-acl", "<route-table", "<network-acl",
    ]);
  });

  it("between two subnets of the VPC", () => {
    const n = build(), tr = n.toDb();
    expect(tr).toMatchObject({ ok: true, hops: [n.endpoint], delivered: { instanceId: n.db, sourceIp: "10.0.1.10" } });
    expect(n.ping().ok).toBe(true);
    expect(aws.walk(n.t, { source: n.db, destinationIp: "10.0.1.10", protocol: "icmp" }).ok).toBe(true);
  });

  it("a security group rule that names the other instance's group doesn't count through it", () => {
    const n = build();
    const only = n.go((t) => aws.createSecurityGroup(t, { vpcId: n.vpc, name: "db", description: "db" }));
    n.go((t) => aws.addSecurityGroupRule(t, only, "inbound", { protocol: "-1", peer: { groupId: n.group } }));
    n.go((t) => aws.setInstanceSecurityGroups(t, n.db, [only]));
    expect(last(n.toDb())).toMatchObject({ kind: "security-group", verdict: "fail" });
    for (const [table, cidr] of [[n.tables.work, "10.0.3.0/24"], [n.tables.data, "10.0.1.0/24"]]) n.go((t) => aws.deleteRoute(t, table, cidr));
    expect(n.toDb().ok).toBe(true);
  });

  it("the network ACL of the endpoint's subnet counts, in and out, and for the reply", () => {
    const n = build();
    const acl = n.go((t) => aws.createNetworkAcl(t, { vpcId: n.vpc, name: "fw" }));
    n.go((t) => aws.associateNetworkAcl(t, n.fw, acl));
    expect(n.out().summary).toContain("The network ACL of firewall denies TCP 443");
    const all = { number: 100, protocol: "-1", cidr: ALL, action: "allow" } as const;
    n.go((t) => aws.addNetworkAclEntry(t, acl, "inbound", all));
    expect(last(n.out())).toMatchObject({ kind: "network-acl", detail: expect.stringContaining("Outbound") });
    n.go((t) => aws.addNetworkAclEntry(t, acl, "outbound", { ...all, protocol: "tcp", from: 443, to: 443 }));
    const tr = n.out();
    expect(last(tr)).toMatchObject({ kind: "network-acl", reply: true, id: acl });
  });

  it("a reply that goes around it fails: asymmetric routing isn't supported", () => {
    const n = build();
    n.go((t) => aws.deleteRoute(t, n.tables.pub, "10.0.1.0/24"));
    const tr = n.out();
    expect(tr).toMatchObject({ ok: false, symptom: "timeout", summary: "The request goes through the firewall inspect, but the reply goes around it. AWS doesn't support that." });
    expect(last(tr).detail).toContain(`Add a route there for 10.0.1.0/24, the subnet of app, to ${n.endpoint}.`);
  });

  it("and so does a request that goes around it", () => {
    const n = build();
    n.go((t) => aws.deleteRoute(t, n.tables.work, "10.0.3.0/24"));
    expect(last(n.toDb())).toMatchObject({ kind: "route-table", reply: true, detail: expect.stringContaining("The firewall never saw the request") });
  });

  it("a reply to another zone's endpoint fails", () => {
    const n = build();
    n.go((t) => aws.setFirewallProtection(t, n.firewall, { subnetChangeProtection: false }));
    n.go((t) => aws.setFirewallSubnets(t, n.firewall, [n.fw, n.fwB]));
    const other = n.t.networkFirewalls[0].interfaces[1].endpointId;
    expect(n.toDb().ok).toBe(true);
    n.go((t) => aws.replaceRoute(t, n.tables.data, "10.0.1.0/24", { vpcEndpointId: other }));
    expect(last(n.toDb()).detail).toContain(`sends the reply to another endpoint, ${other}`);
  });

  it("straight to an internet gateway the reply can't come back through it, without a gateway route table", () => {
    const n = build();
    n.go((t) => aws.replaceRoute(t, n.tables.fw, ALL, { gatewayId: n.igw }));
    expect(last(n.out())).toMatchObject({ kind: "internet-gateway", code: "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS" });
    const address = n.go((t) => aws.allocateAddress(t));
    n.go((t) => aws.associateAddress(t, address, n.app));
    expect(last(n.out()).detail).toContain("The internet gateway hands the reply straight to app");
  });

  it("can't filter its own subnet, or send traffic round in circles", () => {
    const n = build();
    const inside = n.go((t) => aws.runInstance(t, { name: "inside", subnetId: n.fw, privateIp: "10.0.0.10" }));
    n.route(n.tables.work, "10.0.0.0/28", { vpcEndpointId: n.endpoint });
    expect(n.out(80, "10.0.0.10").summary).toContain("can't filter traffic of its own subnet");
    n.go((t) => aws.replaceRoute(t, n.tables.fw, ALL, { vpcEndpointId: n.endpoint }));
    expect(n.out().summary).toBe("The firewall subnet firewall sends 198.51.100.200 back to its own firewall endpoint.");
    expect(aws.walk(n.t, { source: inside, destinationIp: "198.51.100.200", protocol: "icmp" }).summary).toContain("can't filter traffic of its own subnet");
  });

  it("isn't for VPC peering, and says what isn't simulated", () => {
    const n = build();
    const peer = n.go((t) => aws.createVpc(t, { name: "peer", cidr: "10.9.0.0/16" }));
    const pcx = n.go((t) => aws.createPeeringConnection(t, { vpcId: n.vpc, peerVpcId: peer }));
    n.go((t) => aws.acceptPeeringConnection(t, pcx));
    n.route(n.tables.fw, "10.9.0.0/16", { vpcPeeringConnectionId: pcx });
    expect(n.out(80, "10.9.1.1").summary).toBe("Network Firewall doesn't support traffic over a VPC peering connection.");
    n.go((t) => aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "s3", routeTableIds: [n.tables.fw] }));
    const s3 = aws.serviceOf("s3").list.entries[0].cidr.replace(/(\d+)\/\d+$/, (_, x) => String(Number(x) + 1));
    expect(last(n.out(443, s3)).code).toBe("not-simulated");
    expect(last(n.out(80, n.t.networkFirewalls[0].interfaces[0].privateIp))).toMatchObject({ kind: "network-firewall", code: "not-simulated" });
  });
});

describe("stateless rules", () => {
  it("lowest priority first, groups and then rules, until one matches", () => {
    const n = build();
    const a = n.statelessRules(stateless(20, "drop", { protocols: ["tcp"], destinationPorts: ["443"] }), stateless(10, "forward", { destinations: ["198.51.100.200/32"] }));
    expect(n.out().ok).toBe(true);
    expect(n.out(443, "198.51.100.201").steps.find((s) => s.verdict === "fail")).toMatchObject({ kind: "network-firewall", detail: `Stateless rule 20 of "stateless-0" drops it.`, code: "FIREWALL_RULES_RESTRICTION" });
    const b = n.statelessRules(stateless(1, "drop", { destinations: ["198.51.100.200/32"] }));
    expect(n.out().ok).toBe(true);
    n.go((t) => aws.addRuleGroupToPolicy(t, n.policy, b, 50));
    expect(n.t.firewallPolicies[0].statelessGroups).toEqual([{ id: b, priority: 50 }, { id: a, priority: 100 }]);
    expect(n.out().ok).toBe(false);
  });

  it("know nothing of connections: the reply needs a rule of its own", () => {
    const n = build("DEFAULT_ACTION_ORDER", { statelessDefaultAction: "drop" });
    const id = n.statelessRules(stateless(10, "pass", { protocols: ["tcp"], sources: ["10.0.1.0/24"], destinationPorts: ["443"] }));
    expect(n.out()).toMatchObject({ ok: false, summary: "The request arrives, but the firewall inspect drops the reply." });
    n.go((t) => aws.saveStatelessRule(t, id, stateless(20, "pass", { protocols: ["tcp"], destinations: ["10.0.1.0/24"], sourcePorts: ["443"] })));
    expect(n.out().ok).toBe(true);
  });

  it("that forward only one direction break the connection", () => {
    const n = build();
    const id = n.statelessRules(stateless(10, "pass", { protocols: ["tcp"], destinationPorts: ["443"] }));
    expect(n.out().summary).toBe("The stateless rules of inspect forward only one direction of the connection to the stateful rules, so the firewall drops it.");
    n.go((t) => aws.saveStatelessRule(t, id, stateless(10, "pass", { protocols: ["tcp"], sourcePorts: ["443"] }), 10));
    expect(last(n.out()).detail).toContain("so the stateful rules only see the request");
    n.go((t) => aws.saveStatelessRule(t, id, stateless(10, "pass", { protocols: ["icmp"], sources: ["10.0.1.0/24"] }), 10));
    expect(last(n.ping())).toMatchObject({ code: "not-simulated" });
  });

  it("have to let in every port a client may pick, but one is enough for the analyzer", () => {
    const n = build();
    n.statelessRules(stateless(10, "drop", { protocols: ["tcp"], destinations: ["10.0.1.0/24"], destinationPorts: ["40000:50000"] }));
    expect(last(n.toDb()).detail).toContain("from port 40000 of the client");
    expect(aws.analyzeReachability(n.t, { source: n.app, destination: n.db, protocol: "tcp", port: 5432 }).status).toBe("reachable");
  });
});

describe("stateful rules", () => {
  it("in action order: pass, then drop, whatever order they're written in", () => {
    const n = build();
    n.rules(stateful("DROP", "TCP"), stateful("PASS", "TCP", { destination: "198.51.100.200/32", destinationPort: "443" }));
    expect(n.out().ok).toBe(true);
    expect(n.out(80)).toMatchObject({ ok: false, symptom: "timeout", summary: "The firewall inspect blocks TCP 80 to 198.51.100.200." });
    expect(n.ping().ok).toBe(true);
  });

  it("in strict order: as written, groups by priority", () => {
    const n = build("STRICT_ORDER");
    const first = n.rules(stateful("DROP", "TCP"), stateful("PASS", "TCP", { destinationPort: "443" }));
    expect(n.out().ok).toBe(false);
    n.go((t) => aws.moveStatefulRuleUp(t, first, 2));
    expect(n.out().ok).toBe(true);
    const second = n.rules(stateful("DROP", "IP"));
    expect(n.out().ok).toBe(true);
    n.go((t) => aws.addRuleGroupToPolicy(t, n.policy, second, 1));
    expect(n.out().ok).toBe(false);
  });

  it("are stateful: a pass rule for the request is enough for the reply", () => {
    const n = build("STRICT_ORDER", { statefulDefaultAction: "drop_strict" });
    expect(n.out().ok).toBe(false);
    n.rules(stateful("PASS", "TCP", { source: "10.0.1.0/24", destinationPort: "443" }));
    expect(n.out().ok).toBe(true);
    expect(n.toDb().ok).toBe(false);
  });

  it("a rule can match the reply, when no rule matched the request", () => {
    const n = build();
    const id = n.rules(stateful("DROP", "TCP", { source: "10.0.3.0/24", sourcePort: "5432" }));
    expect(n.toDb().summary).toBe("The request arrives, but the firewall inspect drops the reply.");
    n.go((t) => aws.saveStatefulRule(t, id, stateful("DROP", "TCP", { source: "10.0.3.0/24", sourcePort: "5432", direction: "ANY" }), 1));
    expect(n.toDb().summary).toBe("The firewall inspect blocks TCP 5432 to 10.0.3.10.");
  });

  it("Reject answers with a reset, Alert only notes", () => {
    const n = build();
    const id = n.rules(stateful("REJECT", "TCP", { destinationPort: "443" }), stateful("ALERT", "IP"));
    expect(n.out().symptom).toBe("refused");
    expect(aws.runAwsCommand(n.t, n.app, "nc -zv 198.51.100.200 443").lines.join("\n")).toContain("Connection refused");
    expect(n.ping().ok).toBe(true);
    n.go((t) => aws.deleteStatefulRule(t, id, 1));
    expect(n.out().ok).toBe(true);
  });

  it("Drop established lets TCP open, and drops all UDP and ICMP", () => {
    const n = build("STRICT_ORDER", { statefulDefaultAction: "drop_established" });
    expect(n.out().summary).toBe("The connection opens, but the firewall inspect drops everything after that: no rule passes it.");
    expect(last(n.ping())).toMatchObject({ kind: "network-firewall", verdict: "fail" });
    expect(last(n.ping()).reply).toBeUndefined();
    n.rules(stateful("PASS", "ICMP"), stateful("PASS", "TCP", { destinationPort: "443" }));
    expect([n.out().ok, n.ping().ok]).toEqual([true, true]);
  });
});

describe("Reachability Analyzer", () => {
  const ask = (n: Net, port = 5432) => aws.analyzeReachability(n.t, { source: n.app, destination: n.db, protocol: "tcp", port });
  it("shows the firewall in the path, both ways", () => {
    const n = build(), a = ask(n);
    expect(a.status).toBe("reachable");
    for (const list of [a.forward, a.back]) expect(list.filter((c) => c.kind === "network-firewall")).toMatchObject([{ id: n.firewall }]);
  });
  it("explains a block with AWS's own code", () => {
    const n = build();
    n.rules(stateful("DROP", "TCP", { destinationPort: "5432" }));
    expect(ask(n)).toMatchObject({ status: "not-reachable", explanation: { code: "FIREWALL_RULES_RESTRICTION", kind: "network-firewall", id: n.firewall, path: "forward" } });
  });
  it("leaves open what its guide leaves open", () => {
    expect(ask(build("STRICT_ORDER", { statefulDefaultAction: "drop_established" })).status).toBe("not-simulated");
  });
  it("agrees with the walk, whatever the rules", () => {
    let seed = 7, worked = 0;
    const pick = <T>(list: readonly T[]): T => list[(seed = (seed * 48271) % 2147483647) % list.length];
    for (let k = 0; k < 150; k++) {
      const order = pick(["DEFAULT_ACTION_ORDER", "STRICT_ORDER"] as const);
      const n = build(order, { statelessDefaultAction: pick(["pass", "forward", "forward", "drop"] as const), ...(order === "STRICT_ORDER" && pick([true, false]) ? { statefulDefaultAction: "drop_strict" } : {}) });
      // The walk wants every port a client may pick, and the analyzer only one. So ports here are only ever the server's, where the two have to agree.
      const port = () => pick(["ANY", "5432"]);
      const header = (): Partial<aws.StatefulRule> => (pick([true, false]) ? { source: "10.0.1.0/24", destination: pick(["ANY", "10.0.3.0/24"]), destinationPort: port() } : { source: "10.0.3.0/24", sourcePort: port(), destination: pick(["ANY", "10.0.1.0/24"]) });
      n.rules(...[1, 2].map(() => stateful(pick(["PASS", "DROP", "REJECT", "ALERT"] as const), "TCP", { ...header(), direction: pick(["FORWARD", "ANY"] as const) })));
      n.statelessRules(...[1, 2].map((p) => stateless(p, pick(["pass", "drop", "forward", "forward"] as const), { protocols: ["tcp"], ...pick([{}, { sources: ["10.0.1.0/24"], destinationPorts: pick([[], ["5432"]]) }, { sources: ["10.0.3.0/24"], sourcePorts: pick([[], ["5432"]]) }]) })));
      const walked = n.toDb(), analyzed = ask(n);
      expect(aws.validate(n.t)).toEqual([]);
      expect(analyzed.status === "reachable", `${k}: ${walked.summary} / ${analyzed.summary}`).toBe(walked.ok);
      if (walked.ok) worked++;
    }
    // Neither all nor none.
    expect(worked).toBeGreaterThan(20);
    expect(worked).toBeLessThan(130);
  });
});

describe("making, changing and deleting", () => {
  it("counts capacity as AWS's example does", () => {
    const rule = stateless(1, "pass", { protocols: ["udp", "tcp"], sources: ["10.0.0.0/24", "10.0.1.0/24", "10.0.2.0/24"] });
    expect(aws.capacityNeeded({ type: "STATELESS", rules: [rule] })).toBe(6);
    expect(aws.capacityNeeded({ type: "STATELESS", rules: [rule, stateless(2, "drop")] })).toBe(7);
    const n = build();
    const id = n.go((t) => aws.createFirewallRuleGroup(t, { name: "small", type: "STATELESS", capacity: 5 }));
    expect(refusal(n, (t) => aws.saveStatelessRule(t, id, rule))).toContain("LimitExceededException: These rules need a capacity of 6, and small has 5.");
  });

  it("a firewall is protected at first, and stays while a route leads to it", () => {
    const n = build();
    expect(refusal(n, (t) => aws.deleteFirewall(t, n.firewall))).toBe("InvalidOperationException: Delete protection is on for inspect. Turn it off first.");
    expect(refusal(n, (t) => aws.setFirewallSubnets(t, n.firewall, [n.fwB]))).toContain("Subnet change protection is on");
    expect(refusal(n, (t) => aws.associateFirewallPolicy(t, n.firewall, n.policy))).toContain("Firewall policy change protection is on");
    n.go((t) => aws.setFirewallProtection(t, n.firewall, { deleteProtection: false, subnetChangeProtection: false }));
    expect(refusal(n, (t) => aws.deleteFirewall(t, n.firewall))).toContain("Route tables still lead to it: work");
    expect(refusal(n, (t) => aws.setFirewallSubnets(t, n.firewall, [n.fwB]))).toContain("is in use. Route tables still lead to it");
    expect(refusal(n, (t) => aws.deleteSubnet(t, n.fw))).toContain("DependencyViolation");
    for (const [table, cidr] of [[n.tables.work, ALL], [n.tables.work, "10.0.3.0/24"], [n.tables.pub, "10.0.1.0/24"], [n.tables.data, "10.0.1.0/24"]]) n.go((t) => aws.deleteRoute(t, table, cidr));
    n.go((t) => aws.deleteFirewall(t, n.firewall));
    n.go((t) => aws.deleteSubnet(t, n.fw));
    n.go((t) => aws.deleteFirewallPolicy(t, n.policy));
  });

  it("what's in use can't be deleted", () => {
    const n = build();
    const id = n.rules(stateful("PASS", "TCP"));
    expect(refusal(n, (t) => aws.deleteFirewallRuleGroup(t, id))).toContain("InvalidOperationException");
    expect(refusal(n, (t) => aws.deleteFirewallPolicy(t, n.policy))).toContain("InvalidOperationException");
    expect(refusal(n, (t) => aws.deleteVpc(t, n.vpc))).toContain("inspect");
    n.go((t) => aws.removeRuleGroupFromPolicy(t, n.policy, id));
    n.go((t) => aws.deleteFirewallRuleGroup(t, id));
  });

  it("refuses what the API's pages rule out", () => {
    const n = build();
    const strict = n.go((t) => aws.createFirewallRuleGroup(t, { name: "strict", type: "STATEFUL", ruleOrder: "STRICT_ORDER", capacity: 10 }));
    const plain = n.rules();
    const group = n.statelessRules(stateless(10, "pass"));
    const cases: [string, (t: aws.AwsTopology) => aws.Result][] = [
      ["letters, digits and hyphens", (t) => aws.createFirewallPolicy(t, { name: "a b", ruleOrder: "STRICT_ORDER", statelessDefaultAction: "pass" })],
      ["already a firewall policy", (t) => aws.createFirewallPolicy(t, { name: "policy", ruleOrder: "STRICT_ORDER", statelessDefaultAction: "pass" })],
      ["only for policies with strict order", (t) => aws.updateFirewallPolicy(t, n.policy, { statefulDefaultAction: "drop_strict" })],
      ["They have to be the same", (t) => aws.addRuleGroupToPolicy(t, n.policy, strict)],
      ["whole number from 1 to 65535", (t) => aws.addRuleGroupToPolicy(t, n.policy, group, 0)],
      ["whole number from 1 to 30,000", (t) => aws.createFirewallRuleGroup(t, { name: "x", type: "STATELESS", capacity: 30_001 })],
      ["Two rules have the priority 10", (t) => aws.saveStatelessRule(t, group, stateless(10, "drop"))],
      ["Ports are only for TCP and UDP", (t) => aws.saveStatelessRule(t, group, stateless(11, "drop", { destinationPorts: ["80"] }))],
      ["isn't a port", (t) => aws.saveStatelessRule(t, group, stateless(11, "drop", { protocols: ["tcp"], destinationPorts: ["90:80"] }))],
      ["isn't an IPv4 CIDR block", (t) => aws.saveStatefulRule(t, plain, stateful("DROP", "TCP", { source: "10.0.0.300/32" }))],
      ["Reject is only for TCP", (t) => aws.saveStatefulRule(t, plain, stateful("REJECT", "UDP"))],
      ["has no ports", (t) => aws.saveStatefulRule(t, plain, stateful("DROP", "ICMP", { destinationPort: "1" }))],
      ["one subnet per Availability Zone", (t) => aws.createFirewall(t, { name: "two", vpcId: n.vpc, subnetIds: [n.fw, n.work], policyId: n.policy })],
      ["at least one subnet", (t) => aws.createFirewall(t, { name: "two", vpcId: n.vpc, subnetIds: [], policyId: n.policy })],
      ["Its destination must be the whole CIDR block", (t) => aws.createRoute(t, n.tables.work, { destination: "10.0.3.0/25", vpcEndpointId: n.endpoint })],
      ["InvalidVpcEndpointId.NotFound", (t) => aws.createRoute(t, n.tables.work, { destination: "10.5.0.0/16", vpcEndpointId: "vpce-1" })],
    ];
    for (const [text, f] of cases) expect(refusal(n, f)).toContain(text);
  });

  it("an endpoint takes an address, and search finds it all", () => {
    const n = build(), [i] = n.t.networkFirewalls[0].interfaces;
    expect(i.privateIp).toBe("10.0.0.4");
    expect(refusal(n, (t) => aws.runInstance(t, { subnetId: n.fw, privateIp: "10.0.0.4" }))).toContain("10.0.0.4");
    n.rules();
    expect(awsSearch(i.endpointId, n.t).map((h) => h.type)).toEqual(["Firewall"]);
    expect(awsSearch("policy", n.t).map((h) => h.type)).toContain("Firewall policy");
    expect(awsSearch("stateful-0", n.t).map((h) => h.type)).toEqual(["Rule group"]);
  });

  it("validate finds what the actions would refuse", () => {
    const n = build(), f = n.t.networkFirewalls[0];
    const wrong = (change: Partial<aws.AwsTopology>) => aws.validate({ ...n.t, ...change }).length;
    expect(wrong({ firewallPolicies: [] })).toBe(1);
    expect(wrong({ networkFirewalls: [{ ...f, interfaces: [{ ...f.interfaces[0], privateIp: "10.0.1.99" }] }] })).toBe(1);
    expect(aws.routeState({ ...n.t, networkFirewalls: [] }, n.t.routeTables.find((r) => r.id === n.tables.work)!, { destination: ALL, target: { type: "firewall-endpoint", id: n.endpoint } })).toBe("blackhole");
  });
});

describe("export", () => {
  function net() {
    const n = build("STRICT_ORDER", { statefulDefaultAction: "drop_established" });
    n.rules(stateful("PASS", "TCP", { source: "10.0.1.0/24", destinationPort: "443" }));
    n.statelessRules(stateless(10, "forward", { protocols: ["tcp", "icmp"], sources: ["10.0.0.0/16"] }), stateless(20, "drop", { protocols: ["udp"], destinationPorts: ["53", "1024:2048"] }));
    n.go((t) => aws.setFirewallProtection(t, n.firewall, { subnetChangeProtection: false }));
    n.go((t) => aws.setFirewallSubnets(t, n.firewall, [n.fw, n.fwB]));
    return n;
  }

  it("to CloudFormation, with routes that find the endpoint of their zone", () => {
    const text = aws.toCloudFormation(net().t);
    survives(net().t);
    const { Resources: r } = yamlToJs(parseYaml(text)) as { Resources: Record<string, { Type: string; Properties: any }> };
    const of = (type: string) => Object.values(r).filter((x) => x.Type === `AWS::NetworkFirewall::${type}`).map((x) => x.Properties);
    expect(of("Firewall")).toEqual([{ FirewallName: "inspect", FirewallPolicyArn: { "Fn::GetAtt": ["FirewallPolicyPolicy", "FirewallPolicyArn"] }, VpcId: { Ref: "VpcApp" }, SubnetMappings: [{ SubnetId: { Ref: "SubnetFirewall" } }, { SubnetId: { Ref: "SubnetFirewallB" } }], DeleteProtection: "true", SubnetChangeProtection: "false", FirewallPolicyChangeProtection: "true" }]);
    expect(of("FirewallPolicy")[0].FirewallPolicy).toMatchObject({ StatelessDefaultActions: ["aws:forward_to_sfe"], StatefulDefaultActions: ["aws:drop_established"], StatefulEngineOptions: { RuleOrder: "STRICT_ORDER" }, StatefulRuleGroupReferences: [{ Priority: "100" }] });
    expect(of("RuleGroup").map((g) => [g.RuleGroupName, g.Type, g.Capacity])).toEqual([["stateful-0", "STATEFUL", "100"], ["stateless-1", "STATELESS", "100"]]);
    // The expression, worked out on AWS's own example of an EndpointIds value, whose order isn't fixed.
    const route = Object.values(r).find((x) => x.Properties?.VpcEndpointId)!.Properties.VpcEndpointId;
    const ids = ["eu-west-2c:vpce-c", "eu-west-2a:vpce-a", "eu-west-2b:vpce-b"];
    const value = (v: any): any => {
      if (typeof v === "string") return v;
      const [[f, x]] = Object.entries<any>(v);
      return f === "Fn::GetAtt" ? ids : f === "Fn::Join" ? value(x[1]).join(x[0]) : f === "Fn::Split" ? value(x[1]).split(x[0]) : value(x[1])[Number(x[0])];
    };
    expect(value(route)).toBe("vpce-a");
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/firewall.yaml`, text);
  });

  it("to Terraform", () => {
    const text = aws.toTerraform(net().t);
    expect(parseHcl(text).blocks.filter((b) => b.labels[0]?.startsWith("aws_networkfirewall")).map((b) => b.labels.join("."))).toEqual(["aws_networkfirewall_rule_group.stateful_0", "aws_networkfirewall_rule_group.stateless_1", "aws_networkfirewall_firewall_policy.policy", "aws_networkfirewall_firewall.inspect"]);
    for (const x of ["vpc_endpoint_id        = one([for s in aws_networkfirewall_firewall.inspect.firewall_status[0].sync_states : s.attachment[0].endpoint_id if s.availability_zone == \"eu-west-2a\"])", "protocols = [6, 1]", "to_port   = 2048", 'settings = ["1"]']) expect(text).toContain(x);
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/firewall.tf`, text);
  });

  it("nothing about it without one", () => {
    const t = aws.emptyTopology();
    for (const text of [aws.toCloudFormation(t), aws.toTerraform(t)]) expect(text).not.toMatch(/firewall/i);
  });
});
