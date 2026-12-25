import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { awsSearch } from "../../../../apps/web/src/aws/search";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";

/** "shop": public subnets a and b, a private one in each zone with a web server (web-1, web-2), c only in the third zone, and "client" in public a. The balancer's group takes port 80 from anywhere, the servers' group port 80 from the balancer's. */
function build() {
  const b = { t: aws.emptyTopology(), go(f: (t: aws.AwsTopology) => aws.Result): string { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  const vpc = b.go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const subnet = (name: string, n: number, z: string) => b.go((t) => aws.createSubnet(t, { vpcId: vpc, name, cidr: `10.0.${n}.0/24`, az: `eu-west-2${z}` }));
  const [a, z, pa, pb, c] = [subnet("public-a", 1, "a"), subnet("public-b", 2, "b"), subnet("private-a", 11, "a"), subnet("private-b", 12, "b"), subnet("private-c", 13, "c")];
  const igw = b.go((t) => aws.createInternetGateway(t));
  b.go((t) => aws.attachInternetGateway(t, igw, vpc));
  const table = b.go((t) => aws.createRouteTable(t, { vpcId: vpc, name: "public" }));
  b.go((t) => aws.createRoute(t, table, { destination: ALL, gatewayId: igw }));
  for (const s of [a, z]) b.go((t) => aws.associateRouteTable(t, s, table));
  const group = (name: string) => b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name, description: name }));
  const front = group("front"), web = group("web");
  b.go((t) => aws.addSecurityGroupRule(t, front, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
  const fromFront = b.go((t) => aws.addSecurityGroupRule(t, web, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { groupId: front } }));
  const run = (name: string, subnetId: string, groups: string[], associatePublicIp = false) => b.go((t) => aws.runInstance(t, { name, subnetId, securityGroupIds: groups, associatePublicIp, listening: [{ protocol: "tcp", port: 80 }] }));
  const one = run("web-1", pa, [web]), two = run("web-2", pb, [web]);
  const client = run("client", a, [web], true);
  const tg = b.go((t) => aws.createTargetGroup(t, { name: "web", vpcId: vpc, port: 80 }));
  b.go((t) => aws.registerTargets(t, tg, [{ id: one }, { id: two }]));
  return Object.assign(b, { vpc, a, z, pa, pb, c, igw, front, web, fromFront, one, two, client, tg });
}
type Net = ReturnType<typeof build>;
const balancer = (n: Net, input: Partial<aws.LoadBalancerInput> = {}) => n.go((t) => aws.createLoadBalancer(t, { name: "shop", vpcId: n.vpc, subnetIds: [n.a, n.z], securityGroupIds: [n.front], listener: { port: 80, targetGroupId: n.tg }, ...input }));
const get = (t: aws.AwsTopology, id: string) => t.loadBalancers.find((l) => l.id === id)!;
/** The new load balancer itself. */
const made = (n: Net, input?: Partial<aws.LoadBalancerInput>) => { const id = balancer(n, input); return get(n.t, id); };
const health = (n: Net) => aws.targetHealth(n.t, n.t.targetGroups[0]).map((h) => [h.state, h.reason]);
/** A browser on the internet, at the first node. */
function browse(t: aws.AwsTopology, id: string, uri = "/", { host, turn, port = 80 }: { host?: string; turn?: number; port?: number } = {}) {
  const l = get(t, id);
  const request: aws.AwsWalkRequest = { source: aws.INTERNET, destinationIp: l.interfaces[0].publicIp!, protocol: "tcp", port };
  return aws.throughLoadBalancer(t, request, aws.walk(t, request), { host: host ?? aws.loadBalancerDnsName(l), uri, turn });
}
const out = (t: aws.AwsTopology, i: string, line: string, turn?: number) => aws.runAwsCommand(t, i, line, turn).lines.join("\n");
const forward = (targetGroupId: string): aws.ListenerAction => ({ type: "forward", targetGroupId });
const fixed = (statusCode: string, messageBody = ""): aws.ListenerAction => ({ type: "fixed-response", statusCode, contentType: "text/plain", messageBody });

describe("making a load balancer", () => {
  it("puts a node with a private address in each zone, and a public one when it's internet-facing", () => {
    const n = build();
    const l = made(n);
    expect(l.interfaces.map((x) => [x.subnetId, x.privateIp])).toEqual([[n.a, "10.0.1.5"], [n.z, "10.0.2.4"]]);
    const publicIps = l.interfaces.map((x) => x.publicIp);
    expect(new Set([...publicIps, aws.publicIpOf(n.t, n.t.instances[2])]).size).toBe(3);
    expect(aws.loadBalancerDnsName(l)).toMatch(/^shop-\d+\.eu-west-2\.elb\.amazonaws\.com$/);
    expect(aws.validate(n.t)).toEqual([]);
    // Later launches use neither its private nor its public addresses.
    const next = ok(aws.runInstance(n.t, { subnetId: n.z, associatePublicIp: true })).instances.at(-1)!;
    expect(next.networkInterface.privateIp).toBe("10.0.2.5");
    expect(publicIps).not.toContain(next.networkInterface.autoPublicIp);
    expect(code(aws.runInstance(n.t, { subnetId: n.z, privateIp: "10.0.2.4" }))).toBe("InvalidIPAddress.InUse");
    const inside = made(n, { name: "inside", subnetIds: [n.pa, n.pb], scheme: "internal", listener: undefined });
    expect(inside.interfaces.every((x) => !x.publicIp)).toBe(true);
    expect(aws.loadBalancerDnsName(inside)).toMatch(/^internal-inside-\d+\./);
  });

  it("needs two subnets in different zones of one VPC, and an internet gateway to face the internet", () => {
    const n = build();
    const make = (input: Partial<aws.LoadBalancerInput>) => code(aws.createLoadBalancer(n.t, { name: "x", vpcId: n.vpc, subnetIds: [n.a, n.z], ...input }));
    expect(make({})).toBeUndefined();
    expect(make({ subnetIds: [n.a] })).toBe("InvalidConfigurationRequest");
    expect(make({ subnetIds: [n.a, n.pa] })).toBe("InvalidConfigurationRequest");
    expect(make({ subnetIds: [n.a, "subnet-0"] })).toBe("SubnetNotFound");
    const other = ok(aws.createVpc(n.t, { cidr: "10.9.0.0/16" }));
    const vpcId = other.vpcs[1].id;
    let t = ok(aws.createSubnet(other, { vpcId, cidr: "10.9.1.0/24", az: "eu-west-2a" }));
    t = ok(aws.createSubnet(t, { vpcId, cidr: "10.9.2.0/24", az: "eu-west-2b" }));
    const subnetIds = t.subnets.filter((s) => s.vpcId === vpcId).map((s) => s.id);
    expect(code(aws.createLoadBalancer(t, { name: "x", vpcId, subnetIds }))).toBe("InvalidSubnet");
    expect(code(aws.createLoadBalancer(t, { name: "x", vpcId, subnetIds, scheme: "internal" }))).toBeUndefined();
  });

  it("checks names as AWS does", () => {
    const n = build();
    balancer(n);
    const name = (x: string) => code(aws.createLoadBalancer(n.t, { name: x, vpcId: n.vpc, subnetIds: [n.a, n.z] }));
    expect(name("shop")).toBe("DuplicateLoadBalancerName");
    for (const bad of ["", "-a", "a-", "a_b", "internal-a", "a".repeat(33)]) expect(name(bad), bad).toBe("ValidationError");
    expect(name("a".repeat(32))).toBeUndefined();
    const group = (x: string) => code(aws.createTargetGroup(n.t, { name: x, vpcId: n.vpc, port: 80 }));
    expect(group("web")).toBe("DuplicateTargetGroupName");
    expect(group("internal-a")).toBeUndefined();
  });

  it("holds on to its subnets, groups, VPC and internet gateway", () => {
    const n = build();
    const id = balancer(n);
    expect(code(aws.deleteSubnet(n.t, n.z))).toBe("DependencyViolation");
    expect(code(aws.detachInternetGateway(ok(aws.terminateInstance(n.t, n.client)), n.igw))).toBe("DependencyViolation");
    const free = ok(aws.deleteSecurityGroupRule(n.t, n.web, "inbound", n.fromFront));
    expect(code(aws.deleteSecurityGroup(free, n.front))).toBe("DependencyViolation");
    let t = [n.one, n.two, n.client].reduce((x, i) => ok(aws.terminateInstance(x, i)), n.t);
    expect(code(aws.deleteVpc(t, n.vpc))).toBe("DependencyViolation");
    t = ok(aws.deleteLoadBalancer(t, id));
    expect(code(aws.detachInternetGateway(t, n.igw))).toBeUndefined();
    // Its targets and target group stay, also without the VPC.
    t = ok(aws.deleteVpc(t, n.vpc));
    expect(t.targetGroups).toHaveLength(1);
    expect(aws.validate(t)).toEqual([]);
    expect(aws.toCloudFormation(ok(aws.createVpc(t, { cidr: "10.9.0.0/16" })))).toContain("# Left out: the target group web");
  });

  it("warns about subnets too small to scale in", () => {
    const n = build();
    const tiny = n.go((t) => aws.createSubnet(t, { vpcId: n.vpc, name: "tiny", cidr: "10.0.20.0/28", az: "eu-west-2a" }));
    const tight = n.go((t) => aws.createSubnet(t, { vpcId: n.vpc, name: "tight", cidr: "10.0.20.32/27", az: "eu-west-2b" }));
    const id = balancer(n, { subnetIds: [tiny, tight], scheme: "internal" });
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id)).join()).toMatch(/tiny.*smaller than a \/27/);
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id))).toHaveLength(1);
    // 32 addresses, 5 reserved, 1 for the node: 19 instances leave 7.
    for (let k = 0; k < 19; k++) n.go((t) => aws.runInstance(t, { subnetId: tight }));
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id)).join()).toContain("fewer than eight free addresses");
  });

  it("can move to other zones, keeping the nodes that stay", () => {
    const n = build();
    const id = balancer(n);
    const before = get(n.t, id).interfaces;
    expect(code(aws.setLoadBalancerSubnets(n.t, id, [n.a]))).toBe("InvalidConfigurationRequest");
    const t = ok(aws.setLoadBalancerSubnets(n.t, id, [n.a, n.c]));
    expect(get(t, id).interfaces[0]).toEqual(before[0]);
    expect(get(t, id).interfaces[1].subnetId).toBe(n.c);
    expect(aws.loadBalancerWarnings(t, get(t, id)).join()).toContain("private subnet");
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id))).toEqual([]);
    // web-2 is now in a zone that isn't enabled, but stays registered.
    expect(aws.targetHealth(t, t.targetGroups[0]).map((h) => [h.state, h.reason])).toEqual([["healthy", undefined], ["unused", "Target.NotInUse"]]);
  });
});

describe("listeners and rules", () => {
  it("one listener per port, one load balancer per target group", () => {
    const n = build();
    const id = balancer(n);
    expect(code(aws.createListener(n.t, id, { port: 80, action: forward(n.tg) }))).toBe("DuplicateListener");
    expect(code(aws.createListener(n.t, id, { port: 0, action: forward(n.tg) }))).toBe("ValidationError");
    expect(code(aws.createListener(n.t, id, { port: 81, action: forward("0") }))).toBe("TargetGroupNotFound");
    expect(code(aws.createListener(n.t, id, { port: 81, action: forward(n.tg) }))).toBeUndefined();
    expect(code(aws.createLoadBalancer(n.t, { name: "second", vpcId: n.vpc, subnetIds: [n.a, n.z], listener: { port: 80, targetGroupId: n.tg } }))).toBe("TargetGroupAssociationLimit");
    expect(code(aws.deleteTargetGroup(n.t, n.tg))).toBe("ResourceInUse");
    const [l] = get(n.t, id).listeners;
    const t = ok(aws.setDefaultAction(n.t, id, l.id, fixed("404", "Nothing here")));
    expect(code(aws.deleteTargetGroup(t, n.tg))).toBeUndefined();
    expect(code(aws.setDefaultAction(n.t, id, l.id, fixed("302")))).toBe("ValidationError");
    expect(code(aws.setDefaultAction(n.t, id, l.id, fixed("200", "x".repeat(1025))))).toBe("ValidationError");
  });

  it("refuses what a rule can't have", () => {
    const n = build();
    const id = balancer(n);
    const [l] = get(n.t, id).listeners;
    const rule = (input: Partial<aws.ListenerRuleInput>, t = n.t) => aws.saveListenerRule(t, id, l.id, { priority: 10, hosts: [], paths: ["/api/*"], action: forward(n.tg), ...input });
    const t = ok(rule({}));
    expect(code(rule({}, t))).toBe("PriorityInUse");
    expect(code(rule({ priority: 50001 }))).toBe("ValidationError");
    expect(code(rule({ paths: [] }))).toBe("ValidationError");
    expect(code(rule({ paths: ["/a b"] }))).toBe("ValidationError");
    for (const host of ["localhost", "example.c0m", "exa_mple.com"]) expect(code(rule({ hosts: [host] })), host).toBe("ValidationError");
    expect(code(rule({ hosts: ["*.example.com", "example.com"] }))).toBeUndefined();
    expect(code(rule({ paths: ["/1", "/2", "/3", "/4"] }))).toBe("ValidationError");
    expect(code(rule({ hosts: ["a.com", "b.com", "c.com"], paths: ["/1", "/2", "/3"] }))).toBe("ValidationError");
    expect(code(rule({ paths: ["*?*?*?*"] }))).toBe("ValidationError");
    // Changing a rule may keep its own priority.
    const id2 = get(t, id).listeners[0].rules[0].id;
    expect(code(aws.saveListenerRule(t, id, l.id, { priority: 10, hosts: [], paths: ["/v2/*"], action: forward(n.tg) }, id2))).toBeUndefined();
    expect(get(ok(aws.deleteListenerRule(t, id, l.id, id2)), id).listeners[0].rules).toEqual([]);
  });

  it("takes the lowest priority that matches: hosts in any case, paths exactly, never the query", () => {
    const listener: aws.Listener = { id: "1", protocol: "HTTP", port: 80, defaultAction: fixed("404"), rules: [
      { id: "b", priority: 20, hosts: [], paths: ["/img/*"], action: fixed("200") },
      { id: "a", priority: 10, hosts: ["*.example.com"], paths: ["/img/?.png"], action: fixed("200") },
      { id: "c", priority: 30, hosts: ["shop.example.com"], paths: [], action: fixed("200") },
    ] };
    const at = (host: string, uri: string) => aws.matchListenerRule(listener, host, uri)?.id;
    expect(at("SHOP.Example.com", "/img/1.png")).toBe("a");
    expect(at("shop.example.com", "/img/12.png")).toBe("b");
    expect(at("example.com", "/img/1.png")).toBe("b");
    expect(at("example.com", "/IMG/1.png")).toBeUndefined();
    expect(at("example.com", "/x?next=/img/1.png")).toBeUndefined();
    expect(at("shop.example.com", "/x?next=/img/1.png")).toBe("c");
    // A period in a pattern is only a period.
    expect(at("a.exampleXcom", "/")).toBeUndefined();
    expect(at("a.example.com", "/img/1xpng")).toBe("b");
  });
});

// "The rule evaluation is performed only after URI normalization occurs": https://docs.aws.amazon.com/elasticloadbalancing/latest/application/rule-condition-types.html
describe("path conditions and dots in the path", () => {
  it("takes out . and .. segments first, as in RFC 3986, section 5.2.4", () => {
    for (const [path, plain] of [["/a/b/c/./../../g", "/a/g"], ["/images/../admin/", "/admin/"], ["/a/b/..", "/a/"], ["/a/.", "/a/"], ["/../x", "/x"], ["/..", "/"], ["/", "/"], ["/a//b", "/a//b"], ["/a/..b/c.d", "/a/..b/c.d"]]) expect(aws.withoutDots(path), path).toBe(plain);
  });
  it("matches what the path comes down to", () => {
    const rule = { id: "admin", priority: 1, hosts: [], paths: ["/admin/*"], action: { type: "fixed-response" as const, statusCode: "403", contentType: "text/plain", messageBody: "" } };
    const listener: aws.Listener = { id: "l", protocol: "HTTP", port: 80, defaultAction: rule.action, rules: [rule] };
    expect(aws.matchListenerRule(listener, "x.example.com", "/images/../admin/users?x=/../")?.id).toBe("admin");
    expect(aws.matchListenerRule(listener, "x.example.com", "/admin/../images/a.png")).toBeUndefined();
  });
});

describe("targets and their health", () => {
  it("only takes running instances of the VPC, or private addresses", () => {
    const n = build();
    const add = (t: aws.AwsTopology, id: string, port?: number, g = n.tg) => code(aws.registerTargets(t, g, [{ id, port }]));
    expect(add(ok(aws.stopInstance(n.t, n.client)), n.client)).toBe("InvalidTarget");
    expect(add(n.t, "i-0")).toBe("InvalidTarget");
    expect(add(n.t, n.one, 70000)).toBe("ValidationError");
    // The same target twice: once per port.
    const t = ok(aws.registerTargets(n.t, n.tg, [{ id: n.one }, { id: n.one, port: 8080 }]));
    expect(t.targetGroups[0].targets.filter((x) => x.id === n.one).map((x) => x.port)).toEqual([80, 8080]);
    const ips = n.go((x) => aws.createTargetGroup(x, { name: "ips", vpcId: n.vpc, port: 80, targetType: "ip" }));
    const id = balancer(n);
    for (const good of ["10.0.11.4", "10.200.0.1", "100.64.0.1", "172.16.0.1", "192.168.1.1"]) expect(add(n.t, good, undefined, ips), good).toBeUndefined();
    for (const bad of ["8.8.8.8", "172.32.0.1", "web", get(n.t, id).interfaces[0].privateIp]) expect(add(n.t, bad, undefined, ips), bad).toBe("InvalidTarget");
  });

  it("gives each state its documented reason", () => {
    const n = build();
    expect(health(n)).toEqual([["unused", "Target.NotInUse"], ["unused", "Target.NotInUse"]]);
    balancer(n);
    expect(health(n)).toEqual([["healthy", undefined], ["healthy", undefined]]);
    n.t = ok(aws.stopInstance(n.t, n.one));
    n.t = ok(aws.terminateInstance(n.t, n.two));
    expect(health(n)).toEqual([["unused", "Target.InvalidState"], ["unused", "Target.InvalidState"]]);
    expect(aws.validate(n.t)).toEqual([]);
    n.t = ok(aws.startInstance(n.t, n.one));
    n.t = ok(aws.setListening(n.t, n.one, []));
    expect(health(n)[0]).toEqual(["unhealthy", "Target.FailedHealthChecks"]);
    n.t = ok(aws.setListening(n.t, n.one, [{ protocol: "tcp", port: 80 }]));
    n.t = ok(aws.setWebPaths(n.t, n.one, [{ path: "/", status: 302 }]));
    expect(health(n)[0]).toEqual(["unhealthy", "Target.ResponseCodeMismatch"]);
    n.t = ok(aws.setHealthCheck(n.t, n.tg, { ...aws.DEFAULT_HEALTH_CHECK, matcher: "200,300-399" }));
    expect(health(n)[0]).toEqual(["healthy", undefined]);
    n.t = ok(aws.setHealthCheck(n.t, n.tg, { ...aws.DEFAULT_HEALTH_CHECK, path: "/health" }));
    expect(health(n)[0]).toEqual(["healthy", undefined]);
    n.t = ok(aws.deleteSecurityGroupRule(n.t, n.web, "inbound", n.fromFront));
    expect(health(n)[0]).toEqual(["unhealthy", "Target.Timeout"]);
  });

  it("checks another port when told to, through the same security groups", () => {
    const n = build();
    balancer(n);
    n.t = ok(aws.setHealthCheck(n.t, n.tg, { ...aws.DEFAULT_HEALTH_CHECK, port: 8080 }));
    expect(health(n)[0]).toEqual(["unhealthy", "Target.Timeout"]);
    n.go((t) => aws.addSecurityGroupRule(t, n.web, "inbound", { protocol: "tcp", from: 8080, to: 8080, peer: { groupId: n.front } }));
    expect(health(n)[0]).toEqual(["unhealthy", "Target.FailedHealthChecks"]);
    n.t = ok(aws.setListening(n.t, n.one, [{ protocol: "tcp", port: 80 }, { protocol: "tcp", port: 8080 }]));
    expect(health(n)[0]).toEqual(["healthy", undefined]);
  });

  it("needs the load balancer's own outbound rules, and the ephemeral ports in the targets' network ACL", () => {
    const n = build();
    balancer(n);
    const group = n.t.securityGroups.find((g) => g.id === n.front)!;
    const shut = ok(aws.deleteSecurityGroupRule(n.t, n.front, "outbound", group.outbound[0].id));
    expect(aws.targetHealth(shut, shut.targetGroups[0])[0]).toMatchObject({ state: "unhealthy", reason: "Target.Timeout" });
    // "inbound traffic on the health check port and outbound traffic on the ephemeral ports (1024-65535)" (load-balancer-troubleshooting.html).
    const acl = n.go((t) => aws.createNetworkAcl(t, { vpcId: n.vpc }));
    n.go((t) => aws.associateNetworkAcl(t, n.pa, acl));
    n.go((t) => aws.addNetworkAclEntry(t, acl, "inbound", { number: 100, protocol: "tcp", from: 80, to: 80, cidr: ALL, action: "allow" }));
    n.go((t) => aws.addNetworkAclEntry(t, acl, "outbound", { number: 100, protocol: "tcp", from: 32768, to: 65535, cidr: ALL, action: "allow" }));
    expect(health(n)).toEqual([["unhealthy", "Target.Timeout"], ["healthy", undefined]]);
    n.go((t) => aws.addNetworkAclEntry(t, acl, "outbound", { number: 110, protocol: "tcp", from: 1024, to: 65535, cidr: ALL, action: "allow" }));
    expect(health(n)[0]).toEqual(["healthy", undefined]);
  });

  it("checks success codes and the settings' ranges", () => {
    for (const [text, good] of [["200", true], ["200,202", true], ["200-299", true], ["200-499", true], ["199", false], ["200-500", false], ["299-200", false], ["", false], ["2xx", false]] as const) expect(!!aws.parseMatcher(text), text).toBe(good);
    const n = build();
    const set = (x: Partial<aws.HealthCheck>) => code(aws.setHealthCheck(n.t, n.tg, { ...aws.DEFAULT_HEALTH_CHECK, ...x }));
    expect(set({})).toBeUndefined();
    for (const bad of [{ path: "health" }, { interval: 4 }, { interval: 301 }, { timeout: 1 }, { timeout: 121 }, { healthyThreshold: 1 }, { unhealthyThreshold: 11 }, { port: 0 }]) expect(set(bad), JSON.stringify(bad)).toBe("ValidationError");
  });
});

describe("requests through a load balancer", () => {
  it("reach private targets from the internet, in turn, across zones", () => {
    const n = build();
    const id = balancer(n);
    const [first, second, third] = [0, 1, 2].map((turn) => browse(n.t, id, "/", { turn }));
    expect(first.answer).toMatchObject({ status: 200, from: "target", body: "Hello from web-1 (simulated web server)" });
    expect(second.answer!.body).toContain("web-2");
    expect(third.answer!.body).toContain("web-1");
    // The target sees the node, not the browser.
    expect(first.trace.delivered).toEqual({ instanceId: n.one, sourceIp: "10.0.1.5" });
    expect(first.trace.path).toEqual([aws.INTERNET, n.igw, get(n.t, id).interfaces[0].id, n.one]);
    expect(first.trace.ok).toBe(true);
  });

  it("502, 503 and 504 as AWS documents them", () => {
    const n = build();
    const id = balancer(n);
    const status = (t: aws.AwsTopology) => browse(t, id).answer!.status;
    const refusing = [n.one, n.two].reduce((t, i) => ok(aws.setListening(t, i, [])), n.t);
    expect(status(refusing)).toBe(502);
    const blocked = ok(aws.deleteSecurityGroupRule(n.t, n.web, "inbound", n.fromFront));
    expect(status(blocked)).toBe(504);
    expect(browse(blocked, id).trace.ok).toBe(false);
    expect(browse(blocked, id).answer!.why).toContain("although it's unhealthy");
    const stopped = [n.one, n.two].reduce((t, i) => ok(aws.stopInstance(t, i)), n.t);
    expect(status(stopped)).toBe(503);
    expect(status(ok(aws.deregisterTarget(ok(aws.deregisterTarget(n.t, n.tg, { id: n.one, port: 80 })), n.tg, { id: n.two, port: 80 })))).toBe(503);
  });

  it("skips an unhealthy target while there's a healthy one, and fails open when there's none", () => {
    const n = build();
    const id = balancer(n);
    n.t = ok(aws.setWebPaths(n.t, n.one, [{ path: "/", status: 404 }]));
    for (const turn of [0, 1, 2]) expect(browse(n.t, id, "/buy", { turn }).answer!.body).toContain("web-2");
    n.t = ok(aws.setWebPaths(n.t, n.two, [{ path: "/", status: 500 }]));
    // The application works, only the health check's path doesn't.
    expect(browse(n.t, id, "/buy", { turn: 0 }).answer).toMatchObject({ status: 200 });
    expect(browse(n.t, id, "/", { turn: 1 }).answer).toMatchObject({ status: 500, from: "target" });
  });

  it("follow the rules, and fixed responses need no target", () => {
    const n = build();
    const id = balancer(n);
    const [l] = get(n.t, id).listeners;
    n.go((t) => aws.saveListenerRule(t, id, l.id, { priority: 1, hosts: ["old.example.com"], paths: [], action: fixed("410", "Gone for good") }));
    expect(browse(n.t, id, "/", { host: "old.example.com" }).answer).toMatchObject({ status: 410, body: "Gone for good", from: "load balancer" });
    expect(browse(n.t, id).answer!.status).toBe(200);
    expect(out(n.t, n.client, `curl -H "Host: old.example.com" http://${aws.loadBalancerDnsName(get(n.t, id))}/`)).toContain("Gone for good");
  });

  it("stop at the load balancer's own security group, and at a port without a listener", () => {
    const n = build();
    const id = balancer(n);
    const at = (port: number, t = n.t) => browse(t, id, "/", { port });
    expect(at(81).trace.steps.at(-1)!.kind).toBe("security-group");
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "tcp", from: 81, to: 81, peer: { cidr: ALL } }));
    expect(at(81).trace.steps.at(-1)).toMatchObject({ kind: "load-balancer", verdict: "fail" });
    expect(at(81).answer).toBeUndefined();
    const ping = (t: aws.AwsTopology) => aws.walk(t, { source: aws.INTERNET, destinationIp: get(t, id).interfaces[0].publicIp!, protocol: "icmp" }).ok;
    expect(ping(n.t)).toBe(false);
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "icmp", from: -1, to: -1, peer: { cidr: ALL } }));
    expect(ping(n.t)).toBe(true);
  });

  it("don't get back from an internet-facing load balancer in private subnets", () => {
    const n = build();
    const id = balancer(n, { subnetIds: [n.pa, n.pb] });
    const { trace } = browse(n.t, id);
    expect(trace.ok).toBe(false);
    expect(trace.steps.at(-1)).toMatchObject({ kind: "route-table", reply: true });
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id))).toHaveLength(2);
  });

  it("reach a target by address in a peered VPC", () => {
    const n = build();
    const far = n.go((t) => aws.createVpc(t, { name: "far", cidr: "10.7.0.0/16" }));
    const s = n.go((t) => aws.createSubnet(t, { vpcId: far, cidr: "10.7.1.0/24" }));
    const g = n.go((t) => aws.createSecurityGroup(t, { vpcId: far, name: "far", description: "far" }));
    n.go((t) => aws.addSecurityGroupRule(t, g, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: "10.0.0.0/16" } }));
    n.go((t) => aws.runInstance(t, { name: "far-1", subnetId: s, securityGroupIds: [g], listening: [{ protocol: "tcp", port: 80 }] }));
    const ips = n.go((t) => aws.createTargetGroup(t, { name: "ips", vpcId: n.vpc, port: 80, targetType: "ip" }));
    n.go((t) => aws.registerTargets(t, ips, [{ id: "10.7.1.4" }]));
    const id = balancer(n, { listener: { port: 80, targetGroupId: ips } });
    expect(browse(n.t, id).answer!.status).toBe(504);
    const pcx = n.go((t) => aws.createPeeringConnection(t, { vpcId: n.vpc, peerVpcId: far }));
    n.go((t) => aws.acceptPeeringConnection(t, pcx));
    const publicTable = n.t.routeTables.find((r) => aws.nameOf(r) === "public")!.id;
    n.go((t) => aws.createRoute(t, publicTable, { destination: "10.7.0.0/16", vpcPeeringConnectionId: pcx }));
    n.go((t) => aws.createRoute(t, t.vpcs[1].mainRouteTableId, { destination: "10.0.0.0/16", vpcPeeringConnectionId: pcx }));
    expect(browse(n.t, id).answer).toMatchObject({ status: 200, body: "Hello from far-1 (simulated web server)" });
    // Outside the VPC, so a template has to say "all".
    expect(aws.toCloudFormation(n.t)).toMatch(/Id: "10\.7\.1\.4"\n\s+Port: 80\n\s+AvailabilityZone: all/);
  });
});

describe("a load balancer in the terminal", () => {
  it("has a name that gives its nodes' addresses, public or private", () => {
    const n = build();
    const l = made(n);
    const inside = made(n, { name: "inside", subnetIds: [n.pa, n.pb], scheme: "internal", securityGroupIds: [n.front], listener: undefined });
    const lookup = (x: aws.LoadBalancer) => aws.runAwsCommand(n.t, n.client, `nslookup ${aws.loadBalancerDnsName(x)}`).lookup!.addresses;
    expect(lookup(l)).toEqual(l.interfaces.map((x) => x.publicIp));
    expect(lookup(inside)).toEqual(inside.interfaces.map((x) => x.privateIp));
  });

  it("answers curl, one target after another, and shows its errors", () => {
    const n = build();
    const l = made(n);
    const url = `http://${aws.loadBalancerDnsName(l)}/`;
    expect(out(n.t, n.client, `curl ${url}`, 0)).toContain("Hello from web-1");
    expect(out(n.t, n.client, `curl ${url}`, 1)).toContain("Hello from web-2");
    expect(aws.runAwsCommand(n.t, n.client, `curl ${url}`).http).toEqual({ loadBalancerId: l.id, status: 200 });
    const blocked = ok(aws.deleteSecurityGroupRule(n.t, n.web, "inbound", n.fromFront));
    expect(out(blocked, n.client, `curl -v ${url}`)).toContain("< HTTP/1.1 504 Gateway Timeout");
    // web-1 has no way to the internet, so not to the public addresses either.
    expect(out(n.t, n.one, `curl ${url}`)).toContain("timed out");
    expect(aws.exampleCommands(n.t, n.t.instances.find((i) => i.id === n.client)!)).toContain(`curl -v ${url}`);
  });

  it("shows what a web server says about a path, also without a load balancer", () => {
    const n = build();
    n.t = ok(aws.setWebPaths(n.t, n.one, [{ path: "/admin/*", status: 403 }, { path: "/admin/ok", status: 200 }]));
    n.go((t) => aws.addSecurityGroupRule(t, n.web, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { groupId: n.web } }));
    const get1 = (path: string) => out(n.t, n.client, `curl -v http://10.0.11.4${path}`);
    expect(get1("/")).toContain("200 OK");
    expect(get1("/admin/x?y=1")).toContain("403 Forbidden");
    expect(get1("/admin/ok")).toContain("200 OK");
    for (const bad of [{ path: "x", status: 200 }, { path: "/*/x", status: 200 }, { path: "/x", status: 99 }]) expect(code(aws.setWebPaths(n.t, n.one, [bad]))).toBe("InvalidParameterValue");
  });
});

describe("the rest of PacketWalk", () => {
  it("finds load balancers and target groups by name, address and DNS name", () => {
    const n = build();
    const l = made(n);
    for (const q of ["shop", aws.loadBalancerDnsName(l), l.interfaces[1].privateIp]) expect(awsSearch(q, n.t).map((h) => h.to), q).toContain(`#/aws/loadbalancers/${l.id}`);
    expect(awsSearch("web", n.t).map((h) => h.to)).toContain(`#/aws/targetgroups/${n.tg}`);
  });

  it("Reachability Analyzer says that paths through one aren't simulated", () => {
    const n = build();
    const l = made(n);
    expect(aws.analyzeReachability(n.t, { source: n.igw, destination: l.interfaces[0].publicIp!, protocol: "tcp", port: 80 }).status).toBe("not-simulated");
  });

  it("loads a save from before there were load balancers", () => {
    const { loadBalancers: _l, targetGroups: _t, ...old } = build().t;
    expect(aws.normaliseTopology(old)).toMatchObject({ loadBalancers: [], targetGroups: [] });
  });

  it("exports with documented property names, after the gateway attachment", () => {
    const n = build();
    const id = balancer(n);
    const [l] = get(n.t, id).listeners;
    n.go((t) => aws.saveListenerRule(t, id, l.id, { priority: 5, hosts: ["*.example.com"], paths: ["/api/*"], action: fixed("503", 'Back "soon" ${x}') }));
    n.t = ok(aws.terminateInstance(n.t, n.two));
    // From the pages listed at the top of cloudformation.ts, December 2026.
    const known: Record<string, string> = {
      LoadBalancer: "Name Type Scheme Subnets SecurityGroups Tags", Listener: "LoadBalancerArn Port Protocol DefaultActions", ListenerRule: "ListenerArn Priority Actions Conditions",
      TargetGroup: "Name VpcId TargetType Protocol Port HealthCheckProtocol HealthCheckPath HealthCheckPort HealthCheckIntervalSeconds HealthCheckTimeoutSeconds HealthyThresholdCount UnhealthyThresholdCount Matcher Targets Tags",
    };
    const text = aws.toCloudFormation(n.t);
    survives(n.t);
    const { Resources: r } = yamlToJs(parseYaml(text)) as { Resources: Record<string, any> };
    for (const [type, names] of Object.entries(known)) {
      const [one] = Object.values(r).filter((x) => x.Type === `AWS::ElasticLoadBalancingV2::${type}`);
      expect(names.split(" "), type).toEqual(expect.arrayContaining(Object.keys(one.Properties)));
    }
    expect(r.LoadBalancerShop.DependsOn).toBe(Object.keys(r).find((k) => r[k].Type === "AWS::EC2::VPCGatewayAttachment"));
    expect(r.TargetGroupWeb.Properties.Targets).toEqual([{ Id: { Ref: "InstanceWeb1" }, Port: "80" }]);
    expect(text).toContain("# Left out: 1 target of the target group web");
    const tf = aws.toTerraform(n.t);
    expect(() => parseHcl(tf)).not.toThrow();
    for (const part of ['resource "aws_lb" "shop"', 'resource "aws_lb_listener" "shop_80"', 'resource "aws_lb_listener_rule" "shop_80_rule_5"', 'resource "aws_lb_target_group_attachment" "web_web_1_80"', 'message_body = "Back \\"soon\\" $${x}"']) expect(tf).toContain(part);
  });
});
