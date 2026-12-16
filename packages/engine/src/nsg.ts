// NSG evaluation: Azure's default rules, service tags, port ranges and priority order.

import { cidrContains } from "./ip";
import { findSubnet, peeredVnets, vnetOfIp } from "./model";
import type { Direction, Nsg, NsgRule, Protocol, Topology } from "./types";

export const DEFAULT_RULES: NsgRule[] = [
  { name: "AllowVnetInBound", priority: 65000, direction: "Inbound", access: "Allow", protocol: "*", source: "VirtualNetwork", destination: "VirtualNetwork", destinationPorts: "*" },
  { name: "AllowAzureLoadBalancerInBound", priority: 65001, direction: "Inbound", access: "Allow", protocol: "*", source: "AzureLoadBalancer", destination: "*", destinationPorts: "*" },
  { name: "DenyAllInBound", priority: 65500, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
  { name: "AllowVnetOutBound", priority: 65000, direction: "Outbound", access: "Allow", protocol: "*", source: "VirtualNetwork", destination: "VirtualNetwork", destinationPorts: "*" },
  { name: "AllowInternetOutBound", priority: 65001, direction: "Outbound", access: "Allow", protocol: "*", source: "*", destination: "Internet", destinationPorts: "*" },
  { name: "DenyAllOutBound", priority: 65500, direction: "Outbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
];

const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];

export interface Flow {
  srcIp: string;
  dstIp: string;
  protocol: Protocol;
  port?: number;
  /** Host name the client asked for (HTTP Host / TLS SNI). Application rules match on it. */
  fqdn?: string;
}

/**
 * Does an address match an NSG source/destination field?
 * `contextSubnetId` is the subnet of the NIC being evaluated. There the VirtualNetwork tag means
 * the VNet's address space, directly peered VNets, and prefixes used in the subnet's
 * user-defined routes (so a 0.0.0.0/0 UDR makes the tag match everything, as in Azure).
 */
export function addressMatches(t: Topology, field: string, ip: string, contextSubnetId?: string): boolean {
  const f = field.trim();
  if (f === "*" || f === "Any") return true;
  if (f === "VirtualNetwork") {
    const loc = contextSubnetId ? findSubnet(t, contextSubnetId) : undefined;
    if (!loc) return false;
    const spaces = [loc.vnet, ...peeredVnets(t, loc.vnet.id)].flatMap((v) => v.addressSpaces);
    const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
    const udrPrefixes = table?.routes.map((r) => r.prefix) ?? [];
    return [...spaces, ...udrPrefixes].some((c) => cidrContains(c, ip));
  }
  if (f === "Internet") {
    // Outside every VNet and every private range is treated as the internet.
    return !vnetOfIp(t, ip) && !PRIVATE_RANGES.some((c) => cidrContains(c, ip));
  }
  if (f === "AzureLoadBalancer") return ip === "168.63.129.16";
  return f.split(",").some((part) => {
    const p = part.trim();
    return p.includes("/") ? cidrContains(p, ip) : p === ip;
  });
}

export function portMatches(field: string, port: number | undefined, protocol: Protocol): boolean {
  if (protocol === "Icmp") return true;
  if (field.trim() === "*") return true;
  if (port === undefined) return false;
  return field.split(",").some((part) => {
    const p = part.trim();
    if (p.includes("-")) {
      const [lo, hi] = p.split("-").map(Number);
      return port >= lo && port <= hi;
    }
    return Number(p) === port;
  });
}

export interface NsgDecision {
  access: "Allow" | "Deny";
  nsgName: string;
  rule: NsgRule;
}

/** Evaluate one NSG for a flow in one direction. Lowest priority number wins. */
export function evaluateNsg(t: Topology, nsg: Nsg, flow: Flow, direction: Direction, contextSubnetId: string): NsgDecision {
  const rules = [...nsg.rules.filter((r) => r.direction === direction), ...DEFAULT_RULES.filter((r) => r.direction === direction)].sort(
    (a, b) => a.priority - b.priority,
  );
  for (const rule of rules) {
    if (rule.protocol !== "*" && rule.protocol !== flow.protocol) continue;
    if (!addressMatches(t, rule.source, flow.srcIp, contextSubnetId)) continue;
    if (!addressMatches(t, rule.destination, flow.dstIp, contextSubnetId)) continue;
    if (!portMatches(rule.destinationPorts, flow.port, flow.protocol)) continue;
    return { access: rule.access, nsgName: nsg.name, rule };
  }
  // Unreachable in practice: DenyAll* always matches.
  return { access: "Deny", nsgName: nsg.name, rule: DEFAULT_RULES[2] };
}
