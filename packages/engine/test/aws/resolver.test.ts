import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { awsSearch } from "../../../../apps/web/src/aws/search";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ANY = [{ protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];

/**
 * "app" with an instance and an outbound endpoint in two zones, "site" (standing for a network of your own) with a DNS server for corp.example, and "third", joined to nothing.
 * app and site are peered, with routes both ways. The rule is made, and associated with nothing.
 */
function network() {
  let t = aws.emptyTopology();
  const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(t); t = ok(r); return (r as { id?: string }).id!; };
  const make = (name: string, net: string) => {
    const vpc = go((t) => aws.createVpc(t, { name, cidr: `${net}.0.0/16` }));
    go((t) => aws.modifyVpcAttribute(t, vpc, "enableDnsHostnames", true));
    const a = go((t) => aws.createSubnet(t, { vpcId: vpc, name: `${name}-a`, cidr: `${net}.1.0/24`, az: "eu-west-2a" }));
    const b = go((t) => aws.createSubnet(t, { vpcId: vpc, name: `${name}-b`, cidr: `${net}.2.0/24`, az: "eu-west-2b" }));
    const i = go((t) => aws.runInstance(t, { name: `${name}-1`, subnetId: a, privateIp: `${net}.1.10` }));
    const sg = go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "dns", description: "DNS" }));
    go((t) => aws.addSecurityGroupRule(t, sg, "inbound", { ...ANY[0], protocol: "udp", from: 53, to: 53 }));
    const main = t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
    return { vpc, a, b, i, sg, main };
  };
  const app = make("app", "10.1"), site = make("site", "10.9"), third = make("third", "10.3");
  const pcx = go((t) => aws.createPeeringConnection(t, { vpcId: app.vpc, peerVpcId: site.vpc }));
  go((t) => aws.acceptPeeringConnection(t, pcx));
  go((t) => aws.createRoute(t, app.main, { destination: "10.9.0.0/16", vpcPeeringConnectionId: pcx }));
  go((t) => aws.createRoute(t, site.main, { destination: "10.1.0.0/16", vpcPeeringConnectionId: pcx }));
  go((t) => aws.setInstanceSecurityGroups(t, site.i, [site.sg]));
  go((t) => aws.setDnsServer(t, site.i, { domain: "corp.example", records: [{ name: "files.corp.example", address: "10.9.1.20" }] }));
  const out = go((t) => aws.createResolverEndpoint(t, { direction: "OUTBOUND", name: "to-site", vpcId: app.vpc, securityGroupIds: [app.sg], addresses: [{ subnetId: app.a }, { subnetId: app.b }] }));
  const rule = go((t) => aws.createResolverRule(t, { name: "corp", domain: "Corp.Example.", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "10.9.1.10" }] }));
  return { t, app, site, third, out, rule, pcx };
}
const ask = (t: aws.AwsTopology, id: string, name: string, server?: string) => aws.queryDns(t, t.instances.find((i) => i.id === id)!, name, server);
const kind = (t: aws.AwsTopology, id: string, name: string, server?: string) => { const x = ask(t, id, name, server).answer!; return "address" in x ? x.address : (["missing", "unknown", "failed"] as const).find((k) => k in x)!; };
const text = (t: aws.AwsTopology, id: string, name: string, server?: string) => JSON.stringify(ask(t, id, name, server));
const chain = (t: aws.AwsTopology, ...steps: ((t: aws.AwsTopology) => aws.Result)[]) => steps.reduce((x, f) => ok(f(x)), t);
const zone = (t: aws.AwsTopology, vpcId: string, name: string, record: string, address: string) => {
  const r = aws.createHostedZone(t, { name, vpcId });
  return ok(aws.saveRecord(ok(r), (r as { id: string }).id, { name: record, type: "A", ttl: 60, values: [address] }));
};

describe("Resolver endpoints", () => {
  it("get a network interface with an address in each subnet picked, two to six of them", () => {
    const { t, app, site, out } = network();
    const e = t.resolverEndpoints[0];
    expect(e).toMatchObject({ id: out, name: "to-site", direction: "OUTBOUND", vpcId: app.vpc, interfaces: [{ subnetId: app.a, privateIp: "10.1.1.4" }, { subnetId: app.b, privateIp: "10.1.2.4" }] });
    expect(e.id).toMatch(/^rslvr-out-[0-9a-f]{17}$/);
    expect(aws.validate(t)).toEqual([]);
    const make = (addresses: aws.ResolverAddress[], more: Partial<aws.ResolverEndpointInput> = {}) => aws.createResolverEndpoint(t, { direction: "INBOUND", vpcId: app.vpc, securityGroupIds: [app.sg], addresses, ...more });
    expect(code(make([{ subnetId: app.a }]))).toBe("InvalidParameterException");
    expect(code(make(Array(7).fill({ subnetId: app.a })))).toBe("LimitExceededException");
    expect(code(make([{ subnetId: app.a }, { subnetId: site.a }]))).toBe("InvalidParameterException");
    expect(code(make([{ subnetId: app.a }, { subnetId: "subnet-0" }]))).toBe("ResourceNotFoundException");
    expect(code(make([{ subnetId: app.a }, { subnetId: app.b }], { securityGroupIds: [] }))).toBe("InvalidParameterException");
    expect(code(make([{ subnetId: app.a }, { subnetId: app.b }], { vpcId: "vpc-0" }))).toBe("ResourceNotFoundException");
    // By hand, both in one subnet: two zones are only recommended. The automatic address keeps clear of the other.
    const same = ok(make([{ subnetId: app.a }, { subnetId: app.a, ip: "10.1.1.5" }]));
    expect(same.resolverEndpoints[1].interfaces.map((n) => n.privateIp)).toEqual(["10.1.1.5", "10.1.1.6"]);
    expect([e, same.resolverEndpoints[1]].map((x) => aws.oneZone(same, x))).toEqual([false, true]);
    for (const ip of ["10.1.1.4", "10.1.1.1", "10.2.0.9", "x"]) expect(code(make([{ subnetId: app.a, ip }, { subnetId: app.b }])), ip).toBe("InvalidParameterException");
  });

  it("have names of letters, digits, hyphens, underscores and spaces, not only digits", () => {
    const { t, out, rule } = network();
    for (const name of ["123", "a.b", "x".repeat(65)]) {
      expect(code(aws.updateResolverEndpoint(t, out, { name })), name).toBe("InvalidParameterException");
      expect(code(aws.updateResolverRule(t, rule, { name })), name).toBe("InvalidParameterException");
    }
    for (const name of ["My_rule 1-a", "x".repeat(64), ""]) expect(code(aws.updateResolverEndpoint(t, out, { name })), name).toBeUndefined();
  });

  it("are at most four in the Region", () => {
    const { t, app } = network();
    const more = (t: aws.AwsTopology) => aws.createResolverEndpoint(t, { direction: "INBOUND", vpcId: app.vpc, securityGroupIds: [app.sg], addresses: [{ subnetId: app.a }, { subnetId: app.b }] });
    expect(code(more(chain(t, more, more, more)))).toBe("LimitExceededException");
  });

  it("can gain and lose addresses, but keep two, and the ones that stay don't change", () => {
    const { t, app, out } = network();
    const [first, second] = t.resolverEndpoints[0].interfaces;
    expect(code(aws.updateResolverEndpoint(t, out, { removeInterfaceIds: [first.id] }))).toBe("InvalidParameterException");
    const moved = ok(aws.updateResolverEndpoint(t, out, { removeInterfaceIds: [first.id], add: [{ subnetId: app.b, ip: "10.1.2.99" }] }));
    expect(moved.resolverEndpoints[0].interfaces).toEqual([second, expect.objectContaining({ privateIp: "10.1.2.99" })]);
    expect(moved.resolverEndpoints[0].name).toBe("to-site");
  });

  it("hold on to their subnets, VPC, security groups and addresses", () => {
    const { t, app } = network();
    const bare = ok(aws.terminateInstance(t, app.i));
    expect(aws.usedIps(t, app.b)).toEqual(["10.1.2.4"]);
    for (const r of [aws.deleteSubnet(t, app.b), aws.deleteVpc(bare, app.vpc), aws.deleteSecurityGroup(t, app.sg)]) expect(r.error).toMatchObject({ code: "DependencyViolation", message: expect.stringContaining("to-site") });
  });

  it("can't be deleted while a VPC uses a rule of theirs", () => {
    const { t, app, out, rule } = network();
    const used = ok(aws.associateResolverRule(t, rule, app.vpc));
    expect(code(aws.deleteResolverEndpoint(used, out))).toBe("InvalidRequestException");
    const gone = ok(aws.deleteResolverEndpoint(t, out));
    expect(aws.validate(gone)).toEqual([]);
    expect(code(aws.associateResolverRule(gone, rule, app.vpc))).toBe("ResourceUnavailableException");
  });
});

describe("Resolver rules", () => {
  it("forward a domain to up to six addresses, on port 53 unless told otherwise", () => {
    const { t, app, out, rule } = network();
    expect(t.resolverRules[0]).toEqual({ id: rule, tags: [], name: "corp", domain: "corp.example", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "10.9.1.10", port: 53 }], vpcIds: [] });
    const make = (more: Partial<aws.ResolverRuleInput>) => code(aws.createResolverRule(t, { domain: "a.example", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "10.9.1.10" }], ...more }));
    for (const domain of [".", "com", "acme.example.com"]) expect(make({ domain }), domain).toBeUndefined();
    for (const domain of ["", "a..b", "*.example.com"]) expect(make({ domain }), domain).toBe("InvalidParameterException");
    expect(make({ targets: [] })).toBe("InvalidParameterException");
    expect(make({ targets: [{ ip: "10.9.1.300" }] })).toBe("InvalidParameterException");
    expect(make({ targets: [{ ip: "10.9.1.10", port: 70000 }] })).toBe("InvalidParameterException");
    expect(make({ targets: [1, 2, 3, 4, 5, 6].map((n) => ({ ip: `10.9.1.${n}` })) })).toBeUndefined();
    expect(make({ targets: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ ip: `10.9.1.${n}` })) })).toBe("LimitExceededException");
    expect(make({ resolverEndpointId: undefined })).toBe("InvalidParameterException");
    expect(make({ resolverEndpointId: "rslvr-out-0" })).toBe("ResourceNotFoundException");
    expect(make({ type: "SYSTEM" })).toBe("InvalidParameterException");
    expect(make({ type: "SYSTEM", resolverEndpointId: undefined, targets: undefined })).toBeUndefined();
    const inbound = aws.createResolverEndpoint(t, { direction: "INBOUND", vpcId: app.vpc, securityGroupIds: [app.sg], addresses: [{ subnetId: app.a }, { subnetId: app.b }] });
    expect(code(aws.createResolverRule(ok(inbound), { domain: "a.example", type: "FORWARD", resolverEndpointId: (inbound as { id: string }).id, targets: [{ ip: "10.9.1.10" }] }))).toBe("InvalidParameterException");
  });

  it("have to leave their VPCs before they're deleted", () => {
    const { t, app, rule } = network();
    const used = ok(aws.associateResolverRule(t, rule, app.vpc));
    expect(code(aws.associateResolverRule(used, rule, app.vpc))).toBe("ResourceExistsException");
    expect(code(aws.associateResolverRule(used, rule, "vpc-0"))).toBe("ResourceNotFoundException");
    expect(code(aws.deleteResolverRule(used, rule))).toBe("ResourceInUseException");
    const free = ok(aws.disassociateResolverRule(used, rule, app.vpc));
    expect(code(aws.disassociateResolverRule(free, rule, app.vpc))).toBe("ResourceNotFoundException");
    expect(ok(aws.deleteResolverRule(free, rule)).resolverRules).toEqual([]);
  });

  it("match their domain and what's below it (the guide's example)", () => {
    const rule = { ...network().t.resolverRules[0], domain: "acme.example.com" };
    expect(["acme.example.com", "zenith.acme.example.com", "example.com", "nadir.example.com", "xacme.example.com"].map((n) => aws.ruleCovers(rule, n))).toEqual([true, true, false, false, false]);
  });
});

describe("forwarded queries", () => {
  it("only leave a VPC that the rule is associated with", () => {
    const { t, app, rule } = network();
    expect(kind(t, app.i, "files.corp.example")).toBe("missing");
    expect(text(t, app.i, "files.corp.example")).toContain("isn't associated with app");
    const on = ok(aws.associateResolverRule(t, rule, app.vpc));
    expect(kind(on, app.i, "files.corp.example")).toBe("10.9.1.20");
    expect(kind(on, app.i, "FILES.corp.example.")).toBe("10.9.1.20");
    expect(kind(on, app.i, "nope.corp.example")).toBe("missing");
    expect(kind(on, app.i, "example.com")).toBe(aws.INTERNET_HOSTS["example.com"]);
    const { test } = ask(on, app.i, "files.corp.example");
    expect(test?.request).toEqual({ source: on.resolverEndpoints[0].interfaces[0].id, destinationIp: "10.9.1.10", protocol: "udp", port: 53 });
    expect(test?.trace.ok).toBe(true);
    // The VPC's own answers still aren't connection tests.
    expect(ask(on, app.i, "example.com").test).toBeUndefined();
  });

  it("go through the endpoint's VPC, also for a VPC that's connected to nothing", () => {
    const { t, third, rule } = network();
    const on = ok(aws.associateResolverRule(t, rule, third.vpc));
    expect(kind(on, third.i, "files.corp.example")).toBe("10.9.1.20");
    // Knowing the address doesn't get the traffic there.
    expect(aws.walk(on, { source: third.i, destinationIp: "10.9.1.20", protocol: "tcp", port: 80 }).ok).toBe(false);
  });

  it("need the security groups, routes and network ACLs at both ends", () => {
    const { t, app, site, rule, pcx } = network();
    const on = ok(aws.associateResolverRule(t, rule, app.vpc));
    const egress = on.securityGroups.find((g) => g.id === app.sg)!.outbound[0].id;
    const shut = ok(aws.deleteSecurityGroupRule(on, app.sg, "outbound", egress));
    expect(text(shut, app.i, "files.corp.example")).toContain("don't allow outbound UDP 53");
    const ingress = on.securityGroups.find((g) => g.id === site.sg)!.inbound[0].id;
    expect(kind(ok(aws.deleteSecurityGroupRule(on, site.sg, "inbound", ingress)), app.i, "files.corp.example")).toBe("failed");
    expect(kind(ok(aws.deleteRoute(on, app.main, "10.9.0.0/16")), app.i, "files.corp.example")).toBe("failed");
    // The way back.
    const noReturn = ok(aws.deleteRoute(on, site.main, "10.1.0.0/16"));
    expect(kind(noReturn, app.i, "files.corp.example")).toBe("failed");
    expect(aws.runAwsCommand(noReturn, app.i, "nslookup files.corp.example").lines.join("\n")).toContain("SERVFAIL");
    expect(aws.runAwsCommand(noReturn, app.i, "curl http://files.corp.example/").lines[0]).toContain("Could not resolve host");
    expect(kind(ok(aws.deletePeeringConnection(on, pcx)), app.i, "files.corp.example")).toBe("failed");
    // The reply comes to a port the endpoint picked, which a network ACL has to let in.
    const acl = on.vpcs.find((v) => v.id === app.vpc)!.defaultNetworkAclId;
    expect(text(ok(aws.addNetworkAclEntry(on, acl, "inbound", { number: 50, protocol: "udp", from: 1024, to: 65535, cidr: "0.0.0.0/0", action: "deny" })), app.i, "files.corp.example")).toContain("drops the reply");
  });

  it("work when one of the endpoint's addresses can't, with a warning", () => {
    const { t, app, rule } = network();
    let on = ok(aws.associateResolverRule(t, rule, app.vpc));
    const r = aws.createRouteTable(on, { vpcId: app.vpc });
    on = ok(aws.associateRouteTable(ok(r), app.a, (r as { id: string }).id));
    expect(kind(on, app.i, "files.corp.example")).toBe("10.9.1.20");
    expect(text(on, app.i, "files.corp.example")).toContain("10.1.1.4 gets no answer from 10.9.1.10");
  });

  it("reach a server on the internet only through a NAT gateway, because the endpoint has no public address", () => {
    const { t, app, out } = network();
    const rule = aws.createResolverRule(t, { domain: "example.com", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "198.51.100.53" }] });
    let on = ok(aws.associateResolverRule(ok(rule), (rule as { id: string }).id, app.vpc));
    const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(on); on = ok(r); return (r as { id?: string }).id!; };
    const igw = go((t) => aws.createInternetGateway(t, {}));
    go((t) => aws.attachInternetGateway(t, igw, app.vpc));
    go((t) => aws.createRoute(t, app.main, { destination: "0.0.0.0/0", gatewayId: igw }));
    expect(kind(on, app.i, "example.com")).toBe("failed");
    expect(text(on, app.i, "example.com")).toContain("no public IPv4 address");
    const pub = go((t) => aws.createSubnet(t, { vpcId: app.vpc, cidr: "10.1.9.0/24" }));
    const eip = go((t) => aws.allocateAddress(t, {}));
    const nat = go((t) => aws.createNatGateway(t, { subnetId: pub, allocationId: eip }));
    const table = go((t) => aws.createRouteTable(t, { vpcId: app.vpc }));
    go((t) => aws.createRoute(t, table, { destination: "0.0.0.0/0", natGatewayId: nat }));
    for (const s of [app.a, app.b]) go((t) => aws.associateRouteTable(t, s, table));
    expect(kind(on, app.i, "example.com")).toBe(aws.INTERNET_HOSTS["example.com"]);
  });
});

describe("which rule or zone answers", () => {
  /** The rule on, and more made and put on app's VPC. */
  const setup = (...more: Partial<aws.ResolverRuleInput>[]) => {
    const n = network();
    let t = ok(aws.associateResolverRule(n.t, n.rule, n.app.vpc));
    for (const m of more) {
      const r = aws.createResolverRule(t, { domain: ".", type: "FORWARD", ...(m.type === "SYSTEM" ? {} : { resolverEndpointId: n.out, targets: [{ ip: "10.9.1.10" }] }), ...m });
      t = ok(aws.associateResolverRule(ok(r), (r as { id: string }).id, n.app.vpc));
    }
    return { ...n, t };
  };

  it("a rule beats a private hosted zone for the same domain, and a more specific zone beats the rule", () => {
    const { t, app } = setup();
    expect(kind(zone(t, app.vpc, "corp.example", "files.corp.example", "10.1.1.77"), app.i, "files.corp.example")).toBe("10.9.1.20");
    const deeper = zone(t, app.vpc, "aws.corp.example", "db.aws.corp.example", "10.1.1.77");
    expect(kind(deeper, app.i, "db.aws.corp.example")).toBe("10.1.1.77");
    expect(kind(deeper, app.i, "files.corp.example")).toBe("10.9.1.20");
    // Without DNS hostnames the zone isn't used, and the rule is.
    expect(kind(ok(aws.modifyVpcAttribute(deeper, app.vpc, "enableDnsHostnames", false)), app.i, "db.aws.corp.example")).toBe("missing");
    expect(text(ok(aws.modifyVpcAttribute(deeper, app.vpc, "enableDnsHostnames", false)), app.i, "db.aws.corp.example")).toContain("site-1");
  });

  it("a system rule keeps part of a forwarded domain with VPC Resolver", () => {
    const { t, app } = setup({ domain: "aws.corp.example", type: "SYSTEM" });
    const zoned = zone(t, app.vpc, "corp.example", "db.aws.corp.example", "10.1.1.77");
    expect(kind(zoned, app.i, "db.aws.corp.example")).toBe("10.1.1.77");
    expect(kind(zoned, app.i, "files.corp.example")).toBe("10.9.1.20");
    expect(ask(zoned, app.i, "db.aws.corp.example").test).toBeUndefined();
  });

  it("the dot forwards everything but Amazon's own names", () => {
    const { t, app } = setup({ domain: "." });
    expect(text(t, app.i, "example.com")).toContain("What it says about other names isn't simulated");
    expect(kind(t, app.i, aws.privateDnsName(t.instances[0]))).toBe("10.1.1.10");
    // Overridden by a rule for the same domain.
    const over = setup({ domain: aws.INTERNAL_DOMAIN });
    expect(text(over.t, over.app.i, aws.privateDnsName(t.instances[0]))).toContain("What it says about other names isn't simulated");
  });

  it("the dot with a system rule for amazonaws.com, as the guide recommends", () => {
    const s3 = "s3.eu-west-2.amazonaws.com";
    const all = setup({ domain: "." }), kept = setup({ domain: "." }, { domain: "amazonaws.com", type: "SYSTEM" });
    expect(kind(all.t, all.app.i, s3)).toBe("unknown");
    expect(kind(kept.t, kept.app.i, s3)).toBe(aws.serviceOf("s3").address);
  });

  it("a rule for amazonaws.com forwards all of it but the Region's autodefined compute domain", () => {
    const { t, app } = setup({ domain: "amazonaws.com" });
    const s3 = ask(t, app.i, "s3.eu-west-2.amazonaws.com");
    expect(JSON.stringify(s3.answer)).toContain("What it says about other names isn't simulated");
    expect(s3.test?.request.destinationIp).toBe("10.9.1.10");
    const ec2 = "ec2-203-0-113-9.eu-west-2.compute.amazonaws.com";
    expect(ask(t, app.i, ec2).answer).not.toHaveProperty("forwarded");
    // "Set the enableDnsHostnames flag for the VPC to false" to have those forwarded too.
    expect(ask(ok(aws.modifyVpcAttribute(t, app.vpc, "enableDnsHostnames", false)), app.i, ec2).answer).toHaveProperty("forwarded");
  });

  it("two rules for one domain aren't settled by the docs", () => {
    const { t, app } = setup({ domain: "corp.example" });
    expect(text(t, app.i, "files.corp.example")).toContain("the domain might not work");
  });
});

describe("inbound endpoints", () => {
  const withInbound = () => {
    const n = network();
    const r = aws.createResolverEndpoint(zone(n.t, n.app.vpc, "aws.example", "db.aws.example", "10.1.1.77"), { direction: "INBOUND", name: "in", vpcId: n.app.vpc, securityGroupIds: [n.app.sg], addresses: [{ subnetId: n.app.a, ip: "10.1.1.53" }, { subnetId: n.app.b, ip: "10.1.2.53" }] });
    return { ...n, t: ok(r), inbound: (r as { id: string }).id };
  };

  it("answer other networks as their VPC's Resolver would, where the VPC's own address can't be asked", () => {
    const { t, app, site, inbound } = withInbound();
    expect(kind(t, site.i, "db.aws.example", "10.1.1.53")).toBe("10.1.1.77");
    expect(ask(t, site.i, "db.aws.example", "10.1.1.53").test?.trace.resolver).toBe(inbound);
    expect(ask(t, site.i, "db.aws.example", "10.1.0.2").failure).toContain("can't be reached");
    expect(kind(t, site.i, "db.aws.example")).toBe("unknown");
    // As the DNS server in the other network's DHCP option set.
    const d = aws.createDhcpOptions(t, { domainNameServers: ["10.1.1.53", "10.1.2.53"] });
    expect(kind(ok(aws.associateDhcpOptions(ok(d), site.vpc, (d as { id: string }).id)), site.i, "db.aws.example")).toBe("10.1.1.77");
    // The rules of its VPC count too.
    expect(kind(ok(aws.associateResolverRule(t, t.resolverRules[0].id, app.vpc)), site.i, "files.corp.example", "10.1.1.53")).toBe("10.9.1.20");
  });

  it("take DNS on port 53 past their security groups, and nothing else here", () => {
    const { t, app, site } = withInbound();
    const to = (destinationIp: string, more: object = { protocol: "udp", port: 53 }) => aws.walk(t, { source: site.i, destinationIp, ...more } as aws.AwsWalkRequest);
    expect(to("10.1.2.53").ok).toBe(true);
    expect(to("10.1.2.53", { protocol: "tcp", port: 53 }).summary).toContain("don't allow inbound TCP 53");
    const open = ok(aws.addSecurityGroupRule(t, app.sg, "inbound", ANY[0]));
    expect(aws.walk(open, { source: site.i, destinationIp: "10.1.2.53", protocol: "tcp", port: 53 }).ok).toBe(true);
    for (const req of [{ protocol: "tcp", port: 443 }, { protocol: "icmp" }]) expect(aws.walk(open, { source: site.i, destinationIp: "10.1.2.53", ...req } as aws.AwsWalkRequest).steps.at(-1)?.code).toBe("not-simulated");
    expect(aws.walk(open, { source: site.i, destinationIp: "10.1.1.4", protocol: "udp", port: 53 }).summary).toContain("outbound Resolver endpoint, which takes no queries");
    expect(aws.analyzeReachability(open, { source: site.i, destination: "10.1.2.53", protocol: "udp", port: 53 }).status).toBe("not-simulated");
  });

  it("give Amazon S3's private addresses when private DNS is only for inbound", () => {
    const { t, app, site } = withInbound();
    let n = ok(aws.createVpcEndpoint(t, { vpcId: app.vpc, service: "s3", routeTableIds: [app.main] }));
    n = ok(aws.createInterfaceEndpoint(n, { vpcId: app.vpc, service: "s3", subnetIds: [app.a], privateDns: "inbound-only" }));
    const s3 = "s3.eu-west-2.amazonaws.com";
    expect(kind(n, app.i, s3)).toBe(aws.serviceOf("s3").address);
    expect(kind(n, site.i, s3, "10.1.1.53")).toBe(aws.interfaceEndpoints(n)[0].interfaces[0].privateIp);
  });

  it("loop when the rule that leads to them is on their own VPC", () => {
    const { t, app, third, out } = withInbound();
    const r = aws.createResolverRule(t, { domain: "loop.example", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "10.1.1.53" }] });
    const id = (r as { id: string }).id;
    const looped = chain(ok(r), (t) => aws.associateResolverRule(t, id, app.vpc));
    expect(text(looped, app.i, "x.loop.example")).toContain("round in a loop");
    expect(kind(looped, app.i, "x.loop.example")).toBe("failed");
    // On another VPC it's the usual way to use the hub's private hosted zones.
    const hub = aws.createResolverRule(t, { domain: "aws.example", type: "FORWARD", resolverEndpointId: out, targets: [{ ip: "10.1.1.53" }] });
    expect(kind(ok(aws.associateResolverRule(ok(hub), (hub as { id: string }).id, third.vpc)), third.i, "db.aws.example")).toBe("10.1.1.77");
  });
});

describe("a DNS server on an instance", () => {
  it("knows its own domain, and listens on port 53", () => {
    const { t, site, app } = network();
    expect(t.instances.find((i) => i.id === site.i)!.listening).toEqual([{ protocol: "udp", port: 53 }, { protocol: "tcp", port: 53 }]);
    expect(kind(t, app.i, "files.corp.example", "10.9.1.10")).toBe("10.9.1.20");
    expect(kind(t, app.i, "example.com", "10.9.1.10")).toBe("unknown");
    const set = (domain: string, name: string, address = "10.0.0.1") => code(aws.setDnsServer(t, app.i, { domain, records: [{ name, address }] }));
    expect(set("corp.example", "a.other.example")).toBe("InvalidParameterValue");
    expect(set("corp.example", "a.corp.example", "x")).toBe("InvalidParameterValue");
    expect(set("", "a")).toBe("InvalidParameterValue");
    const off = ok(aws.setDnsServer(t, site.i, undefined));
    expect(text(off, app.i, "files.corp.example", "10.9.1.10")).toContain("isn't simulated until you give it a domain");
  });
});

describe("the rest of the app", () => {
  it("search finds endpoints and rules, and tags can be set", () => {
    const { t, out, rule } = network();
    expect(awsSearch("10.1.2.4", t).map((h) => h.to)).toEqual([`#/aws/resolverendpoints/${out}`]);
    expect(awsSearch("corp.example", t).map((h) => h.to)).toEqual([`#/aws/resolverrules/${rule}`]);
    const tagged = ok(aws.setTags(t, rule, Array.from({ length: 200 }, (_, n) => ({ key: `k${n}`, value: "" }))));
    expect(aws.validate(tagged)).toEqual([]);
    expect(code(aws.setTags(t, rule, Array.from({ length: 201 }, (_, n) => ({ key: `k${n}`, value: "" }))))).toBe("TagLimitExceeded");
  });

  it("validate finds what the actions would have refused", () => {
    const { t } = network();
    const [e] = t.resolverEndpoints;
    const codes = (x: Partial<aws.AwsTopology>) => aws.validate({ ...t, ...x }).map((p) => p.code);
    expect(codes({ resolverEndpoints: [{ ...e, interfaces: e.interfaces.slice(0, 1) }] })).toEqual(["InvalidParameterException"]);
    expect(codes({ resolverEndpoints: [{ ...e, interfaces: [e.interfaces[0], e.interfaces[0]] }] })).toEqual(["InvalidParameterException"]);
    expect(codes({ resolverRules: [{ ...t.resolverRules[0], targets: [] }] })).toEqual(["InvalidParameterException"]);
  });

  it("suggests a name that's forwarded", () => {
    const { t, app, rule } = network();
    expect(aws.exampleCommands(t, t.instances.find((i) => i.id === app.i)!)).not.toContain("nslookup files.corp.example");
    const on = ok(aws.associateResolverRule(t, rule, app.vpc));
    expect(aws.exampleCommands(on, on.instances.find((i) => i.id === app.i)!)).toContain("nslookup files.corp.example");
  });
});

describe("exports", () => {
  const all = () => {
    const { t, app, site, third, rule } = network();
    let n = chain(t, (t) => aws.associateResolverRule(t, rule, app.vpc), (t) => aws.associateResolverRule(t, rule, third.vpc), (t) => aws.setTags(t, rule, [{ key: "team", value: "net" }]));
    n = ok(aws.createResolverEndpoint(n, { direction: "INBOUND", vpcId: site.vpc, securityGroupIds: [site.sg], addresses: [{ subnetId: site.a }, { subnetId: site.b }] }));
    const s = aws.createResolverRule(n, { domain: "aws.corp.example", type: "SYSTEM" });
    n = ok(aws.associateResolverRule(ok(s), (s as { id: string }).id, app.vpc));
    // One whose endpoint is gone.
    const e = aws.createResolverEndpoint(n, { direction: "OUTBOUND", vpcId: app.vpc, securityGroupIds: [app.sg], addresses: [{ subnetId: app.a }, { subnetId: app.b }] });
    const id = (e as { id: string }).id;
    return chain(ok(e), (t) => aws.createResolverRule(t, { name: "lone", domain: ".", type: "FORWARD", resolverEndpointId: id, targets: [{ ip: "10.9.1.10" }] }), (t) => aws.deleteResolverEndpoint(t, id));
  };

  it("write endpoints, rules and associations, and leave out a rule without its endpoint", () => {
    const { Resources } = yamlToJs(parseYaml(aws.toCloudFormation(all()))) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    survives(all());
    const of = (type: string) => Object.values(Resources).filter((r) => r.Type === `AWS::Route53Resolver::${type}`).map((r) => r.Properties);
    // Property names: aws-resource-route53resolver-resolverendpoint.html, -resolverrule.html and -resolverruleassociation.html
    expect(of("ResolverEndpoint")).toEqual([
      { Direction: "OUTBOUND", Name: "to-site", SecurityGroupIds: [expect.anything()], IpAddresses: [{ SubnetId: { Ref: "SubnetAppA" }, Ip: "10.1.1.4" }, { SubnetId: { Ref: "SubnetAppB" }, Ip: "10.1.2.4" }] },
      { Direction: "INBOUND", SecurityGroupIds: [expect.anything()], IpAddresses: [{ SubnetId: { Ref: "SubnetSiteA" }, Ip: "10.9.1.4" }, { SubnetId: { Ref: "SubnetSiteB" }, Ip: "10.9.2.4" }] },
    ]);
    expect(of("ResolverRule")).toEqual([
      { RuleType: "FORWARD", DomainName: "corp.example", Name: "corp", ResolverEndpointId: { "Fn::GetAtt": ["ResolverEndpointToSite", "ResolverEndpointId"] }, TargetIps: [{ Ip: "10.9.1.10", Port: "53" }], Tags: [{ Key: "team", Value: "net" }] },
      { RuleType: "SYSTEM", DomainName: "aws.corp.example" },
    ]);
    expect(of("ResolverRuleAssociation")).toHaveLength(3);
    expect(aws.toCloudFormation(all())).toContain("Left out: the Resolver rule lone");
  });

  it("write them for Terraform too", () => {
    const tf = aws.toTerraform(all());
    const count = (type: string) => tf.split(`resource "${type}"`).length - 1;
    expect(["aws_route53_resolver_endpoint", "aws_route53_resolver_rule", "aws_route53_resolver_rule_association"].map(count)).toEqual([2, 2, 3]);
    expect(tf).toContain('direction          = "OUTBOUND"');
    expect(tf).toContain("resolver_endpoint_id = aws_route53_resolver_endpoint.to_site.id");
    expect(tf).toContain("Left out: the Resolver rule lone");
    const addresses = [...tf.matchAll(/^resource "(\w+)" "(\w+)"/gm)].map(([, a, b]) => `${a}.${b}`);
    expect(new Set(addresses).size).toBe(addresses.length);
    for (const [address] of tf.replace(/"(?:[^"\\]|\\.)*"/g, "").matchAll(/\baws_\w+\.\w+/g)) expect(addresses).toContain(address);
  });

  if (process.env.EXPORT_DIR) it("writes files for outside checks", async () => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${process.env.EXPORT_DIR}/resolver.yaml`, aws.toCloudFormation(all()));
    writeFileSync(`${process.env.EXPORT_DIR}/resolver.tf`, aws.toTerraform(all()));
  });
});
