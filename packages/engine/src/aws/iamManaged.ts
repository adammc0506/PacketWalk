// AWS managed policies, as they are in the AWS Managed Policy Reference Guide: https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ with the policy's name and .html.
// "You cannot change the permissions defined in AWS managed policies": https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_managed-vs-inline.html
import type { IamStatement, NamedPolicy } from "./iamPolicies";

/** AWS's version of the policy that this is a copy of. */
export interface AwsManagedPolicy extends NamedPolicy { version: string; description: string }

const from = (service: string, names: string) => names.trim().split(/\s+/).map((n) => `${service}:${n}`);
const allow = (more: Partial<IamStatement>): IamStatement => ({ Effect: "Allow", Resource: "*", ...more });
const policy = (name: string, version: string, description: string, Statement: IamStatement[], path = ""): AwsManagedPolicy =>
  ({ name, version, description, arn: `arn:aws:iam::aws:policy/${path}${name}`, document: { Version: "2012-10-17", Statement } });

export const AWS_MANAGED_POLICIES: AwsManagedPolicy[] = [
  policy("AdministratorAccess", "v1", "Everything in the account.", [allow({ Action: "*" })]),
  policy("AmazonEC2FullAccess", "v5", "EC2 with all of its networking (VPCs too), and load balancers.", [
    allow({ Action: "ec2:*" }), allow({ Action: "elasticloadbalancing:*" }), allow({ Action: "cloudwatch:*" }), allow({ Action: "autoscaling:*" }),
    allow({ Action: "iam:CreateServiceLinkedRole", Condition: { StringEquals: { "iam:AWSServiceName": ["autoscaling.amazonaws.com", "ec2scheduled.amazonaws.com", "elasticloadbalancing.amazonaws.com", "spot.amazonaws.com", "spotfleet.amazonaws.com", "transitgateway.amazonaws.com"] } } }),
  ]),
  policy("AmazonVPCFullAccess", "v13", "VPCs and what's in them. No instances, load balancers or transit gateways.", [allow({ Sid: "AmazonVPCFullAccess", Action: from("ec2", `
    AcceptVpcPeeringConnection AcceptVpcEndpointConnections AllocateAddress AssignIpv6Addresses AssignPrivateIpAddresses AssociateAddress AssociateDhcpOptions AssociateRouteTable AssociateSecurityGroupVpc AssociateSubnetCidrBlock
    AssociateVpcCidrBlock AttachClassicLinkVpc AttachInternetGateway AttachNetworkInterface AttachVpnGateway AuthorizeSecurityGroupEgress AuthorizeSecurityGroupIngress CreateCarrierGateway CreateCustomerGateway CreateDefaultSubnet
    CreateDefaultVpc CreateDhcpOptions CreateEgressOnlyInternetGateway CreateFlowLogs CreateInternetGateway CreateLocalGatewayRouteTableVpcAssociation CreateNatGateway CreateNetworkAcl CreateNetworkAclEntry CreateNetworkInterface
    CreateNetworkInterfacePermission CreateRoute CreateRouteTable CreateSecurityGroup CreateSubnet CreateTags CreateVpc CreateVpcEndpoint CreateVpcEndpointConnectionNotification CreateVpcEndpointServiceConfiguration
    CreateVpcPeeringConnection CreateVpnConnection CreateVpnConnectionRoute CreateVpnGateway DeleteCarrierGateway DeleteCustomerGateway DeleteDhcpOptions DeleteEgressOnlyInternetGateway DeleteFlowLogs DeleteInternetGateway
    DeleteLocalGatewayRouteTableVpcAssociation DeleteNatGateway DeleteNetworkAcl DeleteNetworkAclEntry DeleteNetworkInterface DeleteNetworkInterfacePermission DeleteRoute DeleteRouteTable DeleteSecurityGroup DeleteSubnet DeleteTags
    DeleteVpc DeleteVpcEndpoints DeleteVpcEndpointConnectionNotifications DeleteVpcEndpointServiceConfigurations DeleteVpcPeeringConnection DeleteVpnConnection DeleteVpnConnectionRoute DeleteVpnGateway DescribeAccountAttributes
    DescribeAddresses DescribeAvailabilityZones DescribeCarrierGateways DescribeClassicLinkInstances DescribeCustomerGateways DescribeDhcpOptions DescribeEgressOnlyInternetGateways DescribeFlowLogs DescribeInstances
    DescribeInternetGateways DescribeIpv6Pools DescribeLocalGatewayRouteTables DescribeLocalGatewayRouteTableVpcAssociations DescribeKeyPairs DescribeMovingAddresses DescribeNatGateways DescribeNetworkAcls
    DescribeNetworkInterfaceAttribute DescribeNetworkInterfacePermissions DescribeNetworkInterfaces DescribePrefixLists DescribeRouteTables DescribeSecurityGroupReferences DescribeSecurityGroupRules DescribeSecurityGroups
    DescribeSecurityGroupVpcAssociations DescribeStaleSecurityGroups DescribeSubnets DescribeTags DescribeVpcAttribute DescribeVpcClassicLink DescribeVpcClassicLinkDnsSupport DescribeVpcEndpointConnectionNotifications
    DescribeVpcEndpointConnections DescribeVpcEndpoints DescribeVpcEndpointServiceConfigurations DescribeVpcEndpointServicePermissions DescribeVpcEndpointServices DescribeVpcPeeringConnections DescribeVpcs DescribeVpnConnections
    DescribeVpnGateways DetachClassicLinkVpc DetachInternetGateway DetachNetworkInterface DetachVpnGateway DisableVgwRoutePropagation DisableVpcClassicLink DisableVpcClassicLinkDnsSupport DisassociateAddress DisassociateRouteTable
    DisassociateSecurityGroupVpc DisassociateSubnetCidrBlock DisassociateVpcCidrBlock EnableVgwRoutePropagation EnableVpcClassicLink EnableVpcClassicLinkDnsSupport GetSecurityGroupsForVpc ModifyNetworkInterfaceAttribute
    ModifySecurityGroupRules ModifySubnetAttribute ModifyVpcAttribute ModifyVpcEndpoint ModifyVpcEndpointConnectionNotification ModifyVpcEndpointServiceConfiguration ModifyVpcEndpointServicePermissions
    ModifyVpcPeeringConnectionOptions ModifyVpcTenancy MoveAddressToVpc RejectVpcEndpointConnections RejectVpcPeeringConnection ReleaseAddress ReplaceNetworkAclAssociation ReplaceNetworkAclEntry ReplaceRoute
    ReplaceRouteTableAssociation ResetNetworkInterfaceAttribute RestoreAddressToClassic RevokeSecurityGroupEgress RevokeSecurityGroupIngress UnassignIpv6Addresses UnassignPrivateIpAddresses
    UpdateSecurityGroupRuleDescriptionsEgress UpdateSecurityGroupRuleDescriptionsIngress`) })]),
  policy("AmazonVPCReadOnlyAccess", "v12", "Looking at VPCs, without changing anything.", [allow({ Sid: "AmazonVPCReadOnlyAccess", Action: from("ec2", `
    DescribeAccountAttributes DescribeAddresses DescribeCarrierGateways DescribeClassicLinkInstances DescribeCustomerGateways DescribeDhcpOptions DescribeEgressOnlyInternetGateways DescribeFlowLogs DescribeInternetGateways
    DescribeLocalGatewayRouteTables DescribeLocalGatewayRouteTableVpcAssociations DescribeMovingAddresses DescribeNatGateways DescribeNetworkAcls DescribeNetworkInterfaceAttribute DescribeNetworkInterfacePermissions
    DescribeNetworkInterfaces DescribePrefixLists DescribeRouteTables DescribeSecurityGroupReferences DescribeSecurityGroupRules DescribeSecurityGroups DescribeSecurityGroupVpcAssociations DescribeStaleSecurityGroups DescribeSubnets
    DescribeTags DescribeVpcAttribute DescribeVpcClassicLink DescribeVpcClassicLinkDnsSupport DescribeVpcEndpoints DescribeVpcEndpointConnectionNotifications DescribeVpcEndpointConnections
    DescribeVpcEndpointServiceConfigurations DescribeVpcEndpointServicePermissions DescribeVpcEndpointServices DescribeVpcPeeringConnections DescribeVpcs DescribeVpnConnections DescribeVpnGateways GetSecurityGroupsForVpc`) })]),
  policy("IAMFullAccess", "v2", "Users and policies. Someone with this can give themselves anything else.", [allow({ Action: [...from("iam", "*"), ...from("organizations", `
    DescribeAccount DescribeOrganization DescribeOrganizationalUnit DescribePolicy ListChildren ListParents ListPoliciesForTarget ListRoots ListPolicies ListTargetsForPolicy`)] })]),
  policy("NetworkAdministrator", "v16", "Setting up and maintaining network resources: VPCs, transit gateways, Direct Connect, Route 53 and load balancers.", [
    allow({ Sid: "AllowDefaultNetworkAdminActions", Action: [
      "autoscaling:Describe*", "cloudfront:ListDistributions", "cloudwatch:DeleteAlarms", "cloudwatch:DescribeAlarms", "cloudwatch:GetMetricStatistics", "cloudwatch:PutMetricAlarm", "directconnect:*",
      ...from("ec2", `
        AcceptVpcEndpointConnections AllocateAddress AssignIpv6Addresses AssignPrivateIpAddresses AssociateAddress AssociateDhcpOptions AssociateRouteTable AssociateSubnetCidrBlock AssociateVpcCidrBlock AttachInternetGateway
        AttachNetworkInterface AttachVpnGateway CreateCarrierGateway CreateCustomerGateway CreateDefaultSubnet CreateDefaultVpc CreateDhcpOptions CreateEgressOnlyInternetGateway CreateFlowLogs CreateInternetGateway CreateNatGateway
        CreateNetworkAcl CreateNetworkAclEntry CreateNetworkInterface CreateNetworkInterfacePermission CreatePlacementGroup CreateRoute CreateRouteTable CreateSecurityGroup CreateSubnet CreateTags CreateVpc CreateVpcEndpoint
        CreateVpcEndpointConnectionNotification CreateVpcEndpointServiceConfiguration CreateVpnConnection CreateVpnConnectionRoute CreateVpnGateway DeleteCarrierGateway DeleteEgressOnlyInternetGateway DeleteFlowLogs DeleteNatGateway
        DeleteNetworkInterface DeleteNetworkInterfacePermission DeletePlacementGroup DeleteSubnet DeleteTags DeleteVpc DeleteVpcEndpointConnectionNotifications DeleteVpcEndpointServiceConfigurations DeleteVpcEndpoints
        DeleteVpnConnection DeleteVpnConnectionRoute DeleteVpnGateway DescribeAccountAttributes DescribeAddresses DescribeAvailabilityZones DescribeCarrierGateways DescribeClassicLinkInstances DescribeCustomerGateways
        DescribeDhcpOptions DescribeEgressOnlyInternetGateways DescribeFlowLogs DescribeInstances DescribeInternetGateways DescribeIpv6Pools DescribeKeyPairs DescribeMovingAddresses DescribeNatGateways DescribeNetworkAcls
        DescribeNetworkInterfaceAttribute DescribeNetworkInterfacePermissions DescribeNetworkInterfaces DescribePlacementGroups DescribePrefixLists DescribePublicIpv4Pools DescribeRouteTables DescribeSecurityGroupReferences
        DescribeSecurityGroupRules DescribeSecurityGroups DescribeStaleSecurityGroups DescribeSubnets DescribeTags DescribeVpcAttribute DescribeVpcClassicLink DescribeVpcClassicLinkDnsSupport DescribeVpcEndpointConnectionNotifications
        DescribeVpcEndpointConnections DescribeVpcEndpointServiceConfigurations DescribeVpcEndpointServicePermissions DescribeVpcEndpointServices DescribeVpcEndpoints DescribeVpcPeeringConnections DescribeVpcs DescribeVpnConnections
        DescribeVpnGateways DetachInternetGateway DetachNetworkInterface DetachVpnGateway DisableVgwRoutePropagation DisableVpcClassicLinkDnsSupport DisassociateAddress DisassociateRouteTable DisassociateSubnetCidrBlock
        DisassociateVpcCidrBlock EnableVgwRoutePropagation EnableVpcClassicLinkDnsSupport GetVpnConnectionDeviceSampleConfiguration GetVpnConnectionDeviceTypes GetVpnTunnelReplacementStatus ModifyNetworkInterfaceAttribute
        ModifySecurityGroupRules ModifySubnetAttribute ModifyVpcAttribute ModifyVpcEndpoint ModifyVpcEndpointConnectionNotification ModifyVpcEndpointServiceConfiguration ModifyVpcEndpointServicePermissions
        ModifyVpcPeeringConnectionOptions ModifyVpcTenancy ModifyVpnConnection ModifyVpnConnectionOptions ModifyVpnTunnelCertificate ModifyVpnTunnelOptions MoveAddressToVpc RejectVpcEndpointConnections ReleaseAddress
        ReplaceNetworkAclAssociation ReplaceNetworkAclEntry ReplaceRoute ReplaceRouteTableAssociation ReplaceVpnTunnel ResetNetworkInterfaceAttribute RestoreAddressToClassic UnassignIpv6Addresses UnassignPrivateIpAddresses
        UpdateSecurityGroupRuleDescriptionsEgress UpdateSecurityGroupRuleDescriptionsIngress`),
      "elasticbeanstalk:Describe*", "elasticbeanstalk:List*", "elasticbeanstalk:RequestEnvironmentInfo", "elasticbeanstalk:RetrieveEnvironmentInfo", "elasticloadbalancing:*",
      ...from("interconnect", "AcceptConnectionProposal CreateConnection DeleteConnection DescribeConnectionProposal GetConnection GetEnvironment ListAttachPoints ListConnections ListEnvironments ListTagsForResource TagResource UntagResource UpdateConnection"),
      "logs:DescribeLogGroups", "logs:DescribeLogStreams", "logs:GetLogEvents", "route53:*", "route53domains:*", "sns:CreateTopic", "sns:ListSubscriptionsByTopic", "sns:ListTopics",
    ] }),
    allow({ Sid: "AllowVPCPermissions", Resource: ["*"], Action: from("ec2", `
      AcceptVpcPeeringConnection AssociateSecurityGroupVpc AttachClassicLinkVpc AuthorizeSecurityGroupEgress AuthorizeSecurityGroupIngress CreateVpcPeeringConnection DeleteCustomerGateway DeleteDhcpOptions DeleteInternetGateway
      DeleteNetworkAcl DeleteNetworkAclEntry DeleteRoute DeleteRouteTable DeleteSecurityGroup DeleteVolume DeleteVpcPeeringConnection DescribeSecurityGroupVpcAssociations DetachClassicLinkVpc DisableVpcClassicLink
      DisassociateSecurityGroupVpc EnableVpcClassicLink GetConsoleScreenshot GetSecurityGroupsForVpc RejectVpcPeeringConnection RevokeSecurityGroupEgress RevokeSecurityGroupIngress`) }),
    allow({ Sid: "AllowLocalGatewayPermissions", Action: from("ec2", `
      CreateLocalGatewayRoute CreateLocalGatewayRouteTableVpcAssociation DeleteLocalGatewayRoute DeleteLocalGatewayRouteTableVpcAssociation DescribeLocalGatewayRouteTableVirtualInterfaceGroupAssociations
      DescribeLocalGatewayRouteTableVpcAssociations DescribeLocalGatewayRouteTables DescribeLocalGatewayVirtualInterfaceGroups DescribeLocalGatewayVirtualInterfaces DescribeLocalGateways SearchLocalGatewayRoutes`) }),
    allow({ Sid: "DiscoverBuckets", Resource: ["*"], Action: from("s3", "GetBucketLocation GetBucketWebsite ListBucket") }),
    allow({ Sid: "DiscoverFlowLogRoles", Action: from("iam", "GetRole ListRoles PassRole"), Resource: "arn:aws:iam::*:role/flow-logs-*" }),
    allow({ Sid: "NetworkmanagerPermissions", Action: ["networkmanager:*"] }),
    allow({ Sid: "TransitGatewayPermissions", Action: from("ec2", `
      AcceptTransitGatewayVpcAttachment AssociateTransitGatewayRouteTable CreateTransitGateway CreateTransitGatewayRoute CreateTransitGatewayRouteTable CreateTransitGatewayVpcAttachment DeleteTransitGateway DeleteTransitGatewayRoute
      DeleteTransitGatewayRouteTable DeleteTransitGatewayVpcAttachment DescribeTransitGatewayAttachments DescribeTransitGatewayRouteTables DescribeTransitGateways DescribeTransitGatewayVpcAttachments
      DisableTransitGatewayRouteTablePropagation DisassociateTransitGatewayRouteTable EnableTransitGatewayRouteTablePropagation ExportTransitGatewayRoutes GetTransitGatewayAttachmentPropagations GetTransitGatewayRouteTableAssociations
      GetTransitGatewayRouteTablePropagations ModifyTransitGateway ModifyTransitGatewayVpcAttachment RejectTransitGatewayVpcAttachment ReplaceTransitGatewayRoute SearchTransitGatewayRoutes`) }),
    allow({ Sid: "AllowTransitGatewaySLRCreation", Action: ["iam:CreateServiceLinkedRole"], Condition: { StringLike: { "iam:AWSServiceName": ["transitgateway.amazonaws.com"] } } }),
  ], "job-function/"),
];
