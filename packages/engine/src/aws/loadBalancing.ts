// What an Application Load Balancer does: which targets are healthy, which rule a request matches, and what comes back.
// It ends the client's connection and makes one of its own to a target ("the load balancer maintains two connections": application-load-balancers.html), so each half is a packet walk of its own.
// Pages without a full address are in https://docs.aws.amazon.com/elasticloadbalancing/latest/application/
import { cidrContains } from "../shared/ip";
import { subnetOf, webStatus } from "./instances";
import { balancerOf, loadBalancerSubnets, parseMatcher } from "./loadBalancers";
import { labelOf, shownName, type AwsTopology, type Listener, type ListenerAction, type ListenerRule, type LoadBalancer, type TargetGroup } from "./topology";
import { walk, type AwsTrace, type AwsWalkRequest } from "./walk";

export interface Target { id: string; port: number }

/** Reason codes: target-group-health-checks.html and https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_TargetHealth.html */
export type HealthReason = "Target.ResponseCodeMismatch" | "Target.Timeout" | "Target.FailedHealthChecks" | "Target.NotInUse" | "Target.InvalidState" | "Target.IpUnusable";
export interface TargetHealth {
  target: Target;
  state: "healthy" | "unhealthy" | "unused";
  /** Absent for a healthy target, and for one PacketWalk can't tell about. */
  reason?: HealthReason;
  detail: string;
}

const addressOf = (t: AwsTopology, g: TargetGroup, target: Target): string | undefined => (g.targetType === "ip" ? target.id : t.instances.find((i) => i.id === target.id)?.networkInterface.privateIp);
/** "web-1 (10.0.1.10:80)", for sentences. */
export function targetText(t: AwsTopology, g: TargetGroup, target: Target): string {
  const i = t.instances.find((x) => x.id === target.id);
  const ip = addressOf(t, g, target);
  return g.targetType === "ip" ? `${target.id}:${target.port}` : `${i ? shownName(i) || i.id : target.id} (${ip ? `${ip}:` : "port "}${target.port})`;
}

/** The zone a target is in. None for an address outside the VPC: that one gets traffic "from all enabled Availability Zones" (AvailabilityZone in aws-properties-elasticloadbalancingv2-targetgroup-targetdescription.html, CloudFormation). */
export function targetZone(t: AwsTopology, g: TargetGroup, target: Target): string | undefined {
  if (g.targetType === "instance") { const i = t.instances.find((x) => x.id === target.id); return i && subnetOf(t, i)?.az; }
  return t.subnets.find((s) => s.vpcId === g.vpcId && cidrContains(s.cidr, target.id))?.az;
}

const reached = (tr: AwsTrace) => tr.ok || tr.symptom === "refused";

/**
 * The health of each target, as if every check had already run its course. States and reasons: target-group-health-checks.html.
 * - unused: "the target group is not used in a listener rule, the target is in a disabled Availability Zone, or the target is stopped or terminated". Which reason counts when several apply isn't documented: here in this order.
 * - Target.Timeout: "Request timed out", when a security group, network ACL or route stops the check. Target.FailedHealthChecks: "The load balancer received an error while establishing a connection to the target", so nothing listens there.
 * - Target.ResponseCodeMismatch: "The health checks did not return an expected HTTP code".
 * The page doesn't say what happens when only some of the nodes can reach a target. Here one that can't makes it unhealthy, and the detail says which.
 */
export function targetHealth(t: AwsTopology, g: TargetGroup): TargetHealth[] {
  const l = balancerOf(t, g.id);
  return g.targets.map((target): TargetHealth => {
    const unused = (reason: HealthReason, detail: string): TargetHealth => ({ target, state: "unused", reason, detail });
    const unhealthy = (detail: string, reason?: HealthReason): TargetHealth => ({ target, state: "unhealthy", ...(reason ? { reason } : {}), detail });
    if (!l) return unused("Target.NotInUse", "Target group is not configured to receive traffic from the load balancer: no listener forwards to it.");
    const zone = targetZone(t, g, target);
    const zones = loadBalancerSubnets(t, l).map((s) => s.az);
    if (zone && !zones.includes(zone)) return unused("Target.NotInUse", `Target is in an Availability Zone that is not enabled for the load balancer: ${zone}. ${labelOf(l)} is in ${zones.join(" and ")}.`);
    const i = g.targetType === "instance" ? t.instances.find((x) => x.id === target.id) : undefined;
    if (g.targetType === "instance" && i?.state !== "running") return unused("Target.InvalidState", `Target is in the ${i ? "stopped" : "terminated"} state.`);
    const ip = addressOf(t, g, target)!;
    const balancer = t.loadBalancers.find((x) => x.vpcId === g.vpcId && x.interfaces.some((n) => n.privateIp === ip));
    if (balancer) return unused("Target.IpUnusable", `The IP address cannot be used as a target, as it is in use by a load balancer: ${labelOf(balancer)}.`);
    const port = g.healthCheck.port ?? target.port;
    for (const n of l.interfaces) {
      const from = `The node in ${t.subnets.find((s) => s.id === n.subnetId)?.az}`;
      const trace = walk(t, { source: n.id, destinationIp: ip, protocol: "tcp", port });
      if (!reached(trace)) return unhealthy(`Request timed out. ${from} gets no answer on port ${port}: ${trace.summary}`, "Target.Timeout");
      if (!trace.ok) return unhealthy(`Health checks failed. Nothing listens on port ${port}, so the connection is refused.`, "Target.FailedHealthChecks");
      const at = t.instances.find((x) => x.id === trace.delivered?.instanceId);
      if (!at) return unhealthy(`Not simulated: ${ip} isn't an instance, and PacketWalk only knows what instances answer.`);
      const status = webStatus(at, g.healthCheck.path);
      if (!parseMatcher(g.healthCheck.matcher)?.some(([a, b]) => status >= a && status <= b)) return unhealthy(`Health checks failed with these codes: [${status}]. ${g.healthCheck.path} should give ${g.healthCheck.matcher}.`, "Target.ResponseCodeMismatch");
    }
    return { target, state: "healthy", detail: `GET ${g.healthCheck.path} on port ${port} is answered as expected.` };
  });
}

/** `*` matches 0 or more characters and `?` exactly one (rule-condition-types.html). */
const matches = (pattern: string, text: string, anyCase: boolean) => new RegExp(`^${[...pattern].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[\\^$.|+()[\]{}/-]/, "\\$&"))).join("")}$`, anyCase ? "i" : "").test(text);

/**
 * The rule a request matches, or undefined for the default rule. "It evaluates the request against each rule in priority order, starting with the lowest numbered rule" (listener-rules.html). Host names aren't case-sensitive, paths are, and "the path pattern is applied
 * only to the path of the URL, not to its query parameters" (rule-condition-types.html).
 */
export function matchListenerRule(listener: Listener, host: string, uri: string): ListenerRule | undefined {
  const path = uri.split(/[?#]/)[0];
  return [...listener.rules].sort((a, b) => a.priority - b.priority).find((r) => (!r.hosts.length || r.hosts.some((h) => matches(h, host, true))) && (!r.paths.length || r.paths.some((p) => matches(p, path, false))));
}

const STATUS_TEXT: Record<number, string> = { 200: "OK", 201: "Created", 204: "No Content", 301: "Moved Permanently", 302: "Found", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
/** "404 Not Found". */
export const statusLine = (status: number): string => `${status}${STATUS_TEXT[status] ? ` ${STATUS_TEXT[status]}` : ""}`;

export interface LoadBalancerAnswer {
  loadBalancer: LoadBalancer;
  listener: Listener;
  /** Absent: the default rule. */
  rule?: ListenerRule;
  action: ListenerAction;
  status: number;
  body: string;
  /** Whether a target answered, or the load balancer itself. */
  from: "target" | "load balancer";
  target?: Target;
  /** What happened, in a sentence or two. */
  why: string;
  /** The load balancer's own connection to the target. */
  backend?: { request: AwsWalkRequest; trace: AwsTrace };
}

/** The body a simulated web server sends. */
export const webBody = (name: string, status: number): string => (status === 200 ? `Hello from ${name} (simulated web server)` : `${statusLine(status)} from ${name} (simulated web server)`);

/**
 * What a load balancer does with an HTTP request that reached one of its nodes. `turn` counts the requests before this one, for round robin, "the default routing algorithm" (https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html).
 * Cross-zone load balancing is "always enabled at the load balancer level" (same page), so a node uses the targets in every enabled zone.
 */
export function answerRequest(t: AwsTopology, eni: string, port: number, { host, uri, turn = 0 }: { host: string; uri: string; turn?: number }): LoadBalancerAnswer | undefined {
  const loadBalancer = t.loadBalancers.find((l) => l.interfaces.some((n) => n.id === eni));
  const listener = loadBalancer?.listeners.find((x) => x.port === port);
  if (!loadBalancer || !listener) return undefined;
  const rule = matchListenerRule(listener, host, uri);
  const action = rule?.action ?? listener.defaultAction;
  const by = `${loadBalancer.name}: ${rule ? `rule ${rule.priority}` : "the default rule"} of HTTP:${port}`;
  const own = (status: number, why: string, more: Partial<LoadBalancerAnswer> = {}): LoadBalancerAnswer => ({ loadBalancer, listener, ...(rule ? { rule } : {}), action, status, body: statusLine(status), from: "load balancer", why: `${by} ${why}`, ...more });
  if (action.type === "fixed-response") return own(Number(action.statusCode), "returns a fixed response, without a target.", { body: action.messageBody });
  const g = t.targetGroups.find((x) => x.id === action.targetGroupId)!;
  const usable = targetHealth(t, g).filter((h) => h.state !== "unused");
  // "The target groups for the load balancer have no registered targets, or all of the registered targets are in an `unused` state" (load-balancer-troubleshooting.html, "HTTP 503").
  if (!usable.length) return own(503, `forwards to ${g.name}, which has ${g.targets.length ? "only targets in the unused state" : "no registered targets"}.`);
  const healthy = usable.filter((h) => h.state === "healthy");
  // "If a target group contains only unhealthy registered targets, the load balancer routes requests to all those targets, regardless of their health status" (target-group-health-checks.html).
  const pool = healthy.length ? healthy : usable;
  const { target } = pool[turn % pool.length];
  const node = loadBalancer.interfaces.find((n) => n.id === eni)!;
  const request: AwsWalkRequest = { source: eni, destinationIp: addressOf(t, g, target)!, protocol: "tcp", port: target.port };
  const trace = walk(t, request);
  const more = { target, backend: { request, trace } };
  const chosen = `forwards to ${g.name}, and picks ${targetText(t, g, target)}${healthy.length ? "" : ", although it's unhealthy: with no healthy target, every one gets requests"}.`;
  // 502: "The load balancer received a TCP RST from the target when attempting to establish a connection". 504: "The load balancer failed to establish a connection to the target before the connection timeout expired (10 seconds)", and also when a network ACL drops the
  // target's replies (load-balancer-troubleshooting.html).
  if (trace.symptom === "refused") return own(502, `${chosen} ${trace.summary}`, more);
  if (!trace.ok) return own(504, `${chosen} No connection comes about. ${trace.summary}`, more);
  const at = t.instances.find((i) => i.id === trace.delivered?.instanceId);
  if (!at) return own(502, `${chosen} Not simulated: ${request.destinationIp} isn't an instance, so PacketWalk doesn't know what it answers.`, more);
  const status = webStatus(at, uri);
  // "Application Load Balancers [...] automatically add X-Forwarded-For, X-Forwarded-Proto, and X-Forwarded-Port headers to the request" (how-elastic-load-balancing-works.html).
  return { loadBalancer, listener, ...(rule ? { rule } : {}), action, status, body: webBody(shownName(at) || at.id, status), from: "target", why: `${by} ${chosen} It sees ${node.privateIp}, the load balancer's node, as the client. The real client's address is in the X-Forwarded-For header.`, ...more };
}

/** Both connections as one trace, for the map and the terminal. The second one decides whether it worked. */
function joined(front: AwsTrace, back: AwsTrace): AwsTrace {
  const { delivered, service, resolver, loadBalancer, egressIp, ...rest } = front;
  return { ...rest, ok: back.ok, symptom: back.symptom, summary: back.summary, steps: [...front.steps, ...back.steps], hops: [...front.hops, ...back.hops.filter((h) => !front.hops.includes(h))], path: [...front.path, ...back.path.slice(1)], ...(egressIp ? { egressIp } : {}), ...(loadBalancer ? { loadBalancer } : {}), ...(back.delivered ? { delivered: back.delivered } : {}) };
}

/** An HTTP request over a connection that was tested. `answer` is there when a load balancer took it. */
export function throughLoadBalancer(t: AwsTopology, request: AwsWalkRequest, trace: AwsTrace, http: { host: string; uri: string; turn?: number }): { trace: AwsTrace; answer?: LoadBalancerAnswer } {
  const answer = trace.ok && trace.loadBalancer && request.protocol === "tcp" ? answerRequest(t, trace.loadBalancer.eni, request.port, http) : undefined;
  return answer ? { trace: answer.backend ? joined(trace, answer.backend.trace) : trace, answer } : { trace };
}

/** A request sent straight to a load balancer's first node, from an instance or from `INTERNET`: what a browser would do with its DNS name. */
export function requestToLoadBalancer(t: AwsTopology, l: LoadBalancer, { source, port, ...http }: { source: string; port: number; host: string; uri: string; turn?: number }): { request: AwsWalkRequest; trace: AwsTrace; answer?: LoadBalancerAnswer } {
  const [node] = l.interfaces;
  const request: AwsWalkRequest = { source, destinationIp: node.publicIp ?? node.privateIp, protocol: "tcp", port };
  return { request, ...throughLoadBalancer(t, request, walk(t, request), http) };
}
