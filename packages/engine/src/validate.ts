// Configuration checks: the deployment errors Azure would raise, plus warnings for
// designs that deploy but probably don't behave as intended.

import { cidrContains, cidrsOverlap, intToIp, parseCidr } from "./ip";
import { findSubnet, link } from "./model";
import type { Topology } from "./types";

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
  RouteServerSubnet: 27,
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
  for (const vm of t.vms) {
    if (vm.privateIp && !isIp(vm.privateIp)) bad.push({ severity: "error", resource: vm.name, message: `${vm.privateIp} isn't a valid IP address.` });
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
  return issues;
}
