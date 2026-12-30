// How each type of resource of a stack is deleted: with the action that deletes it in the console, so what AWS refuses there is refused here.
// Which calls a type makes is AWS's business, and its pages don't say. Where the console does more than the API's own delete call, as for a VPC, it's the API's rule that counts here.
import { setBucketReader, deleteBucket } from "./buckets";
import { canonicalCidr } from "./cidr";
import { deleteRepository } from "./codeCommit";
import { deletePipeline } from "./codePipeline";
import { deleteDistribution, setDistributionEnabled } from "./cloudfront";
import { deleteDxConnection, deleteDxGateway, deleteVif, disassociateDxGateway } from "./directConnect";
import { associateDhcpOptions, deleteDhcpOptions, NO_DHCP_OPTIONS } from "./dns";
import { disassociateAddress, releaseAddress } from "./elasticIps";
import { refuse, type Result } from "./errors";
import { deleteHostedZone, deleteRecord } from "./hostedZones";
import { deletePolicy, deleteUser } from "./iam";
import { deleteRole } from "./iamRoles";
import { terminateInstance } from "./instances";
import { associateGatewayRouteTable, deleteInternetGateway, detachInternetGateway } from "./internetGateways";
import { deleteListener, deleteListenerRule, deleteLoadBalancer, deleteTargetGroup } from "./loadBalancers";
import { deleteNatGateway } from "./natGateways";
import { associateNetworkAcl, deleteNetworkAcl, deleteNetworkAclEntry } from "./networkAcls";
import { deleteFirewall, deleteFirewallPolicy, deleteFirewallRuleGroup } from "./networkFirewall";
import { closeAccount, deleteOrganization, deleteOrganizationalUnit, deleteScp, detachScp } from "./organizations";
import { deletePeeringConnection } from "./peering";
import { deletePrefixList } from "./prefixLists";
import { deleteResolverEndpoint, deleteResolverRule, disassociateResolverRule } from "./resolver";
import { deleteResourceShare } from "./resourceShares";
import { deleteRoute } from "./routeActions";
import { deleteSecurityGroup, deleteSecurityGroupRule } from "./securityGroups";
import { labelOf, type AwsTopology, type Resource, type StackResource } from "./topology";
import { deleteTgwRoute, deleteTgwRouteTable, deleteTransitGateway, deleteVpcAttachment, disassociateTgwRouteTable, setTgwPropagation } from "./transitGateways";
import { associateRouteTable, deleteRouteTable, deleteSubnet, deleteVpc, disassociateVpcCidr } from "./vpc";
import { deleteVpcEndpoint } from "./vpcEndpoints";
import { deleteCustomerGateway, deleteVpnConnection, deleteVpnGateway, detachVpnGateway, setVgwRoutePropagation, setVpnStaticRoutes } from "./vpn";
import { deleteIpSet, deleteWebAcl, disassociateWebAcl } from "./waf";

type Delete = (t: AwsTopology, r: StackResource) => Result;
/** It isn't there any more: someone deleted it outside the stack. Then there's nothing to do. */
const gone = (t: AwsTopology): Result => ({ topology: t });
const text = (r: StackResource, key: string): string => String(r.properties[key] ?? "");
const texts = (r: StackResource, key: string): string[] => { const v = r.properties[key]; return (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String); };
/** The two or three parts of a physical id that's made of them. */
const parts = (r: StackResource, by = "|"): string[] => r.physicalId.split(by);

type ListName = { [K in keyof AwsTopology]-?: NonNullable<AwsTopology[K]> extends Resource[] ? K : never }[keyof AwsTopology];
const one = (list: ListName, action: (t: AwsTopology, id: string) => Result): Delete => (t, r) => ((t[list] as Resource[]).some((x) => x.id === r.id) ? action(t, r.id!) : gone(t));

/** A block as it's stored: a template can have 10.0.1.7/24 for 10.0.1.0/24. */
const block = (cidr: string): string => canonicalCidr(cidr) ?? cidr;

/** One action after another. */
const both = (first: Result, then: (t: AwsTopology) => Result): Result => (first.error ? first : then(first.topology));

/**
 * "You must detach or delete all gateways and resources that are associated with the VPC before you can delete it", and "When you delete the VPC, it deletes the default security group, network ACL, and route table for the VPC":
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteVpc.html. `deleteVpc` is the console's, which deletes the rest as well. Its peering connections do go with it (see there).
 */
const vpc: Delete = (t, r) => {
  const v = t.vpcs.find((x) => x.id === r.id);
  if (!v) return gone(t);
  const own = (x: Resource & { vpcId?: string }) => x.vpcId === v.id;
  const left: Resource[] = [
    ...t.subnets.filter(own), ...t.internetGateways.filter(own), ...t.vpnGateways.filter(own), ...t.vpcEndpoints.filter(own), ...t.routeTables.filter((x) => own(x) && x.id !== v.mainRouteTableId),
    ...t.securityGroups.filter((x) => own(x) && x.name !== "default"), ...t.networkAcls.filter((x) => own(x) && x.id !== v.defaultNetworkAclId),
  ];
  return left.length ? refuse("DependencyViolation", `The vpc '${v.id}' has dependencies and cannot be deleted. Still in it: ${left.map(labelOf).join(", ")}.`) : deleteVpc(t, v.id);
};

const rule = (direction: "inbound" | "outbound"): Delete => (t, r) => {
  const id = text(r, "GroupId"), g = t.securityGroups.find((x) => x.id === id);
  return g?.[direction].some((x) => x.id === r.physicalId) ? deleteSecurityGroupRule(t, id, direction, r.physicalId) : gone(t);
};

const EC2: Record<string, Delete> = {
  VPC: vpc,
  VPCCidrBlock: (t, r) => { const [id, given] = parts(r), cidr = block(given); return t.vpcs.find((v) => v.id === id)?.cidrs.includes(cidr) ? disassociateVpcCidr(t, id, cidr) : gone(t); },
  Subnet: one("subnets", deleteSubnet),
  InternetGateway: one("internetGateways", deleteInternetGateway),
  VPCGatewayAttachment(t, r) {
    const at = text(r, "VpcId"), igw = t.internetGateways.find((g) => g.id === text(r, "InternetGatewayId") && g.vpcId === at), vgw = t.vpnGateways.find((g) => g.id === text(r, "VpnGatewayId") && g.vpcId === at);
    return both(igw ? detachInternetGateway(t, igw.id) : gone(t), (n) => (vgw ? detachVpnGateway(n, vgw.id) : gone(n)));
  },
  RouteTable: one("routeTables", deleteRouteTable),
  Route: (t, r) => { const [table, given] = parts(r), destination = block(given); return t.routeTables.find((x) => x.id === table)?.routes.find((x) => x.destination === destination) ? deleteRoute(t, table, destination) : gone(t); },
  SubnetRouteTableAssociation: (t, r) => (t.subnets.find((s) => s.id === text(r, "SubnetId"))?.routeTableId === text(r, "RouteTableId") ? associateRouteTable(t, text(r, "SubnetId"), undefined) : gone(t)),
  GatewayRouteTableAssociation: (t, r) => (t.internetGateways.find((g) => g.id === text(r, "GatewayId"))?.routeTableId === text(r, "RouteTableId") ? associateGatewayRouteTable(t, text(r, "GatewayId"), undefined) : gone(t)),
  EIP: one("elasticIps", (t, id) => {
    const instance = t.elasticIps.find((e) => e.id === id)?.instanceId;
    // ReleaseAddress refuses one that's associated. The type has the association in it (InstanceId), so that goes along.
    return both(instance ? disassociateAddress(t, id) : gone(t), (n) => releaseAddress(n, id));
  }),
  NatGateway: one("natGateways", deleteNatGateway),
  SecurityGroup: one("securityGroups", deleteSecurityGroup),
  SecurityGroupIngress: rule("inbound"),
  SecurityGroupEgress: rule("outbound"),
  NetworkAcl: one("networkAcls", deleteNetworkAcl),
  NetworkAclEntry(t, r) {
    const [id, number, egress] = parts(r), direction = egress === "true" ? "outbound" as const : "inbound" as const;
    return t.networkAcls.find((a) => a.id === id)?.[direction].some((e) => e.number === Number(number)) ? deleteNetworkAclEntry(t, id, direction, Number(number)) : gone(t);
  },
  SubnetNetworkAclAssociation: (t, r) => (t.subnets.find((s) => s.id === text(r, "SubnetId"))?.networkAclId === text(r, "NetworkAclId") ? associateNetworkAcl(t, text(r, "SubnetId"), undefined) : gone(t)),
  PrefixList: one("prefixLists", deletePrefixList),
  DHCPOptions: one("dhcpOptions", deleteDhcpOptions),
  // PacketWalk: its page doesn't say which option set the VPC has afterwards. The Region's default one here, which a new VPC has too.
  VPCDHCPOptionsAssociation(t, r) { const given = text(r, "DhcpOptionsId"), now = t.vpcs.find((v) => v.id === text(r, "VpcId"))?.dhcpOptionsId; return now && now === (given === "default" ? NO_DHCP_OPTIONS : given) ? associateDhcpOptions(t, text(r, "VpcId"), undefined) : gone(t); },
  VPCPeeringConnection: one("peeringConnections", deletePeeringConnection),
  CustomerGateway: one("customerGateways", deleteCustomerGateway),
  VPNGateway: one("vpnGateways", deleteVpnGateway),
  VPNConnection: one("vpnConnections", deleteVpnConnection),
  VPNConnectionRoute: (t, r) => { const [given, id] = parts(r), cidr = block(given), routes = t.vpnConnections.find((c) => c.id === id)?.staticRoutes; return routes?.includes(cidr) ? setVpnStaticRoutes(t, id, routes.filter((x) => x !== cidr)) : gone(t); },
  VPNGatewayRoutePropagation: (t, r) => texts(r, "RouteTableIds").reduce<Result>((so, table) => both(so, (n) => (n.routeTables.find((x) => x.id === table)?.propagatingVgwIds?.includes(text(r, "VpnGatewayId")) ? setVgwRoutePropagation(n, table, text(r, "VpnGatewayId"), false) : gone(n))), gone(t)),
  TransitGateway: one("transitGateways", deleteTransitGateway),
  TransitGatewayVpcAttachment: one("transitGatewayAttachments", deleteVpcAttachment),
  TransitGatewayRouteTable: one("transitGatewayRouteTables", deleteTgwRouteTable),
  TransitGatewayRouteTableAssociation(t, r) { const [table, attachment] = parts(r, "_"); return [...t.transitGatewayAttachments, ...t.transitGatewayVpnAttachments, ...t.transitGatewayDxAttachments].some((a) => a.id === attachment && a.routeTableId === table) ? disassociateTgwRouteTable(t, table, attachment) : gone(t); },
  TransitGatewayRouteTablePropagation(t, r) { const table = text(r, "TransitGatewayRouteTableId"), attachment = text(r, "TransitGatewayAttachmentId"); return t.transitGatewayRouteTables.find((x) => x.id === table)?.propagatingIds.includes(attachment) ? setTgwPropagation(t, table, attachment, false) : gone(t); },
  TransitGatewayRoute(t, r) { const [table, given] = parts(r, "_"), destination = block(given); return t.transitGatewayRouteTables.find((x) => x.id === table)?.routes.some((x) => x.destination === destination) ? deleteTgwRoute(t, table, destination) : gone(t); },
  Instance: one("instances", terminateInstance),
  VPCEndpoint: one("vpcEndpoints", deleteVpcEndpoint),
};

const DELETES: Record<string, Record<string, Delete>> = {
  EC2,
  ElasticLoadBalancingV2: {
    TargetGroup: one("targetGroups", deleteTargetGroup),
    LoadBalancer: one("loadBalancers", deleteLoadBalancer),
    Listener: (t, r) => { const l = t.loadBalancers.find((x) => x.listeners.some((n) => n.id === r.id)); return l ? deleteListener(t, l.id, r.id!) : gone(t); },
    ListenerRule: (t, r) => { for (const l of t.loadBalancers) for (const x of l.listeners) if (x.rules.some((n) => n.id === r.id)) return deleteListenerRule(t, l.id, x.id, r.id!); return gone(t); },
  },
  WAFv2: {
    IPSet: one("ipSets", deleteIpSet), WebACL: one("webAcls", deleteWebAcl),
    WebACLAssociation: (t, r) => { const l = t.loadBalancers.find((x) => text(r, "ResourceArn").endsWith(`/${x.id}`)); return l?.webAclId && text(r, "WebACLArn").endsWith(`/${l.webAclId}`) ? disassociateWebAcl(t, l.id) : gone(t); },
  },
  CloudFront: {
    // PacketWalk has no origin access controls of their own.
    OriginAccessControl: gone,
    // "Before you can delete a distribution, you must disable it" (see `deleteDistribution`), so that comes first.
    Distribution: one("distributions", (t, id) => both(setDistributionEnabled(t, id, false), (n) => deleteDistribution(n, id))),
  },
  S3: {
    // "you must delete all objects in the bucket for deletion to succeed" (aws-attribute-deletionpolicy.html): `deleteBucket` refuses.
    Bucket: one("buckets", deleteBucket),
    BucketPolicy: (t, r) => (t.buckets.find((b) => b.id === text(r, "Bucket"))?.readableBy ?? []).reduce<Result>((so, id) => both(so, (n) => setBucketReader(n, text(r, "Bucket"), id, false)), gone(t)),
  },
  Route53: {
    HostedZone: one("hostedZones", deleteHostedZone),
    RecordSet(t, r) {
      const tidy = (s: string) => s.trim().replace(/\.$/, "").toLowerCase(), name = tidy(text(r, "Name")), type = text(r, "Type") as "A" | "CNAME";
      const zone = t.hostedZones.find((z) => (text(r, "HostedZoneId") ? z.id === text(r, "HostedZoneId") : z.name === tidy(text(r, "HostedZoneName"))) && z.records.some((x) => x.name === name && x.type === type));
      return zone ? deleteRecord(t, zone.id, name, type) : gone(t);
    },
  },
  Route53Resolver: {
    ResolverEndpoint: one("resolverEndpoints", deleteResolverEndpoint), ResolverRule: one("resolverRules", deleteResolverRule),
    ResolverRuleAssociation: (t, r) => (t.resolverRules.find((x) => x.id === text(r, "ResolverRuleId"))?.vpcIds.includes(text(r, "VPCId")) ? disassociateResolverRule(t, text(r, "ResolverRuleId"), text(r, "VPCId")) : gone(t)),
  },
  DirectConnect: {
    Connection: one("dxConnections", deleteDxConnection), DirectConnectGateway: one("dxGateways", deleteDxGateway), PrivateVirtualInterface: one("virtualInterfaces", deleteVif), TransitVirtualInterface: one("virtualInterfaces", deleteVif),
    DirectConnectGatewayAssociation(t, r) { const [id, other] = parts(r); return t.dxGateways.find((g) => g.id === id)?.associations.some((a) => a.vpnGatewayId === other) || t.transitGatewayDxAttachments.some((a) => a.dxGatewayId === id && a.transitGatewayId === other) ? disassociateDxGateway(t, id, other) : gone(t); },
  },
  NetworkFirewall: { RuleGroup: one("firewallRuleGroups", deleteFirewallRuleGroup), FirewallPolicy: one("firewallPolicies", deleteFirewallPolicy), Firewall: one("networkFirewalls", deleteFirewall) },
  IAM: { ManagedPolicy: one("iamPolicies", deletePolicy), User: one("iamUsers", deleteUser), Role: one("iamRoles", deleteRole) },
  Organizations: {
    Organization: (t) => (t.organization ? deleteOrganization(t) : gone(t)),
    OrganizationalUnit: (t, r) => (t.organization?.units.some((u) => u.id === r.id) ? deleteOrganizationalUnit(t, r.id!) : gone(t)),
    // Only with a DeletionPolicy of Delete: its own default is Retain (see `policyOf` in stacks.ts).
    Account: (t, r) => (t.organization?.accounts.some((a) => a.id === r.id && !a.closed) ? closeAccount(t, r.id!) : gone(t)),
    // A policy has to be detached first (see `deleteScp`), and the type has its attachments in it (TargetIds).
    Policy: (t, r) => (t.organization?.policies.some((p) => p.id === r.id) ? both(texts(r, "TargetIds").reduce<Result>((so, target) => both(so, (n) => (n.organization!.attachments.some((a) => a.policyId === r.id && a.targetId === target) ? detachScp(n, r.id!, target) : gone(n))), gone(t)), (n) => deleteScp(n, r.id!)) : gone(t)),
  },
  RAM: { ResourceShare: one("resourceShares", deleteResourceShare) },
  CodeCommit: { Repository: one("repositories", deleteRepository) },
  CodePipeline: { Pipeline: one("pipelines", deletePipeline) },
};

export const canDelete = (type: string): boolean => { const [, service, name] = type.split("::"); return !!DELETES[service]?.[name]; };
export function deleteResource(t: AwsTopology, r: StackResource): Result {
  const [, service, name] = r.type.split("::");
  return DELETES[service][name](t, r);
}
