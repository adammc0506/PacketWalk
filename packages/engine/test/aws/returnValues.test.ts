// What Ref and Fn::GetAtt give, by "Return values" on each type's page: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/ (aws-resource-...html), read on 2026-12-30.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";

type T = aws.AwsTopology;
const TEMPLATE = `
Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  A: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/24, AvailabilityZone: eu-west-2a } }
  B: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.2.0/24, AvailabilityZone: eu-west-2b } }
  Igw: { Type: AWS::EC2::InternetGateway }
  Attached: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw } }
  Table: { Type: AWS::EC2::RouteTable, Properties: { VpcId: !Ref Vpc } }
  Edge: { Type: AWS::EC2::RouteTable, Properties: { VpcId: !Ref Vpc } }
  UseTable: { Type: AWS::EC2::SubnetRouteTableAssociation, Properties: { SubnetId: !Ref A, RouteTableId: !Ref Table } }
  UseEdge: { Type: AWS::EC2::GatewayRouteTableAssociation, DependsOn: Attached, Properties: { GatewayId: !Ref Igw, RouteTableId: !Ref Edge } }
  Acl: { Type: AWS::EC2::NetworkAcl, Properties: { VpcId: !Ref Vpc } }
  UseAcl: { Type: AWS::EC2::SubnetNetworkAclAssociation, Properties: { SubnetId: !Ref A, NetworkAclId: !Ref Acl } }
  Vgw: { Type: AWS::EC2::VPNGateway, Properties: { Type: ipsec.1 } }
  VgwAttached: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref Vpc, VpnGatewayId: !Ref Vgw } }
  Learn: { Type: AWS::EC2::VPNGatewayRoutePropagation, DependsOn: VgwAttached, Properties: { RouteTableIds: [!Ref Table], VpnGatewayId: !Ref Vgw } }
  Tgw: { Type: AWS::EC2::TransitGateway, Properties: { DefaultRouteTableAssociation: disable, DefaultRouteTablePropagation: disable } }
  Link: { Type: AWS::EC2::TransitGatewayVpcAttachment, Properties: { TransitGatewayId: !Ref Tgw, VpcId: !Ref Vpc, SubnetIds: [!Ref A] } }
  Routes: { Type: AWS::EC2::TransitGatewayRouteTable, Properties: { TransitGatewayId: !Ref Tgw } }
  Spread: { Type: AWS::EC2::TransitGatewayRouteTablePropagation, Properties: { TransitGatewayRouteTableId: !Ref Routes, TransitGatewayAttachmentId: !Ref Link } }
  Alb: { Type: AWS::ElasticLoadBalancingV2::LoadBalancer, Properties: { Name: web, Scheme: internal, Subnets: [!Ref A, !Ref B] } }
  Listener: { Type: AWS::ElasticLoadBalancingV2::Listener, Properties: { LoadBalancerArn: !Ref Alb, Protocol: HTTP, Port: 80, DefaultActions: [{ Type: fixed-response, FixedResponseConfig: { StatusCode: "404", ContentType: text/plain } }] } }
  Rule: { Type: AWS::ElasticLoadBalancingV2::ListenerRule, Properties: { ListenerArn: !Ref Listener, Priority: 1, Conditions: [{ Field: path-pattern, Values: [/old] }], Actions: [{ Type: fixed-response, FixedResponseConfig: { StatusCode: "410", ContentType: text/plain } }] } }
  Guard: { Type: AWS::WAFv2::WebACL, Properties: { Name: guard, Scope: REGIONAL, DefaultAction: { Allow: {} }, VisibilityConfig: {} } }
  UseGuard: { Type: AWS::WAFv2::WebACLAssociation, Properties: { ResourceArn: !Ref Alb, WebACLArn: !GetAtt Guard.Arn } }
  Local: { Type: AWS::Route53Resolver::ResolverRule, Properties: { RuleType: SYSTEM, DomainName: corp.example } }
  UseLocal: { Type: AWS::Route53Resolver::ResolverRuleAssociation, Properties: { ResolverRuleId: !Ref Local, VPCId: !Ref Vpc } }
  Line: { Type: AWS::DirectConnect::Connection, Properties: { ConnectionName: line, Location: EqLD5, Bandwidth: 1Gbps } }
  Dxgw: { Type: AWS::DirectConnect::DirectConnectGateway, Properties: { DirectConnectGatewayName: dx } }
  Vif: { Type: AWS::DirectConnect::PrivateVirtualInterface, Properties: { VirtualInterfaceName: vif, ConnectionId: !Ref Line, Vlan: 101, DirectConnectGatewayId: !Ref Dxgw, BgpPeers: [{ AddressFamily: ipv4, Asn: "65010" }] } }
Outputs:
${["UseTable", "UseEdge", "UseAcl", "Learn", "Spread", "Rule", "UseGuard", "UseLocal", "Vif"].map((x) => `  Ref${x}: { Value: !Ref ${x} }`).join("\n")}
${["UseTable.Id", "UseEdge.AssociationId", "UseAcl.AssociationId", "Learn.Id", "Rule.RuleArn", "Rule.IsDefault", "UseLocal.ResolverRuleAssociationId", "UseLocal.ResolverRuleId", "UseLocal.VPCId", "Vif.VirtualInterfaceArn", "Vif.VirtualInterfaceId"].map((x) => `  ${x.replace(".", "")}: { Value: !GetAtt ${x} }`).join("\n")}
`;
const done = (r: aws.Result): T => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return r.topology; };
const make = () => done(aws.createStack(aws.emptyTopology(), { name: "all", template: TEMPLATE }));
const outputs = (t: T) => Object.fromEntries(t.stacks[0].outputs.map((o) => [o.key, o.value]));

describe("what Ref and Fn::GetAtt give", () => {
  const t = make(), out = outputs(t);
  it("makes the whole stack", () => { expect([t.stacks[0].status, t.stacks[0].reason]).toEqual(["CREATE_COMPLETE", undefined]); });
  it("is an ARN for a listener rule and a virtual interface", () => {
    const l = t.loadBalancers[0], listener = l.listeners[0], arn = `arn:aws:elasticloadbalancing:eu-west-2:123456789012:listener-rule/app/web/${l.id}/${listener.id}/${listener.rules[0].id}`;
    expect([out.RefRule, out.RuleRuleArn, out.RuleIsDefault]).toEqual([arn, arn, "false"]);
    const vif = t.virtualInterfaces[0].id, vifArn = `arn:aws:directconnect:eu-west-2:123456789012:dxvif/${vif}`;
    expect([out.RefVif, out.VifVirtualInterfaceArn, out.VifVirtualInterfaceId]).toEqual([vifArn, vifArn, vif]);
  });
  it("is what propagates, for the two kinds of propagation", () => {
    expect([out.RefLearn, out.LearnId]).toEqual([t.vpnGateways[0].id, t.vpnGateways[0].id]);
    expect(out.RefSpread).toBe(t.transitGatewayRouteTables[0].id);
  });
  it("is the association, for the associations", () => {
    expect([out.UseTableId, out.UseEdgeAssociationId, out.UseAclAssociationId, out.UseLocalResolverRuleAssociationId]).toEqual([out.RefUseTable, out.RefUseEdge, out.RefUseAcl, out.RefUseLocal]);
    for (const x of ["RefUseTable", "RefUseEdge", "RefUseAcl", "RefUseLocal"]) expect(out[x], x).toBeTruthy();
    expect([out.UseLocalResolverRuleId, out.UseLocalVPCId]).toEqual([t.resolverRules[0].id, t.vpcs[0].id]);
    // "name|id|scope", such as my-webacl-name|1234a1a-a1b1-12a1-abcd-a123b123456|REGIONAL
    expect(out.RefUseGuard).toBe(`guard|${t.webAcls[0].id}|REGIONAL`);
  });
  it("leaves drift, updates and deleting as they were", () => {
    const id = t.stacks[0].id, checked = done(aws.detectDrift(t, id));
    expect(checked.stacks[0].drift!.status).toBe("IN_SYNC");
    const table = t.transitGatewayRouteTables[0].id, stopped = done(aws.setTgwPropagation(t, table, t.transitGatewayAttachments[0].id, false));
    expect(done(aws.detectDrift(stopped, id)).stacks[0].drift!.resources.Spread.status).toBe("DELETED");
    // Something else changes, and everything that Ref gave stays.
    const next = done(aws.updateStack(t, id, { template: TEMPLATE.replace("Vlan: 101", "Vlan: 101, Tags: [{ Key: a, Value: b }]").replace("Priority: 1,", "Priority: 2,") }));
    expect([next.stacks[0].status, outputs(next)]).toEqual(["UPDATE_COMPLETE", out]);
    const gone = done(aws.deleteStack(next, id));
    expect(gone.stacks[0].status).toBe("DELETE_COMPLETE");
    expect([gone.vpcs, gone.transitGateways, gone.virtualInterfaces, gone.loadBalancers, gone.resolverRules]).toEqual([[], [], [], [], []]);
  });
});

describe("a propagation in Terraform", () => {
  it("keeps the provider's id, of the route table and the attachment", () => {
    const { topology: t, errors } = aws.parseTerraform(`
resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "s" {
  vpc_id     = aws_vpc.v.id
  cidr_block = "10.0.1.0/24"
}
resource "aws_ec2_transit_gateway" "g" { default_route_table_propagation = "disable" }
resource "aws_ec2_transit_gateway_route_table" "r" { transit_gateway_id = aws_ec2_transit_gateway.g.id }
resource "aws_ec2_transit_gateway_vpc_attachment" "a" {
  transit_gateway_id = aws_ec2_transit_gateway.g.id
  vpc_id             = aws_vpc.v.id
  subnet_ids         = [aws_subnet.s.id]
}
resource "aws_ec2_transit_gateway_route_table_propagation" "p" {
  transit_gateway_attachment_id  = aws_ec2_transit_gateway_vpc_attachment.a.id
  transit_gateway_route_table_id = aws_ec2_transit_gateway_route_table.r.id
}
resource "aws_security_group" "x" {
  vpc_id      = aws_vpc.v.id
  description = aws_ec2_transit_gateway_route_table_propagation.p.id
}
`);
    expect(errors).toEqual([]);
    const table = t.transitGatewayRouteTables.find((r) => r.propagatingIds.length)!;
    expect(t.securityGroups.find((g) => g.name !== "default")!.description).toBe(`${table.id}_${t.transitGatewayAttachments[0].id}`);
  });
});

describe("Fn::GetAtt for the types with an ID of their own", () => {
  const MORE = `
Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  A: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/24, AvailabilityZone: eu-west-2a } }
  B: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.2.0/24, AvailabilityZone: eu-west-2b } }
  Sg: { Type: AWS::EC2::SecurityGroup, Properties: { VpcId: !Ref Vpc, GroupName: dns, GroupDescription: dns } }
  Acl: { Type: AWS::EC2::NetworkAcl, Properties: { VpcId: !Ref Vpc } }
  Entry: { Type: AWS::EC2::NetworkAclEntry, Properties: { NetworkAclId: !Ref Acl, RuleNumber: 100, Protocol: -1, RuleAction: allow, CidrBlock: 10.0.0.0/8 } }
  List: { Type: AWS::EC2::PrefixList, Properties: { PrefixListName: offices, AddressFamily: IPv4, MaxEntries: 2, Entries: [{ Cidr: 192.0.2.0/24 }] } }
  Alb: { Type: AWS::ElasticLoadBalancingV2::LoadBalancer, Properties: { Name: web, Scheme: internal, Subnets: [!Ref A, !Ref B] } }
  Nlb: { Type: AWS::ElasticLoadBalancingV2::LoadBalancer, Properties: { Name: fast, Type: network, Scheme: internal, Subnets: [!Ref A] } }
  Ips: { Type: AWS::WAFv2::IPSet, Properties: { Name: ips, Scope: REGIONAL, IPAddressVersion: IPV4, Addresses: [192.0.2.0/24] } }
  Guard: { Type: AWS::WAFv2::WebACL, Properties: { Name: guard, Scope: REGIONAL, DefaultAction: { Allow: {} }, VisibilityConfig: {}, Rules: [{ Name: ips, Priority: 0, Action: { Block: {} }, VisibilityConfig: {}, Statement: { IPSetReferenceStatement: { Arn: !GetAtt Ips.Arn } } }] } }
  Files: { Type: AWS::S3::Bucket, Properties: { BucketName: shop-files } }
  Out: { Type: AWS::Route53Resolver::ResolverEndpoint, Properties: { Direction: OUTBOUND, Name: out, SecurityGroupIds: [!Ref Sg], IpAddresses: [{ SubnetId: !Ref A }, { SubnetId: !Ref B }] } }
  Corp: { Type: AWS::Route53Resolver::ResolverRule, Properties: { RuleType: FORWARD, Name: corp, DomainName: corp.example, ResolverEndpointId: !Ref Out, TargetIps: [{ Ip: 192.168.0.10 }] } }
  Reader: { Type: AWS::IAM::ManagedPolicy, Properties: { ManagedPolicyName: reader, PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Action: "ec2:Describe*", Resource: "*" }] } } }
Outputs:
${["Entry.Id", "List.Arn", "Alb.CanonicalHostedZoneID", "Nlb.CanonicalHostedZoneID", "Guard.Capacity", "Guard.LabelNamespace", "Files.DualStackDomainName", "Out.Arn", "Out.HostVPCId", "Corp.Arn", "Corp.Name", "Corp.ResolverEndpointId", "Reader.PolicyId"].map((x) => `  ${x.replace(".", "")}: { Value: !GetAtt ${x} }`).join("\n")}
  RefEntry: { Value: !Ref Entry }
`;
  it("has what each page lists and PacketWalk knows", () => {
    const t = done(aws.createStack(aws.emptyTopology(), { name: "more", template: MORE, acknowledgeIam: true })), out = outputs(t);
    expect([t.stacks[0].status, t.stacks[0].reason]).toEqual(["CREATE_COMPLETE", undefined]);
    expect(out).toEqual({
      EntryId: out.RefEntry, RefEntry: `${t.networkAcls[t.networkAcls.length - 1].id}|100|false`, ListArn: `arn:aws:ec2:eu-west-2:123456789012:prefix-list/${t.prefixLists[0].id}`,
      // Europe (London) in the table of https://docs.aws.amazon.com/general/latest/gr/elb.html
      AlbCanonicalHostedZoneID: "ZHURV8PSTC4K8", NlbCanonicalHostedZoneID: "ZD4D7Y8KGAS4G",
      GuardCapacity: "1", GuardLabelNamespace: "awswaf:123456789012:webacl:guard:", FilesDualStackDomainName: "shop-files.s3.dualstack.eu-west-2.amazonaws.com",
      OutArn: `arn:aws:route53resolver:eu-west-2:123456789012:resolver-endpoint/${t.resolverEndpoints[0].id}`, OutHostVPCId: t.vpcs[0].id,
      CorpArn: `arn:aws:route53resolver:eu-west-2:123456789012:resolver-rule/${t.resolverRules[0].id}`, CorpName: "corp", CorpResolverEndpointId: t.resolverEndpoints[0].id, ReaderPolicyId: t.iamPolicies[0].id,
    });
    // One more rule, in place: the capacity follows.
    const next = done(aws.updateStack(t, t.stacks[0].id, { acknowledgeIam: true, template: MORE.replace("Rules: [", "Rules: [{ Name: sql, Priority: 1, Action: { Block: {} }, VisibilityConfig: {}, Statement: { SqliMatchStatement: { FieldToMatch: { QueryString: {} }, TextTransformations: [{ Priority: 0, Type: NONE }] } } }, ") }));
    expect([next.stacks[0].status, outputs(next).GuardCapacity]).toEqual(["UPDATE_COMPLETE", "21"]);
  });
  it("has the accounts, units and policies of an organization, and no AccountName", () => {
    const org = `
Resources:
  Org: { Type: AWS::Organizations::Organization, Properties: { FeatureSet: ALL } }
  Shop: { Type: AWS::Organizations::Account, DependsOn: Org, Properties: { AccountName: shop, Email: shop@example.com } }
  Guard: { Type: AWS::Organizations::Policy, DependsOn: Org, Properties: { Name: guard, Type: SERVICE_CONTROL_POLICY, Content: { Version: "2012-10-17", Statement: [{ Effect: Deny, Action: "ec2:DeleteVpc", Resource: "*" }] } } }
Outputs:
  Mail: { Value: !GetAtt Org.ManagementAccountEmail }
  How: { Value: !GetAtt Shop.JoinedMethod }
  Arn: { Value: !GetAtt Guard.Arn }
  Ours: { Value: !GetAtt Guard.AwsManaged }
`, t = done(aws.createStack(aws.emptyTopology(), { name: "org", template: org })), o = t.organization!;
    expect(outputs(t)).toEqual({ Mail: "management@example.com", How: "CREATED", Arn: `arn:aws:organizations::123456789012:policy/${o.id}/service_control_policy/${o.policies.find((p) => p.name === "guard")!.id}`, Ours: "false" });
    // Its page has no such attribute.
    expect(Object.keys(outputs(done(aws.createStack(aws.emptyTopology(), { name: "org", template: org.replace("Shop.JoinedMethod", "Shop.AccountName") }))))).toEqual(["Mail", "Arn", "Ours"]);
  });
});

describe("attributes in Terraform", () => {
  const BASE = `
resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "a" {
  vpc_id            = aws_vpc.v.id
  cidr_block        = "10.0.1.0/24"
  availability_zone = "eu-west-2a"
}
resource "aws_subnet" "b" {
  vpc_id            = aws_vpc.v.id
  cidr_block        = "10.0.2.0/24"
  availability_zone = "eu-west-2b"
}
resource "aws_lb" "l" {
  name     = "web"
  internal = true
  subnets  = [aws_subnet.a.id, aws_subnet.b.id]
}
resource "aws_lb_listener" "l" {
  load_balancer_arn = aws_lb.l.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      status_code  = "404"
    }
  }
}
resource "aws_lb_listener_rule" "r" {
  listener_arn = aws_lb_listener.l.arn
  priority     = 1
  action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      status_code  = "410"
    }
  }
  condition {
    path_pattern { values = ["/old"] }
  }
}
resource "aws_vpc_endpoint" "s3" {
  vpc_id       = aws_vpc.v.id
  service_name = "com.amazonaws.eu-west-2.s3"
}
resource "aws_dx_connection" "c" {
  name      = "line"
  location  = "EqLD5"
  bandwidth = "1Gbps"
}
resource "aws_dx_gateway" "g" {
  name            = "dx"
  amazon_side_asn = 64512
}
resource "aws_dx_private_virtual_interface" "i" {
  connection_id  = aws_dx_connection.c.id
  dx_gateway_id  = aws_dx_gateway.g.id
  name           = "vif"
  vlan           = 101
  address_family = "ipv4"
  bgp_asn        = 65010
}
`;
  /** What an expression gives, read back from a tag. */
  const values = (expressions: string[]) => {
    const { topology: t, errors, notes } = aws.parseTerraform(`${BASE}\nresource "aws_internet_gateway" "probe" {\n  tags = {\n${expressions.map((x, i) => `    v${i} = ${x}`).join("\n")}\n  }\n}\n`);
    return { t, errors, notes, all: expressions.map((_, i) => t.internetGateways[0]?.tags.find((g) => g.key === `v${i}`)?.value) };
  };
  it("are the ones on each resource's page", () => {
    const { t, errors, all } = values(["aws_lb_listener_rule.r.id", "aws_lb_listener_rule.r.arn", "aws_dx_private_virtual_interface.i.id", "aws_dx_private_virtual_interface.i.arn", "aws_lb.l.zone_id", "aws_vpc_endpoint.s3.prefix_list_id", "aws_subnet.a.owner_id"]);
    expect(errors).toEqual([]);
    const l = t.loadBalancers[0], rule = `arn:aws:elasticloadbalancing:eu-west-2:123456789012:listener-rule/app/web/${l.id}/${l.listeners[0].id}/${l.listeners[0].rules[0].id}`, vif = t.virtualInterfaces[0].id;
    expect(all).toEqual([rule, rule, vif, `arn:aws:directconnect:eu-west-2:123456789012:dxvif/${vif}`, "ZHURV8PSTC4K8", aws.AWS_PREFIX_LISTS.find((x) => x.name === "com.amazonaws.eu-west-2.s3")!.id, "123456789012"]);
  });
  it("don't include CloudFormation's names for them", () => {
    for (const x of ["aws_vpc.v.vpc_id", "aws_lb_listener.l.listener_arn", "aws_dx_connection.c.connection_arn"]) {
      const { t, notes } = values([x]);
      expect(t.internetGateways, x).toEqual([]);
      expect(notes.join("\n")).toContain(`the attribute ${x.split(".")[2]} of ${x.split(".").slice(0, 2).join(".")}`);
    }
    // An argument with such a name can still be read back.
    expect(values(["aws_subnet.a.vpc_id == aws_vpc.v.id ? \"same\" : \"other\""]).all).toEqual(["same"]);
  });
});
