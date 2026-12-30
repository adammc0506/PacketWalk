import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";
import { AWS_LABS } from "../../../../apps/web/src/aws/labs";
import { survives } from "./roundTrip";

const head = 'AWSTemplateFormatVersion: "2010-09-09"\n';
const read = (body: string) => aws.parseCloudFormation(head + body);
/** Without errors. */
const good = (body: string) => { const r = read(body); expect(r.errors).toEqual([]); return r; };
const firstError = (body: string) => { const { errors } = read(body); expect(errors.length).toBeGreaterThan(0); return errors[0]; };
const VPC = "Resources:\n  Vpc:\n    Type: AWS::EC2::VPC\n    Properties:\n      CidrBlock: 10.0.0.0/16\n";

describe("every starter and lab survives export and import", () => {
  const single = [...AWS_GALLERY.map((g) => ({ id: g.id, build: g.build })), ...AWS_LABS.map((l) => ({ id: `lab ${l.id}`, build: l.template }))];
  for (const { id, build } of single) it(id, () => {
    const whole = build();
    const { topology } = survives(whole.organization ? aws.accountView(whole, aws.ACCOUNT_ID) : whole);
    if (whole.organization) {
      const names = (o: aws.Organization) => ({ accounts: o.accounts.map((a) => a.name), units: o.units.map((u) => u.name), policies: o.policies.map((p) => [p.name, p.document && JSON.parse(p.document) as unknown]) });
      // The ids are new, so the documents that name an account by number are compared without them.
      const plain = (x: unknown) => JSON.stringify(x).replace(/\d{12}/g, "N");
      expect(plain(names(topology.organization!))).toBe(plain(names(whole.organization)));
      return;
    }
    // Defaults are back in their places: a main table that was changed is the main table again.
    const shape = (t: aws.AwsTopology) => ({ tables: t.routeTables.map((r) => [aws.nameOf(r), aws.isMain(t, r), r.routes.map((x) => [x.destination, x.target.type])]).sort(), groups: t.securityGroups.map((g) => [g.name, g.inbound.length, g.outbound.length]).sort(), acls: t.networkAcls.map((a) => [aws.nameOf(a), a.inbound.length, a.outbound.length]).sort(), addresses: t.instances.map((i) => [aws.nameOf(i), i.networkInterface.privateIp, i.os, i.state]) });
    expect(shape(topology)).toEqual(shape(whole));
  });

  it("connects the same after import", () => {
    const t = AWS_GALLERY.find((g) => g.id === "peered-vpcs")!.build(), { topology } = survives(t);
    const at = (n: aws.AwsTopology, name: string) => n.instances.find((i) => aws.nameOf(i) === name)!;
    for (const n of [t, topology]) for (const [from, to] of [["app-1", "db-1"], ["app-1", "mon-1"]]) {
      // Listening ports aren't in a template: with those added, the walk gives the same answers.
      const net = { ...n, instances: n.instances.map((i) => ({ ...i, listening: at(t, aws.nameOf(i)).listening })) };
      expect(aws.walk(net, { source: at(net, from).id, destinationIp: at(net, to).networkInterface.privateIp, protocol: "tcp", port: 5432 }).ok, `${from} to ${to}`).toBe(to === "db-1");
    }
  });

  it("brings in each account of the landing zone, and says what the other accounts have", () => {
    const zone = AWS_GALLERY.find((g) => g.id === "landing-zone")!.build();
    for (const a of zone.organization!.accounts.slice(1)) {
      const view = aws.accountView({ ...zone, assumedRole: zone.iamRoles.find((r) => r.ownerId === a.id)!.id }, a.id), r = aws.parseCloudFormation(aws.toCloudFormation(view));
      expect(r.errors, a.name).toEqual([]);
      expect(r.topology.vpcs.map(aws.nameOf), a.name).toEqual(view.vpcs.map(aws.nameOf));
      if (a.name === "shop-prod") expect(r.notes.join("\n")).toMatch(/Left out: TgwAttachment\w+ \(AWS::EC2::TransitGatewayVpcAttachment, line \d+\)\. Not here: the parameter SharedTransitGatewayId, whose value comes from another account\./);
    }
  });
});

describe("a template written by hand", () => {
  const HAND = `Description: >
  A typical one,
  in the short form
Parameters:
  Prefix: { Type: String, Default: shop }
  Office:
    Type: CommaDelimitedList
    Default: "198.51.100.0/24, 203.0.113.7/32"
  Make:
    Type: String
    Default: "yes"
Mappings:
  Sizes:
    small: { Bits: 8 }
Conditions:
  Both: !And [!Equals [!Ref Make, "yes"], !Not [!Equals [!Ref "AWS::Region", us-east-1]]]
  Never: !Not
    - !Condition Both
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: 10.20.0.0/16   # a comment
      EnableDnsHostnames: true
      Tags:
        - Key: Name
          Value: !Sub "\${Prefix} #1"
  Igw:
    Type: AWS::EC2::InternetGateway
  Attach:
    Type: AWS::EC2::VPCGatewayAttachment
    Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw }
  Public:
    Type: AWS::EC2::Subnet
    Properties:
      VpcId: !Ref Vpc
      AvailabilityZone: !Select [1, !GetAZs ""]
      CidrBlock: !Select
        - 2
        - !Cidr [!GetAtt Vpc.CidrBlock, 4, !FindInMap [Sizes, small, Bits]]
      MapPublicIpOnLaunch: !If [Both, true, !Ref AWS::NoValue]
  Table:
    Type: AWS::EC2::RouteTable
    Properties: { VpcId: !Ref Vpc }
  Default:
    Type: AWS::EC2::Route
    DependsOn: Attach
    Properties:
      RouteTableId: !Ref Table
      DestinationCidrBlock: 0.0.0.0/0
      GatewayId: !Ref Igw
  Use:
    Type: AWS::EC2::SubnetRouteTableAssociation
    Properties: { SubnetId: !Ref Public, RouteTableId: !GetAtt Table.RouteTableId }
  Web:
    Type: AWS::EC2::SecurityGroup
    Properties:
      GroupDescription: !Join
        - " "
        - [
            Web,   # over
            "servers",
            !Ref Prefix
          ]
      VpcId: !Ref Vpc
      SecurityGroupIngress:
        - { IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: !Select [0, !Ref Office] }
        - IpProtocol: tcp
          FromPort: 22
          ToPort: 22
          CidrIp: !Select
            - 1
            - !Ref Office
  Server:
    Type: AWS::EC2::Instance
    DependsOn: Attach
    Properties:
      ImageId: ami-0abcdef1234567890
      InstanceType: t3.nano
      KeyName: mine
      SubnetId: !Ref Public
      SecurityGroupIds: [!Ref Web]
      UserData:
        Fn::Base64: !Sub |
          #!/bin/bash
          echo \${Prefix}
  Nothing:
    Type: AWS::EC2::VPC
    Condition: Never
    Properties: { CidrBlock: 10.99.0.0/16 }
  Topic:
    Type: AWS::SNS::Topic
`;
  it("reads the short forms and works out the functions", () => {
    const { topology: t, notes } = good(HAND);
    expect(t.vpcs.map((v) => [aws.nameOf(v), v.cidrs[0], v.enableDnsHostnames])).toEqual([["shop #1", "10.20.0.0/16", true]]);
    expect(t.subnets[0]).toMatchObject({ az: "eu-west-2b", cidr: "10.20.2.0/24", mapPublicIpOnLaunch: true });
    const web = t.securityGroups.find((g) => g.name !== "default")!;
    expect(web.description).toBe("Web servers shop");
    // "CloudFormation generates a unique physical ID to name the resource": aws-properties-name.html
    expect(web.name).toMatch(/^packetwalk-Web-[0-9a-f]{12}$/);
    expect(web.inbound.map((r) => ["cidr" in r.peer && r.peer.cidr, r.from])).toEqual([["198.51.100.0/24", 80], ["203.0.113.7/32", 22]]);
    // Without an egress rule EC2 adds one that allows everything (-securitygroup.html).
    expect(web.outbound).toMatchObject([{ protocol: "-1", peer: { cidr: "0.0.0.0/0" } }]);
    expect(aws.isPublicSubnet(t, t.subnets[0])).toBe(true);
    expect(t.instances[0].networkInterface.autoPublicIp).toBeTruthy();
    const all = notes.join("\n");
    expect(all).toContain("Left out: Topic (AWS::SNS::Topic, line");
    expect(all).toMatch(/Server \(line \d+\): not simulated, so left out: KeyName, UserData\./);
    expect(all).toContain("Not made, because the condition is false: Nothing.");
    expect(all).toContain("doesn't know the image ami-0abcdef1234567890, so the instance runs Amazon Linux");
    expect(all).not.toContain("DependsOn");
  });

  it("splits a block as the example of Fn::Cidr does", () => {
    // "This example creates 6 CIDRs with a subnet mask "/27" inside from a CIDR with a mask of "/24"."
    const { topology } = good(`Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 192.168.0.0/24 } }
  Last: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: !Select [5, !Cidr [192.168.0.0/24, 6, 5]] } }
`);
    expect(topology.subnets[0].cidr).toBe("192.168.0.160/27");
    expect(firstError(`Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: !Select [0, !Cidr [192.168.0.0/24, 9, 5]] } }
`)).toMatchObject({ line: 3, message: "Vpc: 192.168.0.0/24 has no room for 9 blocks of /27." });
  });

  it("puts literals back that Fn::Sub was told to leave", () => {
    const { topology } = good(`Resources:
  P:
    Type: AWS::IAM::ManagedPolicy
    Properties:
      ManagedPolicyName: own
      PolicyDocument:
        Version: 2008-10-17
        Statement:
          Effect: Allow
          Action: ec2:*
          Resource: !Sub "arn:aws:ec2:*:\${AWS::AccountId}:vpc/*"
          Condition: { StringEquals: { "aws:ResourceTag/owner": !Sub "\${!net}" } }
`);
    expect(JSON.parse(topology.iamPolicies[0].versions[0].document)).toEqual({ Version: "2008-10-17", Statement: { Effect: "Allow", Action: "ec2:*", Resource: "arn:aws:ec2:*:123456789012:vpc/*", Condition: { StringEquals: { "aws:ResourceTag/owner": "${net}" } } } });
  });

  it("makes what's needed first, and says where AWS needs a DependsOn", () => {
    const { topology, notes } = good(HAND.replace("    DependsOn: Attach\n    Properties:\n      RouteTableId", "    Properties:\n      RouteTableId").replace(/ {2}Attach:\n.*\n.*\n/, "") + "  Attach:\n    Type: AWS::EC2::VPCGatewayAttachment\n    Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw }\n");
    expect(topology.routeTables.flatMap((r) => r.routes)).toHaveLength(1);
    expect(notes.find((n) => n.includes("DependsOn"))).toMatch(/^Default: /);
  });
});

describe("errors, with the line they're on", () => {
  it("in the text itself", () => {
    expect(firstError("Resources:\n  Vpc:\n\tType: x\n")).toMatchObject({ line: 4, message: expect.stringContaining("Tabs") });
    expect(firstError("Parameters: {}\n")).toMatchObject({ message: expect.stringContaining("The section Resources is missing") });
    expect(firstError("Resource:\n  Vpc: {}\n")).toMatchObject({ line: 2, message: expect.stringContaining("no section called Resource") });
    expect(aws.parseCloudFormation('{ "Resources": {} }').errors[0].message).toContain("JSON");
    expect(aws.parseCloudFormation("").errors[0].message).toContain("no template");
    expect(firstError("Resources:\n  my-vpc:\n    Type: AWS::EC2::VPC\n")).toMatchObject({ line: 3, message: expect.stringContaining("letters and digits") });
  });

  it("in references, functions and parameters", () => {
    expect(firstError(`${VPC}  S:\n    Type: AWS::EC2::Subnet\n    Properties:\n      VpcId: !Ref Vcp\n      CidrBlock: 10.0.1.0/24\n`)).toEqual({ line: 10, message: "S: Vcp is neither a resource nor a parameter of this template." });
    expect(firstError(`${VPC}  S:\n    Type: AWS::EC2::Subnet\n    DependsOn: Gone\n`)).toMatchObject({ line: 7, message: "S depends on Gone, which isn't in the template." });
    expect(firstError(`Parameters:\n  Block:\n    Type: String\n${VPC.replace("10.0.0.0/16", "!Ref Block")}`)).toMatchObject({ line: 3, message: expect.stringContaining("The parameter Block must have a value") });
    expect(firstError(VPC.replace("10.0.0.0/16", "!Select [3, [a, b]]"))).toMatchObject({ line: 6, message: expect.stringContaining("the list has 2 values") });
    expect(firstError(VPC.replace("10.0.0.0/16", "!FindInMap [A, B, C]"))).toMatchObject({ line: 6 });
  });

  it("in a circle", () => {
    const { errors } = read(`Resources:
  A: { Type: AWS::EC2::VPC, DependsOn: B, Properties: { CidrBlock: 10.0.0.0/16 } }
  B: { Type: AWS::EC2::VPC, DependsOn: A, Properties: { CidrBlock: 10.1.0.0/16 } }
`);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("form a circle");
  });

  it("AWS's own refusals, with the template's names for ids, and only the first cause", () => {
    const { errors, topology } = read(`${VPC}  Wide:\n    Type: AWS::EC2::Subnet\n    Properties:\n      VpcId: !Ref Vpc\n      CidrBlock: 10.9.0.0/24\n  Server:\n    Type: AWS::EC2::Instance\n    Properties:\n      ImageId: ami-1\n      SubnetId: !Ref Wide\n`);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 7, message: expect.stringMatching(/^Wide: Invalid\w+/) });
    expect(errors[0].message).not.toMatch(/vpc-[0-9a-f]{17}/);
    expect(topology.subnets).toEqual([]);
  });

  it("leaves nothing of a resource that fails halfway", () => {
    const { errors, topology } = read(`${VPC}  G:\n    Type: AWS::EC2::SecurityGroup\n    Properties:\n      VpcId: !Ref Vpc\n      GroupDescription: x\n      SecurityGroupIngress:\n        - { IpProtocol: tcp, FromPort: 90, ToPort: 80, CidrIp: 0.0.0.0/0 }\n`);
    expect(errors[0]).toMatchObject({ line: 7, message: expect.stringContaining("InvalidPermission.Malformed") });
    expect(topology.securityGroups).toHaveLength(1);
  });

  it("needs a VPC where AWS would take the default one", () => {
    expect(firstError("Resources:\n  I:\n    Type: AWS::EC2::Instance\n    Properties:\n      ImageId: ami-1\n").message).toContain("PacketWalk has none");
    expect(firstError("Resources:\n  G:\n    Type: AWS::EC2::SecurityGroup\n    Properties:\n      GroupDescription: x\n").message).toContain("PacketWalk has none");
  });

  it("refuses DNS hostnames without DNS support, as -vpc.html says", () => {
    expect(firstError(`${VPC}      EnableDnsSupport: false\n      EnableDnsHostnames: true\n`).message).toContain("You can only enable DNS hostnames if you've enabled DNS support");
  });
});

describe("what isn't simulated is left out, not guessed", () => {
  const notes = (body: string) => good(body).notes.join("\n");
  it("and so is what needs it", () => {
    const all = notes(`${VPC}  Eni: { Type: AWS::EC2::NetworkInterface, Properties: { SubnetId: x } }\n  R:\n    Type: AWS::EC2::RouteTable\n    Properties: { VpcId: !Ref Vpc }\n  Out:\n    Type: AWS::EC2::Route\n    Properties: { RouteTableId: !Ref R, DestinationCidrBlock: 0.0.0.0/0, NetworkInterfaceId: !Ref Eni }\n`);
    expect(all).toContain("Left out: Eni (AWS::EC2::NetworkInterface, line 7). Not here: the type AWS::EC2::NetworkInterface.");
    expect(all).toContain("Left out: Out (AWS::EC2::Route");
  });
  it("private DNS for Amazon S3, when the template doesn't say who it's for", () => {
    const body = `${VPC}      EnableDnsHostnames: true\n  S: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/24 } }\n  E:\n    Type: AWS::EC2::VPCEndpoint\n    Properties:\n      VpcEndpointType: Interface\n      VpcId: !Ref Vpc\n      ServiceName: !Sub "com.amazonaws.\${AWS::Region}.s3"\n      SubnetIds: [!Ref S]\n      PrivateDnsEnabled: true\n`;
    expect(notes(body)).toContain("AWS's documentation doesn't say what applies then");
    expect(good(`${body}      DnsOptions: { PrivateDnsOnlyForInboundResolverEndpoint: AllResolvers }\n`).topology.vpcEndpoints[0]).toMatchObject({ service: "s3", privateDns: "all" });
  });
  it("a bucket policy or endpoint policy of another kind", () => {
    expect(notes('Resources:\n  B: { Type: AWS::S3::Bucket, Properties: { BucketName: my-own-files } }\n  P:\n    Type: AWS::S3::BucketPolicy\n    Properties:\n      Bucket: !Ref B\n      PolicyDocument:\n        Version: "2012-10-17"\n        Statement: [{ Effect: Allow, Principal: "*", Action: "s3:GetObject", Resource: !Sub "${B.Arn}/*" }]\n')).toContain("Left out: P (AWS::S3::BucketPolicy");
  });
  it("a web ACL for CloudFront belongs in the template for us-east-1", () => {
    const acl = "Resources:\n  A:\n    Type: AWS::WAFv2::WebACL\n    Properties:\n      Name: edge\n      Scope: CLOUDFRONT\n      DefaultAction: { Allow: {} }\n      VisibilityConfig: { CloudWatchMetricsEnabled: true, MetricName: edge, SampledRequestsEnabled: true }\n";
    expect(firstError(acl).message).toContain("only for us-east-1");
    const both = aws.parseCloudFormation(VPC, acl);
    expect(both.errors).toEqual([]);
    expect(both.topology.webAcls).toMatchObject([{ name: "edge", scope: "cloudfront" }]);
    expect(aws.parseCloudFormation(VPC, "Resources:\n  V: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.1.0.0/16 } }\n").notes.join()).toContain("in us-east-1: PacketWalk simulates eu-west-2");
    expect(aws.parseCloudFormation(VPC, "Resources:\n  V: 1\n").errors[0]).toMatchObject({ file: "us-east-1.yaml", line: 2 });
  });
});

describe("the YAML reader", () => {
  it("still refuses tags, unless it's asked to take them", () => {
    expect(() => parseYaml("a: !Ref b")).toThrow("tags aren't supported");
    const tag = (name: string, value: NonNullable<ReturnType<typeof parseYaml>>, line: number, col: number) => ({ kind: "map" as const, line, col, entries: [{ key: `!${name}`, line, col, value }] });
    expect(yamlToJs(parseYaml('list:\n  - !A\n  - !B x\n  - !C [1, !D "y # z"]\n  - !E\n    k: v\nend: [a,\n  b]\n', { tag }))).toEqual({ list: [{ "!A": "" }, { "!B": "x" }, { "!C": ["1", { "!D": "y # z" }] }, { "!E": { k: "v" } }], end: ["a", "b"] });
  });
});

it("knows every type the export can write", () => {
  // The types are in the test of the export, and in the tests of what came later. Each of those networks goes through `survives`.
  expect(aws.IMPORTED_TYPES).toContain("AWS::EC2::VPC");
  expect(aws.IMPORTED_TYPES.length).toBeGreaterThan(65);
});

// Step 8.3f. The quoted rules and their pages are in cfnTemplate.ts and cloudformationImport.ts.
describe("what AWS's pages rule out in a template", () => {
  const sg = (description: string) => `${VPC}  Group:\n    Type: AWS::EC2::SecurityGroup\n    Properties:\n      VpcId: !Ref Vpc\n      GroupDescription: ${description}\n`;
  const about = (body: string) => good(body).topology.securityGroups.find((g) => g.name !== "default")!.description;

  it("no functions for the delimiter of Join and Split", () => {
    expect(about(sg('!Join [ ":", [ a, b, c ] ]'))).toBe("a:b:c");
    expect(firstError(sg('!Join [ !Ref AWS::Region, [ a, b ] ]')).message).toMatch(/delimiter of Fn::Join can't come from Ref/);
    // "a||c|" gives ["a", "", "c", ""]: the page's example.
    expect(about(sg('!Join [ "-", !Split [ "|", "a||c|" ] ]'))).toBe("a--c-");
    expect(firstError(sg('!Select [ 0, !Split [ !Ref AWS::Region, "a" ] ]')).message).toMatch(/delimiter of Fn::Split can't come from Ref/);
  });

  it("only Ref for an attribute's name, and nothing for the resource of GetAtt, without the language extensions", () => {
    const named = `Parameters:\n  What: { Type: String, Default: CidrBlock }\n`;
    expect(about(named + sg("{ 'Fn::GetAtt': [ Vpc, !Ref What ] }"))).toBe("10.0.0.0/16");
    expect(firstError(sg("{ 'Fn::GetAtt': [ Vpc, !Sub CidrBlock ] }")).message).toMatch(/attribute in Fn::GetAtt can't come from Fn::Sub/);
    expect(firstError(sg("{ 'Fn::GetAtt': [ !Sub Vpc, CidrBlock ] }")).message).toMatch(/resource in Fn::GetAtt can't come from Fn::Sub/);
    expect(about("Transform: AWS::LanguageExtensions\n" + sg("{ 'Fn::GetAtt': [ !Sub Vpc, CidrBlock ] }"))).toBe("10.0.0.0/16");
  });

  it("only Ref and FindInMap for the keys of FindInMap, and no functions in Mappings", () => {
    const map = "Mappings:\n  Sizes:\n    eu-west-2: { Name: london }\n";
    expect(about(map + sg("!FindInMap [ Sizes, !Ref AWS::Region, Name ]"))).toBe("london");
    expect(firstError(map + sg("!FindInMap [ Sizes, !Sub '${AWS::Region}', Name ]")).message).toMatch(/key of Fn::FindInMap can't come from Fn::Sub/);
    expect(firstError(`Mappings:\n  Sizes:\n    eu-west-2: { Name: !Ref AWS::Region }\n${VPC}`).message).toMatch(/^Ref can't be used here/);
  });

  it("no resources in a condition", () => {
    expect(firstError(`Conditions:\n  Big: !Equals [ !GetAtt Vpc.CidrBlock, 10.0.0.0/16 ]\n${VPC}`)).toMatchObject({ message: expect.stringMatching(/^The condition Big refers to the resource Vpc/) as string });
    good(`Conditions:\n  Here: !Equals [ !Ref AWS::Region, eu-west-2 ]\n${VPC}`);
  });

  it("parameters with a type and a name of their own", () => {
    expect(firstError(`Parameters:\n  Office: { Default: a }\n${VPC}`).message).toMatch(/has no Type/);
    expect(firstError(`Parameters:\n  my-office: { Type: String, Default: a }\n${VPC}`).message).toMatch(/only have letters and digits/);
    expect(firstError(`Parameters:\n  Vpc: { Type: String, Default: a }\n${VPC}`).message).toMatch(/a parameter and of a resource/);
    expect(firstError(`Parameters:\n  Office: { Type: String, Default: a, Description: ${"x".repeat(4001)} }\n${VPC}`).message).toMatch(/4000 at most/);
  });

  it("a record names its zone once, and by name with a dot at the end", () => {
    const record = (zone: string) => `${VPC}  Zone:\n    Type: AWS::Route53::HostedZone\n    Properties:\n      Name: corp.example\n      VPCs: [ { VPCId: !Ref Vpc, VPCRegion: eu-west-2 } ]\n  Www:\n    Type: AWS::Route53::RecordSet\n    DependsOn: Zone\n    Properties: { Name: www.corp.example, Type: A, TTL: "60", ResourceRecords: [ 10.0.0.5 ], ${zone} }\n`;
    expect(good(record("HostedZoneName: corp.example.")).topology.hostedZones[0].records).toHaveLength(1);
    expect(good(record("HostedZoneId: !Ref Zone")).topology.hostedZones[0].records).toHaveLength(1);
    expect(firstError(record("HostedZoneName: corp.example")).message).toMatch(/needs a dot at its end/);
    expect(firstError(record("HostedZoneName: other.example.")).message).toMatch(/No hosted zone is called other\.example\. /);
    expect(firstError(record("HostedZoneName: corp.example., HostedZoneId: !Ref Zone")).message).toMatch(/not both/);
  });
});

// Step 8.3g. The quoted rules and their pages are in cloudformationImport.ts.
describe("properties that a resource has to have, or can't have together", () => {
  const one = (type: string, properties: string) => `${VPC}  Subnet:\n    Type: AWS::EC2::Subnet\n    Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.0.0/24 }\n  Thing:\n    Type: AWS::${type}\n    Properties: { ${properties} }\n`;
  const refused = (type: string, properties: string) => firstError(one(type, properties)).message;
  const fine = (type: string, properties: string) => good(one(type, properties)).topology;

  it("required by their pages", () => {
    expect(refused("EC2::CustomerGateway", "IpAddress: 203.0.113.5")).toMatch(/property Type is missing/);
    expect(refused("EC2::VPNGateway", "AmazonSideAsn: 64512")).toMatch(/property Type is missing/);
    expect(refused("EC2::PrefixList", "PrefixListName: a, MaxEntries: 2")).toMatch(/AddressFamily is missing/);
    expect(refused("WAFv2::IPSet", "Scope: REGIONAL, Addresses: [ 203.0.113.0/24 ]")).toMatch(/IPAddressVersion is missing/);
    expect(refused("WAFv2::IPSet", "Scope: REGIONAL, IPAddressVersion: IPV4")).toMatch(/Addresses is missing/);
    expect(fine("WAFv2::IPSet", "Scope: REGIONAL, IPAddressVersion: IPV4, Addresses: []").ipSets).toHaveLength(1);
    expect(refused("CloudFront::OriginAccessControl", "OriginAccessControlConfig: { Name: a, OriginAccessControlOriginType: s3, SigningBehavior: always }")).toMatch(/SigningProtocol is missing/);
    expect(refused("CloudFront::OriginAccessControl", `OriginAccessControlConfig: { Name: ${"a".repeat(65)}, OriginAccessControlOriginType: s3, SigningBehavior: always, SigningProtocol: sigv4 }`)).toMatch(/64 characters/);
  });

  it("the ASN of a customer gateway, in the property for its size", () => {
    const asn = (p: string) => `Type: ipsec.1, IpAddress: 203.0.113.5${p}`;
    expect(fine("EC2::CustomerGateway", asn("")).customerGateways[0].bgpAsn).toBe(65000);
    fine("EC2::CustomerGateway", asn(", BgpAsn: 2147483647"));
    fine("EC2::CustomerGateway", asn(", BgpAsnExtended: 2147483648"));
    expect(refused("EC2::CustomerGateway", asn(", BgpAsn: 2147483648"))).toMatch(/goes in BgpAsnExtended/);
    expect(refused("EC2::CustomerGateway", asn(", BgpAsnExtended: 65010"))).toMatch(/goes in BgpAsn\./);
    expect(refused("EC2::CustomerGateway", asn(", BgpAsn: 65010, BgpAsnExtended: 2147483648"))).toMatch(/not both/);
  });

  it("an instance's image, and its subnet in one place", () => {
    expect(refused("EC2::Instance", "SubnetId: !Ref Subnet")).toMatch(/ImageId is missing/);
    expect(refused("EC2::Instance", "ImageId: ami-1, SubnetId: !Ref Subnet, NetworkInterfaces: [ { DeviceIndex: '0', SubnetId: !Ref Subnet } ]")).toMatch(/SubnetId goes inside NetworkInterfaces/);
    expect(refused("EC2::Instance", "ImageId: ami-1, NetworkInterfaces: [ { SubnetId: !Ref Subnet } ]")).toMatch(/DeviceIndex is missing/);
    expect(fine("EC2::Instance", "ImageId: ami-1, NetworkInterfaces: [ { DeviceIndex: '0', SubnetId: !Ref Subnet } ]").instances).toHaveLength(1);
  });

  it("no subnets for a gateway endpoint", () => {
    expect(refused("EC2::VPCEndpoint", "VpcId: !Ref Vpc, ServiceName: com.amazonaws.eu-west-2.s3, SubnetIds: [ !Ref Subnet ]")).toMatch(/gateway endpoint can't have SubnetIds/);
    expect(fine("EC2::VPCEndpoint", "VpcId: !Ref Vpc, VpcEndpointType: Interface, ServiceName: com.amazonaws.eu-west-2.sqs, SubnetIds: [ !Ref Subnet ]").vpcEndpoints).toHaveLength(1);
  });

  it("the action of a WAF rule, or the override of a rule group", () => {
    const seen = "VisibilityConfig: { SampledRequestsEnabled: true, CloudWatchMetricsEnabled: true, MetricName: a }", group = "Statement: { ManagedRuleGroupStatement: { VendorName: AWS, Name: AWSManagedRulesSQLiRuleSet } }";
    const own = "Statement: { ByteMatchStatement: { FieldToMatch: { UriPath: {} }, PositionalConstraint: STARTS_WITH, SearchString: /admin, TextTransformations: [ { Priority: 0, Type: NONE } ] } }";
    const acl = (rule: string, visible = seen) => `Scope: REGIONAL, DefaultAction: { Allow: {} }, ${visible ? `${visible}, ` : ""}Rules: [ { Name: r, Priority: 0, ${rule} } ]`;
    expect(fine("WAFv2::WebACL", acl(`${seen}, ${group}, OverrideAction: { None: {} }`)).webAcls[0].rules).toHaveLength(1);
    expect(fine("WAFv2::WebACL", acl(`${seen}, ${own}, Action: { Block: {} }`)).webAcls[0].rules).toHaveLength(1);
    expect(refused("WAFv2::WebACL", acl(`${seen}, ${group}`))).toMatch(/has no OverrideAction/);
    expect(refused("WAFv2::WebACL", acl(`${seen}, ${group}, OverrideAction: { None: {} }, Action: { Block: {} }`))).toMatch(/can't have Action/);
    expect(refused("WAFv2::WebACL", acl(`${seen}, ${own}, Action: { Block: {} }, OverrideAction: { None: {} }`))).toMatch(/can't have OverrideAction/);
    expect(refused("WAFv2::WebACL", acl(`${own}, Action: { Block: {} }`))).toMatch(/VisibilityConfig is missing/);
    expect(refused("WAFv2::WebACL", acl(`${seen}, ${own}, Action: { Block: {} }`, ""))).toMatch(/VisibilityConfig is missing/);
  });
});
