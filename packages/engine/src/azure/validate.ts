// Configuration checks: the deployment errors Azure would raise, plus warnings for
// designs that deploy but probably don't behave as intended.

import { loadBalancerIssues } from "./loadBalancer";
import { natGatewayIssues } from "./natGateway";
import { resolverIssues } from "./resolver";
import { routeServerIssues } from "./routeServer";
import { vpnGatewayIssues } from "./vpnGateway";
import { expressRouteIssues } from "./expressRoute";
import { frontDoorIssues } from "./frontDoor";
import { appGatewayIssues } from "./appGateway";
import { wafIssues } from "./waf";
import { cidrContains, cidrsOverlap, intToIp, parseCidr } from "../shared/ip";
import { FIREWALL_MAX_DNS_SERVERS, firewalls, isPrivateIp, policies } from "./firewall";
import { AZURE_DNS, dnsServerAt, dnsZones, isPrivateLinkZone, proxyOffReason, RESERVED_ZONE_NAMES } from "./dns";
import { findSubnet, link } from "./model";
import { BLOB_PRIVATELINK_ZONE, privateEndpoints, storageAccounts } from "./privatelink";
import type { Topology } from "./types";
import { directoryIssues, placementIssues } from "./identity";
import { governanceIssues } from "./governance";
import { policyIssues } from "./policy";
import { directoryRoleIssues } from "./entraRoles";
import { deviceIssues } from "./devices";
import { caIssues } from "./conditionalAccess";

export interface Issue {
  severity: "error" | "warning";
  resource: string;
  message: string;
}

/** Minimum sizes for Azure's named subnets. */
export const SPECIAL_SUBNETS: Record<string, number> = {
  AzureFirewallSubnet: 26,
  AzureFirewallManagementSubnet: 26,
  AzureBastionSubnet: 26,
  RouteServerSubnet: 26,
  GatewaySubnet: 29,
};

const CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isCidr(s: string): boolean {
  const m = CIDR_RE.exec(s.trim());
  return !!m && m.slice(1, 5).every((o) => Number(o) <= 255) && Number(m[5]) <= 32;
}

export function isIp(s: string): boolean {
  const m = IP_RE.exec(s.trim());
  return !!m && m.slice(1, 5).every((o) => Number(o) <= 255);
}

/** Azure requires the prefix to be the network address, e.g. 10.0.1.0/24, not 10.0.1.5/24. */
function isAligned(c: string): boolean {
  const [ip] = c.split("/");
  return parseCidr(c).network === parseCidr(`${ip}/32`).network;
}

function duplicates(names: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const n of names) {
    const k = n.toLowerCase();
    if (seen.has(k)) dup.add(n);
    seen.add(k);
  }
  return [...dup];
}

export function validate(t: Topology): Issue[] {
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });

  // Malformed address ranges stop everything else: report them and return before any maths runs.
  const bad: Issue[] = [];
  const checkCidr = (resource: string, c: string) => {
    if (!isCidr(c)) bad.push({ severity: "error", resource, message: `${c || "(empty)"} isn't a valid address range like 10.0.0.0/16.` });
    else if (!isAligned(c)) bad.push({ severity: "error", resource, message: `${c} isn't a valid network address; use ${intToIp(parseCidr(c).network)}/${c.split("/")[1]}.` });
  };
  for (const v of t.vnets) {
    if (!v.addressSpaces.length) bad.push({ severity: "error", resource: v.name, message: "A virtual network needs at least one address space." });
    v.addressSpaces.forEach((a) => checkCidr(v.name, a));
    v.subnets.forEach((s) => checkCidr(`${v.name}/${s.name}`, s.prefix));
  }
  for (const rt of t.routeTables) {
    rt.routes.forEach((r) => {
      checkCidr(`${rt.name}/${r.name}`, r.prefix);
      if (r.nextHopIp && !isIp(r.nextHopIp)) bad.push({ severity: "error", resource: `${rt.name}/${r.name}`, message: `${r.nextHopIp} isn't a valid IP address.` });
    });
  }
  for (const v of t.vnets) {
    (v.dnsServers ?? []).forEach((d) => { if (!isIp(d)) bad.push({ severity: "error", resource: v.name, message: `DNS server ${d || "(empty)"} isn't a valid IP address.` }); });
  }
  for (const vm of t.vms) {
    (vm.nicDnsServers ?? []).forEach((d) => { if (!isIp(d)) bad.push({ severity: "error", resource: vm.name, message: `NIC DNS server ${d || "(empty)"} isn't a valid IP address.` }); });
    if (vm.privateIp && !isIp(vm.privateIp)) bad.push({ severity: "error", resource: vm.name, message: `${vm.privateIp} isn't a valid IP address.` });
    const role = vm.dnsServer;
    (role?.forwarders ?? []).forEach((d) => { if (!isIp(d)) bad.push({ severity: "error", resource: vm.name, message: `Forwarder ${d || "(empty)"} isn't a valid IP address.` }); });
    for (const c of role?.conditionalForwarders ?? []) {
      const domain = c.domain.trim().toLowerCase().replace(/\.$/, "");
      if (!domain || !domain.split(".").every((l) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l))) bad.push({ severity: "error", resource: vm.name, message: `${c.domain || "(empty)"} isn't a valid domain name for a conditional forwarder.` });
      if (!c.servers.length) bad.push({ severity: "error", resource: vm.name, message: `The conditional forwarder for ${c.domain} needs at least one server.` });
      c.servers.forEach((d) => { if (!isIp(d)) bad.push({ severity: "error", resource: vm.name, message: `Conditional forwarder server ${d || "(empty)"} isn't a valid IP address.` }); });
    }
  }
  for (const pe of privateEndpoints(t)) {
    if (pe.privateIp && !isIp(pe.privateIp)) bad.push({ severity: "error", resource: pe.name, message: `${pe.privateIp} isn't a valid IP address.` });
  }
  for (const lb of t.loadBalancers ?? []) {
    for (const f of lb.frontends) if (f.privateIp && !isIp(f.privateIp)) bad.push({ severity: "error", resource: `${lb.name}/${f.name}`, message: `${f.privateIp} isn't a valid IP address.` });
  }
  if (bad.length) return bad;

  const named = (kind: string, names: string[]) => duplicates(names).forEach((n) => err(n, `Another ${kind} is already called ${n}.`));
  named("virtual network", t.vnets.map((v) => v.name));
  named("network security group", t.nsgs.map((n) => n.name));
  named("route table", t.routeTables.map((r) => r.name));
  named("virtual machine", t.vms.map((v) => v.name));
  for (const v of t.vnets) duplicates(v.subnets.map((s) => s.name)).forEach((n) => err(`${v.name}/${n}`, `${v.name} already has a subnet called ${n}.`));
  for (const v of t.vnets) duplicates(t.peerings.filter((p) => p.localVnetId === v.id).map((p) => p.name)).forEach((n) => err(`${v.name}/${n}`, `${v.name} already has a peering called ${n}.`));
  for (const v of t.vnets) {
    const remotes = t.peerings.filter((p) => p.localVnetId === v.id).map((p) => p.remoteVnetId);
    if (new Set(remotes).size !== remotes.length) err(v.name, `${v.name} can only have one peering to each virtual network.`);
  }
  for (const rt of t.routeTables) duplicates(rt.routes.map((r) => r.name)).forEach((n) => err(`${rt.name}/${n}`, `${rt.name} already has a route called ${n}.`));
  for (const rt of t.routeTables) duplicates(rt.routes.map((r) => r.prefix)).forEach((p) => err(rt.name, `${rt.name} has two routes for ${p}; each prefix can appear once.`));
  for (const n of t.nsgs) duplicates(n.rules.map((r) => `${r.direction}:${r.name}`)).forEach((k) => err(`${n.name}/${k.split(":")[1]}`, `${n.name} already has a rule called ${k.split(":")[1]}.`));

  for (const vnet of t.vnets) {
    vnet.addressSpaces.forEach((a, i) => {
      vnet.addressSpaces.slice(i + 1).forEach((b) => {
        if (cidrsOverlap(a, b)) err(vnet.name, `Address spaces ${a} and ${b} overlap.`);
      });
    });
    vnet.subnets.forEach((s, i) => {
      if (!vnet.addressSpaces.some((space) => {
        const sp = parseCidr(space);
        const sb = parseCidr(s.prefix);
        return sb.prefix >= sp.prefix && cidrContains(space, s.prefix.split("/")[0]);
      })) err(`${vnet.name}/${s.name}`, `Subnet ${s.prefix} is outside the VNet's address space.`);
      const min = SPECIAL_SUBNETS[s.name];
      if (min !== undefined && parseCidr(s.prefix).prefix > min) err(`${vnet.name}/${s.name}`, `${s.name} must be /${min} or larger.`);
      if (parseCidr(s.prefix).prefix > 29) err(`${vnet.name}/${s.name}`, "Subnets must be /29 or larger.");
      if (s.name === "GatewaySubnet" && s.nsgId) err(`${vnet.name}/${s.name}`, "NSGs aren't supported on GatewaySubnet.");
      vnet.subnets.slice(i + 1).forEach((o) => {
        if (cidrsOverlap(s.prefix, o.prefix)) err(vnet.name, `Subnets ${s.name} and ${o.name} overlap.`);
      });
    });
  }

  for (const p of t.peerings) {
    const a = t.vnets.find((v) => v.id === p.localVnetId);
    const b = t.vnets.find((v) => v.id === p.remoteVnetId);
    if (!a || !b) { err(p.name, "Peering refers to a VNet that doesn't exist."); continue; }
    if (a.addressSpaces.some((x) => b.addressSpaces.some((y) => cidrsOverlap(x, y)))) err(p.name, `${a.name} and ${b.name} have overlapping address spaces, so they can't be peered.`);
    if (!link(t, b.id, a.id)) warn(p.name, `Only one side exists: add the link from ${b.name} back to ${a.name} or the peering stays Initiated.`);
  }

  for (const nsg of t.nsgs) {
    const seen = new Set<string>();
    for (const r of nsg.rules) {
      if (r.priority < 100 || r.priority > 4096) err(`${nsg.name}/${r.name}`, "Priority must be between 100 and 4096.");
      const key = `${r.direction}:${r.priority}`;
      if (seen.has(key)) err(`${nsg.name}/${r.name}`, `Another ${r.direction.toLowerCase()} rule already uses priority ${r.priority}.`);
      seen.add(key);
      // Learn (service-tags-overview): AzurePlatformDNS is an outbound tag for the destination.
      const usesDnsTag = (f: string) => f.split(",").some((x) => x.trim() === "AzurePlatformDNS");
      if (usesDnsTag(r.source) || (r.direction === "Inbound" && usesDnsTag(r.destination))) warn(`${nsg.name}/${r.name}`, "AzurePlatformDNS only works as the destination of an outbound rule (it stands for Azure DNS, 168.63.129.16).");
    }
  }

  for (const rt of t.routeTables) {
    for (const r of rt.routes) {
      if (r.nextHopType === "VirtualAppliance" && !r.nextHopIp) err(`${rt.name}/${r.name}`, "VirtualAppliance routes need a next-hop IP.");
      if (r.nextHopType !== "VirtualAppliance" && r.nextHopIp) err(`${rt.name}/${r.name}`, "Only VirtualAppliance routes take a next-hop IP.");
    }
  }

  const ips = new Map<string, string>();
  for (const vm of t.vms) {
    const loc = findSubnet(t, vm.subnetId);
    if (!loc) { err(vm.name, "The VM's subnet doesn't exist."); continue; }
    if (SPECIAL_SUBNETS[loc.subnet.name] !== undefined) err(vm.name, `VMs can't be placed in ${loc.subnet.name}.`);
    if (!vm.privateIp) { err(vm.name, `Subnet ${loc.subnet.name} has no free addresses left.`); continue; }
    if (!cidrContains(loc.subnet.prefix, vm.privateIp)) err(vm.name, `${vm.privateIp} is outside subnet ${loc.subnet.prefix}.`);
    const net = parseCidr(loc.subnet.prefix);
    const offset = parseCidr(`${vm.privateIp}/32`).network - net.network;
    if (offset < 4 || offset === net.size - 1) err(vm.name, `${vm.privateIp} is one of the 5 addresses Azure reserves in each subnet.`);
    const other = ips.get(vm.privateIp);
    if (other) err(vm.name, `${vm.privateIp} is already used by ${other}.`);
    ips.set(vm.privateIp, vm.name);
  }

  // ---- Storage accounts and private endpoints ----
  // Learn (storage-account-overview, "Storage account name"): 3-24 characters, lowercase letters and
  // numbers only, unique across Azure (here: across the lab).
  named("storage account", storageAccounts(t).map((s) => s.name));
  for (const sa of storageAccounts(t)) {
    if (!/^[a-z0-9]{3,24}$/.test(sa.name)) err(sa.name || "(storage account)", "Storage account names must be 3 to 24 characters, lowercase letters and numbers only.");
  }
  named("private endpoint", privateEndpoints(t).map((p) => p.name));
  const zoneRegs = new Map<string, string>();
  for (const pe of privateEndpoints(t)) {
    const loc = findSubnet(t, pe.subnetId);
    if (!loc) { err(pe.name, "The private endpoint's subnet doesn't exist."); continue; }
    // GatewaySubnet, AzureFirewallSubnet, AzureBastionSubnet and RouteServerSubnet are dedicated to their service.
    if (SPECIAL_SUBNETS[loc.subnet.name] !== undefined) err(pe.name, `Private endpoints can't be placed in ${loc.subnet.name}; it's reserved for its service.`);
    const sa = storageAccounts(t).find((s) => s.id === pe.storageAccountId);
    if (!sa) err(pe.name, "The private endpoint's storage account doesn't exist.");
    if (!pe.privateIp) { err(pe.name, `Subnet ${loc.subnet.name} has no free addresses left.`); continue; }
    if (!cidrContains(loc.subnet.prefix, pe.privateIp)) err(pe.name, `${pe.privateIp} is outside subnet ${loc.subnet.prefix}.`);
    const net = parseCidr(loc.subnet.prefix);
    const offset = parseCidr(`${pe.privateIp}/32`).network - net.network;
    if (offset < 4 || offset === net.size - 1) err(pe.name, `${pe.privateIp} is one of the 5 addresses Azure reserves in each subnet.`);
    const other = ips.get(pe.privateIp);
    if (other) err(pe.name, `${pe.privateIp} is already used by ${other}.`);
    ips.set(pe.privateIp, pe.name);
    const ids = pe.privateDnsZoneIds ?? [];
    if (new Set(ids).size !== ids.length) err(pe.name, "A DNS zone group can list each private DNS zone once.");
    for (const zid of ids) {
      const z = dnsZones(t).find((x) => x.id === zid);
      if (!z) { err(pe.name, "The DNS zone group refers to a private DNS zone that doesn't exist."); continue; }
      // Learn (private-endpoint-dns): the blob sub-resource's zone is privatelink.blob.core.windows.net.
      if (z.name.toLowerCase() !== BLOB_PRIVATELINK_ZONE) warn(pe.name, `Blob private endpoints are found through ${BLOB_PRIVATELINK_ZONE}; a record in ${z.name} won't be used by the storage account's CNAME.`);
      if (sa) {
        const key = `${zid}:${sa.id}`;
        const first = zoneRegs.get(key);
        if (first) warn(pe.name, `${first} also registers ${sa.name} in ${z.name}. Both want the same A record; PacketWalk keeps ${first}'s address, so check which endpoint clients should reach.`);
        else zoneRegs.set(key, pe.name);
      }
    }
  }

  // ---- Azure Firewall ----
  named("firewall", firewalls(t).map((f) => f.name));
  named("firewall policy", policies(t).map((p) => p.name));
  const publicIps = new Map<string, string>();
  const fwSubnets = new Set<string>();
  for (const fw of firewalls(t)) {
    const loc = findSubnet(t, fw.subnetId);
    if (!loc) { err(fw.name, "The firewall's subnet doesn't exist."); continue; }
    if (loc.subnet.name !== "AzureFirewallSubnet") err(fw.name, "Azure Firewall must be deployed into a subnet named AzureFirewallSubnet.");
    if (fwSubnets.has(fw.subnetId)) err(fw.name, `${loc.vnet.name} already has a firewall; each AzureFirewallSubnet holds one.`);
    fwSubnets.add(fw.subnetId);
    if (!isIp(fw.publicIp)) err(fw.name, `${fw.publicIp || "(empty)"} isn't a valid public IP address.`);
    else if (isPrivateIp(fw.publicIp)) err(fw.name, `${fw.publicIp} is a private address; a public IP is needed.`);
    const other = publicIps.get(fw.publicIp);
    if (other) err(fw.name, `Public IP ${fw.publicIp} is already used by ${other}.`);
    publicIps.set(fw.publicIp, fw.name);
    if (fw.policyId && !policies(t).some((p) => p.id === fw.policyId)) err(fw.name, "The firewall's policy doesn't exist.");
    if (!fw.policyId) warn(fw.name, "No firewall policy: everything is denied.");
  }
  for (const v of t.vnets) {
    for (const s of v.subnets.filter((x) => x.name === "AzureFirewallSubnet")) {
      // Learn (Azure Firewall FAQ): subnet NSGs aren't required on AzureFirewallSubnet and are disabled.
      if (s.nsgId) err(`${v.name}/${s.name}`, "NSGs can't be associated with AzureFirewallSubnet.");
      // Learn (Azure Firewall tutorials): the firewall must have direct internet connectivity,
      // so a 0.0.0.0/0 UDR on its subnet must use next hop Internet.
      const rt = s.routeTableId ? t.routeTables.find((r) => r.id === s.routeTableId) : undefined;
      const def = rt?.routes.find((r) => r.prefix === "0.0.0.0/0");
      if (def && def.nextHopType !== "Internet") err(`${v.name}/${s.name}`, "Azure Firewall needs direct internet access: a 0.0.0.0/0 route on AzureFirewallSubnet must have next hop Internet.");
    }
  }
  const FQDN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;
  for (const p of policies(t)) {
    // Learn (azure-firewall dns-settings): up to 15 custom DNS servers; a custom DNS server must
    // not be an address in AzureFirewallSubnet. Learn (fqdn-filtering-network-rules): "To use FQDNs
    // in your network rules, you must enable DNS Proxy"; wildcards aren't supported "by design".
    const dnsList = (p.dnsSettings?.servers ?? []).map((x) => x.trim());
    if (dnsList.length > FIREWALL_MAX_DNS_SERVERS) err(p.name, `A firewall policy can have at most ${FIREWALL_MAX_DNS_SERVERS} custom DNS servers.`);
    duplicates(dnsList).forEach((d) => err(p.name, `DNS server ${d} is listed twice.`));
    for (const d of dnsList) {
      if (!isIp(d)) { err(p.name, `DNS server ${d || "(empty)"} isn't a valid IP address.`); continue; }
      const fwSub = firewalls(t).map((f) => findSubnet(t, f.subnetId)).find((l) => l && cidrContains(l.subnet.prefix, d));
      if (fwSub) err(p.name, `DNS server ${d} is in ${fwSub.vnet.name}/AzureFirewallSubnet; use a DNS server address outside the firewall subnet.`);
    }
    const proxyOn = !!p.dnsSettings?.enableProxy;
    duplicates(p.ruleCollectionGroups.map((g) => g.name)).forEach((n) => err(`${p.name}/${n}`, `${p.name} already has a rule collection group called ${n}.`));
    for (const g of p.ruleCollectionGroups) {
      const at = `${p.name}/${g.name}`;
      if (g.priority < 100 || g.priority > 65000) err(at, "Rule collection group priority must be between 100 and 65000.");
      duplicates(g.collections.map((c) => c.name)).forEach((n) => err(`${at}/${n}`, `${g.name} already has a rule collection called ${n}.`));
      for (const c of g.collections) {
        const cat = `${at}/${c.name}`;
        if (c.priority < 100 || c.priority > 65000) err(cat, "Rule collection priority must be between 100 and 65000.");
        duplicates(c.rules.map((r) => r.name)).forEach((n) => err(`${cat}/${n}`, `${c.name} already has a rule called ${n}.`));
        const addrs = (where: string, list: string[]) => list.forEach((a) => {
          const x = a.trim();
          if (x !== "*" && !isIp(x) && !isCidr(x)) err(where, `${x || "(empty)"} isn't an IP address, range or *.`);
        });
        if (c.kind === "Network") for (const r of c.rules) {
          addrs(`${cat}/${r.name}`, [...r.sourceAddresses, ...r.destinationAddresses]);
          const fqdns = (r.destinationFqdns ?? []).map((f) => f.trim());
          fqdns.forEach((f) => { if (!FQDN.test(f) || f.startsWith("*.")) err(`${cat}/${r.name}`, `${f || "(empty)"}${f.includes("*") ? ": FQDN filtering in network rules doesn't support wildcards; use an application rule." : " isn't a valid FQDN for a network rule."}`); });
          if (fqdns.length && !proxyOn) err(`${cat}/${r.name}`, `FQDNs in network rules need DNS proxy: turn on DNS proxy in ${p.name}'s DNS settings.`);
          if (!r.destinationAddresses.length && !fqdns.length) err(`${cat}/${r.name}`, "Add a destination address, range, * or FQDN.");
          if (!r.protocols.length) err(`${cat}/${r.name}`, "Pick at least one protocol.");
          if (!r.destinationPorts.length) err(`${cat}/${r.name}`, "Add a destination port or *.");
        }
        if (c.kind === "Application") for (const r of c.rules) {
          addrs(`${cat}/${r.name}`, r.sourceAddresses);
          if (!r.targetFqdns.length) err(`${cat}/${r.name}`, "Add at least one target FQDN.");
        }
        if (c.kind === "Dnat") for (const r of c.rules) {
          addrs(`${cat}/${r.name}`, r.sourceAddresses);
          if (!isIp(r.translatedAddress)) err(`${cat}/${r.name}`, `${r.translatedAddress || "(empty)"} isn't a valid translated address.`);
          const users = firewalls(t).filter((f) => f.policyId === p.id);
          if (users.length && !users.some((f) => f.publicIp === r.destinationAddress)) err(`${cat}/${r.name}`, `${r.destinationAddress} isn't a public IP of a firewall using ${p.name}.`);
          const port = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535;
          if (!port(r.destinationPort) || !port(r.translatedPort)) err(`${cat}/${r.name}`, "Ports must be between 1 and 65535.");
        }
      }
    }
  }
  // ---- Private DNS ----
  // Learn: private-dns-privatednszone ("Restrictions", "Limits"), dns-zones-records.
  const zones = dnsZones(t);
  named("private DNS zone", zones.map((z) => z.name));
  const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/i;
  const regZones = new Map<string, string[]>();
  for (const z of zones) {
    const labels = z.name.trim().replace(/\.$/, "").split(".");
    if (labels.length < 2) err(z.name, "Single-label private DNS zones aren't supported; use at least two labels, like contoso.internal.");
    else if (labels.length > 34) err(z.name, "A private DNS zone can have at most 34 labels.");
    else if (!labels.every((l) => LABEL.test(l))) err(z.name, `${z.name} isn't a valid DNS name.`);
    if (RESERVED_ZONE_NAMES.includes(z.name.trim().toLowerCase())) err(z.name, `${z.name} is a reserved name and can't be used for a private DNS zone.`);
    duplicates(z.links.map((l) => l.name)).forEach((n) => err(`${z.name}/${n}`, `${z.name} already has a virtual network link called ${n}.`));
    const linked = new Set<string>();
    for (const l of z.links) {
      const v = t.vnets.find((x) => x.id === l.vnetId);
      if (!v) { err(`${z.name}/${l.name}`, "The link refers to a virtual network that doesn't exist."); continue; }
      if (linked.has(l.vnetId)) err(`${z.name}/${l.name}`, `${v.name} is already linked to ${z.name}.`);
      linked.add(l.vnetId);
      // Learn (private-dns-fallback): NxDomainRedirect is only for Private Link zones.
      if (l.resolutionPolicy === "NxDomainRedirect" && !isPrivateLinkZone(z.name)) err(`${z.name}/${l.name}`, `Fallback to internet (NxDomainRedirect) is only available on Private Link zones such as privatelink.blob.core.windows.net, not ${z.name}.`);
      if (l.registrationEnabled) regZones.set(l.vnetId, [...(regZones.get(l.vnetId) ?? []), z.name]);
    }
    // Learn limits: 100 links with autoregistration per zone.
    if (z.links.filter((l) => l.registrationEnabled).length > 100) err(z.name, "A zone can have at most 100 virtual network links with autoregistration.");
    const sets = new Map<string, string[]>();
    for (const r of z.records) {
      const at = `${z.name}/${r.name}`;
      const rel = r.name.trim().toLowerCase();
      const relOk = rel === "@" || rel.split(".").every((l, i) => (l === "*" && i === 0) || LABEL.test(l));
      if (!relOk) err(at, `${r.name || "(empty)"} isn't a valid record name; use a relative name like www, * or @ for the zone apex.`);
      sets.set(rel, [...(sets.get(rel) ?? []), r.type]);
      if (r.ttl !== undefined && (!Number.isInteger(r.ttl) || r.ttl < 1 || r.ttl > 2147483647)) err(at, "TTL must be between 1 and 2,147,483,647 seconds.");
      if (r.type === "A") {
        if (!r.values.length) err(at, "An A record set needs at least one IP address.");
        if (r.values.length > 20) err(at, "A record set can hold at most 20 records.");
        r.values.forEach((v) => { if (!isIp(v)) err(at, `${v || "(empty)"} isn't a valid IPv4 address.`); });
      } else {
        if (r.values.length !== 1) err(at, "A CNAME record set holds exactly one record.");
        if (rel === "@") err(at, "You can't create a CNAME record set at the zone apex (it holds the SOA and NS records).");
      }
    }
    for (const [rel, types] of sets) {
      if (types.length > 1 && types.includes("CNAME")) err(`${z.name}/${rel}`, `CNAME record sets can't coexist with other record sets with the same name (${rel}).`);
      else duplicates(types).forEach((ty) => err(`${z.name}/${rel}`, `${z.name} already has a ${ty} record set called ${rel}.`));
    }
  }
  // Custom DNS servers: warn when a VNet points at something that won't answer.
  for (const v of t.vnets) {
    for (const d of v.dnsServers ?? []) {
      if (d === AZURE_DNS) continue;
      const at = dnsServerAt(t, v.id, d);
      const target = at.vm ?? at.fw;
      if (!target) warn(v.name, `No simulated DNS server has the address ${d}, so queries to it time out. Give a VM the DNS server role, or use 168.63.129.16.`);
      else if (!at.reachable) warn(v.name, `DNS server ${target.name} (${d}) isn't in ${v.name} or a directly peered virtual network, so ${v.name} can't reach it.`);
      else if (at.fw && proxyOffReason(t, at.fw)) warn(v.name, `DNS server ${d}: ${proxyOffReason(t, at.fw)}`);
    }
  }
  for (const vm of t.vms) {
    const vnetId = findSubnet(t, vm.subnetId)?.vnet.id;
    if (!vnetId) continue;
    for (const d of vm.nicDnsServers ?? []) {
      if (d === AZURE_DNS || !isIp(d)) continue;
      const at = dnsServerAt(t, vnetId, d);
      const target = at.vm ?? at.fw;
      if (!target) warn(vm.name, `NIC DNS server ${d}: no simulated DNS server has that address, so queries to it time out.`);
      else if (!at.reachable) warn(vm.name, `NIC DNS server ${target.name} (${d}) isn't in this VM's virtual network or a directly peered one, so it can't be reached.`);
      else if (at.fw && proxyOffReason(t, at.fw)) warn(vm.name, `NIC DNS server ${d}: ${proxyOffReason(t, at.fw)}`);
    }
    const role = vm.dnsServer;
    if (!role) continue;
    for (const d of [...(role.forwarders ?? []), ...(role.conditionalForwarders ?? []).flatMap((c) => c.servers)]) {
      if (d === AZURE_DNS || d === vm.privateIp) continue;
      const at = dnsServerAt(t, vnetId, d);
      const target = at.vm ?? at.fw;
      if (!target || !at.reachable) warn(vm.name, `Forwarder ${d} won't answer: ${target ? `${target.name} isn't reachable from this VM's virtual network` : "no simulated DNS server has that address"}.`);
      else if (at.fw && proxyOffReason(t, at.fw)) warn(vm.name, `Forwarder ${d}: ${proxyOffReason(t, at.fw)}`);
    }
  }
  // Learn limits: a virtual network can be linked to only one zone with autoregistration enabled.
  for (const [vnetId, names] of regZones) {
    if (names.length > 1) err(t.vnets.find((v) => v.id === vnetId)!.name, `A virtual network can have autoregistration on only one private DNS zone; it's on for ${names.join(" and ")}.`);
  }
  issues.push(...loadBalancerIssues(t, ips, (name) => SPECIAL_SUBNETS[name] !== undefined));
  issues.push(...appGatewayIssues(t, ips, (name) => SPECIAL_SUBNETS[name] !== undefined));
  issues.push(...natGatewayIssues(t));
  issues.push(...resolverIssues(t));
  issues.push(...routeServerIssues(t));
  issues.push(...vpnGatewayIssues(t));
  issues.push(...expressRouteIssues(t));
  issues.push(...frontDoorIssues(t));
  issues.push(...wafIssues(t));
  issues.push(...directoryIssues(t));
  issues.push(...governanceIssues(t));
  issues.push(...placementIssues(t));
  issues.push(...policyIssues(t));
  if (t.directory) issues.push(...deviceIssues(t.directory), ...caIssues(t.directory), ...directoryRoleIssues(t.directory));
  return issues;
}
