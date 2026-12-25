// Reachability Analyzer: can the configuration carry traffic from one resource to another, and if not, which component blocks it?
//
// It "analyzes the path between a source and destination by building a model of the network configuration" and "does not send packets":
// https://docs.aws.amazon.com/vpc/latest/reachability/how-reachability-analyzer-works.html
// So it follows the packet walk's rules, with these differences:
// - What runs on an instance doesn't count, so a closed port is still reachable. The page doesn't say whether a stopped instance matters: it doesn't here,
//   and the result has a note.
// - It looks for a path that works: "By default, the analysis considers all combinations of IP addresses and ports" (getting-started.html, same guide). One
//   source port whose reply gets back is enough, where the walk wants every port the client may pick.
// - "With the TCP protocol, when a network path traverses a transit gateway route table, only forward traffic is analyzed" (how-reachability-analyzer-works.html, "Considerations"). So a reply that gets lost there only shows with UDP.
// - It stops at an internet gateway, which can be the source or the destination but not a component in between (IGW_NAT_REFLECTION).
import { domainListsOf, firewallPortEdges, type FirewallOutcome } from "./firewallInspection";
import { publicIpOf } from "./instances";
import { activePeering, betweenAccounts } from "./peering";
import { anyAttachment, attachedAcross, attachmentBetween, shareTransitGateway } from "./transitGateways";
import { reservedAddresses } from "./cidr";
import { cidrContains } from "../shared/ip";
import type { AwsTopology, Direction, Instance, InternetGateway, NatGateway, NetworkAcl, Subnet, TransitGateway, TransitGatewayDxAttachment, TransitGatewayVpnAttachment } from "./topology";
import { networkAclVerdict } from "./networkAcls";
import {
  groupIdsOf, hostServiceAt, inAny, INTERNET_CLIENT_IP, isAddress, nodeOf, NOT_HOSTS, isTransit, portEdges, PRIVATE_BLOCKS, privateHolder, publicHolder, short, Stop, vpcIdOf, Walk,
  type AwsStepKind, type AwsTrace, type AwsWalkRequest, type ExplanationCode, type FirewallHop, type Leg, type Node, type Ports, type ReplyVerdict,
} from "./walk";

export interface AnalysisRequest {
  /** The id of an instance, of its network interface, or of an internet gateway. */
  source: string;
  /** The same kinds of id, or an IPv4 address. */
  destination: string;
  /** With an internet gateway at one end: the address on the internet to filter on. AWS lets you leave it out, and then tries them all. */
  internetIp?: string;
  /** "Valid values: tcp | udp": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateNetworkInsightsPath.html */
  protocol: "tcp" | "udp";
  /** 0 to 65535 (same page), where AWS makes it optional. */
  port: number;
}

export type PathComponentKind = "instance" | "network-interface" | "security-group" | "network-acl" | "route-table" | "nat-gateway" | "vpc-peering-connection" | "transit-gateway-attachment" | "transit-gateway-route-table" | "internet-gateway" | "vpc-endpoint" | "network-firewall";
export interface PathComponent { kind: PathComponentKind; id: string; detail?: string }

export interface Explanation {
  code: Exclude<ExplanationCode, "not-simulated">;
  /** The blocking component, when there's one to name. */
  kind?: PathComponentKind;
  id?: string;
  detail: string;
  /** Which way the traffic was going. */
  path: "forward" | "return";
}

export interface Analysis {
  request: AnalysisRequest;
  /** "not-simulated" when AWS's documentation doesn't say what the answer would be. `summary` then says what's unclear. */
  status: "reachable" | "not-reachable" | "not-simulated";
  summary: string;
  /** What the traffic crosses, in order. When it isn't reachable: up to the blocking component. */
  forward: PathComponent[];
  back: PathComponent[];
  /** When it isn't reachable: the first thing in the way. "There might be additional components blocking the path" (how-reachability-analyzer-works.html). */
  explanation?: Explanation;
  /** What the result leaves out. */
  notes: string[];
  /** The same as a walk, for the map. */
  walked: { request: AwsWalkRequest; trace: AwsTrace };
}

/** What each code means, in our words. AWS's: https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html */
export const EXPLANATIONS: Record<Explanation["code"], string> = {
  BAD_STATE_ROUTE: "The route exists, but it doesn't work: its target is gone.",
  BAD_STATE_VPN: "The VPN connection doesn't work: its tunnels are down.",
  DISCONNECTED_VPCS: "The source and the destination are in different VPCs, and nothing connects them.",
  FIREWALL_RULES_RESTRICTION: "A rule of the AWS Network Firewall firewall, or its policy's default action, blocks this traffic.",
  ENI_SG_RULES_MISMATCH: "None of the security group's rules applies to this traffic.",
  IGW_DESTINATION_ADDRESS_NOT_IN_RFC1918_EGRESS: "An internet gateway rejects outbound traffic to private addresses (RFC 1918).",
  IGW_DESTINATION_ADDRESS_NOT_IN_RFC6598_EGRESS: "An internet gateway rejects outbound traffic to shared addresses (RFC 6598).",
  IGW_EXPECTS_PUBLIC_ADDRESS: "With an internet gateway as the source or the destination, the address must be a public one.",
  IGW_NAT_REFLECTION: "The path goes through an internet gateway and back in, which Reachability Analyzer doesn't support. Analyze the path to the gateway, then the path from it.",
  IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS: "An internet gateway only lets traffic in to the public address of a network interface in its VPC.",
  IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS: "Traffic can only leave through an internet gateway from a network interface that has a public address.",
  INGRESS_RTB_TRAFFIC_REDIRECTION: "The internet gateway's route table redirects this subnet's traffic, so the subnet can't use a direct route to the gateway.",
  MORE_SPECIFIC_ROUTE: "The route that would work isn't used, because a more specific one matches.",
  NGW_REQUIRES_SOURCE_IN_VPC: "A NAT gateway only passes on traffic that starts in its own VPC.",
  NO_PATH: "There's no path from the source to the destination, for example because nothing has the address.",
  NO_ROUTE_TO_DESTINATION: "The route table has no route that leads to the destination.",
  PCX_REQUIRES_ADDRESS_IN_VPC_CIDR: "A VPC peering connection only carries traffic to and from addresses of the two VPCs it connects.",
  REGIONAL_NGW_ROUTE_AZ_RESTRICTION: "The regional NAT gateway doesn't cover the Availability Zone the traffic comes from.",
  SUBNET_ACL_RESTRICTION: "The subnet's network ACL doesn't let this traffic in or out.",
  TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION: "The transit gateway attachment isn't associated with a transit gateway route table.",
  TGW_ATTACH_VPC_AZ_RESTRICTION: "The transit gateway brings the traffic into the VPC in another Availability Zone than it has to: that of its sender or, in appliance mode, that of the forward path.",
  TGW_ROUTE_AZ_RESTRICTION: "The transit gateway's attachment has no subnet in the Availability Zone the traffic comes from.",
  TGW_RTB_BAD_STATE_ROUTE: "The transit gateway route table has a route to the destination, but it doesn't work: it's a blackhole.",
  VGW_PRIVATE_IP_ASSOCIATION_FOR_EGRESS: "A virtual private gateway only takes outbound traffic from a network interface in its own VPC.",
  VGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS: "A virtual private gateway only lets traffic in to the private address of a network interface in its own VPC.",
  VPCE_GATEWAY_PROTOCOL_RESTRICTION: "A gateway endpoint accepts only TCP and ping.",
  TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT: "The transit gateway route table has no route that leads to the destination's attachment.",
  UNASSOCIATED_COMPONENT: "The component isn't associated with a VPC.",
};

/** A source or destination that exists. `eni`: it was given as a network interface. */
type End = { instance: Instance; node: Node; eni: boolean } | { igw: InternetGateway };

function endAt(t: AwsTopology, id: string): End | undefined {
  const igw = t.internetGateways.find((g) => g.id === id);
  if (igw) return { igw };
  const instance = t.instances.find((i) => i.id === id || i.networkInterface.id === id);
  const node = instance && nodeOf(t, instance);
  return node && { instance, node, eni: instance.id !== id };
}

/** Any port. The guide's example of a reachable path has 0 to 65535 as its source ports: getting-started-cli.html. */
const ANY_PORT: Ports = [0, 65535];
/** How to call a source or destination in a sentence. */
function labelAt(t: AwsTopology, id: string): string {
  const end = endAt(t, id);
  return !end ? id : "igw" in end ? short(end.igw) : end.eni ? `${short(end.instance)}'s network interface` : short(end.instance);
}
const KINDS: Partial<Record<AwsStepKind, PathComponentKind>> = { "security-group": "security-group", "network-acl": "network-acl", "route-table": "route-table", "nat-gateway": "nat-gateway", "vpc-peering-connection": "vpc-peering-connection", "transit-gateway-attachment": "transit-gateway-attachment", "transit-gateway-route-table": "transit-gateway-route-table", "internet-gateway": "internet-gateway", "vpc-endpoint": "vpc-endpoint", "network-firewall": "network-firewall", instance: "instance" };

class AnalysisWalk extends Walk {
  forward: PathComponent[] = [];
  returned: PathComponent[] = [];
  returning = false;
  /** TCP over a transit gateway: the reply isn't looked at. */
  forwardOnly = false;
  /** A firewall's default action lets the connection open, and then drops it. */
  onlyOpens = false;
  /** The source ports whose reply gets through every network ACL so far, on the stretch being checked. */
  open: number[] = [];

  constructor(t: AwsTopology, readonly ask: AnalysisRequest, req: AwsWalkRequest) { super(t, req); }

  component(kind: PathComponentKind, id: string, detail?: string) { (this.returning ? this.returned : this.forward).push({ kind, id, ...(detail ? { detail } : {}) }); }

  override step(...args: Parameters<Walk["step"]>): void {
    const [kind, , detail, verdict, extra] = args;
    const as = KINDS[kind];
    if (as && extra?.id && verdict === "pass") this.component(as, extra.id, detail);
    super.step(...args);
  }

  /** An instance and its interface are two components. In the guide's example they come in this order, with the security group between interface and network ACL. */
  leaves({ instance, eni }: { instance: Instance; eni: boolean }) {
    if (!eni) this.component("instance", instance.id);
    this.component("network-interface", instance.networkInterface.id);
  }
  reaches(end: { instance: Instance; eni: boolean }) {
    this.component("network-interface", end.instance.networkInterface.id);
    if (!end.eni) this.component("instance", end.instance.id);
  }
  /** Security groups show up on the way back too, without a rule: they're stateful. */
  groupsOnReturn(i: Instance) { for (const id of i.networkInterface.securityGroupIds.slice(0, 1)) this.component("security-group", id, "Stateful: replies aren't checked."); }

  override replyAnswer(acl: NetworkAcl, direction: Direction, remoteIp: string, ports: Ports): ReplyVerdict {
    const answer = (port: number) => networkAclVerdict(acl, direction, { protocol: this.req.protocol, port, remoteIp });
    const before = this.open;
    const through = before.filter((p) => answer(p).allowed);
    if (!through.length) return { allowed: false, entry: answer(before[0]).entry, ports, why: "none of the ports a client could use gets its reply through." };
    this.open = through;
    return { allowed: true, entry: answer(through[0]).entry, ports: through.length === before.length ? ports : [through[0], through[0]], why: "" };
  }

  override back(leg: Leg): void {
    // The client uses one port for the whole stretch, so a port has to get past both network ACLs.
    this.open = [...new Set(this.t.networkAcls.flatMap((a) => [...portEdges(a.inbound, leg.ports), ...portEdges(a.outbound, leg.ports)]).concat(this.t.firewallPolicies.filter((p) => p.id === leg.firewall?.firewall.policyId || p.id === leg.into?.firewall.policyId).flatMap((p) => firewallPortEdges(this.t, p, leg.ports))))];
    super.back(leg);
  }

  /** One port that gets through is enough, here too. "Reachability Analyzer supports all stateful and stateless 5-tuple rules in Network Firewall" (how-reachability-analyzer-works.html), so it goes by those alone: "It doesn't support domain lists". */
  override firewallAnswer(hop: FirewallHop, way: "request" | "reply", srcIp: string, dstIp: string, ports: Ports): void {
    const answer = (port: number) => this.firewallOutcomes(hop.firewall, srcIp, dstIp, [port, port])[0];
    const tried = way === "request" ? this.firewallOutcomes(hop.firewall, srcIp, dstIp, ports).map((a) => a.port) : this.open;
    const through = tried.filter((p) => answer(p)[way].ok);
    if (way === "reply" && through.length) this.open = through;
    if (way === "request" && through.length && answer(through[0]).request.onlyOpens) this.onlyOpens = true;
    const port = through[0] ?? tried.find((p) => answer(p).request.ok) ?? tried[0];
    super.firewallAnswer(hop, way, srcIp, dstIp, [port, port]);
  }
  /** Its guide doesn't say what it makes of a default action that lets a connection open and then drops it. */
  override firewallCode(o: FirewallOutcome): ExplanationCode { return o.onlyOpens ? "not-simulated" : super.firewallCode(o); }

  /** The state of the instance and what listens on it aren't looked at. */
  override deliver(to: Node, srcIp: string, groups?: string[]): void {
    if (to.type === "nat") this.refuseAtNat(to.at, to.ip ?? "");
    this.securityGroups(to.at, "inbound", srcIp, groups);
    // "Network interfaces" can be a destination, but the guide says nothing about a Resolver endpoint's.
    if (to.type === "resolver") this.unsimulated(`The traffic gets as far as the Resolver endpoint ${short(to.at)}. AWS's documentation doesn't say how Reachability Analyzer treats those. Test it from the instance's terminal instead, with nslookup.`);
    // "Load balancers" can be in a path (how-reachability-analyzer-works.html), but not how the listener's port turns into the target's in an analysis. See also ELBV2_LISTENERS_MISMATCH and the codes like it.
    if (to.type === "load-balancer") this.unsimulated(`The traffic gets as far as the load balancer ${short(to.at)}. PacketWalk doesn't analyze paths through one. Test it on the load balancer's Test tab, or with curl from an instance.`);
    if (to.type === "endpoint") {
      // Its own destinations include "VPC endpoints" and "IP addresses", and paths can have a VPC endpoint in them (how-reachability-analyzer-works.html). It doesn't say whether the port matters there.
      if (this.req.protocol !== "tcp" || this.req.port !== 443) this.unsimulated(`The traffic gets as far as the interface endpoint ${short(to.at)}. AWS's documentation doesn't say what the result is for anything but HTTPS, TCP 443, there.`);
      this.component("network-interface", to.at.interfaces.find((n) => n.privateIp === to.ip)!.id);
      return this.throughInterface(to.at);
    }
    this.delivered = { instanceId: to.at.id, sourceIp: srcIp };
  }

  /** The analyzer takes a VPC endpoint as a destination, but the guide doesn't say what it makes of an address of the service behind one. */
  override throughEndpoint(_from: Node, dstIp: string, _srcIp: string, _ports: Ports, id: string): void {
    this.unsimulated(`The traffic gets as far as the gateway endpoint ${id}. AWS's documentation doesn't say what the result is for ${dstIp}, an address of the service behind it. Test it from the instance's terminal instead.`);
  }

  /** Both a VPN connection and a virtual private gateway can be in a path (BAD_STATE_VPN and the VGW_ codes in explanation-codes.html), but the guide doesn't say what the result is for an address on premises. */
  override throughVpn(_from: Node, dstIp: string, _srcIp: string, _ports: Ports, id: string): void {
    this.unsimulated(`The traffic gets as far as the virtual private gateway ${id}. AWS's documentation doesn't say what the result is for ${dstIp}, an address on premises. Test it from the instance's terminal instead.`);
  }

  /**
   * "To analyze paths across multiple AWS accounts, enable trusted access for Reachability Analyzer with your organization": https://docs.aws.amazon.com/vpc/latest/reachability/multi-account.html
   * That isn't simulated, and the page doesn't say what the result is without it.
   */
  override throughPeering(from: Node, dstIp: string, srcIp: string, ports: Ports, id: string, groups?: string[]): void {
    const p = this.t.peeringConnections.find((x) => x.id === id);
    if (p && betweenAccounts(p)) this.unsimulated(`The path goes over ${short(p)} into another account. Reachability Analyzer needs trusted access in the organization for that, which isn't simulated. Test it from the instance's terminal instead.`);
    super.throughPeering(from, dstIp, srcIp, ports, id, groups);
  }

  /** The same for a transit gateway of another account, or one that leads to another account's VPC. */
  override intoTransit(subnet: Subnet, tgwId: string, srcIp: string, dstIp: string, reply?: Ports): ReturnType<Walk["intoTransit"]> {
    const across = (id: string | undefined) => { const a = anyAttachment(this.t, id); return !!a && attachedAcross(a); };
    const stop = () => this.unsimulated(`The path goes over the transit gateway ${tgwId} into another account. Reachability Analyzer needs trusted access in the organization for that, which isn't simulated. Test it from the instance's terminal instead.`);
    if (across(attachmentBetween(this.t, tgwId, subnet.vpcId)?.id)) stop();
    const inside = super.intoTransit(subnet, tgwId, srcIp, dstIp, reply);
    return across(inside.target.id) ? stop() : inside;
  }

  override transitToSite(_from: Node, { tgw }: { tgw: TransitGateway }, _target: TransitGatewayVpnAttachment | TransitGatewayDxAttachment, dstIp: string): void {
    this.unsimulated(`The traffic gets as far as the transit gateway ${tgw.id}. AWS's documentation doesn't say what the result is for ${dstIp}, an address on premises. Test it from the instance's terminal instead.`);
  }

  override refuseAtNat(nat: NatGateway, ip: string): never {
    if (this.t.internetGateways.some((g) => g.id === this.ask.source)) {
      this.stop("nat-gateway", short(nat), `${ip} belongs to a NAT gateway, which only passes on traffic that starts inside its VPC.`, `${ip} belongs to NAT gateway ${short(nat)}, which lets nothing in.`, { id: nat.id, code: "NGW_REQUIRES_SOURCE_IN_VPC" });
    }
    return this.unsimulated(`${ip} belongs to NAT gateway ${short(nat)}. AWS's documentation doesn't say how Reachability Analyzer treats a NAT gateway as the destination.`);
  }

  override throughInternetGateway(from: Node, dstIp: string, ports: Ports): void {
    const { igw, publicIp } = this.egress(from, dstIp);
    if (igw.id === this.ask.destination) { this.addLeg({ from, via: "internet", srcIp: publicIp, dstIp, ports }); return; }
    // The destination is another VPC's gateway, and the traffic left through its own.
    if (this.t.internetGateways.some((g) => g.id === this.ask.destination)) this.stop("internet-gateway", short(igw), `The traffic leaves through ${short(igw)}, the internet gateway of its own VPC, and not through ${labelAt(this.t, this.ask.destination)}.`, `The path to ${dstIp} goes through ${short(igw)}, not through ${labelAt(this.t, this.ask.destination)}.`, { id: igw.id, code: "NO_PATH" });
    if (publicHolder(this.t, dstIp)) {
      this.stop("internet-gateway", short(igw), `${dstIp} is a public address of this account, so the traffic would go out through the internet gateway and back in.`, `The path to ${dstIp} goes through the internet gateway and back in, which Reachability Analyzer doesn't support.`, { id: igw.id, code: "IGW_NAT_REFLECTION" });
    }
    this.unsimulated(`The traffic gets as far as ${short(igw)}, but AWS's documentation doesn't say what the result is for an address on the internet. Choose the internet gateway as the destination, with ${dstIp} as the address.`);
  }

  unsimulated(summary: string): never { return this.stop("instance", "", summary, summary, { code: "not-simulated" }); }

  refuse(code: Explanation["code"], detail: string, id?: string, kind: AwsStepKind = "instance"): never { return this.stop(kind, id ?? "", detail, detail, { id, code }); }

  analyze(): void {
    const { t, ask } = this;
    const { source, destination } = ask;
    const from = endAt(t, source), to = endAt(t, destination);
    if (!from) this.unsimulated(`There's no ${source} here to start from.`);
    if (!to && !isAddress(destination)) this.unsimulated(`There's no ${destination} here, and it isn't an IPv4 address.`);
    if (source === destination || to && "instance" in to && "instance" in from && to.instance.id === from.instance.id) this.unsimulated("The source and the destination are the same. Choose two different ones.");
    for (const end of [from, to]) if (end && "igw" in end && !end.igw.vpcId) this.refuse("UNASSOCIATED_COMPONENT", `${short(end.igw)} isn't attached to a VPC.`, end.igw.id, "internet-gateway");
    const vpcOfEnd = (e: End) => ("igw" in e ? e.igw.vpcId! : vpcIdOf(e.node));
    const vpcId = vpcOfEnd(from);
    // "The source and destination resources must be in the same VPC or in VPCs that are connected through a VPC peering connection or a transit gateway"
    // (how-reachability-analyzer-works.html).
    if (to && vpcOfEnd(to) !== vpcId && !activePeering(t, vpcId, vpcOfEnd(to)) && !shareTransitGateway(t, vpcId, vpcOfEnd(to))) this.refuse("DISCONNECTED_VPCS", `${labelAt(t, source)} is in ${vpcId}, and ${labelAt(t, destination)} is in ${vpcOfEnd(to)}. Nothing connects the two.`);

    if ("igw" in from) this.fromGateway(from.igw, vpcId, to);
    else {
      this.leaves(from);
      const i = from.instance;
      this.path.push(i.id);
      const vpc = t.vpcs.find((v) => v.id === vpcId);
      let ip = destination;
      if (to && "igw" in to) {
        ip = this.checkInternetIp();
        if (vpc?.cidrs.some((c) => cidrContains(c, ip))) this.refuse("NO_PATH", `${ip} is inside the VPC, so the local route keeps traffic to it away from the internet gateway.`);
      } else if (to) ip = to.instance.networkInterface.privateIp;
      else {
        if (ip === i.networkInterface.privateIp) this.unsimulated("That's the source's own address. Choose another destination.");
        if (vpc && hostServiceAt(vpc, ip)) this.unsimulated(`${ip} is a service every instance reaches through its own host. AWS's documentation doesn't say what Reachability Analyzer makes of it.`);
        if (inAny(NOT_HOSTS, ip)) this.refuse("NO_PATH", `Nothing can have the address ${ip}.`);
        const subnet = t.subnets.find((s) => s.vpcId === vpcId && cidrContains(s.cidr, ip));
        if (subnet && reservedAddresses(subnet.cidr).some((r) => r.ip === ip)) this.refuse("NO_PATH", `AWS keeps ${ip} for itself in ${short(subnet)}, so no resource has it.`);
      }
      const at = privateHolder(t, vpcId, ip) ?? this.peerHolder(from.node, ip);
      this.securityGroups(i, "outbound", ip, groupIdsOf(at));
      this.send(from.node, ip, ANY_PORT, i.networkInterface.securityGroupIds);
    }
    const last = this.delivered && t.instances.find((i) => i.id === this.delivered!.instanceId);
    const lastEnd = last && { instance: last, eni: !!to && "eni" in to && to.eni };
    if (lastEnd) this.reaches(lastEnd);

    this.forwardOnly = this.req.protocol === "tcp" && this.legs.some((l) => isTransit(l.via));
    if (this.forwardOnly) {
      if (this.onlyOpens) this.unsimulated("The connection opens, and then the firewall's default action Drop established drops the rest. AWS's documentation doesn't say what Reachability Analyzer makes of that. Test it from the instance's terminal instead.");
      return;
    }
    this.returning = true;
    for (const leg of [...this.legs].reverse()) {
      if (leg.to?.type === "endpoint") {
        const { at, ip } = leg.to;
        this.component("vpc-endpoint", at.id);
        this.component("network-interface", at.interfaces.find((n) => n.privateIp === ip)!.id);
        this.component("security-group", at.securityGroupIds[0], "Stateful: replies aren't checked.");
      } else if (leg.to?.type === "nat") this.component("nat-gateway", leg.to.at.id);
      else if (lastEnd) { if (leg === this.legs[this.legs.length - 1]) { this.leaves(lastEnd); this.groupsOnReturn(lastEnd.instance); } }
      else this.component("internet-gateway", destination);
      this.back(leg);
    }
    if ("igw" in from) this.component("internet-gateway", from.igw.id);
    else { this.groupsOnReturn(from.instance); this.reaches(from); }
  }

  /** The address on the internet, for an internet gateway at either end: "IP addresses must be public IP addresses" there (IGW_EXPECTS_PUBLIC_ADDRESS). */
  checkInternetIp(): string {
    const ip = this.ask.internetIp?.trim() || INTERNET_CLIENT_IP;
    if (!isAddress(ip)) this.unsimulated(`'${ip}' isn't an IPv4 address.`);
    if (inAny([...PRIVATE_BLOCKS, ...NOT_HOSTS], ip)) this.refuse("IGW_EXPECTS_PUBLIC_ADDRESS", `${ip} isn't a public address.`);
    return ip;
  }

  fromGateway(igw: InternetGateway, vpcId: string, to?: End) {
    const { t, ask } = this;
    this.path.push(igw.id);
    const client = this.checkInternetIp();
    const instance = to && "instance" in to ? to.instance : undefined;
    const ip = instance ? publicIpOf(t, instance) : ask.destination;
    if (!instance && inAny([...PRIVATE_BLOCKS, ...NOT_HOSTS], ip!)) this.refuse("IGW_EXPECTS_PUBLIC_ADDRESS", `${ip} isn't a public address.`);
    const holder = ip ? publicHolder(t, ip) : undefined;
    if (!holder || vpcIdOf(holder) !== vpcId) {
      const who = instance && holder ? `${short(instance)} is in another VPC, and the gateway only serves its own` : instance ? `${short(instance)} has no public IPv4 address` : `No network interface in the VPC has the public address ${ip}`;
      this.refuse("IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS", `${who}, so the internet gateway has nowhere to send the traffic.`, igw.id, "internet-gateway");
    }
    this.enter(holder, ip!, client, ANY_PORT);
  }
}

/** Run one analysis. */
export function analyzeReachability(t: AwsTopology, ask: AnalysisRequest): Analysis {
  const to = endAt(t, ask.destination), from = endAt(t, ask.source);
  const destinationIp = !to ? ask.destination : "igw" in to ? ask.internetIp?.trim() || INTERNET_CLIENT_IP : from && "igw" in from ? publicIpOf(t, to.instance) ?? "" : to.instance.networkInterface.privateIp;
  const request: AwsWalkRequest = { source: from && "instance" in from ? from.instance.id : ask.source, destinationIp, protocol: ask.protocol, port: ask.port };
  const w = new AnalysisWalk(t, ask, request);
  let failure: Stop | undefined;
  try { w.analyze(); } catch (e) {
    if (!(e instanceof Stop)) throw e;
    failure = e;
  }
  const last = w.steps[w.steps.length - 1];
  const code = failure && (last.code ?? "NO_PATH");
  const status = !failure ? "reachable" : code === "not-simulated" ? "not-simulated" : "not-reachable";
  const summary = failure?.summary ?? `${ask.protocol.toUpperCase()} ${ask.port} gets from ${labelAt(t, ask.source)} to ${labelAt(t, ask.destination)}${w.forwardOnly ? "" : ", and its reply gets back"}.`;
  const notes: string[] = [];
  const ends = [from, to].flatMap((e) => (e && "instance" in e ? [e.instance] : []));
  if (status !== "not-simulated") {
    // "When Reachability Analyzer encounters an unsupported rule in Network Firewall, it provides an informational message in the path details" (how-reachability-analyzer-works.html). The words are ours.
    for (const f of t.networkFirewalls.filter((x) => w.steps.some((s) => s.id === x.id))) {
      const lists = domainListsOf(t, t.firewallPolicies.find((p) => p.id === f.policyId)!);
      if (lists.length) notes.push(`${short(f)} has domain lists: ${lists.map((g) => g.name).join(", ")}. Reachability Analyzer doesn't support those and leaves them out. Test a web request with curl from an instance.`);
    }
    for (const i of ends) if (i.state === "stopped") notes.push(`${short(i)} is stopped. AWS's documentation doesn't say whether Reachability Analyzer looks at that, so this result covers the network configuration only.`);
  }
  // UNIDIRECTIONAL_PATH_ANALYSIS_ONLY: "There might be a blocking configuration in the reverse path, which could not be analyzed" (https://docs.aws.amazon.com/vpc/latest/reachability/additional-detail-codes.html).
  if (w.forwardOnly && status === "reachable") notes.push("Only the way there was analyzed. With TCP, Reachability Analyzer doesn't look at the reply when the path goes through a transit gateway route table. Something may still block the reply: test the connection from an instance, or analyze the path with UDP.");
  const target = w.delivered && t.instances.find((i) => i.id === w.delivered!.instanceId);
  if (status === "reachable" && target && !target.listening.some((l) => l.protocol === ask.protocol && l.port === ask.port)) {
    notes.push(`Nothing listens on ${ask.protocol.toUpperCase()} ${ask.port} on ${short(target)}, so a real connection still gets no answer from it. Reachability Analyzer checks the network, not what runs on the instance.`);
  }
  const explanation: Explanation | undefined = failure && code !== "not-simulated" && code
    ? { code, ...(last.id && KINDS[last.kind] ? { kind: KINDS[last.kind], id: last.id } : {}), detail: last.detail.replace(/^Reply: /, ""), path: last.reply ? "return" : "forward" }
    : undefined;
  return {
    request: ask, status, summary, forward: status === "not-simulated" ? [] : w.forward, back: status === "not-simulated" ? [] : w.returned, ...(explanation ? { explanation } : {}), notes,
    walked: { request, trace: w.end(!failure, failure ? "timeout" : "reply", summary) },
  };
}

/**
 * What an analysis leaves behind for lab steps: `analyzed:<source>:<destination>:<tcp-80>:<"reachable" or the explanation code>`. They differ from a connection
 * test's marks, because nothing was sent.
 */
export const analysisMarks = ({ request: q, status, explanation }: Analysis): string[] =>
  (status === "not-simulated" ? [] : [`analyzed:${q.source}:${q.destination}:${q.protocol}-${q.port}:${explanation?.code ?? status}`]);
