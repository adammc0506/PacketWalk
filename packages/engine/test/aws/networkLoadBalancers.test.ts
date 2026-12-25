import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";
const BROWSER = "198.51.100.10";

/**
 * Public subnets and private ones with a server in zones a and b (web-1, web-2), and "client" with a public address in public a. The servers listen on TCP 8080 and UDP 53. "front" lets in TCP 80 and UDP 53 from anywhere, "web" lets in TCP 8080 and UDP 53 from the group "front".
 */
function build() {
  const b = { t: aws.emptyTopology(), go(f: (t: aws.AwsTopology) => aws.Result): string { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  const vpc = b.go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const subnet = (name: string, n: number, z: string) => b.go((t) => aws.createSubnet(t, { vpcId: vpc, name, cidr: `10.0.${n}.0/24`, az: `eu-west-2${z}` }));
  const [a, z, pa, pb] = [subnet("public-a", 1, "a"), subnet("public-b", 2, "b"), subnet("private-a", 11, "a"), subnet("private-b", 12, "b")];
  const igw = b.go((t) => aws.createInternetGateway(t));
  b.go((t) => aws.attachInternetGateway(t, igw, vpc));
  const table = b.go((t) => aws.createRouteTable(t, { vpcId: vpc, name: "public" }));
  b.go((t) => aws.createRoute(t, table, { destination: ALL, gatewayId: igw }));
  for (const s of [a, z]) b.go((t) => aws.associateRouteTable(t, s, table));
  const group = (name: string) => b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name, description: name }));
  const front = group("front"), web = group("web"), clients = group("clients");
  const allow = (id: string, protocol: string, port: number, peer: aws.RulePeer) => b.go((t) => aws.addSecurityGroupRule(t, id, "inbound", { protocol, from: port, to: port, peer }));
  allow(front, "tcp", 80, { cidr: ALL });
  allow(front, "udp", 53, { cidr: ALL });
  const fromFront = allow(web, "tcp", 8080, { groupId: front });
  allow(web, "udp", 53, { groupId: front });
  const listening: aws.ListeningPort[] = [{ protocol: "tcp", port: 8080 }, { protocol: "udp", port: 53 }];
  const run = (name: string, subnetId: string, groups: string[], associatePublicIp = false) => b.go((t) => aws.runInstance(t, { name, subnetId, securityGroupIds: groups, associatePublicIp, listening }));
  const one = run("web-1", pa, [web]), two = run("web-2", pb, [web]), client = run("client", a, [clients], true);
  const tg = b.go((t) => aws.createTargetGroup(t, { name: "web", vpcId: vpc, port: 8080, protocol: "TCP" }));
  b.go((t) => aws.registerTargets(t, tg, [{ id: one }, { id: two }]));
  return Object.assign(b, { vpc, a, z, pa, pb, igw, table, front, web, clients, fromFront, allow, one, two, client, tg });
}
type Net = ReturnType<typeof build>;
const input = (n: Net, more: Partial<aws.LoadBalancerInput> = {}): aws.LoadBalancerInput => ({ type: "network", name: "edge", vpcId: n.vpc, subnetIds: [n.a, n.z], securityGroupIds: [n.front], listener: { port: 80, targetGroupId: n.tg }, ...more });
const balancer = (n: Net, more?: Partial<aws.LoadBalancerInput>) => n.go((t) => aws.createLoadBalancer(t, input(n, more)));
const get = (t: aws.AwsTopology, id: string) => t.loadBalancers.find((l) => l.id === id)!;
const connect = (t: aws.AwsTopology, id: string, { source = aws.INTERNET, protocol = "tcp", port = 80, zone, flow }: { source?: string; protocol?: "tcp" | "udp"; port?: number; zone?: string; flow?: number } = {}) => aws.connectToLoadBalancer(t, get(t, id), { source, protocol, port, zone, flow }).trace;
const attributes = (n: Net, x: aws.TargetGroupAttributes, id = n.tg) => { n.t = ok(aws.setTargetGroupAttributes(n.t, id, x)); };
const health = (n: Net, k = 0) => aws.targetHealth(n.t, n.t.targetGroups[k]).map((h) => [h.state, h.reason]);
const last = (tr: aws.AwsTrace) => tr.steps.at(-1)!;

// https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-limits.html
describe("the quotas on targets", () => {
  /** `count` different ports of one address, web-1's (zone a) unless told otherwise. */
  const many = (n: Net, count: number, ip = n.t.instances.find((i) => i.id === n.one)!.networkInterface.privateIp, from = 10_000) => Array.from({ length: count }, (_, i) => ({ id: ip, port: from + i }));
  const setup = () => {
    const n = build();
    const tg = n.go((t) => aws.createTargetGroup(t, { name: "many", vpcId: n.vpc, port: 8080, protocol: "TCP", targetType: "ip" }));
    const id = balancer(n, { listener: { port: 80, targetGroupId: tg } });
    const other = n.t.instances.find((i) => i.id === n.two)!.networkInterface.privateIp;
    return { n, tg, id, other };
  };
  it("are 500 in one zone, and more over several zones", () => {
    const { n, tg, other } = setup();
    n.go((t) => aws.registerTargets(t, tg, many(n, 500)));
    expect(aws.registerTargets(n.t, tg, many(n, 1, undefined, 20_000)).error).toMatchObject({ code: "TooManyTargets", message: expect.stringContaining("Availability Zone") });
    n.go((t) => aws.registerTargets(t, tg, many(n, 100, other)));
    expect(n.t.targetGroups.find((g) => g.id === tg)!.targets).toHaveLength(600);
    expect(aws.validate(n.t)).toEqual([]);
  });
  it("are 500 in all with cross-zone load balancing on", () => {
    const { n, tg, id, other } = setup();
    n.go((t) => aws.registerTargets(t, tg, [...many(n, 300), ...many(n, 201, other)]));
    expect(code(aws.setLoadBalancerCrossZone(n.t, id, true))).toBe("TooManyTargets");
    n.go((t) => aws.deregisterTarget(t, tg, { id: other, port: 10_000 }));
    n.go((t) => aws.setLoadBalancerCrossZone(t, id, true));
    expect(code(aws.registerTargets(n.t, tg, many(n, 1, undefined, 20_000)))).toBe("TooManyTargets");
    n.go((t) => aws.setLoadBalancerCrossZone(t, id, false));
    n.go((t) => aws.registerTargets(t, tg, many(n, 1, undefined, 20_000)));
  });
});

describe("making a Network Load Balancer", () => {
  it("needs one zone, and has its own DNS name and ARN", () => {
    const n = build();
    const id = balancer(n, { subnetIds: [n.a] });
    const l = get(n.t, id);
    expect(l).toMatchObject({ type: "network", interfaces: [{ subnetId: n.a }] });
    expect(aws.loadBalancerDnsName(l)).toBe(`edge-${id}.elb.eu-west-2.amazonaws.com`);
    expect(aws.loadBalancerArn(l)).toContain(`loadbalancer/net/edge/${id}`);
    expect(aws.validate(n.t)).toEqual([]);
    expect(code(aws.createLoadBalancer(n.t, input(n, { name: "x", listener: undefined, subnetIds: [] })))).toBe("InvalidConfigurationRequest");
    expect(code(aws.createLoadBalancer(n.t, input(n, { name: "x", listener: undefined, subnetIds: [n.a, n.pa] })))).toBe("InvalidConfigurationRequest");
    expect(code(aws.createLoadBalancer(n.t, input(n, { name: "x", listener: undefined, type: "application", subnetIds: [n.a] })))).toBe("InvalidConfigurationRequest");
  });

  it("keeps an Elastic IP address on each node, which nothing else can take", () => {
    const n = build();
    const eip = n.go((t) => aws.allocateAddress(t)), other = n.go((t) => aws.allocateAddress(t));
    const make = (more: Partial<aws.LoadBalancerInput>) => code(aws.createLoadBalancer(n.t, input(n, more)));
    expect(make({ allocationIds: { [n.a]: "eipalloc-0" } })).toBe("AllocationIdNotFound");
    expect(make({ allocationIds: { [n.a]: eip }, scheme: "internal" })).toBe("InvalidConfigurationRequest");
    expect(make({ allocationIds: { [n.a]: eip, [n.z]: eip } })).toBe("ResourceInUse");
    expect(make({ allocationIds: { [n.a]: eip }, type: "application", listener: undefined })).toBe("InvalidConfigurationRequest");
    const id = balancer(n, { allocationIds: { [n.a]: eip } });
    const address = () => n.t.elasticIps.find((e) => e.id === eip)!;
    expect(get(n.t, id).interfaces[0].publicIp).toBe(address().publicIp);
    expect(address().loadBalancerId).toBe(id);
    expect(aws.validate(n.t)).toEqual([]);
    expect(code(aws.associateAddress(n.t, eip, n.client))).toBe("Resource.AlreadyAssociated");
    expect(code(aws.disassociateAddress(n.t, eip))).toBe("OperationNotPermitted");
    expect(code(aws.releaseAddress(n.t, eip))).toBe("InvalidIPAddress.InUse");
    expect(code(aws.createNatGateway(n.t, { subnetId: n.a, allocationId: eip }))).toBe("Resource.AlreadyAssociated");
    expect(connect(n.t, id).ok).toBe(true);
    // A zone enabled later can have one too, and gives it back when it's disabled.
    const small = balancer(n, { name: "small", subnetIds: [n.a], listener: undefined });
    const grown = ok(aws.setLoadBalancerSubnets(n.t, small, [n.a, n.z], { allocationIds: { [n.z]: other } }));
    expect(grown.elasticIps.find((e) => e.id === other)!.loadBalancerId).toBe(small);
    expect(aws.validate(grown)).toEqual([]);
    expect(ok(aws.setLoadBalancerSubnets(grown, small, [n.a])).elasticIps.find((e) => e.id === other)!.loadBalancerId).toBeUndefined();
    n.t = ok(aws.deleteLoadBalancer(n.t, id));
    expect(address().loadBalancerId).toBeUndefined();
    expect(code(aws.releaseAddress(n.t, eip))).toBeUndefined();
  });

  it("can be given private addresses when it's internal", () => {
    const n = build();
    const make = (ip: string, scheme: aws.LoadBalancer["scheme"] = "internal") => aws.createLoadBalancer(n.t, input(n, { scheme, privateIps: { [n.a]: ip } }));
    expect(ok(make("10.0.1.50")).loadBalancers[0].interfaces[0].privateIp).toBe("10.0.1.50");
    expect(code(make("10.0.1.4"))).toBe("InvalidIPAddress.InUse");
    expect(code(make("10.0.2.50"))).toBe("InvalidParameterValue");
    expect(code(make("10.0.1.50", "internet-facing"))).toBe("InvalidConfigurationRequest");
  });

  it("gets security groups at creation or never, and keeps at least one", () => {
    const n = build();
    const bare = balancer(n, { securityGroupIds: [], listener: undefined });
    expect(get(n.t, bare).securityGroupIds).toEqual([]);
    expect(aws.validate(n.t)).toEqual([]);
    expect(code(aws.setLoadBalancerSecurityGroups(n.t, bare, [n.front]))).toBe("InvalidConfigurationRequest");
    const id = balancer(n, { name: "with", securityGroupIds: undefined, listener: undefined });
    expect(get(n.t, id).securityGroupIds).toEqual([n.t.securityGroups[0].id]);
    expect(code(aws.setLoadBalancerSecurityGroups(n.t, id, [n.front]))).toBeUndefined();
    expect(code(aws.setLoadBalancerSecurityGroups(n.t, id, []))).toBeDefined();
  });

  it("changes a zone's subnet in two steps", () => {
    const n = build();
    const id = balancer(n);
    expect(code(aws.setLoadBalancerSubnets(n.t, id, [n.pa, n.z]))).toBe("InvalidConfigurationRequest");
    const t = ok(aws.setLoadBalancerSubnets(n.t, id, [n.z]));
    expect(code(aws.setLoadBalancerSubnets(t, id, [n.z, n.pa]))).toBeUndefined();
  });
});

describe("its listeners and target groups", () => {
  it("only go together as in the guide's table", () => {
    const n = build();
    const id = balancer(n, { listener: undefined });
    const protocols: aws.TargetGroup["protocol"][] = ["HTTP", "TCP", "UDP", "TCP_UDP"];
    const groups = protocols.map((protocol) => n.go((t) => aws.createTargetGroup(t, { name: protocol.replace("_", "-"), vpcId: n.vpc, port: 53, protocol })));
    const takes = (protocol: aws.Listener["protocol"]) => protocols.filter((_, k) => !aws.createListener(n.t, id, { port: 53, protocol, action: { type: "forward", targetGroupId: groups[k] } }).error);
    expect(takes("TCP")).toEqual(["TCP", "TCP_UDP"]);
    expect(takes("UDP")).toEqual(["UDP", "TCP_UDP"]);
    expect(takes("TCP_UDP")).toEqual(["TCP_UDP"]);
    expect(code(aws.createListener(n.t, id, { port: 53, protocol: "UDP", action: { type: "forward", targetGroupId: groups[1] } }))).toBe("IncompatibleProtocols");
    expect(code(aws.createListener(n.t, id, { port: 53, protocol: "HTTP", action: { type: "forward", targetGroupId: groups[0] } }))).toBe("UnsupportedProtocol");
    expect(code(aws.createListener(n.t, id, { port: 53, action: { type: "fixed-response", statusCode: "200", contentType: "text/plain", messageBody: "" } }))).toBe("InvalidLoadBalancerAction");
    // One listener per port, also for another protocol.
    n.go((t) => aws.createListener(t, id, { port: 53, protocol: "TCP", action: { type: "forward", targetGroupId: groups[1] } }));
    expect(code(aws.createListener(n.t, id, { port: 53, protocol: "UDP", action: { type: "forward", targetGroupId: groups[2] } }))).toBe("DuplicateListener");
    expect(code(aws.saveListenerRule(n.t, id, get(n.t, id).listeners[0].id, { priority: 1, hosts: [], paths: ["/x"], action: { type: "forward", targetGroupId: groups[1] } }))).toBe("InvalidConfigurationRequest");
    // An Application Load Balancer takes none of them.
    const alb = n.go((t) => aws.createLoadBalancer(t, { name: "alb", vpcId: n.vpc, subnetIds: [n.a, n.z] }));
    expect(code(aws.createListener(n.t, alb, { port: 80, action: { type: "forward", targetGroupId: groups[1] } }))).toBeDefined();
    expect(code(aws.createListener(n.t, alb, { port: 80, protocol: "TCP", action: { type: "forward", targetGroupId: groups[1] } }))).toBe("UnsupportedProtocol");
  });

  it("have the documented health check defaults and ranges", () => {
    const n = build();
    expect(n.t.targetGroups[0].healthCheck).toMatchObject({ protocol: "TCP", timeout: 10, interval: 30, healthyThreshold: 5, unhealthyThreshold: 2 });
    expect(aws.networkHealthCheck("HTTP")).toMatchObject({ path: "/", matcher: "200-399", timeout: 6 });
    expect(code(aws.setHealthCheck(n.t, n.tg, { ...aws.networkHealthCheck("HTTP"), matcher: "200-599" }))).toBeUndefined();
    expect(code(aws.setHealthCheck(n.t, n.tg, { ...aws.networkHealthCheck("HTTP"), matcher: "600" }))).toBe("ValidationError");
    const http = n.go((t) => aws.createTargetGroup(t, { name: "http", vpcId: n.vpc, port: 80 }));
    expect(code(aws.setHealthCheck(n.t, http, { ...aws.DEFAULT_HEALTH_CHECK, matcher: "200-599" }))).toBe("ValidationError");
    expect(code(aws.setHealthCheck(n.t, http, aws.networkHealthCheck()))).toBe("InvalidConfigurationRequest");
  });

  it("preserve the client's address by default, except with addresses over TCP", () => {
    const n = build();
    const keeps = (targetType: aws.TargetGroup["targetType"], protocol: aws.TargetGroup["protocol"]) => { const r = aws.createTargetGroup(n.t, { name: "g", vpcId: n.vpc, port: 53, targetType, protocol }); return aws.preservesClientIp(ok(r).targetGroups.at(-1)!); };
    expect([keeps("instance", "TCP"), keeps("instance", "UDP"), keeps("ip", "UDP"), keeps("ip", "TCP_UDP"), keeps("ip", "TCP"), keeps("instance", "HTTP")]).toEqual([true, true, true, true, false, false]);
    for (const protocol of ["UDP", "TCP_UDP", "HTTP"] as const) {
      const t = ok(aws.createTargetGroup(n.t, { name: "g", vpcId: n.vpc, port: 53, protocol }));
      expect(code(aws.setTargetGroupAttributes(t, t.targetGroups.at(-1)!.id, { preserveClientIp: false })), protocol).toBe("InvalidConfigurationRequest");
    }
  });

  it("are checked over TCP or HTTP, with one reason for every failure", () => {
    const n = build();
    balancer(n);
    expect(health(n)).toEqual([["healthy", undefined], ["healthy", undefined]]);
    // A TCP check doesn't care what the web server says, an HTTP one does.
    n.t = ok(aws.setWebPaths(n.t, n.one, [{ path: "/", status: 500 }]));
    expect(health(n)[0]).toEqual(["healthy", undefined]);
    n.t = ok(aws.setHealthCheck(n.t, n.tg, aws.networkHealthCheck("HTTP")));
    expect(health(n)).toEqual([["unhealthy", "Target.FailedHealthChecks"], ["healthy", undefined]]);
    n.t = ok(aws.setHealthCheck(n.t, n.tg, { ...aws.networkHealthCheck("HTTP"), matcher: "200-599" }));
    expect(health(n)[0]).toEqual(["healthy", undefined]);
    n.t = ok(aws.setListening(n.t, n.one, []));
    n.t = ok(aws.deleteSecurityGroupRule(n.t, n.web, "inbound", n.fromFront));
    expect(health(n)).toEqual([["unhealthy", "Target.FailedHealthChecks"], ["unhealthy", "Target.FailedHealthChecks"]]);
  });

  it("are checked under the load balancer's outbound rules, but not its inbound ones", () => {
    const n = build();
    balancer(n);
    const front = n.t.securityGroups.find((g) => g.id === n.front)!;
    const shut = (d: aws.Direction) => aws.targetHealth(front[d].reduce((t, r) => ok(aws.deleteSecurityGroupRule(t, n.front, d, r.id)), n.t), n.t.targetGroups[0])[0].state;
    expect(shut("inbound")).toBe("healthy");
    expect(shut("outbound")).toBe("unhealthy");
  });
});

describe("a target's security group", () => {
  /** Without groups of its own, the load balancer can't be named in the targets' rules: "add a rule that accepts traffic from the IP addresses of approved clients" or "from the load balancer private IP addresses" (target-group-register-targets.html). */
  const bare = () => {
    const n = build();
    const id = balancer(n, { securityGroupIds: [] });
    n.t = ok(aws.deleteSecurityGroupRule(n.t, n.web, "inbound", n.fromFront));
    return { n, id };
  };

  it("sees the client with client IP preservation on: a rule for the nodes only makes it healthy", () => {
    const { n, id } = bare();
    n.allow(n.web, "tcp", 8080, { cidr: "10.0.0.0/16" });
    expect(health(n)[0][0]).toBe("healthy");
    expect(last(connect(n.t, id))).toMatchObject({ kind: "security-group", verdict: "fail" });
    n.allow(n.web, "tcp", 8080, { cidr: `${BROWSER}/32` });
    const through = connect(n.t, id);
    expect(through).toMatchObject({ ok: true, delivered: { instanceId: n.one, sourceIp: BROWSER }, forwarded: { id, ip: "10.0.11.4", port: 8080 } });
    expect(through.path).toEqual([aws.INTERNET, n.igw, get(n.t, id).interfaces[0].id, n.one]);
  });

  it("sees the load balancer with preservation off: the same rule is enough", () => {
    const { n, id } = bare();
    n.allow(n.web, "tcp", 8080, { cidr: "10.0.0.0/16" });
    attributes(n, { preserveClientIp: false });
    expect(connect(n.t, id)).toMatchObject({ ok: true, delivered: { sourceIp: get(n.t, id).interfaces[0].privateIp } });
    // Back to the default.
    attributes(n, {});
    expect(connect(n.t, id).ok).toBe(false);
  });

  it("can name the load balancer's group, whatever address it sees", () => {
    const n = build();
    const id = balancer(n);
    expect(connect(n.t, id)).toMatchObject({ ok: true, delivered: { sourceIp: BROWSER } });
    attributes(n, { preserveClientIp: false });
    expect(connect(n.t, id)).toMatchObject({ ok: true, delivered: { sourceIp: get(n.t, id).interfaces[0].privateIp } });
  });
});

describe("cross-zone load balancing", () => {
  const zoneB = "eu-west-2b";
  it("is off by default, so a node only uses its own zone", () => {
    const n = build();
    const id = balancer(n);
    for (const flow of [0, 1, 2]) {
      expect(connect(n.t, id, { flow }).delivered!.instanceId).toBe(n.one);
      expect(connect(n.t, id, { flow, zone: zoneB }).delivered!.instanceId).toBe(n.two);
    }
    n.t = ok(aws.setLoadBalancerCrossZone(n.t, id, true));
    expect([0, 1, 2].map((flow) => connect(n.t, id, { flow }).delivered!.instanceId)).toEqual([n.one, n.two, n.one]);
    // The target group's setting wins, both ways.
    attributes(n, { crossZone: false });
    expect(connect(n.t, id, { flow: 1 }).delivered!.instanceId).toBe(n.one);
    n.t = ok(aws.setLoadBalancerCrossZone(n.t, id, false));
    attributes(n, { crossZone: true });
    expect(connect(n.t, id, { flow: 1 }).delivered!.instanceId).toBe(n.two);
  });

  it("a zone without a healthy target leaves DNS, and its node fails open", () => {
    const n = build();
    const id = balancer(n);
    const [a, b] = get(n.t, id).interfaces;
    const names = (prefix = "") => aws.runAwsCommand(n.t, n.client, `nslookup ${prefix}${aws.loadBalancerDnsName(get(n.t, id))}`);
    expect(names().lookup!.addresses).toEqual([a.publicIp, b.publicIp]);
    expect(names("eu-west-2b.").lookup!.addresses).toEqual([b.publicIp]);
    n.t = ok(aws.setHealthCheck(n.t, n.tg, aws.networkHealthCheck("HTTP")));
    n.t = ok(aws.setWebPaths(n.t, n.two, [{ path: "/", status: 500 }]));
    expect(names().lookup!.addresses).toEqual([a.publicIp]);
    expect(names().lines.join()).toContain("eu-west-2b, left out");
    expect(names("eu-west-2b.").lookup!.addresses).toEqual([]);
    // "When new connections are sent explicitly to Availability Zone B, the load balancer distributes traffic to all targets in Availability Zone B, including the unhealthy targets."
    expect(connect(n.t, id, { zone: zoneB })).toMatchObject({ ok: true, delivered: { instanceId: n.two } });
    // On: the healthy one serves both zones, and both are back in DNS.
    n.t = ok(aws.setLoadBalancerCrossZone(n.t, id, true));
    expect(names().lookup!.addresses).toHaveLength(2);
    for (const flow of [0, 1]) expect(connect(n.t, id, { zone: zoneB, flow }).delivered!.instanceId).toBe(n.one);
    // Every zone unhealthy: all addresses again.
    n.t = ok(aws.setLoadBalancerCrossZone(n.t, id, false));
    n.t = ok(aws.setWebPaths(n.t, n.one, [{ path: "/", status: 500 }]));
    expect(names().lookup!.addresses).toHaveLength(2);
  });

  it("a zone without any target sends nothing on, and is warned about", () => {
    const n = build();
    const id = balancer(n);
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id))).toEqual([]);
    n.t = ok(aws.deregisterTarget(n.t, n.tg, { id: n.two, port: 8080 }));
    expect(aws.nodesInDns(n.t, get(n.t, id))).toHaveLength(1);
    expect(last(connect(n.t, id, { zone: zoneB }))).toMatchObject({ kind: "load-balancer", verdict: "fail" });
    expect(connect(n.t, id).ok).toBe(true);
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id)).join()).toMatch(/off for web, and it has no targets in eu-west-2b/);
    n.t = ok(aws.setLoadBalancerCrossZone(n.t, id, true));
    expect(connect(n.t, id, { zone: zoneB }).ok).toBe(true);
    expect(aws.loadBalancerWarnings(n.t, get(n.t, id))).toEqual([]);
  });

  it("can be off for an Application Load Balancer's target group, where an empty zone gives 503 and stays in DNS", () => {
    const n = build();
    const web = n.go((t) => aws.createTargetGroup(t, { name: "http", vpcId: n.vpc, port: 8080 }));
    n.go((t) => aws.registerTargets(t, web, [{ id: n.one }]));
    const id = balancer(n, { type: "application", name: "alb", listener: { port: 80, targetGroupId: web } });
    const status = (zone: string) => aws.requestToLoadBalancer(n.t, get(n.t, id), { source: aws.INTERNET, port: 80, zone, host: "x.example.com", uri: "/" }).answer!.status;
    expect([status("eu-west-2a"), status(zoneB)]).toEqual([200, 200]);
    attributes(n, { crossZone: false }, web);
    expect([status("eu-west-2a"), status(zoneB)]).toEqual([200, 503]);
    expect(aws.nodesInDns(n.t, get(n.t, id))).toHaveLength(2);
    // With a target there that's unhealthy, the zone does leave DNS.
    n.go((t) => aws.registerTargets(t, web, [{ id: n.two }]));
    n.t = ok(aws.setWebPaths(n.t, n.two, [{ path: "/", status: 500 }]));
    expect(aws.nodesInDns(n.t, get(n.t, id))).toHaveLength(1);
    expect(code(aws.setLoadBalancerCrossZone(n.t, id, false))).toBe("InvalidConfigurationRequest");
    // An address outside the VPC is in no zone.
    const ips = n.go((t) => aws.createTargetGroup(t, { name: "ips", vpcId: n.vpc, port: 80, targetType: "ip" }));
    n.go((t) => aws.registerTargets(t, ips, [{ id: "10.7.1.4" }]));
    expect(code(aws.setTargetGroupAttributes(n.t, ips, { crossZone: false }))).toBe("InvalidConfigurationRequest");
  });
});

describe("connections through a Network Load Balancer", () => {
  it("end at the target: a refusal and a page both come from there", () => {
    const n = build();
    const id = balancer(n);
    const url = `http://${aws.loadBalancerDnsName(get(n.t, id))}/`;
    const curl = aws.runAwsCommand(n.t, n.client, `curl ${url}`);
    expect(curl.lines.join("\n")).toMatch(/Hello from web-1[^]*edge passed the connection on to web-1/);
    expect(curl.http).toEqual({ loadBalancerId: id, status: 200 });
    expect(aws.exampleCommands(n.t, n.t.instances.find((i) => i.id === n.client)!)).toContain(`curl -v ${url}`);
    // With web-1 down its zone leaves DNS, so a client that asks again gets the other node.
    n.t = ok(aws.setListening(n.t, n.one, []));
    expect(connect(n.t, id, { zone: "eu-west-2a" }).symptom).toBe("refused");
    expect(aws.runAwsCommand(n.t, n.client, `curl ${url}`).lines.join()).toContain("Hello from web-2");
    // With both down it's a refused connection, where an Application Load Balancer would answer 502.
    n.t = ok(aws.setListening(n.t, n.two, []));
    expect(aws.runAwsCommand(n.t, n.client, `curl ${url}`).lines.join()).toContain("Connection refused");
  });

  it("UDP goes only to a UDP or TCP_UDP listener", () => {
    const n = build();
    const dns = n.go((t) => aws.createTargetGroup(t, { name: "dns", vpcId: n.vpc, port: 53, protocol: "UDP", healthCheck: { port: 8080 } }));
    n.go((t) => aws.registerTargets(t, dns, [{ id: n.one }, { id: n.two }]));
    const id = balancer(n, { listener: { port: 53, protocol: "UDP", targetGroupId: dns } });
    expect(health(n, 1)[0]).toEqual(["healthy", undefined]);
    expect(connect(n.t, id, { protocol: "udp", port: 53 })).toMatchObject({ ok: true, delivered: { sourceIp: BROWSER } });
    n.allow(n.front, "tcp", 53, { cidr: ALL });
    expect(last(connect(n.t, id, { port: 53 }))).toMatchObject({ kind: "load-balancer", verdict: "fail" });
    // Nothing speaks TCP on port 53, so the default check fails, and traffic still goes there: it fails open.
    n.t = ok(aws.setHealthCheck(n.t, dns, aws.networkHealthCheck()));
    expect(health(n, 1)[0][0]).toBe("unhealthy");
    expect(connect(n.t, id, { protocol: "udp", port: 53 }).ok).toBe(true);
  });

  it("doesn't answer ping, even when its security group lets it in", () => {
    const n = build();
    const id = balancer(n);
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "icmp", from: -1, to: -1, peer: { cidr: ALL } }));
    expect(last(aws.walk(n.t, { source: aws.INTERNET, destinationIp: get(n.t, id).interfaces[0].publicIp!, protocol: "icmp" }))).toMatchObject({ kind: "load-balancer", verdict: "fail" });
  });

  it("can't come back to the instance they started from, unless preservation is off", () => {
    const n = build();
    const id = balancer(n, { scheme: "internal", subnetIds: [n.pa, n.pb] });
    expect(connect(n.t, id, { source: n.two }).ok).toBe(true);
    expect(connect(n.t, id, { source: n.one })).toMatchObject({ ok: false, symptom: "timeout" });
    attributes(n, { preserveClientIp: false });
    expect(connect(n.t, id, { source: n.one }).ok).toBe(true);
  });

  it("follow the guide's network ACL tables, with preservation on and off", () => {
    for (const keeps of [true, false]) {
      const n = build();
      const id = balancer(n);
      if (!keeps) attributes(n, { preserveClientIp: false });
      const acl = (subnets: string[], rules: [aws.Direction, string, number, number][]) => {
        const made = n.go((t) => aws.createNetworkAcl(t, { vpcId: n.vpc }));
        for (const s of subnets) n.go((t) => aws.associateNetworkAcl(t, s, made));
        rules.forEach(([direction, cidr, from, to], k) => n.go((t) => aws.addNetworkAclEntry(t, made, direction, { number: 100 + k, protocol: "tcp", from, to, cidr, action: "allow" })));
        return made;
      };
      const VPC = "10.0.0.0/16", client = `${BROWSER}/32`, from = keeps ? client : VPC;
      const targets = acl([n.pa, n.pb], [["inbound", from, 8080, 8080], ["inbound", VPC, 8080, 8080], ["outbound", from, 1024, 65535], ["outbound", VPC, 1024, 65535]]);
      acl([n.a, n.z], [["inbound", client, 80, 80], ["inbound", VPC, 1024, 65535], ["outbound", client, 1024, 65535], ["outbound", VPC, 8080, 8080]]);
      expect(health(n)[0][0]).toBe("healthy");
      expect(connect(n.t, id).ok, String(keeps)).toBe(true);
      // Without the rule for the client's own address only the health checks still work when it's preserved.
      const bare = ok(aws.deleteNetworkAclEntry(n.t, targets, "outbound", 102));
      expect(aws.targetHealth(bare, bare.targetGroups[0])[0].state).toBe("healthy");
      expect(connect(bare, id).ok).toBe(!keeps);
    }
  });

  it("reach a target in a peered VPC, but not through a transit gateway with preservation on", () => {
    const n = build();
    const far = n.go((t) => aws.createVpc(t, { name: "far", cidr: "10.7.0.0/16" }));
    const s = n.go((t) => aws.createSubnet(t, { vpcId: far, cidr: "10.7.1.0/24", az: "eu-west-2a" }));
    const g = n.go((t) => aws.createSecurityGroup(t, { vpcId: far, name: "far", description: "far" }));
    n.allow(g, "tcp", 8080, { cidr: ALL });
    n.go((t) => aws.runInstance(t, { name: "far-1", subnetId: s, securityGroupIds: [g], listening: [{ protocol: "tcp", port: 8080 }] }));
    const ips = n.go((t) => aws.createTargetGroup(t, { name: "ips", vpcId: n.vpc, port: 8080, targetType: "ip", protocol: "TCP" }));
    n.go((t) => aws.registerTargets(t, ips, [{ id: "10.7.1.4" }]));
    const id = balancer(n, { listener: { port: 80, targetGroupId: ips } });
    const main = n.t.vpcs[1].mainRouteTableId;
    const before = n.t;
    const pcx = n.go((t) => aws.createPeeringConnection(t, { vpcId: n.vpc, peerVpcId: far }));
    n.go((t) => aws.acceptPeeringConnection(t, pcx));
    n.go((t) => aws.createRoute(t, n.table, { destination: "10.7.0.0/16", vpcPeeringConnectionId: pcx }));
    n.go((t) => aws.createRoute(t, main, { destination: "10.0.0.0/16", vpcPeeringConnectionId: pcx }));
    expect(connect(n.t, id)).toMatchObject({ ok: true, delivered: { sourceIp: get(n.t, id).interfaces[0].privateIp } });
    attributes(n, { preserveClientIp: true }, ips);
    expect(connect(n.t, id)).toMatchObject({ ok: true, delivered: { sourceIp: BROWSER } });
    // Not in either zone, so every node uses it.
    expect(connect(n.t, id, { zone: "eu-west-2b" }).ok).toBe(true);

    n.t = before;
    const tgw = n.go((t) => aws.createTransitGateway(t, {}));
    n.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: n.vpc, subnetIds: [n.a, n.z] }));
    n.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: far, subnetIds: [s] }));
    n.go((t) => aws.createRoute(t, n.table, { destination: "10.7.0.0/16", transitGatewayId: tgw }));
    n.go((t) => aws.createRoute(t, main, { destination: "10.0.0.0/16", transitGatewayId: tgw }));
    expect(connect(n.t, id).ok).toBe(true);
    attributes(n, { preserveClientIp: true }, ips);
    expect(last(connect(n.t, id))).toMatchObject({ kind: "load-balancer", verdict: "fail" });
  });

  it("two load balancers that are each other's targets don't send PacketWalk round in circles", () => {
    const n = build();
    const far = n.go((t) => aws.createVpc(t, { name: "far", cidr: "10.7.0.0/16" }));
    const s = n.go((t) => aws.createSubnet(t, { vpcId: far, cidr: "10.7.1.0/24", az: "eu-west-2a" }));
    const pcx = n.go((t) => aws.createPeeringConnection(t, { vpcId: n.vpc, peerVpcId: far }));
    n.go((t) => aws.acceptPeeringConnection(t, pcx));
    n.go((t) => aws.createRoute(t, n.table, { destination: "10.7.0.0/16", vpcPeeringConnectionId: pcx }));
    n.go((t) => aws.createRoute(t, t.vpcs[1].mainRouteTableId, { destination: "10.0.0.0/16", vpcPeeringConnectionId: pcx }));
    const group = (name: string, vpcId: string) => n.go((t) => aws.createTargetGroup(t, { name, vpcId, port: 80, targetType: "ip", protocol: "TCP" }));
    const here = group("here", n.vpc), there = group("there", far);
    const one = balancer(n, { name: "one", scheme: "internal", subnetIds: [n.a], securityGroupIds: [], listener: { port: 80, targetGroupId: here } });
    const two = balancer(n, { name: "two", scheme: "internal", vpcId: far, subnetIds: [s], securityGroupIds: [], listener: { port: 80, targetGroupId: there } });
    n.go((t) => aws.registerTargets(t, here, [{ id: get(t, two).interfaces[0].privateIp }]));
    n.go((t) => aws.registerTargets(t, there, [{ id: get(t, one).interfaces[0].privateIp }]));
    expect(connect(n.t, one, { source: n.client }).ok).toBe(false);
  });
});

describe("exporting a Network Load Balancer", () => {
  it("writes its addresses and what differs from the defaults", () => {
    const n = build();
    const eip = n.go((t) => aws.allocateAddress(t, { name: "edge-a" }));
    const id = balancer(n, { allocationIds: { [n.a]: eip } });
    n.t = ok(aws.setLoadBalancerCrossZone(n.t, id, true));
    attributes(n, { preserveClientIp: false, crossZone: false });
    const dns = n.go((t) => aws.createTargetGroup(t, { name: "dns", vpcId: n.vpc, port: 53, protocol: "UDP", healthCheck: { ...aws.networkHealthCheck("HTTP"), port: 8080 } }));
    const inside = balancer(n, { name: "inside", scheme: "internal", subnetIds: [n.pa], securityGroupIds: [], privateIps: { [n.pa]: "10.0.11.50" }, listener: { port: 53, protocol: "UDP", targetGroupId: dns } });
    const { Resources: r } = yamlToJs(parseYaml(aws.toCloudFormation(n.t))) as { Resources: Record<string, any> };
    survives(n.t);
    const edge = r.LoadBalancerEdge.Properties;
    expect(edge).toMatchObject({ Type: "network", LoadBalancerAttributes: [{ Key: "load_balancing.cross_zone.enabled", Value: "true" }] });
    expect(edge.Subnets).toBeUndefined();
    expect(edge.SubnetMappings[0].AllocationId).toEqual({ "Fn::GetAtt": ["ElasticIpEdgeA", "AllocationId"] });
    expect(edge.SubnetMappings[1]).not.toHaveProperty("AllocationId");
    expect(r.LoadBalancerInside.Properties.SubnetMappings).toEqual([{ SubnetId: { Ref: "SubnetPrivateA" }, PrivateIPv4Address: "10.0.11.50" }]);
    expect(r.LoadBalancerInside.Properties).not.toHaveProperty("SecurityGroups");
    expect(r.TargetGroupWeb.Properties).toMatchObject({ Protocol: "TCP", HealthCheckProtocol: "TCP", TargetGroupAttributes: [{ Key: "load_balancing.cross_zone.enabled", Value: "false" }, { Key: "preserve_client_ip.enabled", Value: "false" }] });
    for (const key of ["HealthCheckPath", "Matcher"]) { expect(r.TargetGroupWeb.Properties).not.toHaveProperty(key); expect(r.TargetGroupDns.Properties).toHaveProperty(key); }
    expect(r.TargetGroupDns.Properties).not.toHaveProperty("TargetGroupAttributes");
    const tf = aws.toTerraform(n.t);
    expect(() => parseHcl(tf)).not.toThrow();
    for (const part of [/load_balancer_type\s+= "network"/, /enable_cross_zone_load_balancing\s+= true/, /allocation_id\s+= aws_eip\.edge_a\.id/, /private_ipv4_address\s+= "10\.0\.11\.50"/, /preserve_client_ip\s+= "false"/, /load_balancing_cross_zone_enabled\s+= "false"/]) expect(tf).toMatch(part);
    expect(tf).not.toMatch(/(path|matcher|security_groups)\s+= false/);
    expect(get(n.t, inside).interfaces[0].privateIp).toBe("10.0.11.50");
  });
});
