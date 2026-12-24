// Azure VPN Gateway: route-based site-to-site (IPsec) connections, local network gateways, static
// and BGP routing, gateway transit for peered spokes.
//
// PacketWalk has no internet routers or real on-premises devices, so a simulated on-premises site is
// another VNet with its own VPN gateway: a connection comes up when the local network gateway's IP is
// the other gateway's public IP and the other side has a connection back with the same shared key
// (Learn's own VNet-to-VNet-over-IPsec setup). Nothing is encrypted; it's data plus checks.
//
// Learn pages used (quotes in the comments below): about-gateway-skus, vpn-gateway-about-vpn-gateway-settings,
// vpn-gateway-vpn-faq (BGP and gateway subnet sections), vpn-gateway-bgp-overview, configure-bgp,
// virtual-networks-udr-overview, virtual-network-manage-peering.

import { cidrContains, cidrsOverlap, intToIp, parseCidr } from "../shared/ip";
import { findSubnet, link, peeredVnets } from "./model";
import type { EffectiveRoute } from "./routes";
import { exchangeForGateway, programmedRoutes } from "./routeServer";
import type { LocalNetworkGateway, Topology, VNet, VpnConnection, VpnGateway, VpnGatewaySku } from "./types";

/** FAQ: "Azure VPN gateways have a default ASN of 65515 assigned, whether BGP is enabled or not". */
export const VPN_GATEWAY_ASN = 65515;

/** FAQ: "Azure VPN Gateway supports up to 4,000 prefixes. The BGP session is dropped if the number of prefixes exceeds the limit." */
export const VPN_BGP_PREFIX_LIMIT = 4000;

/** about-gateway-skus: S2S tunnel limits and aggregate throughput (Gen1 Basic/VpnGw1-3, Gen2 VpnGw4-5). */
export const VPN_SKUS: Record<VpnGatewaySku, { tunnels: number; throughput: string; bgp: boolean; activeActive: boolean; legacy?: boolean; az: boolean }> = {
  Basic: { tunnels: 10, throughput: "100 Mbps", bgp: false, activeActive: false, az: false },
  VpnGw1AZ: { tunnels: 30, throughput: "650 Mbps", bgp: true, activeActive: true, az: true },
  VpnGw2AZ: { tunnels: 30, throughput: "1 Gbps", bgp: true, activeActive: true, az: true },
  VpnGw3AZ: { tunnels: 30, throughput: "1.25 Gbps", bgp: true, activeActive: true, az: true },
  VpnGw4AZ: { tunnels: 100, throughput: "5 Gbps", bgp: true, activeActive: true, az: true },
  VpnGw5AZ: { tunnels: 100, throughput: "10 Gbps", bgp: true, activeActive: true, az: true },
  VpnGw1: { tunnels: 30, throughput: "650 Mbps", bgp: true, activeActive: true, legacy: true, az: false },
  VpnGw2: { tunnels: 30, throughput: "1 Gbps", bgp: true, activeActive: true, legacy: true, az: false },
  VpnGw3: { tunnels: 30, throughput: "1.25 Gbps", bgp: true, activeActive: true, legacy: true, az: false },
  VpnGw4: { tunnels: 100, throughput: "5 Gbps", bgp: true, activeActive: true, legacy: true, az: false },
  VpnGw5: { tunnels: 100, throughput: "10 Gbps", bgp: true, activeActive: true, legacy: true, az: false },
};

/** SKUs offered when creating a gateway (the portal offers the AZ SKUs; Basic is CLI/PowerShell only). */
export const NEW_VPN_SKUS: VpnGatewaySku[] = ["VpnGw1AZ", "VpnGw2AZ", "VpnGw3AZ", "VpnGw4AZ", "VpnGw5AZ"];

export const vpnGateways = (t: Topology): VpnGateway[] => t.vpnGateways ?? [];
export const localNetworkGateways = (t: Topology): LocalNetworkGateway[] => t.localNetworkGateways ?? [];
export const vpnConnections = (t: Topology): VpnConnection[] => t.vpnConnections ?? [];
export const vpnGatewayAsn = (gw: VpnGateway): number => gw.asn ?? VPN_GATEWAY_ASN;

/** Simulated Standard public IPs for VPN gateways, from 203.0.113.220 up. */
export function nextVpnPublicIp(used: Set<string>): string {
  let n = 220;
  while (used.has(`203.0.113.${n}`) && n < 254) n++;
  return `203.0.113.${n}`;
}

/** settings: "The gateway subnet must be named 'GatewaySubnet' to work properly." */
export function gatewaySubnet(t: Topology, vnetId: string) {
  return t.vnets.find((v) => v.id === vnetId)?.subnets.find((s) => s.name === "GatewaySubnet");
}

export const vpnGatewayVnet = (t: Topology, gw: VpnGateway): VNet | undefined => t.vnets.find((v) => v.id === gw.vnetId);

/** settings: "A virtual network can have two virtual network gateways; one VPN gateway and one ExpressRoute gateway." */
export const vpnGatewayInVnet = (t: Topology, vnetId: string): VpnGateway | undefined => vpnGateways(t).find((g) => g.vnetId === vnetId);

export const vpnGatewayByPublicIp = (t: Topology, ip: string): VpnGateway | undefined => vpnGateways(t).find((g) => g.publicIps.includes(ip));

/**
 * The gateway's BGP peer IPs. FAQ: "Azure VPN Gateway allocates a single IP address from the GatewaySubnet
 * range for active-standby VPN gateways, or two IP addresses for active-active VPN gateways." Learn's
 * configure-bgp example shows 10.12.255.30 for GatewaySubnet 10.12.255.0/27 (the last usable address);
 * active-active gateways get the first two usable ones (.4 and .5).
 */
export function vpnGatewayBgpIps(t: Topology, gw: VpnGateway): string[] {
  const s = gatewaySubnet(t, gw.vnetId);
  if (!s) return [];
  const c = parseCidr(s.prefix);
  return gw.activeActive ? [intToIp(c.network + 4), intToIp(c.network + 5)] : [intToIp(c.network + c.size - 2)];
}

/** The VPN gateway a VNet uses through peering (spoke: "Use the remote virtual network's gateway"; hub: gateway transit allowed). */
export function usesRemoteVpnGateway(t: Topology, vnetId: string): VpnGateway | undefined {
  for (const hub of peeredVnets(t, vnetId)) {
    if (!link(t, vnetId, hub.id)?.useRemoteGateways || !link(t, hub.id, vnetId)?.allowGatewayTransit) continue;
    const gw = vpnGatewayInVnet(t, hub.id);
    if (gw) return gw;
  }
  return undefined;
}

/** The gateway a VNet's subnets send gateway routes to: its own, else the remote one through gateway transit. */
export const vpnGatewayForVnet = (t: Topology, vnetId: string): VpnGateway | undefined => vpnGatewayInVnet(t, vnetId) ?? usesRemoteVpnGateway(t, vnetId);

/** VNets behind a gateway: its own, plus peered VNets using it as their remote gateway. */
export function vpnGatewayVnets(t: Topology, gw: VpnGateway): VNet[] {
  const hub = vpnGatewayVnet(t, gw);
  if (!hub) return [];
  return [hub, ...peeredVnets(t, hub.id).filter((v) => usesRemoteVpnGateway(t, v.id)?.id === gw.id)];
}

const vnetPrefixes = (t: Topology, gw: VpnGateway): string[] => vpnGatewayVnets(t, gw).flatMap((v) => v.addressSpaces);

export interface ConnectionStatus {
  state: "Connected" | "NotConnected";
  reason?: string;
  remoteGateway?: VpnGateway;
  remoteConnection?: VpnConnection;
  lng?: LocalNetworkGateway;
  bgp?: { state: "Connected" | "NotConnected"; reason?: string };
}

/** Does this key follow FAQ's rule: "only printable ASCII characters, except space, hyphen (-), or tilde (~)"? */
export const sharedKeyProblem = (k: string): string | undefined => {
  if (!k) return "A shared key (PSK) is required.";
  if (!/^[\x21-\x7e]+$/.test(k) || /[-~]/.test(k)) return "The shared key must contain only printable ASCII characters, except space, hyphen (-), or tilde (~).";
  return undefined;
};

/** Whether a site-to-site connection's tunnel (and its BGP session) is up, and why not. */
export function connectionStatus(t: Topology, conn: VpnConnection): ConnectionStatus {
  const gw = vpnGateways(t).find((g) => g.id === conn.vpnGatewayId);
  const lng = localNetworkGateways(t).find((l) => l.id === conn.localNetworkGatewayId);
  const down = (reason: string, extra: Partial<ConnectionStatus> = {}): ConnectionStatus => ({ state: "NotConnected", reason, lng, ...extra });
  if (!gw) return down("The connection's VPN gateway doesn't exist.");
  if (!lng) return down("The connection's local network gateway doesn't exist.");
  if (!gatewaySubnet(t, gw.vnetId)) return down(`${vpnGatewayVnet(t, gw)?.name ?? "The VNet"} has no GatewaySubnet.`);
  const remote = vpnGatewayByPublicIp(t, lng.gatewayIp);
  if (!remote) return down(`No VPN device answers at ${lng.gatewayIp}. In PacketWalk an on-premises site is another VNet with a VPN gateway: set the local network gateway's IP address to that gateway's public IP.`);
  if (remote.id === gw.id) return down(`${lng.gatewayIp} is ${gw.name}'s own public IP; the local network gateway must point at the other side's VPN device.`);
  const back = vpnConnections(t).filter((c) => c.vpnGatewayId === remote.id).find((c) => {
    const l = localNetworkGateways(t).find((x) => x.id === c.localNetworkGatewayId);
    return !!l && gw.publicIps.includes(l.gatewayIp);
  });
  if (!back) return down(`${remote.name} (${lng.gatewayIp}) has no connection back to ${gw.name}: it needs a local network gateway with IP ${gw.publicIps[0]} and a connection that uses it.`, { remoteGateway: remote });
  if (back.sharedKey !== conn.sharedKey) return down(`IKE authentication fails: the shared key differs from ${back.name}'s on ${remote.name}. Both ends must use the same pre-shared key.`, { remoteGateway: remote, remoteConnection: back });
  const st: ConnectionStatus = { state: "Connected", remoteGateway: remote, remoteConnection: back, lng };
  if (conn.enableBgp) st.bgp = bgpSession(t, gw, conn, lng, remote, back);
  return st;
}

function bgpSession(t: Topology, gw: VpnGateway, conn: VpnConnection, lng: LocalNetworkGateway, remote: VpnGateway, back: VpnConnection): { state: "Connected" | "NotConnected"; reason?: string } {
  const down = (reason: string) => ({ state: "NotConnected" as const, reason });
  // about-gateway-skus: BGP "Not Supported" on Basic.
  if (!VPN_SKUS[gw.sku].bgp) return down(`${gw.name} is ${gw.sku}, which doesn't support BGP.`);
  if (!gw.enableBgp) return down(`BGP isn't enabled on ${gw.name}.`);
  if (!lng.bgp) return down(`${lng.name} has no BGP settings (the device's ASN and BGP peer IP).`);
  // configure-bgp: "For VNet-to-VNet, enable it on both connections."
  if (!back.enableBgp) return down(`BGP isn't enabled on ${back.name}, the connection on ${remote.name}'s side.`);
  if (!remote.enableBgp || !VPN_SKUS[remote.sku].bgp) return down(`The device at ${lng.gatewayIp} (${remote.name}) isn't running BGP.`);
  const remoteIps = vpnGatewayBgpIps(t, remote);
  if (!remoteIps.includes(lng.bgp.peerIp)) return down(`${lng.name}'s BGP peer IP ${lng.bgp.peerIp} isn't the device's BGP address (${remote.name} uses ${remoteIps.join(" / ") || "none"}).`);
  if (lng.bgp.asn !== vpnGatewayAsn(remote)) return down(`${lng.name} says the device is AS ${lng.bgp.asn}, but ${remote.name} is AS ${vpnGatewayAsn(remote)} (remote AS mismatch).`);
  // FAQ: "You must assign different ASNs between your on-premises networks and your Azure virtual networks if you're connecting them together with BGP."
  if (vpnGatewayAsn(gw) === vpnGatewayAsn(remote)) return down(`Both gateways use AS ${vpnGatewayAsn(gw)}. Gateways connected with BGP need different ASNs (Learn's example uses 65010 and 65020).`);
  return { state: "Connected" };
}

export interface BgpAdvert {
  prefix: string;
  asPath: number[];
  /** Set for NVA routes the gateway got from Route Server (branch-to-branch). */
  fromRouteServer?: string;
}

/**
 * What a gateway advertises over a BGP connection. FAQ: "Your VNet address prefixes; Address prefixes for
 * each local network gateway connected to the VPN gateway; Routes learned from other BGP peering sessions
 * connected to the VPN gateway, except for the default route or routes that overlap with any virtual
 * network prefix." With gateway transit, peered spokes' prefixes count as the VNet's.
 */
export function advertisedRoutes(t: Topology, gw: VpnGateway, exceptConnId?: string, depth = 0): BgpAdvert[] {
  const asn = vpnGatewayAsn(gw);
  const own = vnetPrefixes(t, gw);
  const out: BgpAdvert[] = own.map((prefix) => ({ prefix, asPath: [asn] }));
  for (const c of vpnConnections(t).filter((x) => x.vpnGatewayId === gw.id)) {
    const st = connectionStatus(t, c);
    if (st.state !== "Connected" || !st.lng) continue;
    for (const p of st.lng.addressPrefixes) out.push({ prefix: p, asPath: [asn] });
    if (c.id === exceptConnId || depth >= 4 || st.bgp?.state !== "Connected") continue;
    for (const r of learnedOver(t, gw, c, st, depth + 1)) {
      if (r.rejected || r.prefix === "0.0.0.0/0" || own.some((v) => cidrsOverlap(v, r.prefix))) continue;
      out.push({ prefix: r.prefix, asPath: [asn, ...r.asPath] });
    }
  }
  // Route Server FAQ: with branch-to-branch, "the NVA-advertised routes will be advertised to the ... on-premises".
  // The same exception applies as for other BGP-learned routes (no default route, no VNet overlaps).
  for (const r of routeServerRoutes(t, gw)) {
    if (r.prefix === "0.0.0.0/0" || own.some((v) => cidrsOverlap(v, r.prefix))) continue;
    out.push({ prefix: r.prefix, asPath: [asn, ...r.asPath], fromRouteServer: r.peer });
  }
  const seen = new Set<string>();
  return out.filter((r) => { const k = `${r.prefix}|${r.asPath.join(" ")}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export interface VpnLearnedRoute extends BgpAdvert {
  connection: string;
  rejected?: string;
}

function learnedOver(t: Topology, gw: VpnGateway, conn: VpnConnection, st: ConnectionStatus, depth: number): VpnLearnedRoute[] {
  const remote = st.remoteGateway!;
  const asn = vpnGatewayAsn(gw);
  const own = vnetPrefixes(t, gw);
  const ads = advertisedRoutes(t, remote, st.remoteConnection?.id, depth);
  const tooMany = ads.length > VPN_BGP_PREFIX_LIMIT;
  return ads.map((a) => {
    const r: VpnLearnedRoute = { ...a, connection: conn.name };
    if (tooMany) r.rejected = `More than ${VPN_BGP_PREFIX_LIMIT} prefixes: the BGP session is dropped.`;
    else if (a.asPath.includes(asn)) r.rejected = `AS path contains ${asn} (BGP loop prevention).`;
    // bgp-overview: "the prefixes can't be identical with any one of your VNet prefixes. Those routes identical
    // to your VNet prefixes will be rejected." FAQ: with gateway transit that includes peered VNets' prefixes.
    else if (own.includes(a.prefix)) r.rejected = "Identical to a virtual network prefix behind this gateway.";
    return r;
  });
}

/** Routes a gateway learns over BGP, per connection (Get-AzVirtualNetworkGatewayLearnedRoute, simplified). */
export function vpnLearnedRoutes(t: Topology, gw: VpnGateway): VpnLearnedRoute[] {
  return vpnConnections(t).filter((c) => c.vpnGatewayId === gw.id).flatMap((c) => {
    const st = connectionStatus(t, c);
    return st.state === "Connected" && st.bgp?.state === "Connected" ? learnedOver(t, gw, c, st, 1) : [];
  });
}

/** NVA routes a gateway gets from the Route Server in its VNet when branch-to-branch exchange is on (Route Server FAQ). */
export function routeServerRoutes(t: Topology, gw: VpnGateway): { prefix: string; nextHop: string; asPath: number[]; peer: string }[] {
  const x = exchangeForGateway(t, gw);
  if (!x?.exchange.active) return [];
  return programmedRoutes(t, x.rs);
}

export interface TunnelRoute {
  prefix: string;
  source: "Static" | "BGP";
  connection: VpnConnection;
  remoteGateway: VpnGateway;
  asPath?: number[];
}

/**
 * The gateway's own forwarding table: each connected connection's local network gateway prefixes
 * (static; FAQ: "added as static routes on the Azure VPN gateway, in addition to the routes learned via
 * BGP") and, with BGP up, the best learned routes (shortest AS path).
 */
export function tunnelRoutes(t: Topology, gw: VpnGateway): TunnelRoute[] {
  const out: TunnelRoute[] = [];
  for (const c of vpnConnections(t).filter((x) => x.vpnGatewayId === gw.id).sort((a, b) => a.name.localeCompare(b.name))) {
    const st = connectionStatus(t, c);
    if (st.state !== "Connected" || !st.lng || !st.remoteGateway) continue;
    for (const p of st.lng.addressPrefixes) out.push({ prefix: p, source: "Static", connection: c, remoteGateway: st.remoteGateway });
    if (st.bgp?.state !== "Connected") continue;
    // FAQ: the gateway "adds a host route internally to the on-premises BGP peer IP over the IPsec tunnel".
    if (st.lng.bgp) out.push({ prefix: `${st.lng.bgp.peerIp}/32`, source: "Static", connection: c, remoteGateway: st.remoteGateway });
    for (const r of learnedOver(t, gw, c, st, 1)) if (!r.rejected) out.push({ prefix: r.prefix, source: "BGP", connection: c, remoteGateway: st.remoteGateway, asPath: r.asPath });
  }
  // Best per prefix: static first, then the shortest AS path.
  const best = new Map<string, TunnelRoute>();
  for (const r of out) {
    const b = best.get(r.prefix);
    const score = (x: TunnelRoute) => (x.source === "Static" ? 0 : 1 + (x.asPath?.length ?? 0));
    if (!b || score(r) < score(b)) best.set(r.prefix, r);
  }
  return [...best.values()];
}

/** The tunnel a gateway sends a destination into (longest prefix), if any. */
export function selectTunnel(t: Topology, gw: VpnGateway, ip: string): TunnelRoute | undefined {
  let best: TunnelRoute | undefined;
  for (const r of tunnelRoutes(t, gw)) {
    if (!cidrContains(r.prefix, ip)) continue;
    if (!best || parseCidr(r.prefix).prefix > parseCidr(best.prefix).prefix) best = r;
  }
  return best;
}

/**
 * Gateway routes in a subnet's effective routes. udr-overview: "Prefixes advertised from on-premises via
 * Border Gateway Protocol (BGP) or configured in the local network gateway | Virtual network gateway | All";
 * the next hop IP is "the public IP address of the virtual network gateway". Disabling gateway route
 * propagation on a route table removes them, "both static routes and BGP routes".
 */
export function vpnRoutesForSubnet(t: Topology, subnetId: string): EffectiveRoute[] {
  const loc = findSubnet(t, subnetId);
  if (!loc) return [];
  const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
  if (table?.disableBgpRoutePropagation && loc.subnet.name !== "GatewaySubnet") return [];
  const gw = vpnGatewayForVnet(t, loc.vnet.id);
  if (!gw) return [];
  return tunnelRoutes(t, gw).map((r) => ({
    source: "VirtualNetworkGateway" as const,
    state: "Active" as const,
    prefix: r.prefix,
    nextHopType: "VirtualNetworkGateway" as const,
    nextHopIp: gw.publicIps[0],
    gatewayId: gw.id,
    name: `${gw.name} (${r.connection.name}, ${r.source === "BGP" ? `BGP, AS path ${r.asPath!.join(" ")}` : "local network gateway"})`,
  }));
}

/** Validation for VPN gateways, local network gateways and connections. */
export function vpnGatewayIssues(t: Topology) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);
  const isCidr = (s: string) => { const [ip, p] = s.split("/"); return !!ip && isIp(ip) && /^\d{1,2}$/.test(p ?? "") && Number(p) <= 32; };
  const asnBad = (asn: number, gateway: boolean): string | undefined => {
    if (!Number.isInteger(asn) || asn < 1 || asn > 4294967294) return `${asn} isn't a valid ASN.`;
    // FAQ: "Reserved by Azure: Public ASNs: 8074, 8075, 12076; Private ASNs: 65515, 65517, 65518, 65519, 65520";
    // "Reserved by IANA: 23456, 64496-64511, 65535-65551". 65515 is the gateway's own default.
    if ([8074, 8075, 12076, 65517, 65518, 65519, 65520].includes(asn) || (!gateway && asn === VPN_GATEWAY_ASN)) return `ASN ${asn} is reserved by Azure.`;
    if (asn === 23456 || (asn >= 64496 && asn <= 64511) || (asn >= 65535 && asn <= 65551)) return `ASN ${asn} is reserved by IANA.`;
    return undefined;
  };

  const otherPublic = new Map<string, string>();
  for (const f of t.firewalls ?? []) otherPublic.set(f.publicIp, f.name);
  for (const lb of t.loadBalancers ?? []) for (const f of lb.frontends) if (f.publicIp) otherPublic.set(f.publicIp, lb.name);
  for (const ng of t.natGateways ?? []) for (const ip of ng.publicIps) otherPublic.set(ip, ng.name);
  for (const g of t.appGateways ?? []) if (g.publicIp) otherPublic.set(g.publicIp, g.name);
  for (const r of t.routeServers ?? []) otherPublic.set(r.publicIp, r.name);

  const names = (xs: { name: string }[], what: string) => xs.forEach((x, i) => {
    if (!x.name.trim()) err(`(${what})`, `A ${what} needs a name.`);
    else if (xs.findIndex((y) => y.name.toLowerCase() === x.name.toLowerCase()) !== i) err(x.name, `Another ${what} is already called ${x.name}.`);
  });
  names(vpnGateways(t), "VPN gateway");
  names(localNetworkGateways(t), "local network gateway");
  names(vpnConnections(t), "connection");

  const vnetUse = new Map<string, string>();
  const gwIps = new Map<string, string>();
  for (const gw of vpnGateways(t)) {
    const vnet = vpnGatewayVnet(t, gw);
    if (!vnet) { err(gw.name, "The gateway's virtual network doesn't exist."); continue; }
    const other = vnetUse.get(vnet.id);
    if (other) err(gw.name, `${vnet.name} already has VPN gateway ${other}. A virtual network can have one VPN gateway (and one ExpressRoute gateway).`);
    vnetUse.set(vnet.id, gw.name);
    const spec = VPN_SKUS[gw.sku];
    if (!spec) { err(gw.name, `${gw.sku} isn't a VPN gateway SKU.`); continue; }
    const s = gatewaySubnet(t, vnet.id);
    if (!s) err(gw.name, `${vnet.name} needs a subnet named GatewaySubnet. "The gateway subnet must be named 'GatewaySubnet' to work properly."`);
    else {
      const where = `${vnet.name}/GatewaySubnet`;
      // settings: "/29 (applicable to the Basic SKU only), all other SKUs require a gateway subnet of size /27 or larger".
      if (gw.sku !== "Basic" && parseCidr(s.prefix).prefix > 27) err(gw.name, `${where} is /${parseCidr(s.prefix).prefix}; ${gw.sku} requires a gateway subnet of /27 or larger (/29 is for Basic only).`);
      // settings: "User-defined routes with a 0.0.0.0/0 destination and network security groups (NSGs) on the gateway subnet are not supported."
      const rt = s.routeTableId ? t.routeTables.find((r) => r.id === s.routeTableId) : undefined;
      if (rt?.routes.some((r) => r.prefix === "0.0.0.0/0")) err(where, `${rt.name} has a 0.0.0.0/0 route. User-defined routes with a 0.0.0.0/0 destination on the gateway subnet aren't supported.`);
      // settings: "If BGP route propagation is disabled, the gateway won't function."
      if (rt?.disableBgpRoutePropagation) err(where, `${rt.name} has gateway route propagation disabled. Route propagation should be enabled on the gateway subnet; if it's disabled, the gateway won't function.`);
      if (rt?.routes.some((r) => (r.nextHopType === "None" || r.nextHopType === "VirtualAppliance") && cidrsOverlap(r.prefix, s.prefix) && parseCidr(r.prefix).prefix >= parseCidr(s.prefix).prefix)) err(where, `${rt.name} has a route for the GatewaySubnet range to None or an appliance. Gateways with this configuration are blocked from being created.`);
    }
    if (spec.legacy) warn(gw.name, `${gw.sku} is slated for migration to the AZ SKUs and shouldn't be used for new VPN gateways. Use ${gw.sku}AZ.`);
    if (gw.sku === "Basic") warn(gw.name, "The Basic SKU shouldn't be used for production, has no BGP and no active-active, and can only be configured with PowerShell or the Azure CLI.");
    if (gw.activeActive && !spec.activeActive) err(gw.name, `${gw.sku} doesn't support active-active.`);
    if (gw.enableBgp && !spec.bgp) err(gw.name, `${gw.sku} doesn't support BGP.`);
    if (gw.asn !== undefined) { const bad = asnBad(gw.asn, true); if (bad) err(gw.name, bad); }
    // FAQ: "An Active-Active VPN Gateway has two gateway instances (Gateway0 and Gateway1), each with its own public IP."
    const want = gw.activeActive ? 2 : 1;
    if (gw.publicIps.length !== want) err(gw.name, gw.activeActive ? "An active-active gateway needs two public IP addresses, one per instance." : "An active-standby gateway has one public IP address.");
    for (const ip of gw.publicIps) {
      if (!isIp(ip)) err(gw.name, `${ip || "(empty)"} isn't a valid public IP address.`);
      else if (otherPublic.has(ip) || gwIps.has(ip)) err(gw.name, `Public IP ${ip} is already used by ${otherPublic.get(ip) ?? gwIps.get(ip)}.`);
      gwIps.set(ip, gw.name);
    }
    const conns = vpnConnections(t).filter((c) => c.vpnGatewayId === gw.id);
    if (conns.length > spec.tunnels) err(gw.name, `${gw.sku} supports up to ${spec.tunnels} site-to-site tunnels; ${gw.name} has ${conns.length} connections.`);
  }

  for (const l of localNetworkGateways(t)) {
    if (!isIp(l.gatewayIp)) err(l.name, `${l.gatewayIp || "(empty)"} isn't a valid IP address for the VPN device.`);
    for (const p of l.addressPrefixes) if (!isCidr(p)) err(l.name, `${p || "(empty)"} isn't a valid address prefix like 192.168.1.0/24.`);
    if (l.bgp) {
      // In PacketWalk the far side is often another simulated Azure gateway (the branch's local network gateway
      // describes vgw-hub). Its ASN can be 65515, which a real on-premises device can't use, so allow it there.
      const standsInForAzure = vpnGatewayByPublicIp(t, l.gatewayIp) && vpnGatewayAsn(vpnGatewayByPublicIp(t, l.gatewayIp)!) === l.bgp.asn;
      const bad = asnBad(l.bgp.asn, !!standsInForAzure);
      if (bad) err(l.name, `BGP: ${bad}`);
      if (!isIp(l.bgp.peerIp)) err(l.name, `BGP peer IP ${l.bgp.peerIp || "(empty)"} isn't a valid IP address.`);
      // FAQ: "Don't add the /32 route in the Address space field, because it's redundant."
      else if (l.addressPrefixes.includes(`${l.bgp.peerIp}/32`)) warn(l.name, `${l.bgp.peerIp}/32 is redundant: the gateway adds a host route to the BGP peer IP internally.`);
    }
    const used = vpnConnections(t).filter((c) => c.localNetworkGatewayId === l.id);
    // configure-bgp: with BGP only, the address space can be left empty; otherwise "you must enter every required prefix".
    if (!l.addressPrefixes.length && used.some((c) => !c.enableBgp)) err(l.name, `${l.name} has no address space, and ${used.filter((c) => !c.enableBgp).map((c) => c.name).join(", ")} doesn't use BGP, so nothing would route to the site.`);
  }

  for (const c of vpnConnections(t)) {
    const gw = vpnGateways(t).find((g) => g.id === c.vpnGatewayId);
    const l = localNetworkGateways(t).find((x) => x.id === c.localNetworkGatewayId);
    if (!gw) err(c.name, "The connection's VPN gateway doesn't exist.");
    if (!l) err(c.name, "The connection's local network gateway doesn't exist.");
    const key = sharedKeyProblem(c.sharedKey);
    if (key) err(c.name, key);
    if (!gw || !l) continue;
    if (c.enableBgp && !VPN_SKUS[gw.sku]?.bgp) err(c.name, `${gw.sku} doesn't support BGP.`);
    if (c.enableBgp && !gw.enableBgp) err(c.name, `Enable BGP on ${gw.name} (Configuration) before enabling it on a connection.`);
    if (c.enableBgp && !l.bgp) err(c.name, `${l.name} has no BGP settings; add the device's ASN and BGP peer IP first.`);
    if (vpnConnections(t).some((o) => o.id !== c.id && o.vpnGatewayId === c.vpnGatewayId && o.localNetworkGatewayId === c.localNetworkGatewayId)) err(c.name, `${gw.name} already has a connection to ${l.name}.`);
    // FAQ: "You can't have overlapping IP address ranges."
    for (const p of l.addressPrefixes.filter(isCidr)) {
      const clash = vpnGatewayVnets(t, gw).find((v) => v.addressSpaces.some((a) => cidrsOverlap(a, p)));
      if (clash) err(c.name, `${l.name}'s address space ${p} overlaps ${clash.name}. Connected networks can't have overlapping IP address ranges.`);
    }
    const st = connectionStatus(t, c);
    if (st.state !== "Connected") warn(c.name, `Not connected: ${st.reason}`);
    else if (st.bgp && st.bgp.state !== "Connected") warn(c.name, `BGP session down: ${st.bgp.reason}`);
  }
  return out;
}
