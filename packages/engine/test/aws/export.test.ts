import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl, show, type HclBody } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const ALL = "0.0.0.0/0";
const trust = (...AWS: string[]) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS }, Action: "sts:AssumeRole" }] });
const step = (t: aws.AwsTopology, f: (t: aws.AwsTopology) => aws.Result) => { const r = f(t); return { t: ok(r), id: (r as { id?: string }).id! }; };

/** A VPC on its own: nothing about its defaults has changed. */
const bare = () => ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));

/** One of everything, with the awkward cases: changed defaults, groups naming each other, a secondary block, a stopped instance, a blackhole route, strange names. */
function everything() {
  let t = aws.emptyTopology();
  const go = (f: (t: aws.AwsTopology) => aws.Result) => { const r = step(t, f); t = r.t; return r.id; };
  const vpc = go((t) => aws.createVpc(t, { name: "app: \"prod\" #1 ${x}", cidr: "10.0.0.0/16" }));
  const main = t.vpcs[0].mainRouteTableId;
  const acl = t.vpcs[0].defaultNetworkAclId;
  const dflt = t.securityGroups[0].id;
  go((t) => aws.associateVpcCidr(t, vpc, "10.1.0.0/16"));
  const pub = go((t) => aws.createSubnet(t, { vpcId: vpc, name: "web", cidr: "10.0.1.0/24", az: "eu-west-2a" }));
  const priv = go((t) => aws.createSubnet(t, { vpcId: vpc, name: "web", cidr: "10.1.2.0/24", az: "eu-west-2b" }));
  go((t) => aws.setAutoAssignPublicIp(t, pub, true));
  const igw = go((t) => aws.createInternetGateway(t, { name: "igw" }));
  go((t) => aws.attachInternetGateway(t, igw, vpc));
  go((t) => aws.createInternetGateway(t, { name: "spare" }));
  const list = go((t) => aws.createPrefixList(t, { name: "offices", maxEntries: 5, entries: [{ cidr: "198.51.100.0/24", description: "Leeds" }, { cidr: "203.0.113.7/32" }] }));
  const web = go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "Web servers" }));
  const db = go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "db", description: "Databases" }));
  go((t) => aws.addSecurityGroupRule(t, web, "inbound", { protocol: "tcp", from: 443, to: 443, peer: { cidr: ALL }, description: "HTTPS: all" }));
  go((t) => aws.addSecurityGroupRule(t, web, "inbound", { protocol: "icmp", from: 8, to: -1, peer: { prefixListId: list } }));
  go((t) => aws.addSecurityGroupRule(t, web, "inbound", { protocol: "50", peer: { cidr: "10.0.0.0/8" } }));
  go((t) => aws.addSecurityGroupRule(t, web, "outbound", { protocol: "tcp", from: 5432, to: 5432, peer: { groupId: db } }));
  go((t) => aws.addSecurityGroupRule(t, db, "inbound", { protocol: "tcp", from: 5432, to: 5432, peer: { groupId: web } }));
  go((t) => aws.deleteSecurityGroupRule(t, db, "outbound", t.securityGroups.find((g) => g.id === db)!.outbound[0].id));
  go((t) => aws.addSecurityGroupRule(t, dflt, "inbound", { protocol: "tcp", from: 22, to: 22, peer: { groupId: web } }));
  go((t) => aws.addNetworkAclEntry(t, acl, "inbound", { number: 90, protocol: "tcp", from: 23, to: 23, cidr: ALL, action: "deny" }));
  const own = go((t) => aws.createNetworkAcl(t, { vpcId: vpc, name: "strict" }));
  go((t) => aws.addNetworkAclEntry(t, own, "inbound", { number: 100, protocol: "icmp", from: -1, to: -1, cidr: "10.0.0.0/8", action: "allow" }));
  go((t) => aws.addNetworkAclEntry(t, own, "outbound", { number: 100, protocol: "udp", from: 1024, to: 65535, cidr: "10.0.0.0/8", action: "allow" }));
  go((t) => aws.addNetworkAclEntry(t, own, "outbound", { number: 110, protocol: "50", cidr: "10.0.0.0/8", action: "allow" }));
  go((t) => aws.associateNetworkAcl(t, priv, own));
  const table = go((t) => aws.createRouteTable(t, { vpcId: vpc, name: "private" }));
  go((t) => aws.associateRouteTable(t, priv, table));
  go((t) => aws.createRoute(t, main, { destination: ALL, gatewayId: igw }));
  const natIp = go((t) => aws.allocateAddress(t, { name: "nat" }));
  const nat = go((t) => aws.createNatGateway(t, { subnetId: pub, allocationId: natIp, name: "nat" }));
  const regional = go((t) => aws.createNatGateway(t, { availabilityMode: "regional", vpcId: vpc }));
  const gone = go((t) => aws.createNatGateway(t, { availabilityMode: "regional", vpcId: vpc }));
  go((t) => aws.createRoute(t, table, { destination: ALL, natGatewayId: nat }));
  go((t) => aws.createRoute(t, table, { destination: "198.51.100.0/24", natGatewayId: regional }));
  go((t) => aws.createRoute(t, table, { destination: "192.0.2.0/24", natGatewayId: gone }));
  go((t) => aws.deleteNatGateway(t, gone));
  const server = go((t) => aws.runInstance(t, { name: "server", subnetId: pub, os: "Ubuntu", securityGroupIds: [web, dflt] }));
  const off = go((t) => aws.runInstance(t, { name: "off", subnetId: priv, os: "Windows", securityGroupIds: [db], associatePublicIp: false }));
  go((t) => aws.stopInstance(t, off));
  const data = go((t) => aws.createVpc(t, { name: "data", cidr: "10.7.0.0/16" }));
  const pcx = go((t) => aws.createPeeringConnection(t, { name: "app-data", vpcId: vpc, peerVpcId: data }));
  go((t) => aws.acceptPeeringConnection(t, pcx));
  for (const id of [vpc, data]) go((t) => aws.modifyVpcAttribute(t, id, "enableDnsHostnames", true));
  go((t) => aws.setPeeringDnsResolution(t, pcx, { requester: true, accepter: true }));
  const dopt = go((t) => aws.createDhcpOptions(t, { name: "corp", domainNameServers: ["10.0.1.53", "AmazonProvidedDNS"], domainName: "corp.example", ntpServers: ["169.254.169.123"], netbiosNameServers: ["10.0.1.54"], netbiosNodeType: 2 }));
  go((t) => aws.associateDhcpOptions(t, vpc, dopt));
  go((t) => aws.associateDhcpOptions(t, data, aws.NO_DHCP_OPTIONS));
  const zone = go((t) => aws.createHostedZone(t, { name: "corp.example", vpcId: vpc, comment: "Internal: names" }));
  go((t) => aws.associateVpcWithZone(t, zone, data));
  go((t) => aws.setTags(t, zone, [{ key: "team", value: "net" }]));
  go((t) => aws.saveRecord(t, zone, { name: "db.corp.example", type: "A", ttl: 300, values: ["10.1.2.10", "10.1.2.11"] }));
  go((t) => aws.saveRecord(t, zone, { name: "*.corp.example", type: "CNAME", ttl: 60, values: ["db.corp.example"] }));
  const dark = go((t) => aws.createVpc(t, { name: "dark", cidr: "10.8.0.0/16" }));
  go((t) => aws.modifyVpcAttribute(t, dark, "enableDnsHostnames", true));
  go((t) => aws.modifyVpcAttribute(t, dark, "enableDnsSupport", false));
  go((t) => aws.createRoute(t, main, { destination: "10.7.0.0/16", vpcPeeringConnectionId: pcx }));
  go((t) => aws.createRoute(t, table, { destination: "10.7.0.0/16", vpcPeeringConnectionId: pcx }));
  const far = go((t) => aws.createSecurityGroup(t, { vpcId: data, name: "far", description: "In the peer VPC" }));
  go((t) => aws.addSecurityGroupRule(t, far, "inbound", { protocol: "tcp", from: 5432, to: 5432, peer: { groupId: db } }));
  const ip = go((t) => aws.allocateAddress(t));
  go((t) => aws.associateAddress(t, ip, server));
  go((t) => aws.createPolicy(t, { name: "switch", description: "To roles: some", document: JSON.stringify({ Version: "2008-10-17", Statement: { Effect: "Allow", Action: "sts:AssumeRole", Resource: "arn:aws:iam::123456789012:role/*", Condition: { StringEquals: { "aws:ResourceTag/cost center": "${net}" } } } }) }));
  const sam = go((t) => aws.createUser(t, { name: "sam", policyArns: [aws.policyArn("switch")] }));
  go((t) => aws.setTags(t, sam, [{ key: "team", value: "net" }]));
  go((t) => aws.createRole(t, { name: "admin", description: "Everything", trustPolicy: trust("arn:aws:iam::123456789012:root", aws.userArn("sam")), policyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"] }));
  expect(aws.validate(t)).toEqual([]);
  return { t, vpc, main, table, web, db, dflt, gone, pcx, far, data };
}

/**
 * Every property each type has, as listed on its page of the template reference in December 2026 (IPv6, IPAM and Outposts ones left out):
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/AWS_EC2.html. "!" marks what the page says is required.
 */
const REFERENCE: Record<string, string> = {
  VPC: "CidrBlock EnableDnsHostnames EnableDnsSupport InstanceTenancy Tags",
  VPCCidrBlock: "CidrBlock VpcId!",
  Subnet: "AvailabilityZone AvailabilityZoneId CidrBlock MapPublicIpOnLaunch Tags VpcId!",
  InternetGateway: "Tags",
  VPCGatewayAttachment: "InternetGatewayId VpcId! VpnGatewayId",
  RouteTable: "Tags VpcId!",
  Route: "DestinationCidrBlock DestinationPrefixListId GatewayId NatGatewayId RouteTableId! VpcPeeringConnectionId",
  VPCPeeringConnection: "AssumeRoleRegion PeerOwnerId PeerRegion PeerRoleArn PeerVpcId! PeerVpcPeeringConnectionOptions Tags VpcId! VpcPeeringConnectionOptions",
  DHCPOptions: "DomainName DomainNameServers NetbiosNameServers NetbiosNodeType NtpServers Tags",
  VPCDHCPOptionsAssociation: "DhcpOptionsId! VpcId!",
  SubnetRouteTableAssociation: "RouteTableId! SubnetId!",
  EIP: "Domain InstanceId Tags",
  NatGateway: "AllocationId AvailabilityMode AvailabilityZoneAddresses ConnectivityType PrivateIpAddress SubnetId Tags VpcId",
  SecurityGroup: "GroupDescription! GroupName SecurityGroupEgress SecurityGroupIngress Tags VpcId",
  SecurityGroupIngress: "CidrIp Description FromPort GroupId GroupName IpProtocol! SourcePrefixListId SourceSecurityGroupId ToPort",
  SecurityGroupEgress: "CidrIp Description DestinationPrefixListId DestinationSecurityGroupId FromPort GroupId! IpProtocol! ToPort",
  NetworkAcl: "Tags VpcId!",
  NetworkAclEntry: "CidrBlock Egress Icmp NetworkAclId! PortRange Protocol! RuleAction! RuleNumber!",
  SubnetNetworkAclAssociation: "NetworkAclId! SubnetId!",
  PrefixList: "AddressFamily! Entries MaxEntries PrefixListName! Tags",
  Instance: "ImageId InstanceType NetworkInterfaces Tags",
  "AWS::Route53::HostedZone": "HostedZoneConfig HostedZoneFeatures HostedZoneTags Name QueryLoggingConfig VPCs",
  "AWS::IAM::ManagedPolicy": "Description Groups ManagedPolicyName Path PolicyDocument! Roles Users",
  "AWS::IAM::User": "Groups LoginProfile ManagedPolicyArns Path PermissionsBoundary Policies Tags UserName",
  "AWS::IAM::Role": "AssumeRolePolicyDocument! Description ManagedPolicyArns MaxSessionDuration Path PermissionsBoundary Policies RoleName Tags",
  "AWS::Route53::RecordSet": "AliasTarget Comment HostedZoneId HostedZoneName Name! ResourceRecords SetIdentifier TTL Type!",
};

type Resource = { Type: string; DependsOn?: string | string[]; Properties?: Record<string, any> };
const template = (t: aws.AwsTopology) => yamlToJs(parseYaml(aws.toCloudFormation(t))) as { Parameters?: Record<string, any>; Resources: Record<string, Resource> };
const ofType = (r: Record<string, Resource>, type: string) => Object.entries(r).filter(([, x]) => x.Type === `AWS::EC2::${type}`).map(([id, x]) => ({ id, ...x, p: x.Properties ?? {} }));
/** Every logical id a value refers to. */
const refsIn = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(refsIn) : v && typeof v === "object"
  ? Object.entries(v).flatMap(([k, x]) => (k === "Ref" ? [x as string] : k === "Fn::GetAtt" ? [(x as string[])[0]] : refsIn(x))) : []);

describe("CloudFormation export", () => {
  it("uses only documented types and properties, and gives the required ones", () => {
    const { Resources } = template(everything().t);
    const types = new Set<string>();
    for (const [id, r] of Object.entries(Resources)) {
      const type = r.Type.replace("AWS::EC2::", "");
      types.add(type);
      expect(id).toMatch(/^[A-Za-z0-9]+$/);
      const known = REFERENCE[type].split(" ");
      expect(known.map((k) => k.replace("!", "")), `${id} (${type})`).toEqual(expect.arrayContaining(Object.keys(r.Properties ?? {})));
      expect(Object.keys(r.Properties ?? {}), `${id} (${type})`).toEqual(expect.arrayContaining(known.filter((k) => k.endsWith("!")).map((k) => k.slice(0, -1))));
    }
    // Everything above is exercised.
    expect([...types].sort()).toEqual(Object.keys(REFERENCE).sort());
  });

  it("refers only to what's in the template, without going round in circles", () => {
    const { Resources, Parameters } = template(everything().t);
    const needs = new Map(Object.entries(Resources).map(([id, r]) => [id, [...refsIn(r.Properties), ...[r.DependsOn ?? []].flat()].filter((x) => !Parameters?.[x])]));
    for (const [id, list] of needs) for (const x of list) expect(Object.keys(Resources), `${id} needs ${x}`).toContain(x);
    while (needs.size) {
      const ready = [...needs].filter(([, list]) => list.every((x) => !needs.has(x)));
      expect(ready.length, `circle among ${[...needs.keys()]}`).toBeGreaterThan(0);
      for (const [id] of ready) needs.delete(id);
    }
  });

  it("leaves an unchanged VPC's defaults to AWS", () => {
    const { Resources, Parameters } = template(bare());
    expect(Resources).toEqual({ VpcApp: { Type: "AWS::EC2::VPC", Properties: { CidrBlock: "10.0.0.0/16", Tags: [{ Key: "Name", Value: "app" }] } } });
    expect(Parameters).toBeUndefined();
    let t = bare();
    t = ok(aws.createSubnet(t, { vpcId: t.vpcs[0].id, cidr: "10.0.1.0/24" }));
    t = ok(aws.runInstance(t, { subnetId: t.subnets[0].id }));
    const [i] = ofType(template(t).Resources, "Instance");
    expect(i.p.NetworkInterfaces[0].GroupSet).toEqual([{ "Fn::GetAtt": ["VpcApp", "DefaultSecurityGroup"] }]);
  });

  it("replaces the defaults that a template can't change", () => {
    const { t } = everything();
    const { Resources: r } = template(t);
    // The main table's subnet and the default network ACL's subnet get explicit associations.
    const main = ofType(r, "Route").find((x) => x.p.GatewayId)!.p.RouteTableId.Ref;
    expect(ofType(r, "SubnetRouteTableAssociation").map((x) => x.p.RouteTableId.Ref)).toContain(main);
    expect(ofType(r, "SubnetNetworkAclAssociation")).toHaveLength(2);
    expect(ofType(r, "SecurityGroup").map((x) => x.p.GroupName).sort()).toEqual(["db", "far", "packetwalk-default", "web"]);
    // Its rule from the group itself now names the replacement.
    const own = ofType(r, "SecurityGroup").find((x) => x.p.GroupName === "packetwalk-default")!.id;
    expect(ofType(r, "SecurityGroupIngress").filter((x) => x.p.GroupId["Fn::GetAtt"][0] === own).map((x) => x.p.SourceSecurityGroupId["Fn::GetAtt"][0])).toContain(own);
  });

  it("keeps AWS from adding its allow-all outbound rule", () => {
    const { Resources: r } = template(everything().t);
    const db = ofType(r, "SecurityGroup").find((x) => x.p.GroupName === "db")!;
    expect(db.p.SecurityGroupEgress).toEqual([{ IpProtocol: "-1", CidrIp: "127.0.0.1/32" }]);
    for (const g of ofType(r, "SecurityGroup")) expect(g.p.SecurityGroupEgress.length).toBeGreaterThan(0);
  });

  it("writes protocols and ports as each type wants them", () => {
    const { Resources: r } = template(everything().t);
    const web = ofType(r, "SecurityGroup").find((x) => x.p.GroupName === "web")!.p.SecurityGroupIngress;
    expect(web[0]).toEqual({ IpProtocol: "tcp", FromPort: "443", ToPort: "443", CidrIp: ALL, Description: "HTTPS: all" });
    expect(web[1]).toEqual({ IpProtocol: "icmp", FromPort: "8", ToPort: "-1", SourcePrefixListId: { Ref: "PrefixListOffices" } });
    expect(web[2]).toEqual({ IpProtocol: "50", CidrIp: "10.0.0.0/8" });
    const entries = ofType(r, "NetworkAclEntry").filter((x) => x.p.NetworkAclId.Ref === "NetworkAclStrict").map(({ p: { NetworkAclId: _acl, CidrBlock: _cidr, RuleAction: _action, ...p } }) => p);
    expect(entries).toEqual([
      { RuleNumber: "100", Egress: "false", Protocol: "1", Icmp: { Type: "-1", Code: "-1" } },
      { RuleNumber: "100", Egress: "true", Protocol: "17", PortRange: { From: "1024", To: "65535" } },
      { RuleNumber: "110", Egress: "true", Protocol: "50" },
    ]);
  });

  it("waits for the gateway attachment, and for a secondary block", () => {
    const { Resources: r } = template(everything().t);
    const attached = ofType(r, "VPCGatewayAttachment")[0].id;
    expect(ofType(r, "Instance").map((i) => i.DependsOn)).toEqual([attached, undefined]);
    expect(ofType(r, "EIP").map((e) => e.DependsOn)).toEqual([attached, attached]);
    expect(ofType(r, "NatGateway").find((n) => n.p.AvailabilityMode)!.DependsOn).toBe(attached);
    expect(ofType(r, "Route").filter((x) => x.p.GatewayId).map((x) => x.DependsOn)).toEqual([attached]);
    expect(ofType(r, "Subnet").map((s) => s.DependsOn)).toEqual([undefined, ofType(r, "VPCCidrBlock")[0].id]);
  });

  it("exports both kinds of NAT gateway", () => {
    const { Resources: r } = template(everything().t);
    const [zonal, regional] = ofType(r, "NatGateway").map((n) => n.p);
    expect(zonal).toEqual({ SubnetId: { Ref: "SubnetWeb" }, AllocationId: { "Fn::GetAtt": ["ElasticIpNat", "AllocationId"] }, PrivateIpAddress: "10.0.1.4", Tags: [{ Key: "Name", Value: "nat" }] });
    expect(regional).toMatchObject({ AvailabilityMode: "regional" });
    expect(regional.SubnetId ?? regional.AllocationId).toBeUndefined();
  });

  it("keeps names as they are, and says what's left out", () => {
    const { t, gone } = everything();
    const { Resources: r, Parameters } = template(t);
    expect(ofType(r, "VPC")[0].p.Tags).toEqual([{ Key: "Name", Value: 'app: "prod" #1 ${x}' }]);
    expect(ofType(r, "Subnet").map((s) => s.id)).toEqual(["SubnetWeb", "SubnetWeb2"]);
    const text = aws.toCloudFormation(t);
    survives(t);
    expect(text).toContain(`# Left out: the blackhole route for 192.0.2.0/24. Its target, ${gone}, is gone or detached.`);
    expect(ofType(r, "Route").map((x) => x.p.DestinationCidrBlock)).not.toContain("192.0.2.0/24");
    expect(text).toMatch(/# off \(i-\w+\) is stopped in PacketWalk/);
    expect(Object.keys(Parameters!)).toEqual(["InstanceType", "UbuntuImage", "WindowsImage"]);
  });

  it("peers VPCs once their blocks are there, and waits with the rules that need it", () => {
    const { t, pcx, data, far } = everything();
    const { Resources: r } = template(t);
    const [p] = ofType(r, "VPCPeeringConnection");
    // While a request is pending the requester's VPC can't get another block, so the secondary one goes first.
    expect(p.DependsOn).toEqual([ofType(r, "VPCCidrBlock")[0].id]);
    expect(p.p).toEqual({ VpcId: { Ref: ofType(r, "VPC")[0].id }, PeerVpcId: { Ref: "VpcData" }, VpcPeeringConnectionOptions: { AllowDnsResolutionFromRemoteVpc: "true" }, PeerVpcPeeringConnectionOptions: { AllowDnsResolutionFromRemoteVpc: "true" }, Tags: [{ Key: "Name", Value: "app-data" }] });
    expect(ofType(r, "Route").filter((x) => x.p.VpcPeeringConnectionId?.Ref === p.id)).toHaveLength(2);
    const waiting = ofType(r, "SecurityGroupIngress").filter((x) => x.DependsOn);
    expect(waiting.map((x) => [x.DependsOn, x.p.GroupId["Fn::GetAtt"][0]])).toEqual([[p.id, "SecurityGroupFar"]]);
    const tf = config(t);
    expect(tf.of("aws_vpc_peering_connection").map((x) => [x.get("auto_accept"), x.get("depends_on")])).toEqual([["true", expect.stringContaining("aws_vpc_ipv4_cidr_block_association.")]]);
    expect(tf.of("aws_vpc_security_group_ingress_rule").filter((x) => x.name.startsWith("far")).map((x) => x.get("depends_on"))).toEqual([expect.stringContaining("aws_vpc_peering_connection.app_data")]);
    // Without the connection the routes are blackholes and the rule is stale: both are left out, and said so.
    const cut = ok(aws.deletePeeringConnection(t, pcx));
    for (const text of [aws.toCloudFormation(cut), aws.toTerraform(cut)]) {
      expect(text).toContain(`Left out: the blackhole route for 10.7.0.0/16`);
      expect(text).toContain(`Left out: 1 stale rule of the security group far (${far})`);
      expect(text).not.toMatch(/PeeringConnectionId|peering_connection_id/);
    }
    // A request that waits: CloudFormation accepts it by itself, Terraform is told not to.
    const asked = ok(aws.createPeeringConnection(cut, { vpcId: data, peerVpcId: t.vpcs[0].id, name: "again" }));
    expect(aws.toCloudFormation(asked)).toMatch(/# again \(pcx-\w+\) is waiting to be accepted/);
    expect(config(asked).of("aws_vpc_peering_connection")[0].get("auto_accept")).toBe("false");
    // A group that went with its VPC.
    const gone = ok(aws.deleteVpc(ok(aws.addSecurityGroupRule(t, t.securityGroups.find((g) => g.name === "web")!.id, "inbound", { protocol: "tcp", from: 1, to: 1, peer: { groupId: far } })), data));
    for (const text of [aws.toCloudFormation(gone), aws.toTerraform(gone)]) expect(text).toContain("Left out: 1 stale rule of the security group web");
  });

  it("is still a template when there's nothing in the network", () => {
    expect(template(aws.emptyTopology()).Resources).toEqual({});
  });
});

/** Arguments from each resource's page for provider 6.25: https://registry.terraform.io/providers/hashicorp/aws/6.25.0/docs */
const ARGUMENTS: Record<string, string> = {
  aws_vpc: "cidr_block enable_dns_hostnames enable_dns_support tags",
  aws_vpc_ipv4_cidr_block_association: "cidr_block vpc_id",
  aws_subnet: "availability_zone cidr_block map_public_ip_on_launch tags vpc_id",
  aws_internet_gateway: "tags vpc_id",
  aws_eip: "domain instance tags",
  aws_nat_gateway: "allocation_id availability_mode private_ip subnet_id tags vpc_id",
  aws_route_table: "tags vpc_id",
  aws_default_route_table: "default_route_table_id route.cidr_block route.gateway_id route.nat_gateway_id route.vpc_peering_connection_id tags",
  aws_route: "destination_cidr_block gateway_id nat_gateway_id route_table_id vpc_peering_connection_id",
  aws_vpc_dhcp_options: "domain_name domain_name_servers netbios_name_servers netbios_node_type ntp_servers tags",
  aws_vpc_dhcp_options_association: "dhcp_options_id vpc_id",
  aws_vpc_peering_connection: "accepter.allow_remote_vpc_dns_resolution requester.allow_remote_vpc_dns_resolution auto_accept peer_vpc_id tags vpc_id",
  aws_route_table_association: "route_table_id subnet_id",
  aws_security_group: "description name tags vpc_id",
  aws_default_security_group: ["ingress", "egress"].flatMap((b) => ["cidr_blocks", "description", "from_port", "prefix_list_ids", "protocol", "security_groups", "self", "to_port"].map((a) => `${b}.${a}`)).join(" ") + " tags vpc_id",
  aws_vpc_security_group_ingress_rule: "cidr_ipv4 description from_port ip_protocol prefix_list_id referenced_security_group_id security_group_id to_port",
  aws_vpc_security_group_egress_rule: "cidr_ipv4 description from_port ip_protocol prefix_list_id referenced_security_group_id security_group_id to_port",
  aws_network_acl: ["ingress", "egress"].flatMap((b) => ["action", "cidr_block", "from_port", "icmp_code", "icmp_type", "protocol", "rule_no", "to_port"].map((a) => `${b}.${a}`)).join(" ") + " subnet_ids tags vpc_id",
  aws_default_network_acl: ["ingress", "egress"].flatMap((b) => ["action", "cidr_block", "from_port", "icmp_code", "icmp_type", "protocol", "rule_no", "to_port"].map((a) => `${b}.${a}`)).join(" ") + " default_network_acl_id subnet_ids tags",
  aws_ec2_managed_prefix_list: "address_family entry.cidr entry.description max_entries name tags",
  aws_instance: "ami associate_public_ip_address instance_type private_ip subnet_id tags vpc_security_group_ids",
  aws_ec2_instance_state: "instance_id state",
  aws_route53_zone: "comment name tags vpc.vpc_id",
  aws_iam_policy: "description name policy tags",
  aws_iam_user: "name tags",
  aws_iam_role: "assume_role_policy description name tags",
  aws_iam_user_policy_attachment: "policy_arn user",
  aws_iam_role_policy_attachment: "policy_arn role",
  aws_route53_record: "name records ttl type zone_id",
};
const META = ["depends_on", "lifecycle.ignore_changes"];
const argumentsOf = (b: HclBody, prefix = ""): string[] => [...[...b.attrs.keys()].map((k) => prefix + k), ...b.blocks.flatMap((x) => argumentsOf(x.body, `${prefix}${x.type}.`))];
const config = (t: aws.AwsTopology) => {
  const body = parseHcl(aws.toTerraform(t));
  const resources = body.blocks.filter((b) => b.type === "resource").map((b) => ({ type: b.labels[0], name: b.labels[1], body: b.body, get: (k: string) => { const v = b.body.attrs.get(k); return v && show(v); } }));
  return { body, resources, of: (type: string) => resources.filter((r) => r.type === type) };
};

if (process.env.EXPORT_DIR) it("writes files for outside checks", async () => {
  const { writeFileSync } = await import("node:fs");
  const { t } = everything();
  writeFileSync(`${process.env.EXPORT_DIR}/main.yaml`, aws.toCloudFormation(t));
  writeFileSync(`${process.env.EXPORT_DIR}/main.tf`, aws.toTerraform(t));
});

describe("Terraform export", () => {
  it("uses only documented resources and arguments, each address once", () => {
    const { resources } = config(everything().t);
    for (const r of resources) expect([...ARGUMENTS[r.type].split(" "), ...META], r.type).toEqual(expect.arrayContaining(argumentsOf(r.body)));
    expect([...new Set(resources.map((r) => r.type))].sort()).toEqual(Object.keys(ARGUMENTS).sort());
    const addresses = resources.map((r) => `${r.type}.${r.name}`);
    expect(new Set(addresses).size).toBe(addresses.length);
    // Every reference leads to one of them.
    const text = aws.toTerraform(everything().t).replace(/"(?:[^"\\]|\\.)*"/g, "");
    for (const [address] of text.matchAll(/\baws_\w+\.\w+/g)) expect(addresses).toContain(address);
  });

  it("adopts the defaults only when they have changed", () => {
    expect(config(bare()).resources.map((r) => r.type)).toEqual(["aws_vpc"]);
    const { of } = config(everything().t);
    const [main] = of("aws_default_route_table");
    expect(main.get("default_route_table_id")).toMatch(/^aws_vpc\.\w+\.default_route_table_id$/);
    expect(main.body.blocks.map((b) => show((b.body.attrs.get("gateway_id") ?? b.body.attrs.get("vpc_peering_connection_id"))!))).toEqual(["aws_internet_gateway.igw.id", "aws_vpc_peering_connection.app_data.id"]);
    const [group] = of("aws_default_security_group");
    expect(group.body.blocks.map((b) => [b.type, ...["self", "security_groups", "cidr_blocks"].filter((k) => b.body.attrs.has(k))])).toEqual([["ingress", "self"], ["ingress", "security_groups"], ["egress", "cidr_blocks"]]);
    const [acl] = of("aws_default_network_acl");
    expect(acl.body.blocks.map((b) => b.type)).toEqual(["ingress", "ingress", "egress", "lifecycle"]);
  });

  it("gives ports as the provider wants them", () => {
    const { of } = config(everything().t);
    const web = [...of("aws_vpc_security_group_ingress_rule"), ...of("aws_vpc_security_group_egress_rule")].filter((r) => r.name.startsWith("web")).map((r) => [r.get("ip_protocol"), r.get("from_port"), r.get("to_port")]);
    expect(web).toEqual([['"tcp"', "443", "443"], ['"icmp"', "8", "-1"], ['"50"', "0", "0"], ['"-1"', undefined, undefined], ['"tcp"', "5432", "5432"]]);
  });

  it("escapes names, stops stopped instances, and leaves blackhole routes out", () => {
    const { t } = everything();
    const { of } = config(t);
    const tags = of("aws_vpc")[0].body.attrs.get("tags")!;
    const name = tags.k === "map" ? tags.entries.get("Name")! : undefined;
    expect(name).toMatchObject({ k: "str", v: 'app: "prod" #1 ${x}', interpolated: false });
    expect(aws.toTerraform(t)).toContain('#1 $${x}"');
    expect(of("aws_ec2_instance_state").map((r) => [r.get("instance_id"), r.get("state")])).toEqual([["aws_instance.off.id", '"stopped"']]);
    expect(of("aws_route").map((r) => r.get("destination_cidr_block"))).toEqual(['"0.0.0.0/0"', '"198.51.100.0/24"', '"10.7.0.0/16"']);
    expect(aws.toTerraform(t)).toContain("# Left out: the blackhole route for 192.0.2.0/24");
  });

  it("keeps a tag called for from becoming an expression", () => {
    const t = bare();
    const text = aws.toTerraform(ok(aws.setTags(t, t.vpcs[0].id, [{ key: "for", value: "me" }, { key: "a b", value: "50%" }])));
    const tags = parseHcl(text).blocks.find((b) => b.type === "resource")!.body.attrs.get("tags")!;
    expect(tags.k === "map" && [...tags.entries.keys()]).toEqual(["for", "a b"]);
  });

  it("writes DNS attributes, option sets and peering options out", () => {
    const { t } = everything();
    const { Resources: r } = template(t);
    expect(ofType(r, "VPC").map((v) => [v.p.EnableDnsSupport, v.p.EnableDnsHostnames])).toEqual([[undefined, "true"], [undefined, "true"], ["false", undefined]]);
    const [set] = ofType(r, "DHCPOptions");
    expect(set.p).toMatchObject({ DomainName: "corp.example", DomainNameServers: ["10.0.1.53", "AmazonProvidedDNS"], NtpServers: ["169.254.169.123"], NetbiosNameServers: ["10.0.1.54"], NetbiosNodeType: "2" });
    expect(ofType(r, "VPCDHCPOptionsAssociation").map((a) => a.p.DhcpOptionsId)).toEqual([{ Ref: set.id }, "default"]);
    expect(ofType(r, "VPCPeeringConnection")[0].p).toMatchObject({ VpcPeeringConnectionOptions: { AllowDnsResolutionFromRemoteVpc: "true" }, PeerVpcPeeringConnectionOptions: { AllowDnsResolutionFromRemoteVpc: "true" } });
    const { of } = config(t);
    expect(of("aws_vpc").map((v) => [v.get("enable_dns_support"), v.get("enable_dns_hostnames")])).toEqual([[undefined, "true"], [undefined, "true"], ["false", undefined]]);
    expect(of("aws_vpc_dhcp_options_association").map((a) => a.get("dhcp_options_id"))).toEqual(["aws_vpc_dhcp_options.corp.id", '"default"']);
    for (const text of [aws.toCloudFormation(t), aws.toTerraform(t)]) expect(text).toContain("DNS hostnames are on in PacketWalk, but can't be deployed");
  });

  it("writes private hosted zones with their VPCs, and never one that would become public", () => {
    const { t, vpc, data } = everything();
    const { Resources: r } = template(t);
    const [id, zone] = Object.entries(r).find(([, x]) => x.Type === "AWS::Route53::HostedZone")!;
    expect(zone.Properties).toMatchObject({ Name: "corp.example", HostedZoneConfig: { Comment: "Internal: names" }, VPCs: [{ VPCId: { Ref: ofType(r, "VPC")[0].id }, VPCRegion: "eu-west-2" }, { VPCId: { Ref: "VpcData" }, VPCRegion: "eu-west-2" }], HostedZoneTags: [{ Key: "team", Value: "net" }] });
    expect(Object.values(r).filter((x) => x.Type === "AWS::Route53::RecordSet").map((x) => x.Properties)).toEqual([
      { HostedZoneId: { Ref: id }, Name: "db.corp.example", Type: "A", TTL: "300", ResourceRecords: ["10.1.2.10", "10.1.2.11"] },
      { HostedZoneId: { Ref: id }, Name: "*.corp.example", Type: "CNAME", TTL: "60", ResourceRecords: ["db.corp.example"] },
    ]);
    const { of } = config(t);
    expect(of("aws_route53_zone")[0].body.blocks.map((b) => [b.type, show(b.body.attrs.get("vpc_id")!)])).toEqual([["vpc", expect.stringMatching(/^aws_vpc\.\w+\.id$/)], ["vpc", "aws_vpc.data.id"]]);
    expect(of("aws_route53_record").map((x) => [x.name, x.get("zone_id"), x.get("records")])).toEqual([["corp_example_a_db_corp_example", "aws_route53_zone.corp_example.zone_id", '["10.1.2.10", "10.1.2.11"]'], ["corp_example_cname_wildcard_corp_example", "aws_route53_zone.corp_example.zone_id", '["db.corp.example"]']]);
    const lone = { ...t, vpcs: t.vpcs.filter((v) => v.id !== vpc && v.id !== data), hostedZones: t.hostedZones };
    for (const text of [aws.toCloudFormation({ ...aws.emptyTopology(), vpcs: lone.vpcs, hostedZones: lone.hostedZones, networkAcls: [], securityGroups: [] }), aws.toTerraform({ ...aws.emptyTopology(), hostedZones: lone.hostedZones })]) {
      expect(text).toContain("Left out: the private hosted zone corp.example");
      expect(text).not.toMatch(/Route53::|aws_route53/);
    }
  });

  it("changes nothing in the network", () => {
    const { t } = everything();
    const before = JSON.stringify(t);
    aws.toTerraform(t); aws.toCloudFormation(t);
    expect(JSON.stringify(t)).toBe(before);
  });
});

describe("IAM in the exports", () => {
  const go = (t: aws.AwsTopology, f: (t: aws.AwsTopology) => aws.Result) => ok(f(t));

  it("CloudFormation: names, attachments, and the account it's deployed in", () => {
    const { t } = everything();
    const text = aws.toCloudFormation(t), r = template(t).Resources;
    expect(text).toContain("--capabilities CAPABILITY_NAMED_IAM");
    expect(aws.toCloudFormation(bare())).not.toContain("--capabilities");
    expect(r.PolicySwitch.Properties).toEqual({ ManagedPolicyName: "switch", Description: "To roles: some", PolicyDocument: { Version: "2008-10-17", Statement: { Effect: "Allow", Action: "sts:AssumeRole", Resource: { "Fn::Sub": "arn:aws:iam::${AWS::AccountId}:role/*" }, Condition: { StringEquals: { "aws:ResourceTag/cost center": "${net}" } } } } });
    expect(r.UserSam.Properties).toEqual({ UserName: "sam", ManagedPolicyArns: [{ Ref: "PolicySwitch" }], Tags: [{ Key: "team", Value: "net" }] });
    expect(r.RoleAdmin.Properties).toEqual({ RoleName: "admin", Description: "Everything", ManagedPolicyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"], AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal: { AWS: [{ "Fn::Sub": "arn:aws:iam::${AWS::AccountId}:root" }, { "Fn::GetAtt": ["UserSam", "Arn"] }] } }] } });
    expect(text).not.toContain("123456789012");
  });

  it("Terraform: the same", () => {
    const { t } = everything(), tf = config(t), text = aws.toTerraform(t);
    expect(tf.of("aws_iam_user_policy_attachment")[0].get("policy_arn")).toBe("aws_iam_policy.switch.arn");
    expect(tf.of("aws_iam_role_policy_attachment")[0].get("role")).toBe("aws_iam_role.admin.name");
    expect(text).toContain('data "aws_caller_identity" "current" {}');
    expect(text).toMatch(/"arn:aws:iam::\$\{data\.aws_caller_identity\.current\.account_id\}:root",\n\s+aws_iam_user\.sam\.arn\n/);
    expect(text).toContain('"aws:ResourceTag/cost center": "$${net}"');
    expect(text).not.toContain("123456789012");
    expect(aws.toTerraform(bare())).not.toContain("aws_caller_identity");
  });

  it("leaves out who was deleted, and roles that go round in a circle", () => {
    let t = go(aws.emptyTopology(), (t) => aws.createUser(t, { name: "kim" }));
    const kim = t.iamUsers[0].id;
    t = go(t, (t) => aws.createRole(t, { name: "a", trustPolicy: trust(aws.userArn("kim")) }));
    t = go(t, (t) => aws.createRole(t, { name: "b", trustPolicy: trust(aws.roleArn("a")) }));
    t = go(t, (t) => aws.updateTrustPolicy(t, t.iamRoles[0].id, trust(aws.userArn("kim"), aws.roleArn("b"), aws.roleArn("a"))));
    const policy = (t: aws.AwsTopology, id: string) => template(t).Resources[id].Properties!.AssumeRolePolicyDocument.Statement[0];
    // Whichever link was dropped, no circle is left.
    const refs = (id: string) => refsIn(policy(t, id)).filter((x) => x.startsWith("Role"));
    expect(refs("RoleA")).not.toContain("RoleA");
    expect(refs("RoleA").includes("RoleB") && refs("RoleB").includes("RoleA")).toBe(false);
    for (const text of [aws.toCloudFormation(t), aws.toTerraform(t)]) expect(text).toContain("A role has to exist before it can be named");
    const cut = go(go(t, (t) => aws.deleteRole(t, t.iamRoles[1].id)), (t) => aws.deleteUser(t, kim));
    expect(policy(cut, "RoleA")).toEqual({ Effect: "Deny", Principal: { AWS: { "Fn::Sub": "arn:aws:iam::${AWS::AccountId}:root" } }, Action: "sts:AssumeRole" });
    for (const text of [aws.toCloudFormation(cut), aws.toTerraform(cut)]) { expect(text).toContain(`${kim}, which was deleted.`); expect(text).toContain("Nobody is left who can assume a"); }
  });

  it("says when a policy names something by an id that will change, and exports the default version", () => {
    let t = bare();
    const doc = (Action: string) => JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action, Resource: `arn:aws:ec2:*:123456789012:vpc/${t.vpcs[0].id}` }] });
    expect(aws.toCloudFormation(t)).not.toContain("Policies below");
    t = go(t, (x) => aws.createPolicy(x, { name: "one", document: doc("ec2:DeleteVpc") }));
    t = go(t, (x) => aws.editPolicy(x, x.iamPolicies[0].id, doc("ec2:CreateSubnet")));
    for (const text of [aws.toCloudFormation(t), aws.toTerraform(t)]) { expect(text).toContain("Policies below name resources by the ids they have in PacketWalk"); expect(text).toContain("only the default version, v2"); expect(text).not.toContain("DeleteVpc"); }
  });
});
