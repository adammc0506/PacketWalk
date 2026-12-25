// Application and Network Load Balancers, their listeners and rules, and target groups: making and changing them. What they do with a request or connection is in loadBalancing.ts.
// Pages without a full address are in https://docs.aws.amazon.com/elasticloadbalancing/latest/application/, and those that start with API_ in https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/
// Pages that start with network/ are in https://docs.aws.amazon.com/elasticloadbalancing/latest/
import { ownerOf } from "./accounts";
import { cidrContains, nextFreeIp } from "../shared/ip";
import { nameTag, noInstance, noLoadBalancer, noSubnet, noTargetGroup, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { availableAddresses, freePublicIp, groupsProblem, privateIpProblem, subnetOf, usedIps } from "./instances";
import { gatewayOf } from "./internetGateways";
import { leadsToInternetGateway } from "./routes";
import { labelOf, REGION, type AwsTopology, type HealthCheck, type Listener, type ListenerAction, type ListenerRule, type LoadBalancer, type NetworkProtocol, type Subnet, type TargetGroup } from "./topology";

export const isNetwork = (l: LoadBalancer): boolean => l.type === "network";
const TYPE_NAMES = { application: "Application Load Balancer", network: "Network Load Balancer" };
export const typeName = (l: LoadBalancer): string => TYPE_NAMES[l.type];

/** The last part of an ARN, such as 50dc6c495c0c9188 in "loadbalancer/app/my-load-balancer/50dc6c495c0c9188" (API_CreateLoadBalancer.html, "Examples"). */
const newArnId = (): string => Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
/** The account number of AWS's own examples: PacketWalk has no accounts yet. */
const arn = (r: LoadBalancer | TargetGroup, rest: string) => `arn:aws:elasticloadbalancing:${REGION.code}:${ownerOf(r)}:${rest}`;
/** "loadbalancer/net/my-network-load-balancer/5d1b75f4f1cee11e": https://docs.aws.amazon.com/cli/latest/reference/elbv2/create-load-balancer.html (its example 3) */
export const loadBalancerArn = (l: LoadBalancer): string => arn(l, `loadbalancer/${isNetwork(l) ? "net" : "app"}/${l.name}/${l.id}`);
export const targetGroupArn = (g: TargetGroup): string => arn(g, `targetgroup/${g.name}/${g.id}`);

/** "my-load-balancer-424835706.us-west-2.elb.amazonaws.com" (API_CreateLoadBalancer.html). The number is AWS's own: here it's made from the id, so it needs no place in a save.
 * A Network Load Balancer's has another syntax: "`name`-`id`.elb.`region`.amazonaws.com" (network/network-load-balancers.html, "DNS name"), which the page gives for both schemes.
 */
export function loadBalancerDnsName(l: LoadBalancer): string {
  if (isNetwork(l)) return `${l.name}-${l.id}.elb.${REGION.code}.amazonaws.com`;
  const number = parseInt(l.id.replace(/[^0-9a-f]/g, "").slice(-8) || "0", 16);
  return `${l.scheme === "internal" ? "internal-" : ""}${l.name}-${number}.${REGION.code}.elb.amazonaws.com`;
}

export const loadBalancersInVpc = (t: AwsTopology, vpcId: string): LoadBalancer[] => t.loadBalancers.filter((l) => l.vpcId === vpcId);
export const loadBalancerSubnets = (t: AwsTopology, l: LoadBalancer): Subnet[] => l.interfaces.flatMap((n) => t.subnets.find((s) => s.id === n.subnetId) ?? []);
/** Every action of a load balancer, with the listener it belongs to. A default rule has no `rule`. */
export const actionsOf = (l: LoadBalancer): { listener: Listener; rule?: ListenerRule; action: ListenerAction }[] =>
  l.listeners.flatMap((listener) => [{ listener, action: listener.defaultAction }, ...listener.rules.map((rule) => ({ listener, rule, action: rule.action }))]);
/** The target groups its actions name. */
export const groupsUsed = (l: LoadBalancer): string[] => [...new Set(actionsOf(l).flatMap(({ action }) => (action.type === "forward" ? [action.targetGroupId] : [])))];
/** The load balancer whose listeners forward to a target group. There's at most one: "Load balancers per target group: 1" (load-balancer-limits.html). */
export const balancerOf = (t: AwsTopology, targetGroupId: string): LoadBalancer | undefined => t.loadBalancers.find((l) => groupsUsed(l).includes(targetGroupId));

const invalid = (message: string): AwsError => refuse("ValidationError", message).error;
const badConfig = (message: string): AwsError => refuse("InvalidConfigurationRequest", message).error;
const whole = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

/** "This name must be unique per region per account, can have a maximum of 32 characters, must contain only alphanumeric characters or hyphens, must not begin or end with a hyphen, and must not begin with "internal-"" (API_CreateLoadBalancer.html). API_CreateTargetGroup.html has all but the last. */
function nameProblem(kind: "load balancer" | "target group", name: string, others: string[]): AwsError | null {
  if (!name) return invalid(`A ${kind} needs a name.`);
  if (name.length > 32) return invalid(`The ${kind} name '${name}' is longer than 32 characters.`);
  if (!/^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/.test(name)) return invalid(`The ${kind} name '${name}' can contain only letters, digits and hyphens, and can't begin or end with a hyphen.`);
  if (kind === "load balancer" && /^internal-/i.test(name)) return invalid(`The load balancer name '${name}' can't begin with internal-.`);
  if (others.includes(name)) return refuse(kind === "load balancer" ? "DuplicateLoadBalancerName" : "DuplicateTargetGroupName", `A ${kind} with the name '${name}' already exists.`).error;
  return null;
}

// -- Load balancers

/**
 * "You must select at least two Availability Zone subnets. [...] Each subnet must be from a different Availability Zone" (application-load-balancers.html).
 * For a Network Load Balancer: "select at least one Availability Zone, and select one subnet per zone" (network/create-network-load-balancer.html).
 */
function subnetsProblem(t: AwsTopology, type: LoadBalancer["type"], vpcId: string, subnetIds: string[]): AwsError | null {
  const zones = new Map<string, string>();
  for (const id of subnetIds) {
    const s = t.subnets.find((x) => x.id === id);
    if (!s) return refuse("SubnetNotFound", noSubnet(id).error.message).error;
    if (s.vpcId !== vpcId) return badConfig(`${id} isn't in ${vpcId}. All subnets of a load balancer are in one VPC.`);
    if (zones.has(s.az)) return badConfig(`A load balancer cannot be attached to multiple subnets in the same Availability Zone: ${zones.get(s.az)} and ${id} are both in ${s.az}.`);
    zones.set(s.az, id);
  }
  if (type === "network") return zones.size ? null : badConfig("At least one subnet must be specified for a Network Load Balancer.");
  return zones.size < 2 ? badConfig("At least two subnets in two different Availability Zones must be specified for an Application Load Balancer.") : null;
}

/**
 * "Elastic Load Balancing creates a load balancer node in each zone that you specify" (application-load-balancers.html). "The nodes of an internet-facing load balancer have public IP addresses", those of an internal one "have only private IP addresses":
 * https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html. Nodes that are there already stay as they are.
 * `asked`: "You can specify one Elastic IP address per subnet if you need static IP addresses for your internet-facing load balancer. For internal load balancers, you can specify one private IP address per subnet" (SubnetMappings in API_CreateLoadBalancer.html, Network Load
 * Balancers only). Without them AWS picks both, and they're just as static ("uses it to get a static IP address": how-elastic-load-balancing-works.html).
 */
function nodesIn(t: AwsTopology, scheme: LoadBalancer["scheme"], subnetIds: string[], asked: StaticAddresses = {}, old: LoadBalancer["interfaces"] = []): { interfaces: LoadBalancer["interfaces"] } | { error: AwsError } {
  const interfaces: LoadBalancer["interfaces"] = [];
  const taken = new Set(old.map((n) => n.publicIp));
  for (const subnetId of subnetIds) {
    const kept = old.find((n) => n.subnetId === subnetId);
    if (kept) { interfaces.push(kept); continue; }
    const subnet = t.subnets.find((s) => s.id === subnetId)!;
    const wanted = asked.privateIps?.[subnetId]?.trim();
    const problem = wanted ? (scheme === "internal" ? privateIpProblem(wanted, subnet, usedIps(t, subnetId)) : badConfig("Only an internal load balancer can be given private addresses.")) : null;
    if (problem) return { error: problem };
    const privateIp = wanted || nextFreeIp(subnet.cidr, usedIps(t, subnetId));
    // "InvalidSubnet: The specified subnet is out of available addresses" (API_CreateLoadBalancer.html).
    if (!privateIp) return refuse("InvalidSubnet", `${subnetId} is out of available addresses.`);
    let publicIp: string | undefined;
    const allocationId = asked.allocationIds?.[subnetId];
    if (allocationId) {
      const eip = t.elasticIps.find((e) => e.id === allocationId);
      if (!eip) return refuse("AllocationIdNotFound", `The allocation ID '${allocationId}' does not exist`);
      if (scheme === "internal") return { error: badConfig("An internal load balancer can't have Elastic IP addresses.") };
      if (eip.instanceId || eip.natGatewayId || eip.loadBalancerId || interfaces.some((n) => n.publicIp === eip.publicIp)) return refuse("ResourceInUse", `The Elastic IP address ${eip.publicIp} (${eip.id}) is in use.`);
      interfaces.push({ subnetId, id: `eni-0${newArnId()}`, privateIp, publicIp: eip.publicIp });
      continue;
    }
    if (scheme === "internet-facing") {
      // One at a time, each as if the nodes before it were there.
      publicIp = freePublicIp({ ...t, loadBalancers: [...t.loadBalancers, { interfaces } as LoadBalancer] });
      if (!publicIp || taken.has(publicIp)) return refuse("InvalidSubnet", "PacketWalk has no simulated public address left.");
    }
    interfaces.push({ subnetId, id: `eni-0${newArnId()}`, privateIp, ...(publicIp ? { publicIp } : {}) });
  }
  return { interfaces };
}

/** By subnet: the allocation ID of an Elastic IP address, or a private address. For Network Load Balancers. */
export interface StaticAddresses { allocationIds?: Record<string, string>; privateIps?: Record<string, string> }
/** Tells each Elastic IP address whose it is, by the nodes that carry it. */
const withElasticIps = (t: AwsTopology, l: Pick<LoadBalancer, "id" | "interfaces">, allocationIds: string[] = []): AwsTopology => ({ ...t, elasticIps: t.elasticIps.map((e) => {
  const { loadBalancerId, ...rest } = e;
  if (allocationIds.includes(e.id) && l.interfaces.some((n) => n.publicIp === e.publicIp)) return { ...rest, loadBalancerId: l.id };
  return loadBalancerId === l.id && !l.interfaces.some((n) => n.publicIp === e.publicIp) ? rest : e;
}) });

export interface LoadBalancerInput extends StaticAddresses {
  /** "The default is `application`" (API_CreateLoadBalancer.html). */
  type?: LoadBalancer["type"];
  name: string; vpcId: string; subnetIds: string[];
  /** "The default is an Internet-facing load balancer" (API_CreateLoadBalancer.html). */
  scheme?: LoadBalancer["scheme"];
  /** Absent: the VPC's default group, which the console preselects (create-application-load-balancer.html and network/create-network-load-balancer.html). Only a Network Load Balancer can do with an empty list. */
  securityGroupIds?: string[];
  /** The first listener, as the console asks for one. Without it the load balancer takes no connections yet. */
  listener?: { port: number; targetGroupId: string; protocol?: Listener["protocol"] };
}
const some = (r?: Record<string, string>) => Object.values(r ?? {}).some(Boolean);

export function createLoadBalancer(t: AwsTopology, input: LoadBalancerInput): Result {
  const { vpcId, scheme = "internet-facing", type = "application" } = input;
  const network = type === "network";
  if (!t.vpcs.some((v) => v.id === vpcId)) return noVpc(vpcId);
  if (t.loadBalancers.filter((l) => l.type === type).length >= QUOTAS.loadBalancersPerRegion) return refuse("TooManyLoadBalancers", `You've reached the default quota of ${QUOTAS.loadBalancersPerRegion} ${TYPE_NAMES[type]}s per Region.`);
  const name = input.name.trim();
  const subnetIds = [...new Set(input.subnetIds)];
  const fallback = t.securityGroups.find((g) => g.vpcId === vpcId && g.name === "default");
  const securityGroupIds = input.securityGroupIds?.length || (network && input.securityGroupIds) ? [...new Set(input.securityGroupIds)] : fallback ? [fallback.id] : [];
  const problem = nameProblem("load balancer", name, t.loadBalancers.map((l) => l.name)) ?? subnetsProblem(t, type, vpcId, subnetIds) ?? (network && !securityGroupIds.length ? null : groupsProblem(t, vpcId, securityGroupIds));
  if (problem) return { error: problem };
  // "With an internet-facing load balancer, only VPCs with an internet gateway are available for selection" (create-application-load-balancer.html).
  if (scheme === "internet-facing" && !gatewayOf(t, vpcId)) return refuse("InvalidSubnet", `VPC ${vpcId} has no internet gateway. An internet-facing load balancer needs one. Attach one, or make the load balancer internal.`);
  if (!network && (some(input.allocationIds) || some(input.privateIps))) return { error: badConfig("You can't pick the addresses of an Application Load Balancer.") };
  const made = nodesIn(t, scheme, subnetIds, input);
  if ("error" in made) return made;
  const l: LoadBalancer = { id: newArnId(), tags: [], name, type, scheme, vpcId, interfaces: made.interfaces, securityGroupIds, listeners: [] };
  const topology = withElasticIps({ ...t, loadBalancers: [...t.loadBalancers, l] }, l, Object.values(input.allocationIds ?? {}));
  if (!input.listener) return { topology, id: l.id };
  const listening = createListener(topology, l.id, { port: input.listener.port, protocol: input.listener.protocol, action: { type: "forward", targetGroupId: input.listener.targetGroupId } });
  return listening.error ? listening : { topology: listening.topology, id: l.id };
}

const change = (t: AwsTopology, id: string, to: Partial<LoadBalancer>, made?: string): Result => ({ topology: { ...t, loadBalancers: replace(t.loadBalancers, id, to) }, id: made });
const ok = (r: Result): AwsTopology => { if (r.error) throw new Error(r.error.message); return r.topology; };
const byId = (t: AwsTopology, id: string) => t.loadBalancers.find((l) => l.id === id);

/**
 * "Edit subnets" (load-balancer-subnets.html). Two zones have to stay (API_CreateLoadBalancer.html), or one for a Network Load Balancer. There, "Subnet changes within the same Availability Zone must be independent actions. You first complete removing the
 * existing subnet, then you can add the new subnet" (network/availability-zones.html).
 */
export function setLoadBalancerSubnets(t: AwsTopology, id: string, subnetIds: string[], asked: StaticAddresses = {}): Result {
  const l = byId(t, id);
  if (!l) return noLoadBalancer(id);
  const ids = [...new Set(subnetIds)];
  const problem = subnetsProblem(t, l.type, l.vpcId, ids);
  if (problem) return { error: problem };
  if (!isNetwork(l) && (some(asked.allocationIds) || some(asked.privateIps))) return { error: badConfig("You can't pick the addresses of an Application Load Balancer.") };
  const zoneOf = (x: string) => t.subnets.find((s) => s.id === x)?.az;
  const swapped = isNetwork(l) ? l.interfaces.find((n) => !ids.includes(n.subnetId) && ids.some((x) => zoneOf(x) === zoneOf(n.subnetId))) : undefined;
  if (swapped) return { error: badConfig(`${swapped.subnetId} can't be replaced by another subnet in ${zoneOf(swapped.subnetId)} in one go. Disable that zone first, then enable it with the other subnet.`) };
  const made = nodesIn(t, l.scheme, ids, asked, l.interfaces);
  if ("error" in made) return made;
  return { topology: withElasticIps(ok(change(t, id, made)), { id, ...made }, Object.values(asked.allocationIds ?? {})) };
}

/**
 * load-balancer-update-security-groups.html. "If you create a Network Load Balancer without associating any security groups, you can't associate them with the Network Load Balancer later on" (network/load-balancer-security-groups.html), and one created with them
 * must have "at least one security group associated with it at all times" (network/load-balancer-troubleshooting.html).
 */
export function setLoadBalancerSecurityGroups(t: AwsTopology, id: string, groupIds: string[]): Result {
  const l = byId(t, id);
  if (!l) return noLoadBalancer(id);
  const securityGroupIds = [...new Set(groupIds)];
  if (isNetwork(l) && !l.securityGroupIds.length) return { error: badConfig("This Network Load Balancer was created without security groups, so it can't get any later. Create a new one with security groups.") };
  const problem = groupsProblem(t, l.vpcId, securityGroupIds);
  return problem ? { error: problem } : change(t, id, { securityGroupIds });
}

/** "Deleting a load balancer also deletes its listeners", and "does not affect its registered targets": https://docs.aws.amazon.com/cli/latest/reference/elbv2/delete-load-balancer.html. Deletion protection, off by default, isn't simulated. */
export function deleteLoadBalancer(t: AwsTopology, id: string): Result {
  return byId(t, id) ? { topology: withElasticIps({ ...t, loadBalancers: t.loadBalancers.filter((l) => l.id !== id) }, { id, interfaces: [] }) } : noLoadBalancer(id);
}

/** "The default for Network Load Balancers and Gateway Load Balancers is `false`. The default for Application Load Balancers is `true`, and can't be changed" (API_LoadBalancerAttribute.html). */
export function setLoadBalancerCrossZone(t: AwsTopology, id: string, on: boolean): Result {
  const l = byId(t, id);
  if (!l) return noLoadBalancer(id);
  if (!isNetwork(l)) return on ? { topology: t } : { error: badConfig("Cross-zone load balancing is always on for an Application Load Balancer. Turn it off for a target group instead.") };
  const full = on ? targetsProblem(t, { ...l, crossZone: true }, groupsUsed(l)) : null;
  if (full) return { error: full };
  const { crossZone: _was, ...rest } = l;
  return { topology: { ...t, loadBalancers: t.loadBalancers.map((x) => (x.id === id ? { ...rest, ...(on ? { crossZone: true } : {}) } : x)) } };
}
/** "The target group setting determines the load balancing behavior for the target group" (network/edit-target-group-attributes.html). */
export const crossesZones = (l: LoadBalancer, g: TargetGroup): boolean => g.crossZone ?? (!isNetwork(l) || !!l.crossZone);

/** What works against a load balancer without AWS refusing it, for its page. */
export function loadBalancerWarnings(t: AwsTopology, l: LoadBalancer): string[] {
  const subnets = loadBalancerSubnets(t, l);
  // "You must specify public subnets for your load balancer" (load-balancer-troubleshooting.html, "Clients cannot connect to an internet-facing load balancer").
  const hidden = l.scheme === "internet-facing" ? subnets.filter((s) => !leadsToInternetGateway(t, s)) : [];
  // "at least a `/27` bitmask [...] and at least eight free IP addresses per subnet" (application-load-balancers.html).
  // The page is about Application Load Balancers: the guide for the other kind has no such rule.
  const small = isNetwork(l) ? [] : subnets.filter((s) => Number(s.cidr.split("/")[1]) > 27);
  const full = isNetwork(l) ? [] : subnets.filter((s) => !small.includes(s) && availableAddresses(t, s) < 8);
  return [
    ...(l.listeners.length ? [] : ["It has no listener yet, so it takes no connections."]),
    ...hidden.map((s) => `It's internet-facing, but ${labelOf(s)} is a private subnet: its route table has no route to an internet gateway. Clients on the internet get no answer from the node there.`),
    ...small.map((s) => `${labelOf(s)} is smaller than a /27. AWS asks for at least that, with eight free addresses, so that the load balancer can scale.`),
    ...full.map((s) => `${labelOf(s)} has fewer than eight free addresses, which AWS asks for so that the load balancer can scale.`),
    // "ensure that all target groups participate in the same Availability Zones. An empty Availability Zone is considered unhealthy" (network/edit-target-group-attributes.html), and for the other kind an empty zone "triggers a 503 error" (edit-target-group-attributes.html).
    ...t.targetGroups.filter((g) => groupsUsed(l).includes(g.id) && !crossesZones(l, g) && g.targets.length).flatMap((g) => {
      const zones = g.targets.map((x) => targetZone(t, g, x));
      const empty = subnets.filter((s) => !zones.includes(s.az) && !zones.includes(undefined));
      return empty.length ? [`Cross-zone load balancing is off for ${g.name}, and it has no targets in ${empty.map((s) => s.az).join(" and ")}. The node there has nothing to send connections to. Register targets in each zone, or turn cross-zone load balancing on.`] : [];
    }),
  ];
}

// -- Listeners and rules

/** The target group protocols each listener protocol takes (the table on network/load-balancer-target-groups.html). An Application Load Balancer routes with "HTTP and HTTPS" only (API_CreateTargetGroup.html). */
export const GROUP_PROTOCOLS: Record<Listener["protocol"], TargetGroup["protocol"][]> = { HTTP: ["HTTP"], TCP: ["TCP", "TCP_UDP"], UDP: ["UDP", "TCP_UDP"], TCP_UDP: ["TCP_UDP"] };
export const NETWORK_PROTOCOLS: NetworkProtocol[] = ["TCP", "UDP", "TCP_UDP"];

/** An action in its stored form. `l`: the load balancer as it is without the action being replaced. */
function actionProblem(t: AwsTopology, l: LoadBalancer, protocol: Listener["protocol"], action: ListenerAction): AwsError | null {
  // "The default action forwards requests to the target groups that you specify" (network/load-balancer-listeners.html).
  if (isNetwork(l) && action.type !== "forward") return refuse("InvalidLoadBalancerAction", "A Network Load Balancer's listener can only forward to a target group.").error;
  if (action.type === "fixed-response") {
    // API_FixedResponseActionConfig.html
    if (!/^[245]\d\d$/.test(action.statusCode)) return invalid(`'${action.statusCode}' isn't a response code for a fixed response. Use a 2XX, 4XX or 5XX code.`);
    if (!CONTENT_TYPES.includes(action.contentType)) return invalid(`'${action.contentType}' isn't a content type for a fixed response. Use one of ${CONTENT_TYPES.join(", ")}.`);
    return action.messageBody.length > 1024 ? invalid("The response body is longer than 1,024 characters.") : null;
  }
  const g = t.targetGroups.find((x) => x.id === action.targetGroupId);
  if (!g) return noTargetGroup(action.targetGroupId).error;
  if (g.vpcId !== l.vpcId) return badConfig(`The target group ${labelOf(g)} is in another VPC than the load balancer ${labelOf(l)}.`);
  if (!GROUP_PROTOCOLS[protocol].includes(g.protocol)) return refuse("IncompatibleProtocols", `A listener for ${protocol} can't forward to ${labelOf(g)}, whose protocol is ${g.protocol}. It takes a target group for ${GROUP_PROTOCOLS[protocol].join(" or ")}.`).error;
  const other = t.loadBalancers.find((x) => x.id !== l.id && groupsUsed(x).includes(g.id));
  if (other) return refuse("TargetGroupAssociationLimit", `The target group ${labelOf(g)} is already used by the load balancer ${labelOf(other)}. A target group works with one load balancer.`).error;
  const groups = [...new Set([...groupsUsed(l), g.id])];
  // Only the page for Application Load Balancers has this quota.
  if (!isNetwork(l) && groups.length > QUOTAS.targetGroupsPerLoadBalancer) return refuse("TooManyUniqueTargetGroupsPerLoadBalancer", `You've reached the default quota of ${QUOTAS.targetGroupsPerLoadBalancer} target groups per load balancer.`).error;
  return targetsProblem(t, l, groups);
}
/**
 * The quotas on targets behind one load balancer: 1,000 for an Application Load Balancer (load-balancer-limits.html). For a Network Load Balancer 3,000, and "Targets per Availability Zone per Network Load Balancer: 500"; "if cross-zone load balancing is enabled, the maximum is 500 targets per load balancer,
 * regardless of the number of Availability Zones" (network/load-balancer-limits.html). "If a target is registered with N target groups, it counts as N targets". Read here as the load balancer's own setting, not a target group's. A target outside the VPC is in no zone.
 */
function targetsProblem(t: AwsTopology, l: LoadBalancer, groupIds: string[]): AwsError | null {
  const tooMany = (most: number, what: string) => refuse("TooManyTargets", `You've reached the default quota of ${most} targets per ${what}.`).error;
  const count = targetCount(t, groupIds);
  if (!isNetwork(l)) return count > QUOTAS.targetsPerLoadBalancer ? tooMany(QUOTAS.targetsPerLoadBalancer, "load balancer") : null;
  const zonal = QUOTAS.targetsPerNetworkLoadBalancerZone;
  if (count <= zonal) return null;
  if (l.crossZone) return tooMany(zonal, "Network Load Balancer with cross-zone load balancing on");
  if (count > QUOTAS.targetsPerNetworkLoadBalancer) return tooMany(QUOTAS.targetsPerNetworkLoadBalancer, "load balancer");
  const zones = t.targetGroups.filter((g) => groupIds.includes(g.id)).flatMap((g) => g.targets.map((x) => targetZone(t, g, x)));
  const full = [...new Set(zones)].find((z) => z && zones.filter((x) => x === z).length > zonal);
  return full ? tooMany(zonal, `Availability Zone for a Network Load Balancer (${full})`) : null;
}
export const CONTENT_TYPES = ["text/plain", "text/css", "text/html", "application/javascript", "application/json"];
const targetCount = (t: AwsTopology, groupIds: string[]) => t.targetGroups.filter((g) => groupIds.includes(g.id)).reduce((n, g) => n + g.targets.length, 0);

const portProblem = (port: number) => (whole(port, 1, 65535) ? null : invalid(`'${port}' isn't a port. Use a whole number from 1 to 65535.`));

/** Ports 1-65535 (load-balancer-listeners.html), each once: "DuplicateListener: A listener with the specified port already exists" (API_CreateListener.html). HTTPS listeners need a certificate, and aren't simulated.
 * On a Network Load Balancer the same: "To support both TCP and UDP on the same port, create a TCP_UDP listener" (network/load-balancer-listeners.html).
 */
export function createListener(t: AwsTopology, loadBalancerId: string, input: { port: number; protocol?: Listener["protocol"]; action: ListenerAction }): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const port = portProblem(input.port);
  if (port) return { error: port };
  const protocol = input.protocol ?? (isNetwork(l) ? "TCP" : "HTTP");
  const fits = protocolProblem(l, protocol);
  if (fits) return { error: fits };
  if (l.listeners.some((x) => x.port === input.port)) return refuse("DuplicateListener", `A listener already exists on port ${input.port} of this load balancer.`);
  if (l.listeners.length >= QUOTAS.listenersPerLoadBalancer) return refuse("TooManyListeners", `You've reached the default quota of ${QUOTAS.listenersPerLoadBalancer} listeners per load balancer.`);
  const problem = actionProblem(t, l, protocol, input.action);
  if (problem) return { error: problem };
  const listener: Listener = { id: newArnId(), protocol, port: input.port, defaultAction: input.action, rules: [] };
  return change(t, l.id, { listeners: [...l.listeners, listener] }, listener.id);
}

/** "For Application Load Balancers, the supported protocols are HTTP and HTTPS. For Network Load Balancers, the supported protocols are TCP, TLS, UDP, TCP_UDP, QUIC, and TCP_QUIC" (API_CreateListener.html). */
const protocolProblem = (l: LoadBalancer, protocol: Listener["protocol"]): AwsError | null => ((protocol === "HTTP") === isNetwork(l) ? refuse("UnsupportedProtocol", `${protocol} listeners aren't supported on ${isNetwork(l) ? "a Network" : "an Application"} Load Balancer.`).error : null);

const noListener = (id: string) => refuse("ListenerNotFound", `The listener '${id}' does not exist`);
const withListener = (t: AwsTopology, l: LoadBalancer, listenerId: string, to: Partial<Listener>, made?: string): Result => change(t, l.id, { listeners: l.listeners.map((x) => (x.id === listenerId ? { ...x, ...to } : x)) }, made);

export function deleteListener(t: AwsTopology, loadBalancerId: string, listenerId: string): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  return l.listeners.some((x) => x.id === listenerId) ? change(t, l.id, { listeners: l.listeners.filter((x) => x.id !== listenerId) }) : noListener(listenerId);
}

/** The default rule: it "can't have conditions", and is there as long as the listener is (listener-rules.html). Its action can change. */
export function setDefaultAction(t: AwsTopology, loadBalancerId: string, listenerId: string, action: ListenerAction): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const own = l.listeners.find((x) => x.id === listenerId);
  if (!own) return noListener(listenerId);
  const without = { ...l, listeners: l.listeners.map((x) => (x.id === listenerId ? { ...x, defaultAction: NOTHING } : x)) };
  const problem = actionProblem(t, without, own.protocol, action);
  return problem ? { error: problem } : withListener(t, l, listenerId, { defaultAction: action });
}
const NOTHING: ListenerAction = { type: "fixed-response", statusCode: "200", contentType: "text/plain", messageBody: "" };

/**
 * rule-condition-types.html:
 * - A host name "is not case-sensitive, can be up to 128 characters in length": A-Z, a-z, 0-9, - . * ?. "You must include at least one "." character. You can include only alphabetical characters after the final "." character."
 * - A path pattern "is case-sensitive, can be up to 128 characters in length": A-Z, a-z, 0-9, _ - . $ / ~ " ' @ : + & * ?
 * - An HTTP header condition: "the header name and the match evaluation are not case-sensitive", and a rule can have "zero or more" of them. "The maximum length is 40 characters. [...] The allowed characters are specified by RFC 7230. Wildcards are not supported. You can't use
 *   an HTTP header condition to specify the host header", and the strings have up to 128 characters (API_HttpHeaderConditionConfig.html). RFC 7230 allows * in a name, so here it's just a character there. "Rules are applied only to visible ASCII characters".
 * - "up to three match evaluations per condition" and "up to five match evaluations per rule".
 * - Wildcards: five per rule on that page, six on load-balancer-limits.html. The sixth is let through here.
 */
function conditionsProblem({ hosts, paths, headers = [] }: Pick<ListenerRule, "hosts" | "paths" | "headers">): AwsError | null {
  if (!hosts.length && !paths.length && !headers.length) return invalid("A rule needs at least one condition: a host header, a path or an HTTP header.");
  for (const h of hosts) {
    if (h.length > 128 || !/^[A-Za-z0-9.*?-]+$/.test(h) || !/\.[A-Za-z]+$/.test(h)) return invalid(`'${h}' isn't a host header pattern. Use letters, digits, hyphens, periods, * and ?, up to 128 characters, with only letters after the last period.`);
  }
  for (const p of paths) {
    if (p.length > 128 || !/^[A-Za-z0-9_\-.$/~"'@:+&*?]+$/.test(p)) return invalid(`'${p}' isn't a path pattern. Use letters, digits, _-.$/~"'@:+& and the wildcards * and ?, up to 128 characters.`);
  }
  for (const h of headers) {
    if (!HEADER_NAME.test(h.name) || h.name.length > 40) return invalid(`'${h.name}' isn't the name of an HTTP header. Use letters, digits and hyphens, up to 40 characters.`);
    if (h.name.toLowerCase() === "host") return invalid("An HTTP header condition can't be about the Host header. Use a host header condition.");
    if (!h.values.length) return invalid(`Give a value for the header ${h.name}.`);
    const wrong = h.values.find((v) => v.length > 128 || !/^[\x20-\x7e]+$/.test(v));
    if (wrong !== undefined) return invalid(`The value to compare the header ${h.name} with can have up to 128 characters, all visible ASCII.`);
  }
  const values = [...hosts, ...paths, ...headers.flatMap((h) => h.values)];
  if ([hosts, paths, ...headers.map((h) => h.values)].some((v) => v.length > 3)) return invalid("A condition can have up to three values.");
  if (values.length > 5) return invalid("A rule can have up to five condition values.");
  const wildcards = values.join("").replace(/[^*?]/g, "").length;
  return wildcards > 6 ? invalid("A rule can have up to six wildcards.") : null;
}

/** A token in RFC 7230, which both guides point to for the name of a header. */
export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export type ListenerRuleInput = Omit<ListenerRule, "id">;

/**
 * Add a rule, or change one (`ruleId`). Priorities go from 1 to 50000, and "a listener can't have multiple rules with the same priority" (API_CreateRule.html). "Rules per Application Load Balancer (excluding default rules): 100" (load-balancer-limits.html).
 */
export function saveListenerRule(t: AwsTopology, loadBalancerId: string, listenerId: string, input: ListenerRuleInput, ruleId?: string): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const listener = l.listeners.find((x) => x.id === listenerId);
  if (!listener) return noListener(listenerId);
  // It "selects a target from the target group for the default rule" (how-elastic-load-balancing-works.html, "Routing algorithm").
  if (isNetwork(l)) return { error: badConfig("A Network Load Balancer's listener has only its default action. Rules by host or path need an Application Load Balancer.") };
  if (ruleId && !listener.rules.some((r) => r.id === ruleId)) return refuse("RuleNotFound", `The rule '${ruleId}' does not exist`);
  const others = listener.rules.filter((r) => r.id !== ruleId);
  const tidy = (list: string[]) => [...new Set(list.map((x) => x.trim()).filter(Boolean))];
  const headers = (input.headers ?? []).map((h) => ({ name: h.name.trim(), values: tidy(h.values) })).filter((h) => h.name || h.values.length);
  const rule: ListenerRule = { id: ruleId ?? newArnId(), priority: input.priority, hosts: tidy(input.hosts), paths: tidy(input.paths), ...(headers.length ? { headers } : {}), action: input.action };
  const problem = ruleProblem(rule, others) ?? actionProblem(t, { ...l, listeners: l.listeners.map((x) => (x.id === listenerId ? { ...x, rules: others } : x)) }, listener.protocol, rule.action);
  if (problem) return { error: problem };
  if (!ruleId && l.listeners.reduce((n, x) => n + x.rules.length, 0) >= QUOTAS.rulesPerLoadBalancer) return refuse("TooManyRules", `You've reached the default quota of ${QUOTAS.rulesPerLoadBalancer} rules per load balancer.`);
  return withListener(t, l, listenerId, { rules: [...others, rule].sort((a, b) => a.priority - b.priority) }, rule.id);
}
function ruleProblem(rule: ListenerRule, others: ListenerRule[]): AwsError | null {
  if (!whole(rule.priority, 1, 50000)) return invalid("The priority must be a whole number from 1 to 50000.");
  if (others.some((r) => r.priority === rule.priority)) return refuse("PriorityInUse", `Priority '${rule.priority}' is currently in use.`).error;
  return conditionsProblem(rule);
}

export function deleteListenerRule(t: AwsTopology, loadBalancerId: string, listenerId: string, ruleId: string): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const listener = l.listeners.find((x) => x.id === listenerId);
  if (!listener) return noListener(listenerId);
  return listener.rules.some((r) => r.id === ruleId) ? withListener(t, l, listenerId, { rules: listener.rules.filter((r) => r.id !== ruleId) }) : refuse("RuleNotFound", `The rule '${ruleId}' does not exist`);
}

// -- Target groups

/** The defaults of target-group-health-checks.html for instances and IP addresses. API_CreateTargetGroup.html gives 6 seconds for the timeout instead of 5. */
export const DEFAULT_HEALTH_CHECK: HealthCheck = { path: "/", matcher: "200", interval: 30, timeout: 5, healthyThreshold: 5, unhealthyThreshold: 2 };

/**
 * For a target group of a Network Load Balancer: TCP unless told otherwise, a timeout of "6 seconds for HTTP health checks and 10 seconds for TCP", and success codes 200-399 (network/target-group-health-checks.html).
 */
export const networkHealthCheck = (protocol: "TCP" | "HTTP" = "TCP"): HealthCheck => ({ protocol, path: "/", matcher: "200-399", interval: 30, timeout: protocol === "TCP" ? 10 : 6, healthyThreshold: 5, unhealthyThreshold: 2 });
export const defaultHealthCheck = (protocol: TargetGroup["protocol"]): HealthCheck => (protocol === "HTTP" ? DEFAULT_HEALTH_CHECK : networkHealthCheck());

/** "200,202" or "200-299" as ranges, or undefined. From 200 to 499 (target-group-health-checks.html), or to 599 for a Network Load Balancer (network/target-group-health-checks.html). */
export function parseMatcher(text: string, most = 499): [number, number][] | undefined {
  const parts = text.split(",").map((x) => /^\s*(\d{3})(?:-(\d{3}))?\s*$/.exec(x));
  if (parts.some((m) => !m)) return undefined;
  const ranges = parts.map((m): [number, number] => [Number(m![1]), Number(m![2] ?? m![1])]);
  return ranges.every(([a, b]) => a >= 200 && b <= most && a <= b) ? ranges : undefined;
}

/** The ranges are on target-group-health-checks.html, the path's length on API_CreateTargetGroup.html. Neither says that the timeout has to be shorter than the interval. */
function healthCheckProblem(h: HealthCheck, protocol: TargetGroup["protocol"]): AwsError | null {
  // "The TCP protocol is not supported for health checks if the protocol of the target group is HTTP or HTTPS" (API_CreateTargetGroup.html).
  if (h.protocol === "TCP" && protocol === "HTTP") return badConfig("Health checks over TCP aren't supported for a target group whose protocol is HTTP.");
  const most = protocol === "HTTP" ? 499 : 599;
  if (!/^\/[^\s]*$/.test(h.path) || h.path.length > 1024) return invalid(`'${h.path}' isn't a health check path. Start it with a /, without spaces, up to 1,024 characters.`);
  if (h.port !== undefined && !whole(h.port, 1, 65535)) return invalid(`'${h.port}' isn't a health check port. Use 1 to 65535, or leave it empty for the traffic port.`);
  if (!parseMatcher(h.matcher, most)) return invalid(`'${h.matcher}' aren't success codes. Use codes from 200 to ${most}, such as 200,202 or 200-299.`);
  if (!whole(h.interval, 5, 300)) return invalid("The health check interval must be 5 to 300 seconds.");
  if (!whole(h.timeout, 2, 120)) return invalid("The health check timeout must be 2 to 120 seconds.");
  return whole(h.healthyThreshold, 2, 10) && whole(h.unhealthyThreshold, 2, 10) ? null : invalid("The health check thresholds must be 2 to 10.");
}

export interface TargetGroupInput { name: string; vpcId: string; targetType?: TargetGroup["targetType"]; protocol?: TargetGroup["protocol"]; port: number; healthCheck?: Partial<HealthCheck> }

/** API_CreateTargetGroup.html. HTTPS, TLS and QUIC to targets, Lambda functions, gRPC and a load balancer as a target aren't simulated. */
export function createTargetGroup(t: AwsTopology, input: TargetGroupInput): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  if (t.targetGroups.length >= QUOTAS.targetGroupsPerRegion) return refuse("TooManyTargetGroups", `You've reached the default quota of ${QUOTAS.targetGroupsPerRegion} target groups per Region.`);
  const protocol = input.protocol ?? "HTTP";
  const g: TargetGroup = { id: newArnId(), tags: [], name: input.name.trim(), vpcId: input.vpcId, targetType: input.targetType ?? "instance", protocol, port: input.port, healthCheck: { ...defaultHealthCheck(protocol), ...input.healthCheck }, targets: [] };
  const problem = nameProblem("target group", g.name, t.targetGroups.map((x) => x.name)) ?? portProblem(g.port) ?? healthCheckProblem(g.healthCheck, protocol);
  return problem ? { error: problem } : { topology: { ...t, targetGroups: [...t.targetGroups, g] }, id: g.id };
}

export function setHealthCheck(t: AwsTopology, id: string, healthCheck: HealthCheck): Result {
  const g = t.targetGroups.find((x) => x.id === id);
  if (!g) return noTargetGroup(id);
  const problem = healthCheckProblem(healthCheck, g.protocol);
  return problem ? { error: problem } : { topology: { ...t, targetGroups: replace(t.targetGroups, id, { healthCheck }) } };
}

/** Whether the targets see the client's own address. "The default is disabled if the target group type is IP address and the target group protocol is TCP or TLS. Otherwise, the default is enabled" (API_TargetGroupAttribute.html). An Application Load Balancer never preserves it. */
export const preservesClientIp = (g: TargetGroup): boolean => g.protocol !== "HTTP" && (g.preserveClientIp ?? !(g.targetType === "ip" && g.protocol === "TCP"));

/** The attributes PacketWalk simulates. `undefined` goes back to the default. */
export interface TargetGroupAttributes { crossZone?: boolean; preserveClientIp?: boolean }
export function setTargetGroupAttributes(t: AwsTopology, id: string, { crossZone, preserveClientIp }: TargetGroupAttributes): Result {
  const { crossZone: _zone, preserveClientIp: _client, ...g } = t.targetGroups.find((x) => x.id === id) ?? {} as TargetGroup;
  if (!g.id) return noTargetGroup(id);
  const next: TargetGroup = { ...g, ...(crossZone === undefined ? {} : { crossZone }), ...(preserveClientIp === undefined ? {} : { preserveClientIp }) };
  const problem = attributesProblem(t, next);
  return problem ? { error: problem } : { topology: { ...t, targetGroups: t.targetGroups.map((x) => (x.id === id ? next : x)) } };
}
/**
 * "Client IP preservation can't be disabled for UDP and TCP_UDP target groups", and only Network Load Balancers have it (API_TargetGroupAttribute.html).
 * "Attempting to turn off cross-zone load balancing through the ModifyTargetGroupAttributes API if any targets have parameter AvailabilityZone set to all results in an error" (edit-target-group-attributes.html): those are the addresses outside the VPC. The guide for Network Load Balancers doesn't have that sentence.
 */
function attributesProblem(t: AwsTopology, g: TargetGroup): AwsError | null {
  if (g.preserveClientIp !== undefined && g.protocol === "HTTP") return badConfig("Client IP preservation is only for the target groups of Network Load Balancers.");
  if (g.preserveClientIp === false && g.protocol !== "TCP") return badConfig(`Client IP preservation can't be disabled for a target group whose protocol is ${g.protocol}.`);
  const outside = g.protocol === "HTTP" && g.crossZone === false && g.targetType === "ip" && t.vpcs.some((v) => v.id === g.vpcId) ? g.targets.find((x) => !targetZone(t, g, x)) : undefined;
  return outside ? badConfig(`Cross-zone load balancing can't be off while ${outside.id}, an address outside the VPC, is a target: it belongs to no Availability Zone.`) : null;
}

/** "You can delete a target group if it is not referenced by any actions" (API_DeleteTargetGroup.html). Its targets stay as they are. */
export function deleteTargetGroup(t: AwsTopology, id: string): Result {
  const g = t.targetGroups.find((x) => x.id === id);
  if (!g) return noTargetGroup(id);
  const user = balancerOf(t, id);
  if (user) return refuse("ResourceInUse", `Target group '${labelOf(g)}' is currently in use by a listener or a rule of ${labelOf(user)}.`);
  return { topology: { ...t, targetGroups: t.targetGroups.filter((x) => x.id !== id) } };
}

/** The zone a target is in. None for an address outside the VPC: that one gets traffic "from all enabled Availability Zones" (AvailabilityZone in aws-properties-elasticloadbalancingv2-targetgroup-targetdescription.html, CloudFormation). */
export function targetZone(t: AwsTopology, g: TargetGroup, target: { id: string; port: number }): string | undefined {
  if (g.targetType === "instance") { const i = t.instances.find((x) => x.id === target.id); return i && subnetOf(t, i)?.az; }
  return t.subnets.find((s) => s.vpcId === g.vpcId && cidrContains(s.cidr, target.id))?.az;
}

/** "The subnets of the target group VPC", RFC 1918 and RFC 6598. "You can't specify publicly routable IP addresses" (load-balancer-target-groups.html). */
const TARGET_BLOCKS = ["10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16"];
const isIp = (s: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split(".").every((o) => Number(o) <= 255);

function targetProblem(t: AwsTopology, g: TargetGroup, { id, port }: { id: string; port: number }): AwsError | null {
  const bad = (message: string) => refuse("InvalidTarget", message).error;
  const ports = portProblem(port);
  if (ports) return ports;
  if (g.targetType === "instance") {
    const i = t.instances.find((x) => x.id === id);
    if (!i) return bad(noInstance(id).error.message);
    if (subnetOf(t, i)?.vpcId !== g.vpcId) return bad(`${labelOf(i)} isn't in ${g.vpcId}, the VPC of the target group. To use a target in a connected VPC, register its address in a target group for IP addresses.`);
    return null;
  }
  if (!isIp(id)) return bad(`'${id}' isn't an IPv4 address.`);
  if (![...TARGET_BLOCKS, ...t.subnets.filter((s) => s.vpcId === g.vpcId).map((s) => s.cidr)].some((c) => cidrContains(c, id))) return bad(`The IP address '${id}' is not a valid target: it has to be in a subnet of the VPC, or in ${TARGET_BLOCKS.join(", ")}.`);
  // "You can't register the IP addresses of another Application Load Balancer in the same VPC" (target-group-register-targets.html).
  const balancer = t.loadBalancers.find((l) => l.vpcId === g.vpcId && l.interfaces.some((n) => n.privateIp === id));
  return balancer ? bad(`${id} belongs to the load balancer ${labelOf(balancer)} in the same VPC, so it can't be a target.`) : null;
}

/**
 * "If the target is an EC2 instance, it must be in the `running` state when you register it", and the same target can be registered "multiple times using different ports" (API_RegisterTargets.html). Without a port it's the target group's.
 * A target that's there already, on the same port, stays once.
 */
export function registerTargets(t: AwsTopology, id: string, targets: { id: string; port?: number }[]): Result {
  const g = t.targetGroups.find((x) => x.id === id);
  if (!g) return noTargetGroup(id);
  if (!targets.length) return refuse("ValidationError", "Pick at least one target.");
  let list = g.targets;
  for (const one of targets) {
    const target = { id: one.id.trim(), port: one.port ?? g.port };
    const problem = targetProblem(t, g, target);
    if (problem) return { error: problem };
    const i = t.instances.find((x) => x.id === target.id);
    if (i && i.state !== "running") return refuse("InvalidTarget", `The following targets are not in a running state and cannot be registered: '${i.id}'`);
    if (!list.some((x) => x.id === target.id && x.port === target.port)) list = [...list, target];
  }
  if (list.length > QUOTAS.targetsPerTargetGroup) return refuse("TooManyTargets", `You've reached the default quota of ${QUOTAS.targetsPerTargetGroup} targets per target group.`);
  const outside = attributesProblem(t, { ...g, targets: list });
  if (outside) return { error: outside };
  const user = balancerOf(t, id);
  const topology = { ...t, targetGroups: replace(t.targetGroups, id, { targets: list }) };
  const full = user ? targetsProblem(topology, user, groupsUsed(user)) : null;
  return full ? { error: full } : { topology };
}

/** AWS lets requests in flight finish first (`draining`, up to 300 seconds by default). Here the target is gone at once. */
export function deregisterTarget(t: AwsTopology, id: string, target: { id: string; port: number }): Result {
  const g = t.targetGroups.find((x) => x.id === id);
  if (!g) return noTargetGroup(id);
  return { topology: { ...t, targetGroups: replace(t.targetGroups, id, { targets: g.targets.filter((x) => x.id !== target.id || x.port !== target.port) }) } };
}

/** For `validate`: what the actions above would never have made. A target group may have lost its VPC, and a target its instance. */
export function loadBalancerProblems(t: AwsTopology): (AwsError | null)[] {
  return [
    ...t.targetGroups.flatMap((g, n) => [
      nameProblem("target group", g.name, t.targetGroups.slice(0, n).map((x) => x.name)), portProblem(g.port), healthCheckProblem(g.healthCheck, g.protocol), attributesProblem(t, g),
      ...(t.vpcs.some((v) => v.id === g.vpcId) ? g.targets.filter((x) => g.targetType === "ip" || t.instances.some((i) => i.id === x.id)).map((x) => targetProblem(t, g, x)) : []),
    ]),
    ...t.loadBalancers.flatMap((l, n) => {
      if (!t.vpcs.some((v) => v.id === l.vpcId)) return [noVpc(l.vpcId).error];
      const before = { ...t, loadBalancers: t.loadBalancers.slice(0, n) };
      return [
        nameProblem("load balancer", l.name, before.loadBalancers.map((x) => x.name)), subnetsProblem(t, l.type, l.vpcId, l.interfaces.map((x) => x.subnetId)), isNetwork(l) && !l.securityGroupIds.length ? null : groupsProblem(t, l.vpcId, l.securityGroupIds),
        l.scheme === "internet-facing" && !gatewayOf(t, l.vpcId) ? refuse("InvalidSubnet", `VPC ${l.vpcId} has no internet gateway.`).error : null,
        ...l.interfaces.map((x) => { const s = t.subnets.find((y) => y.id === x.subnetId); return s ? privateIpProblem(x.privateIp, s, usedIps(before, s.id)) : null; }),
        ...l.listeners.flatMap((x, k) => [portProblem(x.port), protocolProblem(l, x.protocol), isNetwork(l) && x.rules.length ? badConfig(`${l.name} is a Network Load Balancer, whose listeners have no rules.`) : null, l.listeners.slice(0, k).some((y) => y.port === x.port) ? refuse("DuplicateListener", `${l.name} has two listeners on port ${x.port}.`).error : null, ...x.rules.map((r, j) => ruleProblem(r, x.rules.slice(0, j)))]),
        ...actionsOf(l).map(({ listener, action }) => actionProblem(t, l, listener.protocol, action)),
      ];
    }),
  ];
}
