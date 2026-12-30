// Drift detection: whether what a stack made is still as its template says. Pages named below without an address are in https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/
// The rules are on using-cfn-stack-drift.html, detect-drift-stack.html and detect-drift-resource.html.
// "CloudFormation only determines drift for property values that are explicitly set, either through the stack template or by specifying template parameters. This doesn't include default values for resource properties": so everything here starts from `StackResource.properties`.
// Not simulated: stack-level tags, stack sets, drift-aware change sets (drift-aware-change-sets.html), resolving drift with an import.
import { written } from "./changeSets";
import { canonicalCidr } from "./cidr";
import { handlersFor } from "./cloudformationImport";
import { Refused, type Stack } from "./deployment";
import { NO_DHCP_OPTIONS } from "./dns";
import type { AwsError, Result } from "./errors";
import { actorOf, denied, judge } from "./iam";
import { canonical, fromJson, isThere, without } from "./inPlace";
import { LeftOut, nodeSource, Properties, TemplateError } from "./properties";
import { protocolKey } from "./rules";
import { invalid, isDeleted, mayI, noStack, workOn } from "./stacks";
import { REGION, type AwsTopology, type CfnStack, type HealthCheck, type PropertyDifference, type Resource, type ResourceDrift, type RouteTarget, type SecurityGroupRule, type StackDrift, type StackResource, type Tag } from "./topology";

type Values = Record<string, unknown>;

/**
 * "Resources that don't support drift detection are assigned a drift status of NOT_CHECKED." The types of PacketWalk's stacks with "No" under Drift detection on resource-import-supported-resources.html, or that aren't on that list
 * (NetworkAclEntry, VPNGatewayRoutePropagation, RecordSet and CodeCommit's Repository). Read on 2026-12-30.
 */
const UNSUPPORTED = [
  "AWS::EC2::SecurityGroupIngress", "AWS::EC2::SecurityGroupEgress", "AWS::EC2::SubnetRouteTableAssociation", "AWS::EC2::VPCEndpoint", "AWS::EC2::VPCGatewayAttachment",
  "AWS::EC2::NetworkAclEntry", "AWS::EC2::VPNGatewayRoutePropagation", "AWS::Route53::RecordSet", "AWS::CodeCommit::Repository",
];
export const supportsDrift = (type: string): boolean => !UNSUPPORTED.includes(type);

// ---- What a resource has now

/** `s`: for what an ARN stands for. `stack`: whose resource it is. */
interface Around { t: AwsTopology; r: StackResource; s: Stack; stack: CfnStack }
/** The values its properties have now. One that isn't in there isn't compared. Undefined: the resource is gone. */
type Reader = (a: Around) => Values | undefined;

const text = (r: StackResource, key: string): string => String(r.properties[key] ?? "");
const arrayOf = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined ? [] : [x]);
const block = (cidr: string): string => canonicalCidr(cidr) ?? cidr;
const tagsOf = (tags: Tag[]) => tags.map((x) => ({ Key: x.key, Value: x.value }));
/** The ARN in the template while it's still about the same thing, or else what's there instead. */
const same = (a: Around, key: string, id: string | undefined): unknown => (id !== undefined && a.s.id(text(a.r, key)) === id ? a.r.properties[key] : id);

type ListName = { [K in keyof AwsTopology]-?: NonNullable<AwsTopology[K]> extends Resource[] ? K : never }[keyof AwsTopology];
type Item<K extends ListName> = NonNullable<AwsTopology[K]> extends (infer R)[] ? R : never;
/** Something with an id of its own, and its tags. */
const own = <K extends ListName>(list: K, values: (x: Item<K>, a: Around) => Values = () => ({})): Reader => (a) => {
  const x = (a.t[list] as unknown as Resource[]).find((y) => y.id === a.r.id);
  return x && { Tags: tagsOf(x.tags), ...values(x as Item<K>, a) };
};
/** Something that's only there or not, such as an association. */
const there = (is: (a: Around) => boolean): Reader => (a) => (is(a) ? {} : undefined);
const parts = (r: StackResource, by = "|"): string[] => r.physicalId.split(by);

const TARGETS: [string, RouteTarget["type"][]][] = [["GatewayId", ["internet-gateway", "vpn-gateway"]], ["NatGatewayId", ["nat-gateway"]], ["VpcPeeringConnectionId", ["vpc-peering-connection"]], ["TransitGatewayId", ["transit-gateway"]], ["VpcEndpointId", ["vpc-endpoint", "firewall-endpoint"]]];

const ruleValues = (r: SecurityGroupRule, end: "Source" | "Destination"): Values => ({
  IpProtocol: r.protocol, ...(r.from === undefined ? {} : { FromPort: r.from, ToPort: r.to }),
  ...("cidr" in r.peer ? { CidrIp: r.peer.cidr } : "groupId" in r.peer ? { [`${end}SecurityGroupId`]: r.peer.groupId } : { [`${end}PrefixListId`]: r.peer.prefixListId }), Description: r.description ?? "",
});
const healthValues = (h: HealthCheck, protocol: string): Values => ({
  HealthCheckProtocol: h.protocol ?? (protocol === "HTTP" ? "HTTP" : "TCP"), HealthCheckPath: h.path, HealthCheckPort: h.port ?? "traffic-port", Matcher: { HttpCode: h.matcher }, HealthCheckIntervalSeconds: h.interval, HealthCheckTimeoutSeconds: h.timeout, HealthyThresholdCount: h.healthyThreshold, UnhealthyThresholdCount: h.unhealthyThreshold,
});
const enabled = (on: boolean) => (on ? "enable" : "disable");

const READERS: Record<string, Reader> = {
  "AWS::EC2::VPC": own("vpcs", (v) => ({ CidrBlock: v.cidrs[0], EnableDnsSupport: v.enableDnsSupport !== false, EnableDnsHostnames: !!v.enableDnsHostnames })),
  "AWS::EC2::VPCCidrBlock": there(({ t, r }) => !!t.vpcs.find((v) => v.id === text(r, "VpcId"))?.cidrs.includes(block(text(r, "CidrBlock")))),
  "AWS::EC2::Subnet": own("subnets", (x) => ({ VpcId: x.vpcId, CidrBlock: x.cidr, AvailabilityZone: x.az, MapPublicIpOnLaunch: !!x.mapPublicIpOnLaunch })),
  "AWS::EC2::InternetGateway": own("internetGateways"),
  "AWS::EC2::RouteTable": own("routeTables", (x) => ({ VpcId: x.vpcId })),
  "AWS::EC2::Route"({ t, r }) {
    const [table, given] = parts(r), target = t.routeTables.find((x) => x.id === table)?.routes.find((x) => x.destination === block(given))?.target;
    return target && Object.fromEntries(TARGETS.map(([key, types]) => [key, types.includes(target.type) && "id" in target ? target.id : undefined]));
  },
  "AWS::EC2::GatewayRouteTableAssociation"({ t, r }) { const now = t.internetGateways.find((g) => g.id === text(r, "GatewayId"))?.routeTableId; return now ? { RouteTableId: now } : undefined; },
  "AWS::EC2::EIP": own("elasticIps", (e) => ({ InstanceId: e.instanceId })),
  "AWS::EC2::NatGateway": own("natGateways", (n, { t }) => ({
    VpcId: n.vpcId, AvailabilityMode: n.availabilityMode, AllocationId: t.elasticIps.find((e) => e.natGatewayId === n.id)?.id,
    ...(n.availabilityMode === "zonal" ? { SubnetId: n.subnetId, PrivateIpAddress: n.privateIp, ConnectivityType: n.connectivityType ?? "public" } : {}),
  })),
  // "CloudFormation analyses the stack template for attachments before performing the drift comparison", for SecurityGroupIngress and -Egress: those rules aren't drift. "However, CloudFormation can't perform this analysis across stacks".
  "AWS::EC2::SecurityGroup": own("securityGroups", (g, { stack }) => {
    const attached = new Set(stack.resources.filter((x) => /^AWS::EC2::SecurityGroup(Ingress|Egress)$/.test(x.type)).map((x) => x.physicalId)), rules = (list: SecurityGroupRule[], end: "Source" | "Destination") => list.filter((x) => !attached.has(x.id)).map((x) => ruleValues(x, end));
    return { GroupName: g.name, GroupDescription: g.description, VpcId: g.vpcId, SecurityGroupIngress: rules(g.inbound, "Source"), SecurityGroupEgress: rules(g.outbound, "Destination") };
  }),
  "AWS::EC2::NetworkAcl": own("networkAcls", (x) => ({ VpcId: x.vpcId })),
  // Another network ACL makes another association: "NewAssociationId: The ID of the new association" (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReplaceNetworkAclAssociation.html). So this one is gone then.
  "AWS::EC2::SubnetNetworkAclAssociation": there(({ t, r }) => t.subnets.find((x) => x.id === text(r, "SubnetId"))?.networkAclId === text(r, "NetworkAclId")),
  "AWS::EC2::PrefixList": own("prefixLists", (x) => ({ PrefixListName: x.name, MaxEntries: x.maxEntries, Entries: x.entries.map((e) => ({ Cidr: e.cidr, Description: e.description ?? "" })) })),
  "AWS::EC2::DHCPOptions": own("dhcpOptions"),
  // Both of its properties need a replacement (https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-vpcdhcpoptionsassociation.html), so with another set it's another association.
  "AWS::EC2::VPCDHCPOptionsAssociation": there(({ t, r }) => { const given = text(r, "DhcpOptionsId"); return t.vpcs.find((v) => v.id === text(r, "VpcId"))?.dhcpOptionsId === (given === "default" ? NO_DHCP_OPTIONS : given); }),
  "AWS::EC2::VPCPeeringConnection": own("peeringConnections", (x) => ({ VpcId: x.requesterVpcId, PeerVpcId: x.accepterVpcId, VpcPeeringConnectionOptions: { AllowDnsResolutionFromRemoteVpc: !!x.requesterDnsResolution }, PeerVpcPeeringConnectionOptions: { AllowDnsResolutionFromRemoteVpc: !!x.accepterDnsResolution } })),
  "AWS::EC2::CustomerGateway": own("customerGateways", (x) => ({ IpAddress: x.ipAddress, BgpAsn: x.bgpAsn, BgpAsnExtended: x.bgpAsn, DeviceName: x.deviceName })),
  "AWS::EC2::VPNGateway": own("vpnGateways", (x) => ({ AmazonSideAsn: x.amazonSideAsn })),
  "AWS::EC2::VPNConnection": own("vpnConnections", (x) => ({ CustomerGatewayId: x.customerGatewayId, VpnGatewayId: x.vpnGatewayId, TransitGatewayId: x.transitGatewayId, StaticRoutesOnly: x.staticRoutesOnly })),
  "AWS::EC2::VPNConnectionRoute": there(({ t, r }) => { const [given, id] = parts(r); return !!t.vpnConnections.find((c) => c.id === id)?.staticRoutes.includes(block(given)); }),
  "AWS::EC2::TransitGateway": own("transitGateways", (x) => ({ Description: x.description, VpnEcmpSupport: enabled(x.vpnEcmp !== false), AutoAcceptSharedAttachments: enabled(!!x.autoAccept) })),
  "AWS::EC2::TransitGatewayVpcAttachment": own("transitGatewayAttachments", (x) => ({ TransitGatewayId: x.transitGatewayId, VpcId: x.vpcId, SubnetIds: x.interfaces.map((n) => n.subnetId), Options: { ApplianceModeSupport: enabled(x.applianceMode) } })),
  "AWS::EC2::TransitGatewayRouteTable": own("transitGatewayRouteTables", (x) => ({ TransitGatewayId: x.transitGatewayId })),
  "AWS::EC2::TransitGatewayRouteTableAssociation": there(({ t, r }) => { const [table, id] = parts(r, "_"); return [...t.transitGatewayAttachments, ...t.transitGatewayVpnAttachments, ...t.transitGatewayDxAttachments].some((a) => a.id === id && a.routeTableId === table); }),
  "AWS::EC2::TransitGatewayRouteTablePropagation": there(({ t, r }) => !!t.transitGatewayRouteTables.find((x) => x.id === text(r, "TransitGatewayRouteTableId"))?.propagatingIds.includes(text(r, "TransitGatewayAttachmentId"))),
  "AWS::EC2::TransitGatewayRoute"({ t, r }) { const [table, given] = parts(r, "_"), x = t.transitGatewayRouteTables.find((y) => y.id === table)?.routes.find((y) => y.destination === block(given)); return x && { TransitGatewayAttachmentId: x.attachmentId, Blackhole: !x.attachmentId }; },
  "AWS::EC2::Instance": own("instances", (i) => {
    const n = i.networkInterface, address = { SubnetId: i.subnetId, PrivateIpAddress: n.privateIp };
    return { ...address, SecurityGroupIds: n.securityGroupIds, NetworkInterfaces: [{ ...address, GroupSet: n.securityGroupIds }] };
  }),
  "AWS::ElasticLoadBalancingV2::TargetGroup": own("targetGroups", (g) => ({
    Name: g.name, VpcId: g.vpcId, TargetType: g.targetType, Protocol: g.protocol, Port: g.port, ...healthValues(g.healthCheck, g.protocol), Targets: g.targets.map((x) => ({ Id: x.id, Port: x.port })),
    TargetGroupAttributes: [{ Key: "load_balancing.cross_zone.enabled", Value: g.crossZone === undefined ? "use_load_balancer_configuration" : String(g.crossZone) }, ...(g.preserveClientIp === undefined ? [] : [{ Key: "preserve_client_ip.enabled", Value: String(g.preserveClientIp) }])],
  })),
  "AWS::ElasticLoadBalancingV2::LoadBalancer": own("loadBalancers", (l) => ({
    Name: l.name, Type: l.type, Scheme: l.scheme, Subnets: l.interfaces.map((n) => n.subnetId), SubnetMappings: l.interfaces.map((n) => ({ SubnetId: n.subnetId })), SecurityGroups: l.securityGroupIds,
    // Always on for an Application Load Balancer, where it isn't in the model.
    LoadBalancerAttributes: l.type === "network" ? [{ Key: "load_balancing.cross_zone.enabled", Value: String(!!l.crossZone) }] : [],
  })),
  "AWS::WAFv2::IPSet": own("ipSets", (x) => ({ Name: x.name, Addresses: x.addresses })),
  "AWS::WAFv2::WebACLAssociation": there((a) => a.t.loadBalancers.some((l) => l.id === a.s.id(text(a.r, "ResourceArn")) && !!l.webAclId && l.webAclId === a.s.id(text(a.r, "WebACLArn")))),
  // PacketWalk has none of their own, so nobody can change or delete one.
  "AWS::CloudFront::OriginAccessControl": () => ({}),
  "AWS::S3::Bucket": own("buckets", (b) => ({ BucketName: b.id })),
  "AWS::Route53::HostedZone": (a) => { const z = a.t.hostedZones.find((x) => x.id === a.r.id); return z && { Name: z.name, HostedZoneConfig: { Comment: z.comment }, VPCs: z.vpcIds.map((id) => ({ VPCId: id })), HostedZoneTags: tagsOf(z.tags) }; },
  "AWS::Route53Resolver::ResolverEndpoint": own("resolverEndpoints", (e) => ({ Name: e.name, Direction: e.direction, SecurityGroupIds: e.securityGroupIds, IpAddresses: e.interfaces.map((n) => ({ SubnetId: n.subnetId, Ip: n.privateIp })) })),
  "AWS::Route53Resolver::ResolverRule": own("resolverRules", (x) => ({ Name: x.name, DomainName: x.domain, RuleType: x.type, ResolverEndpointId: x.resolverEndpointId, TargetIps: x.targets.map((n) => ({ Ip: n.ip, Port: n.port })) })),
  "AWS::Route53Resolver::ResolverRuleAssociation": there(({ t, r }) => !!t.resolverRules.find((x) => x.id === text(r, "ResolverRuleId"))?.vpcIds.includes(text(r, "VPCId"))),
  "AWS::DirectConnect::Connection": own("dxConnections", (x) => ({ ConnectionName: x.name, Location: x.location, Bandwidth: x.bandwidth })),
  "AWS::DirectConnect::DirectConnectGateway": own("dxGateways", (x) => ({ DirectConnectGatewayName: x.name, AmazonSideAsn: x.amazonSideAsn })),
  "AWS::DirectConnect::DirectConnectGatewayAssociation"({ t, r }) {
    const [id, other] = parts(r), prefixes = t.dxGateways.find((g) => g.id === id)?.associations.find((x) => x.vpnGatewayId === other)?.allowedPrefixes ?? t.transitGatewayDxAttachments.find((x) => x.dxGatewayId === id && x.transitGatewayId === other)?.allowedPrefixes;
    return prefixes && { AllowedPrefixesToDirectConnectGateway: prefixes };
  },
  "AWS::DirectConnect::PrivateVirtualInterface": own("virtualInterfaces", (x) => ({ VirtualInterfaceName: x.name, Vlan: x.vlan, VirtualGatewayId: x.vpnGatewayId })),
  "AWS::DirectConnect::TransitVirtualInterface": own("virtualInterfaces", (x) => ({ VirtualInterfaceName: x.name, Vlan: x.vlan })),
  "AWS::NetworkFirewall::Firewall": own("networkFirewalls", (f, a) => ({ FirewallName: f.name, VpcId: f.vpcId, FirewallPolicyArn: same(a, "FirewallPolicyArn", f.policyId), SubnetMappings: f.interfaces.map((n) => ({ SubnetId: n.subnetId })), DeleteProtection: f.deleteProtection, SubnetChangeProtection: f.subnetChangeProtection, FirewallPolicyChangeProtection: f.policyChangeProtection })),
  "AWS::IAM::ManagedPolicy": own("iamPolicies", (p) => ({ ManagedPolicyName: p.name, Description: p.description, PolicyDocument: p.versions.find((v) => v.id === p.defaultVersion)?.document })),
  "AWS::IAM::User": own("iamUsers", (u) => ({ UserName: u.name, ManagedPolicyArns: u.policyArns })),
  "AWS::IAM::Role": own("iamRoles", (x) => ({ RoleName: x.name, Description: x.description, AssumeRolePolicyDocument: x.trustPolicy, ManagedPolicyArns: x.policyArns })),
  "AWS::Organizations::Organization": there(({ t, r }) => t.organization?.id === r.id),
  "AWS::Organizations::OrganizationalUnit"({ t, r }) { const x = t.organization?.units.find((u) => u.id === r.id); return x && { Name: x.name, ParentId: x.parentId }; },
  "AWS::Organizations::Account"({ t, r }) { const x = t.organization?.accounts.find((u) => u.id === r.id); return x && { AccountName: x.name, Email: x.email, ParentIds: [x.parentId] }; },
  "AWS::Organizations::Policy"({ t, r }) { const x = t.organization?.policies.find((p) => p.id === r.id); return x && { Name: x.name, Description: x.description, Content: x.document, TargetIds: t.organization!.attachments.filter((a) => a.policyId === x.id).map((a) => a.targetId) }; },
  "AWS::RAM::ResourceShare": own("resourceShares", (x) => ({ Name: x.name, ResourceArns: x.transitGatewayIds, Principals: x.principals })),
};

/**
 * Types whose properties go several levels deep. PacketWalk keeps those in a form of its own, so the resource is made once more on the side, from the template's values, and the two are compared.
 * That tells which property differs. A single value is shown, and of the rest only that it's different.
 */
interface Deep { find(t: AwsTopology, id: string): unknown; parts: Record<string, (x: never) => unknown> }
const deep = <T>(find: (t: AwsTopology, id: string) => T | undefined, properties: Record<string, (x: T) => unknown>): Deep => ({ find, parts: properties as Deep["parts"] });
const DEEP: Record<string, Deep> = {
  "AWS::ElasticLoadBalancingV2::Listener": deep((t, id) => t.loadBalancers.flatMap((l) => l.listeners).find((x) => x.id === id), { Port: (x) => x.port, Protocol: (x) => x.protocol, DefaultActions: (x) => x.defaultAction }),
  "AWS::ElasticLoadBalancingV2::ListenerRule": deep((t, id) => t.loadBalancers.flatMap((l) => l.listeners).flatMap((x) => x.rules).find((x) => x.id === id), { Priority: (x) => x.priority, Conditions: (x) => [[...x.hosts].sort(), [...x.paths].sort(), x.headers ?? []], Actions: (x) => x.action }),
  "AWS::WAFv2::WebACL": deep((t, id) => t.webAcls.find((x) => x.id === id), { Name: (x) => x.name, DefaultAction: (x) => [x.defaultAction], Rules: (x) => [...x.rules].sort((a, b) => a.priority - b.priority), Tags: (x) => tagsOf(x.tags) }),
  "AWS::CloudFront::Distribution": deep((t, id) => t.distributions.find((x) => x.id === id), {
    "DistributionConfig/Enabled": (x) => x.enabled, "DistributionConfig/Comment": (x) => x.comment, "DistributionConfig/DefaultRootObject": (x) => x.defaultRootObject, "DistributionConfig/WebACLId": (x) => x.webAclId,
    "DistributionConfig/Origins": (x) => x.origins, "DistributionConfig/DefaultCacheBehavior": (x) => x.defaultBehavior, "DistributionConfig/CacheBehaviors": (x) => x.behaviors, Tags: (x) => tagsOf(x.tags),
  }),
  "AWS::CodePipeline::Pipeline": deep((t, id) => t.pipelines.find((x) => x.id === id), { RoleArn: (x) => x.roleArn, ArtifactStore: (x) => [x.artifactBucket], Stages: (x) => x.stages, Tags: (x) => tagsOf(x.tags) }),
  "AWS::S3::BucketPolicy": deep((t, id) => t.buckets.find((x) => x.id === id && !!x.readableBy?.length), { PolicyDocument: (x) => [...x.readableBy!].sort() }),
  "AWS::NetworkFirewall::RuleGroup": deep((t, id) => t.firewallRuleGroups.find((x) => x.id === id), {
    RuleGroupName: (x) => x.name, Capacity: (x) => x.capacity, "RuleGroup/RulesSource": (x) => [x.rules, x.type === "STATEFUL" && x.domainList ? { ...x.domainList, homeNet: undefined } : undefined], "RuleGroup/RuleVariables": (x) => [x.type === "STATEFUL" ? x.domainList?.homeNet : undefined],
    "RuleGroup/StatefulRuleOptions": (x) => [x.type === "STATEFUL" ? x.ruleOrder : undefined], Tags: (x) => tagsOf(x.tags),
  }),
  "AWS::NetworkFirewall::FirewallPolicy": deep((t, id) => t.firewallPolicies.find((x) => x.id === id), {
    FirewallPolicyName: (x) => x.name, "FirewallPolicy/StatelessDefaultActions": (x) => [x.statelessDefaultAction], "FirewallPolicy/StatelessFragmentDefaultActions": (x) => [x.statelessDefaultAction], "FirewallPolicy/StatefulDefaultActions": (x) => [x.statefulDefaultAction], "FirewallPolicy/StatefulEngineOptions": (x) => [x.ruleOrder],
    "FirewallPolicy/PolicyVariables": (x) => [x.homeNet], "FirewallPolicy/StatelessRuleGroupReferences": (x) => x.statelessGroups.map((g) => [g.id, g.priority]), "FirewallPolicy/StatefulRuleGroupReferences": (x) => x.statefulGroups.map((g) => [g.id, g.priority]), Tags: (x) => tagsOf(x.tags),
  }),
};
export const canDetectDrift = (type: string): boolean => !supportsDrift(type) || type in READERS || type in DEEP;

// ---- Comparing

const isObj = (x: unknown): x is Values => !!x && typeof x === "object" && !Array.isArray(x);
const json = (x: unknown): string => JSON.stringify(isObj(x) ? Object.fromEntries(Object.entries(x).filter(([k, v]) => v !== undefined && !(k === "Description" && v === ""))) : x);
const parsed = (x: unknown): unknown => { if (typeof x !== "string") return x; try { return JSON.parse(x) as unknown; } catch { return x; } };

/** The template's value in the form that the readers use: PacketWalk stores 10.0.1.7/24 as 10.0.1.0/24, and "6" as "tcp". */
function tidied(a: Around, key: string, x: unknown): unknown {
  const items = (change: (v: Values) => unknown) => arrayOf(x).map((v) => (isObj(v) ? change(v) : v));
  if (key === "SecurityGroupIngress" || key === "SecurityGroupEgress") return items((v) => {
    const { FromPort, ToPort, SourceSecurityGroupOwnerId: _owner, ...rest } = v, protocol = protocolKey(String(v.IpProtocol));
    return { ...rest, IpProtocol: protocol, ...(["tcp", "udp", "icmp"].includes(protocol) ? { FromPort, ToPort: protocol === "icmp" && String(FromPort) === "-1" ? -1 : ToPort } : {}), Description: String(v.Description ?? "").trim() };
    // That rule is the way to have none (see SecurityGroup in cloudformationImport.ts).
  }).filter((v) => !(isObj(v) && v.CidrIp === "127.0.0.1/32" && v.IpProtocol === "-1"));
  if (key === "Entries") return items((v) => ({ ...v, Description: String(v.Description ?? "").trim() }));
  // Without a port: what `registerTargets` and `createResolverRule` fill in, with their pages.
  if (key === "Targets") return items(({ AvailabilityZone: _zone, ...v }) => ({ ...v, Port: v.Port ?? a.r.properties.Port }));
  if (key === "TargetIps") return items((v) => ({ ...v, Port: v.Port ?? 53 }));
  if (key === "ResourceArns") return arrayOf(x).map((v) => String(v).split("/").pop());
  if (key === "Principals") return arrayOf(x).map((v) => a.s.id(String(v)));
  return x;
}
const leaf = (x: unknown): string => { const v = String(x); return canonicalCidr(v) ?? v; };
const DOCUMENTS = ["PolicyDocument", "AssumeRolePolicyDocument", "Content"];

/** Whether something in a list is what the template says. What the template doesn't say about it doesn't count. */
const covers = (expected: unknown, actual: unknown): boolean => (isObj(expected) && isObj(actual) ? Object.entries(expected).every(([k, v]) => !(k in actual) || covers(v, actual[k])) : Array.isArray(expected) && Array.isArray(actual) ? expected.length === actual.length && expected.every((v) => actual.some((y) => covers(v, y))) : leaf(expected) === leaf(actual));

function compare(path: string, expected: unknown, actual: unknown, out: PropertyDifference[]): void {
  if (Array.isArray(actual)) {
    const list = arrayOf(expected), left = [...actual];
    // It has only one here, the primary one.
    if (path === "/NetworkInterfaces") { if (list.length) compare(`${path}/0`, list[0], actual[0], out); return; }
    const missing = list.map((x, i) => ({ x, i })).filter(({ x }) => { const n = left.findIndex((y) => covers(x, y)); if (n >= 0) left.splice(n, 1); return n < 0; });
    // Attributes that aren't in the template have their defaults, and the ones PacketWalk doesn't have can't be compared.
    const attributes = path.endsWith("Attributes");
    for (const { x, i } of missing) {
      const n = isObj(x) && "Key" in x ? left.findIndex((y) => isObj(y) && y.Key === x.Key) : -1;
      if (n >= 0) { compare(`${path}/${i}/Value`, (x as Values).Value ?? "", (left[n] as Values).Value, out); left.splice(n, 1); }
      else if (!attributes) out.push({ path: `${path}/${i}`, type: "REMOVE", expected: json(x) });
    }
    if (!attributes) for (const y of left) out.push({ path: `${path}/${actual.indexOf(y)}`, type: "ADD", actual: json(y) });
  } else if (isObj(actual) && isObj(expected)) { for (const [k, v] of Object.entries(expected)) if (k in actual) compare(`${path}/${k}`, v, actual[k], out); }
  else if (actual === undefined || actual === null || actual === "") { if (expected !== "") out.push({ path, type: "REMOVE", expected: json(expected) }); }
  else if (leaf(expected) !== leaf(actual)) out.push({ path, type: "NOT_EQUAL", expected: json(expected), actual: json(actual) });
}

/** A value inside the properties, by its path. */
const at = (x: unknown, path: string): unknown => path.split("/").reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), x);
const single = (x: unknown): string | undefined => (["string", "number", "boolean"].includes(typeof x) ? json(x) : undefined);

function compareDeep(a: Around, { find, parts: properties }: Deep, live: unknown): PropertyDifference[] {
  const { r, s } = a, out: PropertyDifference[] = [], [, service, name] = r.type.split("::"), said = JSON.stringify(r.properties), given = (id: string) => said.includes(JSON.stringify(id));
  s.t = without(a.t, r);
  s.aside = true;
  const node = fromJson(r.properties, 1), made = handlersFor(service)[name](s, new Properties(nodeSource(node, (n) => n), 1), { id: r.logicalId, type: r.type, line: 1, node: { kind: "map", line: 1, col: 1, entries: [] }, properties: node, dependsOn: [], comment: "" });
  const wanted = find(s.t, made.id ?? made.ref);
  for (const [path, read] of Object.entries(properties)) {
    const expected = at(r.properties, path);
    if (expected === undefined) continue;
    const [was, now] = [read(wanted as never), read(live as never)];
    if (path === "Tags") compare("/Tags", expected, now, out);
    else if (canonical(was, given) !== canonical(now, given)) out.push({ path: `/${path}`, type: now === undefined ? "REMOVE" : "NOT_EQUAL", expected: json(expected), ...(single(now) ? { actual: single(now) } : {}) });
  }
  return out;
}

/** One resource, as it is now. */
function resourceDrift(t: AwsTopology, stack: CfnStack, r: StackResource): ResourceDrift {
  if (!supportsDrift(r.type)) return { status: "NOT_CHECKED", reason: `${r.type} doesn't support drift detection.`, differences: [] };
  const { s } = workOn(t, stack.name, stack.id, {}), a: Around = { t, r, s, stack }, differences: PropertyDifference[] = [], hidden = DEEP[r.type];
  for (const x of stack.resources) if (x.type === "AWS::CloudFront::OriginAccessControl") s.controls.add(x.physicalId);
  if (hidden) {
    const live = hidden.find(t, r.id ?? r.physicalId);
    if (!live) return { status: "DELETED", differences };
    try { differences.push(...compareDeep(a, hidden, live)); } catch (e) {
      // "UNKNOWN: CloudFormation could not run drift detection for the resource. See the DriftStatusReason for details": API_StackResourceDrift.html
      if (e instanceof Refused || e instanceof LeftOut || e instanceof TemplateError) return { status: "UNKNOWN", reason: `PacketWalk can't tell, because what the template says can't be made any more: ${e.message}`, differences: [] };
      throw e;
    }
  } else {
    const now = READERS[r.type](a);
    if (!now || (r.id && !isThere(t, r.id))) return { status: "DELETED", differences };
    for (const [key, x] of Object.entries(r.properties)) {
      if (!(key in now)) continue;
      if (DOCUMENTS.includes(key)) { const [was, is] = [parsed(x), parsed(now[key])]; if (written(was) !== written(is)) differences.push({ path: `/${key}`, type: "NOT_EQUAL", expected: json(was), actual: json(is) }); }
      else if (key === "DomainName" || key === "Name") { const dot = (v: unknown) => (v === undefined ? undefined : /^AWS::Route53/.test(r.type) ? String(v).replace(/\.$/, "").toLowerCase() : v); compare(`/${key}`, dot(x), dot(now[key]), differences); }
      else compare(`/${key}`, tidied(a, key, x), now[key], differences);
    }
  }
  return { status: differences.length ? "MODIFIED" : "IN_SYNC", differences };
}

// ---- Detecting

/** "You can perform drift detection on stacks with the following statuses: CREATE_COMPLETE, UPDATE_COMPLETE, UPDATE_ROLLBACK_COMPLETE, and UPDATE_ROLLBACK_FAILED." The last one doesn't happen here. */
export const canCheckDrift = (s: CfnStack): boolean => ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(s.status);

/** "Considerations when detecting drift": these three, and "Read permission for each resource that supports drift detection included in the stack. For example, [...] ec2:DescribeInstances". PacketWalk checks the read permission that the page names, and no others. */
function mayDetect(t: AwsTopology, s: CfnStack): AwsError | null {
  for (const action of ["DetectStackDrift", "DetectStackResourceDrift"]) { const no = mayI(t, `cloudformation:${action}`, s.name, s.id); if (no) return no; }
  const actor = actorOf(t);
  // Neither has a resource type of its own: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudformation.html
  for (const action of ["cloudformation:BatchDescribeTypeConfigurations", ...(s.resources.some((r) => r.type === "AWS::EC2::Instance") ? ["ec2:DescribeInstances"] : [])]) {
    const d = actor && judge(t, actor.identity, { action, region: REGION.code }, { arn: "*" });
    if (d && d.decision !== "allow") return denied(actor!, action, "*", d);
  }
  return null;
}

/** "A stack is considered to have drifted if one or more of its resources have drifted", and one "with no resources that support drift detection will also have a status of IN_SYNC". */
function overall(s: CfnStack, resources: StackDrift["resources"]): StackDrift["status"] {
  const all = Object.values(resources);
  if (all.some((r) => r.status === "MODIFIED" || r.status === "DELETED")) return "DRIFTED";
  if (all.some((r) => r.status === "UNKNOWN")) return "UNKNOWN";
  // PacketWalk: the pages don't say what a stack has while only some of its resources were checked, and none of those had drifted.
  return s.resources.every((r) => resources[r.logicalId] || !supportsDrift(r.type)) ? "IN_SYNC" : "NOT_CHECKED";
}

/**
 * DetectStackDrift, or DetectStackResourceDrift with `logicalId`: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DetectStackResourceDrift.html. It changes nothing but what the stack knows about itself.
 * "When performing drift detection on a resource, CloudFormation also updates the overall stack drift status" (detect-drift-resource.html).
 */
export function detectDrift(t: AwsTopology, id: string, logicalId?: string): Result {
  const s = t.stacks.find((x) => x.id === id);
  if (!s || isDeleted(s)) return noStack(id);
  const no = mayDetect(t, s);
  if (no) return { error: no };
  if (!canCheckDrift(s)) return invalid(`Drift detection can't be run on the stack ${s.name}, because it's in ${s.status}.`);
  const only = logicalId === undefined ? undefined : s.resources.find((r) => r.logicalId === logicalId);
  if (logicalId !== undefined && !only) return invalid(`The stack ${s.name} has no resource called ${logicalId}.`);
  if (only && !supportsDrift(only.type)) return invalid(`${only.type} doesn't support drift detection, so ${only.logicalId} can't be checked.`);
  const resources = { ...(only ? s.drift?.resources : {}), ...Object.fromEntries((only ? [only] : s.resources).map((r) => [r.logicalId, resourceDrift(t, s, r)])) };
  return { topology: { ...t, stacks: t.stacks.map((x) => (x.id === id ? { ...x, drift: { status: overall(s, resources), resources } } : x)) }, id, authorized: true };
}
