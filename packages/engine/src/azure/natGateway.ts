// Azure NAT Gateway (Standard SKU): outbound-only SNAT for whole subnets.
// Learn: https://learn.microsoft.com/azure/nat-gateway/nat-overview
//        https://learn.microsoft.com/azure/nat-gateway/nat-gateway-design
//        https://learn.microsoft.com/azure/firewall/integrate-with-nat-gateway
//
// Rules modelled here (quotes from those pages):
// - Precedence: "UDR to next hop virtual appliance or virtual network gateway >> NAT gateway >>
//   instance-level public IP address on a virtual machine >> load balancer outbound rules >> default
//   system route to the internet." So a 0.0.0.0/0 UDR to an appliance bypasses the NAT gateway, and a
//   UDR with next hop Internet still uses it ("outbound traffic continues to flow through the NAT gateway").
// - "A Standard NAT gateway resource can use up to 16 IPv4 public IP addresses."
// - "A NAT gateway can't span multiple virtual networks"; "You can't attach multiple NAT gateways to a
//   single subnet"; "You can't deploy a NAT gateway in a gateway subnet".
// - "The ... TCP idle timeout timer defaults to 4 minutes but can be increased up to 120 minutes."
// - "A NAT gateway doesn't permit unsolicited inbound connections from the internet."
// - On AzureFirewallSubnet: "outbound internet traffic from the firewall uses the NAT gateway's public
//   IP addresses ... If multiple public IP addresses are associated with the NAT gateway, it selects an
//   address randomly." (PacketWalk picks one with a stable hash so tests repeat.)

import { isPrivateIp } from "./firewall";
import { findSubnet } from "./model";
import { isBgpRoute, lookupRoute } from "./routes";
import { lbOutboundFor } from "./loadBalancer";
import { WHATS_MY_IP } from "./privatelink";
import type { Firewall, LoadBalancer, NatGateway, Topology } from "./types";

export const NAT_MAX_PUBLIC_IPS = 16;
export const NAT_IDLE_TIMEOUT_DEFAULT = 4;
export const NAT_IDLE_TIMEOUT_MAX = 120;

const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);

export const natGateways = (t: Topology): NatGateway[] => t.natGateways ?? [];

/** The NAT gateway associated with a subnet, if any (and if it still exists). */
export function natGatewayForSubnet(t: Topology, subnetId: string): NatGateway | undefined {
  const loc = findSubnet(t, subnetId);
  const id = loc?.subnet.natGatewayId;
  return id ? natGateways(t).find((n) => n.id === id) : undefined;
}

/** The subnets a NAT gateway is associated with. */
export function natGatewaySubnets(t: Topology, natId: string) {
  return t.vnets.flatMap((vnet) => vnet.subnets.filter((s) => s.natGatewayId === natId).map((subnet) => ({ vnet, subnet })));
}

/** One of the NAT gateway's public IPs for a flow from this source (Azure picks; PacketWalk hashes so it repeats). */
export function natEgressIp(ng: NatGateway, srcIp: string): string | undefined {
  if (!ng.publicIps.length) return undefined;
  let h = 0;
  for (const c of srcIp) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return ng.publicIps[h % ng.publicIps.length];
}

/** The public IP a firewall's internet-bound traffic leaves from: its NAT gateway's, if AzureFirewallSubnet has one. */
export function firewallEgress(t: Topology, fw: Firewall): { ip: string; nat?: NatGateway } {
  const ng = natGatewayForSubnet(t, fw.subnetId);
  // The firewall instance is the NAT gateway's source; hashing its name keeps the pick stable.
  const ip = ng ? natEgressIp(ng, fw.name) : undefined;
  return ng && ip ? { ip, nat: ng } : { ip: fw.publicIp };
}

/** The next free simulated public IP for a NAT gateway (203.0.113.150 and up). */
export function nextNatPublicIp(used: Set<string>): string {
  let n = 150;
  while (used.has(`203.0.113.${n}`) && n < 254) n++;
  return `203.0.113.${n}`;
}

/** Validation for NAT gateways and their subnet associations. */
export function natGatewayIssues(t: Topology) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const names = natGateways(t).map((n) => n.name.toLowerCase());
  natGateways(t).filter((n, i) => names.indexOf(n.name.toLowerCase()) !== i).forEach((n) => err(n.name, `Another NAT gateway is already called ${n.name}.`));

  // Public IPs are unique across firewalls, load balancer frontends and NAT gateways.
  const owners = new Map<string, string>();
  for (const f of t.firewalls ?? []) owners.set(f.publicIp, f.name);
  for (const lb of t.loadBalancers ?? []) for (const f of lb.frontends) if (f.publicIp) owners.set(f.publicIp, `${lb.name}/${f.name}`);

  for (const ng of natGateways(t)) {
    if (!ng.name.trim()) err("(NAT gateway)", "A NAT gateway needs a name.");
    if (ng.publicIps.length > NAT_MAX_PUBLIC_IPS) err(ng.name, `A Standard NAT gateway can use up to ${NAT_MAX_PUBLIC_IPS} public IP addresses.`);
    const seen = new Set<string>();
    for (const ip of ng.publicIps) {
      if (!isIp(ip)) { err(ng.name, `${ip || "(empty)"} isn't a valid public IP address.`); continue; }
      if (isPrivateIp(ip)) err(ng.name, `${ip} is a private address; a NAT gateway needs Standard public IP addresses.`);
      if (seen.has(ip)) err(ng.name, `${ip} is listed twice.`);
      seen.add(ip);
      const other = owners.get(ip);
      if (other) err(ng.name, `Public IP ${ip} is already used by ${other}.`);
      owners.set(ip, ng.name);
    }
    const idle = ng.idleTimeoutMinutes ?? NAT_IDLE_TIMEOUT_DEFAULT;
    if (!Number.isInteger(idle) || idle < NAT_IDLE_TIMEOUT_DEFAULT || idle > NAT_IDLE_TIMEOUT_MAX) err(ng.name, `The TCP idle timeout must be between ${NAT_IDLE_TIMEOUT_DEFAULT} and ${NAT_IDLE_TIMEOUT_MAX} minutes.`);
    const subnets = natGatewaySubnets(t, ng.id);
    const vnets = [...new Set(subnets.map((s) => s.vnet.name))];
    if (vnets.length > 1) err(ng.name, `A NAT gateway can't span virtual networks, but ${ng.name} is associated with subnets in ${vnets.join(" and ")}.`);
    if (subnets.length && !ng.publicIps.length) warn(ng.name, `${ng.name} has no public IP address, so subnets using it have no outbound internet access. Add a public IP.`);
  }
  for (const vnet of t.vnets) {
    for (const s of vnet.subnets) {
      if (!s.natGatewayId) continue;
      const r = `${vnet.name}/${s.name}`;
      if (!natGateways(t).some((n) => n.id === s.natGatewayId)) { err(r, "The subnet's NAT gateway doesn't exist."); continue; }
      if (s.name === "GatewaySubnet") err(r, "A NAT gateway can't be associated with GatewaySubnet.");
      const rt = s.routeTableId ? t.routeTables.find((x) => x.id === s.routeTableId) : undefined;
      const def = rt?.routes.find((x) => x.prefix === "0.0.0.0/0" && (x.nextHopType === "VirtualAppliance" || x.nextHopType === "VirtualNetworkGateway"));
      if (def) warn(r, `Route ${rt!.name}/${def.name} sends 0.0.0.0/0 to ${def.nextHopType === "VirtualAppliance" ? "a virtual appliance" : "a gateway"}, which takes precedence over the NAT gateway, so the NAT gateway isn't used for internet traffic from this subnet.`);
    }
  }
  return out;
}

/**
 * How a subnet reaches the internet, in Learn's precedence order (nat-gateway-design): a UDR to an
 * appliance or gateway, then the NAT gateway, then (for a VM) a public load balancer's outbound rule or
 * implicit rule SNAT for TCP (Learn load-balancer-outbound-connections), then default outbound access.
 * VM instance public IPs aren't simulated.
 */
export function outboundMethod(t: Topology, subnetId: string, vmId?: string): { kind: "appliance" | "gateway" | "nat" | "loadbalancer" | "default" | "none"; text: string; nat?: NatGateway; lb?: LoadBalancer } {
  const loc = findSubnet(t, subnetId);
  if (!loc) return { kind: "none", text: "None" };
  const r = lookupRoute(t, subnetId, "192.0.2.250");
  if (!r || r.nextHopType === "None") return { kind: "none", text: r ? `None: route ${r.prefix} drops internet traffic` : "None: no route to the internet" };
  if (r.nextHopType === "VirtualAppliance") return { kind: "appliance", text: `Through the appliance at ${r.nextHopIp} (route ${r.prefix}${r.source === "User" ? ` ${r.name}` : ""})` };
  if (isBgpRoute(r)) return { kind: "appliance", text: `Through the appliance at ${r.nextHopIp} (BGP route ${r.prefix} from Route Server)` };
  if (r.nextHopType === "VirtualNetworkGateway") return { kind: "gateway", text: "Through a virtual network gateway" };
  if (r.nextHopType !== "Internet") return { kind: "none", text: `None: route ${r.prefix} → ${r.nextHopType}` };
  const ng = natGatewayForSubnet(t, subnetId);
  if (ng) return { kind: "nat", nat: ng, text: ng.publicIps.length ? `NAT gateway ${ng.name} (${ng.publicIps.join(", ")})` : `NAT gateway ${ng.name}, which has no public IP (no outbound access)` };
  const lbo = vmId ? lbOutboundFor(t, vmId, { protocol: "Tcp", dstIp: WHATS_MY_IP.ip }) : undefined;
  if (lbo?.ip) return { kind: "loadbalancer", lb: lbo.lb, text: `Load balancer ${lbo.lb.name}, ${lbo.via === "outbound-rule" ? `outbound rule ${lbo.rule}` : `implicit SNAT of rule ${lbo.rule} (${lbo.lb.rules.find((r) => r.name === lbo.rule)?.protocol.toUpperCase()} only; not recommended)`} (${lbo.ip})` };
  if (loc.subnet.defaultOutboundAccess) return { kind: "default", text: "Default outbound access (Azure-chosen IP; not recommended)" };
  return { kind: "none", text: "None: private subnet with no NAT gateway" };
}
