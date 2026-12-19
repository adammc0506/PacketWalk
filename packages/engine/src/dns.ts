// Name resolution as a VM sees it through Azure-provided DNS (168.63.129.16).
//
// Learn (private-dns-privatednszone, "Resolution"): with the default DNS settings a VNet
// queries the private DNS zones linked to it first, then Azure-provided DNS.
// Learn (troubleshoot-private-dns-zone-override-nxdomain): a linked zone is authoritative for
// its namespace, so a name in it with no record returns NXDOMAIN instead of a public answer.
// Learn (virtual-networks-name-resolution-for-vms-and-role-instances): Azure-provided names
// (<vm>.internal.cloudapp.net, or the bare hostname) resolve only inside the same VNet.
// Zone links belong to one VNet: peering does not share them.

import { findSubnet, peeredVnets } from "./model";
import { platformDnsDecision } from "./nsg";
import { walk, type Trace } from "./walk";
import { blobHost, privateEndpoints, publicDns, storageAccounts, storagePublicIp } from "./privatelink";
import { firewallByPrivateIp, firewallDns } from "./firewall";
import { inboundEndpointAt, inboundEndpointIp, matchForwardingRule, outboundEndpointById, rulesetForVnet } from "./resolver";
import type { DnsRecordSet, DnsResolver, Firewall, PrivateDnsZone, ResolverInboundEndpoint, Topology, Vm } from "./types";

export const AZURE_DNS = "168.63.129.16";
export const AZURE_SUFFIX = "internal.cloudapp.net";

/** Learn (private-dns-privatednszone, "Restrictions"): reserved zone names that can't be created. */
export const RESERVED_ZONE_NAMES = ["azclient.ms", "azure.com", "cloudapp.net", "core.windows.net", "microsoft.com", "msidentity.com", "trafficmanager.net", "windows.net"];

export interface ShownRecord extends DnsRecordSet {
  /** Created by autoregistration for a VM; can't be edited here. */
  auto?: boolean;
  /** Created by a private endpoint's DNS zone group (the endpoint's name); managed there. */
  managedBy?: string;
}

export function dnsZones(t: Topology): PrivateDnsZone[] {
  return t.privateDnsZones ?? [];
}

const norm = (n: string) => n.trim().toLowerCase().replace(/\.$/, "");

/**
 * Learn (private-dns-fallback): the resolution policy "is only available for Private DNS zones
 * associated to Private Link resources", which are the privatelink.* zones.
 */
export const isPrivateLinkZone = (name: string) => norm(name).startsWith("privatelink.");

/** The public name a Private Link name stands for: <acct>.privatelink.blob... -> <acct>.blob... */
const publicQname = (name: string) => name.replace(/(^|\.)privatelink\./, "$1");

/**
 * The zone's record sets: the ones added by hand plus an A record for every VM in a VNet
 * linked with autoregistration. Learn (private-dns-autoregistration): only VMs register, one
 * A record each for the primary NIC; other resources need records added by hand.
 */
export function zoneRecords(t: Topology, zone: PrivateDnsZone): ShownRecord[] {
  const manual: ShownRecord[] = zone.records.map((r) => ({ ...r }));
  const regVnets = new Set(zone.links.filter((l) => l.registrationEnabled).map((l) => l.vnetId));
  const auto: ShownRecord[] = t.vms
    .filter((vm) => vm.privateIp && regVnets.has(findSubnet(t, vm.subnetId)?.vnet.id ?? ""))
    .filter((vm) => !manual.some((r) => norm(r.name) === vm.name.toLowerCase()))
    .map((vm) => ({ name: vm.name.toLowerCase(), type: "A" as const, values: [vm.privateIp!], auto: true }));
  // Learn (private-endpoint-dns): a private endpoint's DNS zone group writes an A record for the
  // resource into each zone in the group. If two endpoints for one account share a zone, the
  // first keeps the name (validation warns about it).
  const fromEndpoints: ShownRecord[] = [];
  for (const pe of privateEndpoints(t)) {
    const sa = storageAccounts(t).find((s) => s.id === pe.storageAccountId);
    if (!sa || !pe.privateIp || !pe.privateDnsZoneIds?.includes(zone.id)) continue;
    const rel = sa.name.toLowerCase();
    if ([...manual, ...auto, ...fromEndpoints].some((r) => norm(r.name) === rel)) continue;
    fromEndpoints.push({ name: rel, type: "A", ttl: 10, values: [pe.privateIp], managedBy: pe.name });
  }
  return [...manual, ...auto, ...fromEndpoints];
}

/** Zones linked to a VNet, with the link. */
export function linkedZones(t: Topology, vnetId: string) {
  return dnsZones(t).flatMap((zone) => zone.links.filter((l) => l.vnetId === vnetId).map((link) => ({ zone, link })));
}

export interface DnsAnswer {
  /** The name asked for, normalised to a full name where it was resolved. */
  name: string;
  ok: boolean;
  addresses: string[];
  /** CNAME steps followed, in order: [alias, target]. */
  cnames: [string, string][];
  /** Where the final answer came from. */
  source: "private-zone" | "azure-provided" | "public" | "none";
  /** The private zone that answered (or that answered NXDOMAIN). */
  zone?: string;
  /** Why it failed, in plain words. */
  reason?: string;
  /** An explanation worth showing next to a successful answer. */
  note?: string;
}

/** Find the record set for a relative name, falling back to wildcard sets ("*", "*.foo"). */
function lookup(records: ShownRecord[], rel: string): ShownRecord[] {
  const exact = records.filter((r) => norm(r.name) === rel);
  if (exact.length) return exact;
  // Learn (dns-zones-records, "Wildcard records"): returned for any matching name unless a
  // closer non-wildcard record set exists.
  const labels = rel === "@" ? [] : rel.split(".");
  for (let i = 1; i <= labels.length; i++) {
    const wild = ["*", ...labels.slice(i)].join(".");
    const hit = records.filter((r) => norm(r.name) === wild);
    if (hit.length) return hit;
  }
  return [];
}

/**
 * Resolve a name from a VNet the way Azure-provided DNS does. Pure: no network, no state.
 * When two linked zones both cover a name, the longer (more specific) zone is authoritative,
 * as in any DNS hierarchy.
 */
export function resolveDns(t: Topology, vnetId: string, query: string, depth = 0, path: string[] = []): DnsAnswer {
  const name = norm(query);
  const fail = (reason: string, extra: Partial<DnsAnswer> = {}): DnsAnswer => ({ name, ok: false, addresses: [], cnames: [], source: "none", reason, ...extra });
  if (!name) return fail("No name given.");
  if (depth > 10) return fail("Too many CNAME or forwarding steps: a CNAME or DNS forwarding loop (SERVFAIL).");

  const azureProvided = (host: string): DnsAnswer => {
    const vm = t.vms.find((v) => v.name.toLowerCase() === host && findSubnet(t, v.subnetId)?.vnet.id === vnetId);
    if (vm?.privateIp) return { name: `${host}.${AZURE_SUFFIX}`, ok: true, addresses: [vm.privateIp], cnames: [], source: "azure-provided" };
    const elsewhere = t.vms.find((v) => v.name.toLowerCase() === host);
    return fail(elsewhere
      ? `${elsewhere.name} exists in another virtual network. Azure-provided DNS only resolves VM names within one virtual network; use a private DNS zone linked to both.`
      : "Azure-provided DNS only knows VM names in this virtual network.", { name: `${host}.${AZURE_SUFFIX}` });
  };

  // A bare hostname gets the VNet's internal.cloudapp.net suffix appended by the guest's resolver.
  if (!name.includes(".")) return azureProvided(name);

  const covering = linkedZones(t, vnetId)
    .filter(({ zone }) => name === norm(zone.name) || name.endsWith(`.${norm(zone.name)}`))
    .sort((a, b) => b.zone.name.length - a.zone.name.length)[0];
  if (covering) {
    const zn = norm(covering.zone.name);
    const rel = name === zn ? "@" : name.slice(0, -(zn.length + 1));
    const sets = lookup(zoneRecords(t, covering.zone), rel);
    const a = sets.find((r) => r.type === "A");
    if (a) return { name, ok: true, addresses: [...a.values], cnames: [], source: "private-zone", zone: covering.zone.name };
    const c = sets.find((r) => r.type === "CNAME");
    if (c?.values[0]) {
      const next = resolveDns(t, vnetId, c.values[0], depth + 1, path);
      return { ...next, name, cnames: [[name, norm(c.values[0])], ...next.cnames], zone: next.zone ?? covering.zone.name };
    }
    const what = rel === "@" ? "the zone apex" : rel;
    // Learn (private-dns-fallback): with NxDomainRedirect on the link, an NXDOMAIN from a Private
    // Link zone makes the Azure recursive resolver retry with the public endpoint's name.
    if (covering.link.resolutionPolicy === "NxDomainRedirect" && isPrivateLinkZone(covering.zone.name)) {
      const pubName = publicQname(name);
      const sa = storageAccounts(t).find((s) => blobHost(s) === pubName);
      const note = `${covering.zone.name} has no record for ${what}, and its link to this virtual network has fallback to internet (NxDomainRedirect) on, so Azure retried ${pubName} in public DNS and returned the public endpoint.`;
      if (sa) return { name, ok: true, addresses: [storagePublicIp(t, sa)], cnames: [], source: "public", zone: covering.zone.name, note };
      return fail(`${covering.zone.name} has no record for ${what}. Fallback to internet is on for this link, but public DNS has no answer for ${pubName} either.`, { source: "private-zone", zone: covering.zone.name });
    }
    return fail(`${covering.zone.name} is linked to this virtual network and has no record for ${what}. A linked zone is authoritative, so Azure answers NXDOMAIN rather than asking public DNS.${isPrivateLinkZone(covering.zone.name) ? " Add the record, or turn on fallback to internet on the link." : ""}`, { source: "private-zone", zone: covering.zone.name });
  }

  if (name.endsWith(`.${AZURE_SUFFIX}`)) return azureProvided(name.slice(0, -(AZURE_SUFFIX.length + 1)));

  // Learn (dns-private-resolver-overview, resolution order): no linked zone matched, so the DNS
  // forwarding ruleset linked to this VNet is consulted before Azure DNS resolves the name.
  const forwarded = forwardByRuleset(t, vnetId, name, depth, path);
  if (forwarded) return forwarded;

  const unlinked = dnsZones(t).find((z) => name === norm(z.name) || name.endsWith(`.${norm(z.name)}`));
  // Not covered by a linked zone: Azure-provided DNS asks public DNS.
  const pub = publicDns(t, name);
  if (pub?.type === "CNAME") {
    const next = resolveDns(t, vnetId, pub.target, depth + 1, path);
    return { ...next, name, cnames: [[name, pub.target], ...next.cnames] };
  }
  if (pub?.type === "A") {
    const note = unlinked
      ? `Answered by public DNS with the public endpoint: private DNS zone ${unlinked.name} exists but isn't linked to this virtual network.`
      : name.includes(".privatelink.")
        ? "Answered by public DNS with the public endpoint: no privatelink private DNS zone is linked to this virtual network."
        : pub.account ? `Answered by public DNS: ${pub.account.name} has no private endpoint, so this is its public endpoint.` : "Answered by public DNS.";
    return { name, ok: true, addresses: [pub.ip], cnames: [], source: "public", note };
  }
  if (unlinked) return fail(`Private DNS zone ${unlinked.name} has this name but isn't linked to this virtual network. Add a virtual network link to the zone.`);
  return fail("No private DNS zone linked to this virtual network covers this name, and public internet names aren't simulated.");
}

// ---- Custom DNS servers on a VNet ----
// Learn (virtual-networks-name-resolution-for-vms-and-role-instances, "Name resolution that uses
// your own DNS server"):
// - With custom DNS servers set, VMs get the non-functioning suffix reddog.microsoft.com instead
//   of internal.cloudapp.net, so bare hostnames no longer resolve through Azure.
// - DNS servers in a VNet can forward to Azure's recursive resolvers at 168.63.129.16.
// - NSGs and UDRs: queries to 168.63.129.16 skip them (only an outbound rule targeting the
//   AzurePlatformDNS tag blocks them; see platformDnsDecision in nsg.ts). Queries to a custom DNS
//   server are ordinary VM-to-VM traffic on UDP 53, so they go through the packet walk: NSGs on
//   both NICs/subnets, UDRs, NVAs and firewalls all apply. Learn's name-resolution page does say
//   NSGs are "firewalls for your DNS resolver endpoints" and to allow UDP/TCP 53 to them; its
//   sentence that port 53 "bypasses the NSGs" once custom DNS is set contradicts the NSG
//   overview, which exempts only the host virtual IPs (168.63.129.16, 169.254.169.254).
// - Without a client VM (the per-VNet view), reachability is only "same or directly peered VNet".
// - Changes reach a VM when it renews its DHCP lease (ipconfig /renew); the simulator applies
//   them at once.
// Learn (private-dns-privatednszone, "Private DNS zone resolution"): with a custom DNS server,
// private zones linked to the client's VNet aren't queried; a VM DNS server needs a (conditional)
// forwarder to 168.63.129.16, and then the zones linked to the DNS server's own VNet answer.

export const CUSTOM_DNS_SUFFIX = "reddog.microsoft.com";

/** The DNS servers a VNet hands out: its custom list, or Azure-provided DNS. */
export function vnetDnsServers(t: Topology, vnetId: string): string[] {
  const list = (t.vnets.find((v) => v.id === vnetId)?.dnsServers ?? []).map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [AZURE_DNS];
}

export const usesCustomDns = (t: Topology, vnetId: string) => (t.vnets.find((v) => v.id === vnetId)?.dnsServers ?? []).some((s) => s.trim());

/** The NIC's own DNS servers, if it doesn't inherit the VNet's. */
const nicServers = (vm: Vm) => (vm.nicDnsServers ?? []).map((s) => s.trim()).filter(Boolean);

/** Where a VM's DNS servers come from: its NIC (overrides), its VNet's custom list, or Azure-provided DNS. */
export function vmDnsSource(t: Topology, vm: Vm): "nic" | "vnet" | "azure" {
  if (nicServers(vm).length) return "nic";
  const vnetId = findSubnet(t, vm.subnetId)?.vnet.id;
  return vnetId && usesCustomDns(t, vnetId) ? "vnet" : "azure";
}

/**
 * The DNS servers a VM gets from DHCP. Learn (virtual-network-network-interface): a NIC's custom
 * DNS servers override the virtual network's; otherwise the NIC inherits the VNet's setting.
 */
export function vmDnsServers(t: Topology, vm: Vm): string[] {
  const own = nicServers(vm);
  if (own.length) return own;
  const vnetId = findSubnet(t, vm.subnetId)?.vnet.id;
  return vnetId ? vnetDnsServers(t, vnetId) : [AZURE_DNS];
}

/** The VM resolves through custom DNS servers (from its NIC or its VNet), so it gets the reddog suffix. */
export const vmUsesCustomDns = (t: Topology, vm: Vm) => vmDnsSource(t, vm) !== "azure";

/**
 * Something answering DNS at this IP (a VM with the DNS server role, or an Azure Firewall, whose
 * DNS proxy may be on or off), and whether the VNet can reach it (same or directly peered).
 */
export function dnsServerAt(t: Topology, fromVnetId: string, ip: string): { vm?: Vm; fw?: Firewall; inbound?: InboundAt; reachable: boolean } {
  const vm = t.vms.find((v) => v.privateIp === ip && v.dnsServer);
  const fw = vm ? undefined : firewallByPrivateIp(t, ip);
  const inbound = vm || fw ? undefined : inboundEndpointAt(t, ip);
  const subnetId = vm?.subnetId ?? fw?.subnetId ?? inbound?.endpoint.subnetId;
  if (!subnetId) return { reachable: false };
  const vnetId = findSubnet(t, subnetId)?.vnet.id;
  const reachable = vnetId === fromVnetId || peeredVnets(t, fromVnetId).some((v) => v.id === vnetId);
  return { vm, fw, inbound, reachable };
}

type InboundAt = { resolver: DnsResolver; endpoint: ResolverInboundEndpoint };

/** "dnspr-hub/in-01 (10.0.2.4)" */
const inboundLabel = (t: Topology, a: InboundAt) => `inbound endpoint ${a.resolver.name}/${a.endpoint.name} (${inboundEndpointIp(t, a.endpoint)})`;

/**
 * Learn (private-resolver-endpoints-rulesets): "Private DNS zones that are linked to the virtual
 * network where the inbound endpoint is provisioned are resolved by the inbound endpoint", and a
 * ruleset linked to that VNet processes the queries too. So it answers like Azure DNS from there.
 */
function resolveAtInbound(t: Topology, a: InboundAt, name: string, path: string[], depth: number): DnsAnswer {
  const vnetName = t.vnets.find((v) => v.id === a.resolver.vnetId)?.name ?? "?";
  path.push(`The ${inboundLabel(t, a)} answers like Azure DNS from ${vnetName}: zones and a forwarding ruleset linked to ${vnetName} apply.`);
  return resolveDns(t, a.resolver.vnetId, name, depth + 1, path);
}

/**
 * A query Azure DNS handles for a VNet that a linked forwarding ruleset matches: forwarded from the
 * outbound endpoint to the rule's DNS servers, first one first (Learn: the next is used only when the
 * first doesn't respond). Undefined when no ruleset is linked or no enabled rule matches.
 * Reachability from the outbound endpoint is the VNet-level check (same or directly peered VNet):
 * the outbound endpoint has no IP of its own to walk packets from.
 */
function forwardByRuleset(t: Topology, vnetId: string, name: string, depth: number, path: string[]): DnsAnswer | undefined {
  const linked = rulesetForVnet(t, vnetId);
  const rule = linked && matchForwardingRule(linked.ruleset, name);
  if (!linked || !rule) return undefined;
  const fail = (reason: string): DnsAnswer => ({ name, ok: false, addresses: [], cnames: [], source: "none", reason });
  const vnetName = t.vnets.find((v) => v.id === vnetId)?.name ?? "?";
  const what = `rule ${rule.name} (${rule.domainName.trim()}) in forwarding ruleset ${linked.ruleset.name}, linked to ${vnetName}`;
  const ob = linked.ruleset.outboundEndpointIds.map((id) => outboundEndpointById(t, id)).find((x) => !!x);
  if (!ob) return fail(`${name} matches ${what}, but the ruleset has no outbound endpoint to forward through (SERVFAIL).`);
  path.push(`Azure DNS matched ${what} and forwarded it from outbound endpoint ${ob.resolver.name}/${ob.endpoint.name}.`);
  if (depth > 8) return fail("The query keeps being forwarded back to the same ruleset: a DNS resolution loop (SERVFAIL). Don't link a ruleset to the VNet of an inbound endpoint it forwards to.");
  const obVnet = ob.resolver.vnetId;
  for (const tg of rule.targetDnsServers) {
    const ip = tg.ipAddress.trim();
    const port = tg.port ?? 53;
    if (port !== 53) { path.push(`${ip}:${port} didn't answer: the simulated DNS servers only listen on port 53.`); continue; }
    const at = dnsServerAt(t, obVnet, ip);
    if (at.inbound && at.reachable) {
      path.push(`The outbound endpoint sent it to the ${inboundLabel(t, at.inbound)}.`);
      return resolveAtInbound(t, at.inbound, name, path, depth + 1);
    }
    if (at.vm && at.reachable) {
      path.push(`The outbound endpoint sent it to ${at.vm.name} (${ip}).`);
      return serverResolve(t, at.vm, name, path, depth + 1);
    }
    if (at.fw && at.reachable && !proxyOffReason(t, at.fw)) {
      path.push(`The outbound endpoint sent it to ${at.fw.name} (${ip}), the firewall's DNS proxy.`);
      return resolveForFirewall(t, at.fw, name, path, depth + 1);
    }
    const target = at.vm?.name ?? at.fw?.name ?? (at.inbound ? `${at.inbound.resolver.name}/${at.inbound.endpoint.name}` : undefined);
    const why = !target ? "no simulated DNS server has that address (on-premises servers aren't simulated)."
      : at.fw && at.reachable ? proxyOffReason(t, at.fw)!
      : `${target} isn't in the outbound endpoint's virtual network or one directly peered with it.`;
    path.push(`${ip} didn't answer: ${why}`);
  }
  return fail(`None of the destinations of ${what} answered (SERVFAIL).`);
}

/** Why a firewall at a DNS address won't answer, if its DNS proxy is off. */
export function proxyOffReason(t: Topology, fw: Firewall): string | undefined {
  const d = firewallDns(t, fw);
  if (d.proxy) return undefined;
  return `${fw.name} is an Azure Firewall with DNS proxy off${d.policy ? ` (policy ${d.policy.name})` : " (no firewall policy)"}, so nothing listens on port 53. Turn on DNS proxy in the policy's DNS settings.`;
}

/**
 * Can `from` reach a DNS server at `ip` on UDP 53? With a source VM it's a real packet walk
 * (NSGs, UDRs, appliances); otherwise the VNet-level check above.
 */
function reachDns(t: Topology, fromVnetId: string, ip: string, from?: Vm): { vm?: Vm; fw?: Firewall; inbound?: InboundAt; ok: boolean; why?: string; trace?: Trace } {
  const at = dnsServerAt(t, fromVnetId, ip);
  const target = at.vm ?? at.fw ?? (at.inbound ? { name: `${at.inbound.resolver.name}/${at.inbound.endpoint.name}` } : undefined);
  if (!target) return { ok: false, why: "no simulated DNS server has that address." };
  const off = at.fw ? proxyOffReason(t, at.fw) : undefined;
  if (!from) {
    if (!at.reachable) return { ...at, ok: false, why: `${target.name} isn't in this VNet or a directly peered one.` };
    return off ? { ...at, ok: false, why: off } : { ...at, ok: true };
  }
  if (from.id === at.vm?.id) return { vm: at.vm, ok: true };
  const trace = walk(t, { sourceVmId: from.id, destinationIp: ip, protocol: "Udp", port: 53 });
  return trace.ok ? { ...at, ok: true, trace } : { ...at, ok: false, why: off ?? `UDP 53 from ${from.name} to ${target.name}: ${trace.summary}`, trace };
}

/** Why a VM can't use Azure DNS, if an NSG rule targeting AzurePlatformDNS blocks it. */
function platformDnsBlock(t: Topology, vm: Vm | undefined): string | undefined {
  const d = vm ? platformDnsDecision(t, vm) : undefined;
  return d ? `${d.nsgName} rule ${d.rule.name} (priority ${d.rule.priority}) denies outbound traffic to AzurePlatformDNS, so ${vm!.name} can't reach 168.63.129.16.` : undefined;
}

export interface ClientDnsAnswer extends DnsAnswer {
  /** The DNS server that answered (or the first one tried, when none answered). */
  server: string;
  /** No server answered: every configured server timed out. */
  timedOut?: boolean;
  /** How the query travelled, in plain words: "dns01 forwarded to 168.63.129.16 (from hub)". */
  path: string[];
  /** The packet walk from the client to the custom DNS server that answered or failed last. */
  trace?: Trace;
}

const nameNorm = (n: string) => n.trim().toLowerCase().replace(/\.$/, "");
const under = (name: string, domain: string) => name === domain || name.endsWith(`.${domain}`);

/** What a DNS server VM answers for a name: conditional forwarders, then forwarders, then root hints. */
function serverResolve(t: Topology, server: Vm, name: string, path: string[], depth: number): DnsAnswer {
  const fail = (reason: string): DnsAnswer => ({ name, ok: false, addresses: [], cnames: [], source: "none", reason });
  if (depth > 6) return fail("Too many forwarding steps between DNS servers (a forwarding loop?).");
  const vnetId = findSubnet(t, server.subnetId)?.vnet.id ?? "";
  const vnetName = t.vnets.find((v) => v.id === vnetId)?.name ?? "?";
  const role = server.dnsServer ?? {};
  const cond = (role.conditionalForwarders ?? [])
    .filter((c) => c.domain.trim() && under(name, nameNorm(c.domain)))
    .sort((a, b) => nameNorm(b.domain).length - nameNorm(a.domain).length)[0];
  const targets = (cond ? cond.servers : role.forwarders ?? []).map((s) => s.trim()).filter(Boolean);
  const rule = cond ? `conditional forwarder for ${nameNorm(cond.domain)}` : "forwarder";

  if (targets.length) {
    for (const ip of targets) {
      if (ip === AZURE_DNS) {
        const blocked = platformDnsBlock(t, server);
        if (blocked) { path.push(`${server.name}'s ${rule} 168.63.129.16 timed out: ${blocked}`); continue; }
        path.push(`${server.name} sent it to 168.63.129.16 (${rule}), which answers for ${vnetName}: zones linked to ${vnetName} apply.`);
        return resolveDns(t, vnetId, name, depth + 1, path);
      }
      const next = reachDns(t, vnetId, ip, server);
      if (next.inbound && next.ok) {
        path.push(`${server.name} sent it to the ${inboundLabel(t, next.inbound)} (${rule}).`);
        return resolveAtInbound(t, next.inbound, name, path, depth);
      }
      if (next.fw && next.ok) {
        path.push(`${server.name} sent it to ${next.fw.name} (${ip}), the firewall's DNS proxy (${rule}).`);
        return resolveForFirewall(t, next.fw, name, path, depth + 1);
      }
      if (next.vm && next.ok) {
        path.push(`${server.name} sent it to ${next.vm.name} (${ip}) (${rule}).`);
        return serverResolve(t, next.vm, name, path, depth + 1);
      }
      path.push(`${server.name}'s ${rule} ${ip} didn't answer: ${next.why}`);
    }
    return fail(`${server.name} couldn't reach any server for its ${rule} (SERVFAIL).`);
  }

  // Root hints: the server resolves on the internet, where only public names exist.
  const hints = `${server.name} has no forwarder for this name, so it resolved it from the internet (root hints).`;
  if (path[path.length - 1] !== hints) path.push(hints);
  const pub = publicDns(t, name);
  if (pub?.type === "CNAME") {
    // A recursive server chases the CNAME itself, so its forwarders apply to the target too.
    const next = serverResolve(t, server, pub.target, path, depth + 1);
    return { ...next, name, cnames: [[name, pub.target], ...next.cnames] };
  }
  if (pub?.type === "A") {
    const note = name.includes(".privatelink.")
      ? `Public DNS answered with the public endpoint: ${server.name} doesn't forward this name to 168.63.129.16, so no private DNS zone was asked.`
      : undefined;
    return { name, ok: true, addresses: [pub.ip], cnames: [], source: "public", note };
  }
  if (name.endsWith(`.${AZURE_SUFFIX}`) || name.endsWith(`.${CUSTOM_DNS_SUFFIX}`)) return fail(`${name} only exists inside Azure; ${server.name} would need to forward it to 168.63.129.16.`);
  return fail(`${server.name} looked ${name} up on the internet and it doesn't exist there; private names need a forwarder to 168.63.129.16 (with the zone linked to ${vnetName}).`);
}

/**
 * Resolve a name as a VM in this VNet does: through the VNet's DNS servers in order (a server that
 * times out makes the client try the next), or through Azure-provided DNS when none are set.
 */
export function resolveForVnet(t: Topology, vnetId: string, query: string): ClientDnsAnswer {
  return resolveWith(t, vnetId, vnetDnsServers(t, vnetId), usesCustomDns(t, vnetId), query);
}

function resolveWith(t: Topology, vnetId: string, servers: string[], custom: boolean, query: string, client?: Vm): ClientDnsAnswer {
  let name = nameNorm(query);
  const path: string[] = [];
  // The guest appends its DNS suffix to a bare hostname.
  if (custom && name && !name.includes(".")) name = `${name}.${CUSTOM_DNS_SUFFIX}`;
  let trace: Trace | undefined;
  for (const ip of servers) {
    if (ip === AZURE_DNS) {
      const blocked = platformDnsBlock(t, client);
      if (blocked) { path.push(`168.63.129.16 didn't answer: ${blocked}`); continue; }
      const a = resolveDns(t, vnetId, name, 0, path);
      if (custom && !a.ok && a.name.endsWith(`.${CUSTOM_DNS_SUFFIX}`)) a.reason = `With custom DNS servers set, Azure gives VMs the placeholder suffix ${CUSTOM_DNS_SUFFIX}, so bare hostnames don't resolve. Use a full name.`;
      return { ...a, server: ip, path };
    }
    const at = reachDns(t, vnetId, ip, client);
    trace = at.trace ?? trace;
    if (at.fw && at.ok) {
      path.push(`Asked ${at.fw.name} (${ip}), the firewall's DNS proxy.`);
      const a = resolveForFirewall(t, at.fw, name, path, 0);
      if (!a.ok && name.endsWith(`.${CUSTOM_DNS_SUFFIX}`)) a.reason = `With custom DNS servers set, Azure gives VMs the placeholder suffix ${CUSTOM_DNS_SUFFIX}, so the bare hostname became ${name}. Use a full name.`;
      return { ...a, server: ip, path, trace };
    }
    if (at.inbound && at.ok) {
      path.push(`Asked the ${inboundLabel(t, at.inbound)}.`);
      const a = resolveAtInbound(t, at.inbound, name, path, 0);
      if (!a.ok && name.endsWith(`.${CUSTOM_DNS_SUFFIX}`)) a.reason = `With custom DNS servers set, Azure gives VMs the placeholder suffix ${CUSTOM_DNS_SUFFIX}, so the bare hostname became ${name}. Use a full name.`;
      return { ...a, server: ip, path, trace };
    }
    if (!at.vm || !at.ok) {
      path.push(`${ip} didn't answer: ${at.why}`);
      continue;
    }
    path.push(`Asked ${at.vm.name} (${ip}).`);
    const a = serverResolve(t, at.vm, name, path, 0);
    if (!a.ok && name.endsWith(`.${CUSTOM_DNS_SUFFIX}`)) a.reason = `With custom DNS servers set, Azure gives VMs the placeholder suffix ${CUSTOM_DNS_SUFFIX}, so the bare hostname became ${name}. Use a full name the DNS server knows.`;
    return { ...a, server: ip, path, trace };
  }
  return { name, ok: false, addresses: [], cnames: [], source: "none", server: servers[0], timedOut: true, path, trace, reason: `None of the DNS servers (${servers.join(", ")}) answered.` };
}

/** Resolve a name as this VM does when asked to use one server (nslookup <name> <server>). */
export function resolveForVmVia(t: Topology, vm: Vm, query: string, server: string): ClientDnsAnswer | undefined {
  const vnetId = findSubnet(t, vm.subnetId)?.vnet.id;
  return vnetId ? resolveWith(t, vnetId, [server], vmUsesCustomDns(t, vm), query, vm) : undefined;
}

/** Resolve a name as this VM does: through its NIC's DNS servers if set, else its VNet's. */
export function resolveForVm(t: Topology, vm: Vm, query: string): ClientDnsAnswer | undefined {
  const vnetId = findSubnet(t, vm.subnetId)?.vnet.id;
  return vnetId ? resolveWith(t, vnetId, vmDnsServers(t, vm), vmUsesCustomDns(t, vm), query, vm) : undefined;
}

// ---- Azure Firewall DNS proxy ----
// Learn (azure-firewall dns-settings):
// - With DNS proxy on, "the firewall listens on port 53 and forwards DNS requests to the configured
//   DNS servers"; clients use it by setting the firewall's private IP as their VNet's DNS server.
// - "By default, Azure Firewall uses Azure DNS". With several custom servers "the server used is
//   chosen randomly"; unhealthy servers are health-checked, and "If all DNS servers are
//   unavailable, there's no fallback to another DNS server". The simulator uses the first server
//   that answers.
// - Private DNS zones linked to the firewall's VNet resolve for the firewall itself; queries the
//   proxy forwards are answered by the upstream server, so with Azure DNS upstream it's the zones
//   linked to the firewall's VNet that apply (the proxy doesn't merge in the client VNet's links).
// - Caching (positive up to 1 hour, negative up to 30 minutes) isn't simulated: answers are live.

/** Resolve a name as an Azure Firewall does: for its own FQDN rules, and for clients of its DNS proxy. */
export function resolveForFirewall(t: Topology, fw: Firewall, query: string, path: string[] = [], depth = 0): DnsAnswer {
  const name = nameNorm(query);
  const fail = (reason: string): DnsAnswer => ({ name, ok: false, addresses: [], cnames: [], source: "none", reason });
  if (depth > 6) return fail("Too many forwarding steps between DNS servers (a forwarding loop?).");
  const vnetId = findSubnet(t, fw.subnetId)?.vnet.id ?? "";
  const vnetName = t.vnets.find((v) => v.id === vnetId)?.name ?? "?";
  const { servers } = firewallDns(t, fw);
  for (const ip of servers) {
    if (ip === AZURE_DNS) {
      // AzureFirewallSubnet can't have an NSG, so nothing blocks the firewall's own platform DNS.
      path.push(`${fw.name} forwarded it to Azure DNS (168.63.129.16), which answers for ${vnetName}: zones linked to ${vnetName} apply.`);
      return resolveDns(t, vnetId, name, depth + 1, path);
    }
    const at = dnsServerAt(t, vnetId, ip);
    if (at.inbound && at.reachable) {
      path.push(`${fw.name} forwarded it to the ${inboundLabel(t, at.inbound)}, a DNS server in the firewall's custom DNS list.`);
      return resolveAtInbound(t, at.inbound, name, path, depth);
    }
    if (at.fw?.id === fw.id) { path.push(`${fw.name}'s DNS server ${ip} is the firewall itself, so the query goes nowhere.`); continue; }
    if (at.vm && at.reachable) {
      path.push(`${fw.name} forwarded it to ${at.vm.name} (${ip}), a DNS server in the firewall's custom DNS list.`);
      return serverResolve(t, at.vm, name, path, depth + 1);
    }
    if (at.fw && at.reachable && !proxyOffReason(t, at.fw)) {
      path.push(`${fw.name} forwarded it to ${at.fw.name} (${ip}), another firewall's DNS proxy.`);
      return resolveForFirewall(t, at.fw, name, path, depth + 1);
    }
    const why = at.fw ? proxyOffReason(t, at.fw) ?? `${at.fw.name} isn't in ${vnetName} or a directly peered virtual network.`
      : at.vm ? `${at.vm.name} isn't in ${vnetName} or a directly peered virtual network.` : "no simulated DNS server has that address.";
    path.push(`${fw.name}'s DNS server ${ip} didn't answer: ${why}`);
  }
  return fail(`None of ${fw.name}'s DNS servers (${servers.join(", ")}) answered, and Azure Firewall doesn't fall back to another DNS server.`);
}
