// Topology model. Field names follow Azure's where practical so click-ops, IaC and the
// engine all speak the same language. Everything is plain JSON so it can be saved and shared.

import type { Cidr } from "../shared/ip";
export type { Cidr };
export type Protocol = "Tcp" | "Udp" | "Icmp";
export type NsgProtocol = Protocol | "*";
export type Direction = "Inbound" | "Outbound";
export type Access = "Allow" | "Deny";

export interface Subnet {
  id: string;
  name: string;
  prefix: Cidr;
  nsgId?: string;
  routeTableId?: string;
  /** NAT gateway for outbound internet (one per subnet; see natGateway.ts). */
  natGatewayId?: string;
  /** Azure's "default outbound access". New VNets default to private subnets (false). */
  defaultOutboundAccess?: boolean;
  /**
   * Network policies for private endpoints in this subnet. Learn (disable-private-endpoint-network-policy):
   * disabled by default, so NSGs and route-table overrides don't apply to private endpoints until enabled.
   */
  privateEndpointNetworkPolicies?: PrivateEndpointNetworkPolicies;
  /**
   * Subnet delegations (delegations[].properties.serviceName), e.g. "Microsoft.Network/dnsResolvers".
   * A delegated subnet is reserved for that service.
   */
  delegations?: string[];
}

export type PrivateEndpointNetworkPolicies = "Disabled" | "Enabled" | "NetworkSecurityGroupEnabled" | "RouteTableEnabled";

export interface VNet {
  /** Azure tags and region (policy.ts). Absent = no tags, the lab region. */
  tags?: Record<string, string>;
  location?: string;
  /** Placement (governance slice 3). Absent = the lab subscription / rg-packetwalk. */
  subscriptionId?: string;
  resourceGroup?: string;
  id: string;
  name: string;
  addressSpaces: Cidr[];
  subnets: Subnet[];
  /**
   * DNS servers (dhcpOptions.dnsServers). Empty or absent means Azure-provided DNS. Learn
   * (virtual-networks-name-resolution-for-vms-and-role-instances): with custom servers, VMs
   * query them instead, and private DNS zones linked to this VNet aren't queried automatically.
   */
  dnsServers?: string[];
}

/** One side of a peering. Azure needs a link in each direction before traffic flows. */
export interface PeeringLink {
  id: string;
  name: string;
  localVnetId: string;
  remoteVnetId: string;
  allowVirtualNetworkAccess?: boolean; // default true
  allowForwardedTraffic?: boolean; // default false
  /**
   * "Allow gateway or route server in <local> to forward traffic to the peered virtual network"
   * (allowGatewayTransit). Learn (virtual-network-manage-peering): "In order for this option to be
   * enabled, '<local>' must contain a gateway or route server." Default false.
   */
  allowGatewayTransit?: boolean;
  /**
   * "Enable <local> to use the peered virtual networks' remote gateway or route server"
   * (useRemoteGateways). Learn: only if the peered VNet has a gateway or route server and allows
   * gateway transit; "can be enabled in only one of '<local>'s' peerings". Default false.
   */
  useRemoteGateways?: boolean;
}

export interface NsgRule {
  name: string;
  priority: number;
  direction: Direction;
  access: Access;
  protocol: NsgProtocol;
  /** CIDR, IP, "*" or a service tag: VirtualNetwork, Internet, AzureLoadBalancer, AzurePlatformDNS. */
  source: string;
  sourcePorts?: string;
  destination: string;
  /** "*", "443", "80,443" or "1000-2000". */
  destinationPorts: string;
}

export interface Nsg {
  id: string;
  name: string;
  /** Placement (governance slice 3). Absent = the lab subscription / rg-packetwalk. */
  subscriptionId?: string;
  resourceGroup?: string;
  rules: NsgRule[];
}

export type NextHopType = "VirtualAppliance" | "VirtualNetworkGateway" | "Internet" | "None" | "VnetLocal";

export interface Route {
  name: string;
  prefix: Cidr;
  nextHopType: NextHopType;
  nextHopIp?: string;
}

export interface RouteTable {
  id: string;
  name: string;
  /** Placement (governance slice 3). Absent = the lab subscription / rg-packetwalk. */
  subscriptionId?: string;
  resourceGroup?: string;
  routes: Route[];
  /** "Propagate gateway routes" off. Kept for when gateways arrive. */
  disableBgpRoutePropagation?: boolean;
}

export interface Listener {
  protocol: Exclude<Protocol, "Icmp">;
  port: number;
  /** Optional text returned to curl. */
  body?: string;
}

/** A lightweight test machine: one NIC, an IP and the ports it answers on. */
export interface Vm {
  /** Azure tags and region (policy.ts). Absent = no tags, the lab region. */
  tags?: Record<string, string>;
  location?: string;
  /** Placement (governance slice 3). Absent = the lab subscription / rg-packetwalk. */
  subscriptionId?: string;
  resourceGroup?: string;
  id: string;
  name: string;
  os?: "Windows" | "Linux";
  subnetId: string;
  /** Static IP; left empty, the engine assigns the next free address like Azure's dynamic allocation. */
  privateIp?: string;
  nicNsgId?: string;
  /**
   * NIC DNS servers (dnsSettings.dnsServers). Empty or absent means "Inherit from virtual network".
   * Learn (virtual-network-network-interface, "Change DNS servers"): a custom setting "is assigned
   * only to this NIC and overrides any DNS setting for the virtual network the NIC is assigned to".
   */
  nicDnsServers?: string[];
  /** Lets the NIC forward traffic not addressed to it, so the VM can act as an appliance (NVA). */
  ipForwarding?: boolean;
  listeners?: Listener[];
  /** OS firewall blocks ICMP echo. */
  blocksIcmp?: boolean;
  /** The machine runs a DNS server (for example Windows DNS or BIND) that VNets can use as a custom DNS server. */
  dnsServer?: DnsServerRole;
  /** The machine runs a BGP router (for example FRR on an NVA) that can peer with Azure Route Server. */
  bgp?: BgpSpeaker;
}

/**
 * In-guest BGP router config, as in Learn's FRR example (peer-route-server-with-virtual-appliance):
 * `router bgp 65001`, `neighbor 10.0.1.4 remote-as 65515`, `network 172.16.1.0/24`.
 */
export interface BgpSpeaker {
  /** The router's own ASN (`router bgp <asn>`). */
  asn: number;
  /** `neighbor <ip> remote-as <asn>` lines. */
  neighbors: { ip: string; remoteAsn: number }[];
  /** Prefixes the router advertises (`network <prefix>`). */
  networks: BgpNetwork[];
}

export interface BgpNetwork {
  prefix: Cidr;
  /** BGP next hop. Absent = the router itself. Learn (route-injection-in-spokes): the NVA, a load balancer in front of it, or another NVA in the same VNet. */
  nextHop?: string;
  /** ASNs after the router's own in the AS path (prepends, or the ASNs of where the route came from). */
  asPath?: number[];
}

/**
 * A DNS server role on a VM. Queries matching a conditional forwarder go to its servers; others
 * go to the forwarders; with no forwarders the server resolves from the internet's root hints.
 * Learn (private-dns-privatednszone): a VM DNS server must forward to 168.63.129.16 for
 * private zones to resolve, and the zone must be linked to the DNS server's VNet.
 */
export interface DnsServerRole {
  forwarders?: string[];
  conditionalForwarders?: { domain: string; servers: string[] }[];
}

// ---- Azure Firewall (Standard) with a Firewall Policy ----
// Learn: https://learn.microsoft.com/azure/firewall/policy-rule-sets
// Policy -> rule collection groups -> rule collections (one type each, one action) -> rules.

export type FwNetProtocol = "Tcp" | "Udp" | "Icmp" | "Any";

export interface FirewallNetworkRule {
  name: string;
  protocols: FwNetProtocol[];
  /** IPs, CIDRs or "*". */
  sourceAddresses: string[];
  destinationAddresses: string[];
  /** "*", "443" or "1000-2000". */
  destinationPorts: string[];
  /**
   * Destination FQDNs (destinationFqdns). The firewall resolves them with its own DNS settings and
   * matches the resulting IPs. Learn (azure-firewall dns-settings): FQDN filtering in network rules
   * needs DNS proxy, and clients should use the firewall as their DNS server.
   */
  destinationFqdns?: string[];
}

export interface FirewallApplicationRule {
  name: string;
  sourceAddresses: string[];
  protocols: { type: "Http" | "Https"; port: number }[];
  /** "www.example.com", "*.example.com" or "*". */
  targetFqdns: string[];
}

export interface FirewallNatRule {
  name: string;
  sourceAddresses: string[];
  protocols: ("Tcp" | "Udp")[];
  /** One of the firewall's public IPs. */
  destinationAddress: string;
  destinationPort: number;
  translatedAddress: string;
  translatedPort: number;
}

export type FirewallRuleCollection =
  | { kind: "Dnat"; name: string; priority: number; rules: FirewallNatRule[] }
  | { kind: "Network"; name: string; priority: number; action: Access; rules: FirewallNetworkRule[] }
  | { kind: "Application"; name: string; priority: number; action: Access; rules: FirewallApplicationRule[] };

export interface RuleCollectionGroup {
  name: string;
  priority: number;
  collections: FirewallRuleCollection[];
}

/**
 * Firewall Policy DNS settings (properties.dnsSettings). Learn (azure-firewall dns-settings):
 * by default the firewall uses Azure DNS; up to 15 custom servers; DNS proxy is off by default
 * and, when on, the firewall listens on port 53 and forwards queries to its DNS servers.
 */
export interface FirewallDnsSettings {
  /** Custom DNS servers. Empty or absent means Azure DNS (168.63.129.16). */
  servers?: string[];
  enableProxy?: boolean;
}

export interface FirewallPolicy {
  id: string;
  name: string;
  ruleCollectionGroups: RuleCollectionGroup[];
  /** Absent means Azure DNS with the proxy off, so older saves keep loading. */
  dnsSettings?: FirewallDnsSettings;
}

export interface Firewall {
  id: string;
  name: string;
  /** Must be the VNet's AzureFirewallSubnet. */
  subnetId: string;
  /** Left empty, the engine uses the subnet's first usable address (.4), as Azure does. */
  privateIp?: string;
  /** Standard SKU static public IP (simulated). */
  publicIp: string;
  policyId?: string;
}

// ---- Azure Private DNS ----
// Learn: https://learn.microsoft.com/azure/dns/private-dns-privatednszone
// A private DNS zone is global; it answers only for virtual networks linked to it.

export type DnsRecordType = "A" | "CNAME";

export interface DnsRecordSet {
  /** Relative name: "www", or "@" for the zone apex. */
  name: string;
  type: DnsRecordType;
  /** Seconds. The portal's default is 3600 (1 hour). */
  ttl?: number;
  /** A: IPv4 addresses (up to 20). CNAME: exactly one target name. */
  values: string[];
}

export interface PrivateDnsVnetLink {
  name: string;
  vnetId: string;
  /** Autoregistration: VMs in the linked VNet get A records automatically. */
  registrationEnabled?: boolean;
  /**
   * Learn (private-dns-fallback): "Enable fallback to internet". NxDomainRedirect makes the
   * resolver retry an NXDOMAIN from this Private Link zone with the public name. Only valid on
   * Private Link (privatelink.*) zones; absent means Default.
   */
  resolutionPolicy?: "Default" | "NxDomainRedirect";
}

export interface PrivateDnsZone {
  id: string;
  /** The zone's DNS name, e.g. contoso.internal. */
  name: string;
  records: DnsRecordSet[];
  links: PrivateDnsVnetLink[];
}

// ---- Storage accounts and private endpoints ----
// Learn: https://learn.microsoft.com/azure/storage/common/storage-private-endpoints

export interface StorageAccount {
  id: string;
  /** Globally unique, 3-24 lowercase letters and numbers; the blob endpoint is <name>.blob.core.windows.net. */
  name: string;
  /** Public network access. Default Enabled; Disabled leaves only private endpoints. */
  publicNetworkAccess?: "Enabled" | "Disabled";
}

export interface PrivateEndpoint {
  id: string;
  name: string;
  subnetId: string;
  /** The endpoint NIC's IP; left empty, the next free address in the subnet. */
  privateIp?: string;
  storageAccountId: string;
  /** Target sub-resource. Only blob is simulated so far. */
  subresource: "blob";
  /** Private DNS zone group: zones that get an A record for the endpoint. */
  privateDnsZoneIds?: string[];
}

import type { Directory } from "./identity";

// ---- Azure Load Balancer (Standard, internal or public) ----
// Learn: https://learn.microsoft.com/azure/load-balancer/components
// A frontend IP configuration, backend pools, health probes and load-balancing rules that tie them together.

export interface LbFrontend {
  name: string;
  /** A private frontend makes an internal load balancer. Absent on a public frontend. */
  subnetId?: string;
  /** Static private IP; left empty, the engine assigns the next free address (Dynamic). */
  privateIp?: string;
  /**
   * A public frontend (Standard public IP, simulated from 203.0.113.0/24) makes a public load
   * balancer. Learn (skus): a load balancer's type is Internal or Public, and a public Standard load
   * balancer needs a Standard public IP.
   */
  publicIp?: string;
}

export interface LbBackendPool {
  name: string;
  /** NIC-based pool: VMs (their NICs). Learn: "any virtual machine in a single virtual network". */
  vmIds: string[];
}

export type LbProbeProtocol = "Tcp" | "Http" | "Https";

export interface LbProbe {
  name: string;
  protocol: LbProbeProtocol;
  port: number;
  /** HTTP(S) only, e.g. "/". */
  requestPath?: string;
}

export interface LbRule {
  name: string;
  frontend: string;
  backendPool: string;
  probe: string;
  /** "All" with ports 0 is an HA ports rule (internal Standard only). */
  protocol: "Tcp" | "Udp" | "All";
  frontendPort: number;
  backendPort: number;
  /**
   * disableOutboundSnat. Absent/false (ARM's default) = the rule also programs implicit outbound SNAT
   * to its frontend IP for its own protocol (Learn load-balancer-outbound-connections method 4,
   * outbound-rules "automatic outbound NAT matches the transport protocol of the load-balancing rule").
   * Public load balancers only.
   */
  disableOutboundSnat?: boolean;
}

/**
 * An outbound rule (Learn outbound-rules): explicit SNAT for every VM in the backend pool to the
 * frontends' public IPs. Public Standard load balancers only.
 */
export interface LbOutboundRule {
  name: string;
  /** frontendIPConfigurations: one or more public frontends. */
  frontends: string[];
  backendPool: string;
  protocol: "Tcp" | "Udp" | "All";
  /** allocatedOutboundPorts per instance, a multiple of 8; 0/absent = default port allocation. */
  allocatedOutboundPorts?: number;
  /** idleTimeoutInMinutes, 4 (default) to 120. */
  idleTimeoutMinutes?: number;
  enableTcpReset?: boolean;
}

/**
 * An inbound NAT rule (Learn inbound-nat-rules): port forwarding from a frontend port to one VM's
 * backend port. V1 targets one VM (its NIC's IP configuration) with `frontendPort`; V2 targets a whole
 * backend pool with a preallocated frontend port range, one frontend port per VM. No health probe.
 */
export interface LbInboundNatRule {
  name: string;
  frontend: string;
  protocol: "Tcp" | "Udp";
  backendPort: number;
  /** V1 (single VM): the target VM and its frontend port. */
  vmId?: string;
  frontendPort?: number;
  /** V2 (backend pool): the pool and the frontend port range (frontendPortRangeStart/End). */
  backendPool?: string;
  frontendPortRangeStart?: number;
  frontendPortRangeEnd?: number;
  /** idleTimeoutInMinutes, 4 (default) to 100 for inbound rules. */
  idleTimeoutMinutes?: number;
  enableTcpReset?: boolean;
}

export interface LoadBalancer {
  id: string;
  name: string;
  frontends: LbFrontend[];
  backendPools: LbBackendPool[];
  probes: LbProbe[];
  rules: LbRule[];
  /** Outbound rules (public load balancers only). Absent = none. */
  outboundRules?: LbOutboundRule[];
  /** Inbound NAT rules (port forwarding). Absent = none. */
  inboundNatRules?: LbInboundNatRule[];
}

// ---- Azure NAT Gateway (Standard) ----
// Learn: https://learn.microsoft.com/azure/nat-gateway/nat-overview
// Subnets point at it (subnet.natGatewayId), as ARM's subnet properties.natGateway does.

export interface NatGateway {
  id: string;
  name: string;
  /** Standard public IPs (simulated from 203.0.113.0/24), up to 16. */
  publicIps: string[];
  /** TCP idle timeout in minutes, 4 (default) to 120. */
  idleTimeoutMinutes?: number;
}

// ---- Azure Application Gateway (Standard_v2) ----
// Learn: https://learn.microsoft.com/azure/application-gateway/application-gateway-components
// A layer 7 reverse proxy in its own subnet: listeners (frontend IP + port + optional host names),
// request routing rules (priority), backend pools, backend settings and health probes.

export type AgwProtocol = "Http" | "Https";

export interface AgwListener {
  name: string;
  /** Which frontend IP configuration the listener uses. */
  frontend: "Public" | "Private";
  protocol: AgwProtocol;
  /** 1-64999 on v2 (Learn components, "Ports"). */
  port: number;
  /** Multi-site listener host names (up to 5, wildcards * and ?). Empty or absent = basic listener. */
  hostNames?: string[];
  /** Per-site WAF policy (WAF_v2 only): overrides the gateway's policy for this listener. */
  wafPolicyId?: string;
}

export interface AgwBackendPool {
  name: string;
  /** NIC targets (VMs). */
  vmIds?: string[];
  /** IP address targets. */
  addresses?: string[];
}

export interface AgwBackendSettings {
  name: string;
  protocol: AgwProtocol;
  port: number;
  /** Custom health probe; absent = the default probe (GET / on the settings' protocol and port). */
  probe?: string;
}

export interface AgwProbe {
  name: string;
  protocol: AgwProtocol;
  /** Starts with "/". */
  path: string;
  /** v2 only: absent = the backend settings' port. */
  port?: number;
}

export interface AgwRule {
  name: string;
  /** 1 (highest) to 20000, unique per gateway (Learn multiple-site-overview). */
  priority: number;
  listener: string;
  backendPool: string;
  backendSettings: string;
}

export interface AppGateway {
  id: string;
  name: string;
  /** Absent = Standard_v2. WAF_v2 can have WAF policies associated (Learn waf policy-overview). */
  sku?: "Standard_v2" | "WAF_v2";
  /** The gateway's (global) WAF policy, WAF_v2 only. */
  wafPolicyId?: string;
  /** The dedicated Application Gateway subnet. */
  subnetId: string;
  /** Standard static public frontend IP (simulated from 203.0.113.0/24). v2 needs one. */
  publicIp?: string;
  /** Optional static private frontend IP in the gateway subnet. */
  privateIp?: string;
  /** Fixed instance count (manual scale), default 2. Each instance takes one subnet address. */
  instances?: number;
  listeners: AgwListener[];
  backendPools: AgwBackendPool[];
  backendSettings: AgwBackendSettings[];
  probes: AgwProbe[];
  rules: AgwRule[];
}

// ---- Web Application Firewall policies (Application Gateway WAF_v2) ----
// Learn: https://learn.microsoft.com/azure/web-application-firewall/ag/policy-overview
//        https://learn.microsoft.com/azure/web-application-firewall/ag/custom-waf-rules-overview
//        https://learn.microsoft.com/azure/web-application-firewall/ag/application-gateway-crs-rulegroups-rules

export type WafMatchVariable = "RemoteAddr" | "RequestMethod" | "QueryString" | "PostArgs" | "RequestUri" | "RequestHeaders" | "RequestBody" | "RequestCookies";
export type WafOperator = "IPMatch" | "Equal" | "Any" | "Contains" | "LessThan" | "GreaterThan" | "LessThanOrEqual" | "GreaterThanOrEqual" | "BeginsWith" | "EndsWith" | "Regex" | "GeoMatch";
export type WafTransform = "Lowercase" | "Uppercase" | "Trim" | "UrlDecode" | "UrlEncode" | "RemoveNulls" | "HtmlEntityDecode";

export interface WafMatchCondition {
  variable: WafMatchVariable;
  /** Header, cookie or post argument name (RequestHeaders, RequestCookies, PostArgs). */
  selector?: string;
  operator: WafOperator;
  negate?: boolean;
  /** OR'ed. Not used by the Any operator. */
  values: string[];
  transforms?: WafTransform[];
}

export interface WafCustomRule {
  name: string;
  /** 1-100, unique; lower runs first. */
  priority: number;
  action: "Allow" | "Block" | "Log";
  /** Absent = enabled. */
  enabled?: boolean;
  /** AND'ed. */
  conditions: WafMatchCondition[];
}

/** Managed rule exclusion: the named request attribute isn't inspected by managed rules. */
export interface WafExclusion {
  variable: "RequestArgNames" | "RequestHeaderNames" | "RequestCookieNames";
  operator: "Equals" | "StartsWith" | "EndsWith" | "Contains" | "EqualsAny";
  selector: string;
}

export type WafRuleSet = "DRS 2.2" | "DRS 2.1" | "CRS 3.2";

export interface WafPolicy {
  id: string;
  name: string;
  /** Absent = Enabled. */
  state?: "Enabled" | "Disabled";
  /** Learn: new policies start in Detection mode. */
  mode: "Detection" | "Prevention";
  ruleSet: WafRuleSet;
  /** Managed rule ids turned off (rule overrides). */
  disabledRules?: string[];
  exclusions?: WafExclusion[];
  customRules: WafCustomRule[];
}

/** An HTTP request as the client sends it (for the WAF). Header names lower case. */
export interface HttpRequest {
  method: string;
  /** Path and query string, as sent (still URL-encoded). */
  uri: string;
  headers: Record<string, string>;
  body?: string;
}

export interface Topology {
  vnets: VNet[];
  peerings: PeeringLink[];
  nsgs: Nsg[];
  routeTables: RouteTable[];
  vms: Vm[];
  /** Optional so topologies saved before firewalls existed still load. */
  firewalls?: Firewall[];
  firewallPolicies?: FirewallPolicy[];
  /** Optional so topologies saved before DNS existed still load. */
  privateDnsZones?: PrivateDnsZone[];
  /** Optional so topologies saved before private endpoints existed still load. */
  storageAccounts?: StorageAccount[];
  privateEndpoints?: PrivateEndpoint[];
  /** Optional so topologies saved before load balancers existed still load. */
  loadBalancers?: LoadBalancer[];
  /** Optional so topologies saved before NAT gateways existed still load. */
  natGateways?: NatGateway[];
  /** Optional so topologies saved before application gateways existed still load. */
  appGateways?: AppGateway[];
  /** Optional so topologies saved before WAF policies existed still load. */
  wafPolicies?: WafPolicy[];
  /** Optional so topologies saved before DNS Private Resolver existed still load. */
  dnsResolvers?: DnsResolver[];
  dnsForwardingRulesets?: DnsForwardingRuleset[];
  /** Optional so topologies saved before Route Server existed still load. */
  routeServers?: RouteServer[];
  /** Optional so topologies saved before VPN gateways existed still load (see vpnGateway.ts). */
  vpnGateways?: VpnGateway[];
  localNetworkGateways?: LocalNetworkGateway[];
  vpnConnections?: VpnConnection[];
  /** Optional so topologies saved before ExpressRoute existed still load (see expressRoute.ts). */
  erCircuits?: ExpressRouteCircuit[];
  erGateways?: ErGateway[];
  erConnections?: ErConnection[];
  /** Optional so topologies saved before Front Door existed still load (see frontDoor.ts). */
  frontDoors?: FrontDoorProfile[];
  /** The lab tenant: users, groups and Azure RBAC role assignments. Absent means the default tenant. */
  directory?: Directory;
  /** Management groups and subscriptions (governance.ts). Absent = the lab subscription under the tenant root group. */
  governance?: import("./governance").Governance;
  /** The simulated Azure DevOps project (repo + pipelines) that deploys this network. Absent = created on load. */
  devops?: import("./devops").DevOpsProject;
}

export function emptyTopology(): Topology {
  return { vnets: [], peerings: [], nsgs: [], routeTables: [], vms: [], firewalls: [], firewallPolicies: [], privateDnsZones: [], storageAccounts: [], privateEndpoints: [], loadBalancers: [], natGateways: [], appGateways: [] };
}

// ---- Azure DNS Private Resolver (see resolver.ts) ----

/** A DNS private resolver: lives in one VNet, with inbound and outbound endpoints in delegated subnets. */
export interface DnsResolver {
  id: string;
  name: string;
  vnetId: string;
  inboundEndpoints: ResolverInboundEndpoint[];
  outboundEndpoints: ResolverOutboundEndpoint[];
}

export interface ResolverInboundEndpoint {
  id: string;
  name: string;
  subnetId: string;
  /** Static private IP. Absent = Dynamic, which Learn says is the subnet's fifth address (.4). */
  privateIp?: string;
}

export interface ResolverOutboundEndpoint {
  id: string;
  name: string;
  subnetId: string;
}

export interface DnsForwardingTarget {
  ipAddress: string;
  /** Default 53. */
  port?: number;
}

export interface DnsForwardingRule {
  name: string;
  /** Dot-terminated, e.g. "contoso.com." ("." = wildcard). */
  domainName: string;
  targetDnsServers: DnsForwardingTarget[];
  /** Default Enabled. */
  state?: "Enabled" | "Disabled";
}

export interface DnsForwardingRulesetLink {
  name: string;
  vnetId: string;
}

export interface DnsForwardingRuleset {
  id: string;
  name: string;
  /** Outbound endpoints (of one resolver) the ruleset sends forwarded queries through. */
  outboundEndpointIds: string[];
  rules: DnsForwardingRule[];
  vnetLinks: DnsForwardingRulesetLink[];
}

// ---- Azure Route Server (see routeServer.ts) ----

/** A Route Server (ARM: Microsoft.Network/virtualHubs with a RouteServerSubnet ip configuration). */
export interface RouteServer {
  id: string;
  name: string;
  /** The RouteServerSubnet it's deployed into. */
  subnetId: string;
  /** Standard public IP for Azure's management of the service (simulated from 203.0.113.200 up). */
  publicIp: string;
  /** allowBranchToBranchTraffic. Exchanges NVA routes with VPN/ExpressRoute gateways (not simulated yet). */
  branchToBranch?: boolean;
  /** BGP peers (bgpConnections). */
  peers: RouteServerPeer[];
}

export interface RouteServerPeer {
  name: string;
  /** The NVA's private IP. */
  peerIp: string;
  peerAsn: number;
}

// ---- VPN Gateway (see vpnGateway.ts) ----

/**
 * Learn (about-gateway-skus): AZ SKUs (and Basic) for new gateways; "VpnGw1~5 are slated for migration
 * and should not be used to create new VPN gateways" (kept so older templates still load).
 */
export type VpnGatewaySku = "Basic" | "VpnGw1AZ" | "VpnGw2AZ" | "VpnGw3AZ" | "VpnGw4AZ" | "VpnGw5AZ" | "VpnGw1" | "VpnGw2" | "VpnGw3" | "VpnGw4" | "VpnGw5";

/** A route-based VPN gateway (ARM: Microsoft.Network/virtualNetworkGateways, gatewayType Vpn). */
export interface VpnGateway {
  id: string;
  name: string;
  /** The VNet; the gateway lives in its subnet named GatewaySubnet. */
  vnetId: string;
  sku: VpnGatewaySku;
  /** Active-active: two instances, each with its own public IP and tunnel. Default active-standby. */
  activeActive?: boolean;
  enableBgp?: boolean;
  /** BGP ASN. Default 65515 (Learn vpn-gateway-vpn-faq). */
  asn?: number;
  /** Simulated Standard public IPs (203.0.113.220 up): one, or two when active-active. */
  publicIps: string[];
}

/** The on-premises side as Azure sees it (ARM: Microsoft.Network/localNetworkGateways). */
export interface LocalNetworkGateway {
  id: string;
  name: string;
  /** gatewayIpAddress: the public IP of the on-premises VPN device. */
  gatewayIp: string;
  /** localNetworkAddressSpace.addressPrefixes: what's behind the device (static routes). */
  addressPrefixes: Cidr[];
  /** bgpSettings: the device's ASN and BGP peer IP. */
  bgp?: { asn: number; peerIp: string };
}

/** A site-to-site IPsec connection (ARM: Microsoft.Network/connections, connectionType IPsec). */
export interface VpnConnection {
  id: string;
  name: string;
  vpnGatewayId: string;
  localNetworkGatewayId: string;
  /** The pre-shared key; both ends must use the same one. */
  sharedKey: string;
  enableBgp?: boolean;
}

// ---- ExpressRoute (see expressRoute.ts) ----

/** Learn (expressroute-faq / plan-manage-cost): circuit SKU tier. */
export type ErCircuitTier = "Local" | "Standard" | "Premium";
/** Learn (plan-manage-cost): billing model. */
export type ErCircuitFamily = "MeteredData" | "UnlimitedData";

/** Azure private peering on a circuit (ARM: expressRouteCircuits/peerings, peeringType AzurePrivatePeering). */
export interface ErPrivatePeering {
  /** peerASN: the customer edge router's ASN. */
  peerAsn: number;
  /** primaryPeerAddressPrefix: a /30; Learn expressroute-routing: first usable IP for your router, second for Microsoft's. */
  primaryPrefix: Cidr;
  secondaryPrefix: Cidr;
  vlanId: number;
  /** Default Enabled. */
  state?: "Enabled" | "Disabled";
}

/** An ExpressRoute circuit (ARM: Microsoft.Network/expressRouteCircuits). */
export interface ExpressRouteCircuit {
  id: string;
  name: string;
  /** Connectivity provider (simulated). */
  serviceProvider: string;
  peeringLocation: string;
  bandwidthMbps: number;
  tier: ErCircuitTier;
  family: ErCircuitFamily;
  /** The service key you hand to the provider (simulated). */
  serviceKey: string;
  /** serviceProviderProvisioningState: set by the (simulated) provider. */
  providerState: "NotProvisioned" | "Provisioned";
  privatePeering?: ErPrivatePeering;
}

/** Learn (expressroute-about-virtual-network-gateways): ExpressRoute gateway SKUs (ErGwScale isn't simulated). */
export type ErGatewaySku = "Standard" | "HighPerformance" | "UltraPerformance" | "ErGw1AZ" | "ErGw2AZ" | "ErGw3AZ";

/** An ExpressRoute virtual network gateway (ARM: Microsoft.Network/virtualNetworkGateways, gatewayType ExpressRoute). */
export interface ErGateway {
  id: string;
  name: string;
  /** The VNet; the gateway lives in its subnet named GatewaySubnet. */
  vnetId: string;
  sku: ErGatewaySku;
}

/** A connection from an ExpressRoute gateway to a circuit (ARM: Microsoft.Network/connections, connectionType ExpressRoute). */
export interface ErConnection {
  id: string;
  name: string;
  erGatewayId: string;
  circuitId: string;
}

// ---- Azure Front Door Standard/Premium (see frontDoor.ts) ----

export type FdSku = "Standard_AzureFrontDoor" | "Premium_AzureFrontDoor";
export type FdProtocol = "Http" | "Https";

/** An endpoint: Front Door gives it the host name <name>-<hash>.z01.azurefd.net. */
export interface FdEndpoint {
  name: string;
}

/** An origin: the public host name or IP address Front Door connects to. */
export interface FdOrigin {
  name: string;
  /** A public IP in the lab (load balancer, application gateway, firewall) or a storage blob host name. */
  hostName: string;
  /** Default 80. */
  httpPort?: number;
  /** Default 443. */
  httpsPort?: number;
  /** Host header sent to the origin. Absent = the origin's host name. */
  originHostHeader?: string;
  /** 1 (highest) to 5. Default 1. */
  priority?: number;
  /** 1 to 1000. Default 50. */
  weight?: number;
  /** Default true. */
  enabled?: boolean;
}

export interface FdHealthProbe {
  path: string;
  protocol: FdProtocol;
  /** New profiles default to HEAD. */
  method: "HEAD" | "GET";
  intervalSeconds: number;
}

export interface FdOriginGroup {
  name: string;
  /** Absent = health probes disabled (only allowed with a single enabled origin). */
  probe?: FdHealthProbe;
  /** Load-balancing settings: last n probes (default 4), at least x healthy (default 3), latency sensitivity (default 0 ms). */
  sampleSize?: number;
  successfulSamplesRequired?: number;
  additionalLatencyMs?: number;
  origins: FdOrigin[];
}

export interface FdRoute {
  name: string;
  /** Endpoint name. */
  endpoint: string;
  /** Origin group name. */
  originGroup: string;
  /** Patterns to match, e.g. /* or /images/*. */
  patterns: string[];
  /** Accepted protocols. */
  protocols: FdProtocol[];
  forwardingProtocol: "HttpOnly" | "HttpsOnly" | "MatchRequest";
  /** Default true. */
  enabled?: boolean;
}

export interface FrontDoorProfile {
  id: string;
  name: string;
  sku: FdSku;
  endpoints: FdEndpoint[];
  originGroups: FdOriginGroup[];
  routes: FdRoute[];
}
