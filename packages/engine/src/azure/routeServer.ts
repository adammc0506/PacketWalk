// Azure Route Server: BGP peering with NVAs and route injection into VMs. It is control plane only:
// "Route Server operates only in the control plane and doesn't participate in data plane traffic
// forwarding" (Learn route-injection-in-spokes), so traffic goes straight to the BGP next hop.
//
// Learn pages used (quotes in the comments below):
//   route-server-faq, quickstart-create-route-server-portal, peer-route-server-with-virtual-appliance,
//   troubleshoot-route-server, route-injection-in-spokes, virtual-networks-udr-overview,
//   virtual-network-manage-peering.

import { cidrContains, ipToInt, parseCidr } from "../shared/ip";
import { findSubnet, link, peeredVnets, vmByIp } from "./model";
import { securityVerdict } from "./nsg";
import { effectiveRoutes, type EffectiveRoute } from "./routes";
import { tunnelRoutes, vpnGatewayAsn, vpnGatewayInVnet } from "./vpnGateway";
import type { BgpNetwork, RouteServer, RouteServerPeer, Topology, Vm, VNet, VpnGateway } from "./types";

/** FAQ: "Azure Route Server uses ASN 65515 by default." */
export const ROUTE_SERVER_ASN = 65515;

/** FAQ "Route Server limits". */
export const ROUTE_SERVER_LIMITS = { peers: 16, routesPerPeer: 4000, vnets: 500, prefixes: 10000 };

/** FAQ: "ASNs reserved by Azure: Public ASNs: 8074, 8075, 12076 - Private ASNs: 65515, 65517, 65518, 65519, 65520". */
export const AZURE_RESERVED_ASNS = [8074, 8075, 12076, 65515, 65517, 65518, 65519, 65520];

export const routeServers = (t: Topology): RouteServer[] => t.routeServers ?? [];

/** Why an NVA can't use this ASN, or undefined. FAQ "What Autonomous System Numbers (ASNs) can I use?". */
export function asnProblem(asn: number): string | undefined {
  if (!Number.isInteger(asn) || asn < 1) return `${asn} isn't a valid ASN.`;
  // FAQ: "Azure Route Server supports only 16-bit (2 bytes) ASNs."
  if (asn > 65535) return `${asn} is a 32-bit ASN; Azure Route Server supports only 16-bit (2 bytes) ASNs.`;
  if (AZURE_RESERVED_ASNS.includes(asn)) return `ASN ${asn} is reserved by Azure${asn === ROUTE_SERVER_ASN ? " (it's the Route Server's own ASN; the NVA's must be different)" : ""}.`;
  // FAQ: "ASNs reserved by IANA: 23456, 64496-64511, 65535-65551".
  if (asn === 23456 || (asn >= 64496 && asn <= 64511) || asn === 65535) return `ASN ${asn} is reserved by IANA.`;
  return undefined;
}

/** Simulated Standard public IPs for Route Servers, from 203.0.113.200 up. */
export function nextRouteServerPublicIp(used: Set<string>): string {
  let n = 200;
  while (used.has(`203.0.113.${n}`) && n < 254) n++;
  return `203.0.113.${n}`;
}

export function routeServerVnet(t: Topology, rs: RouteServer): VNet | undefined {
  return findSubnet(t, rs.subnetId)?.vnet;
}

/**
 * The two BGP peer IPs (virtualRouterIps). Learn's portal quickstart puts RouteServerSubnet at
 * 10.0.1.0/26 and its BGP tutorial peers the NVA with 10.0.1.4 and 10.0.1.5: the subnet's first two
 * usable addresses.
 */
export function routeServerIps(t: Topology, rs: RouteServer): string[] {
  const loc = findSubnet(t, rs.subnetId);
  if (!loc) return [];
  const net = parseCidr(loc.subnet.prefix).network;
  const ip = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
  return [ip(net + 4), ip(net + 5)];
}

/** The Route Server in a VNet (FAQ: "You can create only one Route Server in a virtual network."). */
export function routeServerInVnet(t: Topology, vnetId: string): RouteServer | undefined {
  return routeServers(t).find((rs) => routeServerVnet(t, rs)?.id === vnetId);
}

/** Is this IP one of a Route Server's BGP peer IPs? */
export function routeServerAt(t: Topology, ip: string): RouteServer | undefined {
  return routeServers(t).find((rs) => routeServerIps(t, rs).includes(ip));
}

export type SessionState = "Established" | "Connecting";

export interface InstanceSession {
  /** The Route Server instance's BGP peer IP. */
  ip: string;
  state: SessionState;
  /** Why the session isn't up. */
  reason?: string;
}

export interface LearnedRoute {
  prefix: string;
  nextHop: string;
  /** The full AS path as Route Server receives it (the NVA's ASN first). */
  asPath: number[];
  /** Set when Route Server drops the route. */
  rejected?: string;
}

export interface PeerStatus {
  peer: RouteServerPeer;
  vm?: Vm;
  sessions: InstanceSession[];
  /** True when at least one session is up. */
  up: boolean;
  /** Routes the NVA advertises (empty when no session is up). */
  routes: LearnedRoute[];
}

/** VNets whose VMs get a Route Server's routes and whose address spaces it advertises: its own, plus peered VNets using it as their remote gateway. */
export function routeServerVnets(t: Topology, rs: RouteServer): VNet[] {
  const hub = routeServerVnet(t, rs);
  if (!hub) return [];
  return [hub, ...peeredVnets(t, hub.id).filter((v) => usesRemoteRouteServer(t, v.id)?.id === rs.id)];
}

/**
 * The Route Server a VNet uses through peering, if any. Learn (route-injection-in-spokes): "Virtual network
 * peering must have Use the remote virtual network's gateway or Route Server enabled on the spoke peering";
 * Learn (virtual-network-manage-peering): that option needs the peered VNet to "enable 'Allow gateway in
 * ... to forward traffic'" and to have a gateway or route server.
 */
export function usesRemoteRouteServer(t: Topology, vnetId: string): RouteServer | undefined {
  for (const hub of peeredVnets(t, vnetId)) {
    const out = link(t, vnetId, hub.id);
    const back = link(t, hub.id, vnetId);
    if (!out?.useRemoteGateways || !back?.allowGatewayTransit) continue;
    const rs = routeServerInVnet(t, hub.id);
    if (rs) return rs;
  }
  return undefined;
}

/** Is the VM in the Route Server's VNet or a directly peered one? FAQ: "An NVA in a spoke virtual network can establish a BGP peering with Azure Route Server in the hub virtual network when the spoke and hub virtual networks are peered." */
function reachableVnet(t: Topology, rs: RouteServer, vm: Vm): boolean {
  const hub = routeServerVnet(t, rs);
  const at = findSubnet(t, vm.subnetId)?.vnet;
  return !!hub && !!at && (hub.id === at.id || peeredVnets(t, hub.id).some((v) => v.id === at.id));
}

/** The state of one BGP session between a peer and one Route Server instance. */
function session(t: Topology, rs: RouteServer, peer: RouteServerPeer, vm: Vm | undefined, ip: string): InstanceSession {
  const down = (reason: string): InstanceSession => ({ ip, state: "Connecting", reason });
  if (!vm) return down(`No machine has ${peer.peerIp}.`);
  if (!reachableVnet(t, rs, vm)) return down(`${vm.name} isn't in ${routeServerVnet(t, rs)?.name ?? "the Route Server's VNet"} or a VNet peered with it.`);
  if (!vm.bgp) return down(`${vm.name} isn't running a BGP router.`);
  const n = vm.bgp.neighbors.find((x) => x.ip === ip);
  if (!n) return down(`${vm.name} has no BGP neighbor ${ip}. Learn: "Peer the NVA with both route server instance IPs".`);
  if (n.remoteAsn !== ROUTE_SERVER_ASN) return down(`${vm.name} expects ${ip} to be AS ${n.remoteAsn}, but Route Server is AS ${ROUTE_SERVER_ASN}.`);
  if (vm.bgp.asn === ROUTE_SERVER_ASN) return down(`${vm.name} uses AS ${ROUTE_SERVER_ASN}, the Route Server's own ASN; eBGP needs a different ASN.`);
  if (vm.bgp.asn !== peer.peerAsn) return down(`The peer is configured with AS ${peer.peerAsn}, but ${vm.name}'s router is AS ${vm.bgp.asn} (remote AS mismatch).`);
  // Learn (troubleshoot-route-server): a UDR on the NVA's subnet "can impact the BGP peering between the
  // ... NVA and Route Server". The path to the instance must stay inside the VNet or peering.
  const r = bestRoute(effectiveRoutes(t, vm.subnetId, { bgp: false }), ip);
  if (!r || (r.nextHopType !== "VnetLocal" && r.nextHopType !== "VNetPeering")) {
    return down(`${vm.name}'s subnet sends ${ip} to ${r ? `${r.nextHopType}${r.nextHopIp ? ` ${r.nextHopIp}` : ""} (${r.name})` : "nowhere"}, so BGP can't reach the Route Server. Learn: add a UDR for the RouteServerSubnet's range with next hop VirtualNetwork.`);
  }
  // BGP is TCP 179 in either direction. RouteServerSubnet can't have an NSG, so only the NVA's NSGs count.
  const out = securityVerdict(t, vm, { srcIp: vm.privateIp ?? "", dstIp: ip, protocol: "Tcp", port: 179 }, "Outbound");
  const inn = securityVerdict(t, vm, { srcIp: ip, dstIp: vm.privateIp ?? "", protocol: "Tcp", port: 179 }, "Inbound");
  if (!out.allowed && !inn.allowed) {
    const rule = out.decisive ? `${out.decisive.nsg.name}/${out.decisive.decision.rule}` : "an NSG";
    return down(`${rule} blocks BGP (TCP 179) between ${vm.name} and ${ip}.`);
  }
  if (vm.bgp.networks.length > ROUTE_SERVER_LIMITS.routesPerPeer) return down(`${vm.name} advertises ${vm.bgp.networks.length} routes. FAQ: "If your NVA advertises more routes than the limit (${ROUTE_SERVER_LIMITS.routesPerPeer}), the BGP session gets dropped."`);
  return { ip, state: "Established" };
}

function learned(vm: Vm, n: BgpNetwork): LearnedRoute {
  const asPath = [vm.bgp!.asn, ...(n.asPath ?? [])];
  const r: LearnedRoute = { prefix: n.prefix, nextHop: n.nextHop || vm.privateIp || "", asPath };
  // FAQ: a route "that already contains 65515 in the BGP AS_PATH attribute ... rejects the route as part of standard BGP loop prevention".
  if (asPath.includes(ROUTE_SERVER_ASN)) r.rejected = `AS path contains ${ROUTE_SERVER_ASN} (BGP loop prevention).`;
  // Learn (troubleshoot-route-server): "Azure Route Server drops routes with an ASN of 0 in the AS-Path."
  else if (asPath.includes(0)) r.rejected = "AS path contains ASN 0.";
  return r;
}

/** BGP sessions and learned routes for every peer of a Route Server. */
export function peerStatuses(t: Topology, rs: RouteServer): PeerStatus[] {
  const ips = routeServerIps(t, rs);
  return rs.peers.map((peer) => {
    const vm = vmByIp(t, peer.peerIp);
    const sessions = ips.map((ip) => session(t, rs, peer, vm, ip));
    const up = sessions.some((s) => s.state === "Established");
    return { peer, vm, sessions, up, routes: up && vm?.bgp ? vm.bgp.networks.map((n) => learned(vm, n)) : [] };
  });
}

export interface RouteExchange {
  /** True when Route Server and the VPN gateway exchange routes. */
  active: boolean;
  gateway?: VpnGateway;
  /** Why not. */
  reason?: string;
}

/**
 * Route exchange between a Route Server's NVAs and the VPN gateway in the same VNet. FAQ: "By default, Azure
 * Route Server doesn't propagate routes it receives from an NVA and a virtual network gateway to each other.
 * The Route Server exchanges these routes after you enable branch-to-branch in it." FAQ: "Azure VPN gateway
 * must be configured in active-active mode and have the ASN set to 65515." FAQ: "It's not a requirement to have
 * BGP enabled on the VPN gateway to communicate with the Route Server." ExpressRoute isn't simulated.
 */
export function routeExchange(t: Topology, rs: RouteServer): RouteExchange {
  const vnet = routeServerVnet(t, rs);
  const gateway = vnet ? vpnGatewayInVnet(t, vnet.id) : undefined;
  if (!gateway) return { active: false, reason: `${vnet?.name ?? "The VNet"} has no VPN gateway.` };
  if (!rs.branchToBranch) return { active: false, gateway, reason: `Branch-to-branch is disabled on ${rs.name}, so it doesn't propagate routes between its NVAs and ${gateway.name}.` };
  if (!gateway.activeActive) return { active: false, gateway, reason: `${gateway.name} is active-standby. An Azure VPN gateway must be configured in active-active mode to work with Route Server.` };
  if (vpnGatewayAsn(gateway) !== ROUTE_SERVER_ASN) return { active: false, gateway, reason: `${gateway.name} uses AS ${vpnGatewayAsn(gateway)}. An Azure VPN gateway must have the ASN set to ${ROUTE_SERVER_ASN} to work with Route Server.` };
  return { active: true, gateway };
}

/** The Route Server whose NVA routes a VPN gateway gets (and re-advertises over its BGP connections), if the exchange is on. */
export function exchangeForGateway(t: Topology, gw: VpnGateway): { rs: RouteServer; exchange: RouteExchange } | undefined {
  const rs = routeServerInVnet(t, gw.vnetId);
  return rs ? { rs, exchange: routeExchange(t, rs) } : undefined;
}

export interface RouteServerAdvert {
  prefix: string;
  /** Where the prefix comes from: a VNet name, or the VPN gateway (branch-to-branch). */
  from: string;
  asPath: number[];
}

/**
 * What Route Server advertises to its NVA peers: the address spaces of its VNet and of peered VNets using it
 * (FAQ), plus, with branch-to-branch, the VPN gateway's routes (its local network gateway prefixes and what it
 * learned over BGP), behind Route Server's own ASN.
 */
export function routeServerAdvertised(t: Topology, rs: RouteServer): RouteServerAdvert[] {
  const out: RouteServerAdvert[] = routeServerVnets(t, rs).flatMap((v) => v.addressSpaces.map((prefix) => ({ prefix, from: v.name, asPath: [ROUTE_SERVER_ASN] })));
  const ex = routeExchange(t, rs);
  if (ex.active && ex.gateway) {
    for (const r of tunnelRoutes(t, ex.gateway)) {
      // VPN FAQ: the host route to the on-premises BGP peer IP is added "internally"; it isn't a branch prefix.
      const lng = (t.localNetworkGateways ?? []).find((l) => l.id === r.connection.localNetworkGatewayId);
      if (lng?.bgp && r.prefix === `${lng.bgp.peerIp}/32`) continue;
      if (out.some((o) => o.prefix === r.prefix)) continue;
      out.push({ prefix: r.prefix, from: `${ex.gateway.name} (${r.connection.name})`, asPath: [ROUTE_SERVER_ASN, ...(r.asPath ?? [])] });
    }
  }
  return out;
}

export interface ProgrammedRoute {
  prefix: string;
  nextHop: string;
  asPath: number[];
  peer: string;
}

/**
 * Routes Route Server programs into VMs: valid learned routes, best AS path per prefix. FAQ: with the
 * same AS path length it "programs multiple copies of the route, each with a different next hop" (ECMP);
 * "if one NVA sends the route with a shorter AS path length ... only programs the route that has the next
 * hop set to this NVA".
 */
export function programmedRoutes(t: Topology, rs: RouteServer): ProgrammedRoute[] {
  const all = peerStatuses(t, rs).flatMap((p) => p.routes.filter((r) => !r.rejected).map((r) => ({ prefix: normalPrefix(r.prefix), nextHop: r.nextHop, asPath: r.asPath, peer: p.peer.name })));
  const out: ProgrammedRoute[] = [];
  for (const prefix of [...new Set(all.map((r) => r.prefix))]) {
    const cands = all.filter((r) => r.prefix === prefix);
    const best = Math.min(...cands.map((r) => r.asPath.length));
    const seen = new Set<string>();
    for (const r of cands.filter((c) => c.asPath.length === best).sort((a, b) => ipToInt(a.nextHop) - ipToInt(b.nextHop))) {
      if (seen.has(r.nextHop)) continue;
      seen.add(r.nextHop);
      out.push(r);
    }
  }
  return out;
}

const normalPrefix = (p: string) => p.trim();

/**
 * BGP routes in a subnet's effective routes. Learn (virtual-networks-udr-overview): "a separate route is
 * added to the route table of all subnets in a virtual network for each advertised prefix ... with
 * Virtual network gateway listed as the source and next hop type." Learn (route-injection-in-spokes):
 * "Disabling 'Propagate gateway routes' also prevents spoke subnets from dynamically learning routes
 * from Route Server."
 */
export function bgpRoutesForSubnet(t: Topology, subnetId: string): EffectiveRoute[] {
  const loc = findSubnet(t, subnetId);
  if (!loc || loc.subnet.name === "RouteServerSubnet") return [];
  const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
  if (table?.disableBgpRoutePropagation) return [];
  const rs = routeServerInVnet(t, loc.vnet.id) ?? usesRemoteRouteServer(t, loc.vnet.id);
  if (!rs) return [];
  const prog = programmedRoutes(t, rs).filter((r) => isPrefix(r.prefix));
  return prog.map((r) => ({
    source: "VirtualNetworkGateway" as const,
    state: "Active" as const,
    prefix: r.prefix,
    nextHopType: "VirtualNetworkGateway" as const,
    nextHopIp: r.nextHop,
    name: `${rs.name} (from ${r.peer}, AS path ${r.asPath.join(" ")})`,
    ecmp: prog.filter((x) => x.prefix === r.prefix).length,
  }));
}

const isPrefix = (p: string) => /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(p);

/** Longest prefix over active routes (no BGP special cases; used for the NVA-to-Route-Server check). */
function bestRoute(routes: EffectiveRoute[], ip: string): EffectiveRoute | undefined {
  let best: EffectiveRoute | undefined;
  for (const r of routes) {
    if (r.state !== "Active" || !cidrContains(r.prefix, ip)) continue;
    if (!best || parseCidr(r.prefix).prefix > parseCidr(best.prefix).prefix || (parseCidr(r.prefix).prefix === parseCidr(best.prefix).prefix && r.source === "User")) best = r;
  }
  return best;
}

/** Validation for Route Servers, their peers, NVA BGP configs and the gateway-transit peering options. */
export function routeServerIssues(t: Topology) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);

  const names = routeServers(t).map((r) => r.name.toLowerCase());
  routeServers(t).forEach((r, i) => { if (names.indexOf(r.name.toLowerCase()) !== i) err(r.name, `Another Route Server is already called ${r.name}.`); });
  const vnetUse = new Map<string, string>();
  const otherPublic = new Map<string, string>();
  for (const f of t.firewalls ?? []) otherPublic.set(f.publicIp, f.name);
  for (const lb of t.loadBalancers ?? []) for (const f of lb.frontends) if (f.publicIp) otherPublic.set(f.publicIp, lb.name);
  for (const ng of t.natGateways ?? []) for (const ip of ng.publicIps) otherPublic.set(ip, ng.name);
  for (const g of t.appGateways ?? []) if (g.publicIp) otherPublic.set(g.publicIp, g.name);
  const rsIps = new Map<string, string>();

  for (const rs of routeServers(t)) {
    if (!rs.name.trim()) err("(Route Server)", "A Route Server needs a name.");
    const loc = findSubnet(t, rs.subnetId);
    if (!loc) { err(rs.name, "The Route Server's subnet doesn't exist."); continue; }
    const where = `${loc.vnet.name}/${loc.subnet.name}`;
    // Learn (quickstart): "The subnet must be named RouteServerSubnet." "The subnet must be a minimum of /26 or larger."
    if (loc.subnet.name !== "RouteServerSubnet") err(rs.name, `Route Server must be deployed in a dedicated subnet called RouteServerSubnet, not ${loc.subnet.name}.`);
    if (parseCidr(loc.subnet.prefix).prefix > 26) err(rs.name, `${where} is /${parseCidr(loc.subnet.prefix).prefix}; the subnet must be a minimum of /26 or larger.`);
    // FAQ: no NSG and no UDR on RouteServerSubnet.
    if (loc.subnet.nsgId) err(where, "Azure Route Server doesn't support network security group association to the RouteServerSubnet subnet.");
    if (loc.subnet.routeTableId) err(where, "Azure Route Server doesn't support configuring a user-defined route (UDR) on the RouteServerSubnet subnet.");
    const other = vnetUse.get(loc.vnet.id);
    if (other) err(rs.name, `${loc.vnet.name} already has Route Server ${other}. You can create only one Route Server in a virtual network.`);
    vnetUse.set(loc.vnet.id, rs.name);
    // Learn (quickstart): "A Standard public IP address is required".
    if (!isIp(rs.publicIp)) err(rs.name, "A Route Server needs a Standard public IP address.");
    else if (otherPublic.has(rs.publicIp) || rsIps.has(rs.publicIp)) err(rs.name, `Public IP ${rs.publicIp} is already used by ${otherPublic.get(rs.publicIp) ?? rsIps.get(rs.publicIp)}.`);
    rsIps.set(rs.publicIp, rs.name);

    if (rs.peers.length > ROUTE_SERVER_LIMITS.peers) err(rs.name, `A Route Server supports up to ${ROUTE_SERVER_LIMITS.peers} BGP peers.`);
    const peerNames = rs.peers.map((p) => p.name.toLowerCase());
    const peerIps = rs.peers.map((p) => p.peerIp);
    rs.peers.forEach((p, i) => {
      const r = `${rs.name}/${p.name}`;
      if (!p.name.trim()) err(rs.name, "A BGP peer needs a name.");
      if (peerNames.indexOf(p.name.toLowerCase()) !== i) err(r, `${rs.name} already has a peer called ${p.name}.`);
      if (!isIp(p.peerIp)) { err(r, `${p.peerIp || "(empty)"} isn't a valid IPv4 address.`); return; }
      if (peerIps.indexOf(p.peerIp) !== i) err(r, `${rs.name} already peers with ${p.peerIp}.`);
      const bad = asnProblem(p.peerAsn);
      if (bad) err(r, bad);
      const vm = vmByIp(t, p.peerIp);
      if (vm && !reachableVnet(t, rs, vm)) warn(r, `${vm.name} isn't in ${loc.vnet.name} or a VNet peered with it, so the BGP session can't come up.`);
      if (!vm) warn(r, `No VM has ${p.peerIp}, so this peer stays Connecting.`);
    });

    // FAQ: "Azure VPN gateway must be configured in active-active mode and have the ASN set to 65515."
    const gw = vpnGatewayInVnet(t, loc.vnet.id);
    if (gw && (!gw.activeActive || vpnGatewayAsn(gw) !== ROUTE_SERVER_ASN)) {
      const ex = routeExchange(t, rs);
      warn(rs.name, `${gw.name} doesn't meet Route Server's requirements (active-active mode, ASN ${ROUTE_SERVER_ASN})${rs.branchToBranch ? `, so branch-to-branch exchanges no routes: ${ex.reason}` : "."}`);
    }

    // Learn (troubleshoot-route-server): an advertised 0.0.0.0/0 is programmed "for all the virtual machines
    // (VMs) in the virtual network including the NVA itself"; the NVA's subnet needs a UDR to override it.
    for (const pr of programmedRoutes(t, rs).filter((x) => x.prefix === "0.0.0.0/0")) {
      const nva = vmByIp(t, pr.nextHop);
      if (!nva) continue;
      const own = effectiveRoutes(t, nva.subnetId).find((x) => x.prefix === "0.0.0.0/0" && x.source === "User" && x.state === "Active");
      if (!own && bgpRoutesForSubnet(t, nva.subnetId).length) warn(`${rs.name}/${pr.peer}`, `${nva.name} advertises 0.0.0.0/0, and Route Server programs it into ${nva.name}'s own subnet too, so its internet traffic loops back to itself. Attach a route table with 0.0.0.0/0 → Internet to its subnet.`);
    }
  }

  // NVA BGP routers (in-guest config).
  for (const vm of t.vms) {
    if (!vm.bgp) continue;
    const bad = asnProblem(vm.bgp.asn);
    if (bad) warn(vm.name, `BGP router: ${bad}`);
    for (const n of vm.bgp.neighbors) if (!isIp(n.ip)) err(vm.name, `BGP neighbor ${n.ip || "(empty)"} isn't a valid IP address.`);
    for (const n of vm.bgp.networks) {
      if (!isPrefix(n.prefix) || parseCidr(n.prefix).prefix > 32) err(vm.name, `Advertised network ${n.prefix || "(empty)"} isn't a valid prefix like 172.16.1.0/24.`);
      if (n.nextHop && !isIp(n.nextHop)) err(vm.name, `Next hop ${n.nextHop} isn't a valid IP address.`);
    }
    const advertisesSelf = vm.bgp.networks.some((n) => !n.nextHop || n.nextHop === vm.privateIp);
    const peered = routeServers(t).some((rs) => rs.peers.some((p) => p.peerIp === vm.privateIp));
    if (peered && advertisesSelf && !vm.ipForwarding) warn(vm.name, `${vm.name} advertises routes with itself as the next hop but IP forwarding is off on its NIC, so it drops the traffic it attracts.`);
  }

  // Gateway transit options on peerings (Learn virtual-network-manage-peering).
  const hasGateway = (vnetId: string) => !!routeServerInVnet(t, vnetId) || !!vpnGatewayInVnet(t, vnetId) || (t.erGateways ?? []).some((g) => g.vnetId === vnetId);
  for (const v of t.vnets) {
    const using = t.peerings.filter((p) => p.localVnetId === v.id && p.useRemoteGateways);
    if (using.length > 1) err(v.name, `"Use the remote virtual network's gateway or Route Server" can be enabled in only one of ${v.name}'s peerings (${using.map((p) => p.name).join(", ")}).`);
  }
  for (const p of t.peerings) {
    const local = t.vnets.find((v) => v.id === p.localVnetId);
    const remote = t.vnets.find((v) => v.id === p.remoteVnetId);
    if (!local || !remote) continue;
    if (p.allowGatewayTransit && !hasGateway(local.id)) err(p.name, `Gateway transit needs a gateway or route server in ${local.name}.`);
    if (p.useRemoteGateways) {
      if (!hasGateway(remote.id)) err(p.name, `${remote.name} has no gateway or route server to use.`);
      else if (!link(t, remote.id, local.id)?.allowGatewayTransit) err(p.name, `${remote.name}'s peering to ${local.name} must allow gateway transit ("Allow gateway or route server in ${remote.name} to forward traffic") before ${local.name} can use its remote gateway or Route Server.`);
      // Learn (route-injection-in-spokes): "where each spoke hosts its own Route Server, disable this setting".
      // Learn (virtual-network-manage-peering): the remote-gateway option can't be used when the VNet has its own gateway.
      if (vpnGatewayInVnet(t, local.id) || (t.erGateways ?? []).some((g) => g.vnetId === local.id)) err(p.name, `${local.name} has its own ${vpnGatewayInVnet(t, local.id) ? "VPN" : "ExpressRoute"} gateway, so it can't use ${remote.name}'s remote gateway.`);
      else if (hasGateway(local.id)) warn(p.name, `${local.name} has its own Route Server, which its VMs keep using; Learn says to disable "Use the remote virtual network's gateway or Route Server" when a VNet hosts its own.`);
    }
  }
  return out;
}
