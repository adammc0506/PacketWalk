// What changing a property does to a resource of a stack: "Update requires" on each type's page, such as https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-vpc.html
// The table comes from AWS's CloudFormation resource specification (https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-resource-specification-format.html, UpdateType) and its newer resource schemas (createOnlyProperties: https://docs.aws.amazon.com/cloudformation-cli/latest/userguide/resource-type-schema.html), read on 2026-12-30, which agree on it.
// Compared with their pages: all types but InternetGateway, NetworkAcl, VPCDHCPOptionsAssociation, TransitGatewayRouteTablePropagation, S3's Bucket, both of CloudFront, and DirectConnect's Connection and DirectConnectGateway.
// Where they differ the page counts. "No interruption" there: Tags of a TransitGatewayRouteTable, Domain of an EIP, the two gateways, the customer gateway and the tunnel options of a VPNConnection, PeerRoleArn of a VPCPeeringConnection, and Name of a RecordSet.
// "Some interruptions" is `conditionally` here. That's what InstanceType has on its page, and its change is RequiresRecreation "Conditionally" in AWS's example: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets-samples.html

/** RequiresRecreation: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_ResourceTargetDefinition.html */
export type Recreation = "Never" | "Conditionally" | "Always";

/** What isn't here never needs a new resource. */
const BEHAVIORS: Record<string, { always: string; conditionally?: string }> = {
  // ---- EC2
  "AWS::EC2::VPC": { always: "CidrBlock Ipv4IpamPoolId Ipv4NetmaskLength VpcEncryptionControl", conditionally: "InstanceTenancy" },
  "AWS::EC2::VPCCidrBlock": { always: "AmazonProvidedIpv6CidrBlock CidrBlock Ipv4IpamPoolId Ipv4NetmaskLength Ipv6CidrBlock Ipv6CidrBlockNetworkBorderGroup Ipv6IpamPoolId Ipv6NetmaskLength Ipv6Pool VpcId" },
  "AWS::EC2::Subnet": { always: "AvailabilityZone AvailabilityZoneId CidrBlock Ipv4IpamPoolId Ipv4NetmaskLength Ipv6IpamPoolId Ipv6Native Ipv6NetmaskLength OutpostArn VpcId", conditionally: "Ipv6CidrBlock" },
  "AWS::EC2::InternetGateway": { always: "" },
  "AWS::EC2::VPCGatewayAttachment": { always: "VpcId" },
  "AWS::EC2::RouteTable": { always: "VpcId" },
  "AWS::EC2::Route": { always: "DestinationCidrBlock DestinationIpv6CidrBlock DestinationPrefixListId RouteTableId" },
  "AWS::EC2::SubnetRouteTableAssociation": { always: "RouteTableId SubnetId" },
  "AWS::EC2::GatewayRouteTableAssociation": { always: "GatewayId" },
  "AWS::EC2::EIP": { always: "Address IpamPoolId NetworkBorderGroup TransferAddress" },
  "AWS::EC2::NatGateway": { always: "AllocationId AvailabilityMode ConnectivityType PrivateIpAddress SubnetId VpcId" },
  "AWS::EC2::SecurityGroup": { always: "GroupDescription GroupName VpcId" },
  "AWS::EC2::SecurityGroupIngress": { always: "CidrIp CidrIpv6 FromPort GroupId GroupName IpProtocol SourcePrefixListId SourceSecurityGroupId SourceSecurityGroupName SourceSecurityGroupOwnerId ToPort" },
  "AWS::EC2::SecurityGroupEgress": { always: "CidrIp CidrIpv6 DestinationPrefixListId DestinationSecurityGroupId FromPort GroupId IpProtocol ToPort" },
  "AWS::EC2::NetworkAcl": { always: "VpcId" },
  "AWS::EC2::NetworkAclEntry": { always: "Egress NetworkAclId RuleNumber" },
  "AWS::EC2::SubnetNetworkAclAssociation": { always: "NetworkAclId SubnetId" },
  "AWS::EC2::PrefixList": { always: "" },
  "AWS::EC2::DHCPOptions": { always: "DomainName DomainNameServers Ipv6AddressPreferredLeaseTime NetbiosNameServers NetbiosNodeType NtpServers" },
  "AWS::EC2::VPCDHCPOptionsAssociation": { always: "DhcpOptionsId VpcId" },
  "AWS::EC2::VPCPeeringConnection": { always: "PeerOwnerId PeerRegion PeerVpcId VpcId" },
  "AWS::EC2::CustomerGateway": { always: "BgpAsn BgpAsnExtended CertificateArn DeviceName IpAddress Type" },
  "AWS::EC2::VPNGateway": { always: "AmazonSideAsn Type" },
  "AWS::EC2::VPNConnection": { always: "EnableAcceleration LocalIpv4NetworkCidr LocalIpv6NetworkCidr OutsideIpAddressType PreSharedKeyStorage RemoteIpv4NetworkCidr RemoteIpv6NetworkCidr StaticRoutesOnly TransportTransitGatewayAttachmentId TunnelInsideIpVersion Type VpnConcentratorId" },
  "AWS::EC2::VPNConnectionRoute": { always: "DestinationCidrBlock VpnConnectionId" },
  "AWS::EC2::VPNGatewayRoutePropagation": { always: "" },
  "AWS::EC2::TransitGateway": { always: "AmazonSideAsn MulticastSupport" },
  "AWS::EC2::TransitGatewayVpcAttachment": { always: "SubnetIds TransitGatewayId VpcId" },
  "AWS::EC2::TransitGatewayRouteTable": { always: "TransitGatewayId" },
  "AWS::EC2::TransitGatewayRouteTableAssociation": { always: "TransitGatewayAttachmentId TransitGatewayRouteTableId" },
  "AWS::EC2::TransitGatewayRouteTablePropagation": { always: "TransitGatewayAttachmentId TransitGatewayRouteTableId" },
  "AWS::EC2::TransitGatewayRoute": { always: "Blackhole DestinationCidrBlock TransitGatewayAttachmentId TransitGatewayRouteTableId" },
  "AWS::EC2::Instance": { always: "AvailabilityZone AvailabilityZoneId CpuOptions ElasticGpuSpecifications ElasticInferenceAccelerators EnclaveOptions HibernationOptions HostResourceGroupArn ImageId Ipv6AddressCount Ipv6Addresses KeyName LaunchTemplate LicenseSpecifications NetworkInterfaces PlacementGroupName PrivateIpAddress SecurityGroups SubnetId", conditionally: "AdditionalInfo Affinity BlockDeviceMappings EbsOptimized HostId InstanceType KernelId PrivateDnsNameOptions RamdiskId SecurityGroupIds Tenancy UserData" },
  "AWS::EC2::VPCEndpoint": { always: "ResourceConfigurationArn ServiceName ServiceNetworkArn ServiceRegion VpcEndpointType VpcId" },
  // ---- ElasticLoadBalancingV2
  "AWS::ElasticLoadBalancingV2::TargetGroup": { always: "IpAddressType Name Port Protocol ProtocolVersion QuicCidEncryptionEnabled TargetType VpcId" },
  "AWS::ElasticLoadBalancingV2::LoadBalancer": { always: "Name Scheme Type" },
  "AWS::ElasticLoadBalancingV2::Listener": { always: "LoadBalancerArn", conditionally: "SslPolicy" },
  "AWS::ElasticLoadBalancingV2::ListenerRule": { always: "ListenerArn" },
  // ---- CloudFront
  "AWS::CloudFront::OriginAccessControl": { always: "" },
  "AWS::CloudFront::Distribution": { always: "" },
  // ---- S3
  "AWS::S3::Bucket": { always: "BucketName BucketNamePrefix BucketNamespace ObjectLockEnabled" },
  "AWS::S3::BucketPolicy": { always: "Bucket" },
  // ---- Route53
  "AWS::Route53::HostedZone": { always: "DelegationSetId Name" },
  "AWS::Route53::RecordSet": { always: "HostedZoneId HostedZoneName" },
  // ---- Route53Resolver
  "AWS::Route53Resolver::ResolverEndpoint": { always: "Direction OutpostArn PreferredInstanceType SecurityGroupIds" },
  "AWS::Route53Resolver::ResolverRule": { always: "RuleType", conditionally: "DomainName" },
  "AWS::Route53Resolver::ResolverRuleAssociation": { always: "Name ResolverRuleId VPCId" },
  // ---- DirectConnect
  "AWS::DirectConnect::Connection": { always: "Bandwidth Location ProviderName RequestMACSec" },
  "AWS::DirectConnect::DirectConnectGateway": { always: "AmazonSideAsn" },
  "AWS::DirectConnect::DirectConnectGatewayAssociation": { always: "AcceptDirectConnectGatewayAssociationProposalRoleArn AssociatedGatewayId DirectConnectGatewayId" },
  "AWS::DirectConnect::PrivateVirtualInterface": { always: "AllocatePrivateVirtualInterfaceRoleArn DirectConnectGatewayId VirtualGatewayId Vlan", conditionally: "BgpPeers ConnectionId EnableSiteLink Mtu" },
  "AWS::DirectConnect::TransitVirtualInterface": { always: "AllocateTransitVirtualInterfaceRoleArn DirectConnectGatewayId Vlan", conditionally: "BgpPeers ConnectionId EnableSiteLink Mtu" },
  // ---- NetworkFirewall
  "AWS::NetworkFirewall::RuleGroup": { always: "Capacity RuleGroupName Type" },
  "AWS::NetworkFirewall::FirewallPolicy": { always: "FirewallPolicyName" },
  "AWS::NetworkFirewall::Firewall": { always: "FirewallName NatGatewayMappings NoSourcePreservation TransparentFilteringNatScope VpcEndpoint VpcId" },
  // ---- IAM
  "AWS::IAM::ManagedPolicy": { always: "Description ManagedPolicyName Path" },
  "AWS::IAM::User": { always: "UserName" },
  "AWS::IAM::Role": { always: "Path RoleName" },
  // ---- Organizations
  "AWS::Organizations::Organization": { always: "" },
  "AWS::Organizations::OrganizationalUnit": { always: "ParentId" },
  "AWS::Organizations::Account": { always: "" },
  "AWS::Organizations::Policy": { always: "Type" },
  // ---- RAM
  "AWS::RAM::ResourceShare": { always: "" },
  // ---- CodeCommit and CodePipeline, read on their pages. A repository keeps its files when it's renamed.
  "AWS::CodeCommit::Repository": { always: "" },
  "AWS::CodePipeline::Pipeline": { always: "Name" },
  // ---- WAFv2
  "AWS::WAFv2::IPSet": { always: "Name Scope" },
  "AWS::WAFv2::WebACL": { always: "Name Scope" },
  "AWS::WAFv2::WebACLAssociation": { always: "ResourceArn WebACLArn" },
};
export const knowsUpdatesOf = (type: string): boolean => type in BEHAVIORS;
export function recreation(type: string, property: string): Recreation {
  const has = (list = "") => list.split(" ").includes(property), b = BEHAVIORS[type];
  return has(b?.always) ? "Always" : has(b?.conditionally) ? "Conditionally" : "Never";
}

/** Changes that PacketWalk doesn't make, because AWS's pages say that they fail, or don't say what happens. */
const REFUSED: Record<string, { properties: string; why: string }> = {
  // "CloudFormation will attempt the update, but you will receive an error message [...] Both the update and the update roll-back will fail": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-organizations-account.html
  "AWS::Organizations::Account": { properties: "AccountName Email RoleName", why: "CloudFormation can't change it. On AWS the update would fail, and so would its rollback" },
  // "Some interruptions", without saying when it's replaced: aws-resource-route53resolver-resolverrule.html
  "AWS::Route53Resolver::ResolverRule": { properties: "DomainName", why: "AWS's documentation doesn't say when that needs a new rule. Give the new rule a logical ID of its own instead" },
  // aws-resource-ec2-transitgateway.html
  "AWS::EC2::TransitGateway": { properties: "DefaultRouteTableAssociation DefaultRouteTablePropagation", why: "AWS's documentation doesn't say what happens to the default route table then" },
};
/** Why a change isn't simulated, or nothing. */
export const refusedChange = (type: string, property: string): string | undefined => { const r = REFUSED[type]; return r?.properties.split(" ").includes(property) ? r.why : undefined; };
