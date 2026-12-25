// What every kind of action needs: quotas, "not found" refusals, and names and tags.
import { refuse, type AwsError } from "./errors";
import type { Resource, Tag } from "./topology";

/** Default quotas. AWS raises them on request; PacketWalk doesn't. https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html */
export const QUOTAS = {
  vpcsPerRegion: 5, subnetsPerVpc: 200, cidrsPerVpc: 5, routeTablesPerVpc: 200,
  securityGroupsPerRegion: 2500,
  /** Requests made from the account that nobody has accepted yet: https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-connection-quotas.html */
  outstandingPeeringRequests: 25,
  /** Inbound and outbound are counted apart. A prefix list counts as its maximum number of entries. */
  rulesPerSecurityGroup: 60,
  networkAclsPerVpc: 200,
  /** Inbound and outbound are counted apart. */
  rulesPerNetworkAcl: 20,
  internetGatewaysPerRegion: 5,
  natGatewaysPerZone: 5,
  /** Not on that page: see `quotaProblem` in natGateways.ts. */
  regionalNatGatewaysPerVpc: 5,
  /** Also on https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/elastic-ip-addresses-eip.html */
  elasticIpsPerRegion: 5,
  /**
   * "Routes per route table (non-propagated routes)". The local routes count: adding a CIDR block to a VPC is refused when it would exceed "the number of routes
   * you can add to a route table", and all it adds there is a local route. https://docs.aws.amazon.com/vpc/latest/userguide/vpc-cidr-blocks.html
   */
  routesPerRouteTable: 500,
  /** https://docs.aws.amazon.com/vpc/latest/tgw/transit-gateway-quotas.html. Its other quotas (5,000 attachments, 10,000 routes) are out of reach here. */
  transitGatewaysPerAccount: 5, transitGatewaysPerVpc: 5, tgwRouteTablesPerTgw: 20,
  /** https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-limits.html. The routes are a fixed quota, for static ones and those the device advertises alike. "Propagated routes per route table" (100, amazon-vpc-limits.html) isn't checked: no page says which ones are left out. */
  customerGatewaysPerRegion: 50, vpnGatewaysPerRegion: 5, vpnConnectionsPerRegion: 50, vpnConnectionsPerGateway: 10, routesPerVpnConnection: 100,
  /** https://docs.aws.amazon.com/directconnect/latest/UserGuide/limits.html. The connections are per location. A dedicated connection has 50 private and 4 transit virtual interfaces at most, and 51 together. The prefixes are those for one transit gateway, IPv4 and IPv6 together. A router can advertise 100 routes to a private virtual interface by default, which is also the most a simulated site can have (see `siteCidrsProblem` in vpn.ts). */
  dxConnectionsPerLocation: 10, virtualInterfacesPerDxConnection: 50, dxGatewaysPerAccount: 200, virtualInterfacesPerDxGateway: 30, vpnGatewaysPerDxGateway: 20,
  transitInterfacesPerDxConnection: 4, allInterfacesPerDxConnection: 51, transitGatewaysPerDxGateway: 6, dxGatewaysPerTransitGateway: 20, allowedPrefixesPerTransitGateway: 200,
  /** https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-limits-endpoints.html */
  gatewayEndpointsPerRegion: 20, interfaceEndpointsPerVpc: 50,
  securityGroupsPerInterface: 5,
  /** https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-limits.html. "Load balancers per target group" is 1: see `actionProblem` in loadBalancers.ts. */
  loadBalancersPerRegion: 50, listenersPerLoadBalancer: 50, rulesPerLoadBalancer: 100, targetGroupsPerLoadBalancer: 100, targetGroupsPerRegion: 3000, targetsPerTargetGroup: 1000, targetsPerLoadBalancer: 1000,
  /** https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-limits.html. The quotas for load balancers and listeners are the same 50 there, but load balancers of each type are counted apart. With cross-zone load balancing on, the maximum is 500 targets "per load balancer, regardless of the number of Availability Zones": see `targetsProblem` in loadBalancers.ts. */
  targetsPerNetworkLoadBalancer: 3000, targetsPerNetworkLoadBalancerZone: 500,
  /** https://docs.aws.amazon.com/waf/latest/developerguide/limits.html. The capacity, reference statements, addresses and transformations are fixed quotas. */
  webAclsPerRegion: 100, ipSetsPerRegion: 100, wcusPerWebAcl: 5000, referenceStatementsPerWebAcl: 50, addressesPerIpSet: 10_000, transformationsPerStatement: 10, charactersPerStringMatch: 200,
  /** https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html */
  distributionsPerAccount: 500, originsPerDistribution: 100, behaviorsPerDistribution: 75, customHeadersPerOrigin: 30, distributionsPerWebAcl: 100,
  /** https://docs.aws.amazon.com/network-firewall/latest/developerguide/quotas.html. The groups in a policy, the capacity and the rules in a policy are fixed quotas. The group quotas are for each type. */
  firewallsPerRegion: 5, firewallPoliciesPerRegion: 20, firewallRuleGroupsPerRegion: 50, ruleGroupsPerFirewallPolicy: 20, firewallRuleGroupCapacity: 30_000, rulesPerFirewallPolicy: 30_000,
  prefixListsPerRegion: 100, entriesPerPrefixList: 1000,
  /** https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html. The versions are a fixed quota (API_CreatePolicyVersion.html). The number of users has no figure on that page, so it isn't checked. */
  customerManagedPoliciesPerAccount: 1500, managedPoliciesPerUser: 10, versionsPerManagedPolicy: 5, charactersPerManagedPolicy: 6144, rolesPerAccount: 1000, managedPoliciesPerRole: 20, charactersPerTrustPolicy: 2048,
  /** https://docs.aws.amazon.com/ram/latest/userguide/service-quotas.html. Its quotas for what's in a share (5,000 resources, 5,000 principals) are out of reach here. */
  resourceSharesPerRegion: 25_000,
  /** https://docs.aws.amazon.com/organizations/latest/userguide/orgs_reference_limits.html. The accounts include the management account, and closed ones until they're gone. All but the number of accounts are fixed quotas. */
  accountsPerOrganization: 10, unitsPerOrganization: 2000, unitLevels: 5, scpsPerOrganization: 10_000, scpsPerTarget: 10, charactersPerScp: 10_240,
} as const;

/** A UUID, as in "my-webacl-name|1234a1a-a1b1-12a1-abcd-a123b123456|REGIONAL": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-wafv2-webacl.html. Network Firewall's ids look the same (FirewallId in API_Firewall.html, https://docs.aws.amazon.com/network-firewall/latest/APIReference/). */
export const newUuid = (): string => [8, 4, 4, 4, 12].map((n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("")).join("-");

export const nameTag = (name?: string): Tag[] => (name?.trim() ? [{ key: "Name", value: name.trim() }] : []);
export const noVpc = (id: string) => refuse("InvalidVpcID.NotFound", `The vpc ID '${id}' does not exist`);
export const noSubnet = (id: string) => refuse("InvalidSubnetID.NotFound", `The subnet ID '${id}' does not exist`);
export const noTable = (id: string) => refuse("InvalidRouteTableID.NotFound", `The routeTable ID '${id}' does not exist`);

export const replace = <T extends Resource>(list: T[], id: string, change: Partial<T>): T[] => list.map((x) => (x.id === id ? { ...x, ...change } : x));

export const noGroup = (id: string) => refuse("InvalidGroup.NotFound", `The security group '${id}' does not exist`);
export const noAcl = (id: string) => refuse("InvalidNetworkAclID.NotFound", `The networkAcl ID '${id}' does not exist`);
export const noPrefixList = (id: string) => refuse("InvalidPrefixListID.NotFound", `The prefix list ID '${id}' does not exist`);

export const noDhcpOptions = (id: string) => refuse("InvalidDhcpOptionID.NotFound", `The dhcpOption ID '${id}' does not exist`);
export const noGateway = (id: string) => refuse("InvalidInternetGatewayID.NotFound", `The internetGateway ID '${id}' does not exist`);
export const noNatGateway = (id: string) => refuse("InvalidNatGatewayID.NotFound", `The NAT gateway ID '${id}' does not exist`);
export const noPeering = (id: string) => refuse("InvalidVpcPeeringConnectionID.NotFound", `The vpcPeeringConnection ID '${id}' does not exist`);
export const noEndpoint = (id: string) => refuse("InvalidVpcEndpointId.NotFound", `The Vpc Endpoint Id '${id}' does not exist`);
/** Elastic Load Balancing has an API of its own, with its own codes: https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_CreateListener.html */
export const noLoadBalancer = (id: string) => refuse("LoadBalancerNotFound", `The load balancer '${id}' does not exist`);
export const noTargetGroup = (id: string) => refuse("TargetGroupNotFound", `The target group '${id}' does not exist`);
/** AWS WAF's own codes: https://docs.aws.amazon.com/waf/latest/APIReference/API_CreateWebACL.html */
export const noWafItem = (what: string, id: string) => refuse("WAFNonexistentItemException", `AWS WAF couldn't perform the operation because your resource doesn't exist: ${what} '${id}'.`);
/** Network Firewall's own code: https://docs.aws.amazon.com/network-firewall/latest/APIReference/API_DeleteFirewall.html */
export const noFirewallItem = (what: string, id: string) => refuse("ResourceNotFoundException", `Unable to locate a resource using the parameters that you provided: ${what} '${id}'.`);
/** CloudFront's own code: https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_DeleteDistribution.html */
export const noDistribution = (id: string) => refuse("NoSuchDistribution", `The specified distribution does not exist: '${id}'.`);
export const noInstance = (id: string) => refuse("InvalidInstanceID.NotFound", `The instance ID '${id}' does not exist`);
export const noAllocation = (id: string) => refuse("InvalidAllocationID.NotFound", `The allocation ID '${id}' does not exist`);

/** Limits on tags: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_Tags.html */
export function tagProblem(tags: Tag[], most = 50): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  if (tags.length > most) return { code: "TagLimitExceeded", message: `A resource can have at most ${most} tags.` };
  const length = (s: string) => [...s].length;
  for (const { key, value } of tags) {
    if (!key) return bad("Tag keys can't be empty.");
    if (length(key) > 128) return bad(`Tag key '${key.slice(0, 20)}...' is longer than 128 characters.`);
    if (length(value) > 256) return bad(`The value of tag '${key}' is longer than 256 characters.`);
    if (key.startsWith("aws:")) return bad(`Tag key '${key}' starts with aws:, which is reserved for AWS use.`);
  }
  const keys = tags.map((g) => g.key);
  const twice = keys.find((k, i) => keys.indexOf(k) !== i);
  return twice === undefined ? null : bad(`Tag key '${twice}' is there twice. Each key can have only one value (keys are case-sensitive).`);
}
