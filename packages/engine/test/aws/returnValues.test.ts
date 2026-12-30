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
