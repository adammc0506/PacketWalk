import type { Cidr } from "../shared/ip";
import { newDefaultNetworkAcl, newDefaultSecurityGroup } from "./defaults";

/**
 * The one Region PacketWalk simulates. Code, name and three Availability Zones:
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html
 */
export const REGION = { code: "eu-west-2", name: "Europe (London)" } as const;

/**
 * An Availability Zone's code is its Region code followed by a letter:
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-availability-zones.html
 */
export const AVAILABILITY_ZONES: string[] = ["a", "b", "c"].map((letter) => REGION.code + letter);

export interface Tag { key: string; value: string }

/** What every AWS resource here has. A resource's name is only its `Name` tag, so names can repeat or be missing: ids tell resources apart. */
export interface Resource {
  id: string;
  tags: Tag[];
  /** The number of the member account it's in. Absent: the first account, which is the management account once there's an organization. See accounts.ts. */
  ownerId?: string;
}

export interface Vpc extends Resource {
  /** The first is the primary CIDR block, which can't be removed; the rest are secondary. */
  cidrs: Cidr[];
  /** Every VPC has exactly one main route table. */
  mainRouteTableId: string;
  /** The network ACL used by every subnet that isn't associated with another one. */
  defaultNetworkAclId: string;
  /** The attribute `enableDnsSupport`: the Amazon DNS server answers. Absent means on, the default. */
  enableDnsSupport?: boolean;
  /** The attribute `enableDnsHostnames`. Absent means off, the default for a VPC you make. */
  enableDnsHostnames?: boolean;
  /** Its DHCP option set: absent for the Region's default one, "none" for no set at all, or the id of a custom one. */
  dhcpOptionsId?: string;
}

/** A custom DHCP option set. It belongs to the Region, can serve several VPCs, and never changes. Rules: dns.ts. */
export interface DhcpOptions extends Resource {
  /** Addresses, or "AmazonProvidedDNS". Empty: instances get no DNS server. */
  domainNameServers: string[];
  domainName?: string;
  ntpServers: string[];
  netbiosNameServers: string[];
  netbiosNodeType?: number;
}

/** An A or a CNAME record of a hosted zone, with simple routing. */
export interface DnsRecord {
  /** In full, in lower case, without a final dot. A first part of `*` is a wildcard. */
  name: string;
  type: "A" | "CNAME";
  /** Seconds. */
  ttl: number;
  /** IPv4 addresses, or a CNAME record's one name. */
  values: string[];
}

/** A Route 53 private hosted zone. Route 53 is a global service, so the zone belongs to no Region. Rules: hostedZones.ts. */
export interface HostedZone extends Resource {
  /** The domain, in lower case, without a final dot. */
  name: string;
  comment?: string;
  /** The VPCs whose Amazon DNS server uses it: at least one. */
  vpcIds: string[];
  /** Without the NS and SOA records that every zone has. */
  records: DnsRecord[];
}

export interface Subnet extends Resource {
  vpcId: string;
  /** One Availability Zone, for the subnet's whole life. */
  az: string;
  cidr: Cidr;
  /** The explicit association. Without one the subnet follows the VPC's main route table. */
  routeTableId?: string;
  /** The network ACL someone associated. Without one the subnet uses the VPC's default network ACL. */
  networkAclId?: string;
  /** "Auto-assign public IPv4 address": what new instances here get unless their launch says otherwise. Absent means no. */
  mapPublicIpOnLaunch?: boolean;
}

/** Where a route sends traffic. "vpc-endpoint" is a gateway endpoint, "firewall-endpoint" an endpoint of a Network Firewall firewall (its `endpointId`), "vpn-gateway" a virtual private gateway. */
export type RouteTarget = { type: "local" } | { type: "internet-gateway" | "nat-gateway" | "vpc-peering-connection" | "transit-gateway" | "vpc-endpoint" | "firewall-endpoint" | "vpn-gateway"; id: string };
/** `prefixListId`: an endpoint route, whose destination is really that list. `destination` is the list's one range. `propagated`: it comes from a virtual private gateway. Neither kind is ever stored: see `routesOf`. */
export interface Route { destination: Cidr; target: RouteTarget; prefixListId?: string; propagated?: true }

export interface RouteTable extends Resource {
  vpcId: string;
  /** Routes someone added. Local routes aren't stored, because they always follow the VPC's CIDR blocks, nor are those of gateway endpoints, which follow the endpoint (see `routesOf`). */
  routes: Route[];
  /** Virtual private gateways whose routes are propagated to it. Absent means none. */
  propagatingVgwIds?: string[];
}

/** What traffic a rule is about. */
export interface TrafficMatch {
  /** "-1" for every protocol, "tcp", "udp", "icmp", or another protocol's number, such as "50". */
  protocol: string;
  /** TCP and UDP: the first and last port. ICMP: the type and the code, -1 for all. Other protocols have neither. */
  from?: number;
  to?: number;
}

/**
 * Who a security group rule is about: a CIDR block, a prefix list or a security group. `vpcId` is there only for a group in another VPC, like `vpcId` in the API (a rule's referenced group):
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReferencedSecurityGroup.html. It stays when the rule becomes stale.
 * `ownerId` is the group's account, only when it's another one than the rule's (`userId`, same page).
 */
export type RulePeer = { cidr: Cidr } | { prefixListId: string } | { groupId: string; vpcId?: string; ownerId?: string };

/** Security group rules only allow. */
export interface SecurityGroupRule extends TrafficMatch { id: string; peer: RulePeer; description?: string }

export interface SecurityGroup extends Resource {
  vpcId: string;
  /** Never changes, and is unique in the VPC. The default group's is "default". It isn't the `Name` tag. */
  name: string;
  description: string;
  inbound: SecurityGroupRule[];
  outbound: SecurityGroupRule[];
}

export interface NetworkAclEntry extends TrafficMatch { number: number; cidr: Cidr; action: "allow" | "deny" }

export interface NetworkAcl extends Resource {
  vpcId: string;
  /** The numbered rules, in any order. The final `*` rule isn't stored: every network ACL has it. */
  inbound: NetworkAclEntry[];
  outbound: NetworkAclEntry[];
}

/** A customer-managed prefix list. It belongs to the Region, not to a VPC. */
export interface PrefixList extends Resource {
  name: string;
  maxEntries: number;
  entries: { cidr: Cidr; description?: string }[];
  /** Goes up by one whenever the entries change. */
  version: number;
}

export interface InternetGateway extends Resource {
  /** The VPC it's attached to. One gateway has at most one VPC, and one VPC at most one gateway. */
  vpcId?: string;
  /** Its gateway route table, by an edge association: where traffic that comes in through it goes. Without one, straight to its destination. */
  routeTableId?: string;
}

interface NatGatewayBase extends Resource { vpcId: string }
/** In one Availability Zone, that of its subnet. A public one's public address is the Elastic IP address that names it (`natGatewayId`). */
export interface ZonalNatGateway extends NatGatewayBase {
  availabilityMode: "zonal";
  /** Absent on a public one. A private one has no Elastic IP address, and leads to other VPCs through a transit gateway. */
  connectivityType?: "private";
  subnetId: string;
  /** The interface AWS makes for it in the subnet. */
  networkInterfaceId: string;
  /** Never changes. */
  privateIp: string;
}
/** For the whole VPC, in no subnet. AWS manages its addresses ("automatic mode"). */
export interface RegionalNatGateway extends NatGatewayBase {
  availabilityMode: "regional";
  /** The public address it uses in each Availability Zone, once it covers that zone (see `coveredZones`). */
  zoneIps: Record<string, string>;
}
export type NatGateway = ZonalNatGateway | RegionalNatGateway;

/**
 * Between two VPCs, of one account or of two. `ownerId` is the account that asked for it, the requester's. The statuses AWS only passes through (initiating-request, provisioning, deleting) or shows for a while afterwards (rejected, deleted) are skipped.
 */
export interface VpcPeeringConnection extends Resource {
  requesterVpcId: string;
  accepterVpcId: string;
  /** The accepter's account, only when it's another one than the requester's. */
  accepterOwnerId?: string;
  /** The tags in that account: `tags` are the requester's. See `accountView`. */
  accepterTags?: Tag[];
  status: "pending-acceptance" | "active" | "failed";
  /** `AllowDnsResolutionFromRemoteVpc` of each side: the public DNS names of that side's instances give private addresses in the other VPC. Absent means no. */
  requesterDnsResolution?: boolean;
  accepterDnsResolution?: boolean;
}

/** A router for VPCs, with route tables of its own. New attachments are associated with the first default table and propagate to the second: both are the same one at first, and either can be off. */
export interface TransitGateway extends Resource {
  description?: string;
  associationDefaultRouteTableId?: string;
  propagationDefaultRouteTableId?: string;
  /** "VPN ECMP support" turned off. Absent: on, the default. */
  vpnEcmp?: false;
  /** "Auto accept shared attachments". Absent: off, the default. */
  autoAccept?: true;
}

/** AWS Resource Access Manager: resources of its owner that other accounts of the organization may use. Rules: resourceShares.ts. Only transit gateways can be in one here. */
export interface ResourceShare extends Resource {
  name: string;
  transitGatewayIds: string[];
  /** Accounts by number, and OUs and the organization by id. */
  principals: string[];
}

/** Between a transit gateway and a VPC. VPN connections and Direct Connect gateways have attachments of their own, the next two; other kinds (peering, Connect) aren't here. The states it passes through (pending, modifying, deleting) are skipped. */
export interface TransitGatewayAttachment extends Resource {
  transitGatewayId: string;
  vpcId: string;
  /** One subnet per Availability Zone, with the network interface AWS makes in it. */
  interfaces: { subnetId: string; id: string; privateIp: string }[];
  applianceMode: boolean;
  /** The association: the transit gateway route table for what comes from this VPC. */
  routeTableId?: string;
  /** The transit gateway's account, only when it's another one than the VPC's. `ownerId` is the VPC's. */
  accepterOwnerId?: string;
  /** The tags in that account: `tags` are the VPC owner's. See `accountView`. */
  accepterTags?: Tag[];
  /** Waiting for the transit gateway's owner. Absent: available. */
  status?: "pending-acceptance";
}

/** Between a transit gateway and a VPN connection. It comes and goes with the connection. */
export interface TransitGatewayVpnAttachment extends Resource {
  transitGatewayId: string;
  vpnConnectionId: string;
  /** The association: the transit gateway route table for what comes from on premises, and the one whose routes BGP advertises there. */
  routeTableId?: string;
}
/** Between a transit gateway and a Direct Connect gateway. It's their association too, so it comes and goes with that. */
export interface TransitGatewayDxAttachment extends Resource {
  transitGatewayId: string;
  dxGatewayId: string;
  /** Exactly what's advertised on premises, whatever blocks the VPCs have. */
  allowedPrefixes: Cidr[];
  /** The association with a transit gateway route table: the one for what comes from on premises. */
  routeTableId?: string;
}
export type AnyTgwAttachment = TransitGatewayAttachment | TransitGatewayVpnAttachment | TransitGatewayDxAttachment;

export interface TransitGatewayRouteTable extends Resource {
  transitGatewayId: string;
  /** Attachments that propagate to it: their VPC's CIDR blocks, or what a VPN connection or a Direct Connect gateway learns with BGP. The routes themselves aren't stored: see `tgwRoutesOf`. */
  propagatingIds: string[];
  /** Static routes. One without an attachment is a blackhole. */
  routes: { destination: Cidr; attachmentId?: string }[];
}

/** AWS's record of a VPN device on premises, and the simulated network behind it. Rules for this and the next two: vpn.ts. */
export interface CustomerGateway extends Resource {
  /** The device's public address. */
  ipAddress: string;
  bgpAsn: number;
  deviceName?: string;
  /** Simulated: AWS knows nothing about it. */
  site: { cidrs: Cidr[]; hosts: OnPremisesHost[] };
}
/** A computer on premises. Every one sends what isn't for its own network to the customer gateway device. */
export interface OnPremisesHost { id: string; name: string; ip: string; listening: ListeningPort[] }

/** A virtual private gateway: the VPC's end of its VPN connections. */
export interface VpnGateway extends Resource {
  /** Never changes. */
  amazonSideAsn: number;
  /** The VPC it's attached to: at most one, and a VPC has at most one gateway. */
  vpcId?: string;
}

export interface VpnTunnel { /** AWS's public address of this tunnel. */ outsideIp: string; insideCidr: Cidr; /** The customer gateway device is configured for it. Simulated. */ up: boolean }
/** A Site-to-Site VPN connection between a customer gateway and either a virtual private gateway or a transit gateway. */
export interface VpnConnection extends Resource {
  customerGatewayId: string;
  /** Exactly one of these two is there. */
  vpnGatewayId?: string;
  transitGatewayId?: string;
  /** Static routing. Otherwise dynamic, with BGP. */
  staticRoutesOnly: boolean;
  /** "Static IP prefixes": the on-premises blocks. Always empty with BGP, and on a transit gateway, whose route tables have them instead. */
  staticRoutes: Cidr[];
  tunnels: [VpnTunnel, VpnTunnel];
  /** What the customer gateway device sends into the tunnels, with static routing. Simulated. */
  deviceRoutes: Cidr[];
}

/** A Direct Connect dedicated connection: a port at a Direct Connect location. Rules for this and the next two: directConnect.ts. */
export interface DxConnection extends Resource {
  name: string;
  /** The code of the Direct Connect location. */
  location: string;
  bandwidth: "1Gbps" | "10Gbps" | "100Gbps" | "400Gbps";
  /** The cross connect to the own router is there, and its light is on. Simulated. */
  linkUp: boolean;
}
/** A VLAN on a connection with a BGP session: private, to one virtual private gateway or to a Direct Connect gateway, or transit, to a Direct Connect gateway with transit gateways. */
export interface VirtualInterface extends Resource {
  /** Absent: private. */
  type?: "transit";
  name: string;
  connectionId: string;
  vlan: number;
  /** The own router's. */
  bgpAsn: number;
  /** Exactly one of these two is there. */
  vpnGatewayId?: string;
  dxGatewayId?: string;
  amazonAddress: string;
  customerAddress: string;
  /** Whose simulated network the own router belongs to. AWS needs no customer gateway for Direct Connect. */
  customerGatewayId: string;
  /** The own router is configured for the BGP session. Simulated. */
  bgpUp: boolean;
}
/** A Direct Connect gateway, which belongs to no Region, with the virtual private gateways associated with it. Its associations with transit gateways are `TransitGatewayDxAttachment`s. */
export interface DxGateway extends Resource {
  name: string;
  /** Never changes. */
  amazonSideAsn: number;
  associations: { vpnGatewayId: string; /** Only VPC blocks inside one of these are advertised on premises. */ allowedPrefixes: Cidr[] }[];
}

/** The services with gateway endpoints. More about them: services.ts. */
export type GatewayService = "s3" | "dynamodb";
/** The services PacketWalk has interface endpoints for. AWS has them for many more, DynamoDB among them. */
export type InterfaceService = "s3" | "sqs";
export type EndpointService = GatewayService | InterfaceService;
/** A custom endpoint policy, kept to buckets: only these ("Allow"), or all but these ("Deny"). */
export interface EndpointPolicy { effect: "Allow" | "Deny"; buckets: string[] }

interface VpcEndpointBase extends Resource {
  vpcId: string;
  /** Always empty for an interface endpoint, which has no routes. */
  routeTableIds: string[];
  /** Absent for the default policy, which allows full access. */
  policy?: EndpointPolicy;
}
/** A gateway endpoint: a route to the service in each of its route tables. Rules: vpcEndpoints.ts. */
export interface GatewayEndpoint extends VpcEndpointBase { type: "gateway"; service: GatewayService }
/** An interface endpoint: a network interface with a private address in each of its subnets. Rules: interfaceEndpoints.ts. */
export interface InterfaceEndpoint extends VpcEndpointBase {
  type: "interface";
  service: InterfaceService;
  /** One subnet per Availability Zone, with the network interface AWS makes in it. Its address never changes. */
  interfaces: { subnetId: string; id: string; privateIp: string }[];
  /** For all its network interfaces. */
  securityGroupIds: string[];
  /** Private DNS names. "all": the service's public name leads to the endpoint for the whole VPC. "inbound-only": only for queries through an inbound Resolver endpoint. Absent: off. */
  privateDns?: "all" | "inbound-only";
}
export type VpcEndpoint = GatewayEndpoint | InterfaceEndpoint;
export const interfaceEndpoints = (t: AwsTopology): InterfaceEndpoint[] => t.vpcEndpoints.filter((e) => e.type === "interface");
export const gatewayEndpoints = (t: AwsTopology): GatewayEndpoint[] => t.vpcEndpoints.filter((e) => e.type === "gateway");

/** An S3 general purpose bucket. Its id is its name. It's in the Region, and in no VPC. */
export interface Bucket extends Resource {
  /** Keys of its objects, such as "images/logo.png". Simulated: they have no content. Absent: none. */
  objects?: string[];
  /** The CloudFront distributions its bucket policy lets read objects, by id. They may have been deleted since. Absent: there's no bucket policy. */
  readableBy?: string[];
}

export type OperatingSystem = "Amazon Linux" | "Ubuntu" | "Windows";
/** A port something on the instance answers on. Simulated: AWS knows nothing about it. */
export interface ListeningPort { protocol: "tcp" | "udp"; port: number }

/** An instance's primary network interface. It comes and goes with the instance; secondary ones aren't simulated. */
export interface NetworkInterface {
  id: string;
  /** Kept until the instance is terminated, also while it's stopped. */
  privateIp: string;
  /** One to five of the VPC's groups. */
  securityGroupIds: string[];
  /** Whether AWS gives it a public address of its own when it launches, starts, or loses its Elastic IP address. */
  autoAssignPublicIp: boolean;
  /** The auto-assigned public address. None while the instance is stopped or has an Elastic IP address. See `publicIpOf`. */
  autoPublicIp?: string;
  /** The auto-assigned address it had before, which it can't get back. */
  lastPublicIp?: string;
}

export interface Instance extends Resource {
  subnetId: string;
  /** The states in between (pending, stopping, shutting-down) are skipped. A terminated instance is gone at once. */
  state: "running" | "stopped";
  os: OperatingSystem;
  networkInterface: NetworkInterface;
  listening: ListeningPort[];
  /** DNS software on it, such as an on-premises DNS server: the domain it answers for, and the addresses it knows there. Simulated: AWS knows nothing about it. */
  dnsServer?: { domain: string; records: { name: string; address: string }[] };
  /** What its web server answers with, by path. A path that isn't here gets 200. Simulated too. */
  webPaths?: { path: string; status: number }[];
}

/** A public address allocated to the account. Its id is its allocation ID. */
export interface ElasticIp extends Resource {
  publicIp: string;
  /** The instance whose primary network interface it's associated with. */
  instanceId?: string;
  /** The zonal NAT gateway it belongs to. Never set together with `instanceId`. */
  natGatewayId?: string;
  /** The Network Load Balancer that has it on one of its nodes (the one with this `publicIp`). Never set together with the other two. */
  loadBalancerId?: string;
}

/** Route 53 VPC Resolver's way into a VPC's DNS (inbound), or out of it to other DNS servers (outbound). Rules: resolver.ts. */
export interface ResolverEndpoint extends Resource {
  /** A friendly name, which isn't the `Name` tag. */
  name?: string;
  /** As in the API. Delegation endpoints aren't simulated. */
  direction: "INBOUND" | "OUTBOUND";
  vpcId: string;
  securityGroupIds: string[];
  /** Two or more, each with an address that never changes. Two may share a subnet. */
  interfaces: { subnetId: string; id: string; privateIp: string }[];
}

/** What a VPC's Resolver does with a domain and all names below it: forward the queries, or answer them itself although a broader rule forwards them. */
export interface ResolverRule extends Resource {
  name?: string;
  /** In lower case, without a final dot. "." is for every name. */
  domain: string;
  type: "FORWARD" | "SYSTEM";
  /** Forward rules only. The endpoint may have been deleted since, if no VPC uses the rule. */
  resolverEndpointId?: string;
  targets: { ip: string; port: number }[];
  /** The VPCs associated with it. */
  vpcIds: string[];
}

/** How a load balancer checks its targets. PacketWalk settles the result at once: the times and thresholds are only kept and exported. */
export interface HealthCheck {
  /** "TCP" only looks whether something accepts a connection: then `path` and `matcher` don't count. Absent means HTTP. */
  protocol?: "TCP" | "HTTP";
  /** With its query, if any. */
  path: string;
  /** Another port than the one that gets the traffic. */
  port?: number;
  /** "Success codes", such as "200,202" or "200-299". */
  matcher: string;
  interval: number;
  timeout: number;
  healthyThreshold: number;
  unhealthyThreshold: number;
}

/** What a Network Load Balancer forwards. TLS and QUIC aren't simulated. */
export type NetworkProtocol = "TCP" | "UDP" | "TCP_UDP";

/** Where a load balancer sends requests. Rules: loadBalancers.ts. Its id is the last part of its ARN. */
export interface TargetGroup extends Resource {
  name: string;
  vpcId: string;
  targetType: "instance" | "ip";
  /** HTTP is for Application Load Balancers, the others are for Network Load Balancers. */
  protocol: "HTTP" | NetworkProtocol;
  port: number;
  healthCheck: HealthCheck;
  /** `load_balancing.cross_zone.enabled`. Absent: as the load balancer has it. */
  crossZone?: boolean;
  /** `preserve_client_ip.enabled`, for Network Load Balancers. Absent: the default, which depends on the group (see `preservesClientIp`). */
  preserveClientIp?: boolean;
  /** `id`: an instance's id, which stays when the instance is terminated, or an address. The same one can be there on several ports. */
  targets: { id: string; port: number }[];
}

export type ListenerAction = { type: "forward"; targetGroupId: string } | { type: "fixed-response"; statusCode: string; contentType: string; messageBody: string };
/** One of the values has to match the header's value. */
export interface HeaderCondition { name: string; values: string[] }
/** A rule needs a condition: hosts, paths or headers. A pattern of each kind has to match, and every header condition. */
export interface ListenerRule { id: string; priority: number; hosts: string[]; paths: string[]; headers?: HeaderCondition[]; action: ListenerAction }
/** A Network Load Balancer's listener has no rules, and its default action always forwards. */
export interface Listener { id: string; protocol: TargetGroup["protocol"]; port: number; defaultAction: ListenerAction; rules: ListenerRule[] }

/** An Application or a Network Load Balancer. Its id is the last part of its ARN. */
export interface LoadBalancer extends Resource {
  name: string;
  type: "application" | "network";
  scheme: "internet-facing" | "internal";
  vpcId: string;
  /** Its nodes: one in each enabled Availability Zone, with a public address too when it's internet-facing. */
  interfaces: { subnetId: string; id: string; privateIp: string; publicIp?: string }[];
  /** A Network Load Balancer may have none, and then never gets any. */
  securityGroupIds: string[];
  listeners: Listener[];
  /** `load_balancing.cross_zone.enabled` of a Network Load Balancer. Absent means off, its default. For an Application Load Balancer it's always on. */
  crossZone?: boolean;
  /** The web ACL that protects it. Application Load Balancers only, and at most one. */
  webAclId?: string;
}

/** What a web ACL or IP set is for: load balancers in this Region, or CloudFront distributions, and then it's in us-east-1. */
export type WafScope = "regional" | "cloudfront";
/** Addresses for the rules of web ACLs. Rules: waf.ts. */
export interface IpSet extends Resource {
  /** Absent means regional. Can't be changed. */
  scope?: WafScope;
  /** Can't be changed. */
  name: string;
  /** CIDR blocks, IPv4 only here. May be empty. */
  addresses: string[];
}

/** The part of a request that a statement looks at. Headers, cookies and the body as JSON have more choices on AWS. */
export type WafComponent = { type: "uri-path" | "query-string" | "all-query-arguments" | "method" | "body" } | { type: "single-header" | "single-query-argument"; name: string };
export type WafTransformation = "URL_DECODE" | "COMPRESS_WHITE_SPACE" | "LOWERCASE";
export type WafStringMatch = "EXACTLY" | "STARTS_WITH" | "ENDS_WITH" | "CONTAINS" | "CONTAINS_WORD";
interface WafInspection { component: WafComponent; /** In the order they're applied. */ transformations: WafTransformation[] }
/** `negated` is a NOT statement around it. */
export type WafStatement = { negated?: boolean } & (
  | { type: "ip-set"; ipSetId: string }
  | ({ type: "string"; match: WafStringMatch; search: string } & WafInspection)
  | ({ type: "sql-injection" | "cross-site-scripting" } & WafInspection)
);
/** What a rule does with a request that matches. CAPTCHA, Challenge and Monetize aren't simulated. */
export type WafAction = "allow" | "block" | "count";
export type ManagedRuleGroupName = "AWSManagedRulesCommonRuleSet" | "AWSManagedRulesSQLiRuleSet";
interface WafRuleBase { name: string; priority: number }
/** A rule of your own. With more than one statement, all have to match (an AND statement). */
export interface WafOwnRule extends WafRuleBase { type: "own"; statements: WafStatement[]; action: WafAction }
/** A managed rule group, whose rules have actions of their own. */
export interface WafManagedRule extends WafRuleBase {
  type: "managed";
  group: ManagedRuleGroupName;
  /** The group's result only counts (`OverrideAction`). */
  overrideToCount?: boolean;
  /** Another action for some of the group's rules (`RuleActionOverrides`), by rule name. */
  ruleActions: Record<string, WafAction>;
}
export type WafRule = WafOwnRule | WafManagedRule;

/** A web ACL, which the console also calls a protection pack. Which load balancers and distributions have it is on those. */
export interface WebAcl extends Resource {
  /** Absent means regional. Can't be changed. */
  scope?: WafScope;
  /** Can't be changed. */
  name: string;
  /** For requests that no rule allows or blocks. */
  defaultAction: "allow" | "block";
  rules: WafRule[];
}

export interface CustomHeader { name: string; value: string }
/** Where a distribution gets what it serves. Which kind it is goes by `type`; `domainName` leads there, and stays when what it named is deleted. Rules: cloudfront.ts. */
export type DistributionOrigin = {
  /** Unique in the distribution. Behaviors name it. */
  id: string;
  domainName: string;
  /** Put in front of the path of every request: starts with a slash, and doesn't end with one. */
  path?: string;
} & (
  /** `customHeaders`: what CloudFront adds to every request. */
  | { type: "load-balancer"; protocol: "http-only" | "https-only" | "match-viewer"; httpPort: number; httpsPort: number; customHeaders?: CustomHeader[] }
  /** `accessControl`: CloudFront signs its requests (origin access control). */
  | { type: "bucket"; accessControl: boolean }
);
/** What CloudFront does with the requests a behavior is for. Caching isn't simulated. */
export interface CacheBehavior {
  originId: string;
  viewerProtocol: "allow-all" | "redirect-to-https" | "https-only";
  /** "read": GET and HEAD. "read-options": OPTIONS too. "all": also PUT, POST, PATCH and DELETE. */
  methods: "read" | "read-options" | "all";
  /** The managed origin request policy. Absent: none, so the origin gets no query string, cookies or headers of the viewer's. */
  originRequestPolicy?: "AllViewer" | "AllViewerExceptHostHeader";
}
/** A CloudFront distribution. CloudFront is a global service, so it belongs to no Region. */
export interface Distribution extends Resource {
  /** "d111111abcdef8.cloudfront.net". */
  domainName: string;
  comment?: string;
  enabled: boolean;
  defaultRootObject?: string;
  origins: DistributionOrigin[];
  /** For requests that no other behavior matches. */
  defaultBehavior: CacheBehavior;
  /** In the order they're compared. */
  behaviors: (CacheBehavior & { pathPattern: string })[];
  /** The web ACL that protects it, of scope "cloudfront". At most one. */
  webAclId?: string;
}

/** What a stateless rule does with a packet, and a policy with one that no stateless rule matches: let it go, drop it, or hand it to the stateful rules. */
export type StatelessAction = "pass" | "drop" | "forward";
export type StatefulAction = "PASS" | "DROP" | "REJECT" | "ALERT";
/** One port or a range, as "443" or "1024:65535". */
export type PortRange = string;
/** An empty list matches anything. Ports are for TCP and UDP only. */
export interface StatelessRule { priority: number; protocols: ("tcp" | "udp" | "icmp")[]; sources: Cidr[]; destinations: Cidr[]; sourcePorts: PortRange[]; destinationPorts: PortRange[]; action: StatelessAction }
/** A standard stateful rule. `sid` is its signature id. "FORWARD" is for packets from the source to the destination, "ANY" for both ways. */
export interface StatefulRule { sid: number; action: StatefulAction; protocol: "IP" | "TCP" | "UDP" | "ICMP"; source: Cidr | "ANY"; sourcePort: PortRange | "ANY"; direction: "FORWARD" | "ANY"; destination: Cidr | "ANY"; destinationPort: PortRange | "ANY" }
/** How stateful rules are evaluated: by their action (pass, drop, reject, alert), or in the order they're written. */
export type FirewallRuleOrder = "DEFAULT_ACTION_ORDER" | "STRICT_ORDER";
/** What a domain list looks at: the Host header of HTTP, or the server name (SNI) at the start of TLS. */
export type DomainTargetType = "HTTP_HOST" | "TLS_SNI";
/** The rules of a domain list rule group. ".example.com" also stands for every name under it. */
export interface DomainList {
  action: "ALLOWLIST" | "DENYLIST" | "REJECTLIST" | "ALERTLIST";
  protocols: DomainTargetType[];
  domains: string[];
  /** The rule group's own HOME_NET. Absent: the firewall policy's. */
  homeNet?: Cidr[];
}
interface FirewallRuleGroupBase extends Resource {
  /** Can't be changed, and neither can the capacity. */
  name: string;
  capacity: number;
}
/** Rules for firewall policies of AWS Network Firewall. Rules: networkFirewall.ts. */
export type FirewallRuleGroup = FirewallRuleGroupBase & ({ type: "STATELESS"; rules: StatelessRule[] } | { type: "STATEFUL"; ruleOrder: FirewallRuleOrder; rules: StatefulRule[]; /** Makes it a domain list rule group, which has no `rules`. */ domainList?: DomainList });
/** A firewall policy, of the kind the console calls Classic. */
export interface FirewallPolicy extends Resource {
  /** Can't be changed, and neither can the rule order. */
  name: string;
  statelessDefaultAction: StatelessAction;
  /** Lowest priority number first. */
  statelessGroups: { id: string; priority: number }[];
  ruleOrder: FirewallRuleOrder;
  /** Strict order only: what happens to a packet that no stateful rule matches. Absent: it passes. */
  statefulDefaultAction?: "drop_strict" | "drop_established";
  /** The policy's HOME_NET. Absent: the CIDR block of the firewall's own VPC. EXTERNAL_NET is always everything else. */
  homeNet?: Cidr[];
  /** The priority counts in strict order only. */
  statefulGroups: { id: string; priority: number }[];
}
/** A firewall in one VPC. It filters what route tables send to its endpoints. */
export interface NetworkFirewall extends Resource {
  /** Can't be changed. */
  name: string;
  vpcId: string;
  policyId: string;
  /** One subnet per Availability Zone, each with the endpoint AWS makes in it. `id` is the endpoint's network interface. */
  interfaces: { subnetId: string; id: string; privateIp: string; endpointId: string }[];
  deleteProtection: boolean;
  subnetChangeProtection: boolean;
  policyChangeProtection: boolean;
}

export type Direction = "inbound" | "outbound";

/** An IAM user. IAM is a global service, so users and policies belong to the account, not to a Region. Rules: iam.ts. Its id is the unique ID AWS gives it, which starts with AIDA. */
export interface IamUser extends Resource {
  /** Unique in the account, whatever the case. */
  name: string;
  /** The managed policies attached to it, AWS's and the account's own. Inline policies aren't simulated. */
  policyArns: string[];
}
/** A customer managed policy. Its id starts with ANPA. */
export interface IamPolicy extends Resource {
  /** Can't be changed, and neither can the description. */
  name: string;
  description?: string;
  /** Up to five, oldest first. `document` is the JSON as it was typed. */
  versions: { id: number; document: string }[];
  /** The version in effect. */
  defaultVersion: number;
}

/** An IAM role: permissions that a user or another role can take on for a while. Rules: iamRoles.ts. Its id starts with AROA. */
export interface IamRole extends Resource {
  /** Can't be changed. */
  name: string;
  description?: string;
  /** Who may assume it, as JSON. The ARNs of users and roles are kept as their unique IDs, as IAM does: `trustPolicyText` turns them back. */
  trustPolicy: string;
  /** The managed policies attached to it: what it may do. */
  policyArns: string[];
}

/** An account of the organization. The management account is the first of them. */
export interface OrganizationAccount {
  /** The account number. */
  id: string;
  name: string;
  email: string;
  /** The root or the OU it's in. */
  parentId: string;
  /** For the 90 days after it's closed. */
  closed?: boolean;
}
export interface OrganizationalUnit { id: string; name: string; parentId: string }
/** A service control policy of the organization's own. FullAWSAccess is AWS's: see `FULL_AWS_ACCESS`. */
export interface ServiceControlPolicy { id: string; name: string; description?: string; document: string }
/** An organization of AWS Organizations, with all features. Rules: organizations.ts. */
export interface Organization {
  id: string;
  rootId: string;
  /** Whether service control policies are enabled in the root. */
  scpsEnabled: boolean;
  accounts: OrganizationAccount[];
  units: OrganizationalUnit[];
  policies: ServiceControlPolicy[];
  /** Which policy is attached to which root, OU or account, in the order it was done. */
  attachments: { policyId: string; targetId: string }[];
  /** "Enable sharing with AWS Organizations" in AWS RAM. */
  ramSharing?: true;
}

/** A resource of a stack. */
export interface StackResource {
  /** Its name in the template. */
  logicalId: string;
  /** "AWS::EC2::VPC". */
  type: string;
  /** What `Ref` gives. */
  physicalId: string;
  /** Its id here. Absent for what isn't a resource of its own in PacketWalk, such as a route or an association. */
  id?: string;
  /** Its properties as they were when it was made, with the functions worked out. */
  properties: Record<string, unknown>;
  /** What `Fn::GetAtt` gives, by attribute. Absent on one that was made before PacketWalk had updates. */
  attributes?: Record<string, string | string[]>;
  /** The logical ids of what it refers to or depends on: those are deleted after it. */
  needs: string[];
  /** Absent: Delete. */
  deletionPolicy?: "Retain" | "RetainExceptOnCreate";
  status: "CREATE_COMPLETE" | "CREATE_FAILED" | "UPDATE_COMPLETE" | "DELETE_COMPLETE" | "DELETE_FAILED" | "DELETE_SKIPPED";
  reason?: string;
}
/** One reason why a change set changes a resource: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_ResourceChangeDetail.html and API_ResourceTargetDefinition.html, same reference. */
export interface ChangeDetail {
  target: { attribute: "Properties" | "Tags" | "Metadata"; /** The property, only when `attribute` is Properties. */ name?: string; requiresRecreation: "Never" | "Conditionally" | "Always"; /** As JSON. Absent: there's none, or for `after`, it can't be known yet. */ before?: string; after?: string };
  evaluation: "Static" | "Dynamic";
  changeSource: "DirectModification" | "ParameterReference" | "ResourceReference" | "ResourceAttribute";
  /** The parameter, the resource, or the resource and its attribute. */
  causingEntity?: string;
}
/** What a change set does to one resource: https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_ResourceChange.html */
export interface ResourceChange {
  action: "Add" | "Modify" | "Remove";
  logicalId: string;
  type: string;
  physicalId?: string;
  /** Only for Modify. */
  replacement?: "True" | "False" | "Conditional";
  scope: ("Properties" | "Tags" | "Metadata")[];
  details: ChangeDetail[];
  policyAction?: "Delete" | "Retain" | "ReplaceAndDelete" | "ReplaceAndRetain";
}
/** Rules: changeSets.ts. */
export interface ChangeSet {
  id: string;
  name: string;
  description?: string;
  /** FAILED: there was nothing to change. */
  status: "CREATE_COMPLETE" | "FAILED";
  reason?: string;
  executionStatus: "AVAILABLE" | "UNAVAILABLE";
  template: string;
  parameters: Record<string, string>;
  /** The service role for when it's executed, and for the stack from then on. */
  roleArn?: string;
  changes: ResourceChange[];
}
/** API_PropertyDifference.html, same reference. The values are JSON. Absent: there's none, or PacketWalk can't write it as a property (then the resource's page has it). */
export interface PropertyDifference { path: string; type: "ADD" | "REMOVE" | "NOT_EQUAL"; expected?: string; actual?: string }
/** API_StackResourceDrift.html, same reference. NOT_CHECKED: its type doesn't support drift detection, or nobody has checked it yet. */
export interface ResourceDrift { status: "IN_SYNC" | "MODIFIED" | "DELETED" | "NOT_CHECKED" | "UNKNOWN"; reason?: string; /** Only when it's MODIFIED. */ differences: PropertyDifference[] }
/** The last result of drift detection, by logical id. Rules: drift.ts. */
export interface StackDrift { status: "DRIFTED" | "IN_SYNC" | "NOT_CHECKED" | "UNKNOWN"; resources: Record<string, ResourceDrift> }
/** What happened, oldest first. Without a time: PacketWalk does everything at once. */
export interface StackEvent { logicalId: string; type: string; physicalId?: string; status: string; reason?: string }
/** A CloudFormation stack. Its id is the last part of its stack ID, which is an ARN. The states that it only passes through are in its events. Rules: stacks.ts. */
export interface CfnStack extends Resource {
  /** Unique among the stacks that aren't deleted. Can't be changed. */
  name: string;
  description?: string;
  /** The YAML as it was typed. */
  template: string;
  /** `noEcho`: not to be shown. */
  parameters: { key: string; value: string; noEcho?: true }[];
  outputs: { key: string; value: string; description?: string; exportName?: string }[];
  /** REVIEW_IN_PROGRESS: it only has a change set, and no template or resources until that's executed. */
  status: "REVIEW_IN_PROGRESS" | "CREATE_COMPLETE" | "CREATE_FAILED" | "ROLLBACK_COMPLETE" | "ROLLBACK_FAILED" | "UPDATE_COMPLETE" | "UPDATE_ROLLBACK_COMPLETE" | "DELETE_FAILED" | "DELETE_COMPLETE";
  reason?: string;
  /** In the order they were made. */
  resources: StackResource[];
  events: StackEvent[];
  terminationProtection?: true;
  /** The ARN of its service role. Absent: whoever makes a change needs the permissions. */
  roleArn?: string;
  /** Absent: none. */
  changeSets?: ChangeSet[];
  /** Absent: nobody has looked since it was made or updated. */
  drift?: StackDrift;
  /** What PacketWalk left out, or what may go differently on AWS. */
  notes: string[];
}

/** A file of a repository, or of what a pipeline took from it. */
export interface RepositoryFile { path: string; content: string }
/** The id is 40 hexadecimal digits. */
export interface RepositoryCommit { id: string; message: string; author: string; /** What it added, changed or deleted. */ path: string }
/** An AWS CodeCommit repository with one branch, `main`. Rules: codeCommit.ts. */
export interface Repository extends Resource {
  name: string;
  description?: string;
  /** As they are after the newest commit. */
  files: RepositoryFile[];
  /** Newest first. */
  commits: RepositoryCommit[];
}

/** What an action of a pipeline does. Actions with the same `runOrder` run side by side. */
export type PipelineAction = { name: string; runOrder: number } & (
  | { kind: "source"; repositoryName: string }
  /** CHANGE_SET_REPLACE. */
  | { kind: "change-set"; stackName: string; changeSetName: string; /** The template's path in the repository. */ templatePath: string; /** A template configuration file. */ configurationPath?: string; roleArn: string; /** CAPABILITY_NAMED_IAM. */ acknowledgeIam?: true }
  /** `comments`: for the reviewer. */
  | { kind: "approval"; comments?: string }
  /** CHANGE_SET_EXECUTE. */
  | { kind: "execute"; stackName: string; changeSetName: string }
);
export interface PipelineStage { name: string; actions: PipelineAction[] }
/** `by`: who answered an approval. An approval that waits has a token. */
export interface ActionRun { name: string; status: "InProgress" | "Succeeded" | "Failed" | "Abandoned"; summary?: string; by?: string; token?: string }
export interface StageRun { name: string; status: "InProgress" | "Succeeded" | "Failed" | "Stopped"; actions: ActionRun[] }
export interface PipelineExecution {
  id: string;
  status: "InProgress" | "Stopped" | "Succeeded" | "Superseded" | "Failed";
  trigger: { type: "CreatePipeline" | "StartPipelineExecution" | "CloudWatchEvent"; detail: string };
  /** The version of the pipeline it runs. */
  version: number;
  /** What the source action took, once it did. */
  commit?: RepositoryCommit;
  files?: RepositoryFile[];
  /** The stages it has entered. */
  stages: StageRun[];
  /** Why it was stopped, or failed outside an action. */
  reason?: string;
}
/** An AWS CodePipeline pipeline in the mode SUPERSEDED. Rules: codePipeline.ts. */
export interface Pipeline extends Resource {
  /** Can't be changed. */
  name: string;
  /** Its service role. */
  roleArn: string;
  /** One more after each edit. */
  version: number;
  /** The name of the bucket for its artifacts, when a template gave one. The export picks one for a pipeline without it. Nothing is stored in it here. */
  artifactBucket?: string;
  stages: PipelineStage[];
  /** Newest first. */
  executions: PipelineExecution[];
}

/** Everything in the simulated AWS account, or in all accounts of its organization. */
export interface AwsTopology {
  region: string;
  vpcs: Vpc[];
  subnets: Subnet[];
  routeTables: RouteTable[];
  securityGroups: SecurityGroup[];
  networkAcls: NetworkAcl[];
  prefixLists: PrefixList[];
  dhcpOptions: DhcpOptions[];
  hostedZones: HostedZone[];
  internetGateways: InternetGateway[];
  natGateways: NatGateway[];
  peeringConnections: VpcPeeringConnection[];
  transitGateways: TransitGateway[];
  transitGatewayAttachments: TransitGatewayAttachment[];
  transitGatewayVpnAttachments: TransitGatewayVpnAttachment[];
  transitGatewayDxAttachments: TransitGatewayDxAttachment[];
  transitGatewayRouteTables: TransitGatewayRouteTable[];
  resourceShares: ResourceShare[];
  customerGateways: CustomerGateway[];
  vpnGateways: VpnGateway[];
  vpnConnections: VpnConnection[];
  dxConnections: DxConnection[];
  virtualInterfaces: VirtualInterface[];
  dxGateways: DxGateway[];
  instances: Instance[];
  elasticIps: ElasticIp[];
  vpcEndpoints: VpcEndpoint[];
  buckets: Bucket[];
  resolverEndpoints: ResolverEndpoint[];
  resolverRules: ResolverRule[];
  loadBalancers: LoadBalancer[];
  targetGroups: TargetGroup[];
  webAcls: WebAcl[];
  ipSets: IpSet[];
  distributions: Distribution[];
  networkFirewalls: NetworkFirewall[];
  firewallPolicies: FirewallPolicy[];
  firewallRuleGroups: FirewallRuleGroup[];
  iamUsers: IamUser[];
  iamPolicies: IamPolicy[];
  iamRoles: IamRole[];
  stacks: CfnStack[];
  repositories: Repository[];
  pipelines: Pipeline[];
  /** The IAM user who makes the changes, by id. Absent: the account's root user. */
  signedInAs?: string;
  /** The role that user has switched to, by id. Its permissions count instead of the user's. */
  assumedRole?: string;
  organization?: Organization;
  /** Only while a service works with a role, never saved: see serviceRoles.ts. */
  acting?: { roleId: string; session: string };
  /** Only in what `accountView` makes, never saved: the network it's a part of. */
  whole?: AwsTopology;
}

export const emptyTopology = (): AwsTopology => ({ region: REGION.code, vpcs: [], subnets: [], routeTables: [], securityGroups: [], networkAcls: [], prefixLists: [], dhcpOptions: [], hostedZones: [], internetGateways: [], natGateways: [], peeringConnections: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayVpnAttachments: [], transitGatewayDxAttachments: [], transitGatewayRouteTables: [], resourceShares: [], customerGateways: [], vpnGateways: [], vpnConnections: [], dxConnections: [], virtualInterfaces: [], dxGateways: [], instances: [], elasticIps: [], vpcEndpoints: [], buckets: [], resolverEndpoints: [], resolverRules: [], loadBalancers: [], targetGroups: [], webAcls: [], ipSets: [], distributions: [], networkFirewalls: [], firewallPolicies: [], firewallRuleGroups: [], iamUsers: [], iamPolicies: [], iamRoles: [], stacks: [], repositories: [], pipelines: [] });

/**
 * Fill in what a save from an older version lacks. Everything already in it is kept.
 * VPCs saved before step 1.2 have no default security group or network ACL. Theirs get ids made from the VPC's, so they stay the same
 * each time the save is read.
 */
export function normaliseTopology(saved: Partial<AwsTopology>): AwsTopology {
  const t = { ...emptyTopology(), ...saved };
  const idFrom = (prefix: string, v: Vpc) => v.id.replace(/^vpc/, prefix);
  const bareAcl = t.vpcs.filter((v) => !v.defaultNetworkAclId);
  const bareGroup = t.vpcs.filter((v) => !t.securityGroups.some((g) => g.vpcId === v.id && g.name === "default"));
  if (!bareAcl.length && !bareGroup.length) return t;
  return {
    ...t,
    vpcs: t.vpcs.map((v) => (v.defaultNetworkAclId ? v : { ...v, defaultNetworkAclId: idFrom("acl", v) })),
    networkAcls: [...t.networkAcls, ...bareAcl.map((v) => newDefaultNetworkAcl(v.id, idFrom("acl", v)))],
    securityGroups: [...t.securityGroups, ...bareGroup.map((v) => newDefaultSecurityGroup(v.id, idFrom("sg", v), [`${idFrom("sgr", v).slice(0, -1)}1`, `${idFrom("sgr", v).slice(0, -1)}2`]))],
  };
}

/** The `Name` tag's value, or "" when there is none. */
export const nameOf = (r: Resource): string => r.tags.find((g) => g.key === "Name")?.value ?? "";

/** The name to show: the one a security group or prefix list was created with, or else the `Name` tag. "" when there's neither. */
export const shownName = (r: Resource & { name?: string }): string => r.name || nameOf(r);

/** "web (subnet-0a1b...)", or just the id. */
export const labelOf = (r: Resource & { name?: string }): string => (shownName(r) ? `${shownName(r)} (${r.id})` : r.id);

/** A new id in the form AWS uses, such as vpc-010e1791024eb0af9: https://docs.aws.amazon.com/cli/latest/reference/ec2/create-vpc.html */
export const newId = (prefix: "vpc" | "subnet" | "rtb" | "sg" | "sgr" | "acl" | "pl" | "dopt" | "igw" | "nat" | "pcx" | "tgw" | "tgw-attach" | "tgw-rtb" | "cgw" | "vgw" | "vpn" | "host" | "vpce" | "rslvr-in" | "rslvr-out" | "rslvr-rr" | "i" | "eni" | "eipalloc"): string =>
  `${prefix}-0${Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;
