// CloudFormation stacks. The quoted rules and their pages are in stacks.ts and stackDeletion.ts.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { canDelete } from "../../src/aws/stackDeletion";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";
import { AWS_LABS } from "../../../../apps/web/src/aws/labs";
import { STACK_SAMPLES } from "../../../../apps/web/src/aws/stackSamples";

type T = aws.AwsTopology;
const ok = (r: aws.Result): { t: T; id: string } => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return { t: r.topology, id: r.id! }; };
const why = (r: aws.Result): string => (r.error ? `${r.error.code}: ${r.error.message}` : "allowed");
const last = (t: T) => t.stacks[t.stacks.length - 1];
const create = (template: string, more: Partial<aws.CreateStackInput> = {}, t: T = aws.emptyTopology()) => aws.createStack(t, { name: "app", template, ...more });
/** Everything in the network but the stacks. */
const rest = (t: T) => ({ ...t, stacks: [] });
const sample = (id: string) => STACK_SAMPLES.find((s) => s.id === id)!.template;
const status = (s: aws.CfnStack) => Object.fromEntries(s.resources.map((r) => [r.logicalId, r.status]));

const VPC = "Resources:\n  Vpc:\n    Type: AWS::EC2::VPC\n    Properties:\n      CidrBlock: 10.0.0.0/16\n";
const SUBNET = "  Subnet:\n    Type: AWS::EC2::Subnet\n    Properties:\n      VpcId: !Ref Vpc\n      CidrBlock: 10.0.1.0/24\n";

/** What the starters don't have: the other types. */
const OTHERS = `
Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  More: { Type: AWS::EC2::VPCCidrBlock, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.1.0.0/16 } }
  SubnetA: { Type: AWS::EC2::Subnet, DependsOn: More, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.1.1.0/24, AvailabilityZone: eu-west-2a } }
  SubnetB: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.2.0/24, AvailabilityZone: eu-west-2b } }
  Igw: { Type: AWS::EC2::InternetGateway }
  Attachment: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw } }
  EdgeTable: { Type: AWS::EC2::RouteTable, Properties: { VpcId: !Ref Vpc } }
  Edge: { Type: AWS::EC2::GatewayRouteTableAssociation, DependsOn: Attachment, Properties: { GatewayId: !Ref Igw, RouteTableId: !Ref EdgeTable } }
  Offices: { Type: AWS::EC2::PrefixList, Properties: { PrefixListName: offices, AddressFamily: IPv4, MaxEntries: 2, Entries: [{ Cidr: 198.51.100.0/24 }] } }
  Web: { Type: AWS::EC2::SecurityGroup, Properties: { GroupDescription: web, VpcId: !Ref Vpc } }
  In: { Type: AWS::EC2::SecurityGroupIngress, Properties: { GroupId: !Ref Web, IpProtocol: tcp, FromPort: 80, ToPort: 80, SourcePrefixListId: !Ref Offices } }
  Out: { Type: AWS::EC2::SecurityGroupEgress, Properties: { GroupId: !Ref Web, IpProtocol: tcp, FromPort: 80, ToPort: 80, DestinationSecurityGroupId: !Ref Web } }
  Options: { Type: AWS::EC2::DHCPOptions, Properties: { DomainName: corp.example, DomainNameServers: [AmazonProvidedDNS] } }
  UseOptions: { Type: AWS::EC2::VPCDHCPOptionsAssociation, Properties: { VpcId: !Ref Vpc, DhcpOptionsId: !Ref Options } }
  Address: { Type: AWS::EC2::EIP, DependsOn: Attachment, Properties: { InstanceId: !Ref Server } }
  Server: { Type: AWS::EC2::Instance, Properties: { ImageId: ami-ubuntu, SubnetId: !Ref SubnetB, SecurityGroupIds: [!Ref Web] } }
  Targets: { Type: AWS::ElasticLoadBalancingV2::TargetGroup, Properties: { VpcId: !Ref Vpc, Protocol: HTTP, Port: 80, Targets: [{ Id: !Ref Server }] } }
  Balancer: { Type: AWS::ElasticLoadBalancingV2::LoadBalancer, DependsOn: Attachment, Properties: { Subnets: [!Ref SubnetA, !Ref SubnetB], SecurityGroups: [!Ref Web] } }
  Listener: { Type: AWS::ElasticLoadBalancingV2::Listener, Properties: { LoadBalancerArn: !Ref Balancer, Protocol: HTTP, Port: 80, DefaultActions: [{ Type: forward, TargetGroupArn: !Ref Targets }] } }
  Rule: { Type: AWS::ElasticLoadBalancingV2::ListenerRule, Properties: { ListenerArn: !Ref Listener, Priority: 1, Conditions: [{ Field: path-pattern, Values: ["/old"] }], Actions: [{ Type: fixed-response, FixedResponseConfig: { StatusCode: "404", ContentType: text/plain } }] } }
  Blocked: { Type: AWS::WAFv2::IPSet, Properties: { Name: blocked, Scope: REGIONAL, IPAddressVersion: IPV4, Addresses: [203.0.113.0/24] } }
  Acl: { Type: AWS::WAFv2::WebACL, Properties: { Name: acl, Scope: REGIONAL, DefaultAction: { Allow: {} }, VisibilityConfig: {}, Rules: [{ Name: block, Priority: 0, Action: { Block: {} }, VisibilityConfig: {}, Statement: { IPSetReferenceStatement: { Arn: !GetAtt Blocked.Arn } } }] } }
  UseAcl: { Type: AWS::WAFv2::WebACLAssociation, Properties: { ResourceArn: !Ref Balancer, WebACLArn: !GetAtt Acl.Arn } }
  Files: { Type: AWS::S3::Bucket }
  Access: { Type: AWS::CloudFront::OriginAccessControl, Properties: { OriginAccessControlConfig: { Name: files, OriginAccessControlOriginType: s3, SigningBehavior: always, SigningProtocol: sigv4 } } }
  Site: { Type: AWS::CloudFront::Distribution, Properties: { DistributionConfig: { Enabled: true, Origins: [{ Id: files, DomainName: !GetAtt Files.RegionalDomainName, OriginAccessControlId: !GetAtt Access.Id, S3OriginConfig: { OriginAccessIdentity: "" } }], DefaultCacheBehavior: { TargetOriginId: files, ViewerProtocolPolicy: redirect-to-https, AllowedMethods: [GET, HEAD], CachePolicyId: 4135ea2d-6df8-44a3-9df3-4b5a84be39ad } } } }
  Readers:
    Type: AWS::S3::BucketPolicy
    Properties:
      Bucket: !Ref Files
      PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Principal: { Service: cloudfront.amazonaws.com }, Action: "s3:GetObject", Resource: !Sub "\${Files.Arn}/*", Condition: { StringEquals: { "AWS:SourceArn": !Sub "arn:aws:cloudfront::\${AWS::AccountId}:distribution/\${Site}" } } }] }
  Zone: { Type: AWS::Route53::HostedZone, Properties: { Name: corp.internal, VPCs: [{ VPCId: !Ref Vpc, VPCRegion: eu-west-2 }] } }
  Record: { Type: AWS::Route53::RecordSet, Properties: { HostedZoneId: !Ref Zone, Name: Web.corp.internal., Type: A, TTL: 60, ResourceRecords: [!GetAtt Server.PrivateIp] } }
  Policy: { Type: AWS::IAM::ManagedPolicy, Properties: { PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Action: "s3:GetObject", Resource: "*" }] } } }
  Reader: { Type: AWS::IAM::Role, Properties: { AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Principal: { AWS: !Ref "AWS::AccountId" }, Action: "sts:AssumeRole" }] }, ManagedPolicyArns: [!Ref Policy] } }
`;

describe("creating a stack", () => {
  it("makes everything, and keeps what each thing became, the outputs and the events", () => {
    const { t, id } = ok(create(sample("network"), { name: "shop" })), s = last(t);
    expect(s).toMatchObject({ id, name: "shop", status: "CREATE_COMPLETE", description: "A VPC with a public subnet and a web server", parameters: [{ key: "VpcCidr", value: "10.20.0.0/16" }] });
    const vpc = t.vpcs[0], web = t.instances[0];
    expect(aws.nameOf(vpc)).toBe("shop-vpc");
    expect(s.resources.find((r) => r.logicalId === "Vpc")).toMatchObject({ type: "AWS::EC2::VPC", physicalId: vpc.id, id: vpc.id, properties: { CidrBlock: "10.20.0.0/16", EnableDnsHostnames: true } });
    expect(s.outputs).toEqual([{ key: "VpcId", value: vpc.id, description: "The VPC" }, { key: "WebAddress", value: aws.publicIpOf(t, web), description: "The web server's public address" }]);
    expect(s.events[0]).toMatchObject({ logicalId: "shop", status: "CREATE_IN_PROGRESS" });
    expect(s.events[s.events.length - 1]).toMatchObject({ logicalId: "shop", status: "CREATE_COMPLETE", physicalId: aws.stackId(s, aws.ACCOUNT_ID) });
    expect(s.events.filter((e) => e.logicalId === "Vpc").map((e) => e.status)).toEqual(["CREATE_IN_PROGRESS", "CREATE_COMPLETE"]);
    expect(aws.validate(t)).toEqual([]);
    // Nothing in it depends on luck, and only what PacketWalk doesn't have is noted.
    expect(s.notes.filter((n) => /DependsOn|left out/i.test(n))).toEqual([]);
  });

  it("goes on top of what's there, with another value for a parameter", () => {
    const before = ok(create(sample("network"))).t;
    const { t } = ok(create(sample("network"), { name: "second", parameters: { VpcCidr: "10.40.0.0/16" } }, before));
    expect(t.vpcs.map((v) => v.cidrs[0])).toEqual(["10.20.0.0/16", "10.40.0.0/16"]);
    expect(t.vpcs[0]).toEqual(before.vpcs[0]);
  });

  it("names what has no name after the stack: \"MyStack-MyBucket-abcdefghijk1\"", () => {
    expect(ok(create("Resources:\n  MyBucket: { Type: AWS::S3::Bucket }\n", { name: "MyStack" })).t.buckets[0].id).toMatch(/^mystack-mybucket-[0-9a-f]{12}$/);
  });

  it("gives the pseudo parameters of the stack", () => {
    const { t } = ok(create(`${VPC}Outputs:\n  Name: { Value: !Ref "AWS::StackName" }\n  Id: { Value: !Ref "AWS::StackId" }\n`)), s = last(t);
    expect(s.outputs.map((o) => o.value)).toEqual(["app", `arn:aws:cloudformation:eu-west-2:123456789012:stack/app/${s.id}`]);
  });

  it("refuses names, sizes and templates that AWS refuses, without a stack", () => {
    const { t } = ok(create(VPC));
    for (const name of ["", "1st", "my_stack", "a b", "a".repeat(129)]) expect(why(create(VPC, { name }))).toMatch(/^ValidationError: .* can't be the name of a stack/);
    ok(create(VPC, { name: "a".repeat(128) }));
    expect(why(create(VPC, {}, t))).toMatch(/^AlreadyExists/);
    // Case-sensitive.
    ok(create(VPC, { name: "App" }, t));
    expect(why(create(`${VPC}# ${"x".repeat(51_200)}`))).toMatch(/51200 at most/);
    expect(why(create("Resources: {}\n"))).toMatch(/no resources/);
    expect(why(create(`${VPC}Outputs:\n  A: { Value: !Ref Nothing }\n`))).toMatch(/^ValidationError: Line 7: Nothing is neither/);
    expect(why(create("Resources:\n  Vpc: { Type: AWS::EC2::VPC }\n"))).toMatch(/^ValidationError: Line 2: Vpc: The property CidrBlock is missing/);
    expect(why(create("Resources:\n  Queue: { Type: AWS::SQS::Queue }\n"))).toMatch(/can't make this stack.*Queue \(AWS::SQS::Queue, line 2\)/);
    expect(why(create("Resources:\n  S: { Type: AWS::WAFv2::IPSet, Properties: { Name: a, Scope: CLOUDFRONT, IPAddressVersion: IPV4, Addresses: [] } }\n"))).toMatch(/has to be in us-east-1/);
  });

  it("wants IAM resources to be acknowledged", () => {
    const template = "Resources:\n  Sam: { Type: AWS::IAM::User }\n";
    expect(why(create(template))).toMatch(/^InsufficientCapabilities: The template contains resources with capabilities that weren't specified in the Capabilities parameter: Sam/);
    expect(aws.previewTemplate(aws.emptyTopology(), template).iam).toBe(true);
    expect(ok(create(template, { acknowledgeIam: true })).t.iamUsers[0].name).toMatch(/^app-Sam-/);
  });
});

describe("parameters", () => {
  const with1 = (p: string) => `Parameters:\n  P: ${p}\n${VPC}Outputs:\n  O: { Value: !Ref P }\n`;
  const tries = (p: string, value?: string, t?: T) => why(create(with1(p), value === undefined ? {} : { parameters: { P: value } }, t));
  it("need a value", () => {
    expect(tries("{ Type: String }")).toBe("ValidationError: Parameters: [P] must have values");
    expect(tries("{ Type: String }", "x")).toBe("allowed");
    expect(why(create(VPC, { parameters: { Q: "x" } }))).toMatch(/no parameters called Q/);
  });
  it("keep to their constraints, with the page's own messages", () => {
    // The two examples of ConstraintDescription.
    expect(tries('{ Type: String, AllowedPattern: "[A-Za-z0-9]+" }', "a-b")).toBe("ValidationError: Malformed input-Parameter P must match pattern [A-Za-z0-9]+");
    expect(tries('{ Type: String, AllowedPattern: "[A-Za-z0-9]+", ConstraintDescription: must only contain letters and numbers }', "a-b")).toBe("ValidationError: Malformed input-Parameter P must only contain letters and numbers");
    // "the pattern must match the entire parameter value provided"
    expect(tries('{ Type: String, AllowedPattern: "a|b" }', "ab")).toMatch(/must match pattern/);
    expect(tries('{ Type: CommaDelimitedList, AllowedPattern: "[a-z]+" }', "ab, 1").replace(/^.*Parameter/, "")).toBe(" P must match pattern [a-z]+");
    expect(tries("{ Type: String, AllowedValues: [dev, prod] }", "test")).toMatch(/must be one of \[dev, prod\]/);
    expect(tries("{ Type: String, AllowedValues: [dev, prod], Default: dev }")).toBe("allowed");
    expect(tries("{ Type: String, MinLength: 3 }", "ab")).toMatch(/at least 3/);
    expect(tries("{ Type: String, MaxLength: 3 }", "abcd")).toMatch(/at most 3/);
    expect(tries("{ Type: Number }", "ten")).toMatch(/has to be a number/);
    expect(tries("{ Type: Number, MinValue: 2 }", "1")).toMatch(/at least 2/);
    expect(tries("{ Type: Number, MaxValue: 2 }", "2.5")).toMatch(/at most 2/);
    expect(tries("{ Type: Number, MaxValue: 2 }", "2")).toBe("allowed");
    expect(tries("{ Type: Thing }", "2")).toMatch(/isn't one of CloudFormation's/);
    expect(tries("{ Type: String }", "x".repeat(4097))).toMatch(/longer than 4096 bytes/);
  });
  it("name what's in the account, for the types that do", () => {
    const t = ok(aws.createVpc(aws.emptyTopology(), { cidr: "10.9.0.0/16" })).t, vpc = t.vpcs[0].id;
    expect(tries("{ Type: AWS::EC2::VPC::Id }", "vpc-1", t)).toMatch(/has to be an existing value/);
    expect(tries("{ Type: AWS::EC2::VPC::Id }", vpc, t)).toBe("allowed");
    expect(tries("{ Type: AWS::EC2::KeyPair::KeyName }", "key", t)).toMatch(/no key pairs/);
    expect(aws.previewTemplate(t, with1("{ Type: AWS::EC2::VPC::Id }")).parameters[0]).toMatchObject({ key: "P", existing: [{ id: vpc, list: "vpcs" }], isList: false });
  });
  it("a list is a list of its trimmed parts, also when it's given", () => {
    const t = ok(create(`Parameters:\n  Cidrs: { Type: CommaDelimitedList }\n${VPC}  A: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: !Select [1, !Ref Cidrs] } }\n`, { parameters: { Cidrs: "10.0.1.0/24, 10.0.2.0/24" } })).t;
    expect(t.subnets[0].cidr).toBe("10.0.2.0/24");
  });
  it("NoEcho marks a value that isn't to be shown", () => {
    expect(last(ok(create(with1("{ Type: String, NoEcho: true }"), { parameters: { P: "secret" } })).t).parameters).toEqual([{ key: "P", value: "secret", noEcho: true }]);
  });
});

describe("when something fails", () => {
  it("everything is deleted again, and the stack stays in ROLLBACK_COMPLETE", () => {
    const before = ok(create(VPC, { name: "other" })).t, { t } = ok(create(sample("fails"), {}, before)), s = last(t);
    expect(rest(t)).toEqual(rest(before));
    expect(s.status).toBe("ROLLBACK_COMPLETE");
    expect(status(s)).toEqual({ Vpc: "DELETE_COMPLETE", AppSubnet: "DELETE_COMPLETE", DataSubnet: "CREATE_FAILED" });
    expect(s.resources.find((r) => r.logicalId === "DataSubnet")!.reason).toMatch(/^InvalidSubnet.Range/);
    expect(s.outputs).toEqual([]);
    // A subnet goes before its VPC.
    expect(s.events.map((e) => `${e.logicalId} ${e.status}`)).toEqual([
      "app CREATE_IN_PROGRESS", "Vpc CREATE_IN_PROGRESS", "Vpc CREATE_COMPLETE", "AppSubnet CREATE_IN_PROGRESS", "AppSubnet CREATE_COMPLETE", "DataSubnet CREATE_IN_PROGRESS", "DataSubnet CREATE_FAILED",
      "app ROLLBACK_IN_PROGRESS", "AppSubnet DELETE_IN_PROGRESS", "AppSubnet DELETE_COMPLETE", "Vpc DELETE_IN_PROGRESS", "Vpc DELETE_COMPLETE", "app ROLLBACK_COMPLETE",
    ]);
    // "When in this state, only a delete operation can be performed", and its name is taken until then.
    expect(why(create(VPC, {}, t))).toMatch(/^AlreadyExists/);
    const gone = ok(aws.deleteStack(t, s.id)).t;
    expect(last(gone).status).toBe("DELETE_COMPLETE");
    ok(create(VPC, {}, gone));
  });

  it("or stays, with \"Preserve successfully provisioned resources\"", () => {
    const { t } = ok(create(sample("fails"), { preserve: true })), s = last(t);
    expect(s.status).toBe("CREATE_FAILED");
    expect(status(s)).toEqual({ Vpc: "CREATE_COMPLETE", AppSubnet: "CREATE_COMPLETE", DataSubnet: "CREATE_FAILED" });
    expect(t.subnets).toHaveLength(1);
    expect(rest(ok(aws.deleteStack(t, s.id)).t)).toEqual(aws.emptyTopology());
  });

  it("what depends on what failed is never tried, and what doesn't is", () => {
    const s = last(ok(create(`${sample("fails")}  Group: { Type: AWS::EC2::SecurityGroup, Properties: { GroupDescription: x, VpcId: !Ref Vpc } }\n  Nat: { Type: AWS::EC2::NatGateway, Properties: { ConnectivityType: private, SubnetId: !Ref DataSubnet } }\n`, { preserve: true })).t);
    expect(status(s)).toMatchObject({ Group: "CREATE_COMPLETE", DataSubnet: "CREATE_FAILED" });
    expect(s.resources.some((r) => r.logicalId === "Nat")).toBe(false);
  });

  it("keeps what has the DeletionPolicy Retain, and not what has RetainExceptOnCreate", () => {
    const { t } = ok(create(`${sample("fails")}  Kept: { Type: AWS::S3::Bucket, DeletionPolicy: Retain, Properties: { BucketName: kept-1 } }\n  Gone: { Type: AWS::S3::Bucket, DeletionPolicy: RetainExceptOnCreate, Properties: { BucketName: gone-1 } }\n`));
    expect(t.buckets.map((b) => b.id)).toEqual(["kept-1"]);
    expect(status(last(t))).toMatchObject({ Kept: "DELETE_SKIPPED", Gone: "DELETE_COMPLETE" });
  });

  it("a name that's taken and a quota fail while it's being made", () => {
    const full = Array.from({ length: 5 }, (_, i) => i).reduce((t, i) => ok(aws.createVpc(t, { cidr: `10.${i + 50}.0.0/16` })).t, aws.emptyTopology());
    const s = last(ok(create(VPC, {}, full)).t);
    expect([s.status, s.resources[0].reason]).toEqual(["ROLLBACK_COMPLETE", expect.stringMatching(/^VpcLimitExceeded/)]);
  });
});

describe("deleting a stack", () => {
  const starters = [...AWS_GALLERY.map((g) => ({ id: g.id, build: g.build })), ...AWS_LABS.map((l) => ({ id: `lab ${l.id}`, build: l.template }))].filter((x) => x.id !== "empty");
  for (const { id, build } of starters) it(`leaves nothing of ${id}, made from its own export`, () => {
    const whole = build(), template = aws.toCloudFormation(whole.organization ? aws.accountView(whole, aws.ACCOUNT_ID) : whole);
    let { t } = ok(create(template, { acknowledgeIam: true }));
    expect(last(t).status).toBe("CREATE_COMPLETE");
    t = ok(aws.deleteStack(t, last(t).id)).t;
    if (t.networkFirewalls.length) {
      // Someone has to turn off its delete protection first. What it needs isn't tried: it's still there.
      const f = t.networkFirewalls[0], s = last(t);
      expect(s.status).toBe("DELETE_FAILED");
      expect(s.resources.filter((r) => r.status === "DELETE_FAILED").map((r) => r.id)).toEqual([f.id]);
      t = ok(aws.setFirewallProtection(t, f.id, { deleteProtection: false })).t;
      t = ok(aws.deleteStack(t, s.id)).t;
    }
    expect(last(t).status).toBe("DELETE_COMPLETE");
    // "The default DeletionPolicy for resource AWS::Organizations::Account is Retain": accounts stay, and so does what they're in.
    if (whole.organization) { expect(t.organization!.accounts).toHaveLength(whole.organization.accounts.length); expect(rest(t)).toEqual({ ...aws.emptyTopology(), organization: t.organization, iamRoles: t.iamRoles }); }
    else expect(rest(t)).toEqual(aws.emptyTopology());
  });

  it("knows how to delete every type it can make, and does", () => {
    expect(aws.IMPORTED_TYPES.filter((x) => !canDelete(x))).toEqual([]);
    const { t } = ok(create(OTHERS, { acknowledgeIam: true })), s = last(t);
    expect(s.resources.filter((r) => r.status !== "CREATE_COMPLETE")).toEqual([]);
    expect(t.vpcs[0]).toMatchObject({ cidrs: ["10.0.0.0/16", "10.1.0.0/16"], dhcpOptionsId: t.dhcpOptions[0].id });
    expect([t.buckets[0].readableBy, t.loadBalancers[0].webAclId, t.elasticIps[0].instanceId, t.internetGateways[0].routeTableId]).toEqual([[t.distributions[0].id], t.webAcls[0].id, t.instances[0].id, t.routeTables.find((r) => !aws.isMain(t, r))!.id]);
    // Each on its own: with everything else kept, what it did is undone.
    const alone = (name: string) => { const r = aws.deleteStack({ ...t, stacks: [{ ...s, resources: s.resources.filter((x) => x.logicalId === name) }] }, s.id); return ok(r).t; };
    expect(alone("UseOptions").vpcs[0].dhcpOptionsId).toBeUndefined();
    expect(alone("Edge").internetGateways[0].routeTableId).toBeUndefined();
    expect(alone("Readers").buckets[0].readableBy).toEqual([]);
    expect(alone("UseAcl").loadBalancers[0].webAclId).toBeUndefined();
    expect(alone("Rule").loadBalancers[0].listeners[0].rules).toEqual([]);
    expect(alone("Record").hostedZones[0].records).toEqual([]);
    expect(alone("In").securityGroups.find((g) => g.name !== "default")!.inbound).toEqual([]);
    expect(rest(ok(aws.deleteStack(t, s.id)).t)).toEqual(aws.emptyTopology());
  });

  it("DeletionPolicy Retain and RetainExceptOnCreate keep a resource, as DELETE_SKIPPED", () => {
    for (const policy of ["Retain", "RetainExceptOnCreate"]) {
      const made = ok(create(`Resources:\n  Kept: { Type: AWS::S3::Bucket, DeletionPolicy: ${policy} }\n  Gone: { Type: AWS::S3::Bucket, DeletionPolicy: Delete }\n`)).t, { t } = ok(aws.deleteStack(made, last(made).id));
      expect([last(t).status, status(last(t)), t.buckets.length]).toEqual(["DELETE_COMPLETE", { Kept: "DELETE_SKIPPED", Gone: "DELETE_COMPLETE" }, 1]);
    }
    expect(why(create("Resources:\n  B: { Type: AWS::S3::Bucket, DeletionPolicy: Snapshot }\n"))).toMatch(/has none/);
    expect(why(create("Resources:\n  B: { Type: AWS::S3::Bucket, DeletionPolicy: Keep }\n"))).toMatch(/^ValidationError: Line 2: A DeletionPolicy is/);
  });

  it("a bucket with objects makes it fail. Then it's emptied, or kept", () => {
    const made = ok(create(`${VPC}  Files: { Type: AWS::S3::Bucket, Properties: { BucketName: files-1 } }\n`)).t, id = last(made).id;
    const full: T = { ...made, buckets: made.buckets.map((b) => ({ ...b, objects: ["a.txt"] })) };
    // Not the first time.
    expect(why(aws.deleteStack(full, id, { retain: ["Files"] }))).toMatch(/only be kept this way when deleting the stack has failed/);
    const failed = ok(aws.deleteStack(full, id)).t, s = last(failed);
    expect([s.status, s.reason, status(s)]).toEqual(["DELETE_FAILED", "Couldn't delete: Files.", { Vpc: "DELETE_COMPLETE", Files: "DELETE_FAILED" }]);
    expect(s.resources[1].reason).toMatch(/^BucketNotEmpty/);
    expect(failed.vpcs).toEqual([]);
    expect(why(aws.deleteStack(failed, id, { retain: ["Vpc"] }))).toMatch(/only resources that failed to delete/);
    const kept = ok(aws.deleteStack(failed, id, { retain: ["Files"] })).t;
    expect([last(kept).status, status(last(kept)).Files, kept.buckets.length]).toEqual(["DELETE_COMPLETE", "DELETE_SKIPPED", 1]);
    const emptied = ok(aws.deleteStack({ ...failed, buckets: made.buckets }, id)).t;
    expect([last(emptied).status, emptied.buckets]).toEqual(["DELETE_COMPLETE", []]);
    expect(last(emptied).reason).toBeUndefined();
  });

  it("a VPC with something in it that isn't the stack's can't be deleted. A forced delete keeps it", () => {
    const made = ok(create(VPC + SUBNET)).t, mine = ok(aws.runInstance(made, { subnetId: made.subnets[0].id })).t, id = last(made).id;
    const failed = ok(aws.deleteStack(mine, id)).t, s = last(failed);
    // The VPC wasn't tried, because the subnet is still in it.
    expect([s.status, status(s)]).toEqual(["DELETE_FAILED", { Vpc: "CREATE_COMPLETE", Subnet: "DELETE_FAILED" }]);
    expect(s.reason).toBe("Couldn't delete: Subnet. Not tried, because of that: Vpc.");
    const forced = ok(aws.deleteStack(failed, id, { force: true })).t;
    expect([last(forced).status, status(last(forced))]).toEqual(["DELETE_COMPLETE", { Vpc: "DELETE_SKIPPED", Subnet: "DELETE_SKIPPED" }]);
    expect(rest(forced)).toEqual(rest(mine));
    // A subnet made by hand: the console would delete it along with the VPC. DeleteVpc doesn't.
    const alone = ok(create(VPC)).t, by = ok(aws.createSubnet(alone, { vpcId: alone.vpcs[0].id, cidr: "10.0.9.0/24" })).t;
    expect(last(ok(aws.deleteStack(by, last(by).id)).t).resources[0].reason).toMatch(/^DependencyViolation: .*Still in it: subnet-/);
  });

  it("doesn't mind that something was deleted by hand", () => {
    const made = ok(create(sample("network"))).t, t = ok(aws.terminateInstance(made, made.instances[0].id)).t;
    expect(rest(ok(aws.deleteStack(t, last(t).id)).t)).toEqual(aws.emptyTopology());
  });

  it("termination protection stops it, and leaves the stack as it is", () => {
    const { t } = ok(create(VPC, { terminationProtection: true })), id = last(t).id;
    expect(why(aws.deleteStack(t, id))).toMatch(/^ValidationError: .*termination protection/);
    const off = ok(aws.setTerminationProtection(t, id, false)).t;
    expect(last(off).terminationProtection).toBeUndefined();
    const gone = ok(aws.deleteStack(off, id)).t;
    expect(gone.vpcs).toEqual([]);
    expect(why(aws.deleteStack(gone, id))).toMatch(/no stack/);
    expect(why(aws.setTerminationProtection(gone, id, true))).toMatch(/no stack/);
  });

  it("keeps the last ten deleted stacks", () => {
    let t = aws.emptyTopology();
    for (let i = 0; i < 12; i++) { t = ok(create("Resources:\n  B: { Type: AWS::S3::Bucket }\n", { name: `s${i}` }, t)).t; t = ok(aws.deleteStack(t, last(t).id)).t; }
    expect(t.stacks.map((s) => s.name)).toEqual(["s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11"]);
  });
});

describe("permissions", () => {
  /** sam, with the policies given: sam's own, and AWS's by name. */
  function as(statements: object[], managed: string[] = [], start: T = aws.emptyTopology()): T {
    let t = start;
    const own = ok(aws.createPolicy(t, { name: `own-${t.iamPolicies.length}`, document: JSON.stringify({ Version: "2012-10-17", Statement: statements }) }));
    t = own.t;
    const sam = ok(aws.createUser(t, { name: "sam", policyArns: [aws.arnOfPolicy(t.iamPolicies.find((p) => p.id === own.id)!), ...managed.map((m) => `arn:aws:iam::aws:policy/${m}`)] }));
    return ok(aws.signIn(sam.t, sam.id)).t;
  }
  const allow = (...Action: string[]) => ({ Effect: "Allow", Action, Resource: "*" });

  it("a stack takes one for CloudFormation", () => {
    expect(why(create(VPC, {}, as([allow("ec2:*")])))).toMatch(/^AccessDeniedException: User: arn:aws:iam::123456789012:user\/sam is not authorized to perform: cloudformation:CreateStack on resource: arn:aws:cloudformation:eu-west-2:123456789012:stack\/app\/\*/);
    const only = as([{ Effect: "Allow", Action: "cloudformation:*", Resource: "arn:aws:cloudformation:*:*:stack/dev-*/*" }, allow("ec2:*")]);
    expect(why(create(VPC, {}, only))).toMatch(/^AccessDenied/);
    const { t } = ok(create(VPC, { name: "dev-1" }, only));
    expect(last(ok(aws.deleteStack(t, last(t).id)).t).status).toBe("DELETE_COMPLETE");
  });

  it("and one for each thing in it: without that the stack fails, and is rolled back", () => {
    const { t } = ok(create(VPC + SUBNET, {}, as([allow("cloudformation:*", "ec2:CreateVpc", "ec2:DeleteVpc")]))), s = last(t);
    expect([s.status, status(s), t.vpcs]).toEqual(["ROLLBACK_COMPLETE", { Vpc: "DELETE_COMPLETE", Subnet: "CREATE_FAILED" }, []]);
    expect(s.resources[1].reason).toMatch(/^UnauthorizedOperation: .*ec2:CreateSubnet/);
  });

  it("without the permission to delete, the rollback fails too", () => {
    const { t } = ok(create(VPC + SUBNET, {}, as([allow("cloudformation:*", "ec2:CreateVpc")]))), s = last(t);
    expect([s.status, t.vpcs.length]).toEqual(["ROLLBACK_FAILED", 1]);
    expect(s.resources[0]).toMatchObject({ status: "DELETE_FAILED", reason: expect.stringMatching(/ec2:DeleteVpc/) as string });
    // Someone who may can delete it.
    const { signedInAs: _sam, ...root } = t;
    expect(ok(aws.deleteStack(root, s.id)).t.vpcs).toEqual([]);
  });

  it("deleting and termination protection have actions of their own", () => {
    const made = ok(create(VPC)).t, t = as([allow("ec2:*", "cloudformation:CreateStack")], [], made), id = last(t).id;
    expect(why(aws.deleteStack(t, id))).toMatch(/cloudformation:DeleteStack on resource: arn:aws:cloudformation:eu-west-2:123456789012:stack\/app\/[0-9a-f-]{36} because/);
    expect(aws.requiredActions(t, ok(aws.setTerminationProtection(t, id, true)).t).map((a) => a.action)).toEqual(["cloudformation:UpdateTerminationProtection"]);
    expect(aws.requiredActions(aws.emptyTopology(), made).map((a) => a.action)).toEqual(["ec2:CreateVpc", "cloudformation:CreateStack"]);
    expect(aws.requiredActions(made, ok(aws.deleteStack(made, id)).t).map((a) => a.action)).toEqual(["ec2:DeleteVpc", "cloudformation:DeleteStack"]);
  });
});

describe("in a member account", () => {
  const id = "111122223333";
  function member() {
    let t = ok(aws.createOrganization(aws.emptyTopology())).t;
    t = ok(aws.createAccount(t, { name: "dev", email: "dev@example.com" })).t;
    const dev = t.organization!.accounts[1].id;
    const sam = ok(aws.createUser(t, { name: "sam", policyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"] }));
    t = ok(aws.signIn(sam.t, sam.id)).t;
    return { t: ok(aws.assumeRole(t, t.iamRoles.find((r) => r.ownerId === dev)!.id)).t, dev };
  }
  /** As the store does it. */
  const attempt = (t: T, action: (view: T) => aws.Result) => aws.mergeAccount(t, ok(action(aws.accountView(t))).t);

  it("everything gets that account's number, also in ARNs", () => {
    expect(id).toHaveLength(12);
    const { t, dev } = member();
    const made = attempt(t, (v) => create(`${OTHERS}Outputs:\n  Role: { Value: !GetAtt Reader.Arn }\n  Me: { Value: !Ref "AWS::AccountId" }\n  Balancer: { Value: !Ref Balancer }\n`, { acknowledgeIam: true }, v)), s = made.stacks[0];
    expect(s.resources.filter((r) => r.reason)).toEqual([]);
    expect([s.ownerId, made.vpcs[0].ownerId, made.stacks.length]).toEqual([dev, dev, 1]);
    const out = Object.fromEntries(s.outputs.map((o) => [o.key, o.value]));
    expect(out.Me).toBe(dev);
    expect(out.Role).toMatch(new RegExp(`^arn:aws:iam::${dev}:role/app-Reader-`));
    expect(out.Balancer).toMatch(new RegExp(`^arn:aws:elasticloadbalancing:eu-west-2:${dev}:loadbalancer/app/`));
    expect(s.events[0].physicalId).toContain(`:${dev}:stack/app/`);
    const gone = attempt(made, (v) => aws.deleteStack(v, s.id));
    expect(gone.stacks[0].resources.filter((r) => r.status !== "DELETE_COMPLETE")).toEqual([]);
    expect(rest(gone)).toEqual(rest(t));
    // The same name in another account is another stack.
    expect(why(create(VPC, {}, aws.accountView({ ...made, assumedRole: undefined })))).toBe("allowed");
  });
});

describe("the samples", () => {
  it("say what they do", () => {
    expect(last(ok(create(sample("network"))).t).status).toBe("CREATE_COMPLETE");
    expect(last(ok(create(sample("fails"))).t).status).toBe("ROLLBACK_COMPLETE");
    const net = ok(aws.createVpc(aws.emptyTopology(), { cidr: "10.9.0.0/16" })).t, made = ok(create(sample("existing"), { parameters: { VpcId: net.vpcs[0].id } }, net)).t;
    expect(ok(aws.deleteStack(made, last(made).id)).t.buckets).toHaveLength(1);
  });
});

describe("sizes in a template (cloudformation-limits.html, outputs-section-structure.html)", () => {
  it("descriptions of 1,024 bytes and names of 255 characters", () => {
    expect(why(create(`Description: ${"x".repeat(1024)}\n${VPC}`))).toBe("allowed");
    expect(why(create(`Description: ${"x".repeat(1025)}\n${VPC}`))).toMatch(/^ValidationError: The Description of the template is 1025 bytes/);
    expect(why(create(`${VPC}Outputs:\n  ${"a".repeat(255)}: { Value: x }\n`))).toBe("allowed");
    expect(why(create(`${VPC}Outputs:\n  ${"a".repeat(256)}: { Value: x }\n`))).toMatch(/has 256 characters/);
  });
  it("at most 200 mappings", () => {
    const maps = (n: number) => `Mappings:\n${Array.from({ length: n }, (_, i) => `  M${i}: { a: { b: c } }\n`).join("")}${VPC}`;
    expect(why(create(maps(200)))).toBe("allowed");
    expect(why(create(maps(201)))).toMatch(/at most 200 mappings/);
  });
  it("an output's description is plain text", () => {
    expect(why(create(`${VPC}Outputs:\n  Id: { Value: !Ref Vpc, Description: !Ref AWS::Region }\n`))).toMatch(/has to be plain text/);
    // AWS's own samples have an output with the name of its resource.
    expect(why(create(`${VPC}Outputs:\n  Vpc: { Value: !Ref Vpc, Description: The network }\n`))).toBe("allowed");
  });
  it("a stack whose template is older than a check can still be updated", () => {
    const { t } = ok(create(`Parameters:\n  Office: { Type: String, Default: a }\n${VPC}`)), old = { ...t, stacks: t.stacks.map((s) => ({ ...s, template: s.template!.replace("Type: String, ", "") })) };
    expect(why(aws.updateStack(old, last(old).id, { template: `Parameters:\n  Office: { Type: String, Default: a }\n${VPC}${SUBNET}` }))).toBe("allowed");
  });
});
