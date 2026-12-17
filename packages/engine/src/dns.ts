// Name resolution as a VM sees it through Azure-provided DNS (168.63.129.16).
//
// Learn (private-dns-privatednszone, "Resolution"): with the default DNS settings a VNet
// queries the private DNS zones linked to it first, then Azure-provided DNS.
// Learn (troubleshoot-private-dns-zone-override-nxdomain): a linked zone is authoritative for
// its namespace, so a name in it with no record returns NXDOMAIN instead of a public answer.
// Learn (virtual-networks-name-resolution-for-vms-and-role-instances): Azure-provided names
// (<vm>.internal.cloudapp.net, or the bare hostname) resolve only inside the same VNet.
// Zone links belong to one VNet: peering does not share them.

import { findSubnet } from "./model";
import { blobHost, privateEndpoints, publicDns, storageAccounts, storagePublicIp } from "./privatelink";
import type { DnsRecordSet, PrivateDnsZone, Topology } from "./types";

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
export function resolveDns(t: Topology, vnetId: string, query: string, depth = 0): DnsAnswer {
  const name = norm(query);
  const fail = (reason: string, extra: Partial<DnsAnswer> = {}): DnsAnswer => ({ name, ok: false, addresses: [], cnames: [], source: "none", reason, ...extra });
  if (!name) return fail("No name given.");
  if (depth > 8) return fail("Too many CNAME steps (a CNAME loop?).");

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
      const next = resolveDns(t, vnetId, c.values[0], depth + 1);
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

  const unlinked = dnsZones(t).find((z) => name === norm(z.name) || name.endsWith(`.${norm(z.name)}`));
  // Not covered by a linked zone: Azure-provided DNS asks public DNS.
  const pub = publicDns(t, name);
  if (pub?.type === "CNAME") {
    const next = resolveDns(t, vnetId, pub.target, depth + 1);
    return { ...next, name, cnames: [[name, pub.target], ...next.cnames] };
  }
  if (pub?.type === "A") {
    const note = unlinked
      ? `Answered by public DNS with the public endpoint: private DNS zone ${unlinked.name} exists but isn't linked to this virtual network.`
      : name.includes(".privatelink.")
        ? "Answered by public DNS with the public endpoint: no privatelink private DNS zone is linked to this virtual network."
        : `Answered by public DNS: ${pub.account.name} has no private endpoint, so this is its public endpoint.`;
    return { name, ok: true, addresses: [pub.ip], cnames: [], source: "public", note };
  }
  if (unlinked) return fail(`Private DNS zone ${unlinked.name} has this name but isn't linked to this virtual network. Add a virtual network link to the zone.`);
  return fail("No private DNS zone linked to this virtual network covers this name, and public internet names aren't simulated.");
}
