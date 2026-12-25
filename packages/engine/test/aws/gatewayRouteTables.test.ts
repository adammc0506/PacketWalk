import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

const ALL = "0.0.0.0/0";
const CLIENT = "198.51.100.10", HOST = "198.51.100.200";

/**
 * AWS's example with one zone and an internet gateway: https://docs.aws.amazon.com/network-firewall/latest/developerguide/arch-single-zone-igw.html
 * The customer subnet 10.0.2.0/24 sends 0.0.0.0/0 to the endpoint, the firewall subnet 10.0.1.0/28 sends it to the gateway, and the gateway's table (with `edge`) sends 10.0.2.0/24 to the endpoint.
 * `web` in the customer subnet has a public address and a server on 80. A second firewall subnet waits in zone b.
 */
function build(edge = true) {
  const n = { t: aws.emptyTopology(), go: (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(n.t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); n.t = r.topology; return r.id ?? ""; } };
  const vpc = n.go((t) => aws.createVpc(t, { name: "app", cidr: "10.0.0.0/16" }));
  const subnet = (name: string, cidr: string, az = "eu-west-2a") => n.go((t) => aws.createSubnet(t, { vpcId: vpc, name, cidr, az }));
  const fw = subnet("firewall", "10.0.1.0/28"), fwB = subnet("firewall-b", "10.0.1.16/28", "eu-west-2b"), customer = subnet("customer", "10.0.2.0/24"), open = subnet("open", "10.0.3.0/24");
  const igw = n.go((t) => aws.createInternetGateway(t, { name: "igw" }));
  n.go((t) => aws.attachInternetGateway(t, igw, vpc));
  const table = (name: string, subnetId?: string) => { const id = n.go((t) => aws.createRouteTable(t, { vpcId: vpc, name })); if (subnetId) n.go((t) => aws.associateRouteTable(t, subnetId, id)); return id; };
  const tables = { fw: table("firewall", fw), fwB: table("firewall-b", fwB), customer: table("customer", customer), open: table("open", open), edge: table("edge") };
  const group = n.t.securityGroups[0].id;
  n.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
  const launch = (name: string, subnetId: string, privateIp: string) => { const id = n.go((t) => aws.runInstance(t, { name, subnetId, privateIp, listening: [{ protocol: "tcp", port: 80 }] })); const e = n.go((t) => aws.allocateAddress(t)); n.go((t) => aws.associateAddress(t, e, id)); return id; };
  const web = launch("web", customer, "10.0.2.10"), other = launch("other", open, "10.0.3.10");
  const policy = n.go((t) => aws.createFirewallPolicy(t, { name: "policy", ruleOrder: "DEFAULT_ACTION_ORDER", statelessDefaultAction: "forward" }));
  const firewall = n.go((t) => aws.createFirewall(t, { name: "inspect", vpcId: vpc, subnetIds: [fw, fwB], policyId: policy }));
  const [endpoint, endpointB] = n.t.networkFirewalls[0].interfaces.map((x) => x.endpointId);
  const route = (tableId: string, destination: string, to: aws.TargetInput) => n.go((t) => aws.createRoute(t, tableId, { destination, ...to }));
  route(tables.customer, ALL, { vpcEndpointId: endpoint });
  for (const x of [tables.fw, tables.fwB, tables.open]) route(x, ALL, { gatewayId: igw });
  route(tables.edge, "10.0.2.0/24", { vpcEndpointId: endpoint });
  if (edge) n.go((t) => aws.associateGatewayRouteTable(t, igw, tables.edge));
  const ip = (id: string) => aws.publicIpOf(n.t, n.t.instances.find((i) => i.id === id)!)!;
  const out = (source = web, destinationIp = HOST) => aws.walk(n.t, { source, destinationIp, protocol: "tcp", port: 80 });
  const enter = (to = web) => aws.walk(n.t, { source: aws.INTERNET, destinationIp: ip(to), protocol: "tcp", port: 80 });
  const rules = (...list: Partial<aws.StatefulRule>[]) => {
    const id = n.go((t) => aws.createFirewallRuleGroup(t, { name: `group-${n.t.firewallRuleGroups.length}`, type: "STATEFUL", ruleOrder: "DEFAULT_ACTION_ORDER", capacity: 100 }));
    for (const r of list) n.go((t) => aws.saveStatefulRule(t, id, { action: "DROP", protocol: "TCP", source: "ANY", sourcePort: "ANY", direction: "FORWARD", destination: "ANY", destinationPort: "ANY", ...r }));
    n.go((t) => aws.addRuleGroupToPolicy(t, policy, id));
  };
  return Object.assign(n, { vpc, fw, fwB, customer, open, igw, tables, web, other, policy, firewall, endpoint, endpointB, route, ip, out, enter, rules });
}
type Net = ReturnType<typeof build>;
const refusal = (n: Net, f: (t: aws.AwsTopology) => aws.Result) => { const r = f(n.t); return r.error ? `${r.error.code}: ${r.error.message}` : "done"; };
const kinds = (tr: aws.AwsTrace) => tr.steps.map((s) => (s.reply ? "<" : "") + s.kind);
const last = (tr: aws.AwsTrace) => tr.steps[tr.steps.length - 1];

describe("a subnet with public addresses behind a firewall", () => {
  it("out to the internet, with the reply through the gateway's route table and the same endpoint", () => {
    const n = build(), tr = n.out();
    expect(aws.validate(n.t)).toEqual([]);
    expect(tr).toMatchObject({ ok: true, hops: [n.endpoint, n.igw], path: [n.web, n.endpoint, n.igw, aws.INTERNET], egressIp: n.ip(n.web) });
    expect(kinds(tr)).toEqual([
      "security-group", "network-acl", "route-table", "network-acl", "network-firewall", "network-acl", "route-table", "internet-gateway", "internet",
      "<route-table", "<network-acl", "<network-firewall", "<network-acl", "<route-table", "<network-acl",
    ]);
    expect(tr.steps.find((s) => s.reply)).toMatchObject({ id: n.tables.edge, detail: `Reply: 10.0.2.10 matches 10.0.2.0/24, target ${n.endpoint}.` });
  });

  it("in from the internet: the endpoint sees the private address, after the gateway translated it", () => {
    const n = build(), tr = n.enter();
    expect(tr).toMatchObject({ ok: true, hops: [n.igw, n.endpoint], path: [aws.INTERNET, n.igw, n.endpoint, n.web], delivered: { instanceId: n.web, sourceIp: CLIENT } });
    expect(kinds(tr)).toEqual([
      "internet", "internet-gateway", "route-table", "network-acl", "network-firewall", "network-acl", "route-table", "network-acl", "security-group", "instance",
      "<security-group", "<network-acl", "<route-table", "<network-acl", "<network-firewall", "<network-acl", "<route-table",
    ]);
    n.rules({ destination: "10.0.2.10/32", destinationPort: "80" });
    expect(n.enter()).toMatchObject({ ok: false, summary: "The firewall inspect blocks TCP 80 to 10.0.2.10." });
    expect(n.out().ok).toBe(true);
  });

  it("without the edge association both ways fail: the traffic is asymmetric", () => {
    const n = build(false);
    expect(last(n.out())).toMatchObject({ kind: "network-firewall", reply: true, detail: expect.stringContaining("The internet gateway hands the reply straight to web") });
    expect(last(n.out()).detail).toContain(`Associate a route table with the internet gateway, and add a route for 10.0.2.0/24, the subnet of web, to ${n.endpoint}.`);
    // In this direction the request goes straight to the instance, and only the reply meets the firewall.
    expect(last(n.enter())).toMatchObject({ kind: "route-table", reply: true, detail: expect.stringContaining("The firewall never saw the request") });
    n.go((t) => aws.associateGatewayRouteTable(t, n.igw, n.tables.edge));
    expect([n.out().ok, n.enter().ok]).toEqual([true, true]);
  });

  it("a redirected subnet can't use a direct route to the gateway (INGRESS_RTB_TRAFFIC_REDIRECTION)", () => {
    const n = build();
    n.go((t) => aws.replaceRoute(t, n.tables.customer, ALL, { gatewayId: n.igw }));
    for (const tr of [n.out(), n.enter()]) expect(last(tr)).toMatchObject({ kind: "network-firewall", reply: true, code: "INGRESS_RTB_TRAFFIC_REDIRECTION" });
    expect(aws.analyzeReachability(n.t, { source: n.web, destination: n.igw, protocol: "tcp", port: 80 }).explanation).toMatchObject({ code: "INGRESS_RTB_TRAFFIC_REDIRECTION", path: "return" });
    expect(aws.analyzeReachability(n.t, { source: n.igw, destination: n.web, protocol: "tcp", port: 80 }).explanation?.code).toBe("INGRESS_RTB_TRAFFIC_REDIRECTION");
  });

  it("both ways need the same endpoint", () => {
    const n = build();
    n.go((t) => aws.replaceRoute(t, n.tables.edge, "10.0.2.0/24", { vpcEndpointId: n.endpointB }));
    expect(last(n.out()).detail).toContain(`sends the reply to another endpoint, ${n.endpointB}`);
    expect(last(n.enter()).detail).toContain(`sends the reply to ${n.endpoint}`);
    n.go((t) => aws.replaceRoute(t, n.tables.customer, ALL, { vpcEndpointId: n.endpointB }));
    expect([n.out().ok, n.enter().ok]).toEqual([true, true]);
  });

  it("other subnets follow the table's local route", () => {
    const n = build();
    expect([n.out(n.other).ok, n.enter(n.other).ok]).toEqual([true, true]);
    expect(n.enter(n.other).steps.find((s) => s.kind === "route-table")?.detail).toBe("10.0.3.10 matches 10.0.0.0/16, target local.");
    // Between the two, by their public addresses: each way meets the firewall once, on the customer subnet's side.
    expect(n.out(n.web, n.ip(n.other))).toMatchObject({ ok: true, hops: [n.endpoint, n.igw] });
    expect(n.out(n.other, n.ip(n.web))).toMatchObject({ ok: true, hops: [n.igw, n.endpoint] });
  });

  it("the network ACL of the firewall subnet counts, for requests and replies", () => {
    const n = build();
    const acl = n.go((t) => aws.createNetworkAcl(t, { vpcId: n.vpc, name: "fw" }));
    n.go((t) => aws.associateNetworkAcl(t, n.fw, acl));
    expect(last(n.enter())).toMatchObject({ kind: "network-acl", id: acl });
    const rule = (direction: aws.Direction, number: number, from: number, to: number) => n.go((t) => aws.addNetworkAclEntry(t, acl, direction, { number, protocol: "tcp", from, to, cidr: ALL, action: "allow" }));
    rule("inbound", 100, 80, 80); rule("outbound", 100, 80, 80);
    expect(last(n.enter())).toMatchObject({ kind: "network-acl", id: acl, reply: true });
    expect(last(n.out())).toMatchObject({ kind: "network-acl", id: acl, reply: true });
    rule("inbound", 110, 1024, 65535); rule("outbound", 110, 1024, 65535);
    expect([n.enter().ok, n.out().ok]).toEqual([true, true]);
  });

  it("can't filter the firewall's own subnet, or send traffic round in circles", () => {
    const n = build();
    n.route(n.tables.edge, "10.0.1.0/28", { vpcEndpointId: n.endpoint });
    const inside = n.go((t) => aws.runInstance(t, { name: "inside", subnetId: n.fw, privateIp: "10.0.1.10", listening: [{ protocol: "tcp", port: 80 }] }));
    const e = n.go((t) => aws.allocateAddress(t));
    n.go((t) => aws.associateAddress(t, e, inside));
    expect(n.enter(inside).summary).toContain("can't filter traffic of its own subnet");
    n.route(n.tables.fw, "10.0.2.0/24", { vpcEndpointId: n.endpoint });
    expect(last(n.enter())).toMatchObject({ kind: "route-table", code: "NO_PATH", detail: expect.stringContaining("to the firewall endpoint again") });
  });

  it("the analyzer agrees with the walk, and lists the gateway's route table", () => {
    for (const edge of [true, false]) {
      const n = build(edge);
      const ask = (source: string, destination: string) => aws.analyzeReachability(n.t, { source, destination, protocol: "tcp", port: 80 });
      expect([ask(n.web, n.igw), ask(n.igw, n.web)].map((a) => a.status === "reachable")).toEqual([n.out().ok, n.enter().ok]);
      if (edge) expect(ask(n.igw, n.web).forward.map((c) => c.id)).toEqual(expect.arrayContaining([n.igw, n.tables.edge, n.firewall, n.tables.fw]));
    }
  });

  it("works for a load balancer in the customer subnet", () => {
    const n = build();
    const b = n.go((t) => aws.createSubnet(t, { vpcId: n.vpc, name: "customer-b", cidr: "10.0.4.0/24", az: "eu-west-2b" }));
    n.go((t) => aws.associateRouteTable(t, b, n.tables.open));
    const tg = n.go((t) => aws.createTargetGroup(t, { name: "web", vpcId: n.vpc, port: 80 } as Parameters<typeof aws.createTargetGroup>[1]));
    n.go((t) => aws.registerTargets(t, tg, [{ id: n.other, port: 80 }]));
    const lb = n.go((t) => aws.createLoadBalancer(t, { name: "front", scheme: "internet-facing", vpcId: n.vpc, subnetIds: [n.customer, b], securityGroupIds: [n.t.securityGroups[0].id], listener: { port: 80, targetGroupId: tg } } as unknown as Parameters<typeof aws.createLoadBalancer>[1]));
    const l = n.t.loadBalancers.find((x) => x.id === lb)!;
    expect(aws.loadBalancerWarnings(n.t, l).filter((w) => w.includes("private subnet"))).toEqual([]);
    const tr = aws.walk(n.t, { source: aws.INTERNET, destinationIp: l.interfaces.find((x) => x.subnetId === n.customer)!.publicIp!, protocol: "icmp" });
    expect(tr).toMatchObject({ ok: true, hops: [n.igw, n.endpoint] });
  });
});

describe("a NAT gateway in front of the firewall", () => {
  it("its replies need the gateway's route table too", () => {
    const n = build(false);
    const priv = n.go((t) => aws.createSubnet(t, { vpcId: n.vpc, name: "private", cidr: "10.0.5.0/24" }));
    const rt = n.go((t) => aws.createRouteTable(t, { vpcId: n.vpc, name: "private" }));
    n.go((t) => aws.associateRouteTable(t, priv, rt));
    const e = n.go((t) => aws.allocateAddress(t));
    const nat = n.go((t) => aws.createNatGateway(t, { name: "nat", subnetId: n.customer, allocationId: e }));
    n.route(rt, ALL, { natGatewayId: nat });
    const app = n.go((t) => aws.runInstance(t, { name: "app", subnetId: priv, privateIp: "10.0.5.10" }));
    expect(aws.natWayOut(n.t, n.t.natGateways[0])?.id).toBe(n.igw);
    expect(n.out(app).ok).toBe(false);
    n.go((t) => aws.associateGatewayRouteTable(t, n.igw, n.tables.edge));
    expect(n.out(app)).toMatchObject({ ok: true, hops: [nat, n.endpoint, n.igw] });
  });
});

describe("edge associations", () => {
  it("are refused for a table with other routes: https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html", () => {
    const n = build(false);
    const associate = (table: string) => refusal(n, (t) => aws.associateGatewayRouteTable(t, n.igw, table));
    expect(associate(n.tables.open)).toMatch(/^InvalidParameterValue: .*can only go to a Gateway Load Balancer endpoint/);
    expect(associate(n.tables.customer)).toMatch(/has to be inside the VPC, 10\.0\.0\.0\/16/);
    const s3 = n.go((t) => aws.createRouteTable(t, { vpcId: n.vpc, name: "s3" }));
    const e = n.go((t) => aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "s3", routeTableIds: [s3] }));
    expect(associate(s3)).toMatch(/can't have a prefix list as a destination/);
    n.go((t) => aws.setEndpointRouteTables(t, e, []));
    expect(associate(s3)).toBe("done");
    expect(associate(n.t.vpcs[0].mainRouteTableId)).toMatch(/main route table of its VPC/);
    expect(associate("rtb-gone")).toMatch(/^InvalidRouteTableID\.NotFound/);
    const spare = n.go((t) => aws.createInternetGateway(t));
    expect(refusal(n, (t) => aws.associateGatewayRouteTable(t, spare, n.tables.edge))).toMatch(/^Gateway\.NotAttached/);
    const vpc2 = n.go((t) => aws.createVpc(t, { cidr: "10.9.0.0/16" }));
    n.go((t) => aws.attachInternetGateway(t, spare, vpc2));
    expect(refusal(n, (t) => aws.associateGatewayRouteTable(t, spare, n.tables.edge))).toMatch(/different VPCs/);
  });

  it("limit what the table can get afterwards", () => {
    const n = build();
    const add = (destination: string, to: aws.TargetInput) => refusal(n, (t) => aws.createRoute(t, n.tables.edge, { destination, ...to }));
    const vpce = { vpcEndpointId: n.endpoint };
    expect(add(ALL, { gatewayId: n.igw })).toMatch(/can only go to/);
    expect(add(ALL, vpce)).toMatch(/has to be inside the VPC/);
    expect(add("10.0.0.0/8", vpce)).toMatch(/has to be inside the VPC/);
    expect(add("10.0.3.0/25", vpce)).toMatch(/whole CIDR block of one of the VPC's subnets/);
    expect(add("10.0.3.0/24", vpce)).toBe("done");
    expect(refusal(n, (t) => aws.replaceRoute(t, n.tables.edge, "10.0.2.0/24", n.igw))).toMatch(/can only go to/);
    expect(refusal(n, (t) => aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "s3", routeTableIds: [n.tables.edge] }))).toMatch(/can't have an endpoint route/);
  });

  it("keep the table from being deleted or made the main one, and go when the gateway is detached", () => {
    const n = build();
    expect(refusal(n, (t) => aws.deleteRouteTable(t, n.tables.edge))).toMatch(/^DependencyViolation: .*edge association/);
    expect(refusal(n, (t) => aws.setMainRouteTable(t, n.tables.edge))).toMatch(/can't be the main route table/);
    expect(aws.edgeGatewayOf(n.t, n.t.routeTables.find((r) => r.id === n.tables.edge)!)?.id).toBe(n.igw);
    for (const id of [n.web, n.other]) n.go((t) => aws.stopInstance(t, id));
    n.go((t) => aws.detachInternetGateway(t, n.igw));
    expect(n.t.internetGateways[0]).toEqual({ id: n.igw, tags: [{ key: "Name", value: "igw" }] });
    n.go((t) => aws.attachInternetGateway(t, n.igw, n.vpc));
    n.go((t) => aws.associateGatewayRouteTable(t, n.igw, n.tables.edge));
    n.go((t) => aws.associateGatewayRouteTable(t, n.igw, undefined));
    expect(n.go((t) => aws.deleteRouteTable(t, n.tables.edge))).toBe("");
  });

  it("validate finds one that couldn't have been made", () => {
    const n = build(false);
    const bad = { ...n.t, internetGateways: [{ ...n.t.internetGateways[0], routeTableId: n.tables.open }] };
    expect(aws.validate(bad)).toMatchObject([{ code: "InvalidParameterValue", message: expect.stringContaining("can only go to") }]);
  });

  it("export to CloudFormation and Terraform", () => {
    const n = build();
    const yaml = aws.toCloudFormation(n.t);
    survives(n.t);
    const { Resources } = yamlToJs(parseYaml(yaml)) as { Resources: Record<string, { Type: string; DependsOn?: string; Properties: Record<string, unknown> }> };
    const [name] = Object.keys(Resources).filter((k) => Resources[k].Type === "AWS::EC2::GatewayRouteTableAssociation");
    expect(Object.keys(Resources[name].Properties)).toEqual(["GatewayId", "RouteTableId"]);
    expect(Resources[Resources[name].DependsOn!].Type).toBe("AWS::EC2::VPCGatewayAttachment");
    const hcl = aws.toTerraform(n.t);
    expect(() => parseHcl(hcl)).not.toThrow();
    expect(hcl).toMatch(/resource "aws_route_table_association" "igw" \{\s+gateway_id\s+= aws_internet_gateway\.igw\.id\s+route_table_id = aws_route_table\.edge\.id\s+\}/);
    expect(aws.toTerraform(build(false).t)).not.toContain("gateway_id     = aws_internet_gateway.igw.id\n  route_table_id");
    if (process.env.CFN_OUT) writeFileSync(process.env.CFN_OUT, yaml);
  });
});
