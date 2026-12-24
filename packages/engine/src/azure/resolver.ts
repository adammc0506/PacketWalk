// Azure DNS Private Resolver: inbound endpoints, outbound endpoints and DNS forwarding rulesets.
// Learn: https://learn.microsoft.com/azure/dns/dns-private-resolver-overview
//        https://learn.microsoft.com/azure/dns/private-resolver-endpoints-rulesets
//
// Rules modelled here (quotes from those pages):
// - Subnets: "A subnet must be a minimum of /28 address space or a maximum of /24 address space";
//   "Multiple DNS resolver endpoints can't share a subnet"; the subnet "must be within the virtual
//   network referenced by the parent DNS resolver"; "The subnet can only be delegated to
//   Microsoft.Network/dnsResolvers and can't be used for other services"; "You can't use IPv6
//   enabled subnets" (PacketWalk is IPv4 only anyway).
// - "A single DNS resolver can reference only one virtual network. Multiple DNS resolvers can't share
//   the same virtual network."
// - Limits: 15 resolvers per subscription, 5 inbound and 5 outbound endpoints per resolver, 1000 rules
//   per ruleset, 500 VNet links per ruleset, 2 outbound endpoints per ruleset, 2 rulesets per outbound
//   endpoint, 6 target DNS servers per rule.
// - Inbound endpoint IP: static ("you can't choose a reserved IP address in the subnet") or dynamic
//   ("the fifth available IP address in the subnet is assigned", e.g. 10.10.0.4 in 10.10.0.0/28).
// - "Private DNS zones that are linked to the virtual network where the inbound endpoint is
//   provisioned are resolved by the inbound endpoint", and "If a ruleset is linked to the Hub, all
//   DNS traffic sent to the inbound endpoint is processed by the ruleset": the inbound endpoint
//   answers like Azure DNS (168.63.129.16) asked from the resolver's VNet.
// - A ruleset "can be associated with up to 2 outbound endpoints belonging to the same DNS Private
//   Resolver instance"; VNet links: "This link is a one-to-one relationship" (a VNet takes one ruleset).
// - Rules: name "must begin with a letter, and can contain only letters, numbers, underscores, and
//   dashes"; domain name is "dot-terminated" with "either zero labels (for wildcard) or between 1 and
//   34 labels"; disabled rules are ignored; "If multiple rules are matched, the longest prefix match is
//   used"; targets: "the first IP address that is entered is used unless it doesn't respond".
// - "You can't enter the Azure DNS IP address of 168.63.129.16 as the destination IP address for a
//   rule" (error: "Exception while making add request for rule").
// - Wildcard rules ignore domains reserved for Azure services, e.g. "windows.net, azure.com,
//   azure.net, windowsazure.us".
// - Loops: "If a rule is present in the ruleset that has as its destination a private resolver
//   inbound endpoint, don't link the ruleset to the VNet where the inbound endpoint is provisioned."
// - Resolution order for a VNet on Azure-provided DNS: linked private DNS zones, then the linked
//   ruleset's rules, then Azure DNS. A VNet with custom DNS servers sends queries to those servers
//   instead, so a ruleset linked to it isn't used by its VMs (see resolveDns in dns.ts).

import { findSubnet } from "./model";
import { cidrContains, intToIp, parseCidr } from "../shared/ip";
import type { DnsForwardingRule, DnsForwardingRuleset, DnsResolver, ResolverInboundEndpoint, ResolverOutboundEndpoint, Topology } from "./types";

export const DNS_RESOLVER_DELEGATION = "Microsoft.Network/dnsResolvers";
export const RESOLVER_LIMITS = { resolvers: 15, inbound: 5, outbound: 5, rules: 1000, links: 500, outboundPerRuleset: 2, rulesetsPerOutbound: 2, targets: 6 } as const;
/** Two-label domains Learn names as reserved for Azure services: a wildcard rule doesn't forward them. */
export const WILDCARD_RESERVED_DOMAINS = ["windows.net", "azure.com", "azure.net", "windowsazure.us"];

export const dnsResolvers = (t: Topology): DnsResolver[] => t.dnsResolvers ?? [];
export const forwardingRulesets = (t: Topology): DnsForwardingRuleset[] => t.dnsForwardingRulesets ?? [];

const norm = (n: string) => n.trim().toLowerCase().replace(/\.$/, "");
const isIpv4 = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);

/** The inbound endpoint's address: its static IP, or the subnet's fifth address (dynamic). */
export function inboundEndpointIp(t: Topology, ep: ResolverInboundEndpoint): string | undefined {
  if (ep.privateIp) return ep.privateIp;
  const loc = findSubnet(t, ep.subnetId);
  if (!loc) return undefined;
  try { return intToIp(parseCidr(loc.subnet.prefix).network + 4); } catch { return undefined; }
}

/** The resolver inbound endpoint listening at this IP, if any. */
export function inboundEndpointAt(t: Topology, ip: string): { resolver: DnsResolver; endpoint: ResolverInboundEndpoint } | undefined {
  for (const resolver of dnsResolvers(t)) {
    for (const endpoint of resolver.inboundEndpoints) if (inboundEndpointIp(t, endpoint) === ip) return { resolver, endpoint };
  }
  return undefined;
}

export function outboundEndpointById(t: Topology, id: string): { resolver: DnsResolver; endpoint: ResolverOutboundEndpoint } | undefined {
  for (const resolver of dnsResolvers(t)) {
    const endpoint = resolver.outboundEndpoints.find((e) => e.id === id);
    if (endpoint) return { resolver, endpoint };
  }
  return undefined;
}

/** The ruleset linked to a VNet (Learn: one VNet link per VNet, so at most one). */
export function rulesetForVnet(t: Topology, vnetId: string): { ruleset: DnsForwardingRuleset; link: { name: string; vnetId: string } } | undefined {
  for (const ruleset of forwardingRulesets(t)) {
    const link = ruleset.vnetLinks.find((l) => l.vnetId === vnetId);
    if (link) return { ruleset, link };
  }
  return undefined;
}

const labelsOf = (domain: string) => (norm(domain) ? norm(domain).split(".") : []);

/**
 * The rule a name matches: enabled rules whose domain is a suffix of the name, longest first. The
 * wildcard "." matches everything except Azure's reserved domains.
 */
export function matchForwardingRule(ruleset: DnsForwardingRuleset, query: string): DnsForwardingRule | undefined {
  const name = norm(query);
  const reserved = WILDCARD_RESERVED_DOMAINS.some((d) => name === d || name.endsWith(`.${d}`));
  return ruleset.rules
    .filter((r) => (r.state ?? "Enabled") === "Enabled")
    .filter((r) => {
      const d = norm(r.domainName);
      if (!d) return !reserved;
      return name === d || name.endsWith(`.${d}`);
    })
    .sort((a, b) => labelsOf(b.domainName).length - labelsOf(a.domainName).length)[0];
}

/** Where a subnet is used by a resolver endpoint. */
export function resolverEndpointInSubnet(t: Topology, subnetId: string): { resolver: DnsResolver; name: string; kind: "inbound" | "outbound" } | undefined {
  for (const resolver of dnsResolvers(t)) {
    const i = resolver.inboundEndpoints.find((e) => e.subnetId === subnetId);
    if (i) return { resolver, name: i.name, kind: "inbound" };
    const o = resolver.outboundEndpoints.find((e) => e.subnetId === subnetId);
    if (o) return { resolver, name: o.name, kind: "outbound" };
  }
  return undefined;
}

const RULE_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i;

/** Validation for resolvers, endpoints, subnet delegations and forwarding rulesets. */
export function resolverIssues(t: Topology) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });

  // Delegations: only the one PacketWalk simulates, and a delegated subnet holds nothing else.
  for (const vnet of t.vnets) {
    for (const s of vnet.subnets) {
      const r = `${vnet.name}/${s.name}`;
      for (const d of s.delegations ?? []) if (d !== DNS_RESOLVER_DELEGATION) err(r, `Delegation to ${d} isn't simulated; PacketWalk only models ${DNS_RESOLVER_DELEGATION}.`);
      if ((s.delegations ?? []).length > 1) err(r, "A subnet can be delegated to one service only here.");
      if (!(s.delegations ?? []).includes(DNS_RESOLVER_DELEGATION)) continue;
      const others = [
        ...t.vms.filter((v) => v.subnetId === s.id).map((v) => `VM ${v.name}`),
        ...(t.privateEndpoints ?? []).filter((p) => p.subnetId === s.id).map((p) => `private endpoint ${p.name}`),
        ...(t.loadBalancers ?? []).flatMap((lb) => lb.frontends.filter((f) => f.subnetId === s.id).map((f) => `load balancer frontend ${lb.name}/${f.name}`)),
        ...(t.appGateways ?? []).filter((g) => g.subnetId === s.id).map((g) => `application gateway ${g.name}`),
        ...(t.firewalls ?? []).filter((f) => f.subnetId === s.id).map((f) => `firewall ${f.name}`),
      ];
      if (others.length) err(r, `The subnet is delegated to ${DNS_RESOLVER_DELEGATION} and can't be used for other services, but it holds ${others.join(", ")}.`);
      if (s.natGatewayId) warn(r, "A NAT gateway on a DNS resolver subnet isn't simulated: the outbound endpoint ignores it here.");
    }
  }

  const names = dnsResolvers(t).map((r) => r.name.toLowerCase());
  dnsResolvers(t).filter((r, i) => names.indexOf(r.name.toLowerCase()) !== i).forEach((r) => err(r.name, `Another DNS private resolver is already called ${r.name}.`));
  if (dnsResolvers(t).length > RESOLVER_LIMITS.resolvers) err("DNS private resolvers", `A subscription can have up to ${RESOLVER_LIMITS.resolvers} DNS private resolvers.`);

  const subnetUse = new Map<string, string>();
  const vnetUse = new Map<string, string>();
  for (const res of dnsResolvers(t)) {
    if (!res.name.trim()) err("(DNS private resolver)", "A DNS private resolver needs a name.");
    const vnet = t.vnets.find((v) => v.id === res.vnetId);
    if (!vnet) { err(res.name, "The resolver's virtual network doesn't exist."); continue; }
    const other = vnetUse.get(vnet.id);
    if (other) err(res.name, `${vnet.name} already has DNS private resolver ${other}; multiple resolvers can't share a virtual network.`);
    vnetUse.set(vnet.id, res.name);
    if (res.inboundEndpoints.length > RESOLVER_LIMITS.inbound) err(res.name, `A DNS private resolver can have up to ${RESOLVER_LIMITS.inbound} inbound endpoints.`);
    if (res.outboundEndpoints.length > RESOLVER_LIMITS.outbound) err(res.name, `A DNS private resolver can have up to ${RESOLVER_LIMITS.outbound} outbound endpoints.`);
    const epNames = [...res.inboundEndpoints, ...res.outboundEndpoints].map((e) => e.name.toLowerCase());
    epNames.forEach((n, i) => { if (epNames.indexOf(n) !== i) err(`${res.name}/${n}`, `${res.name} already has an endpoint called ${n}.`); });

    const checkSubnet = (epName: string, subnetId: string) => {
      const r = `${res.name}/${epName}`;
      const loc = findSubnet(t, subnetId);
      if (!loc) { err(r, "The endpoint's subnet doesn't exist."); return undefined; }
      if (loc.vnet.id !== res.vnetId) err(r, `The subnet must be within the virtual network referenced by the resolver (${vnet.name}), but ${loc.subnet.name} is in ${loc.vnet.name}.`);
      const size = parseCidr(loc.subnet.prefix).prefix;
      if (size > 28 || size < 24) err(r, `${loc.subnet.name} is /${size}; a DNS resolver subnet must be between /28 and /24.`);
      if (!(loc.subnet.delegations ?? []).includes(DNS_RESOLVER_DELEGATION)) err(r, `${loc.subnet.name} must be delegated to ${DNS_RESOLVER_DELEGATION} before an endpoint can use it.`);
      const used = subnetUse.get(subnetId);
      if (used) err(r, `${loc.subnet.name} is already used by endpoint ${used}; multiple DNS resolver endpoints can't share a subnet.`);
      subnetUse.set(subnetId, r);
      return loc;
    };
    for (const ep of res.inboundEndpoints) {
      const loc = checkSubnet(ep.name, ep.subnetId);
      if (!loc || !ep.privateIp) continue;
      const r = `${res.name}/${ep.name}`;
      if (!isIpv4(ep.privateIp)) { err(r, `${ep.privateIp} isn't a valid IP address.`); continue; }
      if (!cidrContains(loc.subnet.prefix, ep.privateIp)) { err(r, `${ep.privateIp} is outside subnet ${loc.subnet.prefix}.`); continue; }
      const net = parseCidr(loc.subnet.prefix);
      const offset = parseCidr(`${ep.privateIp}/32`).network - net.network;
      if (offset < 4 || offset === net.size - 1) err(r, `${ep.privateIp} is one of the addresses Azure reserves in the subnet; a static inbound endpoint IP can't be reserved.`);
    }
    for (const ep of res.outboundEndpoints) checkSubnet(ep.name, ep.subnetId);
  }

  // Rulesets.
  const rsNames = forwardingRulesets(t).map((r) => r.name.toLowerCase());
  forwardingRulesets(t).filter((r, i) => rsNames.indexOf(r.name.toLowerCase()) !== i).forEach((r) => err(r.name, `Another DNS forwarding ruleset is already called ${r.name}.`));
  const perOutbound = new Map<string, string[]>();
  const linkedVnets = new Map<string, string>();
  for (const rs of forwardingRulesets(t)) {
    if (!rs.name.trim()) err("(DNS forwarding ruleset)", "A DNS forwarding ruleset needs a name.");
    if (!rs.outboundEndpointIds.length) err(rs.name, "A DNS forwarding ruleset needs an outbound endpoint.");
    if (rs.outboundEndpointIds.length > RESOLVER_LIMITS.outboundPerRuleset) err(rs.name, `A ruleset can be associated with up to ${RESOLVER_LIMITS.outboundPerRuleset} outbound endpoints.`);
    const owners = new Set<string>();
    for (const id of rs.outboundEndpointIds) {
      const o = outboundEndpointById(t, id);
      if (!o) { err(rs.name, "The ruleset refers to an outbound endpoint that doesn't exist. (An outbound endpoint can't be deleted until the rulesets using it are deleted.)"); continue; }
      owners.add(o.resolver.id);
      perOutbound.set(id, [...(perOutbound.get(id) ?? []), rs.name]);
    }
    if (owners.size > 1) err(rs.name, "A ruleset's outbound endpoints must belong to the same DNS private resolver.");

    if (rs.rules.length > RESOLVER_LIMITS.rules) err(rs.name, `A ruleset can have up to ${RESOLVER_LIMITS.rules} rules.`);
    const ruleNames = rs.rules.map((r) => r.name.toLowerCase());
    const seenDomains = new Map<string, string>();
    for (const [i, rule] of rs.rules.entries()) {
      const r = `${rs.name}/${rule.name || "(rule)"}`;
      if (ruleNames.indexOf(rule.name.toLowerCase()) !== i) err(r, `${rs.name} already has a rule called ${rule.name}.`);
      if (!RULE_NAME.test(rule.name)) err(r, "A rule name must begin with a letter, and can contain only letters, numbers, underscores, and dashes.");
      const d = rule.domainName.trim();
      if (!d.endsWith(".")) err(r, `${d || "(empty)"} must be dot-terminated, like contoso.com. (or "." for every name).`);
      const labels = labelsOf(d);
      if (labels.length > 34) err(r, "A rule's domain name can have at most 34 labels.");
      if (labels.some((l) => !LABEL.test(l))) err(r, `${d} isn't a valid domain name.`);
      const key = norm(d);
      if ((rule.state ?? "Enabled") === "Enabled") {
        const prev = seenDomains.get(key);
        if (prev) warn(r, `Rule ${prev} already forwards ${key || "."}; PacketWalk uses the first one.`);
        else seenDomains.set(key, rule.name);
      }
      if (!rule.targetDnsServers.length) err(r, "A rule needs at least one destination DNS server.");
      if (rule.targetDnsServers.length > RESOLVER_LIMITS.targets) err(r, `A rule can have up to ${RESOLVER_LIMITS.targets} destination DNS servers.`);
      for (const tg of rule.targetDnsServers) {
        if (!isIpv4(tg.ipAddress)) { err(r, `${tg.ipAddress || "(empty)"} isn't a valid IP address.`); continue; }
        if (tg.ipAddress.trim() === "168.63.129.16") err(r, "You can't enter the Azure DNS IP address of 168.63.129.16 as the destination of a rule (Exception while making add request for rule).");
        const port = tg.port ?? 53;
        if (!Number.isInteger(port) || port < 1 || port > 65535) err(r, `Port ${port} isn't valid.`);
      }
    }

    if (rs.vnetLinks.length > RESOLVER_LIMITS.links) err(rs.name, `A ruleset can be linked to up to ${RESOLVER_LIMITS.links} virtual networks.`);
    const linkNames = rs.vnetLinks.map((l) => l.name.toLowerCase());
    for (const [i, l] of rs.vnetLinks.entries()) {
      const r = `${rs.name}/${l.name}`;
      if (!l.name.trim()) err(rs.name, "A virtual network link needs a name.");
      if (linkNames.indexOf(l.name.toLowerCase()) !== i) err(r, `${rs.name} already has a link called ${l.name}.`);
      const vnet = t.vnets.find((v) => v.id === l.vnetId);
      if (!vnet) { err(r, "The link's virtual network doesn't exist."); continue; }
      const other = linkedVnets.get(vnet.id);
      if (other) err(r, `${vnet.name} is already linked to ruleset ${other}; a virtual network can be linked to one ruleset.`);
      linkedVnets.set(vnet.id, rs.name);
      if ((vnet.dnsServers ?? []).some((s) => s.trim())) warn(r, `${vnet.name} uses custom DNS servers, so its VMs send queries there and this ruleset isn't used for them. It only applies to queries Azure DNS answers for ${vnet.name} (including the inbound endpoint, if the resolver is in ${vnet.name}).`);
      // Learn: a rule pointing at an inbound endpoint must not be linked to that endpoint's VNet.
      for (const rule of rs.rules) {
        for (const tg of rule.targetDnsServers) {
          const at = inboundEndpointAt(t, tg.ipAddress.trim());
          if (at && at.resolver.vnetId === vnet.id) warn(r, `Rule ${rule.name} forwards to inbound endpoint ${at.resolver.name}/${at.endpoint.name}, which is in ${vnet.name}. Linking this ruleset to ${vnet.name} sends those queries back to the same ruleset: a DNS resolution loop.`);
        }
      }
    }
  }
  for (const [id, sets] of perOutbound) {
    if (sets.length > RESOLVER_LIMITS.rulesetsPerOutbound) {
      const o = outboundEndpointById(t, id)!;
      err(`${o.resolver.name}/${o.endpoint.name}`, `An outbound endpoint can be used by up to ${RESOLVER_LIMITS.rulesetsPerOutbound} rulesets, but ${sets.join(", ")} use it.`);
    }
  }
  return out;
}
