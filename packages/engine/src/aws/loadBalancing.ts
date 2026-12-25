// What load balancers do: which targets are healthy, which rule a request matches, and what comes back.
// A Network Load Balancer passes the client's connection on to a target, so there it's all one packet walk (`throughNetworkLoadBalancer` in walk.ts), with the target `targetsFor` gives. An Application Load Balancer ends the client's connection and makes one of its own to a target ("the load balancer maintains two connections": application-load-balancers.html), so each half is a packet walk of its own.
// Pages without a full address are in https://docs.aws.amazon.com/elasticloadbalancing/latest/application/, and those that start with network/ are in https://docs.aws.amazon.com/elasticloadbalancing/latest/
import type { WebRequest } from "../shared/http";
import { webStatus } from "./instances";
import { balancerOf, crossesZones, groupsUsed, isNetwork, loadBalancerSubnets, parseMatcher, targetZone } from "./loadBalancers";
import { labelOf, shownName, type AwsTopology, type HeaderCondition, type Listener, type ListenerAction, type ListenerRule, type LoadBalancer, type TargetGroup } from "./topology";
import { browserRequest, inspectRequest, type WafVerdict } from "./wafInspection";
import { INTERNET_CLIENT_IP, walk, type AwsTrace, type AwsWalkRequest } from "./walk";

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

export const addressOf = (t: AwsTopology, g: TargetGroup, target: Target): string | undefined => (g.targetType === "ip" ? target.id : t.instances.find((i) => i.id === target.id)?.networkInterface.privateIp);
/** "web-1 (10.0.1.10:80)", for sentences. */
export function targetText(t: AwsTopology, g: TargetGroup, target: Target): string {
  const i = t.instances.find((x) => x.id === target.id);
  const ip = addressOf(t, g, target);
  return g.targetType === "ip" ? `${target.id}:${target.port}` : `${i ? shownName(i) || i.id : target.id} (${ip ? `${ip}:` : "port "}${target.port})`;
}

const reached = (tr: AwsTrace) => tr.ok || tr.symptom === "refused";

/**
 * The health of each target, as if every check had already run its course. States and reasons: target-group-health-checks.html.
 * - unused: "the target group is not used in a listener rule, the target is in a disabled Availability Zone, or the target is stopped or terminated". Which reason counts when several apply isn't documented: here in this order.
 * - Target.Timeout: "Request timed out", when a security group, network ACL or route stops the check. Target.FailedHealthChecks: "The load balancer received an error while establishing a connection to the target", so nothing listens there.
 * - Target.ResponseCodeMismatch: "The health checks did not return an expected HTTP code".
 * The page doesn't say what happens when only some of the nodes can reach a target. Here one that can't makes it unhealthy, and the detail says which.
 * With cross-zone load balancing off, only the node in the target's own zone counts, as no other sends it anything. Neither guide says whether the others check it too.
 * Behind a Network Load Balancer the only reason for unhealthy is Target.FailedHealthChecks, "Health checks failed" (network/target-group-health-checks.html), and a check over TCP passes once the connection is accepted. That page has a stopped target
 * both under unhealthy and, as Target.InvalidState, under unused: here it's unused.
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
    const network = isNetwork(l);
    const zoneOf = (subnetId: string) => t.subnets.find((s) => s.id === subnetId)?.az;
    for (const n of l.interfaces.filter((x) => !zone || crossesZones(l, g) || zoneOf(x.subnetId) === zone)) {
      const from = `The node in ${zoneOf(n.subnetId)}`;
      const trace = walk(t, { source: n.id, destinationIp: ip, protocol: "tcp", port });
      if (!reached(trace)) return unhealthy(`Request timed out. ${from} gets no answer on port ${port}: ${trace.summary}`, network ? "Target.FailedHealthChecks" : "Target.Timeout");
      if (!trace.ok) return unhealthy(`Health checks failed. Nothing listens on port ${port}, so the connection is refused.`, "Target.FailedHealthChecks");
      if (g.healthCheck.protocol === "TCP") continue;
      const at = t.instances.find((x) => x.id === trace.delivered?.instanceId);
      if (trace.onPremises) return unhealthy(`Not simulated: ${ip} is a host on premises, and PacketWalk doesn't know what it answers to HTTP. Use a TCP health check, or an instance.`);
      if (!at) return unhealthy(`Not simulated: ${ip} isn't an instance, and PacketWalk only knows what instances answer.`);
      const status = webStatus(at, g.healthCheck.path);
      if (!parseMatcher(g.healthCheck.matcher, network ? 599 : 499)?.some(([a, b]) => status >= a && status <= b)) return unhealthy(`Health checks failed with these codes: [${status}]. ${g.healthCheck.path} should give ${g.healthCheck.matcher}.`, network ? "Target.FailedHealthChecks" : "Target.ResponseCodeMismatch");
    }
    return { target, state: "healthy", detail: g.healthCheck.protocol === "TCP" ? `Port ${port} accepts TCP connections.` : `GET ${g.healthCheck.path} on port ${port} is answered as expected.` };
  });
}

/**
 * What one node can choose from. With cross-zone load balancing on: the targets in every enabled zone; off: only those in its own (network/edit-target-group-attributes.html, and the same words for the other kind on edit-target-group-attributes.html).
 * "When the healthy targets in a zone fall below the threshold, the load balancer sends traffic to all targets that are available to the load balancer node, including unhealthy targets". The threshold is one healthy target by default, the only one simulated, and with cross-zone
 * load balancing off it counts for "each enabled zone separately" (network/load-balancer-target-groups.html, "Target group health").
 */
export function targetsFor(t: AwsTopology, l: LoadBalancer, g: TargetGroup, eni: string): { inReach: TargetHealth[]; healthy: TargetHealth[]; pool: TargetHealth[] } {
  const own = t.subnets.find((s) => s.id === l.interfaces.find((n) => n.id === eni)?.subnetId)?.az;
  const inReach = targetHealth(t, g).filter((h) => h.state !== "unused" && (crossesZones(l, g) || [own, undefined].includes(targetZone(t, g, h.target))));
  const healthy = inReach.filter((h) => h.state === "healthy");
  return { inReach, healthy, pool: healthy.length ? healthy : inReach };
}

/**
 * The nodes whose addresses the DNS name gives. A zone without a healthy target is left out, "even if another target group is healthy in that zone"; "if all load balancer zones are considered unhealthy, the load balancer sends traffic to all zones"
 * (network/load-balancer-target-groups.html). "An empty Availability Zone is considered unhealthy" too (network/edit-target-group-attributes.html). Not so for an Application Load Balancer, which exposes "zonal IP addresses through DNS for the empty subnets", but
 * also leaves out a zone when "there is at least one target group with all unhealthy targets" (edit-target-group-attributes.html).
 */
export function nodesInDns(t: AwsTopology, l: LoadBalancer): LoadBalancer["interfaces"] {
  const groups = t.targetGroups.filter((g) => groupsUsed(l).includes(g.id));
  const up = l.interfaces.filter((n) => groups.every((g) => { const { inReach, healthy } = targetsFor(t, l, g, n.id); return healthy.length > 0 || (!isNetwork(l) && !inReach.length); }));
  return up.length ? up : l.interfaces;
}

/** `*` matches 0 or more characters and `?` exactly one (rule-condition-types.html). */
export const wildcardMatches = (pattern: string, text: string, anyCase: boolean) => new RegExp(`^${[...pattern].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[\\^$.|+()[\]{}/-]/, "\\$&"))).join("")}$`, anyCase ? "i" : "").test(text);

/**
 * A path without its `.` and `..` segments (RFC 3986, section 5.2.4). An Application Load Balancer compares path conditions "only after URI normalization occurs" (rule-condition-types.html), which doesn't say what else that takes in: `//` and percent-encoding stay as they are here.
 * The target still gets the path as it was sent.
 */
export function withoutDots(path: string): string {
  const parts = path.split("/"), out: string[] = [];
  parts.forEach((p, n) => {
    if (p === "..") { if (out.length > 1) out.pop(); }
    else if (p !== ".") { out.push(p); return; }
    if (n === parts.length - 1) out.push("");
  });
  return out.join("/");
}

/**
 * The rule a request matches, or undefined for the default rule. "It evaluates the request against each rule in priority order, starting with the lowest numbered rule" (listener-rules.html). Host names aren't case-sensitive, paths are, and "the path pattern is applied
 * only to the path of the URL, not to its query parameters", and "only after URI normalization occurs": see `withoutDots`. Of a header condition neither the name nor the value is case-sensitive, and it's "satisfied if one of the strings matches the value"; each condition has to be (rule-condition-types.html).
 */
export function matchListenerRule(listener: Listener, host: string, uri: string, headers: Record<string, string> = {}): ListenerRule | undefined {
  const has = (c: HeaderCondition) => Object.entries(headers).some(([name, value]) => name.trim().toLowerCase() === c.name.toLowerCase() && c.values.some((v) => wildcardMatches(v, value.trim(), true)));
  const path = withoutDots(uri.split(/[?#]/)[0]);
  return [...listener.rules].sort((a, b) => a.priority - b.priority).find((r) => (!r.hosts.length || r.hosts.some((h) => wildcardMatches(h, host, true))) && (!r.paths.length || r.paths.some((p) => wildcardMatches(p, path, false))) && (r.headers ?? []).every(has));
}

const STATUS_TEXT: Record<number, string> = { 200: "OK", 201: "Created", 204: "No Content", 301: "Moved Permanently", 302: "Found", 307: "Temporary Redirect", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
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
  /** What AWS WAF made of the request, when the load balancer has a web ACL. After a block there was no rule or target: `action` is then what the request would have got. */
  waf?: WafVerdict;
}

/** An HTTP request for a load balancer. */
export interface BalancerRequest {
  host: string;
  uri: string;
  /** The requests before this one, for round robin. */
  turn?: number;
  /** Method, headers and body, for AWS WAF and for rules with header conditions. Absent: a GET by a browser. */
  details?: Partial<WebRequest>;
  /** The client's address as the load balancer sees it, for AWS WAF. */
  clientIp?: string;
}

/** The body a simulated web server sends. */
export const webBody = (name: string, status: number): string => (status === 200 ? `Hello from ${name} (simulated web server)` : `${statusLine(status)} from ${name} (simulated web server)`);

/**
 * What a load balancer does with an HTTP request that reached one of its nodes. `turn` counts the requests before this one, for round robin, "the default routing algorithm" (https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html).
 * Cross-zone load balancing is "always enabled at the load balancer level" (same page), so a node uses the targets in every enabled zone, unless the target group has it off.
 */
export function answerRequest(t: AwsTopology, eni: string, port: number, { host, uri, turn = 0, details, clientIp = INTERNET_CLIENT_IP }: BalancerRequest): LoadBalancerAnswer | undefined {
  const loadBalancer = t.loadBalancers.find((l) => l.interfaces.some((n) => n.id === eni));
  const listener = loadBalancer?.listeners.find((x) => x.port === port && x.protocol === "HTTP");
  if (!loadBalancer || !listener) return undefined;
  const http = browserRequest(host, uri, { ...details, uri, headers: { ...details?.headers, host } });
  const rule = matchListenerRule(listener, host, uri, http.headers);
  const action = rule?.action ?? listener.defaultAction;
  const by = `${loadBalancer.name}: ${rule ? `rule ${rule.priority}` : "the default rule"} of HTTP:${port}`;
  // "The load balancer forwarded the request to AWS WAF to determine whether the request should be forwarded to the target" (load-balancer-access-logs.html, `waf`). A blocked one gets "HTTP 403: Forbidden" (load-balancer-troubleshooting.html).
  // The docs don't say whether AWS WAF also comes before a fixed response. Here it always goes first, and the web ACL's page says so.
  const webAcl = t.webAcls.find((a) => a.id === loadBalancer.webAclId);
  const waf = webAcl && inspectRequest(t, webAcl, http, clientIp);
  const seen = waf ? { waf } : {};
  if (waf?.action === "block") return { loadBalancer, listener, action, status: 403, body: statusLine(403), from: "load balancer", why: `${waf.why} The request goes no further.`, ...seen };
  const passed = waf ? `${waf.why} ` : "";
  const own = (status: number, why: string, more: Partial<LoadBalancerAnswer> = {}): LoadBalancerAnswer => ({ loadBalancer, listener, ...(rule ? { rule } : {}), action, status, body: statusLine(status), from: "load balancer", why: `${passed}${by} ${why}`, ...seen, ...more });
  if (action.type === "fixed-response") return own(Number(action.statusCode), "returns a fixed response, without a target.", { body: action.messageBody });
  const g = t.targetGroups.find((x) => x.id === action.targetGroupId)!;
  const { inReach, healthy, pool } = targetsFor(t, loadBalancer, g, eni);
  // "The target groups for the load balancer have no registered targets, or all of the registered targets are in an `unused` state" (load-balancer-troubleshooting.html, "HTTP 503").
  // And an empty zone "while cross-zone load balancing is off [...] triggers a 503 error for all HTTP requests that enter the empty Availability Zone" (edit-target-group-attributes.html).
  if (!inReach.length && !crossesZones(loadBalancer, g) && targetHealth(t, g).some((h) => h.state !== "unused")) return own(503, `forwards to ${g.name}, which has no targets in this node's Availability Zone. Its cross-zone load balancing is off.`);
  if (!inReach.length) return own(503, `forwards to ${g.name}, which has ${g.targets.length ? "only targets in the unused state" : "no registered targets"}.`);
  // "If a target group contains only unhealthy registered targets, the load balancer routes requests to all those targets, regardless of their health status" (target-group-health-checks.html).
  const { target } = pool[turn % pool.length];
  const node = loadBalancer.interfaces.find((n) => n.id === eni)!;
  const request: AwsWalkRequest = { source: eni, destinationIp: addressOf(t, g, target)!, protocol: "tcp", port: target.port, web: { type: "HTTP_HOST", host } };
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
  return { loadBalancer, listener, ...(rule ? { rule } : {}), action, status, body: webBody(shownName(at) || at.id, status), from: "target", ...seen, why: `${passed}${by} ${chosen} It sees ${node.privateIp}, the load balancer's node, as the client. The real client's address is in the X-Forwarded-For header.`, ...more };
}

/** Both connections as one trace, for the map and the terminal. The second one decides whether it worked. */
function joined(front: AwsTrace, back: AwsTrace): AwsTrace {
  const { delivered, service, resolver, loadBalancer, egressIp, ...rest } = front;
  return { ...rest, ok: back.ok, symptom: back.symptom, summary: back.summary, steps: [...front.steps, ...back.steps], hops: [...front.hops, ...back.hops.filter((h) => !front.hops.includes(h))], path: [...front.path, ...back.path.slice(1)], ...(egressIp ? { egressIp } : {}), ...(loadBalancer ? { loadBalancer } : {}), ...(back.delivered ? { delivered: back.delivered } : {}) };
}

/** An HTTP request over a connection that was tested. `answer` is there when a load balancer took it. */
export function throughLoadBalancer(t: AwsTopology, request: AwsWalkRequest, trace: AwsTrace, http: BalancerRequest): { trace: AwsTrace; answer?: LoadBalancerAnswer } {
  const answer = trace.ok && trace.loadBalancer && request.protocol === "tcp" ? answerRequest(t, trace.loadBalancer.eni, request.port, { ...http, clientIp: trace.loadBalancer.sourceIp }) : undefined;
  return answer ? { trace: answer.backend ? joined(trace, answer.backend.trace) : trace, answer } : { trace };
}

/** The node a client connects to: the first one the DNS name gives, or the one in `zone`. */
const nodeFor = (t: AwsTopology, l: LoadBalancer, zone?: string) => (zone && l.interfaces.find((n) => t.subnets.find((s) => s.id === n.subnetId)?.az === zone)) || nodesInDns(t, l)[0];

/** A connection to a Network Load Balancer, from an instance or from `INTERNET`. `flow` counts the ones before it (see `AwsWalkRequest`). */
export function connectToLoadBalancer(t: AwsTopology, l: LoadBalancer, { source, protocol, port, zone, flow = 0 }: { source: string; protocol: "tcp" | "udp"; port: number; zone?: string; flow?: number }): { request: AwsWalkRequest; trace: AwsTrace } {
  const node = nodeFor(t, l, zone);
  const request: AwsWalkRequest = { source, destinationIp: node.publicIp ?? node.privateIp, protocol, port, ...(flow ? { flow } : {}) };
  return { request, trace: walk(t, request) };
}

/** An HTTP request to an Application Load Balancer, from an instance or from `INTERNET`: what a browser would do with its DNS name. */
export function requestToLoadBalancer(t: AwsTopology, l: LoadBalancer, { source, sourceIp, port, zone, ...http }: { source: string; /** For the internet: see `AwsWalkRequest`. */ sourceIp?: string; port: number; zone?: string } & BalancerRequest): { request: AwsWalkRequest; trace: AwsTrace; answer?: LoadBalancerAnswer } {
  const node = nodeFor(t, l, zone);
  const request: AwsWalkRequest = { source, ...(sourceIp ? { sourceIp } : {}), destinationIp: node.publicIp ?? node.privateIp, protocol: "tcp", port, web: { type: "HTTP_HOST", host: http.host } };
  return { request, ...throughLoadBalancer(t, request, walk(t, request), http) };
}
