// Lookups over a topology, plus Azure-style IP allocation.

import { cidrContains, nextFreeIp } from "../shared/ip";
import type { PeeringLink, Subnet, Topology, Vm, VNet } from "./types";

export interface Located {
  vnet: VNet;
  subnet: Subnet;
}

export function findSubnet(t: Topology, subnetId: string): Located | undefined {
  for (const vnet of t.vnets) {
    const subnet = vnet.subnets.find((s) => s.id === subnetId);
    if (subnet) return { vnet, subnet };
  }
  return undefined;
}

export function vnetOfIp(t: Topology, ip: string): VNet | undefined {
  return t.vnets.find((v) => v.addressSpaces.some((c) => cidrContains(c, ip)));
}

export function subnetOfIp(t: Topology, ip: string): Located | undefined {
  for (const vnet of t.vnets) {
    const subnet = vnet.subnets.find((s) => cidrContains(s.prefix, ip));
    if (subnet) return { vnet, subnet };
  }
  return undefined;
}

export function vmByIp(t: Topology, ip: string): Vm | undefined {
  return t.vms.find((v) => v.privateIp === ip);
}

export function link(t: Topology, localVnetId: string, remoteVnetId: string): PeeringLink | undefined {
  return t.peerings.find((p) => p.localVnetId === localVnetId && p.remoteVnetId === remoteVnetId);
}

/** A peering is Connected only when both links exist; one link alone is "Initiated". */
export function peeringState(t: Topology, a: string, b: string): "Connected" | "Initiated" | "None" {
  const ab = link(t, a, b);
  const ba = link(t, b, a);
  if (ab && ba) return "Connected";
  if (ab || ba) return "Initiated";
  return "None";
}

/** VNets this VNet is directly peered with (Connected, with VNet access allowed both ways). */
export function peeredVnets(t: Topology, vnetId: string): VNet[] {
  return t.vnets.filter((v) => {
    if (v.id === vnetId || peeringState(t, vnetId, v.id) !== "Connected") return false;
    const ab = link(t, vnetId, v.id)!;
    const ba = link(t, v.id, vnetId)!;
    return ab.allowVirtualNetworkAccess !== false && ba.allowVirtualNetworkAccess !== false;
  });
}

/**
 * Give every VM and private endpoint without a static IP the next free address in its subnet
 * (from .4 up), VMs first and then endpoints, in list order, as Azure's dynamic allocation does.
 * Returns a new topology.
 */
export function assignIps(t: Topology): Topology {
  const vms = t.vms.map((v) => ({ ...v }));
  const pes = (t.privateEndpoints ?? []).map((p) => ({ ...p }));
  const lbs = (t.loadBalancers ?? []).map((lb) => ({ ...lb, frontends: lb.frontends.map((f) => ({ ...f })) }));
  // Public load balancer frontends have no subnet and take no private address.
  const nics: { subnetId: string; privateIp?: string }[] = [...vms, ...pes, ...lbs.flatMap((lb) => lb.frontends.filter((f): f is typeof f & { subnetId: string } => !!f.subnetId))];
  for (const nic of nics) {
    if (nic.privateIp) continue;
    const loc = findSubnet(t, nic.subnetId);
    if (!loc) continue;
    const used = nics.filter((o) => o.subnetId === nic.subnetId && o.privateIp).map((o) => o.privateIp!);
    nic.privateIp = nextFreeIp(loc.subnet.prefix, used) ?? undefined;
  }
  const out: Topology = t.privateEndpoints ? { ...t, vms, privateEndpoints: pes } : { ...t, vms };
  return t.loadBalancers ? { ...out, loadBalancers: lbs } : out;
}
