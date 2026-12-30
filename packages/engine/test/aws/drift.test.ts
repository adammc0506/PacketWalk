// Drift detection of CloudFormation stacks. The quoted rules and their pages are in drift.ts.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";
import { AWS_LABS } from "../../../../apps/web/src/aws/labs";
import { OTHERS } from "./stackFixtures";
import { STACK_SAMPLES } from "../../../../apps/web/src/aws/stackSamples";

type T = aws.AwsTopology;
const ok = (r: aws.Result): { t: T; id: string } => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return { t: r.topology, id: r.id! }; };
const why = (r: aws.Result): string => (r.error ? `${r.error.code}: ${r.error.message}` : "allowed");
const last = (t: T) => t.stacks[t.stacks.length - 1];
const create = (template: string, t: T = aws.emptyTopology(), name = "app"): T => { const n = ok(aws.createStack(t, { name, template, acknowledgeIam: true })).t; expect([last(n).status, last(n).reason]).toEqual(["CREATE_COMPLETE", undefined]); return n; };
const detect = (t: T, logicalId?: string) => last(ok(aws.detectDrift(t, last(t).id, logicalId)).t).drift!;
const idOf = (t: T, logicalId: string) => last(t).resources.find((r) => r.logicalId === logicalId)!.id!;
/** "Web MODIFIED", for what isn't as it was. */
const drifted = (d: aws.StackDrift) => Object.entries(d.resources).filter(([, r]) => !["IN_SYNC", "NOT_CHECKED"].includes(r.status)).map(([id, r]) => `${id} ${r.status}`);
const found = (d: aws.StackDrift, id: string) => d.resources[id].differences.map((x) => [x.type, x.path, x.expected, x.actual]);

const NET = `Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties: { CidrBlock: 10.0.0.0/16, Tags: [{ Key: Name, Value: shop }, { Key: Team, Value: web }] }
  Igw: { Type: AWS::EC2::InternetGateway }
  Attachment: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw } }
  Subnet:
    Type: AWS::EC2::Subnet
    Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/24 }
  Table: { Type: AWS::EC2::RouteTable, Properties: { VpcId: !Ref Vpc } }
  Out: { Type: AWS::EC2::Route, DependsOn: Attachment, Properties: { RouteTableId: !Ref Table, DestinationCidrBlock: 0.0.0.0/0, GatewayId: !Ref Igw } }
  Use: { Type: AWS::EC2::SubnetRouteTableAssociation, Properties: { SubnetId: !Ref Subnet, RouteTableId: !Ref Table } }
  Web:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: web
      VpcId: !Ref Vpc
      SecurityGroupIngress: [{ IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: 0.0.0.0/0 }, { IpProtocol: "6", FromPort: 443, ToPort: 443, CidrIp: 0.0.0.0/0 }]
  FromApp: { Type: AWS::EC2::SecurityGroupIngress, Properties: { GroupId: !Ref Web, IpProtocol: tcp, FromPort: 8080, ToPort: 8080, CidrIp: 10.0.0.0/8 } }
  Bare: { Type: AWS::EC2::SecurityGroup, Properties: { GroupDescription: bare, VpcId: !Ref Vpc } }
  Server:
    Type: AWS::EC2::Instance
    Properties: { ImageId: ami-ubuntu, SubnetId: !Ref Subnet, SecurityGroupIds: [!Ref Web] }
  Files: { Type: AWS::S3::Bucket }
`;
const ssh = { protocol: "tcp", from: 22, to: 22, peer: { cidr: "0.0.0.0/0" } };

describe("a stack that nobody touched", () => {
  it("is IN_SYNC, and types without drift detection are NOT_CHECKED", () => {
    const t = create(NET);
    expect(last(t).drift).toBeUndefined();
    const d = detect(t);
    expect(d.status).toBe("IN_SYNC");
    expect(Object.entries(d.resources).filter(([, r]) => r.status !== "IN_SYNC").map(([id, r]) => [id, r.status])).toEqual([["Attachment", "NOT_CHECKED"], ["Use", "NOT_CHECKED"], ["FromApp", "NOT_CHECKED"]]);
    // It only looks.
    expect({ ...ok(aws.detectDrift(t, last(t).id)).t, stacks: [] }).toEqual({ ...t, stacks: [] });
    // "no resources that support drift detection will also have a status of IN_SYNC"
    const only = create(`Resources:\n  Rule: { Type: AWS::EC2::SecurityGroupIngress, Properties: { GroupId: ${idOf(t, "Bare")}, IpProtocol: "-1", CidrIp: 10.0.0.0/8 } }\n`, t, "rules");
    expect(detect(only).status).toBe("IN_SYNC");
  });

  const networks: [string, string][] = [["everything", OTHERS], ...STACK_SAMPLES.filter((x) => x.id === "network").map((x): [string, string] => [x.id, x.template]), ...[...AWS_GALLERY.filter((g) => g.id !== "empty").map((g) => [g.id, g.build()] as const), ...AWS_LABS.map((l) => [`lab ${l.id}`, l.template()] as const)].map(([id, t]): [string, string] => [id, aws.toCloudFormation(t.organization ? aws.accountView(t, aws.ACCOUNT_ID) : t)])];
  const types = new Set<string>();
  for (const [id, template] of networks) it(`whatever is in it: ${id}`, () => {
    let t = create(template);
    const all = last(t).resources, d = detect(t);
    for (const x of all) types.add(x.type);
    expect([d.status, drifted(d), Object.values(d.resources).flatMap((x) => x.differences)]).toEqual(["IN_SYNC", [], []]);
    // A tag on everything: it's drift where the template has tags, and only there.
    const tagged: string[] = [];
    for (const x of all) {
      const had = x.properties.Tags as { Key: string; Value: string }[] | undefined, n = x.id && aws.supportsDrift(x.type) && aws.setTags(t, x.id, [...(had ?? []).map((g) => ({ key: g.Key, value: g.Value })), { key: "By", value: "hand" }]);
      if (!n || n.error) continue;
      t = n.topology;
      if (had) tagged.push(`${x.logicalId} MODIFIED`);
    }
    expect(drifted(detect(t)).sort()).toEqual(tagged.sort());
  });
  it("and those have nearly every type", () => {
    // A share needs an organization that shares: that's the next test.
    expect(aws.IMPORTED_TYPES.filter((x) => aws.supportsDrift(x) && !types.has(x))).toEqual(["AWS::RAM::ResourceShare"]);
  });
  it("a resource share, and a stack in a member account", () => {
    let t = ok(aws.enableOrganizationSharing(ok(aws.createOrganization(aws.emptyTopology())).t)).t;
    const { t: with2, id: unit } = ok(aws.createOrganizationalUnit(t, { name: "Dev", parentId: t.organization!.rootId }));
    t = create(`Resources:
  Hub: { Type: AWS::EC2::TransitGateway }
  Share: { Type: AWS::RAM::ResourceShare, Properties: { Name: hub, AllowExternalPrincipals: false, ResourceArns: [!Sub "arn:aws:ec2:\${AWS::Region}:\${AWS::AccountId}:transit-gateway/\${Hub}"], Principals: ["${aws.organizationArn(with2.organization!, unit)}"] } }
`, with2);
    expect(detect(t).status).toBe("IN_SYNC");
    t = { ...t, resourceShares: t.resourceShares.map((x) => ({ ...x, principals: [] })) };
    expect(found(detect(t), "Share").map(([type, path]) => [type, path])).toEqual([["REMOVE", "/Principals/0"]]);

    const { t: more, id: account } = ok(aws.createAccount(with2, { name: "dev", email: "dev@example.com" }));
    const view = aws.accountView(more, account), mine = create(OTHERS, view);
    expect([detect(mine).status, drifted(detect(mine))]).toEqual(["IN_SYNC", []]);
  });

  it("knows every type that can be made", () => { expect(aws.IMPORTED_TYPES.filter((x) => !aws.canDetectDrift(x))).toEqual([]); });
});

describe("what changed outside the stack", () => {
  it("a value, something more, something less", () => {
    let t = create(NET);
    const web = idOf(t, "Web"), group = () => t.securityGroups.find((g) => g.id === web)!;
    t = ok(aws.setTags(t, idOf(t, "Vpc"), [{ key: "Name", value: "store" }, { key: "By", value: "sam" }])).t;
    t = ok(aws.addSecurityGroupRule(t, web, "inbound", ssh)).t;
    t = ok(aws.deleteSecurityGroupRule(t, web, "inbound", group().inbound.find((r) => r.from === 443)!.id)).t;
    const d = detect(t);
    expect([d.status, drifted(d)]).toEqual(["DRIFTED", ["Vpc MODIFIED", "Web MODIFIED"]]);
    expect(found(d, "Vpc")).toEqual([["NOT_EQUAL", "/Tags/0/Value", '"shop"', '"store"'], ["REMOVE", "/Tags/1", '{"Key":"Team","Value":"web"}', undefined], ["ADD", "/Tags/1", undefined, '{"Key":"By","Value":"sam"}']]);
    // The rule on 8080 is a resource of its own (SecurityGroupIngress), so it isn't drift.
    expect(found(d, "Web").map(([type, path]) => [type, path])).toEqual([["REMOVE", "/SecurityGroupIngress/1"], ["ADD", "/SecurityGroupIngress/1"]]);
    expect(JSON.parse(found(d, "Web")[1][3]!)).toEqual({ IpProtocol: "tcp", FromPort: 22, ToPort: 22, CidrIp: "0.0.0.0/0" });
  });

  it("only \"property values that are explicitly set\" count", () => {
    let t = create(NET);
    // Bare has no SecurityGroupIngress in the template, the subnet no MapPublicIpOnLaunch and no tags.
    t = ok(aws.addSecurityGroupRule(t, idOf(t, "Bare"), "inbound", ssh)).t;
    t = ok(aws.setAutoAssignPublicIp(t, idOf(t, "Subnet"), true)).t;
    t = ok(aws.setTags(t, idOf(t, "Subnet"), [{ key: "a", value: "b" }])).t;
    expect(detect(t).status).toBe("IN_SYNC");
    // "explicitly set the property value, even if you are setting it to the default value"
    let set = create(NET.replace("CidrBlock: 10.0.1.0/24 }", "CidrBlock: 10.0.1.0/24, MapPublicIpOnLaunch: false }").replace("GroupDescription: bare, VpcId: !Ref Vpc }", "GroupDescription: bare, VpcId: !Ref Vpc, SecurityGroupIngress: [] }"));
    expect(detect(set).status).toBe("IN_SYNC");
    set = ok(aws.addSecurityGroupRule(set, idOf(set, "Bare"), "inbound", ssh)).t;
    set = ok(aws.setAutoAssignPublicIp(set, idOf(set, "Subnet"), true)).t;
    const d = detect(set);
    expect(drifted(d)).toEqual(["Subnet MODIFIED", "Bare MODIFIED"]);
    expect(found(d, "Subnet")).toEqual([["NOT_EQUAL", "/MapPublicIpOnLaunch", "false", "true"]]);
  });

  it("DELETED: a resource with an id, and a route", () => {
    let t = create(NET);
    t = ok(aws.deleteBucket(t, idOf(t, "Files"))).t;
    t = ok(aws.terminateInstance(t, idOf(t, "Server"))).t;
    t = ok(aws.deleteRoute(t, idOf(t, "Table"), "0.0.0.0/0")).t;
    const d = detect(t);
    expect(drifted(d)).toEqual(["Out DELETED", "Server DELETED", "Files DELETED"]);
    expect(d.resources.Files.differences).toEqual([]);
  });

  it("a route to something else", () => {
    let t = create(NET.replace("  Table:", "  Nat: { Type: AWS::EC2::NatGateway, Properties: { ConnectivityType: private, SubnetId: !Ref Subnet } }\n  Table:"));
    t = ok(aws.replaceRoute(t, idOf(t, "Table"), "0.0.0.0/0", { natGatewayId: idOf(t, "Nat") })).t;
    expect(found(detect(t), "Out")).toEqual([["REMOVE", "/GatewayId", JSON.stringify(idOf(t, "Igw")), undefined]]);
  });

  /** The network as `to` makes it, and the stack still as `from` describes it. */
  const between = (from: string, to: string): aws.StackDrift => {
    const before = create(from), n = ok(aws.updateStack(before, last(before).id, { template: to, acknowledgeIam: true })).t;
    expect([last(n).status, last(n).reason]).toEqual(["UPDATE_COMPLETE", undefined]);
    return detect({ ...n, stacks: before.stacks });
  };
  it("every kind of resource", () => {
    for (const [from, to, expected] of [
      ["Entries: [{ Cidr: 198.51.100.0/24 }]", "Entries: [{ Cidr: 198.51.100.0/24 }, { Cidr: 192.0.2.0/24 }]", ["Offices ADD /Entries/1"]],
      ["Targets: [{ Id: !Ref Server }]", "Targets: [{ Id: !Ref Server, Port: 8080 }]", ["Targets REMOVE /Targets/0", "Targets ADD /Targets/0"]],
      ["Protocol: HTTP, Port: 80, DefaultActions", "Protocol: HTTP, Port: 81, DefaultActions", ["Listener NOT_EQUAL /Port"]],
      ['Values: ["/old"]', 'Values: ["/older"]', ["Rule NOT_EQUAL /Conditions"]],
      ["StatusCode: \"404\"", "StatusCode: \"410\"", ["Rule NOT_EQUAL /Actions"]],
      ["Addresses: [203.0.113.0/24]", "Addresses: [203.0.113.0/25]", ["Blocked REMOVE /Addresses/0", "Blocked ADD /Addresses/0"]],
      ["DefaultAction: { Allow: {} }", "DefaultAction: { Block: {} }", ["Acl NOT_EQUAL /DefaultAction"]],
      ["Action: { Block: {} }", "Action: { Count: {} }", ["Acl NOT_EQUAL /Rules"]],
      ["DistributionConfig: { Enabled: true", "DistributionConfig: { Enabled: false", ["Site NOT_EQUAL /DistributionConfig/Enabled"]],
      ["ViewerProtocolPolicy: redirect-to-https", "ViewerProtocolPolicy: https-only", ["Site NOT_EQUAL /DistributionConfig/DefaultCacheBehavior"]],
      ["DomainName: corp.example,", "DomainName: corp.example, Tags: [{ Key: a, Value: b }],", []],
      ['Action: "s3:GetObject", Resource: "*"', 'Action: "s3:PutObject", Resource: "*"', ["Policy NOT_EQUAL /PolicyDocument"]],
      ["ManagedPolicyArns: [!Ref Policy]", "ManagedPolicyArns: []", ["Reader REMOVE /ManagedPolicyArns/0"]],
      ["EnableDnsHostnames: false", "EnableDnsHostnames: true", ["Vpc NOT_EQUAL /EnableDnsHostnames"]],
      ["SecurityGroupIds: [!Ref Web]", "SecurityGroupIds: [!GetAtt Vpc.DefaultSecurityGroup]", ["Server REMOVE /SecurityGroupIds/0", "Server ADD /SecurityGroupIds/0"]],
      // A record set isn't on AWS's list.
      ["TTL: 60", "TTL: 300", []],
    ] as [string, string, string[]][]) {
      const base = OTHERS.replace("CidrBlock: 10.0.0.0/16 }", "CidrBlock: 10.0.0.0/16, EnableDnsHostnames: false }");
      expect(base).toContain(from);
      const d = between(base, base.replace(from, to));
      expect([from, Object.entries(d.resources).flatMap(([id, r]) => r.differences.map((x) => `${id} ${x.type} ${x.path}`))]).toEqual([from, expected]);
    }
  });
  it("the gallery's: resolvers, Direct Connect, firewalls, transit gateways and load balancers", () => {
    for (const [id, from, to, expected] of [
      ["resolver-outbound", 'Ip: "192.168.1.53"', 'Ip: "192.168.1.54"', "AWS::Route53Resolver::ResolverRule"],
      ["direct-connect-transit", '- "10.0.0.0/8"', '- "10.0.0.0/8"\n        - "172.16.0.0/12"', "AWS::DirectConnect::DirectConnectGatewayAssociation"],
      ["direct-connect-transit", "VirtualInterfaceName: data-centre", "VirtualInterfaceName: other", "AWS::DirectConnect::TransitVirtualInterface"],
      ["central-inspection", /ApplianceModeSupport: "?enable"?/, "ApplianceModeSupport: disable", "AWS::EC2::TransitGatewayVpcAttachment"],
    ] as [string, string | RegExp, string, string][]) {
      const source = aws.toCloudFormation(AWS_GALLERY.find((g) => g.id === id)!.build()), other = source.replace(from, to);
      expect([id, from, other === source]).toEqual([id, from, false]);
      const d = between(source, other), stack = last(create(source));
      expect([id, drifted(d).map((x) => stack.resources.find((r) => r.logicalId === x.split(" ")[0])!.type)]).toEqual([id, [expected]]);
    }
  });
});

describe("detecting", () => {
  it("one resource updates the status of the stack, both ways", () => {
    let t = create(NET);
    const id = last(t).id, vpc = idOf(t, "Vpc"), tags = t.vpcs[0].tags;
    // Nothing is known about the others yet.
    expect(detect(t, "Vpc").status).toBe("NOT_CHECKED");
    t = ok(aws.setTags(ok(aws.detectDrift(t, id)).t, vpc, [])).t;
    // What was found stays until somebody looks again.
    expect(last(t).drift!.status).toBe("IN_SYNC");
    t = ok(aws.detectDrift(t, id, "Vpc")).t;
    expect(last(t).drift!.status).toBe("DRIFTED");
    // "If you set that resource back to its expected property values, and then detect drift on the resource again, CloudFormation will update both"
    t = ok(aws.detectDrift(ok(aws.setTags(t, vpc, tags)).t, id, "Vpc")).t;
    expect(last(t).drift!.status).toBe("IN_SYNC");
    expect(why(aws.detectDrift(t, id, "Use"))).toMatch(/doesn't support drift detection/);
    expect(why(aws.detectDrift(t, id, "Nothing"))).toMatch(/no resource called Nothing/);
  });

  it("is for stacks that were created or updated, and an update forgets the result", () => {
    const t = create(NET), id = last(t).id, looked = ok(aws.detectDrift(t, id)).t;
    expect(last(ok(aws.updateStack(looked, id, { template: NET.replace("Value: shop", "Value: store") })).t).drift).toBeUndefined();
    const broken = ok(aws.createStack(aws.emptyTopology(), { name: "a", template: STACK_SAMPLES.find((s) => s.id === "fails")!.template })).t;
    expect(why(aws.detectDrift(broken, last(broken).id))).toMatch(/is in ROLLBACK_COMPLETE|it's in ROLLBACK_COMPLETE/);
    expect(why(aws.detectDrift(ok(aws.deleteStack(t, id)).t, id))).toMatch(/There's no stack/);
  });

  it("needs the permissions on the page", () => {
    const who = (...Action: string[]) => { let t = create(NET); t = ok(aws.createPolicy(t, { name: "p", document: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action, Resource: "*" }] }) })).t; const u = ok(aws.createUser(t, { name: "sam", policyArns: [aws.arnOfPolicy(t.iamPolicies[0])] })); return { ...u.t, signedInAs: u.id }; };
    const run = (t: T) => why(aws.detectDrift(t, last(t).id)), three = ["cloudformation:DetectStackDrift", "cloudformation:DetectStackResourceDrift", "cloudformation:BatchDescribeTypeConfigurations"];
    expect(run(who("ec2:*"))).toMatch(/not authorized to perform: cloudformation:DetectStackDrift/);
    expect(run(who(three[0], three[1]))).toMatch(/BatchDescribeTypeConfigurations/);
    expect(run(who(...three))).toMatch(/ec2:DescribeInstances/);
    expect(run(who(...three, "ec2:Describe*"))).toBe("allowed");
  });
});
