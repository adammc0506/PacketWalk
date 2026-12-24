// Azure Firewall rule processing, from Microsoft Learn:
// - https://learn.microsoft.com/azure/firewall/rule-processing
//   DNAT rules, then network rules, then application rules, regardless of priorities.
//   Within each type: rule collection groups by priority, then rule collections by priority,
//   then rules top-down. Rules are terminating. Nothing matched means deny.
// - https://learn.microsoft.com/azure/firewall/snat-private-range
//   Network rules don't SNAT to private ranges (RFC 1918, RFC 6598) and do SNAT to public IPs.
//   Application rules always SNAT (transparent proxy).
// - https://learn.microsoft.com/azure/firewall/firewall-known-issues
//   Inbound connections to the public IP are SNATed to a firewall private IP (symmetric routing).

import { cidrContains, nextFreeIp } from "../shared/ip";
import { findSubnet } from "./model";
import { portMatches, type Flow } from "./nsg";
import type { Firewall, FirewallPolicy, FirewallRuleCollection, Topology } from "./types";
// dns.ts imports the walk, which imports this file; the cycle is safe because these are only
// used inside functions.
import { AZURE_DNS, resolveForFirewall } from "./dns";

const SNAT_EXEMPT = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];

export function isPrivateIp(ip: string): boolean {
  return SNAT_EXEMPT.some((c) => cidrContains(c, ip));
}

export function firewalls(t: Topology): Firewall[] {
  return t.firewalls ?? [];
}

export function policies(t: Topology): FirewallPolicy[] {
  return t.firewallPolicies ?? [];
}

/** The firewall's private IP: as set, or the first usable address in AzureFirewallSubnet. */
export function firewallPrivateIp(t: Topology, fw: Firewall): string | undefined {
  if (fw.privateIp) return fw.privateIp;
  const loc = findSubnet(t, fw.subnetId);
  return loc ? nextFreeIp(loc.subnet.prefix, []) ?? undefined : undefined;
}

export function firewallByPrivateIp(t: Topology, ip: string): Firewall | undefined {
  return firewalls(t).find((f) => firewallPrivateIp(t, f) === ip);
}

export function firewallByPublicIp(t: Topology, ip: string): Firewall | undefined {
  return firewalls(t).find((f) => f.publicIp === ip);
}

/** Learn (azure-firewall dns-settings): "You can configure a maximum of 15 DNS servers in Custom DNS." */
export const FIREWALL_MAX_DNS_SERVERS = 15;

/**
 * A firewall's DNS settings, from its policy. Learn (azure-firewall dns-settings): Azure DNS by
 * default, DNS proxy off by default. A firewall with no policy has the defaults.
 */
export function firewallDns(t: Topology, fw: Firewall): { proxy: boolean; servers: string[]; custom: boolean; policy?: FirewallPolicy } {
  const policy = policies(t).find((p) => p.id === fw.policyId);
  const own = (policy?.dnsSettings?.servers ?? []).map((s) => s.trim()).filter(Boolean);
  return { proxy: !!policy?.dnsSettings?.enableProxy, servers: own.length ? own : [AZURE_DNS], custom: own.length > 0, policy };
}

export type FwRuleKind = "Dnat" | "Network" | "Application" | "Default";

export interface FirewallDecision {
  action: "Allow" | "Deny";
  kind: FwRuleKind;
  group?: string;
  collection?: string;
  rule?: string;
  /** For DNAT: where the traffic goes now. */
  translated?: { ip: string; port: number };
  /** True when the firewall replaces the source address. */
  snat: boolean;
  /** One line in the style of the firewall's resource-specific logs. */
  log: string;
  /** For a default deny: why an FQDN in a network rule didn't match, in plain words. */
  note?: string;
}

function addrMatch(list: string[], ip: string): boolean {
  return list.some((a) => {
    const x = a.trim();
    if (x === "*") return true;
    return x.includes("/") ? cidrContains(x, ip) : x === ip;
  });
}

export function fqdnMatches(pattern: string, fqdn: string): boolean {
  const p = pattern.trim().toLowerCase();
  const f = fqdn.trim().toLowerCase();
  if (p === "*") return true;
  if (p.startsWith("*.")) return f.endsWith(p.slice(1));
  return p === f;
}

/** Collections of one kind, in processing order. */
function ordered(policy: FirewallPolicy | undefined, kind: FirewallRuleCollection["kind"]) {
  const out: { group: string; c: FirewallRuleCollection }[] = [];
  const groups = [...(policy?.ruleCollectionGroups ?? [])].sort((a, b) => a.priority - b.priority);
  for (const g of groups) {
    for (const c of [...g.collections].sort((a, b) => a.priority - b.priority)) {
      if (c.kind === kind) out.push({ group: g.name, c });
    }
  }
  return out;
}

function describe(flow: Flow): string {
  const port = flow.protocol === "Icmp" ? "" : `:${flow.port ?? "?"}`;
  const host = flow.fqdn ? ` (${flow.fqdn})` : "";
  return `${flow.protocol.toUpperCase()} ${flow.srcIp} → ${flow.dstIp}${port}${host}`;
}

let fqdnLookups = 0;

/** Evaluate one flow arriving at the firewall. */
export function evaluateFirewall(t: Topology, fw: Firewall, flow: Flow): FirewallDecision {
  const policy = policies(t).find((p) => p.id === fw.policyId);
  const what = describe(flow);
  const where = (g: string, c: string, r: string) => `Policy: ${policy?.name}, Rule collection group: ${g}, Rule collection: ${c}, Rule: ${r}`;

  // 1. DNAT: only for traffic addressed to the firewall's public IP.
  if (flow.dstIp === fw.publicIp) {
    for (const { group, c } of ordered(policy, "Dnat")) {
      if (c.kind !== "Dnat") continue;
      for (const r of c.rules) {
        if (flow.protocol === "Icmp" || !r.protocols.includes(flow.protocol)) continue;
        if (r.destinationAddress !== fw.publicIp || r.destinationPort !== flow.port) continue;
        if (!addrMatch(r.sourceAddresses, flow.srcIp)) continue;
        return {
          action: "Allow", kind: "Dnat", group, collection: c.name, rule: r.name, snat: true,
          translated: { ip: r.translatedAddress, port: r.translatedPort },
          log: `AZFWNatRule: ${what} DNAT to ${r.translatedAddress}:${r.translatedPort}. ${where(group, c.name, r.name)}`,
        };
      }
    }
    return { action: "Deny", kind: "Default", snat: false, log: `AZFWNatRule: ${what} No DNAT rule matched. Action: Deny` };
  }

  // 2. Network rules. Destination FQDNs are resolved by the firewall itself, with its own DNS
  // settings (Learn azure-firewall dns-details: "the firewall resolves the FQDN to IP1 and updates
  // the network rules to allow access to IP1"); a client that got another answer is denied.
  const proxy = firewallDns(t, fw).proxy;
  const fqdnHit = (list: string[] | undefined) => {
    // Guard: the firewall's own lookup may walk traffic through a firewall again.
    if (!proxy || fqdnLookups > 0) return false;
    fqdnLookups++;
    try {
      return (list ?? []).some((f) => f.trim() && resolveForFirewall(t, fw, f.trim()).addresses.includes(flow.dstIp));
    } finally { fqdnLookups--; }
  };
  let fqdnMiss = false;
  for (const { group, c } of ordered(policy, "Network")) {
    if (c.kind !== "Network") continue;
    for (const r of c.rules) {
      if (!r.protocols.includes("Any") && !r.protocols.includes(flow.protocol)) continue;
      if (!addrMatch(r.sourceAddresses, flow.srcIp)) continue;
      if (!addrMatch(r.destinationAddresses, flow.dstIp) && !fqdnHit(r.destinationFqdns)) {
        if (r.destinationFqdns?.some((f) => f.trim())) fqdnMiss = true;
        continue;
      }
      if (flow.protocol !== "Icmp" && !r.destinationPorts.some((p) => portMatches(p, flow.port, flow.protocol))) continue;
      const allow = c.action === "Allow";
      return {
        action: c.action, kind: "Network", group, collection: c.name, rule: r.name,
        snat: allow && !isPrivateIp(flow.dstIp),
        log: `AZFWNetworkRule: ${what} Action: ${c.action}. ${where(group, c.name, r.name)}`,
      };
    }
  }

  // 3. Application rules: HTTP/HTTPS by host name.
  if (flow.protocol === "Tcp" && flow.fqdn) {
    for (const { group, c } of ordered(policy, "Application")) {
      if (c.kind !== "Application") continue;
      for (const r of c.rules) {
        if (!r.protocols.some((p) => p.port === flow.port)) continue;
        if (!addrMatch(r.sourceAddresses, flow.srcIp)) continue;
        if (!r.targetFqdns.some((f) => fqdnMatches(f, flow.fqdn!))) continue;
        return {
          action: c.action, kind: "Application", group, collection: c.name, rule: r.name,
          snat: c.action === "Allow",
          log: `AZFWApplicationRule: ${what} Action: ${c.action}. ${where(group, c.name, r.name)}`,
        };
      }
    }
  }

  const note = fqdnMiss
    ? `A network rule names FQDNs, but ${proxy ? `the firewall's own DNS lookup didn't return ${flow.dstIp}; clients should use the firewall as their DNS server so both see the same answer` : "DNS proxy is off, so the firewall can't resolve them"}.`
    : undefined;
  const hint = note
    ? ` (${note})`
    : flow.protocol === "Tcp" && !flow.fqdn && (flow.port === 80 || flow.port === 443)
      ? " (Application rules need a host name; this flow has only an IP.)"
      : "";
  return { action: "Deny", kind: "Default", snat: false, note, log: `AZFWNetworkRule: ${what} No rule matched. Action: Deny${hint}` };
}
