// Application Load Balancers, their listeners and rules, and target groups: making and changing them. What they do with a request is in loadBalancing.ts.
// Pages without a full address are in https://docs.aws.amazon.com/elasticloadbalancing/latest/application/, and those that start with API_ in https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/
import { cidrContains, nextFreeIp } from "../shared/ip";
import { nameTag, noInstance, noLoadBalancer, noSubnet, noTargetGroup, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { availableAddresses, freePublicIp, groupsProblem, privateIpProblem, subnetOf, usedIps } from "./instances";
import { gatewayOf } from "./internetGateways";
import { isPublicSubnet } from "./routes";
import { labelOf, REGION, type AwsTopology, type HealthCheck, type Listener, type ListenerAction, type ListenerRule, type LoadBalancer, type Subnet, type TargetGroup } from "./topology";

/** The last part of an ARN, such as 50dc6c495c0c9188 in "loadbalancer/app/my-load-balancer/50dc6c495c0c9188" (API_CreateLoadBalancer.html, "Examples"). */
const newArnId = (): string => Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
/** The account number of AWS's own examples: PacketWalk has no accounts yet. */
const arn = (rest: string) => `arn:aws:elasticloadbalancing:${REGION.code}:123456789012:${rest}`;
export const loadBalancerArn = (l: LoadBalancer): string => arn(`loadbalancer/app/${l.name}/${l.id}`);
export const targetGroupArn = (g: TargetGroup): string => arn(`targetgroup/${g.name}/${g.id}`);

/** "my-load-balancer-424835706.us-west-2.elb.amazonaws.com" (API_CreateLoadBalancer.html). The number is AWS's own: here it's made from the id, so it needs no place in a save. */
export function loadBalancerDnsName(l: LoadBalancer): string {
  const number = parseInt(l.id.replace(/[^0-9a-f]/g, "").slice(-8) || "0", 16);
  return `${l.scheme === "internal" ? "internal-" : ""}${l.name}-${number}.${REGION.code}.elb.amazonaws.com`;
}

export const loadBalancersInVpc = (t: AwsTopology, vpcId: string): LoadBalancer[] => t.loadBalancers.filter((l) => l.vpcId === vpcId);
export const loadBalancerSubnets = (t: AwsTopology, l: LoadBalancer): Subnet[] => l.interfaces.flatMap((n) => t.subnets.find((s) => s.id === n.subnetId) ?? []);
/** Every action of a load balancer, with the listener it belongs to. A default rule has no `rule`. */
export const actionsOf = (l: LoadBalancer): { listener: Listener; rule?: ListenerRule; action: ListenerAction }[] =>
  l.listeners.flatMap((listener) => [{ listener, action: listener.defaultAction }, ...listener.rules.map((rule) => ({ listener, rule, action: rule.action }))]);
const groupsUsed = (l: LoadBalancer): string[] => [...new Set(actionsOf(l).flatMap(({ action }) => (action.type === "forward" ? [action.targetGroupId] : [])))];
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

/** "You must select at least two Availability Zone subnets. [...] Each subnet must be from a different Availability Zone" (application-load-balancers.html). */
function subnetsProblem(t: AwsTopology, vpcId: string, subnetIds: string[]): AwsError | null {
  const zones = new Map<string, string>();
  for (const id of subnetIds) {
    const s = t.subnets.find((x) => x.id === id);
    if (!s) return refuse("SubnetNotFound", noSubnet(id).error.message).error;
    if (s.vpcId !== vpcId) return badConfig(`${id} isn't in ${vpcId}. All subnets of a load balancer are in one VPC.`);
    if (zones.has(s.az)) return badConfig(`A load balancer cannot be attached to multiple subnets in the same Availability Zone: ${zones.get(s.az)} and ${id} are both in ${s.az}.`);
    zones.set(s.az, id);
  }
  return zones.size < 2 ? badConfig("At least two subnets in two different Availability Zones must be specified for an Application Load Balancer.") : null;
}

/**
 * "Elastic Load Balancing creates a load balancer node in each zone that you specify" (application-load-balancers.html). "The nodes of an internet-facing load balancer have public IP addresses", those of an internal one "have only private IP addresses":
 * https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html. Nodes that are there already stay as they are.
 */
function nodesIn(t: AwsTopology, scheme: LoadBalancer["scheme"], subnetIds: string[], old: LoadBalancer["interfaces"] = []): { interfaces: LoadBalancer["interfaces"] } | { error: AwsError } {
  const interfaces: LoadBalancer["interfaces"] = [];
  const taken = new Set(old.map((n) => n.publicIp));
  for (const subnetId of subnetIds) {
    const kept = old.find((n) => n.subnetId === subnetId);
    if (kept) { interfaces.push(kept); continue; }
    const privateIp = nextFreeIp(t.subnets.find((s) => s.id === subnetId)!.cidr, usedIps(t, subnetId));
    // "InvalidSubnet: The specified subnet is out of available addresses" (API_CreateLoadBalancer.html).
    if (!privateIp) return refuse("InvalidSubnet", `${subnetId} is out of available addresses.`);
    let publicIp: string | undefined;
    if (scheme === "internet-facing") {
      // One at a time, each as if the nodes before it were there.
      publicIp = freePublicIp({ ...t, loadBalancers: [...t.loadBalancers, { interfaces } as LoadBalancer] });
      if (!publicIp || taken.has(publicIp)) return refuse("InvalidSubnet", "PacketWalk has no simulated public address left.");
    }
    interfaces.push({ subnetId, id: `eni-0${newArnId()}`, privateIp, ...(publicIp ? { publicIp } : {}) });
  }
  return { interfaces };
}

export interface LoadBalancerInput {
  name: string; vpcId: string; subnetIds: string[];
  /** "The default is an Internet-facing load balancer" (API_CreateLoadBalancer.html). */
  scheme?: LoadBalancer["scheme"];
  /** None: the VPC's default group, which the console preselects (create-application-load-balancer.html). */
  securityGroupIds?: string[];
  /** The first listener, as the console asks for one. Without it the load balancer takes no connections yet. */
  listener?: { port: number; targetGroupId: string };
}

export function createLoadBalancer(t: AwsTopology, input: LoadBalancerInput): Result {
  const { vpcId, scheme = "internet-facing" } = input;
  if (!t.vpcs.some((v) => v.id === vpcId)) return noVpc(vpcId);
  if (t.loadBalancers.length >= QUOTAS.loadBalancersPerRegion) return refuse("TooManyLoadBalancers", `You've reached the default quota of ${QUOTAS.loadBalancersPerRegion} Application Load Balancers per Region.`);
  const name = input.name.trim();
  const subnetIds = [...new Set(input.subnetIds)];
  const fallback = t.securityGroups.find((g) => g.vpcId === vpcId && g.name === "default");
  const securityGroupIds = input.securityGroupIds?.length ? [...new Set(input.securityGroupIds)] : fallback ? [fallback.id] : [];
  const problem = nameProblem("load balancer", name, t.loadBalancers.map((l) => l.name)) ?? subnetsProblem(t, vpcId, subnetIds) ?? groupsProblem(t, vpcId, securityGroupIds);
  if (problem) return { error: problem };
  // "With an internet-facing load balancer, only VPCs with an internet gateway are available for selection" (create-application-load-balancer.html).
  if (scheme === "internet-facing" && !gatewayOf(t, vpcId)) return refuse("InvalidSubnet", `VPC ${vpcId} has no internet gateway. An internet-facing load balancer needs one. Attach one, or make the load balancer internal.`);
  const made = nodesIn(t, scheme, subnetIds);
  if ("error" in made) return made;
  const l: LoadBalancer = { id: newArnId(), tags: [], name, type: "application", scheme, vpcId, interfaces: made.interfaces, securityGroupIds, listeners: [] };
  const topology = { ...t, loadBalancers: [...t.loadBalancers, l] };
  if (!input.listener) return { topology, id: l.id };
  const listening = createListener(topology, l.id, { port: input.listener.port, action: { type: "forward", targetGroupId: input.listener.targetGroupId } });
  return listening.error ? listening : { topology: listening.topology, id: l.id };
}

const change = (t: AwsTopology, id: string, to: Partial<LoadBalancer>, made?: string): Result => ({ topology: { ...t, loadBalancers: replace(t.loadBalancers, id, to) }, id: made });
const byId = (t: AwsTopology, id: string) => t.loadBalancers.find((l) => l.id === id);

/** "Edit subnets" (load-balancer-subnets.html). Two zones have to stay (API_CreateLoadBalancer.html). */
export function setLoadBalancerSubnets(t: AwsTopology, id: string, subnetIds: string[]): Result {
  const l = byId(t, id);
  if (!l) return noLoadBalancer(id);
  const ids = [...new Set(subnetIds)];
  const problem = subnetsProblem(t, l.vpcId, ids);
  if (problem) return { error: problem };
  const made = nodesIn(t, l.scheme, ids, l.interfaces);
  return "error" in made ? made : change(t, id, made);
}

/** load-balancer-update-security-groups.html */
export function setLoadBalancerSecurityGroups(t: AwsTopology, id: string, groupIds: string[]): Result {
  const l = byId(t, id);
  if (!l) return noLoadBalancer(id);
  const securityGroupIds = [...new Set(groupIds)];
  const problem = groupsProblem(t, l.vpcId, securityGroupIds);
  return problem ? { error: problem } : change(t, id, { securityGroupIds });
}

/** "Deleting a load balancer also deletes its listeners", and "does not affect its registered targets": https://docs.aws.amazon.com/cli/latest/reference/elbv2/delete-load-balancer.html. Deletion protection, off by default, isn't simulated. */
export function deleteLoadBalancer(t: AwsTopology, id: string): Result {
  return byId(t, id) ? { topology: { ...t, loadBalancers: t.loadBalancers.filter((l) => l.id !== id) } } : noLoadBalancer(id);
}

/** What works against a load balancer without AWS refusing it, for its page. */
export function loadBalancerWarnings(t: AwsTopology, l: LoadBalancer): string[] {
  const subnets = loadBalancerSubnets(t, l);
  // "You must specify public subnets for your load balancer" (load-balancer-troubleshooting.html, "Clients cannot connect to an internet-facing load balancer").
  const hidden = l.scheme === "internet-facing" ? subnets.filter((s) => !isPublicSubnet(t, s)) : [];
  // "at least a `/27` bitmask [...] and at least eight free IP addresses per subnet" (application-load-balancers.html).
  const small = subnets.filter((s) => Number(s.cidr.split("/")[1]) > 27);
  const full = subnets.filter((s) => !small.includes(s) && availableAddresses(t, s) < 8);
  return [
    ...(l.listeners.length ? [] : ["It has no listener yet, so it takes no connections."]),
    ...hidden.map((s) => `It's internet-facing, but ${labelOf(s)} is a private subnet: its route table has no route to an internet gateway. Clients on the internet get no answer from the node there.`),
    ...small.map((s) => `${labelOf(s)} is smaller than a /27. AWS asks for at least that, with eight free addresses, so that the load balancer can scale.`),
    ...full.map((s) => `${labelOf(s)} has fewer than eight free addresses, which AWS asks for so that the load balancer can scale.`),
  ];
}

// -- Listeners and rules

/** An action in its stored form. `l`: the load balancer as it is without the action being replaced. */
function actionProblem(t: AwsTopology, l: LoadBalancer, action: ListenerAction): AwsError | null {
  if (action.type === "fixed-response") {
    // API_FixedResponseActionConfig.html
    if (!/^[245]\d\d$/.test(action.statusCode)) return invalid(`'${action.statusCode}' isn't a response code for a fixed response. Use a 2XX, 4XX or 5XX code.`);
    if (!CONTENT_TYPES.includes(action.contentType)) return invalid(`'${action.contentType}' isn't a content type for a fixed response. Use one of ${CONTENT_TYPES.join(", ")}.`);
    return action.messageBody.length > 1024 ? invalid("The response body is longer than 1,024 characters.") : null;
  }
  const g = t.targetGroups.find((x) => x.id === action.targetGroupId);
  if (!g) return noTargetGroup(action.targetGroupId).error;
  if (g.vpcId !== l.vpcId) return badConfig(`The target group ${labelOf(g)} is in another VPC than the load balancer ${labelOf(l)}.`);
  const other = t.loadBalancers.find((x) => x.id !== l.id && groupsUsed(x).includes(g.id));
  if (other) return refuse("TargetGroupAssociationLimit", `The target group ${labelOf(g)} is already used by the load balancer ${labelOf(other)}. A target group works with one load balancer.`).error;
  const groups = [...new Set([...groupsUsed(l), g.id])];
  if (groups.length > QUOTAS.targetGroupsPerLoadBalancer) return refuse("TooManyUniqueTargetGroupsPerLoadBalancer", `You've reached the default quota of ${QUOTAS.targetGroupsPerLoadBalancer} target groups per load balancer.`).error;
  return targetCount(t, groups) > QUOTAS.targetsPerLoadBalancer ? refuse("TooManyTargets", `You've reached the default quota of ${QUOTAS.targetsPerLoadBalancer} targets per load balancer.`).error : null;
}
export const CONTENT_TYPES = ["text/plain", "text/css", "text/html", "application/javascript", "application/json"];
const targetCount = (t: AwsTopology, groupIds: string[]) => t.targetGroups.filter((g) => groupIds.includes(g.id)).reduce((n, g) => n + g.targets.length, 0);

const portProblem = (port: number) => (whole(port, 1, 65535) ? null : invalid(`'${port}' isn't a port. Use a whole number from 1 to 65535.`));

/** Ports 1-65535 (load-balancer-listeners.html), each once: "DuplicateListener: A listener with the specified port already exists" (API_CreateListener.html). HTTPS listeners need a certificate, and aren't simulated. */
export function createListener(t: AwsTopology, loadBalancerId: string, input: { port: number; action: ListenerAction }): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const port = portProblem(input.port);
  if (port) return { error: port };
  if (l.listeners.some((x) => x.port === input.port)) return refuse("DuplicateListener", `A listener already exists on port ${input.port} of this load balancer.`);
  if (l.listeners.length >= QUOTAS.listenersPerLoadBalancer) return refuse("TooManyListeners", `You've reached the default quota of ${QUOTAS.listenersPerLoadBalancer} listeners per load balancer.`);
  const problem = actionProblem(t, l, input.action);
  if (problem) return { error: problem };
  const listener: Listener = { id: newArnId(), protocol: "HTTP", port: input.port, defaultAction: input.action, rules: [] };
  return change(t, l.id, { listeners: [...l.listeners, listener] }, listener.id);
}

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
  if (!l.listeners.some((x) => x.id === listenerId)) return noListener(listenerId);
  const without = { ...l, listeners: l.listeners.map((x) => (x.id === listenerId ? { ...x, defaultAction: NOTHING } : x)) };
  const problem = actionProblem(t, without, action);
  return problem ? { error: problem } : withListener(t, l, listenerId, { defaultAction: action });
}
const NOTHING: ListenerAction = { type: "fixed-response", statusCode: "200", contentType: "text/plain", messageBody: "" };

/**
 * rule-condition-types.html:
 * - A host name "is not case-sensitive, can be up to 128 characters in length": A-Z, a-z, 0-9, - . * ?. "You must include at least one "." character. You can include only alphabetical characters after the final "." character."
 * - A path pattern "is case-sensitive, can be up to 128 characters in length": A-Z, a-z, 0-9, _ - . $ / ~ " ' @ : + & * ?
 * - "up to three match evaluations per condition" and "up to five match evaluations per rule".
 * - Wildcards: five per rule on that page, six on load-balancer-limits.html. The sixth is let through here.
 */
function conditionsProblem({ hosts, paths }: Pick<ListenerRule, "hosts" | "paths">): AwsError | null {
  if (!hosts.length && !paths.length) return invalid("A rule needs at least one condition: a host header or a path.");
  for (const h of hosts) {
    if (h.length > 128 || !/^[A-Za-z0-9.*?-]+$/.test(h) || !/\.[A-Za-z]+$/.test(h)) return invalid(`'${h}' isn't a host header pattern. Use letters, digits, hyphens, periods, * and ?, up to 128 characters, with only letters after the last period.`);
  }
  for (const p of paths) {
    if (p.length > 128 || !/^[A-Za-z0-9_\-.$/~"'@:+&*?]+$/.test(p)) return invalid(`'${p}' isn't a path pattern. Use letters, digits, _-.$/~"'@:+& and the wildcards * and ?, up to 128 characters.`);
  }
  if (hosts.length > 3 || paths.length > 3) return invalid("A condition can have up to three values.");
  if (hosts.length + paths.length > 5) return invalid("A rule can have up to five condition values.");
  const wildcards = [...hosts, ...paths].join("").replace(/[^*?]/g, "").length;
  return wildcards > 6 ? invalid("A rule can have up to six wildcards.") : null;
}

export type ListenerRuleInput = Omit<ListenerRule, "id">;

/**
 * Add a rule, or change one (`ruleId`). Priorities go from 1 to 50000, and "a listener can't have multiple rules with the same priority" (API_CreateRule.html). "Rules per Application Load Balancer (excluding default rules): 100" (load-balancer-limits.html).
 */
export function saveListenerRule(t: AwsTopology, loadBalancerId: string, listenerId: string, input: ListenerRuleInput, ruleId?: string): Result {
  const l = byId(t, loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const listener = l.listeners.find((x) => x.id === listenerId);
  if (!listener) return noListener(listenerId);
  if (ruleId && !listener.rules.some((r) => r.id === ruleId)) return refuse("RuleNotFound", `The rule '${ruleId}' does not exist`);
  const others = listener.rules.filter((r) => r.id !== ruleId);
  const tidy = (list: string[]) => [...new Set(list.map((x) => x.trim()).filter(Boolean))];
  const rule: ListenerRule = { id: ruleId ?? newArnId(), priority: input.priority, hosts: tidy(input.hosts), paths: tidy(input.paths), action: input.action };
  const problem = ruleProblem(rule, others) ?? actionProblem(t, { ...l, listeners: l.listeners.map((x) => (x.id === listenerId ? { ...x, rules: others } : x)) }, rule.action);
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

/** "200,202" or "200-299" as ranges, from 200 to 499 (target-group-health-checks.html), or undefined. */
export function parseMatcher(text: string): [number, number][] | undefined {
  const parts = text.split(",").map((x) => /^\s*(\d{3})(?:-(\d{3}))?\s*$/.exec(x));
  if (parts.some((m) => !m)) return undefined;
  const ranges = parts.map((m): [number, number] => [Number(m![1]), Number(m![2] ?? m![1])]);
  return ranges.every(([a, b]) => a >= 200 && b <= 499 && a <= b) ? ranges : undefined;
}

/** The ranges are on target-group-health-checks.html, the path's length on API_CreateTargetGroup.html. Neither says that the timeout has to be shorter than the interval. */
function healthCheckProblem(h: HealthCheck): AwsError | null {
  if (!/^\/[^\s]*$/.test(h.path) || h.path.length > 1024) return invalid(`'${h.path}' isn't a health check path. Start it with a /, without spaces, up to 1,024 characters.`);
  if (h.port !== undefined && !whole(h.port, 1, 65535)) return invalid(`'${h.port}' isn't a health check port. Use 1 to 65535, or leave it empty for the traffic port.`);
  if (!parseMatcher(h.matcher)) return invalid(`'${h.matcher}' aren't success codes. Use codes from 200 to 499, such as 200,202 or 200-299.`);
  if (!whole(h.interval, 5, 300)) return invalid("The health check interval must be 5 to 300 seconds.");
  if (!whole(h.timeout, 2, 120)) return invalid("The health check timeout must be 2 to 120 seconds.");
  return whole(h.healthyThreshold, 2, 10) && whole(h.unhealthyThreshold, 2, 10) ? null : invalid("The health check thresholds must be 2 to 10.");
}

export interface TargetGroupInput { name: string; vpcId: string; targetType?: TargetGroup["targetType"]; port: number; healthCheck?: Partial<HealthCheck> }

/** API_CreateTargetGroup.html. The protocol is HTTP: HTTPS to targets, Lambda functions and gRPC aren't simulated. */
export function createTargetGroup(t: AwsTopology, input: TargetGroupInput): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  if (t.targetGroups.length >= QUOTAS.targetGroupsPerRegion) return refuse("TooManyTargetGroups", `You've reached the default quota of ${QUOTAS.targetGroupsPerRegion} target groups per Region.`);
  const g: TargetGroup = { id: newArnId(), tags: [], name: input.name.trim(), vpcId: input.vpcId, targetType: input.targetType ?? "instance", protocol: "HTTP", port: input.port, healthCheck: { ...DEFAULT_HEALTH_CHECK, ...input.healthCheck }, targets: [] };
  const problem = nameProblem("target group", g.name, t.targetGroups.map((x) => x.name)) ?? portProblem(g.port) ?? healthCheckProblem(g.healthCheck);
  return problem ? { error: problem } : { topology: { ...t, targetGroups: [...t.targetGroups, g] }, id: g.id };
}

export function setHealthCheck(t: AwsTopology, id: string, healthCheck: HealthCheck): Result {
  if (!t.targetGroups.some((g) => g.id === id)) return noTargetGroup(id);
  const problem = healthCheckProblem(healthCheck);
  return problem ? { error: problem } : { topology: { ...t, targetGroups: replace(t.targetGroups, id, { healthCheck }) } };
}

/** "You can delete a target group if it is not referenced by any actions" (API_DeleteTargetGroup.html). Its targets stay as they are. */
export function deleteTargetGroup(t: AwsTopology, id: string): Result {
  const g = t.targetGroups.find((x) => x.id === id);
  if (!g) return noTargetGroup(id);
  const user = balancerOf(t, id);
  if (user) return refuse("ResourceInUse", `Target group '${labelOf(g)}' is currently in use by a listener or a rule of ${labelOf(user)}.`);
  return { topology: { ...t, targetGroups: t.targetGroups.filter((x) => x.id !== id) } };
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
  const user = balancerOf(t, id);
  const topology = { ...t, targetGroups: replace(t.targetGroups, id, { targets: list }) };
  if (user && targetCount(topology, groupsUsed(user)) > QUOTAS.targetsPerLoadBalancer) return refuse("TooManyTargets", `You've reached the default quota of ${QUOTAS.targetsPerLoadBalancer} targets per load balancer.`);
  return { topology };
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
      nameProblem("target group", g.name, t.targetGroups.slice(0, n).map((x) => x.name)), portProblem(g.port), healthCheckProblem(g.healthCheck),
      ...(t.vpcs.some((v) => v.id === g.vpcId) ? g.targets.filter((x) => g.targetType === "ip" || t.instances.some((i) => i.id === x.id)).map((x) => targetProblem(t, g, x)) : []),
    ]),
    ...t.loadBalancers.flatMap((l, n) => {
      if (!t.vpcs.some((v) => v.id === l.vpcId)) return [noVpc(l.vpcId).error];
      const before = { ...t, loadBalancers: t.loadBalancers.slice(0, n) };
      return [
        nameProblem("load balancer", l.name, before.loadBalancers.map((x) => x.name)), subnetsProblem(t, l.vpcId, l.interfaces.map((x) => x.subnetId)), groupsProblem(t, l.vpcId, l.securityGroupIds),
        l.scheme === "internet-facing" && !gatewayOf(t, l.vpcId) ? refuse("InvalidSubnet", `VPC ${l.vpcId} has no internet gateway.`).error : null,
        ...l.interfaces.map((x) => { const s = t.subnets.find((y) => y.id === x.subnetId); return s ? privateIpProblem(x.privateIp, s, usedIps(before, s.id)) : null; }),
        ...l.listeners.flatMap((x, k) => [portProblem(x.port), l.listeners.slice(0, k).some((y) => y.port === x.port) ? refuse("DuplicateListener", `${l.name} has two listeners on port ${x.port}.`).error : null, ...x.rules.map((r, j) => ruleProblem(r, x.rules.slice(0, j)))]),
        ...actionsOf(l).map(({ action }) => actionProblem(t, l, action)),
      ];
    }),
  ];
}
