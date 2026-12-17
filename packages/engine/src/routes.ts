// Effective routes per subnet: system routes, peering routes and user routes (UDRs),
// with Azure's selection: longest prefix wins; on an equal prefix, User beats System.

import { cidrContains, parseCidr } from "./ip";
import { findSubnet, peeredVnets } from "./model";
import { endpointPolicies, privateEndpoints } from "./privatelink";
import type { Cidr, NextHopType, Topology } from "./types";

export type RouteSource = "Default" | "User";
export type EffectiveNextHop = NextHopType | "VNetPeering" | "InterfaceEndpoint";

export interface EffectiveRoute {
  source: RouteSource;
  state: "Active" | "Invalid";
  prefix: Cidr;
  nextHopType: EffectiveNextHop;
  nextHopIp?: string;
  /** Route or system-route name, for the explain panel. */
  name: string;
  /** For VNetPeering routes: the VNet the prefix belongs to. */
  vnetId?: string;
}

const NONE_SYSTEM_ROUTES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];

export function effectiveRoutes(t: Topology, subnetId: string): EffectiveRoute[] {
  const loc = findSubnet(t, subnetId);
  if (!loc) return [];
  const routes: EffectiveRoute[] = [];

  for (const space of loc.vnet.addressSpaces) {
    routes.push({ source: "Default", state: "Active", prefix: space, nextHopType: "VnetLocal", name: "Virtual network", vnetId: loc.vnet.id });
  }
  for (const peer of peeredVnets(t, loc.vnet.id)) {
    for (const space of peer.addressSpaces) {
      routes.push({ source: "Default", state: "Active", prefix: space, nextHopType: "VNetPeering", name: `Peering to ${peer.name}`, vnetId: peer.id });
    }
  }
  // Each private endpoint adds a /32 system route (next hop InterfaceEndpoint) in its own VNet and
  // in directly peered VNets. Learn (inspect-traffic-with-azure-firewall): "/32 system routes
  // pointing to each private endpoint".
  const reach = new Set([loc.vnet.id, ...peeredVnets(t, loc.vnet.id).map((v) => v.id)]);
  for (const pe of privateEndpoints(t)) {
    const at = findSubnet(t, pe.subnetId);
    if (!pe.privateIp || !at || !reach.has(at.vnet.id)) continue;
    routes.push({ source: "Default", state: "Active", prefix: `${pe.privateIp}/32`, nextHopType: "InterfaceEndpoint", name: `Private endpoint ${pe.name}`, vnetId: at.vnet.id });
  }
  routes.push({ source: "Default", state: "Active", prefix: "0.0.0.0/0", nextHopType: "Internet", name: "Default internet" });
  for (const p of NONE_SYSTEM_ROUTES) {
    routes.push({ source: "Default", state: "Active", prefix: p, nextHopType: "None", name: "Private range" });
  }

  const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
  for (const r of table?.routes ?? []) {
    // A user route with the same prefix as a system route makes that system route Invalid.
    for (const sys of routes) {
      if (sys.source === "Default" && sys.prefix === r.prefix && sys.nextHopType !== "InterfaceEndpoint") sys.state = "Invalid";
    }
    // Learn (disable-private-endpoint-network-policy): with route-table network policies enabled on
    // the endpoint's subnet, a UDR whose prefix is the endpoint VNet's address space or narrower
    // overrides the /32 endpoint route. A wider UDR such as 0.0.0.0/0 doesn't.
    for (const sys of routes) {
      if (sys.nextHopType !== "InterfaceEndpoint") continue;
      const ip = sys.prefix.split("/")[0];
      const pe = privateEndpoints(t).find((p) => p.privateIp === ip);
      const at = pe ? findSubnet(t, pe.subnetId) : undefined;
      if (!at || !endpointPolicies(at.subnet).routeTable || !cidrContains(r.prefix, ip)) continue;
      const space = at.vnet.addressSpaces.find((c) => cidrContains(c, ip));
      if (space && parseCidr(r.prefix).prefix >= parseCidr(space).prefix) sys.state = "Invalid";
    }
    routes.push({ source: "User", state: "Active", prefix: r.prefix, nextHopType: r.nextHopType, nextHopIp: r.nextHopIp, name: `${table!.name}/${r.name}` });
  }
  // Learn (virtual-networks-udr-overview): "Azure removed the routes for the 10.0.0.0/8, 192.168.0.0/16,
  // and 100.64.0.0/10 address prefixes ... when the UDR for the 0.0.0.0/0 address prefix was added."
  // Shown here as Invalid, as the portal's effective routes do, so learners see why they lost.
  if (table?.routes.some((r) => r.prefix === "0.0.0.0/0")) {
    for (const sys of routes) {
      if (sys.source === "Default" && sys.nextHopType === "None") sys.state = "Invalid";
    }
  }
  return routes;
}

/** Longest-prefix match over active routes. */
export function lookupRoute(t: Topology, subnetId: string, dstIp: string): EffectiveRoute | undefined {
  let best: EffectiveRoute | undefined;
  for (const r of effectiveRoutes(t, subnetId)) {
    if (r.state !== "Active" || !cidrContains(r.prefix, dstIp)) continue;
    if (!best || parseCidr(r.prefix).prefix > parseCidr(best.prefix).prefix) best = r;
    else if (parseCidr(r.prefix).prefix === parseCidr(best.prefix).prefix && r.source === "User") best = r;
  }
  return best;
}
