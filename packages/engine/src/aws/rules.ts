// What security group rules and network ACL rules share: which traffic they match, and how it's written.
import type { AwsError } from "./errors";
import type { TrafficMatch } from "./topology";

/** Traffic to test against rules. `port` is the destination port. */
export interface TrafficSample {
  /** "tcp", "udp", "icmp" or a protocol number. */
  protocol: string;
  port?: number;
  icmpType?: number;
  icmpCode?: number;
  /** The other end's address: the source when inbound, the destination when outbound. */
  remoteIp: string;
}

const NAMED: Record<string, string> = { "1": "icmp", "6": "tcp", "17": "udp", all: "-1" };
/** "6" and "TCP" both become "tcp", "all" becomes "-1". */
export const protocolKey = (text: string): string => { const p = text.trim().toLowerCase(); const n = /^\d+$/.test(p) ? String(Number(p)) : p; return NAMED[n] ?? n; };

const whole = (n: number | undefined, min: number, max: number): n is number => Number.isInteger(n) && n! >= min && n! <= max;

/**
 * The traffic part of a rule in its stored form, or why AWS refuses it. TCP and UDP need a port range, and ICMP a type and a code (-1 for
 * all). Every other protocol, and "-1", means all ports, whatever ports are given.
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AuthorizeSecurityGroupIngress.html (security groups)
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateNetworkAclEntry.html and API_IcmpTypeCode.html (network ACLs)
 */
export function trafficMatch(input: TrafficMatch, kind: "security-group" | "network-acl"): { match: TrafficMatch; error?: undefined } | { error: AwsError } {
  const bad = (message: string) => ({ error: { code: kind === "security-group" ? "InvalidPermission.Malformed" : "InvalidParameterValue", message } });
  const protocol = protocolKey(input.protocol);
  const { from, to } = input;
  if (protocol === "tcp" || protocol === "udp") {
    if (!whole(from, 0, 65535) || !whole(to, 0, 65535)) return bad(`${protocol.toUpperCase()} needs a port or a port range between 0 and 65535.`);
    if (from > to) return bad(`Invalid ${protocol.toUpperCase()} port range (${from}-${to}): it has to start with the lower port.`);
    return { match: { protocol, from, to } };
  }
  if (protocol === "icmp") {
    if (!whole(from, -1, 255) || !whole(to, -1, 255)) return bad("ICMP needs a type and a code between 0 and 255, or -1 for all of them.");
    // Only the security group page asks for this. A network ACL's type -1 "means all types", so the code can't narrow it.
    if (from === -1 && to !== -1 && kind === "security-group") return bad("With all ICMP types (-1), the code must be -1 too.");
    return { match: { protocol, from, to: from === -1 ? -1 : to } };
  }
  if (protocol !== "-1" && !(/^\d{1,3}$/.test(protocol) && Number(protocol) <= 255)) return bad(`Invalid protocol '${input.protocol}'. Use tcp, udp, icmp, a protocol number from 0 to 255, or -1 for all.`);
  return { match: { protocol } };
}

/** Does a rule's protocol, port or ICMP type cover this traffic? */
export function matchesTraffic(m: TrafficMatch, s: TrafficSample): boolean {
  if (m.protocol === "-1") return true;
  if (m.protocol !== protocolKey(s.protocol)) return false;
  if (m.protocol === "tcp" || m.protocol === "udp") return s.port !== undefined && s.port >= m.from! && s.port <= m.to!;
  if (m.protocol === "icmp") return m.from === -1 || (m.from === s.icmpType && (m.to === -1 || m.to === s.icmpCode));
  return true;
}

export const sameTraffic = (a: TrafficMatch, b: TrafficMatch): boolean => a.protocol === b.protocol && a.from === b.from && a.to === b.to;

/**
 * Types that fill in the protocol and port. Names and ports from the tables on
 * https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/security-group-rules-reference.html and
 * https://docs.aws.amazon.com/vpc/latest/userguide/custom-network-acl.html
 */
export const RULE_TYPES: { name: string; match: TrafficMatch }[] = [
  { name: "All traffic", match: { protocol: "-1" } },
  { name: "All ICMP - IPv4", match: { protocol: "icmp", from: -1, to: -1 } },
  ...([["SSH", 22], ["HTTP", 80], ["HTTPS", 443], ["RDP", 3389], ["MYSQL/Aurora", 3306], ["PostgreSQL", 5432], ["MS SQL", 1433], ["DNS (TCP)", 53]] as const)
    .map(([name, port]) => ({ name, match: { protocol: "tcp", from: port, to: port } })),
  { name: "DNS (UDP)", match: { protocol: "udp", from: 53, to: 53 } },
];

/** "SSH", or "Custom TCP" and so on when no named type fits. */
export function ruleType(m: TrafficMatch): string {
  const named = RULE_TYPES.find((x) => sameTraffic(x.match, m));
  return named?.name ?? ({ tcp: "Custom TCP", udp: "Custom UDP", icmp: "Custom ICMP - IPv4" }[m.protocol] ?? "Custom Protocol");
}

export const protocolLabel = (m: TrafficMatch): string => (m.protocol === "-1" ? "All" : /^\d/.test(m.protocol) ? m.protocol : m.protocol.toUpperCase());

/** "443", "1024-65535", "Type 8, all codes" or "All". */
export function portLabel(m: TrafficMatch): string {
  if (m.protocol === "tcp" || m.protocol === "udp") return m.from === m.to ? String(m.from) : `${m.from}-${m.to}`;
  if (m.protocol === "icmp" && m.from !== -1) return `Type ${m.from}, ${m.to === -1 ? "all codes" : `code ${m.to}`}`;
  return "All";
}
