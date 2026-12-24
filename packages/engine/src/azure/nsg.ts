// NSG evaluation: Azure's default rules, service tags, port ranges and priority order.

import { FRONT_DOOR_BACKEND_PREFIX } from "./fdNames";
import { cidrContains } from "../shared/ip";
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
  /** The HTTP request carried by this connection, if any (inspected by an application gateway's WAF). */
  http?: import("./types").HttpRequest;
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
  // GatewayManager (Application Gateway / VPN gateway control plane) never sends the flows the lab simulates.
  if (f === "GatewayManager") return false;
  // Learn (frontdoor/origin-security): Front Door's probes and requests to origins come from the
  // AzureFrontDoor.Backend tag (simulated as FRONT_DOOR_BACKEND_PREFIX). Frontend/FirstParty never send lab flows.
  if (f === "AzureFrontDoor.Backend") return cidrContains(FRONT_DOOR_BACKEND_PREFIX, ip);
  if (f === "AzureFrontDoor.Frontend" || f === "AzureFrontDoor.FirstParty") return false;
  // Learn (service-tags-overview): AzurePlatformDNS is the default DNS service at 168.63.129.16.
  if (f === "AzurePlatformDNS") return ip === "168.63.129.16";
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

/**
 * Can this VM reach Azure DNS (168.63.129.16) on port 53? Learn (what-is-ip-address-168-63-129-16
 * and network-security-groups-overview, "Azure platform considerations"): DNS to the host's
 * virtual IP "isn't subject to the configured network security groups unless targeted using the
 * AzurePlatformDNS service tag", and it "isn't subject to user defined routes". So only outbound
 * rules whose destination is AzurePlatformDNS count; the default rules and every other rule
 * (even a deny-all) are skipped. Outbound, the NIC's NSG is evaluated before the subnet's.
 */
export function platformDnsDecision(t: Topology, vm: { subnetId: string; privateIp?: string; nicNsgId?: string }, protocol: "Udp" | "Tcp" = "Udp"): NsgDecision | undefined {
  const loc = findSubnet(t, vm.subnetId);
  if (!loc || !vm.privateIp) return undefined;
  const flow: Flow = { srcIp: vm.privateIp, dstIp: "168.63.129.16", protocol, port: 53 };
  const nsgs = [t.nsgs.find((n) => n.id === vm.nicNsgId), t.nsgs.find((n) => n.id === loc.subnet.nsgId)].filter((n): n is Nsg => !!n);
  for (const nsg of nsgs) {
    const rules = nsg.rules
      .filter((r) => r.direction === "Outbound" && r.destination.split(",").some((d) => d.trim() === "AzurePlatformDNS"))
      .sort((a, b) => a.priority - b.priority);
    const hit = rules.find((r) => (r.protocol === "*" || r.protocol === protocol) && addressMatches(t, r.source, flow.srcIp, vm.subnetId) && portMatches(r.destinationPorts, 53, protocol));
    if (hit?.access === "Deny") return { access: "Deny", nsgName: nsg.name, rule: hit };
  }
  return undefined;
}

/** Where an NSG is associated, as the portal's Effective security rules view labels it. */
export type NsgLevel = "Subnet" | "Network interface";

export interface EffectiveSecurityRule extends NsgRule {
  isDefault: boolean;
  /** Address prefixes the source/destination stand for (service tags expanded); empty when not expanded (Internet). */
  expandedSource: string[];
  expandedDestination: string[];
}

export interface EffectiveNsg {
  level: NsgLevel;
  nsg: Nsg;
  /** Custom and default rules, inbound then outbound, each by priority. */
  rules: EffectiveSecurityRule[];
}

/**
 * The prefixes an NSG address field stands for on a NIC in `subnetId`, like the "Expanded" lists in
 * the portal's Effective security rules view (Learn network-security-group-how-it-works / diagnose
 * network traffic filter problem: "the VirtualNetwork service tag ... expands to" the VNet's address
 * space, peered VNets' spaces and the prefixes of user-defined routes). Internet isn't expanded.
 */
export function expandAddress(t: Topology, field: string, subnetId: string): string[] {
  const f = field.trim();
  if (f === "*" || f === "Any") return ["0.0.0.0/0"];
  if (f === "VirtualNetwork") {
    const loc = findSubnet(t, subnetId);
    if (!loc) return [];
    const spaces = [loc.vnet, ...peeredVnets(t, loc.vnet.id)].flatMap((v) => v.addressSpaces);
    const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
    return [...new Set([...spaces, ...(table?.routes.map((r) => r.prefix) ?? [])])];
  }
  if (f === "AzureLoadBalancer" || f === "AzurePlatformDNS") return ["168.63.129.16/32"];
  if (f === "AzureFrontDoor.Backend") return [FRONT_DOOR_BACKEND_PREFIX];
  if (f === "Internet" || f === "GatewayManager" || f === "AzureFrontDoor.Frontend" || f === "AzureFrontDoor.FirstParty") return [];
  return f.split(",").map((p) => p.trim()).filter(Boolean).map((p) => (p.includes("/") ? p : `${p}/32`));
}

/** The NSGs that apply to a VM's NIC: the subnet's and the NIC's own, with the default rules added. */
export function effectiveSecurityRules(t: Topology, vm: { subnetId: string; nicNsgId?: string }): EffectiveNsg[] {
  const loc = findSubnet(t, vm.subnetId);
  if (!loc) return [];
  const pairs: [NsgLevel, Nsg | undefined][] = [
    ["Subnet", t.nsgs.find((n) => n.id === loc.subnet.nsgId)],
    ["Network interface", t.nsgs.find((n) => n.id === vm.nicNsgId)],
  ];
  const dirOrder = (d: Direction) => (d === "Inbound" ? 0 : 1);
  return pairs
    .filter((p): p is [NsgLevel, Nsg] => !!p[1])
    .map(([level, nsg]) => ({
      level,
      nsg,
      rules: [...nsg.rules.map((r) => ({ r, isDefault: false })), ...DEFAULT_RULES.map((r) => ({ r, isDefault: true }))]
        .sort((a, b) => dirOrder(a.r.direction) - dirOrder(b.r.direction) || a.r.priority - b.r.priority)
        .map(({ r, isDefault }) => ({ ...r, isDefault, expandedSource: expandAddress(t, r.source, vm.subnetId), expandedDestination: expandAddress(t, r.destination, vm.subnetId) })),
    }));
}

export interface SecurityCheck {
  level: NsgLevel;
  nsg: Nsg;
  decision: NsgDecision;
}

export interface SecurityVerdict {
  allowed: boolean;
  /** Each NSG evaluated, in Azure's order, until one denies. */
  checks: SecurityCheck[];
  /** The rule that decided: the denying one, or the last allowing one. Absent when no NSG applies (allowed). */
  decisive?: SecurityCheck;
}

/**
 * Does a VM's NSGs let a flow through in one direction? Learn (network-security-group-how-it-works):
 * inbound, the subnet's NSG is processed first, then the NIC's; outbound, the NIC's first, then the
 * subnet's. Within an NSG the lowest priority number that matches wins and processing stops. Both
 * NSGs must allow the flow; with no NSG at all, everything is allowed. Like Network Watcher's
 * IP flow verify, it names the rule that decided.
 */
export function securityVerdict(t: Topology, vm: { subnetId: string; nicNsgId?: string }, flow: Flow, direction: Direction): SecurityVerdict {
  const applied = effectiveSecurityRules(t, vm);
  const ordered = direction === "Inbound" ? applied : [...applied].reverse();
  const checks: SecurityCheck[] = [];
  for (const { level, nsg } of ordered) {
    const decision = evaluateNsg(t, nsg, flow, direction, vm.subnetId);
    checks.push({ level, nsg, decision });
    if (decision.access === "Deny") return { allowed: false, checks, decisive: checks[checks.length - 1] };
  }
  return { allowed: true, checks, decisive: checks[checks.length - 1] };
}
