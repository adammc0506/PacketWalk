// The packet walk: one connection followed there and back, check by check, stopping at the first thing that breaks it. Nothing is sent.
//
// On the way out: security group, network ACL (only at the subnet's edge), route table, target. On the way in: network ACL, then security group.
// https://docs.aws.amazon.com/vpc/latest/userguide/infrastructure-security.html ("Compare security groups and network ACLs")
// The reply skips security groups, which are stateful, and meets every network ACL again, on the port the client picked.
import { cidrContains, ipToInt, type Cidr } from "../shared/ip";
import type { Trace, TraceStep } from "../shared/trace";
import { dnsServerIp, reservedAddresses } from "./cidr";
import { instancesInVpc, publicIpOf, PUBLIC_POOL, subnetOf } from "./instances";
import { gatewayOf } from "./internetGateways";
import { coveredZones, natElasticIp, natSubnetOf } from "./natGateways";
import { entryLabel, networkAclFor, networkAclVerdict } from "./networkAcls";
import { matchRoute, RESERVED_DESTINATION, routeState, routesOf, routeTableFor } from "./routes";
import { portLabel, protocolLabel, type TrafficSample } from "./rules";
import { securityGroupVerdict } from "./securityGroups";
import { labelOf, nameOf, type AwsTopology, type Direction, type Instance, type NatGateway, type NetworkAcl, type NetworkAclEntry, type OperatingSystem, type Route, type Subnet, type Vpc, type ZonalNatGateway } from "./topology";

/** Use as `source` to connect from a simulated client on the internet. */
export const INTERNET = "internet";
/** That client's address, unless the request gives another: RFC 5737, and outside the blocks PacketWalk takes public addresses from. */
export const INTERNET_CLIENT_IP = "198.51.100.10";

/** What to test. ICMP is a ping: an echo request, answered by an echo reply. */
export type AwsWalkRequest = {
  /** An instance's id, or `INTERNET`. */
  source: string;
  /** For the internet: the client's address. */
  sourceIp?: string;
  destinationIp: string;
} & ({ protocol: "tcp" | "udp"; port: number } | { protocol: "icmp" });

export type AwsStepKind = "security-group" | "network-acl" | "route-table" | "internet-gateway" | "nat-gateway" | "internet" | "instance" | "service";
export interface AwsTraceStep extends TraceStep<AwsStepKind> {
  /** The resource that decided, when it's one in the account. */
  id?: string;
  /** Set on the way back. */
  reply?: true;
}

/** `hops` are the ids of the NAT gateways and internet gateways it went through. */
export interface AwsTrace extends Trace<AwsTraceStep> {
  /** The connection as the instance that got it sees it. Absent when none did. */
  delivered?: { instanceId: string; sourceIp: string };
  /**
   * Where the request got to, for the map: the source, then the ids of what it passed or was turned away by, in order. `INTERNET` stands for any
   * host outside. Only the source when nothing left it, or when there's nothing at the address.
   */
  path: string[];
}

/** First and last port. */
type Ports = [number, number];
/**
 * The ports a client picks its own from, which replies go back to: https://docs.aws.amazon.com/vpc/latest/userguide/custom-network-acl.html ("Ephemeral ports").
 * "Many Linux kernels (including the Amazon Linux kernel) use ports 32768-61000", "Windows Server 2008 and later versions use ports 49152-65535" and
 * "A NAT gateway uses ports 1024-65535". PacketWalk's client on the internet is a Linux one.
 */
export const EPHEMERAL_PORTS = { linux: [32768, 61000] as Ports, windows: [49152, 65535] as Ports, natGateway: [1024, 65535] as Ports };
const clientPorts = (os: OperatingSystem): Ports => (os === "Windows" ? EPHEMERAL_PORTS.windows : EPHEMERAL_PORTS.linux);

/**
 * Services every instance reaches through its own host: "Security groups and network ACLs do not filter this traffic", and it isn't forwarded
 * "according to customer-configured routes". https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-instance-addressing.html ("Link-local addresses")
 * The ports are the standard ones of HTTP, DNS and NTP. Other services there, such as Windows activation, aren't simulated.
 */
const HOST_SERVICES: { ip: string; name: string; port: number; protocols: string[] }[] = [
  { ip: "169.254.169.254", name: "Instance Metadata Service", port: 80, protocols: ["tcp"] },
  { ip: "169.254.169.253", name: "Amazon DNS server", port: 53, protocols: ["udp", "tcp"] },
  { ip: "169.254.169.123", name: "Amazon Time Sync Service", port: 123, protocols: ["udp"] },
];

/** The DNS server is also at the base of the VPC's primary block plus two: https://docs.aws.amazon.com/vpc/latest/userguide/AmazonDNS-concepts.html */
const hostServiceAt = (vpc: Vpc, ip: string) => (ip === dnsServerIp(vpc) ? { ...HOST_SERVICES[1], ip } : HOST_SERVICES.find((s) => s.ip === ip));

/**
 * Addresses an internet gateway turns away, as a source or a destination: IGW_DESTINATION_ADDRESS_NOT_IN_RFC1918_EGRESS and the three codes like it on
 * https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html (RFC 1918 and RFC 6598).
 */
const PRIVATE_BLOCKS: Cidr[] = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];
/** No internet host has these: this network, loopback, link-local, multicast and reserved (IANA's special-purpose registry). */
const NOT_HOSTS: Cidr[] = ["0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/3"];
const inAny = (blocks: Cidr[], ip: string) => blocks.some((b) => cidrContains(b, ip));

/** Something with an address in the VPC, which can send, forward or answer. A regional NAT gateway is in no subnet and has no private address. */
type Node =
  | { type: "instance"; at: Instance; subnet: Subnet; ip: string }
  | { type: "nat"; at: NatGateway; subnet?: Subnet; ip?: string };

/**
 * One stretch of the way there, between two places that keep the packet's addresses the same. The reply crosses it in the other direction.
 * `from` is absent for a client on the internet, and `to` for a host there.
 */
interface Leg { from?: Node; to?: Node; via: "vpc" | "internet"; srcIp: string; dstIp: string; ports: Ports }

/** Thrown by a check that fails, and caught in `walk`. The step that explains it is already in the list. */
class Stop { constructor(readonly summary: string) {} }

const nodeOf = (t: AwsTopology, i: Instance): Node | undefined => {
  const subnet = subnetOf(t, i);
  return subnet && { type: "instance", at: i, subnet, ip: i.networkInterface.privateIp };
};
const zonalNode = (t: AwsTopology, at: ZonalNatGateway): Node => ({ type: "nat", at, subnet: natSubnetOf(t, at), ip: at.privateIp });
const natNode = (t: AwsTopology, at: NatGateway): Node => (at.availabilityMode === "zonal" ? zonalNode(t, at) : { type: "nat", at });

/** What has a private address in a VPC. */
function privateHolder(t: AwsTopology, vpcId: string, ip: string): Node | undefined {
  const instance = instancesInVpc(t, vpcId).find((i) => i.networkInterface.privateIp === ip);
  if (instance) return nodeOf(t, instance);
  const nat = t.natGateways.find((n) => n.vpcId === vpcId && n.availabilityMode === "zonal" && n.privateIp === ip);
  return nat && natNode(t, nat);
}

/** What has a public address of the account. */
function publicHolder(t: AwsTopology, ip: string): Node | undefined {
  const instance = t.instances.find((i) => publicIpOf(t, i) === ip);
  if (instance) return nodeOf(t, instance);
  const nat = t.natGateways.find((n) => (n.availabilityMode === "zonal" ? natElasticIp(t, n)?.publicIp === ip : Object.values(n.zoneIps).includes(ip)));
  return nat && natNode(t, nat);
}

const vpcIdOf = (n: Node): string => (n.type === "nat" ? n.at.vpcId : n.subnet.vpcId);
const short = (r: Parameters<typeof labelOf>[0]) => nameOf(r) || r.id;
const portsText = ([from, to]: Ports) => (from === to ? String(from) : `${from}-${to}`);

/**
 * A network ACL's answer for a reply, which goes to a port somewhere in `ports`. The client picks that port, so every one of them has to get
 * through: `port` is the first that doesn't, and `some` says others do.
 */
function replyVerdict(acl: NetworkAcl, direction: Direction, protocol: string, remoteIp: string, ports: Ports): { allowed: boolean; entry: NetworkAclEntry; port: number; some: boolean } {
  // The answer can only change where a rule starts, or just after it ends.
  const edges = acl[direction].flatMap((e) => (e.protocol === "tcp" || e.protocol === "udp" ? [e.from!, e.to! + 1] : [])).filter((p) => p > ports[0] && p <= ports[1]);
  const answers = [ports[0], ...edges.sort((a, b) => a - b)].map((port) => ({ port, ...networkAclVerdict(acl, direction, { protocol, port, remoteIp }) }));
  const blocked = answers.find((a) => !a.allowed);
  return { ...(blocked ?? answers[0]), some: answers.some((a) => a.allowed) };
}

class Walk {
  steps: AwsTraceStep[] = [];
  hops: string[] = [];
  path: string[] = [];
  legs: Leg[] = [];
  egressIp?: string;
  delivered?: AwsTrace["delivered"];

  constructor(readonly t: AwsTopology, readonly req: AwsWalkRequest) {}

  step(kind: AwsStepKind, resource: string, detail: string, verdict: AwsTraceStep["verdict"], extra: { id?: string; reply?: boolean } = {}) {
    this.steps.push({ kind, resource, detail: extra.reply ? `Reply: ${detail}` : detail, verdict, ...(extra.id ? { id: extra.id } : {}), ...(extra.reply ? { reply: true as const } : {}) });
  }
  stop(kind: AwsStepKind, resource: string, detail: string, summary: string, extra: { id?: string; reply?: boolean } = {}): never {
    this.step(kind, resource, detail, "fail", extra);
    throw new Stop(summary);
  }

  goTo(id: string) { if (this.path[this.path.length - 1] !== id) this.path.push(id); }

  /** "TCP 443", or "ping". */
  get traffic(): string { return this.req.protocol === "icmp" ? "ping" : `${this.req.protocol.toUpperCase()} ${this.req.port}`; }
  /** The request, as rules see it. A ping's "Echo Request" is ICMP type 8, code 0 (RFC 792). */
  sample(remoteIp: string): TrafficSample {
    return this.req.protocol === "icmp" ? { protocol: "icmp", icmpType: 8, icmpCode: 0, remoteIp } : { protocol: this.req.protocol, port: this.req.port, remoteIp };
  }

  /** `remoteGroups`: the other end's groups, when the packet carries its private address. */
  securityGroups(i: Instance, direction: Direction, remoteIp: string, remoteGroups: string[] = []) {
    const groups = this.t.securityGroups.filter((g) => i.networkInterface.securityGroupIds.includes(g.id));
    const { allowed, matches } = securityGroupVerdict(this.t, groups, direction, { ...this.sample(remoteIp), remoteGroups });
    const names = groups.map((g) => g.name).join(", ");
    const way = direction === "outbound" ? `to ${remoteIp}` : `from ${remoteIp}`;
    if (!allowed) this.stop("security-group", names, `No ${direction} rule of ${short(i)}'s security groups allows ${this.traffic} ${way}. What isn't allowed is dropped.`, `The security groups of ${short(i)} don't allow ${direction} ${this.traffic} ${way}.`, { id: groups[0]?.id });
    const { group, rule } = matches[0];
    this.step("security-group", group.name, `${direction === "outbound" ? "Outbound" : "Inbound"} rule for ${rule.protocol === "-1" ? "all traffic" : protocolLabel(rule)}${portLabel(rule) === "All" ? "" : ` ${portLabel(rule)}`} allows ${this.traffic} ${way}.`, "pass", { id: group.id });
  }

  /**
   * The subnet's network ACL, for the request or (with `reply`, the ports it can go to) for the reply. Stateless, so both are checked:
   * https://docs.aws.amazon.com/vpc/latest/userguide/vpc-network-acls.html
   */
  networkAcl(subnet: Subnet, direction: Direction, remoteIp: string, reply?: Ports) {
    const acl = networkAclFor(this.t, subnet);
    const extra = { id: acl?.id, reply: !!reply };
    if (!acl) this.stop("network-acl", subnet.id, "The subnet has no network ACL, which can't happen on AWS.", `${short(subnet)} has no network ACL.`, extra);
    const { protocol } = this.req;
    const icmp = protocol === "icmp";
    // An "Echo Reply" is type 0, code 0 (RFC 792).
    const v: { allowed: boolean; entry: NetworkAclEntry; port?: number; some?: boolean } = !reply ? networkAclVerdict(acl, direction, this.sample(remoteIp))
      : icmp ? networkAclVerdict(acl, direction, { protocol, icmpType: 0, icmpCode: 0, remoteIp })
        : replyVerdict(acl, direction, protocol, remoteIp, reply);
    const what = !reply ? this.traffic : icmp ? "the echo reply" : `${protocol.toUpperCase()} ${portsText(reply)}`;
    const where = `${direction === "outbound" ? "leaving" : "entering"} ${short(subnet)} ${direction === "outbound" ? "to" : "from"} ${remoteIp}`;
    const rule = `${direction} rule ${entryLabel(v.entry)}`;
    const Rule = rule[0].toUpperCase() + rule.slice(1);
    if (v.allowed) { this.step("network-acl", short(acl), `${Rule} allows ${what} ${where}.`, "pass", extra); return; }
    const some = v.some ? ` Other ports in that range get through, so on AWS some connections work and others hang. PacketWalk counts that as broken.` : "";
    const blocked = reply && !icmp ? `${what} (the ports the client picks from) ${where}: port ${v.port} is denied.${some}` : `${what} ${where}.`;
    this.stop("network-acl", short(acl), `${Rule} denies ${blocked}${reply ? " Network ACLs are stateless, so the reply needs a rule of its own." : ""}`,
      reply ? `The request arrives, but the network ACL of ${short(subnet)} drops the reply (${rule}).` : `The network ACL of ${short(subnet)} denies ${this.traffic} (${rule}).`, extra);
  }

  /**
   * The subnet's route for an address, checked. For the reply the caller judges the target. No matching route: NO_ROUTE_TO_DESTINATION on
   * https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html, and a blackhole one is BAD_STATE_ROUTE there.
   */
  route(found: ReturnType<Walk["lookup"]>, subnet: Subnet, ip: string, reply = false): Route {
    const { table, route } = found;
    const extra = { id: table?.id, reply };
    const name = table ? short(table) : subnet.id;
    if (!table || !route) this.stop("route-table", name, cidrContains(RESERVED_DESTINATION, ip) ? `Nothing in ${RESERVED_DESTINATION} is forwarded, whatever the routes say.` : `No route for ${ip} in the route table of ${short(subnet)}, so it's dropped.`, `${short(subnet)} has no route to ${ip}.`, extra);
    if (routeState(this.t, table, route) === "blackhole") this.stop("route-table", name, `${ip} matches ${route.destination}, whose target ${route.target.type === "local" ? "" : `${route.target.id} `}is gone (blackhole), so it's dropped.`, `The route for ${ip} in ${short(subnet)} is a blackhole.`, extra);
    return route;
  }
  lookup(subnet: Subnet, ip: string) {
    const table = routeTableFor(this.t, subnet)?.table;
    return { table, route: table && matchRoute(routesOf(this.t, table), ip) };
  }
  routed({ table, route }: ReturnType<Walk["lookup"]>, ip: string, reply = false) {
    this.step("route-table", short(table!), `${ip} matches ${route!.destination}, target ${route!.target.type === "local" ? "local" : route!.target.id}.`, "pass", { id: table!.id, reply });
  }

  /**
   * From an instance or a NAT gateway towards `dstIp`. `ports`: what the sender picked its own port from.
   * `groups`: the sender's security groups, while the packet still has its private address.
   */
  send(from: Node, dstIp: string, ports: Ports, groups?: string[]): void {
    const { t } = this;
    const srcIp = from.ip ?? "";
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
    if (route.target.type === "local") return this.arrive(from, dstIp, srcIp, ports, groups);
    if (route.target.type === "internet-gateway") return this.throughInternetGateway(from, dstIp, ports);

    if (from.type === "nat") {
      this.stop("nat-gateway", short(from.at), `The route table of its own subnet sends ${dstIp} to ${route.target.id === from.at.id ? "the NAT gateway itself" : "another NAT gateway"}. A public NAT gateway belongs in a public subnet, with a route to an internet gateway.`, `${short(from.at)} has no way out: its subnet has no route to an internet gateway for ${dstIp}.`, { id: from.at.id });
    }
    const gateway = natNode(t, nat!);
    this.goTo(nat!.id);
    if (gateway.subnet && !staysInside) this.networkAcl(gateway.subnet, "inbound", srcIp);
    this.hops.push(nat!.id);
    this.legs.push({ from, to: gateway, via: "vpc", srcIp, dstIp, ports });
    // Its interface has no security group: https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-basics.html
    // It "maps the source private IPv4 address of the instances to the private IPv4 address of the NAT gateway" (vpc-nat-gateway.html), and picks a new port
    // for it: REMAP_EPHEMERAL_PORT on https://docs.aws.amazon.com/vpc/latest/reachability/explanation-codes.html.
    this.step("nat-gateway", short(nat!), gateway.ip ? `Changes the source from ${srcIp} to its own private address, ${gateway.ip}, and passes it on.` : `Takes it over from ${srcIp}. A regional NAT gateway is in no subnet, so no network ACL is checked there.`, "pass", { id: nat!.id });
    this.send(gateway, dstIp, EPHEMERAL_PORTS.natGateway);
  }

  /**
   * A regional NAT gateway has a route table of its own, "with a pre-configured route to the internet gateway":
   * https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html, which says nothing about traffic to an address inside the VPC.
   */
  sendFromRegional(from: Node, dstIp: string, ports: Ports): void {
    const vpc = this.t.vpcs.find((v) => v.id === vpcIdOf(from));
    if (vpc?.cidrs.some((c) => cidrContains(c, dstIp))) {
      this.stop("nat-gateway", short(from.at), `Not simulated: AWS's documentation doesn't say what a regional NAT gateway does with traffic to ${dstIp}, inside its own VPC.`, "PacketWalk doesn't simulate traffic inside a VPC through a regional NAT gateway.", { id: from.at.id });
    }
    this.throughInternetGateway(from, dstIp, ports);
  }

  /** Delivery inside the VPC, by the local route or within the subnet. */
  arrive(from: Node, dstIp: string, srcIp: string, ports: Ports, groups?: string[]): void {
    const { t } = this;
    const vpcId = vpcIdOf(from);
    const subnet = t.subnets.find((s) => s.vpcId === vpcId && cidrContains(s.cidr, dstIp));
    if (!subnet) this.stop("instance", dstIp, `No subnet of the VPC contains ${dstIp}.`, `Nothing in the VPC has the address ${dstIp}.`);
    const to = privateHolder(t, vpcId, dstIp);
    if (to) this.goTo(to.at.id);
    if (subnet.id !== from.subnet?.id) this.networkAcl(subnet, "inbound", srcIp);
    if (!to) this.stop("instance", dstIp, `Nothing in ${short(subnet)} has the address ${dstIp}.`, `Nothing answers at ${dstIp}.`);
    this.legs.push({ from, to, via: "vpc", srcIp, dstIp, ports });
    this.deliver(to, srcIp, groups);
  }

  /** Out of the VPC, with the sender's public address in place of its private one. */
  throughInternetGateway(from: Node, dstIp: string, ports: Ports): void {
    const { t } = this;
    const igw = gatewayOf(t, vpcIdOf(from));
    if (!igw) this.stop("internet-gateway", vpcIdOf(from), "The VPC has no internet gateway attached.", "The VPC has no internet gateway attached.");
    const extra = { id: igw.id };
    this.goTo(igw.id);
    if (inAny(PRIVATE_BLOCKS, dstIp)) this.stop("internet-gateway", short(igw), `${dstIp} is a private address. Internet gateways reject traffic to those.`, `${dstIp} is a private address, which can't be reached through an internet gateway.`, extra);
    const publicIp = this.publicAddress(from);
    // "To enable communication over the internet for IPv4, your instance must have a public IPv4 address":
    // https://docs.aws.amazon.com/vpc/latest/userguide/VPC_Internet_Gateway.html. IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS is the analyzer's code for it.
    if (!publicIp) this.stop("internet-gateway", short(igw), `${short(from.at)} has no public IPv4 address, so the internet gateway can't translate ${from.ip} and drops it. Give it an Elastic IP address, or use a NAT gateway.`, `${short(from.at)} has no public IPv4 address, so it can't use the internet gateway.`, extra);
    // The gateway does "one-to-one NAT on behalf of your instance" (same page). For a NAT gateway it "maps the private IPv4 address of the public NAT gateway to
    // the Elastic IP address": https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html
    this.step("internet-gateway", short(igw), `Changes the source${from.ip ? ` from ${from.ip}` : ""} to the public address ${publicIp}.`, "pass", extra);
    this.hops.push(igw.id);
    this.egressIp = publicIp;
    const to = publicHolder(t, dstIp);
    if (to) {
      // Instances do reach each other this way: using-instance-addressing.html has the price of it. It doesn't say whether one can reach itself.
      if (to.type === "instance" && to.at.id === from.at.id) this.stop("internet-gateway", short(igw), `Not simulated: AWS's documentation doesn't say whether ${short(from.at)} can reach itself by its own public address.`, "PacketWalk doesn't simulate an instance connecting to its own public address.", extra);
      return this.enter(to, dstIp, publicIp, ports, from);
    }
    if (inAny(NOT_HOSTS, dstIp) || inAny(PUBLIC_POOL, dstIp)) this.stop("internet", dstIp, inAny(PUBLIC_POOL, dstIp) ? "Nothing has this address now. PacketWalk takes the account's public addresses from this block." : "No host on the internet can have this address.", `Nothing answers at ${dstIp}.`);
    this.goTo(INTERNET);
    this.legs.push({ from, via: "internet", srcIp: publicIp, dstIp, ports });
    this.step("internet", dstIp, `A host on the internet answers ${this.traffic} (simulated: every one does). It sees ${publicIp} as the client.`, "pass");
  }

  /** The address the internet sees. A regional NAT gateway uses the one of the sender's zone ("zonal affinity", nat-gateways-regional.html). */
  publicAddress(n: Node): string | undefined {
    if (n.type === "instance") return publicIpOf(this.t, n.at);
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
    this.goTo(to.at.id);
    if (to.type === "nat") this.refuseAtNat(to.at, dstIp);
    this.step("internet-gateway", short(igw), `Changes the destination from ${dstIp} to ${short(to.at)}'s private address, ${to.ip}.`, "pass", { id: igw.id });
    this.networkAcl(to.subnet, "inbound", srcIp);
    this.legs.push({ from, to, via: "internet", srcIp, dstIp, ports });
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
    if (to.at.state !== "running") this.stop("instance", short(to.at), "The instance is stopped, so nothing answers.", `${short(to.at)} is stopped.`, { id: to.at.id });
    this.delivered = { instanceId: to.at.id, sourceIp: srcIp };
  }

  /** The way back over one leg, from its `to` to its `from`. */
  back({ from, to, via, srcIp, dstIp, ports }: Leg): void {
    if (to?.subnet && to.subnet.id !== from?.subnet?.id || to?.subnet && via === "internet") {
      const { subnet } = to;
      // From a NAT gateway in the middle this is the reply on its last stretch, from the original destination's address.
      this.networkAcl(subnet, "outbound", srcIp, ports);
      const found = this.lookup(subnet, srcIp);
      const route = this.route(found, subnet, srcIp, true);
      const wanted = via === "vpc" ? "local" : "internet-gateway";
      if (route.target.type !== wanted) {
        // A subnet with its default route to a NAT gateway: "because there is no route to the internet gateway, instances in the private subnet can't communicate
        // with the internet, even if they have public IP addresses" (VPC_Internet_Gateway.html).
        this.stop("route-table", short(found.table!), `${srcIp} matches ${route.destination}, target ${route.target.type === "local" ? "local" : route.target.id}, so the reply doesn't go back the way the request came.${route.target.type === "nat-gateway" ? " The NAT gateway knows nothing of this connection." : ""}`,
          `The request arrives, but the route table of ${short(subnet)} sends the reply elsewhere.`, { id: found.table!.id, reply: true });
      }
      this.routed(found, srcIp, true);
    }
    if (from?.subnet && (via === "internet" || from.subnet.id !== to?.subnet?.id)) this.networkAcl(from.subnet, "inbound", dstIp, ports);
  }

  run(): AwsTrace {
    const { t, req } = this;
    const { destinationIp: dst } = req;
    this.path.push(req.source);
    if (req.source === INTERNET) {
      const client = req.sourceIp ?? INTERNET_CLIENT_IP;
      if (!this.isAddress(client) || inAny([...PRIVATE_BLOCKS, ...NOT_HOSTS], client)) this.stop("internet", client, "A client on the internet needs a public IPv4 address. Internet gateways reject traffic from private ones.", `${client} isn't an address on the internet.`);
      this.checkAddress(dst);
      const to = publicHolder(t, dst);
      if (!to) this.stop("internet", dst, inAny(PRIVATE_BLOCKS, dst) ? `${dst} is a private address, which can't be reached from the internet.` : `Nothing in the account has the public address ${dst}.`, `Nothing in the account can be reached at ${dst} from the internet.`);
      this.step("internet", `Internet client ${client}`, `Connects to ${dst}.`, "pass");
      this.enter(to, dst, client, EPHEMERAL_PORTS.linux);
    } else {
      const source = t.instances.find((i) => i.id === req.source);
      const from = source && nodeOf(t, source);
      if (!source || !from) this.stop("instance", req.source, "There's no such instance.", `There's no instance ${req.source}.`);
      if (source.state !== "running") this.stop("instance", short(source), "The instance is stopped, so it can't send anything.", `${short(source)} is stopped.`, { id: source.id });
      this.checkAddress(dst);
      const vpc = t.vpcs.find((v) => v.id === vpcIdOf(from));
      const service = vpc && hostServiceAt(vpc, dst);
      if (service) return this.askHost(service);
      // Before any rule: security groups and network ACLs don't filter traffic to the VPC router's address (vpc-network-acls.html, vpc-security-groups.html).
      const subnet = t.subnets.find((s) => s.vpcId === vpc?.id && cidrContains(s.cidr, dst));
      const reserved = subnet && reservedAddresses(subnet.cidr).find((r) => r.ip === dst);
      if (reserved) this.stop("instance", dst, `AWS keeps ${dst} for itself in ${short(subnet)}: ${reserved.why}. No resource can have it, and PacketWalk simulates no answer from it.`, `Nothing answers at ${dst}.`);
      if (dst === from.ip) {
        this.step("instance", short(source), `${dst} is the instance's own address, so nothing leaves it.`, "info", { id: source.id });
        this.delivered = { instanceId: source.id, sourceIp: dst };
      } else {
        const { securityGroupIds } = source.networkInterface;
        const to = vpc && privateHolder(t, vpc.id, dst);
        // An outbound rule that names a group lets traffic go "to the private IP addresses" of its instances: security-group-rules.html, in the VPC user guide.
        this.securityGroups(source, "outbound", dst, to?.type === "instance" ? to.at.networkInterface.securityGroupIds : []);
        this.send(from, dst, clientPorts(source.os), securityGroupIds);
      }
    }
    return this.answer();
  }

  /** What the far end does with the request, then the reply's way back. A refusal is a reply too, so it gets lost the same way. */
  answer(): AwsTrace {
    const { t, req } = this;
    const at = this.delivered && t.instances.find((i) => i.id === this.delivered!.instanceId);
    const listening = !at || req.protocol === "icmp" || at.listening.some((l) => l.protocol === req.protocol && l.port === req.port);
    if (at) {
      // PacketWalk: the operating system's own firewall lets everything through.
      const detail = req.protocol === "icmp" ? "Answers the ping." : listening ? `Something listens on ${this.traffic}.` : req.protocol === "tcp" ? `Nothing listens on ${this.traffic}, so the instance refuses the connection.` : `Nothing listens on ${this.traffic}, so nothing answers.`;
      this.step("instance", short(at), detail, listening ? "pass" : "fail", { id: at.id });
      // Not a refusal: UDP has no connections, and the ICMP error some systems send back isn't simulated.
      if (!listening && req.protocol === "udp") throw new Stop(`${short(at)} has nothing on ${this.traffic}, so no answer comes.`);
      if (this.legs.length) this.step("security-group", short(at), "Security groups are stateful: a reply to traffic they let through isn't checked, here or at the sender.", "info", { reply: true });
    }
    for (const leg of [...this.legs].reverse()) this.back(leg);
    const shown = at ? `${short(at)} (${req.destinationIp})` : req.destinationIp;
    if (!listening) return this.end(false, "refused", `Connection refused: ${short(at!)} has nothing on ${this.traffic}.`);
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

  isAddress(ip: string): boolean {
    try { ipToInt(ip); return /^\d+(\.\d+){3}$/.test(ip); } catch { return false; }
  }
  checkAddress(ip: string) {
    if (!this.isAddress(ip)) this.stop("internet", ip, "This isn't an IPv4 address.", `'${ip}' isn't an IPv4 address.`);
  }

  end(ok: boolean, symptom: AwsTrace["symptom"], summary: string): AwsTrace {
    const { steps, hops, path, egressIp, delivered } = this;
    return { ok, symptom, summary, steps, hops, path, ...(egressIp ? { egressIp } : {}), ...(delivered ? { delivered } : {}) };
  }
}

/** Test one connection. The last failed step names what broke it, and `summary` says it in a sentence. */
export function walk(t: AwsTopology, req: AwsWalkRequest): AwsTrace {
  const w = new Walk(t, req);
  try { return w.run(); } catch (e) {
    if (e instanceof Stop) return w.end(false, "timeout", e.summary);
    throw e;
  }
}
