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
const S3 = aws.serviceOf("s3"), DDB = aws.serviceOf("dynamodb");
const RANGE = S3.list.entries[0].cidr;

/** A public and a private subnet. The private one gets out through a NAT gateway. Each has an instance: "app" is the private one. Two buckets. */
function build() {
  let t = aws.emptyTopology();
  const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(t); t = ok(r); return (r as { id?: string }).id!; };
  const vpc = go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const pub = go((t) => aws.createSubnet(t, { vpcId: vpc, name: "public", cidr: "10.0.1.0/24" }));
  const priv = go((t) => aws.createSubnet(t, { vpcId: vpc, name: "private", cidr: "10.0.2.0/24" }));
  const igw = go((t) => aws.createInternetGateway(t, {}));
  go((t) => aws.attachInternetGateway(t, igw, vpc));
  const main = t.vpcs[0].mainRouteTableId;
  go((t) => aws.createRoute(t, main, { destination: ALL, gatewayId: igw }));
  const eip = go((t) => aws.allocateAddress(t, {}));
  const nat = go((t) => aws.createNatGateway(t, { subnetId: pub, allocationId: eip, name: "nat" }));
  const table = go((t) => aws.createRouteTable(t, { vpcId: vpc, name: "private" }));
  go((t) => aws.associateRouteTable(t, priv, table));
  go((t) => aws.createRoute(t, table, { destination: ALL, natGatewayId: nat }));
  const app = go((t) => aws.runInstance(t, { name: "app", subnetId: priv, os: "Amazon Linux" }));
  const web = go((t) => aws.runInstance(t, { name: "web", subnetId: pub, os: "Windows", associatePublicIp: true }));
  go((t) => aws.createBucket(t, { name: "shop-data" }));
  go((t) => aws.createBucket(t, { name: "logs.example" }));
  return { t, vpc, pub, priv, igw, main, nat, table, app, web };
}
const withEndpoint = (n: ReturnType<typeof build>, routeTableIds: string[], policy?: aws.EndpointPolicy) => {
  const r = aws.createVpcEndpoint(n.t, { name: "s3", vpcId: n.vpc, service: "s3", routeTableIds, policy });
  return { t: ok(r), id: (r as { id: string }).id };
};
const to = (source: string, port = 443): aws.AwsWalkRequest => ({ source, destinationIp: S3.address, protocol: "tcp", port });
const out = (t: aws.AwsTopology, id: string, line: string) => aws.runAwsCommand(t, id, line).lines.join("\n");
const kinds = (tr: aws.AwsTrace) => tr.steps.map((s) => s.kind);

describe("gateway endpoints", () => {
  it("add a route to the service's prefix list in the chosen route tables, and take it away again", () => {
    const n = build();
    const { t, id } = withEndpoint(n, [n.table]);
    const rt = t.routeTables.find((r) => r.id === n.table)!;
    expect(aws.routesOf(t, rt).filter((r) => r.prefixListId)).toEqual([{ destination: RANGE, prefixListId: S3.list.id, target: { type: "vpc-endpoint", id } }]);
    expect(aws.routesOf(t, t.routeTables.find((r) => r.id === n.main)!).some((r) => r.prefixListId)).toBe(false);
    expect(aws.validate(t)).toEqual([]);
    for (const u of [ok(aws.setEndpointRouteTables(t, id, [])), ok(aws.deleteVpcEndpoint(t, id))]) expect(aws.routesOf(u, rt).some((r) => r.prefixListId)).toBe(false);
    expect(ok(aws.deleteVpcEndpoint(t, id))).toEqual(n.t);
  });

  it("can't have their route changed by hand", () => {
    const n = build();
    const { t } = withEndpoint(n, [n.table]);
    for (const d of [S3.list.id, RANGE]) {
      expect(code(aws.deleteRoute(t, n.table, d))).toBe("InvalidParameterValue");
      expect(code(aws.replaceRoute(t, n.table, d, { natGatewayId: n.nat }))).toBe("InvalidParameterValue");
    }
  });

  it("have one route for each service in a table", () => {
    const n = build();
    const { t, id } = withEndpoint(n, [n.table]);
    expect(code(aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "s3", routeTableIds: [n.table] }))).toBe("RouteAlreadyExists");
    const second = aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "s3", routeTableIds: [n.main] });
    expect(code(aws.setEndpointRouteTables(ok(second), id, [n.table, n.main]))).toBe("RouteAlreadyExists");
    expect(aws.routesOf(ok(aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "dynamodb", routeTableIds: [n.table] })), t.routeTables.find((r) => r.id === n.table)!).filter((r) => r.prefixListId)).toHaveLength(2);
    expect(aws.validate({ ...t, vpcEndpoints: [...t.vpcEndpoints, { ...t.vpcEndpoints[0], id: "vpce-2" }] }).map((e) => e.code)).toEqual(["RouteAlreadyExists"]);
  });

  it("refuse what isn't there, another VPC's table, and the 21st in the Region", () => {
    const n = build();
    const other = ok(aws.createVpc(n.t, { cidr: "10.9.0.0/16" }));
    const make = (t: aws.AwsTopology, input: Partial<Parameters<typeof aws.createVpcEndpoint>[1]>) => aws.createVpcEndpoint(t, { vpcId: n.vpc, service: "s3", ...input });
    expect(code(make(n.t, { vpcId: "vpc-0" }))).toBe("InvalidVpcID.NotFound");
    expect(code(make(n.t, { service: "sqs" as "s3" }))).toBe("InvalidServiceName");
    expect(code(make(n.t, { routeTableIds: ["rtb-0"] }))).toBe("InvalidRouteTableID.NotFound");
    expect(code(make(other, { routeTableIds: [other.vpcs[1].mainRouteTableId] }))).toBe("InvalidParameterValue");
    let t = n.t;
    for (let k = 0; k < 20; k++) t = ok(make(t, {}));
    expect(code(make(t, {}))).toBe("VpcEndpointLimitExceeded");
    for (const r of [aws.deleteVpcEndpoint(t, "vpce-0"), aws.setEndpointPolicy(t, "vpce-0", undefined), aws.setEndpointRouteTables(t, "vpce-0", [])]) expect(code(r)).toBe("InvalidVpcEndpointId.NotFound");
  });

  it("go with their VPC, and leave a route table that's deleted", () => {
    const n = build();
    const spare = aws.createRouteTable(n.t, { vpcId: n.vpc });
    const { t } = withEndpoint({ ...n, t: ok(spare) }, [n.table, (spare as { id: string }).id]);
    expect(ok(aws.deleteRouteTable(t, (spare as { id: string }).id)).vpcEndpoints[0].routeTableIds).toEqual([n.table]);
    let e = ok(aws.createVpc(aws.emptyTopology(), { cidr: "10.0.0.0/16" }));
    e = ok(aws.createVpcEndpoint(e, { vpcId: e.vpcs[0].id, service: "s3", routeTableIds: [e.vpcs[0].mainRouteTableId] }));
    expect(ok(aws.deleteVpc(e, e.vpcs[0].id)).vpcEndpoints).toEqual([]);
  });

  it("count towards the route table's quota", () => {
    const n = build();
    const full = { ...n.t, routeTables: n.t.routeTables.map((r) => (r.id === n.table ? { ...r, routes: Array.from({ length: 499 }, (_, k): aws.Route => ({ destination: `11.${k >> 8}.${k & 255}.0/24`, target: { type: "nat-gateway", id: n.nat } })) } : r)) };
    expect(code(aws.createVpcEndpoint(full, { vpcId: n.vpc, service: "s3", routeTableIds: [n.table] }))).toBe("RouteLimitExceeded");
  });
});

describe("the way to S3", () => {
  it("is the NAT gateway without an endpoint, and the endpoint with one", () => {
    const n = build();
    const before = aws.walk(n.t, to(n.app));
    expect(before.ok && before.path.includes(n.nat) && before.path.includes(aws.INTERNET)).toBe(true);
    const { t, id } = withEndpoint(n, [n.table]);
    const after = aws.walk(t, to(n.app));
    expect(after.ok).toBe(true);
    expect(after.path).toEqual([n.app, id]);
    expect(after.egressIp).toBeUndefined();
    expect(kinds(after)).toEqual(["security-group", "network-acl", "route-table", "vpc-endpoint", "service", "network-acl"]);
    expect(after.steps[4].detail).toContain(t.instances[0].networkInterface.privateIp);
    // Only for S3, and only for the subnets of that table.
    expect(aws.walk(t, { ...to(n.app), destinationIp: DDB.address }).path).toContain(n.nat);
    expect(aws.walk(t, to(n.web)).path).toContain(aws.INTERNET);
  });

  it("needs no internet gateway or NAT gateway", () => {
    const n = build();
    const bare = ok(aws.deleteRoute(n.t, n.table, ALL));
    expect(aws.walk(bare, to(n.app)).ok).toBe(false);
    expect(aws.walk(withEndpoint({ ...n, t: bare }, [n.table]).t, to(n.app)).ok).toBe(true);
  });

  it("is a route someone added for exactly the same range, and otherwise the most specific one", () => {
    const n = build();
    const { t, id } = withEndpoint(n, [n.table]);
    const via = (destination: string) => aws.walk(ok(aws.createRoute(t, n.table, { destination, natGatewayId: n.nat })), to(n.app)).path;
    expect(via(RANGE)).toContain(n.nat);
    expect(via(`${S3.address}/32`)).toContain(n.nat);
    expect(via("198.51.100.0/24")).toEqual([n.app, id]);
  });

  it("goes past security groups and network ACLs, both ways", () => {
    const n = build();
    const { t } = withEndpoint(n, [n.table]);
    const sg = t.securityGroups[0];
    const shut = ok(aws.deleteSecurityGroupRule(t, sg.id, "outbound", sg.outbound[0].id));
    expect(aws.walk(shut, to(n.app)).steps.at(-1)!.kind).toBe("security-group");
    const open = ok(aws.addSecurityGroupRule(shut, sg.id, "outbound", { protocol: "tcp", from: 443, to: 443, peer: { prefixListId: S3.list.id } }));
    expect(aws.walk(open, to(n.app)).ok).toBe(true);
    expect(aws.walk(open, { ...to(n.app), destinationIp: DDB.address }).ok).toBe(false);
    expect(aws.validate(open)).toEqual([]);
    expect(aws.ruleCount(open, open.securityGroups[0].outbound)).toBe(1);
    const acl = t.networkAcls[0].id;
    const deny = (direction: aws.Direction) => aws.walk(ok(aws.addNetworkAclEntry(t, acl, direction, { number: 50, protocol: "tcp", from: 0, to: 65535, cidr: RANGE, action: "deny" })), to(n.app));
    expect(deny("outbound").steps.at(-1)).toMatchObject({ kind: "network-acl", verdict: "fail" });
    expect(deny("inbound").steps.at(-1)).toMatchObject({ kind: "network-acl", verdict: "fail", reply: true });
  });

  it("carries only TCP and ping", () => {
    const n = build();
    const { t } = withEndpoint(n, [n.table]);
    expect(aws.walk(t, { source: n.app, destinationIp: S3.address, protocol: "icmp" }).ok).toBe(true);
    expect(aws.walk(t, { source: n.app, destinationIp: S3.address, protocol: "udp", port: 443 }).steps.at(-1)!.code).toBe("VPCE_GATEWAY_PROTOCOL_RESTRICTION");
    expect(aws.walk(t, to(n.app, 80)).ok).toBe(true);
    expect(aws.walk(t, to(n.app, 22)).steps.at(-1)!.code).toBe("not-simulated");
  });

  it("isn't simulated for a NAT gateway whose own subnet has the endpoint route", () => {
    const n = build();
    const tr = aws.walk(withEndpoint(n, [n.main]).t, to(n.app));
    expect(tr.steps.at(-1)).toMatchObject({ kind: "vpc-endpoint", code: "not-simulated" });
    expect(tr.summary).toContain("instance's own route table");
  });

  it("can't be shared with another VPC, by peering or through a transit gateway", () => {
    const n = build();
    let { t } = withEndpoint(n, [n.main, n.table]);
    const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = f(t); t = ok(r); return (r as { id?: string }).id!; };
    const vpc = go((t) => aws.createVpc(t, { name: "far", cidr: "10.5.0.0/16" }));
    const subnet = go((t) => aws.createSubnet(t, { vpcId: vpc, cidr: "10.5.1.0/24" }));
    const far = go((t) => aws.runInstance(t, { name: "far", subnetId: subnet }));
    const main = t.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
    const p = go((t) => aws.createPeeringConnection(t, { vpcId: vpc, peerVpcId: n.vpc }));
    go((t) => aws.acceptPeeringConnection(t, p));
    go((t) => aws.createRoute(t, main, { destination: RANGE, vpcPeeringConnectionId: p }));
    expect(aws.walk(t, to(far)).steps.at(-1)!.code).toBe("PCX_REQUIRES_ADDRESS_IN_VPC_CIDR");
    const tgw = go((t) => aws.createTransitGateway(t, { name: "hub" }));
    go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: vpc, subnetIds: [subnet] }));
    const hub = go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: n.vpc, subnetIds: [n.priv] }));
    go((t) => aws.createTgwRoute(t, t.transitGatewayRouteTables[0].id, { destination: RANGE, attachmentId: hub }));
    go((t) => aws.replaceRoute(t, main, RANGE, { transitGatewayId: tgw }));
    const tr = aws.walk(t, to(far));
    expect(tr.steps.at(-1)).toMatchObject({ kind: "vpc-endpoint", code: "NO_PATH", verdict: "fail" });
  });

  it("is said to be unclear by Reachability Analyzer", () => {
    const n = build();
    const { t } = withEndpoint(n, [n.table]);
    expect(aws.analyzeReachability(t, { source: n.app, destination: S3.address, protocol: "tcp", port: 443 }).status).toBe("not-simulated");
  });
});

describe("S3 from the terminal", () => {
  it("resolves the public names, with or without an endpoint", () => {
    const n = build();
    for (const t of [n.t, withEndpoint(n, [n.table]).t]) for (const name of [S3.host, `shop-data.${S3.host}`, `no-such.${S3.host}`]) expect(aws.runAwsCommand(t, n.app, `nslookup ${name}`).lookup).toEqual({ name, addresses: [S3.address] });
    expect(aws.runAwsCommand(n.t, n.app, `nslookup ${DDB.host}`).lookup!.addresses).toEqual([DDB.address]);
  });

  it("says which way a request went", () => {
    const n = build();
    expect(out(n.t, n.app, "aws s3 ls s3://shop-data")).toContain(`over the public endpoint, from ${n.t.elasticIps[0].publicIp}`);
    const { t, id } = withEndpoint(n, [n.table]);
    const r = aws.runAwsCommand(t, n.app, "aws s3 ls s3://shop-data/");
    expect(r.lines.join()).toContain("through the gateway endpoint s3");
    expect(r.test!.trace.path).toEqual([n.app, id]);
    expect(out(t, n.app, "aws s3 ls s3://logs.example")).toContain("it worked");
    expect(out(t, n.app, "aws s3 ls s3://nothing-here")).toContain("(NoSuchBucket)");
    expect(out(t, n.web, "aws s3 ls s3://shop-data")).toContain("public endpoint");
    for (const line of ["aws", "aws ec2 describe-vpcs", "aws s3 ls", "aws s3 ls s3://shop-data --region eu-west-1"]) expect(out(t, n.app, line), line).toContain("only 'aws s3 ls");
    expect(out(t, n.app, "aws s3 ls s3://UPPER")).toContain("can't be a bucket's name");
    expect(aws.exampleCommands(t, t.instances[0])).toContain("aws s3 ls s3://shop-data");
  });

  it("times out without a way there", () => {
    const n = build();
    expect(out(ok(aws.deleteRoute(n.t, n.table, ALL)), n.app, "aws s3 ls s3://shop-data")).toContain("Connect timeout on endpoint URL");
  });

  it("curl has no credentials, so S3 refuses it", () => {
    const n = build();
    const { t } = withEndpoint(n, [n.table]);
    for (const url of [`https://shop-data.${S3.host}/a.txt`, `https://${S3.host}/shop-data/a.txt`, `http://logs.example.${S3.host}/`]) expect(out(t, n.app, `curl ${url}`), url).toContain("<Code>AccessDenied</Code>");
    expect(out(t, n.app, `curl -v https://gone.${S3.host}/`)).toContain("404 Not Found");
    expect(out(t, n.app, `curl https://logs.example.${S3.host}/`)).toContain("curl: (60)");
    expect(out(t, n.app, `curl https://${DDB.host}/`)).toContain("the connection to Amazon DynamoDB works, over the public endpoint");
  });
});

describe("endpoint policies", () => {
  const only: aws.EndpointPolicy = { effect: "Allow", buckets: ["shop-data"] };
  it("allow or deny buckets on the way through the endpoint, and nowhere else", () => {
    const n = build();
    const ls = (t: aws.AwsTopology, id: string, b: string) => /AccessDenied|NoSuchBucket|it worked/.exec(out(t, id, `aws s3 ls s3://${b}`))![0];
    const allow = withEndpoint(n, [n.table], only);
    expect([ls(allow.t, n.app, "shop-data"), ls(allow.t, n.app, "logs.example"), ls(allow.t, n.web, "logs.example")]).toEqual(["it worked", "AccessDenied", "it worked"]);
    const deny = ok(aws.setEndpointPolicy(allow.t, allow.id, { ...only, effect: "Deny" }));
    expect([ls(deny, n.app, "shop-data"), ls(deny, n.app, "logs.example")]).toEqual(["AccessDenied", "it worked"]);
    expect(ls(ok(aws.setEndpointPolicy(deny, allow.id, undefined)), n.app, "shop-data")).toBe("it worked");
    // The connection itself still works.
    expect(aws.walk(deny, to(n.app)).ok).toBe(true);
  });

  it("are written as AWS's own examples", () => {
    expect(aws.policyDocument(undefined)).toEqual({ Statement: [{ Effect: "Allow", Principal: "*", Action: "*", Resource: "*" }] });
    expect(aws.policyDocument(only).Statement).toEqual([{ Effect: "Allow", Principal: "*", Action: "s3:*", Resource: ["arn:aws:s3:::shop-data", "arn:aws:s3:::shop-data/*"] }]);
    expect(aws.policyDocument({ ...only, effect: "Deny" }).Statement.map((s) => s.Effect)).toEqual(["Allow", "Deny"]);
  });

  it("refuse an empty list, a wrong name, one that's too long, and DynamoDB", () => {
    const n = build();
    const make = (buckets: string[], service: aws.EndpointService = "s3") => code(aws.createVpcEndpoint(n.t, { vpcId: n.vpc, service, policy: { effect: "Allow", buckets } }));
    for (const [b, s] of [[[" "], "s3"], [["Bad_Name"], "s3"], [Array.from({ length: 200 }, (_, k) => `${"b".repeat(50)}${k}`), "s3"], [["shop-data"], "dynamodb"]] as [string[], aws.EndpointService][]) expect(make(b, s)).toBe("InvalidPolicyDocument");
    expect(make(["shop-data", "shop-data "])).toBeUndefined();
  });
});

describe("buckets", () => {
  it("follow the naming rules", () => {
    for (const bad of ["ab", "a".repeat(64), "Shop", "a_b", "-ab", "ab-", "a..b", "192.168.5.4", "xn--abc", "sthree-abc", "amzn-s3-demo-abc", "abc-s3alias", "abc--ol-s3", "abc.mrap", "abc--x-s3", "abc--table-s3", "abc-an"]) expect(code(aws.createBucket(aws.emptyTopology(), { name: bad })), bad).toBe("InvalidBucketName");
    for (const good of ["abc", "a".repeat(63), "my.bucket-1", "1.2.3"]) expect(code(aws.createBucket(aws.emptyTopology(), { name: good })), good).toBeUndefined();
  });
  it("have one owner of a name, take tags, and can be deleted and found", () => {
    const { t } = build();
    expect(code(aws.createBucket(t, { name: "shop-data" }))).toBe("BucketAlreadyOwnedByYou");
    expect(ok(aws.setTags(t, "shop-data", [{ key: "team", value: "x" }])).buckets[0].tags).toHaveLength(1);
    expect(ok(aws.deleteBucket(t, "shop-data")).buckets.map((b) => b.id)).toEqual(["logs.example"]);
    expect(code(aws.deleteBucket(t, "gone"))).toBe("NoSuchBucket");
    expect(awsSearch("shop-data", t).map((h) => h.to)).toEqual(["#/aws/buckets/shop-data"]);
  });
});

describe("export", () => {
  const n = build();
  let t = withEndpoint(n, [n.table, n.main], { effect: "Deny", buckets: ["shop-data"] }).t;
  t = ok(aws.createSecurityGroup(t, { vpcId: n.vpc, name: "s3-only", description: "S3" }));
  t = ok(aws.addSecurityGroupRule(t, t.securityGroups.at(-1)!.id, "outbound", { protocol: "tcp", from: 443, to: 443, peer: { prefixListId: S3.list.id } }));

  it("to CloudFormation, with AWS's prefix list as a parameter", () => {
    const text = aws.toCloudFormation(t);
    survives(t);
    const doc = yamlToJs(parseYaml(text)) as { Parameters: Record<string, unknown>; Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    const of = (type: string) => Object.values(doc.Resources).filter((r) => r.Type === type).map((r) => r.Properties);
    const [e] = of("AWS::EC2::VPCEndpoint");
    expect(e).toMatchObject({ VpcEndpointType: "Gateway", ServiceName: "com.amazonaws.eu-west-2.s3", RouteTableIds: [{ Ref: "RouteTablePrivate" }, expect.anything()] });
    expect(e.PolicyDocument).toEqual(aws.policyDocument(t.vpcEndpoints[0].policy));
    expect(of("AWS::S3::Bucket")).toEqual([{ BucketName: "shop-data" }, { BucketName: "logs.example" }]);
    const parameter = Object.keys(doc.Parameters).find((p) => /PrefixListId/.test(p))!;
    expect(text).toContain(`--parameter-overrides ${parameter}=<pl-...>`);
    expect(JSON.stringify(of("AWS::EC2::SecurityGroup"))).toContain(`"DestinationPrefixListId":{"Ref":"${parameter}"}`);
    expect(text).not.toContain(S3.list.id);
    // Every Ref leads somewhere.
    for (const [, id] of text.matchAll(/Ref: (\S+)/g)) expect({ ...doc.Resources, ...doc.Parameters }, id).toHaveProperty(id);
  });

  it("to CloudFormation when only an endpoint uses the main route table", () => {
    let u = ok(aws.createVpc(aws.emptyTopology(), { cidr: "10.0.0.0/16" }));
    u = ok(aws.createVpcEndpoint(u, { vpcId: u.vpcs[0].id, service: "dynamodb", routeTableIds: [u.vpcs[0].mainRouteTableId] }));
    const doc = yamlToJs(parseYaml(aws.toCloudFormation(u))) as { Resources: Record<string, { Type: string }> };
    expect(Object.values(doc.Resources).map((r) => r.Type).sort()).toEqual(["AWS::EC2::RouteTable", "AWS::EC2::VPC", "AWS::EC2::VPCEndpoint"]);
  });

  it("to Terraform, which looks the list up by its name", () => {
    const text = aws.toTerraform(t);
    expect(() => parseHcl(text)).not.toThrow();
    expect(text).toContain('data "aws_ec2_managed_prefix_list" "s3"');
    expect(text).toMatch(/prefix_list_id\s+= data\.aws_ec2_managed_prefix_list\.s3\.id/);
    expect(text).toMatch(/route_table_ids\s+= \[aws_route_table\.private\.id, aws_default_route_table\.main\.id\]/);
    expect(text).toContain("jsonencode({");
    expect(text).not.toContain(S3.list.id);
  });
});
