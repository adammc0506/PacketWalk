// Effective routes per subnet: system routes, peering routes and user routes (UDRs),
// with Azure's selection: longest prefix wins; on an equal prefix, User beats System.

import { cidrContains, parseCidr } from "../shared/ip";
import { findSubnet, peeredVnets } from "./model";
import { endpointPolicies, privateEndpoints } from "./privatelink";
import { bgpRoutesForSubnet } from "./routeServer";
import { vpnRoutesForSubnet } from "./vpnGateway";
import { erRoutesForSubnet } from "./expressRoute";
import type { Cidr, NextHopType, Topology } from "./types";

/** Default = system route, User = UDR, VirtualNetworkGateway = from a gateway: BGP via Route Server, or a VPN gateway (static or BGP). */
export type RouteSource = "Default" | "User" | "VirtualNetworkGateway";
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
  /** BGP routes: how many equal-cost next hops share this prefix (ECMP). */
  ecmp?: number;
  /** VPN gateway routes (local network gateway prefixes or BGP over a connection): the gateway that carries them. */
  gatewayId?: string;
  /** Learned over ExpressRoute (gatewayId is then the ExpressRoute gateway). */
  expressRoute?: boolean;
}

/** A BGP route from Route Server (not a VPN gateway route): the next hop is an NVA (or what it named), so traffic goes there like a virtual appliance hop. */
export const isBgpRoute = (r: EffectiveRoute | undefined): boolean => r?.source === "VirtualNetworkGateway" && !!r.nextHopIp && !r.gatewayId;

const NONE_SYSTEM_ROUTES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];

export function effectiveRoutes(t: Topology, subnetId: string, opts: { bgp?: boolean } = {}): EffectiveRoute[] {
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

  // BGP routes (Route Server). Learn (virtual-networks-udr-overview): on the same prefix "User-defined route,
  // BGP route, System route" in that order, but "System routes for traffic related to virtual network,
  // virtual network peerings, or virtual network service endpoints are preferred routes ... even if BGP
  // routes are more specific" (lookupRoute handles the more-specific case).
  if (opts.bgp !== false) {
    for (const b of [...bgpRoutesForSubnet(t, subnetId), ...vpnRoutesForSubnet(t, subnetId), ...erRoutesForSubnet(t, subnetId)]) {
      const vnetRoute = routes.some((sys) => sys.prefix === b.prefix && (sys.nextHopType === "VnetLocal" || sys.nextHopType === "VNetPeering"));
      if (vnetRoute) b.state = "Invalid";
      else for (const sys of routes) if (sys.source === "Default" && sys.prefix === b.prefix && sys.nextHopType !== "InterfaceEndpoint") sys.state = "Invalid";
      routes.push(b);
    }
    // Learn (virtual-networks-udr-overview): "Default Route (0.0.0.0/0) with Next Hop Type = Virtual Network
    // Gateway will cause these Default System Routes with Next Hop Type = None to be removed."
    if (routes.some((b) => b.source === "VirtualNetworkGateway" && b.state === "Active" && b.prefix === "0.0.0.0/0")) {
      for (const sys of routes) if (sys.source === "Default" && sys.nextHopType === "None") sys.state = "Invalid";
    }
  }

  const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
  for (const r of table?.routes ?? []) {
    // A user route with the same prefix as a system or BGP route makes that route Invalid.
    for (const sys of routes) {
      if (sys.source !== "User" && sys.prefix === r.prefix && sys.nextHopType !== "InterfaceEndpoint") sys.state = "Invalid";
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

const RANK: Record<RouteSource, number> = { User: 3, VirtualNetworkGateway: 2, Default: 1 };

/**
 * Longest-prefix match over active routes; on an equal prefix User beats BGP beats System. A BGP route
 * never beats a VNet or peering system route that covers the destination, even when it's more specific
 * (Learn virtual-networks-udr-overview). Equal-cost BGP next hops (ECMP) are spread per flow by Azure;
 * PacketWalk always takes the lowest next-hop IP so tests repeat.
 */
export function lookupRoute(t: Topology, subnetId: string, dstIp: string): EffectiveRoute | undefined {
  const all = effectiveRoutes(t, subnetId).filter((r) => r.state === "Active" && cidrContains(r.prefix, dstIp));
  const vnetCovered = all.some((r) => r.nextHopType === "VnetLocal" || r.nextHopType === "VNetPeering");
  let best: EffectiveRoute | undefined;
  for (const r of all) {
    if (vnetCovered && r.source === "VirtualNetworkGateway") continue;
    const len = parseCidr(r.prefix).prefix;
    const bestLen = best ? parseCidr(best.prefix).prefix : -1;
    // Learn (expressroute-howto-coexist-resource-manager): "While the ExpressRoute circuit path is preferred over
    // the site-to-site VPN when both routes are the same, Azure uses the longest prefix match".
    const erOverVpn = len === bestLen && r.expressRoute && best?.source === "VirtualNetworkGateway" && best.gatewayId && !best.expressRoute;
    if (len > bestLen || (len === bestLen && RANK[r.source] > RANK[best!.source]) || erOverVpn) best = r;
  }
  return best;
}
