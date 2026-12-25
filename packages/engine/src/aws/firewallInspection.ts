// What a Network Firewall policy does with a connection. Changing firewalls, policies and rule groups is in networkFirewall.ts.
// Pages without a full address are in https://docs.aws.amazon.com/network-firewall/latest/developerguide/
//
// - Stateless rules come first, "until it finds a match", lowest priority first, groups and then the rules in them. A packet that no rule matches gets the policy's default stateless action. Then, if the packet is
//   forwarded, the stateful rules (firewall-policy-processing.html).
// - The stateless engine "inspects each packet in isolation, without regard to factors such as the direction of traffic, or whether the packet is part of an existing, approved connection" (firewall-rules-engines.html), so a reply is
//   a packet of its own there.
// - The stateful engine works "in the context of their traffic flow" (same page). Rules like the ones here, for an address, a port and a protocol without a flow keyword, count "for the first packet in each direction of the flow"
//   (suricata-limitations-caveats.html): so it's enough to look at the request and at the reply.
import { cidrContains, type Cidr } from "../shared/ip";
import type { AwsTopology, DomainList, DomainTargetType, FirewallPolicy, FirewallRuleGroup, PortRange, StatefulRule, StatelessAction, StatelessRule } from "./topology";

export interface FirewallPacket { protocol: "tcp" | "udp" | "icmp"; srcIp: string; dstIp: string; /** Without them for ICMP. */ srcPort?: number; dstPort?: number }

export type StatelessGroup = Extract<FirewallRuleGroup, { type: "STATELESS" }>;
export type StatefulGroup = Extract<FirewallRuleGroup, { type: "STATEFUL" }>;

/** The first and last port of "443" or "1024:65535". */
export const portBounds = (r: PortRange): [number, number] => { const [from, to = from] = r.split(":").map(Number); return [from, to]; };
const inPorts = (r: PortRange, port: number | undefined) => { const [from, to] = portBounds(r); return port !== undefined && port >= from && port <= to; };

/** A policy's rule groups of one type, in the order of their priorities. */
export const statelessGroupsOf = (t: AwsTopology, p: FirewallPolicy): StatelessGroup[] => [...p.statelessGroups].sort((a, b) => a.priority - b.priority).flatMap((x) => t.firewallRuleGroups.filter((g): g is StatelessGroup => g.id === x.id && g.type === "STATELESS"));
export const statefulGroupsOf = (t: AwsTopology, p: FirewallPolicy): StatefulGroup[] => [...p.statefulGroups].sort((a, b) => a.priority - b.priority).flatMap((x) => t.firewallRuleGroups.filter((g): g is StatefulGroup => g.id === x.id && g.type === "STATEFUL"));

/** "If not specified, this matches with any": https://docs.aws.amazon.com/network-firewall/latest/APIReference/API_MatchAttributes.html */
export function statelessRuleMatches(r: StatelessRule, k: FirewallPacket): boolean {
  const any = <T>(list: T[], test: (x: T) => boolean) => !list.length || list.some(test);
  return any(r.protocols, (x) => x === k.protocol) && any(r.sources, (c) => cidrContains(c, k.srcIp)) && any(r.destinations, (c) => cidrContains(c, k.dstIp)) && any(r.sourcePorts, (x) => inPorts(x, k.srcPort)) && any(r.destinationPorts, (x) => inPorts(x, k.dstPort));
}

/** What the stateless rules do with one packet. Without `rule` it's the policy's default action. */
export function statelessVerdict(t: AwsTopology, p: FirewallPolicy, k: FirewallPacket): { action: StatelessAction; group?: StatelessGroup; rule?: StatelessRule } {
  for (const group of statelessGroupsOf(t, p)) {
    const rule = [...group.rules].sort((a, b) => a.priority - b.priority).find((r) => statelessRuleMatches(r, k));
    if (rule) return { action: rule.action, group, rule };
  }
  return { action: p.statelessDefaultAction };
}

/** "ANY" also matches "from the destination to the source", and the protocol `IP` is all traffic: https://docs.aws.amazon.com/network-firewall/latest/APIReference/API_Header.html */
export function statefulRuleMatches(r: StatefulRule, k: FirewallPacket): boolean {
  if (r.protocol !== "IP" && r.protocol.toLowerCase() !== k.protocol) return false;
  const address = (c: string, ip: string) => c === "ANY" || cidrContains(c, ip);
  const port = (x: string, n: number | undefined) => x === "ANY" || inPorts(x, n);
  const oneWay = (from: FirewallPacket) => address(r.source, from.srcIp) && port(r.sourcePort, from.srcPort) && address(r.destination, from.dstIp) && port(r.destinationPort, from.dstPort);
  return oneWay(k) || (r.direction === "ANY" && oneWay(reverse(k)));
}
export const reverse = (k: FirewallPacket): FirewallPacket => ({ protocol: k.protocol, srcIp: k.dstIp, dstIp: k.srcIp, srcPort: k.dstPort, dstPort: k.srcPort });

/**
 * The stateful rule that decides about a packet, if there is one. Alert rules don't: "Matching an alert rule also doesn't imply a pass. The packet can go on to match a drop rule" (rule-action.html).
 * In action order "pass, drop, reject, alert", whatever order the rules are written in. In strict order "the rule groups are evaluated by order of priority, starting from the lowest number, and the rules in each rule group are processed
 * in the order in which they're defined" (suricata-rule-evaluation-order.html).
 */
export function statefulMatch(t: AwsTopology, p: FirewallPolicy, k: FirewallPacket): { group: StatefulGroup; rule: StatefulRule } | undefined {
  const hits = statefulGroupsOf(t, p).flatMap((group) => group.rules.filter((r) => r.action !== "ALERT" && statefulRuleMatches(r, k)).map((rule) => ({ group, rule })));
  if (p.ruleOrder === "STRICT_ORDER") return hits[0];
  return (["PASS", "DROP", "REJECT"] as const).flatMap((action) => hits.filter((h) => h.rule.action === action))[0];
}

// -- Domain lists: stateful-rule-groups-domain-names.html, and the rules AWS makes from them in suricata-examples.html ("Domain list rules")

/** What a web client shows of the name it wants: the Host header of HTTP, or the server name in the TLS handshake. Without `host`: a TLS client that connects to an address, which sends no server name (RFC 6066, section 3). */
export interface WebHello { type: DomainTargetType; host?: string }
/** What the stateful rules know besides the packets. `vpcCidrs` are the blocks of the firewall's own VPC, the primary one first. */
export interface FirewallContext { vpcCidrs: Cidr[]; web?: WebHello }
export type DomainListGroup = StatefulGroup & { domainList: DomainList };

export const domainListsOf = (t: AwsTopology, p: FirewallPolicy): DomainListGroup[] => statefulGroupsOf(t, p).filter((g): g is DomainListGroup => !!g.domainList);

/**
 * "`abc.example.com` matches only the domain `abc.example.com`", and "`.example.com` matches `example.com` and matches all subdomains of `example.com`". Case doesn't count: AWS's rules for TLS have `nocase`, and Suricata's http.host is in lower case
 * and leaves out the port (https://docs.suricata.io/en/suricata-8.0.5/rules/http-keywords.html).
 */
export function domainMatches(pattern: string, host: string): boolean {
  const [want, name] = [pattern.toLowerCase(), host.toLowerCase().replace(/:\d+$/, "")];
  return want.startsWith(".") ? `.${name}`.endsWith(want) : name === want;
}

export interface DomainRule { action: "PASS" | "DROP" | "REJECT" | "ALERT"; type: DomainTargetType; /** Absent: the rule that drops what an Allow list doesn't have. */ domain?: string }
/**
 * The rules AWS makes from a domain list: one for each domain and protocol, and at the end of an Allow list one for each protocol that drops the rest. "Network Firewall generates the final drop rule in this listing only when the firewall policy evaluates rules in default action order."
 */
export function domainRules(g: Pick<DomainListGroup, "ruleOrder" | "domainList">): DomainRule[] {
  const { action, protocols, domains } = g.domainList;
  const does = { ALLOWLIST: "PASS", DENYLIST: "DROP", REJECTLIST: "REJECT", ALERTLIST: "ALERT" } as const;
  return protocols.flatMap((type): DomainRule[] => [...domains.map((domain) => ({ action: does[action], type, domain })), ...(action === "ALLOWLIST" && g.ruleOrder === "DEFAULT_ACTION_ORDER" ? [{ action: "DROP" as const, type }] : [])]);
}

/**
 * The rules are "$HOME_NET any -> $EXTERNAL_NET any". HOME_NET is the rule group's own, or else the policy's, or else "the CIDR of your inspection VPC". EXTERNAL_NET "is always the negation of the policy's `HOME_NET` setting", whatever the rule group's own HOME_NET is
 * (suricata-limitations-caveats.html, firewall-policy-settings.html). Undefined: the docs speak of one CIDR and don't say whether it includes a VPC's secondary blocks, and it matters here.
 */
export function homeToExternal(p: FirewallPolicy, list: DomainList, vpcCidrs: Cidr[], srcIp: string, dstIp: string): boolean | undefined {
  const within = (blocks: Cidr[] | undefined, ip: string) => ((blocks ?? vpcCidrs.slice(0, 1)).some((c) => cidrContains(c, ip)) ? true : !blocks && vpcCidrs.some((c) => cidrContains(c, ip)) ? undefined : false);
  const home = within(list.homeNet ?? p.homeNet, srcIp), inside = within(p.homeNet, dstIp);
  if (home === false || inside === true) return false;
  return home === undefined || inside === undefined ? undefined : true;
}

/**
 * The domain rule that decides about a web request. It's a rule for established connections ("flow:to_server, established"), so everything the other stateful rules say about the first packets comes before it, also in strict order: a rule for TCP "will take action on the
 * port 80 traffic before rule 1 (HTTP), since the TCP part of the connection will be seen by the firewall first" (troubleshooting-rules.html). Among each other the domain rules go by the policy's order: see `statefulMatch`.
 */
function domainMatch(t: AwsTopology, p: FirewallPolicy, k: FirewallPacket, { vpcCidrs, web }: FirewallContext): { group: DomainListGroup; rule: DomainRule } | "unsettled" | undefined {
  if (k.protocol !== "tcp" || !web) return undefined;
  const lists = domainListsOf(t, p).map((group) => ({ group, looks: homeToExternal(p, group.domainList, vpcCidrs, k.srcIp, k.dstIp) }));
  if (lists.some((x) => x.looks === undefined && x.group.domainList.protocols.includes(web.type))) return "unsettled";
  const hits = lists.filter((x) => x.looks).flatMap(({ group }) => domainRules(group).filter((r) => r.action !== "ALERT" && r.type === web.type && (r.domain === undefined || (web.host !== undefined && domainMatches(r.domain, web.host)))).map((rule) => ({ group, rule })));
  if (p.ruleOrder === "STRICT_ORDER") return hits[0];
  return (["PASS", "DROP", "REJECT"] as const).flatMap((action) => hits.filter((h) => h.rule.action === action))[0];
}

/** What happens to the packets of one direction. `detail` is a full sentence for the walk's step. */
export interface FirewallOutcome {
  ok: boolean;
  detail: string;
  /** Why it doesn't get through: a rule or a default action, a connection that only half passes the stateful rules, or something AWS's documentation leaves open. */
  why?: "rule" | "half-seen" | "unsettled";
  /** A Reject rule: the sender gets a TCP reset. */
  reset?: boolean;
  /** No rule matched and Drop established let the packets that open the connection through. What follows is dropped. */
  onlyOpens?: boolean;
  /** A domain list blocked what the client asked for, once the connection was open. */
  asked?: string;
}

const quoted = (s: string) => `"${s}"`;
const HALF = "Network Firewall has to see both directions of a connection to apply stateful rules. Give the other direction a rule with the same action.";

/**
 * A whole connection: the request, and the reply once the request has got through. `k` is the request as the firewall gets it.
 * A connection of which the stateful engine gets only one direction: "unidirectional pass rules can create asymmetric forwarding when the policy's stateless default action is forward to stateful rules" (asymmetric-routing.html).
 * "Asymmetrically forwarded packets are subject to the stream exception policy", which by default drops "all subsequent traffic" (troubleshooting-general-issues.html, stream-exception-policy.html). That's about TCP streams.
 * A domain list looks at what the client sends once the connection is open. That's part of `reply` here: what happens after the request's first packet.
 */
export function inspectConnection(t: AwsTopology, p: FirewallPolicy, k: FirewallPacket, context: FirewallContext = { vpcCidrs: [] }): { request: FirewallOutcome; reply: FirewallOutcome } {
  const back = reverse(k);
  const [first, second] = [statelessVerdict(t, p, k), statelessVerdict(t, p, back)];
  const by = ({ rule, group }: typeof first) => (rule ? `Stateless rule ${rule.priority} of ${quoted(group!.name)}` : "No stateless rule matches, and the policy's default stateless action");
  const pass = (detail: string): FirewallOutcome => ({ ok: true, detail });
  const drop = (detail: string, more: Partial<FirewallOutcome> = {}): FirewallOutcome => ({ ok: false, detail, why: "rule", ...more });
  const never = drop("The request doesn't get through, so there's no reply.");
  const half = (detail: string): FirewallOutcome => (k.protocol === "tcp" ? drop(`${detail} ${HALF} AWS drops the rest of such a connection.`, { why: "half-seen" }) : drop(`Not simulated: ${detail} ${HALF} AWS's documentation doesn't say what happens to ${k.protocol === "udp" ? "UDP" : "a ping"} then.`, { why: "unsettled" }));

  if (first.action === "drop") return { request: drop(`${by(first)} drops it.`), reply: never };
  if (first.action === "pass") return {
    request: pass(`${by(first)} passes it, so no stateful rule looks at it.`),
    reply: second.action === "pass" ? pass(`${by(second)} passes the reply.`) : second.action === "drop" ? drop(`${by(second)} drops the reply. Stateless rules know nothing of connections, so a reply needs a rule of its own.`)
      : half(`${by(second)} forwards the reply to the stateful rules, which never saw the request.`),
  };

  const forwarded = `${by(first)} forwards it to the stateful rules.`;
  const named = (m: NonNullable<ReturnType<typeof statefulMatch>>) => `${{ PASS: "Pass", DROP: "Drop", REJECT: "Reject", ALERT: "Alert" }[m.rule.action]} rule ${m.rule.sid} of ${quoted(m.group.name)}`;
  const hit = statefulMatch(t, p, k);
  const { web } = context;
  const lists = k.protocol === "tcp" ? domainListsOf(t, p) : [];
  const names = `domain list${lists.length > 1 ? "s" : ""} ${lists.map((g) => quoted(g.name)).join(", ")}`;
  /** A pass rule ends the inspection of the whole flow (suricata-rule-evaluation-order.html). */
  const unseen = lists.length && web ? ` It decides at the first packet, before a name shows, so the ${names} never get${lists.length > 1 ? "" : "s"} to look.` : "";
  let request: FirewallOutcome;
  if (hit) request = hit.rule.action === "PASS" ? pass(`${forwarded} ${named(hit)} lets the connection through.${unseen}`) : drop(`${forwarded} ${named(hit)} blocks it${hit.rule.action === "REJECT" ? ", and the sender gets a TCP reset" : ""}.`, hit.rule.action === "REJECT" ? { reset: true } : {});
  // "The stateful default action for a policy configured to use action order is pass" (troubleshooting-rules.html). In strict order the default actions are optional.
  else if (!p.statefulDefaultAction) request = pass(`${forwarded} None of them matches, and what no rule matches passes${p.ruleOrder === "STRICT_ORDER" ? " while the policy has no default drop action" : ""}.`);
  else if (p.statefulDefaultAction === "drop_strict") request = drop(`${forwarded} None of them matches, and the default action Drop all drops it.${lists.length ? ` It drops the first packet, so the ${names} never get${lists.length > 1 ? "" : "s"} to look: that takes a connection that's open. Use Drop established with domain lists.` : ""}`);
  // "Allows the layer 3 and 4 connection establishment packets [...] while dropping the packets for connections that are already established." "For connectionless protocols, such as UDP and ICMP, the drop established action drops all packets" (suricata-rule-evaluation-order.html).
  else if (k.protocol === "tcp") request = { ...pass(`${forwarded} None of them matches. The default action Drop established lets a TCP connection open, and drops what comes after that.`), onlyOpens: true };
  else request = drop(`${forwarded} None of them matches, and the default action Drop established drops all UDP and ICMP packets that no rule passes.`);
  if (!request.ok) return { request, reply: never };

  if (second.action === "drop") return { request, reply: drop(`${by(second)} drops the reply. Stateless rules know nothing of connections, so a reply needs a rule of its own.`) };
  if (second.action === "pass") return { request, reply: half(`${by(second)} passes the reply, so the stateful rules only see the request.`) };
  // "If a packet within a flow matches a rule containing pass action, then Suricata doesn't scan the other packets in that flow" (suricata-rule-evaluation-order.html).
  if (hit) return { request, reply: pass(`The reply belongs to a connection that ${named(hit)} let through.`) };
  const answer = statefulMatch(t, p, back);
  if (answer) return { request, reply: answer.rule.action === "PASS" ? pass(`${named(answer)} lets the reply through, and with it the connection.${unseen}`) : drop(`${named(answer)} blocks the reply.`) };

  const shows = !web ? "" : web.host === undefined ? "The TLS handshake names no server, because the client connects to an address." : `The ${web.type === "TLS_SNI" ? "server name (SNI) in the TLS handshake" : "Host header"} says ${web.host}.`;
  const domain = domainMatch(t, p, k, context);
  if (domain === "unsettled") return { request, reply: drop(`Not simulated: the ${names} look${lists.length > 1 ? "" : "s"} at traffic from HOME_NET to elsewhere, and AWS's documentation doesn't say whether the default HOME_NET includes a VPC's secondary CIDR blocks. Set HOME_NET in the firewall policy.`, { why: "unsettled" }) };
  if (domain) {
    const { group, rule } = domain;
    const asked = web!.host ?? "a server without a name";
    const by = `The ${{ ALLOWLIST: "Allow", DENYLIST: "Deny", REJECTLIST: "Reject", ALERTLIST: "Alert" }[group.domainList.action]} domain list ${quoted(group.name)}`;
    if (rule.action === "PASS") return { request, reply: pass(`The connection opened. ${shows} ${by} has ${rule.domain}, so it goes on.`) };
    return { request, reply: drop(`The connection opens. ${shows} ${rule.domain ? `${by} has ${rule.domain}` : `${by} doesn't have that name, and in action order it drops all other ${rule.type === "TLS_SNI" ? "HTTPS" : "HTTP"}`}, so the firewall ${rule.action === "REJECT" ? "blocks it and resets the connection" : "drops it, and the client hangs"}.`, { asked, ...(rule.action === "REJECT" ? { reset: true } : {}) }) };
  }
  /** Why no domain list had a say. */
  const looked = !lists.length ? "" : !web ? `The ${names} only look${lists.length > 1 ? "" : "s"} at HTTP and HTTPS requests, and this test only opens a connection. ` : (() => {
    const home = p.homeNet ?? context.vpcCidrs.slice(0, 1);
    if (lists.some((g) => homeToExternal(p, g.domainList, context.vpcCidrs, k.srcIp, k.dstIp))) return `${shows} No domain list decides about that. `;
    return home.some((c) => cidrContains(c, k.dstIp)) ? `The ${names} only look${lists.length > 1 ? "" : "s"} at traffic that leaves HOME_NET (${home.join(", ")}), and ${k.dstIp} is in it. ` : `The ${names} only look${lists.length > 1 ? "" : "s"} at traffic from HOME_NET (${home.join(", ")}), and ${k.srcIp} isn't in it. `;
  })();
  if (request.onlyOpens) return { request, reply: drop(`${looked}No rule passes this connection. It opens, and then the default action Drop established drops everything the client sends, so it hangs.`, { onlyOpens: true }) };
  return { request, reply: pass(`${looked}No stateful rule matches the reply either, so it passes.`) };
}

/** The ports in `ports` where the answer can change for a client that picks its own: the first one, and where a rule's range starts or has just ended. */
export function firewallPortEdges(t: AwsTopology, p: FirewallPolicy, ports: [number, number]): number[] {
  const ranges = [...statelessGroupsOf(t, p).flatMap((g) => g.rules.flatMap((r) => [...r.sourcePorts, ...r.destinationPorts])), ...statefulGroupsOf(t, p).flatMap((g) => g.rules.flatMap((r) => [r.sourcePort, r.destinationPort]))].filter((x) => x !== "ANY").map(portBounds);
  return [...new Set([ports[0], ...ranges.flatMap(([from, to]) => [from, to + 1])])].filter((x) => x >= ports[0] && x <= ports[1]).sort((a, b) => a - b);
}
