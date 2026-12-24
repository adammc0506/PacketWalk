// Azure ExpressRoute: circuits with Azure private peering, ExpressRoute virtual network gateways and
// the connections that link them, plus coexistence with a VPN gateway in the same VNet.
//
// PacketWalk has no provider network or real on-premises routers, so:
// - the connectivity provider is simulated: a new circuit is NotProvisioned until you press "provision"
//   (Learn expressroute-workflows: the provider sets serviceProviderProvisioningState);
// - the customer edge (CE) router is a VM that stands in for on-premises: it runs the in-guest BGP router
//   (`Vm.bgp`) with the circuit's two Microsoft (MSEE) peering addresses as neighbors, remote AS 12076. The
//   provider link lands on that VM; it isn't the VM's NIC, so NSGs don't filter BGP or traffic on that link.
// Traffic and routes then flow: VM -> ExpressRoute gateway -> circuit -> CE VM -> on-premises subnet, and back.
//
// Learn pages used (quotes below): expressroute-about-virtual-network-gateways, expressroute-routing,
// expressroute-howto-coexist-resource-manager, virtual-networks-udr-overview, expressroute-faq.
// Not simulated yet: Microsoft peering, Global Reach, FastPath, VNet-to-VNet traffic over a circuit (off by
// default, Learn: "Virtual network-to-virtual network connectivity over an ExpressRoute circuit is disabled by
// default"), authorizations across subscriptions, route filters, Route Server route exchange with ExpressRoute.

import { cidrContains, cidrsOverlap, intToIp, parseCidr } from "../shared/ip";
import { findSubnet, link, peeredVnets } from "./model";
import type { EffectiveRoute } from "./routes";
import type { ErConnection, ErGateway, ErGatewaySku, ExpressRouteCircuit, Topology, VNet, Vm } from "./types";
import { gatewaySubnet, vpnGatewayInVnet } from "./vpnGateway";

/** expressroute-routing: "Microsoft uses AS 12076 for Azure private and Microsoft peering." */
export const MICROSOFT_ASN = 12076;

/** expressroute-routing: "up to 4,000 IPv4 prefixes ... through the Azure private peering. You can increase this limit to 10,000 IPv4 prefixes by enabling the ExpressRoute premium add-on." */
export const ER_PREFIX_LIMIT = { Local: 4000, Standard: 4000, Premium: 10000 } as const;

/** Provider circuit bandwidths offered in the portal (Mbps). */
export const ER_BANDWIDTHS = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

/** Simulated provider and peering locations (no real provider names). */
export const ER_PROVIDERS = ["Simulated Carrier"];
export const ER_PEERING_LOCATIONS = ["London", "Amsterdam", "Dublin", "Frankfurt"];

/**
 * expressroute-about-virtual-network-gateways, "Feature support by gateway SKU" and "Maximum supported limits":
 * maximum circuit connections, routes learned by the gateway, and whether FastPath is supported.
 */
export const ER_GATEWAY_SKUS: Record<ErGatewaySku, { connections: number; routes: number; mbps: number; az: boolean; fastPath: boolean }> = {
  Standard: { connections: 4, routes: 4000, mbps: 1000, az: false, fastPath: false },
  HighPerformance: { connections: 8, routes: 9500, mbps: 2000, az: false, fastPath: false },
  UltraPerformance: { connections: 16, routes: 9500, mbps: 10000, az: false, fastPath: true },
  ErGw1AZ: { connections: 4, routes: 4000, mbps: 1000, az: true, fastPath: false },
  ErGw2AZ: { connections: 8, routes: 9500, mbps: 2000, az: true, fastPath: false },
  ErGw3AZ: { connections: 16, routes: 9500, mbps: 10000, az: true, fastPath: true },
};
export const NEW_ER_SKUS: ErGatewaySku[] = ["ErGw1AZ", "ErGw2AZ", "ErGw3AZ"];

export const erCircuits = (t: Topology): ExpressRouteCircuit[] => t.erCircuits ?? [];
export const erGateways = (t: Topology): ErGateway[] => t.erGateways ?? [];
export const erConnections = (t: Topology): ErConnection[] => t.erConnections ?? [];

/** A stable, GUID-shaped service key for a circuit (simulated). */
export function circuitServiceKey(seed: string): string {
  let h = 0x811c9dc5;
  const hex: string[] = [];
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ k, 0x01000193);
    hex.push((h >>> 0).toString(16).padStart(8, "0"));
  }
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);
const isCidr = (s: string) => { const [ip, p] = s.split("/"); return !!ip && isIp(ip) && /^\d{1,2}$/.test(p ?? "") && Number(p) <= 32; };
const isSlash30 = (s: string) => isCidr(s) && parseCidr(s).prefix === 30;

/**
 * The peering addresses of each link. expressroute-routing: "For each of the /30 subnets, use the first IP
 * address of the /30 subnet for your router. Microsoft uses the second IP address of the /30 subnet to set up
 * a BGP session." (192.168.100.128/30: provider .129, Microsoft .130.)
 */
export function peeringAddresses(c: ExpressRouteCircuit): { link: "Primary" | "Secondary"; customer: string; microsoft: string }[] {
  const p = c.privatePeering;
  if (!p) return [];
  const out: { link: "Primary" | "Secondary"; customer: string; microsoft: string }[] = [];
  for (const [l, prefix] of [["Primary", p.primaryPrefix], ["Secondary", p.secondaryPrefix]] as const) {
    if (!isSlash30(prefix)) continue;
    const n = parseCidr(prefix).network;
    out.push({ link: l, customer: intToIp(n + 1), microsoft: intToIp(n + 2) });
  }
  return out;
}

/** The ASN problem for a customer edge's private peering ASN, or undefined. */
export function peerAsnProblem(asn: number): string | undefined {
  // expressroute-routing: "ExpressRoute supports both 16-bit and 32-bit AS numbers."
  if (!Number.isInteger(asn) || asn < 1 || asn > 4294967294) return `${asn} isn't a valid ASN.`;
  if (asn === MICROSOFT_ASN) return `AS ${MICROSOFT_ASN} is Microsoft's own ASN; your edge router needs a different one.`;
  // expressroute-routing: "Microsoft reserves ASNs from 65,515 to 65,520 for internal use."
  if (asn >= 65515 && asn <= 65520) return `ASN ${asn} is reserved: Microsoft reserves ASNs from 65,515 to 65,520 for internal use.`;
  return undefined;
}

export interface EdgeSession {
  link: "Primary" | "Secondary";
  microsoftIp: string;
  state: "Established" | "Idle";
  reason?: string;
}

export interface CircuitEdge {
  /** The VM acting as the customer edge router (its BGP neighbors are the circuit's MSEE addresses). */
  vm?: Vm;
  sessions: EdgeSession[];
  /** At least one BGP session is up. */
  up: boolean;
  /** Why no session can come up (circuit-level). */
  reason?: string;
}

/** The customer edge router of a circuit and the state of its two BGP sessions with the MSEEs. */
export function circuitEdge(t: Topology, c: ExpressRouteCircuit): CircuitEdge {
  const down = (reason: string, vm?: Vm): CircuitEdge => ({ vm, sessions: [], up: false, reason });
  if (c.providerState !== "Provisioned") return down(`The provider hasn't provisioned ${c.name} yet (provider status NotProvisioned). Give the provider the service key; in PacketWalk, press "Provision (simulated provider)".`);
  const p = c.privatePeering;
  if (!p) return down(`Azure private peering isn't configured on ${c.name}.`);
  if (p.state === "Disabled") return down(`Azure private peering is disabled on ${c.name}.`);
  const addrs = peeringAddresses(c);
  if (!addrs.length) return down("The private peering's primary and secondary subnets must be /30 subnets.");
  const vm = t.vms.find((v) => v.bgp?.neighbors.some((n) => addrs.some((a) => a.microsoft === n.ip)));
  if (!vm) return down(`No edge router peers with the MSEEs. Configure your on-premises router (a VM running BGP in PacketWalk) with neighbors ${addrs.map((a) => a.microsoft).join(" and ")}, remote AS ${MICROSOFT_ASN}.`);
  const bgp = vm.bgp!;
  const limit = ER_PREFIX_LIMIT[c.tier];
  const sessions = addrs.map((a): EdgeSession => {
    const idle = (reason: string): EdgeSession => ({ link: a.link, microsoftIp: a.microsoft, state: "Idle", reason });
    const n = bgp.neighbors.find((x) => x.ip === a.microsoft);
    if (!n) return idle(`${vm.name} has no BGP neighbor ${a.microsoft}. expressroute-routing: "You must set up both BGP sessions for the availability SLA to be valid."`);
    if (n.remoteAsn !== MICROSOFT_ASN) return idle(`${vm.name} expects ${a.microsoft} to be AS ${n.remoteAsn}, but Microsoft's edge is AS ${MICROSOFT_ASN}.`);
    if (bgp.asn !== p.peerAsn) return idle(`The private peering is configured with peer ASN ${p.peerAsn}, but ${vm.name}'s router is AS ${bgp.asn} (remote AS mismatch).`);
    const asnBad = peerAsnProblem(bgp.asn);
    if (asnBad) return idle(asnBad);
    // expressroute-routing: "The BGP session drops if the number of prefixes exceeds the limit."
    if (bgp.networks.length > limit) return idle(`${vm.name} advertises ${bgp.networks.length} prefixes; ${c.tier} private peering accepts up to ${limit}, and the BGP session drops if the number of prefixes exceeds the limit.`);
    return { link: a.link, microsoftIp: a.microsoft, state: "Established" };
  });
  return { vm, sessions, up: sessions.some((s) => s.state === "Established") };
}

/** Is this VM the up customer edge of any circuit? */
export function circuitsOfEdge(t: Topology, vm: Vm): ExpressRouteCircuit[] {
  if (!vm.bgp) return [];
  return erCircuits(t).filter((c) => { const e = circuitEdge(t, c); return e.up && e.vm?.id === vm.id; });
}

export interface CircuitRoute {
  prefix: string;
  /** The customer router's peering address (primary link). */
  nextHop: string;
  asPath: number[];
  rejected?: string;
}

/** Routes the circuit's private peering learns from the customer edge (its route table, simplified). */
export function circuitRoutes(t: Topology, c: ExpressRouteCircuit): CircuitRoute[] {
  const e = circuitEdge(t, c);
  if (!e.up || !e.vm?.bgp) return [];
  const nextHop = peeringAddresses(c).find((a) => e.sessions.some((s) => s.link === a.link && s.state === "Established"))?.customer ?? "";
  return e.vm.bgp.networks.map((n) => {
    const asPath = [e.vm!.bgp!.asn, ...(n.asPath ?? [])];
    const r: CircuitRoute = { prefix: n.prefix, nextHop, asPath };
    // Standard eBGP loop prevention: a route whose AS path already holds Microsoft's ASN is dropped.
    if (asPath.includes(MICROSOFT_ASN)) r.rejected = `AS path contains ${MICROSOFT_ASN} (BGP loop prevention).`;
    return r;
  });
}

export const erGatewayVnet = (t: Topology, gw: ErGateway): VNet | undefined => t.vnets.find((v) => v.id === gw.vnetId);
export const erGatewayInVnet = (t: Topology, vnetId: string): ErGateway | undefined => erGateways(t).find((g) => g.vnetId === vnetId);

/** The ExpressRoute gateway a spoke uses through peering (spoke: use remote gateways; hub: gateway transit). */
export function usesRemoteErGateway(t: Topology, vnetId: string): ErGateway | undefined {
  for (const hub of peeredVnets(t, vnetId)) {
    if (!link(t, vnetId, hub.id)?.useRemoteGateways || !link(t, hub.id, vnetId)?.allowGatewayTransit) continue;
    const gw = erGatewayInVnet(t, hub.id);
    if (gw) return gw;
  }
  return undefined;
}

export const erGatewayForVnet = (t: Topology, vnetId: string): ErGateway | undefined => erGatewayInVnet(t, vnetId) ?? usesRemoteErGateway(t, vnetId);

/** VNets behind an ExpressRoute gateway: its own plus spokes using it through gateway transit. */
export function erGatewayVnets(t: Topology, gw: ErGateway): VNet[] {
  const hub = erGatewayVnet(t, gw);
  if (!hub) return [];
  return [hub, ...peeredVnets(t, hub.id).filter((v) => usesRemoteErGateway(t, v.id)?.id === gw.id)];
}

/** The gateway's own address in GatewaySubnet (PacketWalk uses the first usable address, .4). */
export function erGatewayIp(t: Topology, gw: ErGateway): string | undefined {
  const s = gatewaySubnet(t, gw.vnetId);
  return s ? intToIp(parseCidr(s.prefix).network + 4) : undefined;
}

export interface ErConnectionStatus {
  state: "Connected" | "NotConnected";
  reason?: string;
  gateway?: ErGateway;
  circuit?: ExpressRouteCircuit;
}

/**
 * Whether a gateway-to-circuit connection works. Learn (expressroute-howto-linkvnet-portal-resource-manager):
 * the circuit must be provisioned by the provider and have Azure private peering configured before a
 * virtual network can be linked to it.
 */
export function erConnectionStatus(t: Topology, conn: ErConnection): ErConnectionStatus {
  const gateway = erGateways(t).find((g) => g.id === conn.erGatewayId);
  const circuit = erCircuits(t).find((c) => c.id === conn.circuitId);
  const down = (reason: string): ErConnectionStatus => ({ state: "NotConnected", reason, gateway, circuit });
  if (!gateway) return down("The connection's ExpressRoute gateway doesn't exist.");
  if (!circuit) return down("The connection's circuit doesn't exist.");
  if (!gatewaySubnet(t, gateway.vnetId)) return down(`${erGatewayVnet(t, gateway)?.name ?? "The VNet"} has no GatewaySubnet.`);
  if (circuit.providerState !== "Provisioned") return down(`${circuit.name} isn't provisioned by the provider yet.`);
  if (!circuit.privatePeering) return down(`${circuit.name} has no Azure private peering, which links to virtual networks need.`);
  if (circuit.privatePeering.state === "Disabled") return down(`Azure private peering is disabled on ${circuit.name}.`);
  return { state: "Connected", gateway, circuit };
}

export interface ErGatewayRoute {
  prefix: string;
  asPath: number[];
  circuit: ExpressRouteCircuit;
  connection: ErConnection;
}

/** On-premises routes an ExpressRoute gateway learns from its connected circuits, best per prefix (shortest AS path). */
export function erGatewayRoutes(t: Topology, gw: ErGateway): ErGatewayRoute[] {
  const best = new Map<string, ErGatewayRoute>();
  for (const conn of erConnections(t).filter((c) => c.erGatewayId === gw.id).sort((a, b) => a.name.localeCompare(b.name))) {
    const st = erConnectionStatus(t, conn);
    if (st.state !== "Connected" || !st.circuit) continue;
    for (const r of circuitRoutes(t, st.circuit)) {
      if (r.rejected) continue;
      const b = best.get(r.prefix);
      if (!b || r.asPath.length < b.asPath.length) best.set(r.prefix, { prefix: r.prefix, asPath: r.asPath, circuit: st.circuit, connection: conn });
    }
  }
  return [...best.values()];
}

/**
 * ExpressRoute routes in a subnet's effective routes: source and next hop type Virtual network gateway, like
 * VPN gateway routes; removed when the route table disables gateway route propagation. PacketWalk shows the
 * circuit's primary MSEE peering address as the next hop IP.
 */
export function erRoutesForSubnet(t: Topology, subnetId: string): EffectiveRoute[] {
  const loc = findSubnet(t, subnetId);
  if (!loc) return [];
  const table = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
  if (table?.disableBgpRoutePropagation && loc.subnet.name !== "GatewaySubnet") return [];
  const gw = erGatewayForVnet(t, loc.vnet.id);
  if (!gw) return [];
  return erGatewayRoutes(t, gw).map((r) => ({
    source: "VirtualNetworkGateway" as const,
    state: "Active" as const,
    prefix: r.prefix,
    nextHopType: "VirtualNetworkGateway" as const,
    nextHopIp: peeringAddresses(r.circuit)[0]?.microsoft,
    gatewayId: gw.id,
    expressRoute: true,
    name: `${gw.name} (ExpressRoute ${r.circuit.name}, AS path ${r.asPath.join(" ")})`,
  }));
}

export interface EdgeRoute {
  prefix: string;
  /** The MSEE peering address the edge router uses as next hop. */
  nextHop: string;
  circuit: ExpressRouteCircuit;
  gateway: ErGateway;
}

/**
 * What the customer edge learns from Microsoft over a circuit: the address spaces of every VNet linked to it
 * (with gateway transit, the spokes too). VNets linked to the same circuit don't learn each other's prefixes
 * (VNet-to-VNet over a circuit is off by default).
 */
export function edgeRoutes(t: Topology, c: ExpressRouteCircuit): EdgeRoute[] {
  const e = circuitEdge(t, c);
  if (!e.up) return [];
  const nextHop = peeringAddresses(c).find((a) => e.sessions.some((s) => s.link === a.link && s.state === "Established"))?.microsoft ?? "";
  const out: EdgeRoute[] = [];
  for (const conn of erConnections(t).filter((x) => x.circuitId === c.id).sort((a, b) => a.name.localeCompare(b.name))) {
    const st = erConnectionStatus(t, conn);
    if (st.state !== "Connected" || !st.gateway) continue;
    for (const v of erGatewayVnets(t, st.gateway)) for (const prefix of v.addressSpaces) {
      if (!out.some((r) => r.prefix === prefix)) out.push({ prefix, nextHop, circuit: c, gateway: st.gateway });
    }
  }
  return out;
}

/** Where an edge router sends a destination into Azure (longest match over everything it learned), if anywhere. */
export function edgeRouteFor(t: Topology, vm: Vm, dstIp: string): EdgeRoute | undefined {
  let best: EdgeRoute | undefined;
  for (const c of circuitsOfEdge(t, vm)) for (const r of edgeRoutes(t, c)) {
    if (!cidrContains(r.prefix, dstIp)) continue;
    if (!best || parseCidr(r.prefix).prefix > parseCidr(best.prefix).prefix) best = r;
  }
  return best;
}

/** The circuit and edge an ExpressRoute gateway sends a destination to (longest learned prefix). */
export function erPathFor(t: Topology, gw: ErGateway, dstIp: string): { route: ErGatewayRoute; edge: Vm } | undefined {
  let best: ErGatewayRoute | undefined;
  for (const r of erGatewayRoutes(t, gw)) {
    if (!cidrContains(r.prefix, dstIp)) continue;
    if (!best || parseCidr(r.prefix).prefix > parseCidr(best.prefix).prefix) best = r;
  }
  const edge = best ? circuitEdge(t, best.circuit).vm : undefined;
  return best && edge ? { route: best, edge } : undefined;
}

/** Validation for circuits, ExpressRoute gateways and their connections. */
export function expressRouteIssues(t: Topology) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const names = (xs: { name: string }[], others: { name: string }[], what: string) => xs.forEach((x, i) => {
    if (!x.name.trim()) err(`(${what})`, `A ${what} needs a name.`);
    else if (xs.findIndex((y) => y.name.toLowerCase() === x.name.toLowerCase()) !== i || others.some((o) => o.name.toLowerCase() === x.name.toLowerCase())) err(x.name, `Another ${what} is already called ${x.name}.`);
  });
  names(erCircuits(t), [], "ExpressRoute circuit");
  // Same ARM types as VPN gateways and connections (virtualNetworkGateways, connections): names share one namespace.
  names(erGateways(t), t.vpnGateways ?? [], "virtual network gateway");
  names(erConnections(t), t.vpnConnections ?? [], "connection");

  for (const c of erCircuits(t)) {
    if (!ER_BANDWIDTHS.includes(c.bandwidthMbps)) err(c.name, `${c.bandwidthMbps} Mbps isn't an ExpressRoute circuit bandwidth (${ER_BANDWIDTHS.map((b) => (b >= 1000 ? `${b / 1000} Gbps` : `${b} Mbps`)).join(", ")}).`);
    if (!c.peeringLocation.trim()) err(c.name, "A circuit needs a peering location.");
    const p = c.privatePeering;
    if (p) {
      // expressroute-workflows: routing is configured after the provider has provisioned the circuit.
      if (c.providerState !== "Provisioned") err(c.name, "Azure private peering can be configured only after the provider has provisioned the circuit.");
      const bad = peerAsnProblem(p.peerAsn);
      if (bad) err(c.name, `Peer ASN: ${bad}`);
      // expressroute-routing: "Reserve a /29 subnet or two /30 subnets for routing interfaces."
      for (const [label, prefix] of [["Primary", p.primaryPrefix], ["Secondary", p.secondaryPrefix]] as const) {
        if (!isSlash30(prefix)) { err(c.name, `${label} subnet ${prefix || "(empty)"} must be a /30 subnet, like 192.168.100.128/30.`); continue; }
        if (parseCidr(prefix).network !== parseCidr(`${prefix.split("/")[0]}/32`).network) err(c.name, `${prefix} isn't a /30 network address (try ${intToIp(parseCidr(prefix).network)}/30).`);
        // expressroute-routing: "The address range you use for configuring routes can't overlap with address ranges used for virtual networks in Azure."
        const clash = t.vnets.find((v) => v.addressSpaces.some((a) => cidrsOverlap(a, prefix)));
        if (clash) err(c.name, `${label} subnet ${prefix} overlaps ${clash.name}. The peering subnets can't overlap address ranges used for virtual networks in Azure.`);
      }
      if (isSlash30(p.primaryPrefix) && isSlash30(p.secondaryPrefix) && cidrsOverlap(p.primaryPrefix, p.secondaryPrefix)) err(c.name, "The primary and secondary subnets must be two different /30 subnets.");
      if (!Number.isInteger(p.vlanId) || p.vlanId < 1 || p.vlanId > 4094) err(c.name, `VLAN ID ${p.vlanId} must be between 1 and 4094.`);
      const e = circuitEdge(t, c);
      const linked = erConnections(t).some((x) => x.circuitId === c.id);
      if (linked && !e.up) warn(c.name, `No BGP session with the edge router: ${e.reason ?? e.sessions.map((s) => `${s.link}: ${s.reason}`).join(" ")}`);
      else if (e.up && e.sessions.some((s) => s.state !== "Established")) warn(c.name, `Only one BGP session is up (${e.sessions.filter((s) => s.state !== "Established").map((s) => `${s.link}: ${s.reason}`).join(" ")}). Learn: "You must set up both BGP sessions for the availability SLA to be valid."`);
      if (e.up && e.vm) {
        const at = findSubnet(t, e.vm.subnetId)?.vnet;
        const azureSide = erConnections(t).filter((x) => x.circuitId === c.id).flatMap((x) => { const g = erGateways(t).find((y) => y.id === x.erGatewayId); return g ? erGatewayVnets(t, g) : []; });
        if (at && azureSide.some((v) => v.id === at.id)) warn(e.vm.name, `${e.vm.name} is ${c.name}'s edge router but sits in ${at.name}, which is linked to the circuit. The edge router stands in for on-premises: put it in a VNet that isn't linked.`);
        if (!e.vm.ipForwarding) warn(e.vm.name, `${e.vm.name} is ${c.name}'s edge router but IP forwarding is off on its NIC, so it can't route between the circuit and the on-premises subnets.`);
        for (const r of circuitRoutes(t, c)) {
          const clash = azureSide.find((v) => v.addressSpaces.some((a) => a === r.prefix));
          if (clash) warn(c.name, `The edge advertises ${r.prefix}, identical to ${clash.name}'s address space; the VNet's own system route wins.`);
        }
      }
    }
    // expressroute-faq (ExpressRoute limits): a Standard circuit can be linked to up to 10 virtual networks.
    const links = erConnections(t).filter((x) => x.circuitId === c.id).length;
    if (c.tier !== "Premium" && links > 10) err(c.name, `A ${c.tier} circuit can be linked to up to 10 virtual networks; ${c.name} has ${links} connections.`);
  }

  const vnetUse = new Map<string, string>();
  for (const gw of erGateways(t)) {
    const vnet = erGatewayVnet(t, gw);
    if (!vnet) { err(gw.name, "The gateway's virtual network doesn't exist."); continue; }
    const other = vnetUse.get(vnet.id);
    // vpn-gateway-about-vpn-gateway-settings: "A virtual network can have two virtual network gateways; one VPN gateway and one ExpressRoute gateway."
    if (other) err(gw.name, `${vnet.name} already has ExpressRoute gateway ${other}. A virtual network can have one VPN gateway and one ExpressRoute gateway.`);
    vnetUse.set(vnet.id, gw.name);
    const spec = ER_GATEWAY_SKUS[gw.sku];
    if (!spec) { err(gw.name, `${gw.sku} isn't an ExpressRoute gateway SKU.`); continue; }
    const s = gatewaySubnet(t, vnet.id);
    const vpn = vpnGatewayInVnet(t, vnet.id);
    if (!s) err(gw.name, `${vnet.name} needs a subnet named GatewaySubnet. "The gateway subnet must be named GatewaySubnet for Azure to recognize it."`);
    else {
      const len = parseCidr(s.prefix).prefix;
      const where = `${vnet.name}/GatewaySubnet`;
      // coexist: "The gateway subnet must be /27 or a shorter prefix ... or you receive an error message when you add the ExpressRoute virtual network gateway."
      if (vpn && len > 27) err(gw.name, `${where} is /${len}. With a VPN gateway and an ExpressRoute gateway in the same VNet, the gateway subnet must be /27 or larger.`);
      else if (len > 27) warn(gw.name, `${where} is /${len}. Learn recommends a gateway subnet of /27 or larger for most configurations.`);
      // The VPN gateway checks cover GatewaySubnet's NSG/UDR rules when one exists in the VNet.
      if (!vpn) {
        const rt = s.routeTableId ? t.routeTables.find((r) => r.id === s.routeTableId) : undefined;
        if (rt?.routes.some((r) => r.prefix === "0.0.0.0/0")) err(where, `${rt.name} has a 0.0.0.0/0 route. User-defined routes with a 0.0.0.0/0 destination on the gateway subnet aren't supported.`);
        if (rt?.disableBgpRoutePropagation) err(where, `${rt.name} has gateway route propagation disabled. If BGP route propagation is disabled, the gateway won't function.`);
        if (s.nsgId) err(where, "Network security groups on the gateway subnet aren't supported.");
      }
    }
    // coexist: "ExpressRoute-VPN Gateway coexist configurations are not supported with Basic SKU VPN Gateway."
    if (vpn?.sku === "Basic") err(gw.name, `${vpn.name} is a Basic VPN gateway. ExpressRoute-VPN gateway coexistence isn't supported with the Basic SKU.`);
    const conns = erConnections(t).filter((c) => c.erGatewayId === gw.id);
    if (conns.length > spec.connections) err(gw.name, `${gw.sku} supports up to ${spec.connections} circuit connections; ${gw.name} has ${conns.length}.`);
    // Learn: "The maximum number of ExpressRoute circuits from the same peering location that can connect to the same virtual network is 4 for all gateways."
    const byLoc = new Map<string, number>();
    for (const c of conns) { const ckt = erCircuits(t).find((x) => x.id === c.circuitId); if (ckt) byLoc.set(ckt.peeringLocation, (byLoc.get(ckt.peeringLocation) ?? 0) + 1); }
    for (const [loc, n] of byLoc) if (n > 4) err(gw.name, `${n} circuits from ${loc} connect to ${vnet.name}; at most 4 circuits from the same peering location can connect to the same virtual network.`);
    const learnedCount = erGatewayRoutes(t, gw).length;
    if (learnedCount > spec.routes) warn(gw.name, `${gw.name} learns ${learnedCount} routes; ${gw.sku} supports up to ${spec.routes} routes learned by the gateway.`);
  }

  for (const c of erConnections(t)) {
    const gw = erGateways(t).find((g) => g.id === c.erGatewayId);
    const ckt = erCircuits(t).find((x) => x.id === c.circuitId);
    if (!gw) err(c.name, "The connection's ExpressRoute gateway doesn't exist.");
    if (!ckt) err(c.name, "The connection's circuit doesn't exist.");
    if (!gw || !ckt) continue;
    if (erConnections(t).some((o) => o.id !== c.id && o.erGatewayId === c.erGatewayId && o.circuitId === c.circuitId)) err(c.name, `${gw.name} already has a connection to ${ckt.name}.`);
    const st = erConnectionStatus(t, c);
    if (st.state !== "Connected") warn(c.name, `Not connected: ${st.reason}`);
  }
  return out;
}
