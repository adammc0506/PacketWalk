// The packet walk: one connection followed there and back, check by check, stopping at the first thing that breaks it. Nothing is sent.
//
// On the way out: security group, network ACL (only at the subnet's edge), route table, target. On the way in: network ACL, then security group.
// https://docs.aws.amazon.com/vpc/latest/userguide/infrastructure-security.html ("Compare security groups and network ACLs")
// The reply skips security groups, which are stateful, and meets every network ACL again, on the port the client picked.
import { cidrContains, ipToInt, type Cidr } from "../shared/ip";
import type { Trace, TraceStep } from "../shared/trace";
import { dnsServerIp, reservedAddresses } from "./cidr";
import { instancesInVpc, publicIpOf, PUBLIC_POOL, subnetOf } from "./instances";
import { firewallPortEdges, inspectConnection, type FirewallOutcome, type WebHello } from "./firewallInspection";
import { gatewayOf } from "./internetGateways";
import { firewallEndpoint } from "./networkFirewall";
import { crossesZones, isNetwork, preservesClientIp } from "./loadBalancers";
import { addressOf, targetsFor, targetText } from "./loadBalancing";
import { coveredZones, isPrivateNat, natElasticIp, natSubnetOf } from "./natGateways";
import { entryLabel, networkAclFor, networkAclVerdict } from "./networkAcls";
import { wholeOf } from "./accounts";
import { otherVpcId, peeringsOf } from "./peering";
import { gatewayTableOf, matchRoute, RESERVED_DESTINATION, routeState, routesOf, routeTableFor, targetLabel } from "./routes";
import { CLOUDFRONT, SERVICE_PORTS, serviceAt, serviceOf, type AwsService } from "./services";
import { portLabel, protocolLabel, type TrafficSample } from "./rules";
import { securityGroupVerdict } from "./securityGroups";
import { interfaceEndpoints, labelOf, shownName, type AnyTgwAttachment, type AwsTopology, type Direction, type CustomerGateway, type EndpointService, type InterfaceEndpoint, type OnPremisesHost, type TransitGatewayDxAttachment, type TransitGatewayRouteTable, type VirtualInterface, type VpnConnection, type VpnGateway, type Instance, type LoadBalancer, type NetworkFirewall, type ResolverEndpoint, type InternetGateway, type NatGateway, type NetworkAcl, type NetworkAclEntry, type OperatingSystem, type Route, type RouteTarget, type Subnet, type Vpc, type TransitGateway, type TransitGatewayAttachment, type TransitGatewayVpnAttachment, type VpcPeeringConnection, type ZonalNatGateway } from "./topology";
import { advertisedOver, dxAssociationsOf, dxConnectionOf, hubsOfVif, isVif, linksOfCustomer, linksOfGateway, linkUp, siteCidrsOf, siteOf, vifsOfCustomer, vifsOfDxGateway, vifsOfVpnGateway, vifUp, vpcAcross, type SiteLink } from "./directConnect";
import { activeTunnel, connectionsOfCustomer, connectionsOfGateway, connectionUp, customerGatewayOf, deviceRoutesOf, matchVpnRoute, remoteCidrs, siteHosts, tunnelAt, vpnAttachmentOf, vpnGatewayRoutes, type VpnRoute } from "./vpn";
import { anyAttachment, attachmentBetween, attachmentSubnets, liveAttachmentsOf, connectionOf, dxAttachmentBetween, isDxAttachment, isVpcAttachment, isVpnAttachment, matchTgwRoute, tgwRoutesOf, type TgwRoute } from "./transitGateways";

/** Use as `source` to connect from a simulated client on the internet. */
export const INTERNET = "internet";
/** That client's address, unless the request gives another: RFC 5737, and outside the blocks PacketWalk takes public addresses from. */
export const INTERNET_CLIENT_IP = "198.51.100.10";

/** What to test. ICMP is a ping: an echo request, answered by an echo reply. */
export type AwsWalkRequest = {
  /** An instance's id, that of a network interface of an outbound Resolver endpoint or of a load balancer, that of a host on premises (behind a customer gateway), or `INTERNET`. */
  source: string;
  /** For the internet: the client's address. */
  sourceIp?: string;
  destinationIp: string;
  /** Which of several connections alike this is, from 0. A Network Load Balancer picks a target for each by a flow hash; here they take turns. */
  flow?: number;
  /** For TCP: the web request the client sends once connected, for the domain lists of a firewall. Absent: it only opens a connection. */
  web?: WebHello;
} & ({ protocol: "tcp" | "udp"; port: number } | { protocol: "icmp" });

export type AwsStepKind = "security-group" | "network-acl" | "route-table" | "internet-gateway" | "nat-gateway" | "vpc-peering-connection" | "transit-gateway-attachment" | "transit-gateway-route-table" | "vpn-gateway" | "vpn-connection" | "virtual-interface" | "direct-connect-gateway" | "customer-gateway" | "on-premises" | "vpc-endpoint" | "resolver-endpoint" | "load-balancer" | "network-firewall" | "internet" | "instance" | "service";
export interface AwsTraceStep extends TraceStep<AwsStepKind> {
  /** The resource that decided, when it's one in the account. */
  id?: string;
  /** Set on the way back. */
  reply?: true;
  /** On a failed step: why, as Reachability Analyzer says it. */
  code?: ExplanationCode;
}

/**
 * Reachability Analyzer's codes for what can go wrong here: https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html
 * "not-simulated" is PacketWalk's own, for what AWS's documentation doesn't settle.
 */
export type ExplanationCode =
  | "BAD_STATE_ROUTE" | "BAD_STATE_VPN" | "DISCONNECTED_VPCS" | "ENI_SG_RULES_MISMATCH" | "FIREWALL_RULES_RESTRICTION" | "IGW_DESTINATION_ADDRESS_NOT_IN_RFC1918_EGRESS" | "IGW_DESTINATION_ADDRESS_NOT_IN_RFC6598_EGRESS"
  | "IGW_EXPECTS_PUBLIC_ADDRESS" | "IGW_NAT_REFLECTION" | "IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS" | "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS" | "INGRESS_RTB_TRAFFIC_REDIRECTION" | "MORE_SPECIFIC_ROUTE"
  | "NGW_REQUIRES_SOURCE_IN_VPC" | "NO_PATH" | "NO_ROUTE_TO_DESTINATION" | "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR" | "REGIONAL_NGW_ROUTE_AZ_RESTRICTION" | "SUBNET_ACL_RESTRICTION"
  | "TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION" | "TGW_ATTACH_VPC_AZ_RESTRICTION" | "TGW_ROUTE_AZ_RESTRICTION" | "TGW_RTB_BAD_STATE_ROUTE" | "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT" | "UNASSOCIATED_COMPONENT"
  | "VGW_PRIVATE_IP_ASSOCIATION_FOR_EGRESS" | "VGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS" | "VPCE_GATEWAY_PROTOCOL_RESTRICTION"
  | "not-simulated";

/** What a step can say besides its text. */
interface StepExtra { id?: string; reply?: boolean; code?: ExplanationCode }

/** `hops` are the ids of the NAT gateways, VPC endpoints, firewall endpoints, VPC peering connections, transit gateways, virtual private gateways, VPN connections, virtual interfaces and internet gateways it went through. */
export interface AwsTrace extends Trace<AwsTraceStep> {
  /** The connection as the instance that got it sees it. Absent when none did. */
  delivered?: { instanceId: string; sourceIp: string };
  /** The host on premises that got it, over a VPN connection, and the address it sees. */
  onPremises?: { hostId: string; sourceIp: string };
  /** The AWS service that got it, over its public address or through a VPC endpoint. */
  service?: EndpointService;
  /** The inbound Resolver endpoint that got it. What it answers is in dns.ts. */
  resolver?: string;
  /** The load balancer that got it, at which of its network interfaces and with whose address. What it does with a request is in loadBalancing.ts: that's a second connection. */
  loadBalancer?: { id: string; eni: string; sourceIp: string };
  /** The Network Load Balancer that passed the connection on, at which of its network interfaces, and to which address and port. */
  forwarded?: { id: string; eni: string; ip: string; port: number };
  /**
   * Where the request got to, for the map: the source, then the ids of what it passed (of a Resolver endpoint or load balancer: that of its network interface) or was turned away by, in order. `INTERNET` stands for any
   * host outside. Only the source when nothing left it, or when there's nothing at the address.
   */
  path: string[];
  /** On a failure: a firewall let the connection open, and stopped it after that. */
  opened?: true;
}

/** First and last port. */
export type Ports = [number, number];
/**
 * The ports a client picks its own from, which replies go back to: https://docs.aws.amazon.com/vpc/latest/userguide/custom-network-acl.html ("Ephemeral ports").
 * "Many Linux kernels (including the Amazon Linux kernel) use ports 32768-61000", "Windows Server 2008 and later versions use ports 49152-65535" and
 * "A NAT gateway uses ports 1024-65535". PacketWalk's client on the internet is a Linux one.
 */
export const EPHEMERAL_PORTS = { linux: [32768, 61000] as Ports, windows: [49152, 65535] as Ports, natGateway: [1024, 65535] as Ports };
const clientPorts = (os: OperatingSystem): Ports => (os === "Windows" ? EPHEMERAL_PORTS.windows : EPHEMERAL_PORTS.linux);

const AMAZON_DNS = "Amazon DNS server";
/**
 * Services every instance reaches through its own host: "Security groups and network ACLs do not filter this traffic", and it isn't forwarded
 * "according to customer-configured routes". https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-instance-addressing.html ("Link-local addresses")
 * The ports are the standard ones of HTTP, DNS and NTP. Windows activation, "License activation for Windows instances" in the lists of what security groups
 * and network ACLs don't filter (vpc-security-groups.html, vpc-network-acls.html), has its address and port on
 * https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/common-messages.html
 */
const HOST_SERVICES: { ip: string; name: string; port: number; protocols: string[] }[] = [
  { ip: "169.254.169.254", name: "Instance Metadata Service", port: 80, protocols: ["tcp"] },
  { ip: "169.254.169.253", name: AMAZON_DNS, port: 53, protocols: ["udp", "tcp"] },
  { ip: "169.254.169.123", name: "Amazon Time Sync Service", port: 123, protocols: ["udp"] },
  { ip: "169.254.169.250", name: "Windows license activation", port: 1688, protocols: ["tcp"] },
];

/** The DNS server is also at the base of the VPC's primary block plus two: https://docs.aws.amazon.com/vpc/latest/userguide/AmazonDNS-concepts.html */
export const hostServiceAt = (vpc: Vpc, ip: string) => (ip === dnsServerIp(vpc) ? { ...HOST_SERVICES[1], ip } : HOST_SERVICES.find((s) => s.ip === ip));

/**
 * Addresses an internet gateway turns away, as a source or a destination: IGW_DESTINATION_ADDRESS_NOT_IN_RFC1918_EGRESS and the three codes like it on
 * https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html (RFC 1918 and RFC 6598).
 */
export const PRIVATE_BLOCKS: Cidr[] = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];
/** No internet host has these: this network, loopback, link-local, multicast and reserved (IANA's special-purpose registry). */
export const NOT_HOSTS: Cidr[] = ["0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/3"];
export const isAddress = (ip: string): boolean => {
  try { ipToInt(ip); return /^\d+(\.\d+){3}$/.test(ip); } catch { return false; }
};
export const inAny = (blocks: Cidr[], ip: string) => blocks.some((b) => cidrContains(b, ip));

/** Something with an address in the VPC, which can send, forward or answer. A regional NAT gateway is in no subnet and has no private address. */
export type Node =
  | { type: "instance"; at: Instance; subnet: Subnet; ip: string }
  | { type: "nat"; at: NatGateway; subnet?: Subnet; ip?: string }
  /** One of an interface endpoint's network interfaces. It only takes traffic: "A VPC endpoint can't initiate connections to resources in the same VPC" (VPCE_INTRA_VPC_TRAFFIC, explanation-codes.html). */
  | { type: "endpoint"; at: InterfaceEndpoint; subnet: Subnet; ip: string }
  /** One of a Resolver endpoint's network interfaces, `eni`: an outbound one only sends queries, an inbound one only takes them. */
  | { type: "resolver"; at: ResolverEndpoint; eni: string; subnet: Subnet; ip: string }
  /** One of a load balancer's nodes, by its network interface: it takes connections from clients, and starts its own to the targets. */
  | { type: "load-balancer"; at: LoadBalancer; eni: string; subnet: Subnet; ip: string };

/**
 * One stretch of the way there, between two places that keep the packet's addresses the same. The reply crosses it in the other direction.
 * `from` is absent for a client on the internet or on premises, and `to` for a host there, or for a service behind a gateway endpoint.
 */
export interface Leg { from?: Node; to?: Node; via: "vpc" | "internet" | VpcPeeringConnection | TransitPath | VpnPath | HubPath; srcIp: string; dstIp: string; ports: Ports;
  /** Set when a Network Load Balancer kept the client's address, `srcIp`: its own node's address, where the reply goes back through all the same. */
  replyTo?: string;
  /** The firewall endpoint the request went through on this stretch. The reply has to go through the same one. */
  firewall?: FirewallHop;
  /** The one it went through after the internet gateway let it in, by the gateway's route table. */
  into?: FirewallHop }
export type FirewallHop = NonNullable<ReturnType<typeof firewallEndpoint>>;

/** Over a VPN connection or a private virtual interface, between a VPC and what's behind the customer gateway. */
export interface VpnPath { vpn: SiteLink; gateway: VpnGateway }
/** Between a VPC and what's behind a customer gateway, through a transit gateway: over `site`, a VPN connection or a transit virtual interface. From on premises, `target` and `exit` are where the transit gateway let it into the VPC. */
export interface HubPath { hub: TransitGateway; site: SiteLink; target?: TransitGatewayAttachment; exit?: Subnet }
/** One way through a transit gateway: in through `entry`, a subnet of the sender's VPC, and out through `exit`, one of the VPC that `target` attaches. */
export interface TransitPath { tgw: TransitGateway; target: TransitGatewayAttachment; entry: Subnet; exit: Subnet;
  /** AWS picks the exit's zone at random, for each direction. */
  random?: boolean;
  /** With central inspection: the pass before this one, into the VPC with the firewall. */
  before?: TransitPath }
/** The pass of a request that came out in this attachment's VPC. */
const passInto = (via: TransitPath | undefined, target: TransitGatewayAttachment): TransitPath | undefined => (!via || via.target.id === target.id ? via : passInto(via.before, target));
const targetIdOf = (x: RouteTarget | undefined): string | undefined => (x && x.type !== "local" ? x.id : undefined);
export const isTransit = (via: Leg["via"]): via is TransitPath => typeof via === "object" && "tgw" in via;
const isPeering = (via: Leg["via"]): via is VpcPeeringConnection => typeof via === "object" && !("tgw" in via) && !("vpn" in via) && !("hub" in via);
export const isHub = (via: Leg["via"]): via is HubPath => typeof via === "object" && "hub" in via;
export const isVpn = (via: Leg["via"]): via is VpnPath => typeof via === "object" && "vpn" in via;

/** Thrown by a check that fails, and caught in `walk`. The step that explains it is already in the list. */
export class Stop { constructor(readonly summary: string, readonly symptom: AwsTrace["symptom"] = "timeout", readonly opened = false) {} }

export const nodeOf = (t: AwsTopology, i: Instance): Node | undefined => {
  const subnet = subnetOf(t, i);
  return subnet && { type: "instance", at: i, subnet, ip: i.networkInterface.privateIp };
};
const zonalNode = (t: AwsTopology, at: ZonalNatGateway): Node => ({ type: "nat", at, subnet: natSubnetOf(t, at), ip: at.privateIp });
const natNode = (t: AwsTopology, at: NatGateway): Node => (at.availabilityMode === "zonal" ? zonalNode(t, at) : { type: "nat", at });

export function resolverNode(t: AwsTopology, eni: string): Extract<Node, { type: "resolver" }> | undefined {
  for (const at of t.resolverEndpoints) {
    const n = at.interfaces.find((x) => x.id === eni);
    const subnet = n && t.subnets.find((s) => s.id === n.subnetId);
    if (subnet) return { type: "resolver", at, eni, subnet, ip: n.privateIp };
  }
  return undefined;
}

export function loadBalancerNode(t: AwsTopology, eni: string): Extract<Node, { type: "load-balancer" }> | undefined {
  for (const at of t.loadBalancers) {
    const n = at.interfaces.find((x) => x.id === eni);
    const subnet = n && t.subnets.find((s) => s.id === n.subnetId);
    if (subnet) return { type: "load-balancer", at, eni, subnet, ip: n.privateIp };
  }
  return undefined;
}

/** The subnet a test starts in: an instance's, or that of a network interface of a Resolver endpoint or load balancer. */
export const sourceSubnet = (t: AwsTopology, source: string): Subnet | undefined => { const i = t.instances.find((x) => x.id === source); return i ? subnetOf(t, i) : (resolverNode(t, source) ?? loadBalancerNode(t, source))?.subnet; };

/** What has a private address in a VPC. */
export function privateHolder(t: AwsTopology, vpcId: string, ip: string): Node | undefined {
  const instance = instancesInVpc(t, vpcId).find((i) => i.networkInterface.privateIp === ip);
  if (instance) return nodeOf(t, instance);
  const nat = t.natGateways.find((n) => n.vpcId === vpcId && n.availabilityMode === "zonal" && n.privateIp === ip);
  if (nat) return natNode(t, nat);
  for (const at of interfaceEndpoints(t)) {
    const eni = at.vpcId === vpcId ? at.interfaces.find((n) => n.privateIp === ip) : undefined;
    const subnet = eni && t.subnets.find((s) => s.id === eni.subnetId);
    if (subnet) return { type: "endpoint", at, subnet, ip };
  }
  const eni = t.resolverEndpoints.flatMap((e) => (e.vpcId === vpcId ? e.interfaces : [])).find((n) => n.privateIp === ip);
  if (eni) return resolverNode(t, eni.id);
  const node = t.loadBalancers.flatMap((l) => (l.vpcId === vpcId ? l.interfaces : [])).find((n) => n.privateIp === ip);
  return node && loadBalancerNode(t, node.id);
}

/** The security groups of what's at an address. A NAT gateway has none. */
export const groupIdsOf = (n: Node | undefined): string[] => (n?.type === "instance" ? n.at.networkInterface.securityGroupIds : n?.type === "endpoint" || n?.type === "resolver" || n?.type === "load-balancer" ? n.at.securityGroupIds : []);

/** What has a public address of the account. */
export function publicHolder(t: AwsTopology, ip: string): Node | undefined {
  const instance = t.instances.find((i) => publicIpOf(t, i) === ip);
  if (instance) return nodeOf(t, instance);
  const node = t.loadBalancers.flatMap((l) => l.interfaces).find((n) => n.publicIp === ip);
  if (node) return loadBalancerNode(t, node.id);
  const nat = t.natGateways.find((n) => (n.availabilityMode === "zonal" ? natElasticIp(t, n)?.publicIp === ip : Object.values(n.zoneIps).includes(ip)));
  return nat && natNode(t, nat);
}

export const vpcIdOf = (n: Node): string => (n.type === "nat" ? n.at.vpcId : n.subnet.vpcId);
export const short = (r: Parameters<typeof labelOf>[0]) => shownName(r) || r.id;
const portsText = ([from, to]: Ports) => (from === to ? String(from) : `${from}-${to}`);

/** The ports in `ports` where a network ACL's answer can change: the first one, and where a rule starts or has just ended. */
export function portEdges(entries: NetworkAclEntry[], ports: Ports): number[] {
  const edges = entries.flatMap((e) => (e.protocol === "tcp" || e.protocol === "udp" ? [e.from!, e.to! + 1] : [])).filter((p) => p > ports[0] && p <= ports[1]);
  return [ports[0], ...edges.sort((a, b) => a - b)];
}

/** A network ACL's answer for a reply. `ports` are the ones it's about, and `why` adds to a refusal. */
export interface ReplyVerdict { allowed: boolean; entry: NetworkAclEntry; ports: Ports; why: string }

/**
 * A network ACL's answer for a reply, which goes to a port somewhere in `ports`. The client picks that port, so every one of them has to get
 * through.
 */
function replyVerdict(acl: NetworkAcl, direction: Direction, protocol: string, remoteIp: string, ports: Ports): ReplyVerdict {
  const answers = portEdges(acl[direction], ports).map((port) => ({ port, ...networkAclVerdict(acl, direction, { protocol, port, remoteIp }) }));
  const blocked = answers.find((a) => !a.allowed);
  const some = answers.some((a) => a.allowed) ? " Other ports in that range get through, so on AWS some connections work and others hang. PacketWalk counts that as broken." : "";
  return { ...(blocked ?? answers[0]), ports, why: blocked ? `port ${blocked.port} is denied.${some}` : "" };
}

/** "By design, Route 53 Resolver outbound endpoint elastic network interfaces don't have public IP addresses", so they need "a private subnet with a route table entry for a NAT gateway": https://repost.aws/knowledge-center/route53-dns-servfail-response */
const RESOLVER_NO_PUBLIC = "An outbound endpoint's network interfaces never have one. Put the endpoint in private subnets whose route table leads to a NAT gateway.";

/** One walk. `reachability.ts` extends it, so that both follow the same rules. */
export class Walk {
  steps: AwsTraceStep[] = [];
  hops: string[] = [];
  path: string[] = [];
  legs: Leg[] = [];
  egressIp?: string;
  delivered?: AwsTrace["delivered"];
  /** The host on premises that the request got to, behind which customer gateway. */
  onPremises?: { host: OnPremisesHost; sourceIp: string };
  service?: AwsTrace["service"];
  resolver?: AwsTrace["resolver"];
  loadBalancer?: AwsTrace["loadBalancer"];
  forwarded?: AwsTrace["forwarded"];
  /** The firewall endpoint the packet has just come out of: the stretch it's on now is the one that gets `firewall`. */
  inspectedBy?: FirewallHop;
  /** The destination port at this point. A Network Load Balancer changes it to its target's. */
  port: number;

  constructor(readonly t: AwsTopology, readonly req: AwsWalkRequest) { this.port = req.protocol === "icmp" ? 0 : req.port; }

  step(kind: AwsStepKind, resource: string, detail: string, verdict: AwsTraceStep["verdict"], extra: StepExtra = {}) {
    this.steps.push({ kind, resource, detail: extra.reply ? `Reply: ${detail}` : detail, verdict, ...(extra.id ? { id: extra.id } : {}), ...(extra.reply ? { reply: true as const } : {}), ...(extra.code ? { code: extra.code } : {}) });
  }
  stop(kind: AwsStepKind, resource: string, detail: string, summary: string, extra: StepExtra = {}): never {
    this.step(kind, resource, detail, "fail", extra);
    throw new Stop(summary);
  }

  addLeg(leg: Leg) {
    this.legs.push(this.inspectedBy ? { ...leg, firewall: this.inspectedBy } : leg);
    this.inspectedBy = undefined;
  }

  goTo(id: string) { if (this.path[this.path.length - 1] !== id) this.path.push(id); }

  /** "TCP 443", or "ping". */
  get traffic(): string { return this.req.protocol === "icmp" ? "ping" : `${this.req.protocol.toUpperCase()} ${this.port}`; }
  /** The request, as rules see it. A ping's "Echo Request" is ICMP type 8, code 0 (RFC 792). */
  sample(remoteIp: string): TrafficSample {
    return this.req.protocol === "icmp" ? { protocol: "icmp", icmpType: 8, icmpCode: 0, remoteIp } : { protocol: this.req.protocol, port: this.port, remoteIp };
  }

  /** `remoteGroups`: the other end's groups, when the packet carries its private address. */
  securityGroups(i: Instance | InterfaceEndpoint | ResolverEndpoint | LoadBalancer, direction: Direction, remoteIp: string, remoteGroups: string[] = []) {
    const ids = "networkInterface" in i ? i.networkInterface.securityGroupIds : i.securityGroupIds;
    // Only a Network Load Balancer can be without: "We recommend that you associate a security group with your Network Load Balancer when you create it" (load-balancer-security-groups.html, its guide).
    if (!ids.length && "listeners" in i) { this.step("security-group", short(i), "It has no security groups, so nothing is filtered here.", "info", { id: i.id }); return; }
    const groups = this.t.securityGroups.filter((g) => ids.includes(g.id));
    const { allowed, matches } = securityGroupVerdict(this.t, groups, direction, { ...this.sample(remoteIp), remoteGroups });
    const names = groups.map((g) => g.name).join(", ");
    const way = direction === "outbound" ? `to ${remoteIp}` : `from ${remoteIp}`;
    if (!allowed) this.stop("security-group", names, `No ${direction} rule of ${short(i)}'s security groups allows ${this.traffic} ${way}. What isn't allowed is dropped.`, `The security groups of ${short(i)} don't allow ${direction} ${this.traffic} ${way}.`, { id: groups[0]?.id, code: "ENI_SG_RULES_MISMATCH" });
    const { group, rule } = matches[0];
    this.step("security-group", group.name, `${direction === "outbound" ? "Outbound" : "Inbound"} rule for ${rule.protocol === "-1" ? "all traffic" : protocolLabel(rule)}${portLabel(rule) === "All" ? "" : ` ${portLabel(rule)}`} allows ${this.traffic} ${way}.`, "pass", { id: group.id });
  }

  /**
   * The subnet's network ACL, for the request or (with `reply`, the ports it can go to) for the reply. Stateless, so both are checked:
   * https://docs.aws.amazon.com/vpc/latest/userguide/vpc-network-acls.html
   */
  networkAcl(subnet: Subnet, direction: Direction, remoteIp: string, reply?: Ports) {
    const acl = networkAclFor(this.t, subnet);
    const extra: StepExtra = { id: acl?.id, reply: !!reply };
    if (!acl) this.stop("network-acl", subnet.id, "The subnet has no network ACL, which can't happen on AWS.", `${short(subnet)} has no network ACL.`, extra);
    const { protocol } = this.req;
    const icmp = protocol === "icmp";
    // An "Echo Reply" is type 0, code 0 (RFC 792).
    const v: Omit<ReplyVerdict, "ports" | "why"> & Partial<ReplyVerdict> = !reply ? networkAclVerdict(acl, direction, this.sample(remoteIp))
      : icmp ? networkAclVerdict(acl, direction, { protocol, icmpType: 0, icmpCode: 0, remoteIp })
        : this.replyAnswer(acl, direction, remoteIp, reply);
    const what = !reply ? this.traffic : icmp ? "the echo reply" : `${protocol.toUpperCase()} ${portsText(v.ports!)}`;
    const where = `${direction === "outbound" ? "leaving" : "entering"} ${short(subnet)} ${direction === "outbound" ? "to" : "from"} ${remoteIp}`;
    const rule = `${direction} rule ${entryLabel(v.entry)}`;
    const Rule = rule[0].toUpperCase() + rule.slice(1);
    if (v.allowed) { this.step("network-acl", short(acl), `${Rule} allows ${what} ${where}.`, "pass", extra); return; }
    const blocked = reply && !icmp ? `${what} (the ports the client picks from) ${where}: ${v.why}` : `${what} ${where}.`;
    this.stop("network-acl", short(acl), `${Rule} denies ${blocked}${reply ? " Network ACLs are stateless, so the reply needs a rule of its own." : ""}`,
      reply ? `The request arrives, but the network ACL of ${short(subnet)} drops the reply (${rule}).` : `The network ACL of ${short(subnet)} denies ${this.traffic} (${rule}).`, { ...extra, code: "SUBNET_ACL_RESTRICTION" });
  }
  replyAnswer(acl: NetworkAcl, direction: Direction, remoteIp: string, ports: Ports): ReplyVerdict {
    return replyVerdict(acl, direction, this.req.protocol, remoteIp, ports);
  }

  /**
   * The subnet's route for an address, checked. For the reply the caller judges the target. No matching route: NO_ROUTE_TO_DESTINATION on
   * https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html, and a blackhole one is BAD_STATE_ROUTE there.
   */
  route(found: ReturnType<Walk["lookup"]>, subnet: Subnet, ip: string, reply = false): Route {
    const { table, route } = found;
    const extra = { id: table?.id, reply };
    const name = table ? short(table) : subnet.id;
    if (!table || !route) this.stop("route-table", name, cidrContains(RESERVED_DESTINATION, ip) ? `Nothing in ${RESERVED_DESTINATION} is forwarded, whatever the routes say.` : `No route for ${ip} in the route table of ${short(subnet)}, so it's dropped.`, `${short(subnet)} has no route to ${ip}.`, { ...extra, code: "NO_ROUTE_TO_DESTINATION" });
    if (routeState(this.t, table, route) === "blackhole") this.stop("route-table", name, `${ip} matches ${route.destination}, whose target ${route.target.type === "local" ? "" : `${route.target.id} `}is gone (blackhole), so it's dropped.`, `The route for ${ip} in ${short(subnet)} is a blackhole.`, { ...extra, code: "BAD_STATE_ROUTE" });
    return route;
  }
  lookup(subnet: Subnet, ip: string) {
    const table = routeTableFor(this.t, subnet)?.table;
    return { table, route: table && matchRoute(routesOf(this.t, table), ip) };
  }
  routed({ table, route }: ReturnType<Walk["lookup"]>, ip: string, reply = false) {
    this.step("route-table", short(table!), `${ip} matches ${route!.prefixListId ? `${route!.prefixListId} (${route!.destination})` : route!.destination}, target ${route!.target.type === "local" ? "local" : route!.target.id}.`, "pass", { id: table!.id, reply });
  }

  /**
   * From an instance or a NAT gateway towards `dstIp`. `ports`: what the sender picked its own port from.
   * `groups`: the sender's security groups, while the packet still has its private address. `srcIp`: another source address than the sender's own.
   */
  send(from: Node, dstIp: string, ports: Ports, groups?: string[], srcIp = from.ip ?? ""): void {
    const { t } = this;
    const vpcId = vpcIdOf(from);
    if (!from.subnet) return this.sendFromRegional(from, dstIp, ports);
    const { subnet } = from;
    if (cidrContains(subnet.cidr, dstIp)) {
      // Network ACLs aren't evaluated for traffic "routed within a subnet" (vpc-network-acls.html), and no route can change its way: "You cannot route traffic
      // between hosts in the same subnet through an appliance". https://docs.aws.amazon.com/vpc/latest/userguide/route-table-options.html
      this.step("network-acl", short(subnet), `${dstIp} is in the same subnet, so no network ACL is checked.`, "info", { id: networkAclFor(t, subnet)?.id });
      return this.arrive(from, dstIp, srcIp, ports, groups);
    }
    const found = this.lookup(subnet, dstIp);
    const target = found.route?.target;
    const nat = target?.type === "nat-gateway" ? t.natGateways.find((n) => n.id === target.id) : undefined;
    // A zonal NAT gateway in the sender's own subnet: the packet doesn't leave the subnet to get to it.
    const staysInside = nat?.availabilityMode === "zonal" && nat.subnetId === subnet.id;
    if (staysInside) this.step("network-acl", short(subnet), `The NAT gateway ${short(nat)} is in the same subnet, so no network ACL is checked.`, "info", { id: networkAclFor(t, subnet)?.id });
    else this.networkAcl(subnet, "outbound", dstIp);
    const route = this.route(found, subnet, dstIp);
    this.routed(found, dstIp);
    if (route.target.type === "firewall-endpoint") return this.throughFirewall(from, dstIp, srcIp, ports, route.target.id);
    if (route.target.type === "local") return this.arrive(from, dstIp, srcIp, ports, groups);
    if (route.target.type === "internet-gateway") return this.throughInternetGateway(from, dstIp, ports);
    if (route.target.type === "vpc-peering-connection") return this.throughPeering(from, dstIp, srcIp, ports, route.target.id, groups);
    if (route.target.type === "transit-gateway") {
      const inside = this.intoTransit(subnet, route.target.id, srcIp, dstIp);
      return isVpcAttachment(inside.target) ? this.outOfTransit(from, this.exitTransit(inside, inside.target, dstIp), dstIp, srcIp, ports) : this.transitToSite(from, inside, inside.target, dstIp, srcIp, ports);
    }
    if (route.target.type === "vpn-gateway") return this.throughVpn(from, dstIp, srcIp, ports, route.target.id);
    if (route.target.type === "vpc-endpoint") return this.throughEndpoint(from, dstIp, srcIp, ports, route.target.id);

    if (from.type === "nat") this.natToNat(from, dstIp, route.target.id);
    this.throughNat(from, nat!, dstIp, srcIp, ports, "vpc", staysInside);
  }

  natToNat(from: Extract<Node, { type: "nat" }>, dstIp: string, targetId: string): never {
    this.stop("nat-gateway", short(from.at), `The route table of its own subnet sends ${dstIp} to ${targetId === from.at.id ? "the NAT gateway itself" : "another NAT gateway"}. ${isPrivateNat(from.at) ? "A private NAT gateway belongs in a subnet with a route to a transit gateway." : "A public NAT gateway belongs in a public subnet, with a route to an internet gateway."}`, `${short(from.at)} has no way out: its subnet has no route to ${isPrivateNat(from.at) ? "a transit gateway" : "an internet gateway"} for ${dstIp}.`, { id: from.at.id, code: "NO_PATH" });
  }

  /**
   * To the endpoint of a firewall, by a route, and on from there by the route table of its own subnet: "Create a route table for the firewall endpoint"
   * (https://docs.aws.amazon.com/network-firewall/latest/developerguide/vpc-config-route-tables.html). The addresses stay the same.
   * Network ACLs: they're "evaluated as traffic enters or leaves the subnet" (vpc-network-acls.html), so both that of the sender's subnet and that of the endpoint's count. "Verify that the network ACL allows traffic between the endpoint
   * network interfaces and the resources in the VPC" (https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-load-balancer-endpoints.html, the kind of endpoint a firewall has). Endpoints of this kind have no security groups in the API.
   *
   * `via`: the traffic came into this VPC from a transit gateway. Then "the Inspection VPC TGW subnet route table sends all the traffic to the firewall endpoint", and what's allowed goes "back to the TGW", or "to the NAT gateway as per the Firewall subnet route table":
   * https://docs.aws.amazon.com/reference-architecture-diagrams/latest/network-firewall-inspection-models/nwfw-combined.html
   */
  throughFirewall(from: Node, dstIp: string, srcIp: string, ports: Ports, id: string, via?: TransitPath): void {
    const { t } = this;
    const hop = firewallEndpoint(t, id)!;
    const { firewall, subnet } = hop;
    const extra = { id: firewall.id };
    this.goTo(id);
    const halt = (detail: string, summary: string, code: ExplanationCode = "not-simulated"): never => this.stop("network-firewall", short(firewall), detail, summary, { ...extra, code });
    // Two firewalls in a row, or the same one again.
    if (this.inspectedBy) return halt(this.inspectedBy.endpointId === id ? `The route table of its own subnet, ${short(subnet)}, sends ${dstIp} to the firewall endpoint again, so it never gets anywhere. That table should lead on to where the traffic is going.` : `Not simulated: traffic that goes from one firewall endpoint to another.`, this.inspectedBy.endpointId === id ? `The firewall subnet ${short(subnet)} sends ${dstIp} back to its own firewall endpoint.` : "PacketWalk doesn't simulate traffic through two firewall endpoints in a row.", this.inspectedBy.endpointId === id ? "NO_PATH" : "not-simulated");
    // "A firewall endpoint can't filter traffic coming into or going out of the firewall endpoint subnet in which it resides": https://docs.aws.amazon.com/network-firewall/latest/developerguide/vpc-config-subnets.html
    if (from.subnet?.id === subnet.id || cidrContains(subnet.cidr, dstIp)) return halt(`${from.subnet?.id === subnet.id ? short(from.at) : dstIp} is in ${short(subnet)}, the subnet of the firewall endpoint. An endpoint can't filter traffic into or out of its own subnet, so nothing else belongs in there.`, `The firewall ${short(firewall)} can't filter traffic of its own subnet, ${short(subnet)}.`, "NO_PATH");
    // "One subnet is a dedicated to AWS Transit Gateway attachment and the other subnet is dedicated to the firewall endpoint":
    // https://docs.aws.amazon.com/whitepapers/latest/building-scalable-secure-multi-vpc-network-infrastructure/centralized-network-security-for-vpc-to-vpc-and-on-premises-to-vpc-traffic.html
    const shared = () => halt(`The transit gateway attachment uses ${short(subnet)} too, the subnet of the firewall endpoint. An endpoint can't filter traffic into or out of its own subnet, so the attachment needs a subnet of its own.`, `The transit gateway attachment shares ${short(subnet)} with the firewall endpoint, which can't filter traffic of its own subnet.`, "NO_PATH");
    if (via?.exit.id === subnet.id) return shared();
    // "Network Load Balancer client IP preservation is not supported when traffic is routed through a Gateway Load Balancer endpoint, even if the target is in the same VPC" (gateway-load-balancer-endpoints.html).
    if (from.type === "load-balancer" && srcIp !== from.ip) return halt(`${short(from.at)} keeps the client's address (client IP preservation), which isn't supported when a route sends the traffic through a firewall endpoint. Turn it off for the target group.`, `Client IP preservation of ${short(from.at)} doesn't work through the firewall ${short(firewall)}.`, "NO_PATH");
    this.networkAcl(subnet, "inbound", srcIp);
    this.firewallAnswer(hop, "request", srcIp, dstIp, ports);
    this.hops.push(id);
    this.inspectedBy = hop;

    const found = this.lookup(subnet, dstIp);
    const { target } = found.route ?? {};
    this.networkAcl(subnet, "outbound", dstIp);
    this.route(found, subnet, dstIp);
    this.routed(found, dstIp);
    switch (target!.type) {
      // Inbound rules that name the sender's security group don't count: "If you reference the security group of the other instance as the source, this does not allow traffic to flow between the instances"
      // (https://docs.aws.amazon.com/vpc/latest/userguide/route-table-options.html, about traffic through an appliance).
      case "local": return this.arrive(from, dstIp, srcIp, ports, undefined, via);
      case "firewall-endpoint": return this.throughFirewall(from, dstIp, srcIp, ports, target!.id, via);
      case "internet-gateway": return via ? this.noPublicAddress(subnet, srcIp) : this.throughInternetGateway(from, dstIp, ports);
      case "nat-gateway": {
        if (from.type === "nat" && !via) this.natToNat(from, dstIp, target!.id);
        const nat = t.natGateways.find((n) => n.id === target!.id)!;
        if (nat.availabilityMode === "regional") return halt("Not simulated: replies would need a route to the firewall endpoint in the regional NAT gateway's own route table, which PacketWalk doesn't have. Use a zonal NAT gateway.", "PacketWalk doesn't simulate a regional NAT gateway behind a firewall.");
        if (nat.subnetId === subnet.id) return halt(`The NAT gateway ${short(nat)} is in ${short(subnet)}, the subnet of the firewall endpoint. An endpoint can't filter traffic into or out of its own subnet, so nothing else belongs in there.`, `The NAT gateway ${short(nat)} shares a subnet with the firewall endpoint, which can't filter traffic of its own subnet.`, "NO_PATH");
        return this.throughNat(from, nat, dstIp, srcIp, ports, via ?? "vpc", false);
      }
      // "Unsupported architectures": VPC peering (https://docs.aws.amazon.com/network-firewall/latest/developerguide/vpc-config.html).
      case "vpc-peering-connection": return halt(`Its subnet's route table sends ${dstIp} on to a VPC peering connection. AWS Network Firewall doesn't support inspecting peering traffic. Use a transit gateway.`, "Network Firewall doesn't support traffic over a VPC peering connection.");
      case "transit-gateway": {
        const tgwId = target!.id;
        // "Connecting multiple transit gateways to a single appliance VPC does not guarantee flow stickiness" (how-transit-gateways-work.html).
        if (via && via.tgw.id !== tgwId) return halt(`Not simulated: the traffic came from ${short(via.tgw)}, and the firewall's subnet sends it on to another transit gateway. Two of them don't share what they know of a connection, so AWS doesn't guarantee that both directions use the same zone.`, "PacketWalk doesn't simulate an inspection VPC between two transit gateways.");
        if (attachmentSubnets(t, attachmentBetween(t, tgwId, subnet.vpcId)!).some((s) => s.id === subnet.id)) return shared();
        const next = this.throughTransit(subnet, tgwId, srcIp, dstIp);
        return this.outOfTransit(from, via ? { ...next, before: via } : next, dstIp, srcIp, ports);
      }
      case "vpn-gateway": return halt("Not simulated yet: traffic that a firewall sends on to a virtual private gateway. Replies would need a gateway route table for that gateway, which PacketWalk only has for internet gateways.", "PacketWalk doesn't simulate a firewall in front of a virtual private gateway.");
      default: return halt("Not simulated: AWS's documentation doesn't say what happens to traffic that a firewall sends on to a gateway endpoint.", "PacketWalk doesn't simulate a gateway endpoint behind a firewall.");
    }
  }

  /** What the firewall's policy does with the request or the reply, for every port the client may pick. `srcIp` and `dstIp` are the request's. */
  firewallAnswer({ firewall }: FirewallHop, way: "request" | "reply", srcIp: string, dstIp: string, ports: Ports): void {
    const reply = way === "reply";
    const answers = this.firewallOutcomes(firewall, srcIp, dstIp, ports).map((a) => ({ port: a.port, ...a[way] }));
    const blocked = answers.find((a) => !a.ok);
    const mixed = answers.some((a) => a.ok) && !!blocked;
    const extra = { id: firewall.id, reply };
    if (!blocked) return this.step("network-firewall", short(firewall), answers[0].detail, "pass", extra);
    const which = mixed ? ` That's so from port ${blocked.port} of the client. From other ports it gets through, so on AWS some connections work and others hang. PacketWalk counts that as broken.` : "";
    const summary = blocked.why === "unsettled" ? this.req.protocol === "tcp" ? "PacketWalk doesn't know whether HOME_NET, which the firewall's domain lists go by, includes a VPC's secondary CIDR blocks." : "PacketWalk doesn't simulate traffic of which the firewall's stateful rules see only one direction, unless it's TCP."
      : blocked.why === "half-seen" ? `The stateless rules of ${short(firewall)} forward only one direction of the connection to the stateful rules, so the firewall drops it.`
        : blocked.onlyOpens ? `The connection opens, but the firewall ${short(firewall)} drops everything after that: no rule passes it.`
          : blocked.asked ? `The connection opens, but a domain list of the firewall ${short(firewall)} blocks the request for ${blocked.asked}.`
          : reply ? `The request arrives, but the firewall ${short(firewall)} drops the reply.` : `The firewall ${short(firewall)} blocks ${this.traffic} to ${dstIp}.`;
    this.step("network-firewall", short(firewall), `${blocked.detail}${which}`, "fail", { ...extra, reply: reply && !blocked.asked, code: this.firewallCode(blocked) });
    throw new Stop(summary, blocked.reset && !mixed ? "refused" : "timeout", !!(blocked.asked || blocked.onlyOpens));
  }
  /** FIREWALL_RULES_RESTRICTION: "The traffic is blocked by a matching Network Firewall firewall rule" (explanation-codes.html). Its page has no code for a default action: it gets the same one here. */
  firewallCode(o: FirewallOutcome): ExplanationCode { return o.why === "rule" ? "FIREWALL_RULES_RESTRICTION" : "not-simulated"; }
  /** The answers from each port of the client's where they can change. */
  firewallOutcomes({ policyId, vpcId }: NetworkFirewall, srcIp: string, dstIp: string, ports: Ports) {
    const policy = this.t.firewallPolicies.find((p) => p.id === policyId)!;
    const { protocol, web } = this.req;
    const context = { vpcCidrs: this.t.vpcs.find((v) => v.id === vpcId)?.cidrs ?? [], ...(web ? { web } : {}) };
    if (protocol === "icmp") return [{ port: 0, ...inspectConnection(this.t, policy, { protocol, srcIp, dstIp }) }];
    return firewallPortEdges(this.t, policy, ports).map((port) => ({ port, ...inspectConnection(this.t, policy, { protocol, srcIp, dstIp, srcPort: port, dstPort: this.port }, context) }));
  }

  /**
   * The way back over a stretch whose request went through a firewall. "Network Firewall doesn't support asymmetric routing": "the traffic must be routed to the Network Firewall endpoint in both directions"
   * (https://docs.aws.amazon.com/network-firewall/latest/developerguide/asymmetric-routing.html). With a NAT gateway that means a route in the NAT gateway's subnet to the endpoint (same page).
   */
  backThroughFirewall({ from, to, srcIp, dstIp, ports }: Leg, hop: FirewallHop): void {
    const { firewall, subnet, endpointId } = hop;
    const past = (how: string, fix: string): never => this.aroundFirewall(hop, how, fix);
    const sender = from!;
    const far = to!.subnet!;
    if (far.id === sender.subnet?.id) return past(`${short(to!.at)} and ${short(sender.at)} are in the same subnet, so the reply goes straight there`, "Put them in different subnets.");
    this.networkAcl(far, "outbound", srcIp, ports);
    const found = this.lookup(far, srcIp);
    const route = this.route(found, far, srcIp, true);
    if (route.target.type !== "firewall-endpoint") {
      // Anything but local stops here.
      this.routeBack(far, srcIp, "vpc");
      return past(`The route table of ${short(far)} sends the reply straight to ${srcIp}`, `Add a route there for ${sender.subnet?.cidr}, the subnet of ${short(sender.at)}, to ${endpointId}.`);
    }
    this.routed(found, srcIp, true);
    if (route.target.id !== endpointId) return past(`The route table of ${short(far)} sends the reply to another endpoint, ${route.target.id}`, `Send it to ${endpointId}.`);
    this.networkAcl(subnet, "inbound", dstIp, ports);
    this.firewallAnswer(hop, "reply", srcIp, dstIp, ports);
    this.networkAcl(subnet, "outbound", srcIp, ports);
    this.routeBack(subnet, srcIp, "vpc");
    this.networkAcl(sender.subnet!, "inbound", dstIp, ports);
  }

  /**
   * The way back over a stretch that goes through a firewall and at least one transit gateway: hop by hop, by the same rules as on the way there. The reply has to come through the endpoint that saw the request.
   * "On the Transit Gateway which is on the inspection VPC of the firewall, use the Transit Gateway appliance mode to keep the traffic request and response flows on the same Network Firewall endpoint" (asymmetric-routing.html). Without it "the response traffic that originates from
   * Availability Zone 2 in VPC B is routed by the transit gateway to the same Availability Zone in VPC C. The traffic is therefore dropped" (how-transit-gateways-work.html, its appliance example).
   */
  backThroughInspection({ from, to, srcIp, dstIp, ports }: Leg, via: TransitPath, hop: FirewallHop): void {
    const { t } = this;
    const { firewall, endpointId } = hop;
    const sender = from!, first = to!.subnet!;
    const home = vpcIdOf(sender);
    const vpcName = (id: string) => short(t.vpcs.find((v) => v.id === id)!);
    let at = first;
    let inspected = false;
    /** Set while the reply has just come out of a transit gateway. */
    let came: TransitPath | undefined;
    this.networkAcl(at, "outbound", srcIp, ports);
    for (;;) {
      const found = this.lookup(at, srcIp);
      const { target } = this.route(found, at, srcIp, true);
      if (target.type === "firewall-endpoint") {
        if (came) this.sameEndpoint(came, via, srcIp, dstIp, hop);
        if (target.id !== endpointId) this.aroundFirewall(hop, `The route table of ${short(at)} sends the reply to another endpoint, ${target.id}`, `Send it to ${endpointId}.`);
        if (inspected) this.stop("route-table", short(found.table!), `The route table of the firewall subnet ${short(at)} sends ${srcIp} to the firewall endpoint again, so the reply never gets anywhere.`, `The request arrives, but the firewall subnet ${short(at)} sends the reply back to its own firewall endpoint.`, { id: found.table!.id, reply: true, code: "NO_PATH" });
        this.routed(found, srcIp, true);
        this.networkAcl(hop.subnet, "inbound", dstIp, ports);
        this.firewallAnswer(hop, "reply", srcIp, dstIp, ports);
        this.networkAcl(hop.subnet, "outbound", srcIp, ports);
        inspected = true;
        came = undefined;
        at = hop.subnet;
      } else if (target.type === "transit-gateway") {
        if (came) this.stop("route-table", short(found.table!), `The attachment's own subnet sends the reply to ${srcIp} back to a transit gateway, so it never gets anywhere.`, `The request arrives, but ${short(at)} sends the reply back to the transit gateway it came from.`, { id: found.table!.id, reply: true, code: "NO_PATH" });
        this.routed(found, srcIp, true);
        came = this.throughTransit(at, target.id, dstIp, srcIp, ports, via);
        at = came.exit;
        if (at.vpcId === home && cidrContains(at.cidr, srcIp)) break;
        this.networkAcl(at, "outbound", srcIp, ports);
      } else if (target.type === "local" && at.vpcId === home) {
        this.routed(found, srcIp, true);
        break;
      } else {
        if (target.type === "vpc-peering-connection" && !inspected) this.aroundFirewall(hop, `The route table of ${short(at)} sends the reply over a VPC peering connection`, "Send it to the transit gateway.");
        return this.routeBack(at, srcIp, via);
      }
    }
    const { vpcId } = hop.subnet;
    if (!inspected) this.aroundFirewall(hop, `The reply gets to ${vpcName(home)} without a stop at ${short(firewall)}`, vpcId === home ? `In the route table of ${short(at)}, send ${sender.subnet!.cidr}, the subnet of ${short(sender.at)}, to ${endpointId}.` : vpcId === first.vpcId ? `In the route table of ${short(first)}, send ${srcIp} to ${endpointId}.` : `The transit gateway's route tables have to lead both directions through ${vpcName(vpcId)}.`);
    // The same rule as in `back`: from the transit gateway to its own subnet no network ACL counts.
    if (at.id === sender.subnet!.id) this.step("network-acl", short(at), `${srcIp} is in the attachment's own subnet, so no network ACL is checked on the way out of the transit gateway.`, "info", { id: networkAclFor(t, at)?.id, reply: true });
    else this.networkAcl(sender.subnet!, "inbound", dstIp, ports);
  }

  /** The reply came out of a transit gateway, on its way to a firewall endpoint. Does the zone it's in lead to the endpoint that saw the request, and always? */
  sameEndpoint(came: TransitPath, via: TransitPath, srcIp: string, dstIp: string, { firewall, endpointId }: FirewallHop): void {
    const there = passInto(via, came.target);
    const fix = "Turn on appliance mode for this attachment: then the transit gateway uses one zone for both directions of a connection.";
    const extra: StepExtra = { id: came.target.id, reply: true, code: "TGW_ATTACH_VPC_AZ_RESTRICTION" };
    const vpc = short(this.t.vpcs.find((v) => v.id === came.target.vpcId)!);
    const leadsTo = (s: Subnet, ip: string) => this.lookup(s, ip).route?.target;
    if (there && there.exit.id !== came.exit.id && leadsTo(came.exit, srcIp)?.type === "firewall-endpoint" && targetIdOf(leadsTo(came.exit, srcIp)) !== endpointId) {
      this.stop("transit-gateway-attachment", short(came.target), `The request came into ${vpc} in ${there.exit.az}, and the reply comes in ${came.exit.az}. The route table of ${short(came.exit)} sends it to another endpoint of ${short(firewall)}, which never saw the request, so it's dropped. ${fix}`,
        `The request goes through the firewall ${short(firewall)} in ${there.exit.az}, but the reply comes back in ${came.exit.az}, to another endpoint. Appliance mode keeps both in one zone.`, extra);
    }
    // At random, so all of the attachment's zones have to lead to the one endpoint.
    const strays = [...(came.random ? [srcIp] : []), ...(there?.random ? [dstIp] : [])].some((ip) => attachmentSubnets(this.t, came.target).some((s) => targetIdOf(leadsTo(s, ip)) !== endpointId));
    if (strays) this.stop("transit-gateway-attachment", short(came.target), `The attachment has no subnet in the zone the traffic comes from, so AWS picks one of its zones at random, for each direction. They don't all lead to the same endpoint of ${short(firewall)}, so some connections work and others hang. PacketWalk counts that as broken. ${fix}`, `The transit gateway picks a zone of ${vpc} at random, so the reply can come back to another firewall endpoint. Appliance mode keeps both directions in one zone.`, extra);
  }

  /** A reply that doesn't come back to the firewall endpoint the request went through. */
  aroundFirewall({ firewall }: FirewallHop, how: string, fix: string, code: ExplanationCode = "not-simulated"): never {
    return this.stop("network-firewall", short(firewall), `${how}, past the firewall endpoint that the request went through. Network Firewall has to see both directions of a connection, and AWS doesn't support routing them differently. ${fix}`, `The request goes through the firewall ${short(firewall)}, but the reply goes around it. AWS doesn't support that.`, { id: firewall.id, reply: true, code });
  }

  /**
   * Where an internet gateway sends what it lets in for `ip`, a private address of its VPC: by its own route table (an edge association) to a firewall endpoint, or straight there. "You can intercept the traffic that enters your VPC through an internet gateway by redirecting
   * that traffic": https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html. The gateway has changed the public address into the private one by then: the routes in AWS's example are for the subnets' private blocks
   * (https://docs.aws.amazon.com/network-firewall/latest/developerguide/arch-single-zone-igw.html).
   */
  redirectedBy(igw: InternetGateway, ip: string, reply = false): FirewallHop | undefined {
    const table = gatewayTableOf(this.t, igw);
    const route = table && matchRoute(routesOf(this.t, table), ip);
    if (!route) return undefined;
    if (routeState(this.t, table, route) === "blackhole") this.stop("route-table", short(table), `${ip} matches ${route.destination} in the route table of the internet gateway, whose target ${targetLabel(route)} is gone (blackhole), so it's dropped.`, `The route for ${ip} in the internet gateway's route table is a blackhole.`, { id: table.id, reply, code: "BAD_STATE_ROUTE" });
    this.routed({ table, route }, ip, reply);
    return route.target.type === "firewall-endpoint" ? firewallEndpoint(this.t, route.target.id) : undefined;
  }

  /** From the internet gateway through a firewall endpoint, and on by the route table of the endpoint's subnet, which "directs traffic that's bound for any destination inside the VPC to the destination specification `local`" (vpc-config-route-tables.html). */
  intoFirewall(hop: FirewallHop, to: Node, srcIp: string, ports: Ports): void {
    const { firewall, subnet, endpointId } = hop;
    const ip = to.ip!;
    this.goTo(endpointId);
    // The same rule as in `throughFirewall`.
    if (to.subnet!.id === subnet.id) this.stop("network-firewall", short(firewall), `${short(to.at)} is in ${short(subnet)}, the subnet of the firewall endpoint. An endpoint can't filter traffic into or out of its own subnet, so nothing else belongs in there.`, `The firewall ${short(firewall)} can't filter traffic of its own subnet, ${short(subnet)}.`, { id: firewall.id, code: "NO_PATH" });
    this.networkAcl(subnet, "inbound", srcIp);
    this.firewallAnswer(hop, "request", srcIp, ip, ports);
    this.hops.push(endpointId);
    const found = this.lookup(subnet, ip);
    this.networkAcl(subnet, "outbound", ip);
    const { target } = this.route(found, subnet, ip);
    if (target.type !== "local") {
      const again = target.type === "firewall-endpoint" && target.id === endpointId;
      this.stop("route-table", short(found.table!), again ? `The route table of the firewall subnet ${short(subnet)} sends ${ip} to the firewall endpoint again, so it never gets anywhere.` : `Not simulated: the route table of the firewall subnet ${short(subnet)} sends ${ip} on to ${target.id} instead of straight to it.`, again ? `The firewall subnet ${short(subnet)} sends ${ip} back to its own firewall endpoint.` : `The firewall subnet ${short(subnet)} sends ${ip} on to ${target.id}, which PacketWalk doesn't simulate.`, { id: found.table!.id, code: again ? "NO_PATH" : "not-simulated" });
    }
    this.routed(found, ip);
  }

  /**
   * The way back over the internet, first from the end that was reached and then to the one that asked, as far as they're in the account. Each goes through its VPC's internet gateway, and that one's route table counts for what comes in.
   * "The return traffic from the destination subnet must be routed through the same appliance. Asymmetric routing is not supported" (gateway-route-tables.html), and "subnets whose traffic is redirected to a middlebox appliance can't use a direct route to the internet gateway even when the
   * subnet route table provides one": INGRESS_RTB_TRAFFIC_REDIRECTION, https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html.
   */
  backOverInternet({ from, to, srcIp, dstIp, ports, firewall: out, into }: Leg): void {
    if (to?.subnet) {
      this.networkAcl(to.subnet, "outbound", srcIp, ports);
      if (!into) this.routeBack(to.subnet, srcIp, "internet");
      else {
        const found = this.lookup(to.subnet, srcIp);
        const { target } = this.route(found, to.subnet, srcIp, true);
        const fix = `Its route for ${srcIp} has to go to ${into.endpointId}.`;
        if (target.type === "internet-gateway") this.aroundFirewall(into, `The route table of ${short(to.subnet)} sends the reply straight to the internet gateway`, fix, "INGRESS_RTB_TRAFFIC_REDIRECTION");
        if (target.type !== "firewall-endpoint" || target.id !== into.endpointId) this.aroundFirewall(into, `The route table of ${short(to.subnet)} sends the reply to ${target.type === "local" ? "the VPC itself" : target.id}`, fix);
        this.routed(found, srcIp, true);
        this.networkAcl(into.subnet, "inbound", to.ip!, ports);
        this.firewallAnswer(into, "reply", srcIp, to.ip!, ports);
        this.networkAcl(into.subnet, "outbound", srcIp, ports);
        this.routeBack(into.subnet, srcIp, "internet");
      }
    }
    // A regional NAT gateway is in no subnet, so no route in the table can be for it.
    if (!from?.subnet) return;
    const ip = from.ip!;
    const hop = this.redirectedBy(gatewayOf(this.t, vpcIdOf(from))!, ip, true);
    if (out && !hop) this.aroundFirewall(out, `The internet gateway hands the reply straight to ${short(from.at)}`, `Associate a route table with the internet gateway, and add a route for ${from.subnet.cidr}, the subnet of ${short(from.at)}, to ${out.endpointId}.`);
    if (hop && !out) this.stop("network-firewall", short(hop.firewall), `The internet gateway's route table sends the reply to this firewall, which never saw the request: ${short(from.subnet)} has a route straight to the internet gateway. Network Firewall has to see both directions of a connection, and AWS doesn't support routing them differently. Send the subnet's traffic for the internet to ${hop.endpointId}.`, `The reply to ${short(from.at)} goes through the firewall ${short(hop.firewall)}, but the request went around it. AWS doesn't support that.`, { id: hop.firewall.id, reply: true, code: "INGRESS_RTB_TRAFFIC_REDIRECTION" });
    if (hop && out) {
      if (hop.endpointId !== out.endpointId) this.aroundFirewall(out, `The internet gateway's route table sends the reply to another endpoint, ${hop.endpointId}`, `Send ${from.subnet.cidr} to ${out.endpointId} there.`);
      this.networkAcl(out.subnet, "inbound", dstIp, ports);
      this.firewallAnswer(out, "reply", ip, dstIp, ports);
      this.networkAcl(out.subnet, "outbound", ip, ports);
      this.routeBack(out.subnet, ip, "vpc");
    }
    this.networkAcl(from.subnet, "inbound", dstIp, ports);
  }

  /**
   * Through a gateway endpoint to its service. The addresses stay as they are: the service sees private addresses, and answers from its public ones
   * (vpc-endpoints-s3.html, https://docs.aws.amazon.com/vpc/latest/privatelink/). So the reply meets the subnet's network ACL as coming from there, and needs no route of ours.
   * The endpoint's policy is about requests, not connections: it comes in when a command asks for something (terminal.ts).
   */
  throughEndpoint(from: Node, dstIp: string, srcIp: string, ports: Ports, id: string): void {
    const e = this.t.vpcEndpoints.find((x) => x.id === id)!;
    const service = serviceAt(dstIp)!;
    this.goTo(id);
    // "All instances in the subnets associated with a route table associated with a gateway endpoint automatically use the gateway endpoint" (gateway-endpoints.html). A NAT gateway isn't mentioned.
    if (from.type === "nat") this.stop("vpc-endpoint", short(e), `Not simulated: the NAT gateway's own subnet has the endpoint route, and AWS's documentation doesn't say what happens then. Add the endpoint to the route table of the subnet the traffic starts in, so the NAT gateway isn't needed.`, "PacketWalk doesn't simulate a NAT gateway sending traffic to a gateway endpoint. Associate the instance's own route table with the endpoint.", { id, code: "not-simulated" });
    // "VPC gateway endpoints accept only TCP or ICMP ECHO traffic": https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html
    if (this.req.protocol === "udp") this.stop("vpc-endpoint", short(e), "Gateway endpoints accept only TCP and ping (ICMP echo), so UDP is dropped.", `The gateway endpoint ${short(e)} accepts only TCP and ping.`, { id, code: "VPCE_GATEWAY_PROTOCOL_RESTRICTION" });
    this.step("vpc-endpoint", short(e), `Takes it to ${service.label} without an internet gateway or NAT device. The addresses stay the same.`, "pass", { id });
    this.hops.push(id);
    this.addLeg({ from, via: "vpc", srcIp, dstIp, ports });
    this.reachService(service, srcIp);
  }

  /** At Amazon S3 or DynamoDB, whichever way the traffic came. */
  reachService({ key, label, host }: AwsService, srcIp: string): void {
    const { req } = this;
    this.service = key;
    if (req.protocol !== "icmp" && !(req.protocol === "tcp" && SERVICE_PORTS.includes(this.port))) this.stop("service", label, `PacketWalk simulates ${host} on TCP ports ${SERVICE_PORTS.join(" and ")} only.`, `${label}: only TCP ${SERVICE_PORTS.join(" and ")} is simulated.`, { code: "not-simulated" });
    this.step("service", label, `Answers ${this.traffic}. It sees ${srcIp} as the client.`, "pass");
  }

  /** `staysInside`: the packet gets to it without leaving the gateway's own subnet. */
  throughNat(from: Node, nat: NatGateway, dstIp: string, srcIp: string, ports: Ports, via: Leg["via"], staysInside: boolean): void {
    const gateway = natNode(this.t, nat);
    this.goTo(nat.id);
    if (gateway.subnet && !staysInside) this.networkAcl(gateway.subnet, "inbound", srcIp);
    this.hops.push(nat.id);
    this.addLeg({ from, to: gateway, via, srcIp, dstIp, ports });
    // Its interface has no security group: https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-basics.html
    // It "maps the source private IPv4 address of the instances to the private IPv4 address of the NAT gateway" (vpc-nat-gateway.html), and picks a new port
    // for it: REMAP_EPHEMERAL_PORT on https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html.
    this.step("nat-gateway", short(nat), gateway.ip ? `Changes the source from ${srcIp} to its own private address, ${gateway.ip}, and passes it on.` : `Takes it over from ${srcIp}. A regional NAT gateway is in no subnet, so no network ACL is checked there.`, "pass", { id: nat.id });
    this.send(gateway, dstIp, EPHEMERAL_PORTS.natGateway);
  }

  /**
   * A regional NAT gateway has a route table of its own, "with a pre-configured route to the internet gateway":
   * https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html, which says nothing about traffic to an address inside the VPC.
   */
  sendFromRegional(from: Node, dstIp: string, ports: Ports): void {
    const vpc = this.t.vpcs.find((v) => v.id === vpcIdOf(from));
    if (vpc?.cidrs.some((c) => cidrContains(c, dstIp))) {
      this.stop("nat-gateway", short(from.at), `Not simulated: AWS's documentation doesn't say what a regional NAT gateway does with traffic to ${dstIp}, inside its own VPC.`, "PacketWalk doesn't simulate traffic inside a VPC through a regional NAT gateway.", { id: from.at.id, code: "not-simulated" });
    }
    this.throughInternetGateway(from, dstIp, ports);
  }

  /**
   * Over a VPC peering connection, addresses unchanged. It only takes traffic for the VPC at its other end: "Traffic can traverse this peering connection only if the
   * destination or source address is within the CIDR block of the destination VPC" (PCX_REQUIRES_ADDRESS_IN_VPC_CIDR, explanation-codes.html). That's why there's no
   * way through the peer to a third VPC, or to its internet gateway or NAT gateway: https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html
   */
  throughPeering(from: Node, dstIp: string, srcIp: string, ports: Ports, id: string, groups?: string[]): void {
    const { t } = this;
    const p = t.peeringConnections.find((x) => x.id === id)!;
    const peer = t.vpcs.find((v) => v.id === otherVpcId(p, vpcIdOf(from)))!;
    const extra = { id };
    this.goTo(id);
    if (!peer.cidrs.some((c) => cidrContains(c, dstIp))) {
      this.stop("vpc-peering-connection", short(p), `${dstIp} isn't in ${peer.cidrs.join(" or ")}, the CIDR of ${short(peer)}. A peering connection only reaches the VPC at its other end: not a third VPC behind it, and not the internet through it.`, `${dstIp} isn't in ${short(peer)}, the VPC at the other end of ${short(p)}. Peering isn't transitive.`, { ...extra, code: "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR" });
    }
    // "You cannot connect to or query the Amazon DNS server in a peer VPC" (vpc-peering-basics.html).
    if (dstIp === dnsServerIp(peer)) this.stop("vpc-peering-connection", short(p), `${dstIp} is the Amazon DNS server of ${short(peer)}, which only answers inside its own VPC.`, `The Amazon DNS server of a peer VPC (${dstIp}) can't be reached.`, { ...extra, code: "NO_PATH" });
    this.step("vpc-peering-connection", short(p), `Carries it to ${short(peer)}. The addresses stay the same.`, "pass", extra);
    this.hops.push(id);
    this.arrive(from, dstIp, srcIp, ports, groups, p);
  }

  /**
   * From a subnet into a transit gateway, through its route table, and out into another VPC. Also for a reply (`reply`: the ports it can go to, and `request`: the way the request came).
   * https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
   */
  throughTransit(subnet: Subnet, tgwId: string, srcIp: string, dstIp: string, reply?: Ports, request?: TransitPath): TransitPath {
    const inside = this.intoTransit(subnet, tgwId, srcIp, dstIp, reply);
    const { target } = inside;
    if (isVpcAttachment(target)) return this.exitTransit(inside, target, dstIp, reply, request);
    if (reply) this.stop("transit-gateway-attachment", short(target), `The reply to ${dstIp} goes over ${this.connectionName(target)}, to the network on premises, not to the VPC where the request came from.`, `The request arrives, but the transit gateway sends the reply on premises, over ${this.connectionName(target)}.`, { id: target.id, reply: true, code: "NO_PATH" });
    return this.stop("transit-gateway-attachment", short(target), `Not simulated: traffic that a firewall sends on through a transit gateway to ${isVpnAttachment(target) ? "a VPN connection" : "a Direct Connect gateway"}.`, `PacketWalk doesn't simulate a firewall between a VPC and ${isVpnAttachment(target) ? "a VPN connection" : "a Direct Connect gateway"} on a transit gateway.`, { id: target.id, code: "not-simulated" });
  }
  connectionName(a: TransitGatewayVpnAttachment | TransitGatewayDxAttachment): string {
    if (isDxAttachment(a)) return `the Direct Connect gateway ${short(this.t.dxGateways.find((g) => g.id === a.dxGatewayId)!)}`;
    const c = connectionOf(this.t, a);
    return c ? short(c) : a.vpnConnectionId;
  }

  /** The first half: from a subnet into the transit gateway, and what its route table says. */
  intoTransit(subnet: Subnet, tgwId: string, srcIp: string, dstIp: string, reply?: Ports): { tgw: TransitGateway; entry: Subnet; target: AnyTgwAttachment; route: TgwRoute; table: TransitGatewayRouteTable } {
    const { t } = this;
    const tgw = t.transitGateways.find((g) => g.id === tgwId)!;
    const source = attachmentBetween(t, tgwId, subnet.vpcId)!;
    if (!reply) { this.goTo(tgwId); this.hops.push(tgwId); }
    const at = { id: source.id, reply: !!reply };
    // "Traffic is only forwarded to the transit gateway if the transit gateway has an attachment in the subnet of the same Availability Zone."
    const entry = attachmentSubnets(t, source).find((s) => s.az === subnet.az);
    if (!entry) this.stop("transit-gateway-attachment", short(source), `${short(subnet)} is in ${subnet.az}, where the attachment has no subnet, so nothing there can reach ${short(tgw)}. Add a subnet in ${subnet.az} to the attachment.`, `The attachment to ${short(tgw)} has no subnet in ${subnet.az}, the zone of ${short(subnet)}.`, { ...at, code: "TGW_ROUTE_AZ_RESTRICTION" });
    // On the way in the attachment subnet's inbound rules count and its outbound ones don't, also when the sender is in that subnet. On the way out it's the
    // other way round (see `outOfTransit`): https://docs.aws.amazon.com/vpc/latest/tgw/tgw-nacls.html
    this.networkAcl(entry, "inbound", srcIp, reply);
    this.step("transit-gateway-attachment", short(source), `Takes it into ${short(tgw)} through ${short(entry)} in ${entry.az}.`, "pass", at);
    return { tgw, entry, ...this.transitRoute(tgw, source, dstIp, !!reply) };
  }

  /** The route that a transit gateway takes for what came from `source`: by the route table that attachment is associated with. */
  transitRoute(tgw: TransitGateway, source: AnyTgwAttachment, dstIp: string, reply: boolean): { target: AnyTgwAttachment; route: TgwRoute; table: TransitGatewayRouteTable } {
    const { t } = this;
    const at = { id: source.id, reply };
    const table = t.transitGatewayRouteTables.find((r) => r.id === source.routeTableId);
    if (!table) this.stop("transit-gateway-attachment", short(source), `The attachment isn't associated with a transit gateway route table, so ${short(tgw)} has nowhere to send what comes from it.`, `${short(source)} isn't associated with a transit gateway route table.`, { ...at, code: "TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION" });
    const by = { id: table.id, reply };
    const route = matchTgwRoute(tgwRoutesOf(t, table), dstIp);
    // "They are blocked because there is no route for them in the transit gateway route table" (its example of isolated VPCs).
    // A connection that would propagate it, if it were up.
    const silent = route ? undefined : t.transitGatewayVpnAttachments.flatMap((a) => (table.propagatingIds.includes(a.id) ? connectionOf(t, a) ?? [] : [])).find((c) => !c.staticRoutesOnly && !connectionUp(c) && remoteCidrs(t, c).some((r) => cidrContains(r, dstIp)));
    // The same for a Direct Connect gateway: a virtual interface whose router would advertise it.
    const dark = route || silent ? undefined : t.transitGatewayDxAttachments.filter((a) => table.propagatingIds.includes(a.id)).flatMap((a) => vifsOfDxGateway(t, a.dxGatewayId)).find((v) => !vifUp(t, v) && siteCidrsOf(t, v).some((r) => cidrContains(r, dstIp)));
    if (dark) this.stop("transit-gateway-route-table", short(table), `No route for ${dstIp} in the transit gateway route table that ${short(source)} is associated with, so it's dropped. The virtual interface ${short(dark)} is down. What its router advertises is propagated once it's up.`, `The transit gateway route table ${short(table)} has no route to ${dstIp}. The virtual interface ${short(dark)} is down.`, { ...by, code: "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT" });
    if (!route) this.stop("transit-gateway-route-table", short(table), `No route for ${dstIp} in the transit gateway route table that ${short(source)} is associated with, so it's dropped.${silent ? ` Both tunnels of ${short(silent)} are down. Its routes are propagated once one is up.` : ""}`, `The transit gateway route table ${short(table)} has no route to ${dstIp}.${silent ? ` The VPN connection ${short(silent)} is down.` : ""}`, { ...by, code: "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT" });
    const target = anyAttachment(t, route.attachmentId);
    // A connection that's down makes its static route a blackhole: say why.
    const vpn = target && isVpnAttachment(target) ? connectionOf(t, target) : undefined;
    if (vpn && !connectionUp(vpn)) {
      this.step("transit-gateway-route-table", short(table), `${dstIp} matches ${route.destination} (${route.type}), over ${short(vpn)}.`, "info", by);
      this.tunnelsDown(vpn, reply);
    }
    if (!target || route.state === "blackhole") this.stop("transit-gateway-route-table", short(table), `${dstIp} matches ${route.destination}, a blackhole route${route.attachmentId ? ` (its attachment ${route.attachmentId} is gone)` : ""}, so it's dropped.`, `The transit gateway route table ${short(table)} has a blackhole route for ${dstIp}.`, { ...by, code: "TGW_RTB_BAD_STATE_ROUTE" });
    const place = isVpnAttachment(source) ? "VPN connection" : isDxAttachment(source) ? "Direct Connect gateway" : "VPC";
    // "The Site-to-Site VPN, which is the backup route, will only display when the Direct Connect gateway is no longer advertised."
    const spare = isDxAttachment(target) && route.type === "propagated" ? t.transitGatewayVpnAttachments.filter((a) => table.propagatingIds.includes(a.id)).flatMap((a) => connectionOf(t, a) ?? []).find((c) => !c.staticRoutesOnly && connectionUp(c) && remoteCidrs(t, c).includes(route.destination)) : undefined;
    if (target.id === source.id) this.stop("transit-gateway-route-table", short(table), `Not simulated: ${dstIp} matches ${route.destination}, back to the ${place} it came from. AWS's documentation doesn't say what happens then.`, `PacketWalk doesn't simulate a transit gateway sending traffic back to the ${place} it came from.`, { ...by, code: "not-simulated" });
    this.step("transit-gateway-route-table", short(table), `${dstIp} matches ${route.destination} (${route.type}), attachment ${short(target)}${vpn ? `, the VPN connection ${short(vpn)}` : isDxAttachment(target) ? `, ${this.connectionName(target)}` : ""}.${spare ? ` ${short(spare)} advertises the same block, but Direct Connect is preferred over VPN.` : ""}`, "pass", by);
    return { target, route, table };
  }

  /**
   * The second half, for a VPC: which subnet the traffic comes out in.
   * Appliance mode: "The transit gateway uses the same network interface for the return traffic" (how-transit-gateways-work.html).
   */
  exitTransit({ tgw, entry }: { tgw: TransitGateway; entry: Subnet }, target: TransitGatewayAttachment, dstIp: string, reply?: Ports, request?: TransitPath): TransitPath {
    const { t } = this;
    const same = target.applianceMode ? passInto(request, target) : undefined;
    const { exit, why, random } = same ? { exit: same.exit, why: ", in appliance mode the same one as for the request", random: false } : this.transitZone(target, entry.az, dstIp);
    this.step("transit-gateway-attachment", short(target), `Lets it out into ${short(t.vpcs.find((v) => v.id === target.vpcId)!)} through ${short(exit)} in ${exit.az}${why}.`, "pass", { id: target.id, reply: !!reply });
    return { tgw, target, entry, exit, ...(random ? { random } : {}) };
  }

  /**
   * Where a transit gateway lets traffic out: in the zone it came from, or, when the attachment isn't there, in "a random Availability Zone where the attachment is present" (how-transit-gateways-work.html).
   * In appliance mode: https://docs.aws.amazon.com/vpc/latest/tgw/tgw-vpc-attachments.html
   * - Source and destination in the same zone, and the attachment too: that zone (scenario 1). A destination "without Availability Zone information (for example, internet-bound traffic)": the source's (scenario 3).
   * - In different zones, or the attachment isn't in the source's: a flow hash picks one (scenarios 2 and 4).
   * - "Route propagation must be enabled for the transit gateway route table associated with the appliance-mode VPC attachment. Without propagation, the transit gateway cannot determine the source and destination Availability Zones", and it's always the flow hash. The page doesn't say what
   *   happens when only some VPCs propagate to that table: counted as the flow hash for those that don't.
   * Where AWS could pick any, PacketWalk takes the sender's zone, or else the first, and says so.
   */
  transitZone(target: TransitGatewayAttachment, az: string, dstIp: string): { exit: Subnet; why: string; random: boolean } {
    const { t } = this;
    const zones = attachmentSubnets(t, target);
    const same = zones.find((s) => s.az === az);
    const exit = same ?? zones[0];
    const several = zones.length > 1;
    if (target.applianceMode && several) {
      const table = t.transitGatewayRouteTables.find((r) => r.id === target.routeTableId);
      const route = table && matchTgwRoute(tgwRoutesOf(t, table), dstIp);
      const inside = (vpcId?: string) => t.subnets.find((s) => s.vpcId === vpcId && cidrContains(s.cidr, dstIp))?.az;
      const goal = inside(target.vpcId) ?? inside(t.transitGatewayAttachments.find((a) => a.id === route?.attachmentId)?.vpcId);
      const known = !!table?.propagatingIds.length && !(goal && route?.type === "static");
      if (!same || !known || (goal && goal !== az)) return { exit, why: ` (appliance mode: a flow hash picks the zone on AWS${known ? "" : ", because no routes are propagated that tell it the zones"}, and this is one it can pick)`, random: false };
    }
    return { exit, why: same ? "" : ` (the attachment isn't in ${az}${several ? ", so AWS picks one of its zones at random" : ""})`, random: !same && several && !target.applianceMode };
  }

  /** From another VPC straight to an internet gateway. The guide's example of centralized outbound routing: "the internet gateway drops the traffic because the instances don't have public IP addresses". */
  noPublicAddress(subnet: Subnet, srcIp: string): never {
    const igw = gatewayOf(this.t, subnet.vpcId)!;
    this.goTo(igw.id);
    return this.stop("internet-gateway", short(igw), `${srcIp} comes from another VPC and has no public address here, so the internet gateway drops it. ${this.inspectedBy ? `Send it from ${short(subnet)} to a NAT gateway instead.` : "Attach the VPC through a private subnet whose route goes to a NAT gateway."}`, `${short(subnet)} sends traffic from the transit gateway straight to the internet gateway, which drops it.`, { id: igw.id, code: "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS" });
  }

  /** From an attachment's subnet on, by that subnet's own route table: "traffic follows the routes defined in the subnet route table where these Transit Gateway ENIs are present" (using-nat-gateway-for-centralized-egress.html, AWS's multi-VPC whitepaper). */
  outOfTransit(from: Node | undefined, via: TransitPath | (HubPath & { exit: Subnet }), dstIp: string, srcIp: string, ports: Ports): void {
    const { t } = this;
    const { exit } = via;
    if (cidrContains(exit.cidr, dstIp)) {
      this.step("network-acl", short(exit), `${dstIp} is in the attachment's own subnet, so no network ACL is checked on the way out of the transit gateway.`, "info", { id: networkAclFor(t, exit)?.id });
      return this.arrive(from, dstIp, srcIp, ports, undefined, via);
    }
    this.networkAcl(exit, "outbound", dstIp);
    const found = this.lookup(exit, dstIp);
    const route = this.route(found, exit, dstIp);
    this.routed(found, dstIp);
    const { type } = route.target;
    if (type === "local") return this.arrive(from, dstIp, srcIp, ports, undefined, via);
    // From on premises to an internet gateway, virtual private gateway or gateway endpoint it's the same as from another VPC. The rest is left out.
    if ((!from || isHub(via)) && !["internet-gateway", "vpn-gateway", "vpc-endpoint"].includes(type)) return this.stop("route-table", short(found.table!), `Not simulated: traffic from on premises that ${short(exit)} sends on to ${targetLabel(route)}. PacketWalk only follows it to addresses in the VPC itself.`, `PacketWalk doesn't simulate traffic from on premises going on through ${type === "firewall-endpoint" ? "a firewall" : type === "nat-gateway" ? "a NAT gateway" : "the VPC"}.`, { id: found.table!.id, code: "not-simulated" });
    if (type === "nat-gateway") {
      const nat = t.natGateways.find((n) => n.id === targetLabel(route))!;
      if (nat.availabilityMode === "regional") this.stop("nat-gateway", short(nat), "Not simulated: replies would need a route to the transit gateway in the regional NAT gateway's own route table, which PacketWalk doesn't have. Use a zonal NAT gateway here.", "PacketWalk doesn't simulate traffic from a transit gateway through a regional NAT gateway.", { id: nat.id, code: "not-simulated" });
      return this.throughNat(from!, nat, dstIp, srcIp, ports, via, nat.subnetId === exit.id);
    }
    if (type === "internet-gateway") return this.noPublicAddress(exit, srcIp);
    if (type === "vpn-gateway") return this.notFromThisVpc(targetLabel(route), srcIp);
    // "Endpoint connections cannot be extended out of a VPC. Resources on the other side of a [...] transit gateway [...] cannot use a gateway endpoint" (vpc-endpoints-s3.html).
    if (type === "vpc-endpoint") {
      const e = t.vpcEndpoints.find((x) => x.id === targetLabel(route))!;
      this.goTo(e.id);
      this.stop("vpc-endpoint", short(e), `${srcIp} is in another VPC. A gateway endpoint only serves its own VPC: nothing on the other side of a transit gateway can use it.`, `The gateway endpoint ${short(e)} can't be used through a transit gateway.`, { id: e.id, code: "NO_PATH" });
    }
    const id = targetLabel(route);
    // Only a transit path is left: see above.
    const { tgw } = via as TransitPath;
    if (type === "firewall-endpoint") return this.throughFirewall(from!, dstIp, srcIp, ports, id, via as TransitPath);
    if (id === tgw.id) this.stop("route-table", short(found.table!), `The attachment's own subnet sends ${dstIp} back to ${short(tgw)}, so it never gets anywhere.`, `${short(exit)} sends ${dstIp} back to the transit gateway it came from.`, { id: found.table!.id, code: "NO_PATH" });
    this.stop("route-table", short(found.table!), `Not simulated: AWS's documentation doesn't say what happens to traffic from a transit gateway that the VPC sends on to ${id}.`, "PacketWalk doesn't simulate traffic from a transit gateway going on to a peering connection or another transit gateway.", { id: found.table!.id, code: "not-simulated" });
  }

  /**
   * To a virtual private gateway, by a route, and over one of its VPN connections or a private virtual interface. Pages are in https://docs.aws.amazon.com/vpn/latest/s2svpn/.
   * - "Only IP prefixes that are known to the virtual private gateway, whether through BGP advertisements or a static route entry, can receive traffic from your VPC" (vpn-route-priority.html). So a route in the VPC alone isn't enough.
   * - No address is changed, also for a NAT gateway: "traffic to the destination will come from the private IP address" of the NAT gateway, public or private (https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html).
   */
  throughVpn(from: Node, dstIp: string, srcIp: string, ports: Ports, id: string): void {
    const { t } = this;
    const gateway = t.vpnGateways.find((g) => g.id === id)!;
    const extra = { id };
    this.goTo(id);
    const route = matchVpnRoute(vpnGatewayRoutes(t, id), dstIp);
    if (!route) this.noVpnRoute(gateway, dstIp);
    const { connection: vpn } = route;
    this.oneSite(gateway, route);
    this.step("vpn-gateway", short(gateway), `${dstIp} matches ${this.knownBy(gateway, route)}`, "pass", extra);
    this.hops.push(id, vpn.id);
    this.addLeg({ from, via: { vpn, gateway }, srcIp, dstIp, ports });
    this.intoSite(vpn, srcIp, dstIp);
  }

  /** Two sites that advertise the same prefix over Direct Connect: which one AWS would send to depends on the flow (ECMP, see `knownBy`). */
  oneSite(gateway: VpnGateway, { destination, connection, tied }: VpnRoute & { tied?: VpnRoute }, reply = false): void {
    if (!tied || !isVif(connection) || siteOf(this.t, tied.connection)?.id === siteOf(this.t, connection)?.id) return;
    this.stop("vpn-gateway", short(gateway), `Not simulated: ${short(connection)} and ${short(tied.connection)} both advertise ${destination}, so AWS shares the traffic between them (ECMP). In PacketWalk the networks behind two customer gateways are separate ones.`, `Two sites advertise ${destination}, which PacketWalk doesn't simulate.`, { id: gateway.id, reply, code: "not-simulated" });
  }

  /**
   * A route of a virtual private gateway, and why it's the one. For the same prefix, "BGP propagated routes from an Direct Connect connection" come before static and BGP routes of VPN connections (vpn-route-priority.html).
   * "AWS uses equal-cost multi-path (ECMP) routing across multiple transit or private virtual interfaces when prefixes have the same AS_PATH length and BGP attributes": https://docs.aws.amazon.com/directconnect/latest/UserGuide/routing-and-bgp.html
   */
  knownBy(gateway: VpnGateway, { destination, connection, tied }: VpnRoute & { tied?: VpnRoute }): string {
    if (!isVif(connection)) return `${destination}, ${connection.staticRoutesOnly ? "a static route" : "advertised with BGP"}, over ${short(connection)}.`;
    const spare = vpnGatewayRoutes(this.t, gateway.id).find((r) => r.destination === destination && !isVif(r.connection));
    return `${destination}, advertised with BGP over Direct Connect, on ${short(connection)}.${spare ? ` ${short(spare.connection)} has the same prefix, but Direct Connect is preferred over VPN.` : ""}${tied ? ` ${short(tied.connection)} has the same route, so AWS shares the traffic between them (ECMP), and this connection could use the other.` : ""}`;
  }

  /** Over the tunnel or the virtual interface, to a host behind the customer gateway. */
  intoSite(vpn: SiteLink, srcIp: string, dstIp: string): void {
    const cgw = siteOf(this.t, vpn)!;
    this.overLink(vpn, cgw, false, true);
    const across = isVif(vpn) ? vpcAcross(this.t, vpn, dstIp) : undefined;
    if (across) this.turnedRound(vpn as VirtualInterface, across, dstIp);
    this.goTo(cgw.id);
    const host = cgw.site.hosts.find((h) => h.ip === dstIp);
    if (!host) this.stop("on-premises", dstIp, cgw.site.cidrs.some((c) => cidrContains(c, dstIp)) ? `Nothing in the network behind ${short(cgw)} has the address ${dstIp}.` : `${dstIp} isn't in the network behind ${short(cgw)}: that has ${cgw.site.cidrs.join(", ") || "no CIDR blocks"}.`, `Nothing answers at ${dstIp}.`, { id: cgw.id, code: "NO_PATH" });
    this.goTo(host.id);
    this.onPremises = { host, sourceIp: srcIp };
  }

  /** From one VPC to another behind the same Direct Connect gateway, by a wide block that the site advertises: see `vpcAcross`. */
  turnedRound(vif: VirtualInterface, { vpcId, advertised }: { vpcId: string; advertised: string }, dstIp: string): never {
    const dxg = this.t.dxGateways.find((g) => g.id === vif.dxGatewayId)!, name = short(this.t.vpcs.find((v) => v.id === vpcId)!);
    return this.stop("direct-connect-gateway", short(dxg), `Not simulated: ${dstIp} is in ${name}, which is behind the same Direct Connect gateway, and the network on premises advertises ${advertised}, which includes it. On AWS two VPCs can reach each other this way, without the traffic going on premises. To keep them apart, advertise more specific blocks that don't overlap with the VPCs.`, `${dstIp} is in another VPC behind the Direct Connect gateway ${short(dxg)}. AWS can let the two talk to each other, which PacketWalk doesn't simulate.`, { id: dxg.id, code: "not-simulated" });
  }

  /**
   * Two sites on one virtual private gateway: "This enables your sites to communicate with each other, and not just with the resources in your VPC", with "a unique Border Gateway Protocol (BGP) Autonomous System Number (ASN) for each customer gateway" and dynamic routing. "Sites that use Direct Connect connections to the virtual
   * private gateway can also be part": https://docs.aws.amazon.com/vpn/latest/s2svpn/VPN_CloudHub.html. Not through a Direct Connect gateway: no "direct communication between the virtual interfaces that are attached to a single Direct Connect gateway and a VPN connection on a virtual private gateway"
   * (https://docs.aws.amazon.com/directconnect/latest/UserGuide/virtualgateways.html).
   */
  cloudHub(cgw: CustomerGateway, dst: string): void {
    const { t } = this;
    const straight = (x: SiteLink) => (linkUp(t, x) ? x.vpnGatewayId : undefined);
    const route = matchVpnRoute(deviceRoutesOf(t, cgw), dst);
    for (const mine of linksOfCustomer(t, cgw.id)) {
      const gateway = t.vpnGateways.find((g) => g.id === straight(mine));
      if (!gateway || (route && route.gatewayId !== gateway.id) || t.vpcs.some((v) => v.id === gateway.vpcId && v.cidrs.some((c) => cidrContains(c, dst)))) continue;
      const other = linksOfGateway(t, gateway.id).find((x) => straight(x) && siteOf(t, x)?.id !== cgw.id && siteOf(t, x)?.site.cidrs.some((c) => cidrContains(c, dst)));
      if (other) this.stop("vpn-gateway", short(gateway), `Not simulated: ${dst} is in the network behind ${short(siteOf(t, other)!)}, another site on this virtual private gateway. AWS can carry traffic between the two, which it calls VPN CloudHub. Every VPN connection then needs dynamic routing (BGP), and every customer gateway an ASN of its own.`, "PacketWalk doesn't simulate traffic between two sites on premises.", { id: gateway.id, code: "not-simulated" });
    }
  }

  /**
   * With ECMP a transit gateway uses both tunnels of a connection, each flow in one of them; "to use ECMP, the VPN connection must be configured for dynamic routing" (https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-limits.html).
   * Which one a flow gets isn't documented: here it's the first that's up. `byAws`: AWS sends, not the device, which picks its own.
   */
  overTunnel(vpn: VpnConnection, cgw: CustomerGateway, reply = false, byAws = false) {
    const tunnel = activeTunnel(vpn)!;
    const shared = byAws && !vpn.staticRoutesOnly && vpn.tunnels.every((n) => n.up) && this.t.transitGateways.some((g) => g.id === vpn.transitGatewayId && g.vpnEcmp !== false);
    this.step("vpn-connection", short(vpn), `Goes ${reply ? "back " : ""}through tunnel ${tunnel.n} (AWS's end is ${tunnel.outsideIp}, the customer gateway device's ${cgw.ipAddress}), encrypted.${shared ? " ECMP is on, so AWS spreads its connections over both tunnels, and this one could use the other." : ""}`, "pass", { id: vpn.id, reply });
  }

  overLink(link: SiteLink, cgw: CustomerGateway, reply = false, byAws = false) {
    if (isVif(link)) this.overVif(link, reply);
    else this.overTunnel(link, cgw, reply, byAws);
  }

  /** Over Direct Connect: a VLAN on the connection, and through the Direct Connect gateway if the virtual interface ends at one. That "supports communication between attached private virtual interfaces and associated virtual private gateways only" (https://docs.aws.amazon.com/directconnect/latest/UserGuide/virtualgateways.html), and between "attached transit virtual interfaces and associated Transit Gateways" (direct-connect-transit-gateways.html there). */
  overVif(vif: VirtualInterface, reply = false) {
    const line = dxConnectionOf(this.t, vif)!;
    const dxg = this.t.dxGateways.find((g) => g.id === vif.dxGatewayId);
    this.step("virtual-interface", short(vif), `Goes ${reply ? "back " : ""}over the ${vif.type === "transit" ? "transit" : "private"} virtual interface, VLAN ${vif.vlan} on ${short(line)} at ${line.location}${dxg ? `, by way of the Direct Connect gateway ${short(dxg)}` : ""}. It never touches the internet.`, "pass", { id: vif.id, reply });
  }

  /** Why a virtual interface that would have led there isn't in use. */
  vifDown(vif: VirtualInterface, reply = false): never {
    const line = dxConnectionOf(this.t, vif)!;
    const why = line.linkUp ? "its BGP session is down, because the router on premises isn't configured for it" : `its connection ${short(line)} has no link: the cross connect at ${line.location} isn't there or has failed`;
    return this.stop("virtual-interface", short(vif), `The virtual interface is down: ${why}. There's no other way to get there.`, reply ? `The request arrives, but the reply is lost: the virtual interface ${short(vif)} is down.` : `The virtual interface ${short(vif)} is down.`, { id: vif.id, reply, code: "NO_PATH" });
  }

  /** BAD_STATE_VPN is "This VPN connection is not in a functional state" (https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html). */
  tunnelsDown(vpn: VpnConnection, reply = false): never {
    return this.stop("vpn-connection", short(vpn), "Both of its tunnels are down, so nothing gets through. The customer gateway device has to be configured, and bring them up.", reply ? `The request arrives, but the reply is lost: both tunnels of ${short(vpn)} are down.` : `Both tunnels of ${short(vpn)} are down.`, { id: vpn.id, reply, code: "BAD_STATE_VPN" });
  }

  /**
   * Which virtual interface a Direct Connect gateway takes for what a transit gateway sends it. For the same prefix on several, "a single Direct Connect gateway supports ECMP across multiple transit virtual interfaces" (how-transit-gateways-work.html).
   * A static route in the transit gateway can send it more than the routers on premises advertise. No page says what the Direct Connect gateway does with that: here it's dropped, and there's nothing at such an address anyway.
   */
  overDxGateway(target: TransitGatewayDxAttachment, dstIp: string, reply = false): VirtualInterface {
    const { t } = this;
    const dxg = t.dxGateways.find((g) => g.id === target.dxGatewayId)!;
    const at = { id: dxg.id, reply };
    const vifs = vifsOfDxGateway(t, dxg.id);
    const known = vifs.flatMap((vif) => siteCidrsOf(t, vif).filter((c) => cidrContains(c, dstIp)).map((destination) => ({ vif, destination })));
    const live = known.filter((r) => vifUp(t, r.vif)).sort((a, b) => Number(b.destination.split("/")[1]) - Number(a.destination.split("/")[1]));
    const best = live[0];
    if (!best) {
      if (known.length) this.vifDown(known[0].vif, reply);
      const text = `the Direct Connect gateway ${short(dxg)} knows no route to ${dstIp}.`;
      this.stop("direct-connect-gateway", short(dxg), vifs.length ? `None of the routers behind its virtual interfaces advertises a block with ${dstIp}, so there's nowhere to send it.` : "It has no virtual interface, so nothing is behind it yet.", reply ? `The request arrives, but the reply is lost: ${text}` : text[0].toUpperCase() + text.slice(1), { ...at, code: "NO_PATH" });
    }
    const others = live.filter((r) => r.destination === best.destination && r.vif.id !== best.vif.id).map((r) => r.vif);
    const apart = others.find((v) => v.customerGatewayId !== best.vif.customerGatewayId);
    if (apart) this.twoSites("direct-connect-gateway", dxg, best.vif, apart, best.destination, reply);
    this.step("direct-connect-gateway", short(dxg), `${dstIp} matches ${best.destination}, advertised with BGP on ${short(best.vif)}.${others.length ? ` ${others.map(short).join(", ")} ${others.length > 1 ? "have" : "has"} the same route, so AWS shares the traffic between them (ECMP), and this connection could use another one.` : ""}`, "pass", at);
    return best.vif;
  }

  /** Two sites that advertise one prefix over Direct Connect. */
  twoSites(kind: AwsStepKind, at: { id: string } & Parameters<typeof short>[0], a: SiteLink, b: SiteLink, destination: string, reply: boolean): never {
    return this.stop(kind, short(at), `Not simulated: ${short(a)} and ${short(b)} both advertise ${destination}, so AWS can use either. In PacketWalk the networks behind two customer gateways are separate ones.`, `Two sites advertise ${destination}, which PacketWalk doesn't simulate.`, { id: at.id, reply, code: "not-simulated" });
  }

  /** Several Direct Connect gateways with the same route: fine if they all lead to one site. */
  oneSiteBehind(target: TransitGatewayDxAttachment, { route, table }: { route: TgwRoute; table: TransitGatewayRouteTable }, vif: VirtualInterface, reply = false): void {
    const { t } = this;
    if (route.type === "static") return;
    // Those that share the traffic, and those that lost to the older one, which "AWS can't guarantee" either.
    const apart = t.transitGatewayDxAttachments.filter((a) => a.id !== target.id && a.transitGatewayId === target.transitGatewayId && table.propagatingIds.includes(a.id))
      .flatMap((a) => vifsOfDxGateway(t, a.dxGatewayId)).find((v) => vifUp(t, v) && siteCidrsOf(t, v).includes(route.destination) && v.customerGatewayId !== vif.customerGatewayId);
    if (apart) this.twoSites("transit-gateway-attachment", target, vif, apart, route.destination, reply);
  }

  /**
   * From a transit gateway over a VPN connection, or to a Direct Connect gateway. "Static routes in a transit gateway route table that target a VPN attachment are not filtered by the Site-to-Site VPN" (https://docs.aws.amazon.com/vpc/latest/tgw/tgw-vpn-attachments.html):
   * unlike with a virtual private gateway, whatever the route table sends there goes into the tunnel.
   */
  transitToSite(from: Node, { tgw, route, table }: { tgw: TransitGateway; route: TgwRoute; table: TransitGatewayRouteTable }, target: TransitGatewayVpnAttachment | TransitGatewayDxAttachment, dstIp: string, srcIp: string, ports: Ports): void {
    const { t } = this;
    if (isDxAttachment(target)) {
      this.step("transit-gateway-attachment", short(target), `Sends it to ${this.connectionName(target)}.${this.sharedBy(route)}`, "pass", { id: target.id });
      const vif = this.overDxGateway(target, dstIp);
      this.oneSiteBehind(target, { route, table }, vif);
      this.hops.push(vif.id);
      this.addLeg({ from, via: { hub: tgw, site: vif }, srcIp, dstIp, ports });
      return this.intoSite(vif, srcIp, dstIp);
    }
    const vpn = connectionOf(t, target)!;
    // With ECMP over several connections. They all have to end at one device: two customer gateways are two separate networks here.
    const others = (route.also ?? []).flatMap((id) => { const a = anyAttachment(t, id); const c = a && isVpnAttachment(a) ? connectionOf(t, a) : undefined; return c ? [c] : []; });
    const apart = others.find((c) => c.customerGatewayId !== vpn.customerGatewayId);
    if (apart) this.stop("transit-gateway-attachment", short(target), `Not simulated: ${short(vpn)} and ${short(apart)} both advertise ${route.destination} with the same ASN, so AWS shares the traffic between them (ECMP). In PacketWalk the networks behind two customer gateways are separate ones. Use two connections to one customer gateway.`, `Two customer gateways advertise ${route.destination}, which PacketWalk doesn't simulate.`, { id: target.id, code: "not-simulated" });
    this.step("transit-gateway-attachment", short(target), `Sends it over ${short(vpn)}.${others.length ? ` ${others.map(short).join(", ")} ${others.length > 1 ? "have" : "has"} the same route, so AWS shares the traffic between them (ECMP), and this connection could use another one.` : ""}`, "pass", { id: target.id });
    this.hops.push(vpn.id);
    this.addLeg({ from, via: { hub: tgw, site: vpn }, srcIp, dstIp, ports });
    this.intoSite(vpn, srcIp, dstIp);
  }

  /**
   * From a VPN connection or a virtual interface into a transit gateway, and out into a VPC. The guide doesn't say in which zone that is for traffic without one: here it's the destination's own if the attachment is there, or else the attachment's first.
   */
  transitFromSite(link: SiteLink, hubId: string, dstIp: string, reply = false): HubPath & { target: TransitGatewayAttachment; exit: Subnet } {
    const { t } = this;
    const hub = t.transitGateways.find((g) => g.id === hubId)!;
    const source = isVif(link) ? dxAttachmentBetween(t, link.dxGatewayId, hubId)! : vpnAttachmentOf(t, link)!;
    this.step("transit-gateway-attachment", short(source), `Takes it into ${short(hub)}.`, "pass", { id: source.id, reply });
    const { target } = this.transitRoute(hub, source, dstIp, reply);
    if (!isVpcAttachment(target)) return this.stop("transit-gateway-attachment", short(target), `Not simulated: ${dstIp} leads over ${isVpnAttachment(target) ? `${isVif(link) ? "a" : "another"} VPN connection, ` : ""}${this.connectionName(target)}. AWS can carry traffic between two sites this way.`, "PacketWalk doesn't simulate traffic between two sites on premises.", { id: target.id, reply, code: "not-simulated" });
    const zones = attachmentSubnets(t, target);
    const az = t.subnets.find((s) => s.vpcId === target.vpcId && cidrContains(s.cidr, dstIp))?.az;
    const exit = zones.find((s) => s.az === az) ?? zones[0];
    this.step("transit-gateway-attachment", short(target), `Lets it out into ${short(t.vpcs.find((v) => v.id === target.vpcId)!)} through ${short(exit)} in ${exit.az}${zones.length > 1 ? ` (traffic from ${isVif(link) ? "Direct Connect" : "a VPN connection"} has no zone, and AWS doesn't document which one it picks)` : ""}.`, "pass", { id: target.id, reply });
    return { hub, site: link, target, exit };
  }

  /** The way back over a VPN connection or Direct Connect on a transit gateway, to the VPC or to the site. */
  backOverHub({ from, to, srcIp, dstIp, ports }: Leg, via: HubPath): void {
    const { t } = this;
    const { hub, site } = via;
    const cgw = siteOf(t, site)!;
    if (from) {
      const over = this.deviceRoute(cgw, srcIp, { connection: site, ...(isVif(site) ? { gatewayId: hub.id } : {}) }).connection;
      this.overLink(over, cgw, true);
      const { target, exit } = this.transitFromSite(over, hub.id, srcIp, true);
      const home = vpcIdOf(from);
      if (target.vpcId !== home) this.stop("transit-gateway-attachment", short(target), `The reply to ${srcIp} ends up in ${short(t.vpcs.find((v) => v.id === target.vpcId)!)}, not in ${short(t.vpcs.find((v) => v.id === home)!)}, where the request came from.`, "The request arrives, but the transit gateway sends the reply to another VPC.", { id: target.id, reply: true, code: "NO_PATH" });
      // The attachment subnet's rules, as in `replyAcross` and `back`: https://docs.aws.amazon.com/vpc/latest/tgw/tgw-nacls.html
      if (exit.id === from.subnet?.id) { this.step("network-acl", short(exit), `${srcIp} is in the attachment's own subnet, so no network ACL is checked on the way out of the transit gateway.`, "info", { id: networkAclFor(t, exit)?.id, reply: true }); return; }
      this.networkAcl(exit, "outbound", srcIp, ports);
      this.routeBack(exit, srcIp, "vpc");
      if (from.subnet) this.networkAcl(from.subnet, "inbound", dstIp, ports);
      return;
    }
    const { subnet } = to!;
    this.networkAcl(subnet!, "outbound", srcIp, ports);
    this.routeBack(subnet!, srcIp, via);
    const { target, route, table } = this.intoTransit(subnet!, hub.id, dstIp, srcIp, ports);
    if (isDxAttachment(target)) this.step("transit-gateway-attachment", short(target), `Sends it to ${this.connectionName(target)}.${this.sharedBy(route)}`, "pass", { id: target.id, reply: true });
    const back = isVpnAttachment(target) ? connectionOf(t, target) : isDxAttachment(target) ? this.overDxGateway(target, srcIp, true) : undefined;
    if (isDxAttachment(target)) this.oneSiteBehind(target, { route, table }, back as VirtualInterface, true);
    // Another connection to the same device will do, or Direct Connect instead of VPN: "allow asymmetric routing" (vpn-route-priority.html).
    if (back?.customerGatewayId !== cgw.id) this.stop("transit-gateway-attachment", short(target), `The reply to ${srcIp} goes ${back ? `over ${short(back)}, to another network on premises` : "into a VPC"}, not to ${short(cgw)}, where the request came from.`, `The request arrives, but the transit gateway sends the reply somewhere else than ${short(cgw)}.`, { id: target.id, reply: true, code: "NO_PATH" });
    if (!isVif(back)) this.step("transit-gateway-attachment", short(target), `Sends it over ${short(back)}.${this.detour(site, back)}`, "pass", { id: target.id, reply: true });
    else if (this.detour(site, back)) this.step("transit-gateway-attachment", short(target), this.detour(site, back).trim(), "info", { id: target.id, reply: true });
    this.overLink(back, cgw, true, true);
  }

  /** ECMP over several attachments to Direct Connect gateways, which needs no setting. */
  sharedBy(route: TgwRoute): string {
    const names = (route.also ?? []).flatMap((id) => { const a = anyAttachment(this.t, id); return a && isDxAttachment(a) ? [this.connectionName(a)] : []; });
    return names.length ? ` The transit gateway has the same route to ${names.join(", ")}, so AWS shares the traffic between them (ECMP), and this connection could go that way.` : "";
  }

  /** The gateway knows no way to an address on premises: why. */
  noVpnRoute(gateway: VpnGateway, ip: string, reply = false): never {
    const { t } = this;
    const all = connectionsOfGateway(t, gateway.id);
    const summed = (text: string) => (reply ? `The request arrives, but the reply is lost: ${text}` : text[0].toUpperCase() + text.slice(1));
    const down = all.find((c) => !connectionUp(c) && remoteCidrs(t, c).some((r) => cidrContains(r, ip)));
    if (down) this.tunnelsDown(down, reply);
    const vifs = vifsOfVpnGateway(t, gateway.id), dark = vifs.find((v) => !vifUp(t, v) && siteCidrsOf(t, v).some((r) => cidrContains(r, ip)));
    if (dark) this.vifDown(dark, reply);
    if (vifs.length) this.stop("vpn-gateway", short(gateway), `Neither a VPN connection nor a virtual interface of the gateway has a route for ${ip}, so it's dropped. A virtual private gateway only sends on what's for a prefix it knows, and no router on premises advertises this one.`, summed(`the virtual private gateway ${short(gateway)} knows no route to ${ip}.`), { id: gateway.id, reply, code: "NO_PATH" });
    const fix = !all.length ? "It has no VPN connection or virtual interface yet." : all.length === 1 ? (all[0].staticRoutesOnly ? `Add the on-premises block to the static routes of ${short(all[0])}.` : `The customer gateway device of ${short(all[0])} doesn't advertise it.`) : "Add the on-premises block to the static routes of the right connection, or advertise it with BGP.";
    return this.stop("vpn-gateway", short(gateway), `No VPN connection of the gateway has a route for ${ip}, neither static nor with BGP, so it's dropped. A virtual private gateway only sends on what's for a prefix it knows. ${fix}`, summed(`the virtual private gateway ${short(gateway)} knows no route to ${ip}.`), { id: gateway.id, reply, code: "NO_PATH" });
  }

  /** "Virtual private gateways can't accept outbound traffic if the source address does not belong to a network interface in the VPC with an available attachment" (explanation-codes.html). */
  notFromThisVpc(id: string, srcIp: string): never {
    const gateway = this.t.vpnGateways.find((g) => g.id === id)!;
    this.goTo(id);
    return this.stop("vpn-gateway", short(gateway), `${srcIp} comes from another VPC. A virtual private gateway only takes traffic from network interfaces in its own VPC.`, `The virtual private gateway ${short(gateway)} can't be used from another VPC.`, { id, code: "VGW_PRIVATE_IP_ASSOCIATION_FOR_EGRESS" });
  }

  /** On premises, at the customer gateway device: which connection leads to an address in AWS. `reply`: the one the request came over, and the gateway it came through if that's a virtual interface or leads to a virtual private gateway. */
  deviceRoute(cgw: CustomerGateway, ip: string, reply?: { connection: SiteLink; gatewayId?: string }): VpnRoute {
    const { t } = this;
    const extra = { id: cgw.id, reply: !!reply };
    const summed = (text: string) => (reply ? `The request arrives, but the reply is lost: ${text}` : text[0].toUpperCase() + text.slice(1));
    const routes = deviceRoutesOf(t, cgw), route = matchVpnRoute(routes, ip);
    if (!route) {
      const vifs = vifsOfCustomer(t, cgw.id).flatMap((vif) => advertisedOver(t, vif).filter((r) => cidrContains(r.destination, ip)).map((r) => ({ vif, ...r })));
      const kept = vifs.find((r) => r.filtered && vifUp(t, r.vif));
      // "When the allowed prefixes list is set to 10.0.0.0/24, you do not receive any route because 10.0.0.0/24 is not the same as 10.0.0.0/16": https://docs.aws.amazon.com/directconnect/latest/UserGuide/allowed-to-prefixes.html
      if (kept) this.stop("direct-connect-gateway", short(t.dxGateways.find((g) => g.id === kept.vif.dxGatewayId)!), `It doesn't advertise ${kept.destination} on premises, so the router there has no route for ${ip}. None of the allowed prefixes for ${kept.vpnGatewayId} is the same as the VPC's block, or wider.`, summed(`the allowed prefixes of the Direct Connect gateway keep ${kept.destination} from being advertised on premises.`), { id: kept.vif.dxGatewayId, reply: !!reply, code: "NO_PATH" });
      // With a transit gateway: "You do not receive 10.0.0.0/16 because we directly provision the prefixes that are in the allowed prefix list" (same page).
      const narrow = vifsOfCustomer(t, cgw.id).filter((v) => vifUp(t, v)).flatMap((v) => hubsOfVif(t, v).filter((g) => liveAttachmentsOf(t, g.id).some((a) => t.vpcs.some((x) => x.id === a.vpcId && x.cidrs.some((c) => cidrContains(c, ip))))).map((g) => ({ v, g })))[0];
      if (narrow) this.stop("direct-connect-gateway", short(t.dxGateways.find((g) => g.id === narrow.v.dxGatewayId)!), `It advertises ${dxAssociationsOf(t, narrow.v.dxGatewayId).find((a) => a.transitGatewayId === narrow.g.id)!.allowedPrefixes.join(", ")} on premises, so the router there has no route for ${ip}. With a transit gateway exactly the allowed prefixes are advertised, not the VPCs' own blocks. Add one for this VPC.`, summed(`none of the allowed prefixes of the Direct Connect gateway includes ${ip}.`), { id: narrow.v.dxGatewayId, reply: !!reply, code: "NO_PATH" });
      const down = !reply && t.vpnConnections.find((c) => c.customerGatewayId === cgw.id && !connectionUp(c));
      const dark = vifs.find((r) => !r.filtered);
      if (dark && !connectionsOfCustomer(t, cgw.id).some(connectionUp)) this.vifDown(dark.vif, !!reply);
      if (down) this.tunnelsDown(down);
      const hubs = connectionsOfCustomer(t, cgw.id).some((c) => c.transitGatewayId);
      this.stop("customer-gateway", short(cgw), `The customer gateway device has no route for ${ip} into a tunnel. With static routing, somebody has to add the VPC's CIDR block on the device. With BGP it learns ${hubs ? "what's in the transit gateway route table that the VPN attachment is associated with" : "the blocks of the VPC that the virtual private gateway is attached to"}.${vifsOfCustomer(t, cgw.id).length ? " Over Direct Connect it learns the blocks of the VPCs whose virtual private gateways the virtual interface leads to, or the allowed prefixes of transit gateways." : ""}`, summed(`the customer gateway device ${short(cgw)} has no route to ${ip}.`), { ...extra, code: "NO_ROUTE_TO_DESTINATION" });
    }
    type Way = { connection: SiteLink; gatewayId?: string };
    const hubOf = ({ connection: c, gatewayId }: Way) => (isVif(c) ? t.transitGateways.find((g) => g.id === gatewayId)?.id : c.transitGatewayId);
    const hubTable = (w: Way) => { const hub = hubOf(w); return hub && `${hub} ${(isVif(w.connection) ? dxAttachmentBetween(t, w.connection.dxGatewayId, hub) : vpnAttachmentOf(t, w.connection))?.routeTableId}`; };
    /** Two ways to one transit gateway, whose attachments use one route table, or to one virtual private gateway: it makes no difference which one carries the traffic. */
    const alike = (a: Way, b: Way) => (hubOf(a) || hubOf(b) ? hubTable(a) === hubTable(b) : !!a.gatewayId && a.gatewayId === b.gatewayId);
    const over = (c: SiteLink) => (isVif(c) ? `over the virtual interface ${short(c)}` : `into a tunnel of ${short(c)}`);
    const { tied } = route;
    if (tied && !reply && alike(route, tied)) {
      this.step("customer-gateway", short(cgw), `The device has equally good routes for ${route.destination} over ${short(route.connection)} and ${short(tied.connection)}. Both lead to the same ${!hubOf(route) ? "virtual private gateway" : "transit gateway route table"}, so either will do.`, "pass", extra);
      return route;
    }
    // Two VPCs behind one Direct Connect gateway "cannot have overlapping CIDR blocks" (virtualgateways.html), but a block can be added to one of them later.
    if (tied && tied.connection.id === route.connection.id) this.stop("customer-gateway", short(cgw), `Not simulated: ${route.destination} is a block of two VPCs behind the same Direct Connect gateway, which AWS says isn't allowed. It doesn't say which one gets the traffic.`, `Two VPCs behind one Direct Connect gateway have the block ${route.destination}.`, { ...extra, code: "not-simulated" });
    // Which one a real device takes depends on its make and settings.
    if (tied && route.connection.id !== reply?.connection.id) {
      if (reply && tied.connection.id === reply.connection.id) {
        this.step("customer-gateway", short(cgw), `The device sends ${ip} ${over(tied.connection)}.`, "pass", extra);
        return tied;
      }
      if (!alike(route, tied)) this.stop("customer-gateway", short(cgw), `Not simulated: the device has equally good routes for ${ip} over ${short(route.connection)} and ${short(tied.connection)}. Which one it takes depends on the device.`, `The customer gateway device ${short(cgw)} has two equally good routes to ${ip}.`, { ...extra, code: "not-simulated" });
    }
    // Another way into the same transit gateway: the route table of that attachment decides, which may be another one. See `backOverHub`.
    const sameHub = reply && !!hubOf(route) && hubOf(route) === hubOf(reply);
    const elsewhere = reply && !sameHub && (route.connection.id !== reply.connection.id || route.gatewayId !== reply.gatewayId) && !alike(route, reply);
    if (elsewhere && !hubOf(route) !== !hubOf(reply) && (isVif(route.connection) || isVif(reply.connection))) this.stop("customer-gateway", short(cgw), `Not simulated: the request came over ${short(reply.connection)}, and the device sends the reply over ${short(route.connection)}, by way of another kind of gateway.`, "PacketWalk doesn't simulate a request through a transit gateway with its reply through a virtual private gateway, or the other way round.", { ...extra, code: "not-simulated" });
    if (elsewhere) this.stop("customer-gateway", short(cgw), `The device sends ${ip} over ${short(route.connection)}, not over ${short(reply.connection)}, where the request came from.`, summed(`the customer gateway device ${short(cgw)} sends it over ${short(route.connection)}.`), { ...extra, code: "NO_PATH" });
    const spare = isVif(route.connection) ? routes.find((r) => r.destination === route.destination && !isVif(r.connection)) : undefined;
    this.step("customer-gateway", short(cgw), `The device's route for ${route.destination} leads ${over(route.connection)}.${spare ? ` It knows the same block from ${short(spare.connection)}, and is set to prefer Direct Connect.` : ""}${this.detour(reply?.connection, route.connection)}`, "pass", extra);
    return route;
  }

  /** The two directions of a connection over different ways: "AWS strongly recommends using customer gateway devices that support asymmetric routing" (vpn-route-priority.html). */
  detour(request: SiteLink | undefined, reply: SiteLink): string {
    return request && request.id !== reply.id && (isVif(request) || isVif(reply)) ? ` The request came over ${short(request)}, so the two directions use different ways (asymmetric routing). AWS allows that, but a stateful firewall on premises might not.` : "";
  }

  /**
   * From a host on premises into AWS. Over a transit gateway, its route tables decide where to: see `transitFromSite`. Over a virtual private gateway only into its VPC: "Virtual private gateways can't accept inbound traffic if the destination address is not the private IP address of a network interface in the VPC with an available attachment" (explanation-codes.html), so nobody gets to a peer VPC,
   * the internet, the Amazon DNS server or a gateway endpoint through it. Another site is an exception: see `cloudHub`. "If VPC A has a VPN connection to a corporate network, resources in VPC B can't use the VPN connection" (https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html).
   */
  fromSite({ host, at: cgw }: { host: OnPremisesHost; at: CustomerGateway }): void {
    const { t } = this;
    const { destinationIp: dst } = this.req;
    this.checkAddress(dst);
    if (cgw.site.cidrs.some((c) => cidrContains(c, dst))) this.stop("on-premises", host.name, `Not simulated: ${dst} is in the on-premises network itself.`, "PacketWalk doesn't simulate traffic that stays on premises.", { id: host.id, code: "not-simulated" });
    this.step("on-premises", host.name, `Sends ${this.traffic} for ${dst} from ${host.ip} to the customer gateway device.`, "pass", { id: host.id });
    this.goTo(cgw.id);
    this.cloudHub(cgw, dst);
    const { connection: vpn, gatewayId } = this.deviceRoute(cgw, dst);
    this.overLink(vpn, cgw);
    const hubId = isVif(vpn) ? t.transitGateways.find((g) => g.id === gatewayId)?.id : vpn.transitGatewayId;
    if (hubId) {
      this.goTo(hubId);
      const via = this.transitFromSite(vpn, hubId, dst);
      this.checkReserved(via.target.vpcId, dst);
      this.hops.push(vpn.id, hubId);
      return this.outOfTransit(undefined, via, dst, host.ip, EPHEMERAL_PORTS.linux);
    }
    const gateway = t.vpnGateways.find((g) => g.id === gatewayId)!;
    const extra = { id: gateway.id };
    this.goTo(gateway.id);
    const vpc = t.vpcs.find((v) => v.id === gateway.vpcId);
    if (!vpc) this.stop("vpn-gateway", short(gateway), "It isn't attached to a VPC, so there's nothing behind it.", `${short(gateway)} isn't attached to a VPC.`, { ...extra, code: "UNASSOCIATED_COMPONENT" });
    const turnedAway = (why: string): never => this.stop("vpn-gateway", short(gateway), `${why} A virtual private gateway only lets traffic in for the private address of a network interface in its own VPC, ${short(vpc)} (${vpc.cidrs.join(", ")}).`, `${dst} can't be reached through the virtual private gateway ${short(gateway)}.`, { ...extra, code: "VGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS" });
    if (!vpc.cidrs.some((c) => cidrContains(c, dst))) turnedAway(`${dst} is outside the VPC. Peer VPCs, the internet and gateway endpoints can't be reached this way.`);
    if (dst === dnsServerIp(vpc)) turnedAway(`${dst} is the Amazon DNS server of the VPC, which has no network interface. From outside, use an inbound Resolver endpoint.`);
    this.checkReserved(vpc.id, dst);
    this.step("vpn-gateway", short(gateway), `Lets it into ${short(vpc)}. The addresses stay the same.`, "pass", extra);
    this.hops.push(vpn.id, gateway.id);
    this.arrive(undefined, dst, host.ip, EPHEMERAL_PORTS.linux, undefined, { vpn, gateway });
  }

  /** The way back over a VPN connection or a virtual interface, to the VPC or to the site. The gateway has a route table of its own only with an edge association, which isn't simulated for it: without one, what comes in goes straight to its destination. */
  backOverVpn({ from, to, srcIp, dstIp, ports }: Leg, via: VpnPath): void {
    const { t } = this;
    const { vpn, gateway } = via;
    const cgw = siteOf(t, vpn)!;
    if (from) {
      const { connection: back } = this.deviceRoute(cgw, srcIp, { connection: vpn, gatewayId: gateway.id });
      this.overLink(back, cgw, true);
      this.step("vpn-gateway", short(gateway), `Lets it into ${short(t.vpcs.find((v) => v.id === gateway.vpcId)!)}.`, "pass", { id: gateway.id, reply: true });
      if (from.subnet) this.networkAcl(from.subnet, "inbound", dstIp, ports);
      return;
    }
    this.networkAcl(to!.subnet!, "outbound", srcIp, ports);
    this.routeBack(to!.subnet!, srcIp, via);
    const route = matchVpnRoute(vpnGatewayRoutes(t, gateway.id), srcIp);
    if (!route) this.noVpnRoute(gateway, srcIp, true);
    const { connection } = route;
    this.oneSite(gateway, route, true);
    // To the same site another way will do, such as Direct Connect for a request that came over a VPN connection.
    if (siteOf(t, connection)?.id !== cgw.id) this.stop("vpn-gateway", short(gateway), `${srcIp} matches ${route.destination} over ${short(connection)}, not ${short(vpn)}, where the request came from.`, `The request arrives, but ${short(gateway)} sends the reply over ${short(connection)}, to another network.`, { id: gateway.id, reply: true, code: "NO_PATH" });
    this.step("vpn-gateway", short(gateway), `${srcIp} matches ${this.knownBy(gateway, route)}${this.detour(vpn, connection)}`, "pass", { id: gateway.id, reply: true });
    this.overLink(connection, cgw, true);
  }

  /** What has a private address in a VPC peered with the sender's. Two peers can have the same block, and then the route decides which one is meant. */
  peerHolder(from: Node, ip: string): Node | undefined {
    const vpcId = vpcIdOf(from);
    const target = from.subnet && this.lookup(from.subnet, ip).route?.target;
    // Through a transit gateway a sender doesn't know the other end's groups: only inbound rules can name them, and only with security group referencing on, which isn't simulated.
    if (target?.type === "transit-gateway" || target?.type === "vpn-gateway") return undefined;
    const peers = peeringsOf(this.t, vpcId).filter((p) => p.status === "active" && this.t.vpcs.find((v) => v.id === otherVpcId(p, vpcId))?.cidrs.some((c) => cidrContains(c, ip)));
    const p = peers.find((x) => target?.type === "vpc-peering-connection" && target.id === x.id) ?? peers[0];
    return p && privateHolder(this.t, otherVpcId(p, vpcId), ip);
  }

  /** Delivery inside the sender's VPC, by the local route or within the subnet, or inside the one a peering connection, transit gateway or VPN connection leads to. Only over a VPN connection is there no `from`. */
  arrive(from: Node | undefined, dstIp: string, srcIp: string, ports: Ports, groups?: string[], via: Leg["via"] = "vpc"): void {
    const { t } = this;
    const vpcId = isTransit(via) ? via.target.vpcId : isHub(via) ? via.target!.vpcId : isVpn(via) ? via.gateway.vpcId! : isPeering(via) ? otherVpcId(via, vpcIdOf(from!)) : vpcIdOf(from!);
    const which = isTransit(via) || isHub(via) ? "attached VPC" : isPeering(via) ? "peer VPC" : "VPC";
    const subnet = t.subnets.find((s) => s.vpcId === vpcId && cidrContains(s.cidr, dstIp));
    if (!subnet) this.stop("instance", dstIp, `No subnet of the ${which} contains ${dstIp}.`, `Nothing in the ${which} has the address ${dstIp}.`, { code: "NO_PATH" });
    const to = privateHolder(t, vpcId, dstIp);
    if (to) this.goTo(to.type === "resolver" || to.type === "load-balancer" ? to.eni : to.at.id);
    if (subnet.id !== (isTransit(via) || isHub(via) ? via.exit : from?.subnet)?.id) this.networkAcl(subnet, "inbound", srcIp);
    const tgwOwned = t.transitGatewayAttachments.find((a) => a.interfaces.some((n) => n.subnetId === subnet.id && n.privateIp === dstIp));
    if (tgwOwned) this.stop("transit-gateway-attachment", short(tgwOwned), `Not simulated: ${dstIp} belongs to the transit gateway's network interface in ${short(subnet)}. AWS's documentation doesn't say whether it answers.`, `${dstIp} belongs to a transit gateway's network interface, which PacketWalk doesn't simulate as a destination.`, { id: tgwOwned.id, code: "not-simulated" });
    const firewall = t.networkFirewalls.find((f) => f.interfaces.some((n) => n.subnetId === subnet.id && n.privateIp === dstIp));
    if (firewall) this.stop("network-firewall", short(firewall), `Not simulated: ${dstIp} belongs to the firewall's endpoint in ${short(subnet)}. Traffic gets to it by a route, not by its address.`, `${dstIp} belongs to a firewall endpoint, which PacketWalk doesn't simulate as a destination.`, { id: firewall.id, code: "not-simulated" });
    if (!to) this.stop("instance", dstIp, `Nothing in ${short(subnet)} has the address ${dstIp}.`, `Nothing answers at ${dstIp}.`, { code: "NO_PATH" });
    this.addLeg({ from, to, via, srcIp, dstIp, ports });
    this.deliver(to, srcIp, groups);
  }

  /** Up to and through the VPC's internet gateway, which gives the packet the sender's public address in place of its private one. */
  egress(from: Node, dstIp: string): { igw: InternetGateway; publicIp: string } {
    const igw = gatewayOf(this.t, vpcIdOf(from));
    if (!igw) this.stop("internet-gateway", vpcIdOf(from), "The VPC has no internet gateway attached.", "The VPC has no internet gateway attached.", { code: "NO_PATH" });
    const extra = { id: igw.id };
    this.goTo(igw.id);
    if (inAny(PRIVATE_BLOCKS, dstIp)) this.stop("internet-gateway", short(igw), `${dstIp} is a private address. Internet gateways reject traffic to those.`, `${dstIp} is a private address, which can't be reached through an internet gateway.`,
      { ...extra, code: cidrContains("100.64.0.0/10", dstIp) ? "IGW_DESTINATION_ADDRESS_NOT_IN_RFC6598_EGRESS" : "IGW_DESTINATION_ADDRESS_NOT_IN_RFC1918_EGRESS" });
    const publicIp = this.publicAddress(from);
    // "To enable communication over the internet for IPv4, your instance must have a public IPv4 address":
    // https://docs.aws.amazon.com/vpc/latest/userguide/VPC_Internet_Gateway.html. IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS is the analyzer's code for it.
    if (!publicIp) this.stop("internet-gateway", short(igw), `${short(from.at)} has no public IPv4 address, so the internet gateway can't translate ${from.ip} and drops it. ${from.type === "nat" ? "A private NAT gateway only leads to other networks, such as through a transit gateway." : from.type === "resolver" ? RESOLVER_NO_PUBLIC : "Give it an Elastic IP address, or use a NAT gateway."}`, `${short(from.at)} has no public IPv4 address, so it can't use the internet gateway.`,
      { ...extra, code: from.type === "nat" && !from.subnet ? "REGIONAL_NGW_ROUTE_AZ_RESTRICTION" : "IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS" });
    // The gateway does "one-to-one NAT on behalf of your instance" (same page). For a NAT gateway it "maps the private IPv4 address of the public NAT gateway to
    // the Elastic IP address": https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html
    this.step("internet-gateway", short(igw), `Changes the source${from.ip ? ` from ${from.ip}` : ""} to the public address ${publicIp}.`, "pass", extra);
    this.hops.push(igw.id);
    this.egressIp = publicIp;
    return { igw, publicIp };
  }

  /** Out of the VPC, to the internet or back into the account. */
  throughInternetGateway(from: Node, dstIp: string, ports: Ports): void {
    const { t } = this;
    const { igw, publicIp } = this.egress(from, dstIp);
    const extra = { id: igw.id };
    const to = publicHolder(t, dstIp);
    if (to) {
      // Instances do reach each other this way: using-instance-addressing.html has the price of it. It doesn't say whether one can reach itself.
      if (to.type === "instance" && to.at.id === from.at.id) this.stop("internet-gateway", short(igw), `Not simulated: AWS's documentation doesn't say whether ${short(from.at)} can reach itself by its own public address.`, "PacketWalk doesn't simulate an instance connecting to its own public address.", extra);
      return this.enter(to, dstIp, publicIp, ports, from);
    }
    if (inAny(NOT_HOSTS, dstIp) || (inAny(PUBLIC_POOL, dstIp) && !tunnelAt(t, dstIp))) this.stop("internet", dstIp, inAny(PUBLIC_POOL, dstIp) ? "Nothing has this address now. PacketWalk takes the account's public addresses from this block." : "No host on the internet can have this address.", `Nothing answers at ${dstIp}.`);
    if (tunnelAt(t, dstIp)) this.stop("internet", dstIp, `${dstIp} is the outside address of a tunnel of ${short(tunnelAt(t, dstIp)!)}, which is only for IPsec with its customer gateway device. Nothing else is simulated there.`, `${dstIp} belongs to a VPN tunnel, and answers nothing else.`, { code: "not-simulated" });
    this.goTo(INTERNET);
    this.addLeg({ from, via: "internet", srcIp: publicIp, dstIp, ports });
    const service = serviceAt(dstIp);
    if (service) return this.reachService(service, publicIp);
    this.step("internet", dstIp, `A host on the internet answers ${this.traffic} (simulated: every one does). It sees ${publicIp} as the client.`, "pass");
  }

  /** The address the internet sees. A regional NAT gateway uses the one of the sender's zone ("zonal affinity", nat-gateways-regional.html). */
  publicAddress(n: Node): string | undefined {
    if (n.type === "instance") return publicIpOf(this.t, n.at);
    if (n.type === "endpoint" || n.type === "resolver") return undefined;
    if (n.type === "load-balancer") return n.at.interfaces.find((x) => x.id === n.eni)?.publicIp;
    if (n.at.availabilityMode === "zonal") return natElasticIp(this.t, n.at)?.publicIp;
    const az = this.legs[this.legs.length - 1]?.from?.subnet?.az;
    return coveredZones(this.t, n.at).find((z) => z.az === az)?.publicIp;
  }

  /** From the internet to a public address of the account. `from`: the sender, when it's in the account too. */
  enter(to: Node, dstIp: string, srcIp: string, ports: Ports, from?: Node): void {
    const igw = gatewayOf(this.t, vpcIdOf(to));
    if (!igw) this.stop("internet-gateway", vpcIdOf(to), `${dstIp} belongs to ${short(to.at)}, but its VPC has no internet gateway attached.`, `${short(to.at)} can't be reached from the internet: its VPC has no internet gateway.`);
    if (!this.hops.includes(igw.id)) this.hops.push(igw.id);
    this.goTo(igw.id);
    const reached = () => this.goTo(to.type === "load-balancer" ? to.eni : to.at.id);
    if (to.type !== "instance" && to.type !== "load-balancer") { reached(); this.refuseAtNat(to.at as NatGateway, dstIp); }
    this.step("internet-gateway", short(igw), `Changes the destination from ${dstIp} to ${short(to.at)}'s private address, ${to.ip}.`, "pass", { id: igw.id });
    const into = this.redirectedBy(igw, to.ip);
    if (into) this.intoFirewall(into, to, srcIp, ports);
    reached();
    this.networkAcl(to.subnet, "inbound", srcIp);
    this.addLeg({ from, to, via: "internet", srcIp, dstIp, ports, ...(into ? { into } : {}) });
    this.deliver(to, srcIp);
  }

  /** "The instances can't receive unsolicited inbound connections" (vpc-nat-gateway.html), and it doesn't answer ping itself: nat-gateway-troubleshooting.html, same guide. */
  refuseAtNat(nat: NatGateway, ip: string): never {
    this.stop("nat-gateway", short(nat), `${ip} belongs to a NAT gateway. It only passes on traffic that instances in the VPC started, and doesn't answer for itself, not even a ping.`, `${ip} belongs to NAT gateway ${short(nat)}, which accepts no connections.`, { id: nat.id });
  }

  /** At the destination's interface. What the machine does with it comes in `answer`, once the reply's way back is known. */
  deliver(to: Node, srcIp: string, groups?: string[]): void {
    if (to.type === "nat") this.refuseAtNat(to.at, to.ip ?? "");
    this.securityGroups(to.at, "inbound", srcIp, groups);
    if (to.type === "endpoint") return this.throughInterface(to.at);
    if (to.type === "resolver") return this.intoResolver(to.at);
    if (to.type === "load-balancer") return this.intoLoadBalancer(to, srcIp);
    if (to.at.state !== "running") this.stop("instance", short(to.at), "The instance is stopped, so nothing answers.", `${short(to.at)} is stopped.`, { id: to.at.id });
    this.delivered = { instanceId: to.at.id, sourceIp: srcIp };
  }

  /**
   * Past the security groups of an interface endpoint. "Interface endpoints do not respond to ping requests": https://docs.aws.amazon.com/vpc/latest/privatelink/create-interface-endpoint.html
   * Amazon SQS works there "only with HTTPS": https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-internetwork-traffic-privacy.html. The S3 user guide only shows HTTPS and doesn't mention HTTP.
   */
  throughInterface(e: InterfaceEndpoint): void {
    const { req } = this;
    const { key, label } = serviceOf(e.service);
    const extra = { id: e.id };
    if (req.protocol === "icmp") this.stop("vpc-endpoint", short(e), "Interface endpoints don't answer ping. Test TCP 443 instead.", `${short(e)} is an interface endpoint, and those don't answer ping. Test TCP 443 instead.`, extra);
    if (req.protocol !== "tcp" || this.port !== 443) this.stop("vpc-endpoint", short(e), e.service === "sqs" && req.protocol === "tcp" && this.port === 80 ? "Amazon SQS works through a VPC endpoint only with HTTPS, TCP 443." : `PacketWalk simulates ${label} through an interface endpoint on TCP 443 (HTTPS) only.`, `The interface endpoint ${short(e)} takes only HTTPS, TCP 443, here.`, { ...extra, code: "not-simulated" });
    this.hops.push(e.id);
    this.service = key;
    this.step("vpc-endpoint", short(e), `Its network interface takes it, and AWS PrivateLink leads it to ${label}.`, "pass", extra);
  }

  /**
   * Past the security groups of a Resolver endpoint. An inbound one takes DNS on port 53, over UDP and TCP (https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-overview-forward-network-to-vpc.html). DNS over
   * HTTPS isn't simulated. The addresses of an outbound one are where queries "originate from" (resolver-forwarding-outbound-queries-endpoint-values.html): the guide doesn't say what they do with traffic sent to them.
   */
  intoResolver(e: ResolverEndpoint): void {
    const { req } = this;
    const extra = { id: e.id };
    if (e.direction === "OUTBOUND") this.stop("resolver-endpoint", short(e), "It's an outbound endpoint, whose addresses are only where queries come from. What it does with traffic sent to it isn't simulated.", `${short(e)} is an outbound Resolver endpoint, which takes no queries. Use an inbound one.`, { ...extra, code: "not-simulated" });
    if (req.protocol === "icmp" || this.port !== 53) this.stop("resolver-endpoint", short(e), "PacketWalk simulates an inbound endpoint on port 53 only, over UDP and TCP.", `The inbound Resolver endpoint ${short(e)} is only simulated on port 53, for DNS.`, { ...extra, code: "not-simulated" });
    this.resolver = e.id;
    this.step("resolver-endpoint", short(e), `Its network interface takes the query to the Resolver of ${short(this.t.vpcs.find((v) => v.id === e.vpcId)!)}.`, "pass", extra);
  }

  /**
   * Past the security groups of a load balancer. "You can open Internet Control Message Protocol (ICMP) connections for the load balancer to respond to ping requests (however, ping requests are not forwarded to any instances)":
   * https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-update-security-groups.html
   * On another port "this load balancer does not have a listener that accepts the traffic" (ELBV2_LISTENERS_MISMATCH, explanation-codes.html). Whether it refuses the connection or stays silent isn't documented: silence here.
   */
  intoLoadBalancer(node: Extract<Node, { type: "load-balancer" }>, srcIp: string): void {
    const { req } = this;
    const { at, eni } = node;
    if (this.forwarded || (isNetwork(at) && loadBalancerNode(this.t, req.source))) this.stop("load-balancer", short(at), "Not simulated: a load balancer as the target of another one.", "PacketWalk doesn't simulate a load balancer behind another load balancer.", { id: at.id, code: "not-simulated" });
    if (isNetwork(at)) return this.throughNetworkLoadBalancer(node, srcIp);
    const extra = { id: at.id };
    if (req.protocol !== "icmp" && !(req.protocol === "tcp" && at.listeners.some((l) => l.port === req.port))) {
      this.stop("load-balancer", short(at), `It has no listener on ${this.traffic}${at.listeners.length ? `, only on ${at.listeners.map((l) => `TCP ${l.port}`).join(", ")}` : ""}.`, `The load balancer ${short(at)} has no listener on ${this.traffic}.`, extra);
    }
    this.loadBalancer = { id: at.id, eni, sourceIp: srcIp };
    this.step("load-balancer", short(at), req.protocol === "icmp" ? "Answers the ping itself. Its targets never see one." : `Its listener on port ${req.port} takes the connection. To a target it makes another one.`, "pass", extra);
  }

  /**
   * Past the security groups of a Network Load Balancer, and on to a target. Pages are in https://docs.aws.amazon.com/elasticloadbalancing/latest/network/
   * - "Network traffic that does not match a configured listener is classified as unintended traffic. ICMP requests other than Type 3 are also considered unintended traffic. Network Load Balancers drop unintended traffic without forwarding it to any targets" (load-balancer-listeners.html).
   * - The connection isn't ended: "Each individual TCP connection is routed to a single target for the life of the connection" (introduction.html), so what the target says goes to the client.
   * - The source: the client's address with client IP preservation, or else "the private IP address of the Network Load Balancer" (edit-target-group-attributes.html).
   * - The target's security group can let in the client's address or the load balancer's group ("Target security groups" on target-group-register-targets.html, and load-balancer-troubleshooting.html). The load balancer's "must allow traffic to the instances" (same page).
   * - The network ACLs, both ways: the tables under "Network ACLs" on target-group-register-targets.html.
   */
  throughNetworkLoadBalancer(node: Extract<Node, { type: "load-balancer" }>, srcIp: string): void {
    const { t, req } = this;
    const { at, eni, subnet } = node;
    const extra = { id: at.id };
    const drop = (detail: string, summary: string, code?: ExplanationCode): never => this.stop("load-balancer", short(at), detail, summary, { ...extra, ...(code ? { code } : {}) });
    if (req.protocol === "icmp") return drop("Network Load Balancers drop pings, whatever their security groups allow. Test a listener's port instead.", `${short(at)} is a Network Load Balancer, which doesn't answer ping. Test a listener's port instead.`);
    const wanted = req.protocol === "tcp" ? "TCP" : "UDP";
    const listener = at.listeners.find((l) => l.port === this.port && (l.protocol === wanted || l.protocol === "TCP_UDP"));
    if (!listener) return drop(`It has no listener on ${this.traffic}${at.listeners.length ? `, only on ${at.listeners.map((l) => `${l.protocol} ${l.port}`).join(", ")}` : ""}, so it drops this.`, `The load balancer ${short(at)} has no listener on ${this.traffic}.`);
    const { defaultAction: action } = listener;
    const g = t.targetGroups.find((x) => action.type === "forward" && x.id === action.targetGroupId)!;
    const { healthy, pool } = targetsFor(t, at, g, eni);
    // The guide only says that the zone's address leaves DNS. What a client that connects anyway gets isn't documented: silence here.
    if (!pool.length) return drop(`Its listener for ${listener.protocol} ${listener.port} forwards to ${g.name}, which has no targets in use${crossesZones(at, g) ? "" : ` in ${subnet.az}, this node's zone. Cross-zone load balancing is off, so it doesn't use those in other zones`}.`, `${short(at)} has no target to send it to${crossesZones(at, g) ? "" : ` in ${subnet.az}, and cross-zone load balancing is off`}.`);
    const { target } = pool[(req.flow ?? 0) % pool.length];
    const ip = addressOf(t, g, target)!;
    const keeps = preservesClientIp(g);
    this.step("load-balancer", short(at), `Its listener for ${listener.protocol} ${listener.port} forwards to ${g.name}, and it picks ${targetText(t, g, target)}${healthy.length ? "" : ", although it's unhealthy: with no healthy target in reach, every one gets connections"}. The target sees ${keeps ? `the client's address, ${srcIp}` : `${node.ip}, the load balancer's address, as the client's`}.`, "pass", extra);
    // "If the request is routed to the same instance it was sent from, the connection times out because the source and destination IP addresses are the same" (load-balancer-troubleshooting.html).
    if (keeps && srcIp === ip) return drop("It picked the instance the connection came from. With client IP preservation on, source and destination are then the same address, and the connection times out. Turn client IP preservation off for the target group, or connect from elsewhere.", `${short(at)} sent the connection back to the instance it came from, which can't work with client IP preservation on.`);
    const outside = !t.vpcs.find((v) => v.id === at.vpcId)?.cidrs.some((c) => cidrContains(c, ip));
    // "Targets that reside outside the load balancer VPC [...] might be able to receive traffic from the load balancer but then be unable to respond", for UDP and TCP_UDP target groups (load-balancer-target-groups.html).
    if (outside && g.protocol !== "TCP") return drop(`${ip} is outside the load balancer's VPC. Targets there might get the traffic of a ${g.protocol} target group, but can't answer it. Use a TCP target group.`, `${ip} is outside the VPC of ${short(at)}, which a ${g.protocol} target group can't have.`);
    // "The target must be located in the same VPC as the load balancer or in a peered VPC in the same Region. Client IP preservation is not supported when targets are reached through a transit gateway" (edit-target-group-attributes.html).
    if (outside && keeps && this.lookup(subnet, ip).route?.target.type !== "vpc-peering-connection") return drop(`${ip} is neither in the load balancer's VPC nor in a peered one. Client IP preservation doesn't work there, not even through a transit gateway. Turn it off for ${g.name}.`, `Client IP preservation is on for ${g.name}, and doesn't work for a target that isn't in the same or a peered VPC.`);
    const to = privateHolder(t, at.vpcId, ip) ?? this.peerHolder(node, ip);
    // "Client IP preservation is not supported when a target group contains AWS PrivateLink network interfaces [...]. This causes a loss of communication to those targets" (same page).
    if (keeps && to?.type === "endpoint") return drop(`${ip} belongs to an interface endpoint, which doesn't work as a target while client IP preservation is on. Turn it off for ${g.name}.`, `Client IP preservation is on for ${g.name}, and doesn't work with an interface endpoint as the target.`);
    const { ports } = this.legs[this.legs.length - 1];
    this.forwarded = { id: at.id, eni, ip, port: target.port };
    this.port = target.port;
    this.securityGroups(at, "outbound", ip, groupIdsOf(to));
    const n = this.legs.length;
    this.send(node, ip, keeps ? ports : EPHEMERAL_PORTS.natGateway, at.securityGroupIds, keeps ? srcIp : node.ip);
    if (keeps && this.legs[n]) this.legs[n].replyTo = node.ip;
  }

  /** The way back over one leg, from its `to` to its `from`. */
  back(leg: Leg): void {
    const { from, to, via, srcIp, dstIp, ports, replyTo } = leg;
    if (via === "internet") return this.backOverInternet(leg);
    if (isVpn(via)) return this.backOverVpn(leg, via);
    if (isHub(via)) return this.backOverHub(leg, via);
    if (leg.firewall) return isTransit(via) ? this.backThroughInspection(leg, via, leg.firewall) : this.backThroughFirewall(leg, leg.firewall);
    const peering = isPeering(via) ? via : undefined;
    /** Where a transit gateway let the reply out. */
    let exit: Subnet | undefined;
    if (to?.subnet && to.subnet.id !== from?.subnet?.id) {
      const { subnet } = to;
      // From a NAT gateway in the middle this is the reply on its last stretch, from the original destination's address.
      this.networkAcl(subnet, "outbound", srcIp, ports);
      // "Return traffic is automatically routed back to the originating NAT gateway even without return routes configured in the destination VPC ... To prevent this,
      // use NACLs to block the return traffic": https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-basics.html
      if (peering && from?.type === "nat") this.step("vpc-peering-connection", short(peering), `Goes back to the NAT gateway ${short(from.at)} that sent the request, whatever the route table of ${short(subnet)} says.`, "pass", { id: peering.id, reply: true });
      else if (from && typeof via === "object") exit = this.replyAcross(from, to, via, replyTo ?? srcIp, dstIp, ports);
      // The load balancer's subnet has to let in the "response from target" (its table of network ACL rules), so the reply comes back there although it's addressed to the client, and "your targets do not need public IP addresses":
      // https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html ("Load balancer scheme"). The guides don't mention the target's route table.
      else if (replyTo) this.step("load-balancer", short(from!.at!), `Takes the target's answer to ${srcIp} back on its way to the client. The route table of ${short(subnet)} needs no route to the client.`, "info", { id: from!.at!.id, reply: true });
      else this.routeBack(subnet, srcIp, via);
    }
    if (from?.subnet && exit?.id === from.subnet.id) this.step("network-acl", short(exit), `${srcIp} is in the attachment's own subnet, so no network ACL is checked on the way out of the transit gateway.`, "info", { id: networkAclFor(this.t, exit)?.id, reply: true });
    else if (from?.subnet && from.subnet.id !== to?.subnet?.id) this.networkAcl(from.subnet, "inbound", dstIp, ports);
  }

  /**
   * A reply to another VPC. Between two VPCs with both a peering connection and a transit gateway it can come back by the other one: AWS calls that "asymmetric traffic" and only
   * warns about its packet size (https://docs.aws.amazon.com/vpc/latest/tgw/tgw-best-design-practices.html). To a NAT gateway's client it can't: no peering connection leads there.
   */
  replyAcross(from: Node, to: Node, via: TransitPath | VpcPeeringConnection, srcIp: string, dstIp: string, ports: Ports): Subnet | undefined {
    const { t } = this;
    const subnet = to.subnet!;
    const home = t.vpcs.find((v) => v.id === vpcIdOf(from))!;
    const found = this.lookup(subnet, srcIp);
    const target = found.route?.target;
    const other = target?.type === "vpc-peering-connection" && to.type !== "nat" && (from.type !== "nat" || isPeering(via)) ? t.peeringConnections.find((p) => p.id === target.id && p.status === "active" && otherVpcId(p, subnet.vpcId) === home.id) : undefined;
    if (other) {
      this.routed(found, srcIp, true);
      this.step("vpc-peering-connection", short(other), `Carries it back to ${short(home)}.`, "pass", { id: other.id, reply: true });
      return undefined;
    }
    if (target?.type !== "transit-gateway" || routeState(t, found.table!, found.route!) === "blackhole") { this.routeBack(subnet, srcIp, via); return undefined; }
    this.routed(found, srcIp, true);
    const { exit, target: out } = this.throughTransit(subnet, target.id, dstIp, srcIp, ports);
    // "Configure your Transit Gateway route tables to route both forward and return direction traffic via your firewall attachment" (asymmetric-routing.html).
    const firewalled = this.lookup(exit, srcIp).route?.target.type === "firewall-endpoint" ? " It has a firewall, which never saw the request. The transit gateway's route tables have to lead both directions through that VPC, or neither." : "";
    if (out.vpcId !== home.id) this.stop("transit-gateway-attachment", short(out), `The reply to ${srcIp} ends up in ${short(t.vpcs.find((v) => v.id === out.vpcId)!)}, not in ${short(home)}, where the request came from.${firewalled}`, `The request arrives, but the transit gateway sends the reply to another VPC than ${short(home)}.`, { id: out.id, reply: true, code: "NO_PATH" });
    if (exit.id === from.subnet?.id) return exit;
    this.networkAcl(exit, "outbound", srcIp, ports);
    this.routeBack(exit, srcIp, "vpc");
    return exit;
  }

  /** The reply's route has to lead the way the request came: AWS doesn't look at where a packet came from (peering-configurations-partial-access.html, "Routing for response traffic"). */
  routeBack(subnet: Subnet, srcIp: string, via: Leg["via"]): void {
    const found = this.lookup(subnet, srcIp);
    const route = this.route(found, subnet, srcIp, true);
    const wanted = (x: RouteTarget) => (isTransit(via) || isHub(via) ? x.type === "transit-gateway" && x.id === (isHub(via) ? via.hub : via.tgw).id : isPeering(via) ? x.type === "vpc-peering-connection" && x.id === via.id : isVpn(via) ? x.type === "vpn-gateway" && x.id === via.gateway.id : x.type === (via === "vpc" ? "local" : "internet-gateway"));
    if (!wanted(route.target)) {
      // A subnet with its default route to a NAT gateway: "because there is no route to the internet gateway, instances in the private subnet can't communicate
      // with the internet, even if they have public IP addresses" (VPC_Internet_Gateway.html).
      this.stop("route-table", short(found.table!), `${srcIp} matches ${route.destination}, target ${route.target.type === "local" ? "local" : route.target.id}, so the reply doesn't go back the way the request came.${route.target.type === "nat-gateway" ? " The NAT gateway knows nothing of this connection." : route.target.type === "firewall-endpoint" ? " The firewall never saw the request. Network Firewall has to see both directions of a connection, and AWS doesn't support routing them differently." : ""}`,
        `The request arrives, but the route table of ${short(subnet)} sends the reply elsewhere.`,
        // Whether the right route is there too, and loses to this more specific one.
        { id: found.table!.id, reply: true, code: routesOf(this.t, found.table!).some((r) => wanted(r.target) && cidrContains(r.destination, srcIp)) ? "MORE_SPECIFIC_ROUTE" : "NO_ROUTE_TO_DESTINATION" });
    }
    this.routed(found, srcIp, true);
  }

  run(): AwsTrace {
    const { t, req } = this;
    const { destinationIp: dst } = req;
    this.path.push(req.source);
    if (req.source === INTERNET) {
      const client = req.sourceIp ?? INTERNET_CLIENT_IP;
      if (!isAddress(client) || inAny([...PRIVATE_BLOCKS, ...NOT_HOSTS], client)) this.stop("internet", client, "A client on the internet needs a public IPv4 address. Internet gateways reject traffic from private ones.", `${client} isn't an address on the internet.`);
      this.checkAddress(dst);
      const to = publicHolder(t, dst);
      if (!to) this.stop("internet", dst, inAny(PRIVATE_BLOCKS, dst) ? `${dst} is a private address, which can't be reached from the internet.` : `Nothing in the account has the public address ${dst}.`, `Nothing in the account can be reached at ${dst} from the internet.`);
      this.step("internet", cidrContains(CLOUDFRONT.originFacingRange, client) ? `CloudFront ${client}` : `Internet client ${client}`, `Connects to ${dst}.`, "pass");
      this.enter(to, dst, client, EPHEMERAL_PORTS.linux);
    } else if (resolverNode(t, req.source)) this.fromResolver(resolverNode(t, req.source)!);
    else if (loadBalancerNode(t, req.source)) this.fromLoadBalancer(loadBalancerNode(t, req.source)!);
    else if (siteHosts(t).some((h) => h.host.id === req.source)) this.fromSite(siteHosts(t).find((h) => h.host.id === req.source)!);
    else {
      const source = t.instances.find((i) => i.id === req.source);
      const from = source && nodeOf(t, source);
      if (!source || !from) this.stop("instance", req.source, "There's no such instance.", `There's no instance ${req.source}.`);
      if (source.state !== "running") this.stop("instance", short(source), "The instance is stopped, so it can't send anything.", `${short(source)} is stopped.`, { id: source.id });
      this.checkAddress(dst);
      const vpc = t.vpcs.find((v) => v.id === vpcIdOf(from));
      const service = vpc && hostServiceAt(vpc, dst);
      // "If disabled, the Amazon provided DNS service in the VPC [...] is not enabled": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVpcAttribute.html, for both of its addresses.
      if (service?.name === AMAZON_DNS && vpc?.enableDnsSupport === false) this.stop("service", service.name, `DNS resolution (enableDnsSupport) is off in ${short(vpc)}, so the Amazon DNS server doesn't answer there.`, `The Amazon DNS server (${dst}) doesn't answer: DNS resolution (enableDnsSupport) is off in ${short(vpc)}.`);
      if (service) return this.askHost(service);
      // Before any rule: security groups and network ACLs don't filter traffic to the VPC router's address (vpc-network-acls.html, vpc-security-groups.html).
      this.checkReserved(vpcIdOf(from), dst);
      if (dst === from.ip) {
        this.step("instance", short(source), `${dst} is the instance's own address, so nothing leaves it.`, "info", { id: source.id });
        this.delivered = { instanceId: source.id, sourceIp: dst };
      } else {
        const { securityGroupIds } = source.networkInterface;
        const to = vpc && (privateHolder(t, vpc.id, dst) ?? this.peerHolder(from, dst));
        // An outbound rule that names a group lets traffic go "to the private IP addresses" of its instances: security-group-rules.html, in the VPC user guide.
        this.securityGroups(source, "outbound", dst, groupIdsOf(to));
        this.send(from, dst, clientPorts(source.os), securityGroupIds);
      }
    }
    return this.answer();
  }

  /**
   * A query that VPC Resolver forwards through an outbound endpoint. The endpoint's outbound security group rules, network ACL and route table count: https://www.repost.aws/knowledge-center/route-53-fix-dns-resolution-resolver
   * ("Verify routing between the outbound endpoint elastic network interface and the target IP addresses": https://repost.aws/knowledge-center/route53-dns-servfail-response). Replies go to ports 1024-65535 (first page).
   */
  fromResolver(from: Extract<Node, { type: "resolver" }>): void {
    const { t } = this;
    const { destinationIp: dst } = this.req;
    const { at } = from;
    this.checkAddress(dst);
    if (at.direction !== "OUTBOUND") this.stop("resolver-endpoint", short(at), "It's an inbound endpoint, which starts no connections.", `${short(at)} is an inbound Resolver endpoint, which sends no queries.`, { id: at.id });
    const vpc = t.vpcs.find((v) => v.id === at.vpcId)!;
    const host = hostServiceAt(vpc, dst);
    if (host) this.stop("service", host.name, `Not simulated: AWS's documentation doesn't say what happens when an outbound endpoint forwards to ${dst} in its own VPC. To let VPC Resolver answer for a domain, use a system rule.`, `PacketWalk doesn't simulate an outbound endpoint forwarding to ${dst}, the ${host.name}.`, { code: "not-simulated" });
    this.checkReserved(at.vpcId, dst);
    this.step("resolver-endpoint", short(at), `Forwards the query to ${dst} from its network interface ${from.ip} in ${short(from.subnet)}.`, "pass", { id: at.id });
    this.securityGroups(at, "outbound", dst, groupIdsOf(privateHolder(t, at.vpcId, dst) ?? this.peerHolder(from, dst)));
    this.send(from, dst, EPHEMERAL_PORTS.natGateway, at.securityGroupIds);
  }

  /**
   * A load balancer's own connection to a target or for a health check. Both kinds "route requests to your targets using private IP addresses" (how-elastic-load-balancing-works.html, Elastic Load Balancing user guide), and its security group "must allow traffic
   * to the instances". Replies go to "the ephemeral ports (1024-65535)": https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-troubleshooting.html
   */
  fromLoadBalancer(from: Extract<Node, { type: "load-balancer" }>): void {
    const { t } = this;
    const { destinationIp: dst } = this.req;
    const { at, subnet } = from;
    this.checkAddress(dst);
    this.checkReserved(at.vpcId, dst);
    this.step("load-balancer", short(at), `Connects to ${dst} from its node ${from.ip} in ${short(subnet)}, ${subnet.az}.`, "pass", { id: at.id });
    this.securityGroups(at, "outbound", dst, groupIdsOf(privateHolder(t, at.vpcId, dst) ?? this.peerHolder(from, dst)));
    this.send(from, dst, EPHEMERAL_PORTS.natGateway, at.securityGroupIds);
  }

  checkReserved(vpcId: string, dst: string): void {
    const subnet = this.t.subnets.find((s) => s.vpcId === vpcId && cidrContains(s.cidr, dst));
    const reserved = subnet && reservedAddresses(subnet.cidr).find((r) => r.ip === dst);
    if (reserved) this.stop("instance", dst, `AWS keeps ${dst} for itself in ${short(subnet)}: ${reserved.why}. No resource can have it, and PacketWalk simulates no answer from it.`, `Nothing answers at ${dst}.`);
  }

  /** What the far end does with the request, then the reply's way back. A refusal is a reply too, so it gets lost the same way. */
  answer(): AwsTrace {
    const { t, req } = this;
    const at = this.delivered && t.instances.find((i) => i.id === this.delivered!.instanceId);
    const site = this.onPremises?.host;
    const machine = at ?? site;
    const listening = !machine || req.protocol === "icmp" || machine.listening.some((l) => l.protocol === req.protocol && l.port === this.port);
    if (at) {
      // PacketWalk: the operating system's own firewall lets everything through.
      const detail = req.protocol === "icmp" ? "Answers the ping." : listening ? `Something listens on ${this.traffic}.` : req.protocol === "tcp" ? `Nothing listens on ${this.traffic}, so the instance refuses the connection.` : `Nothing listens on ${this.traffic}, so nothing answers.`;
      this.step("instance", short(at), detail, listening ? "pass" : "fail", { id: at.id });
      // Not a refusal: UDP has no connections, and the ICMP error some systems send back isn't simulated.
      if (!listening && req.protocol === "udp") throw new Stop(`${short(at)} has nothing on ${this.traffic}, so no answer comes.`);
      if (this.legs.length) this.step("security-group", short(at), "Security groups are stateful: a reply to traffic they let through isn't checked, here or at the sender.", "info", { reply: true });
    }
    if (site) {
      this.step("on-premises", site.name, req.protocol === "icmp" ? "Answers the ping." : listening ? `Something listens on ${this.traffic}.` : req.protocol === "tcp" ? `Nothing listens on ${this.traffic}, so the host refuses the connection.` : `Nothing listens on ${this.traffic}, so nothing answers.`, listening ? "pass" : "fail", { id: site.id });
      if (!listening && req.protocol === "udp") throw new Stop(`${site.name} has nothing on ${this.traffic}, so no answer comes.`);
      const sender = this.legs.flatMap((l) => (l.from && l.from.type !== "nat" ? [l.from.at] : []))[0];
      if (sender) this.step("security-group", short(sender), "Security groups are stateful: a reply to traffic they let through isn't checked at the sender.", "info", { reply: true });
    }
    const endpoint = this.legs[this.legs.length - 1]?.to;
    if (endpoint?.type === "endpoint" || endpoint?.type === "resolver" || endpoint?.type === "load-balancer") this.step("security-group", short(endpoint.at), "Security groups are stateful: a reply to traffic they let through isn't checked, here or at the sender.", "info", { reply: true });
    for (const leg of [...this.legs].reverse()) this.back(leg);
    const ip = this.forwarded?.ip ?? req.destinationIp;
    const shown = at ? `${short(at)} (${ip})` : site ? `${site.name} (${ip})` : ip;
    if (!listening) return this.end(false, "refused", `Connection refused: ${at ? short(at) : site!.name} has nothing on ${this.traffic}.`);
    return this.end(true, "reply", req.protocol === "icmp" ? `Reply from ${shown}.` : `${this.traffic} on ${shown} answers.`);
  }

  askHost({ ip, name, port, protocols }: (typeof HOST_SERVICES)[number]): AwsTrace {
    const { req } = this;
    if (req.protocol === "icmp" || req.port !== port || !protocols.includes(req.protocol)) {
      this.stop("service", name, `PacketWalk simulates it on ${protocols.map((p) => p.toUpperCase()).join(" and ")} port ${port} only.`, `${name} (${ip}): only ${protocols.map((p) => p.toUpperCase()).join(" and ")} ${port} is simulated.`);
    }
    this.step("service", name, "Answered by the instance's own host. Security groups, network ACLs and route tables don't apply to it.", "pass");
    return this.end(true, "reply", `${name} (${ip}) answers.`);
  }

  checkAddress(ip: string) {
    if (!isAddress(ip)) this.stop("internet", ip, "This isn't an IPv4 address.", `'${ip}' isn't an IPv4 address.`);
  }

  end(ok: boolean, symptom: AwsTrace["symptom"], summary: string): AwsTrace {
    const onPremises = this.onPremises && { hostId: this.onPremises.host.id, sourceIp: this.onPremises.sourceIp };
    const { steps, hops, path, egressIp, delivered, service, resolver, loadBalancer, forwarded } = this;
    return { ok, symptom, summary, steps, hops, path, ...(egressIp ? { egressIp } : {}), ...(delivered ? { delivered } : {}), ...(onPremises ? { onPremises } : {}), ...(service ? { service } : {}), ...(resolver ? { resolver } : {}), ...(loadBalancer ? { loadBalancer } : {}), ...(forwarded ? { forwarded } : {}) };
  }
}

/** Test one connection. The last failed step names what broke it, and `summary` says it in a sentence. */
export function walk(t: AwsTopology, req: AwsWalkRequest): AwsTrace {
  // Traffic doesn't stop at the edge of an account: a page that only has one account's part gets the same answer as a terminal.
  const w = new Walk(wholeOf(t), req);
  try { return w.run(); } catch (e) {
    if (e instanceof Stop) return { ...w.end(false, e.symptom, e.summary), ...(e.opened ? { opened: true as const } : {}) };
    throw e;
  }
}
