// Configuration checks: the deployment errors Azure would raise, plus warnings for
// designs that deploy but probably don't behave as intended.

import { cidrContains, cidrsOverlap, parseCidr } from "./ip";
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

export function validate(t: Topology): Issue[] {
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });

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
    if (!vm.privateIp) continue;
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
