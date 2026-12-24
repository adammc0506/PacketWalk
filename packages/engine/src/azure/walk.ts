// The packet walk: one flow, followed hop by hop through the checks Azure applies,
// stopping at the first that fails and naming it. Nothing is transmitted.

import { agwFrontendAt, agwInstanceIps, agwPoolTargets, effectiveProbe, routeRequest } from "./appGateway";
import { inboundEndpointAt } from "./resolver";
import { evaluateFirewall, isPrivateIp, firewallByPrivateIp, firewallByPublicIp, firewallDns, firewallPrivateIp, firewalls } from "./firewall";
import { cidrContains } from "../shared/ip";
import { balance, hasAnyNsg, lbFrontendAt, lbOutboundFor, lbPublicFrontendAt } from "./loadBalancer";
import { findSubnet, link, peeredVnets, vnetOfIp } from "./model";
import { defaultRequest, effectiveWafPolicy, evaluateWaf, splitUri, type WafVerdict } from "./waf";
import { firewallEgress, natEgressIp, natGatewayForSubnet } from "./natGateway";
import { evaluateNsg, type Flow } from "./nsg";
import { endpointByIp, endpointPolicies, storageAccounts, storageByPublicIp } from "./privatelink";
import { isBgpRoute, lookupRoute } from "./routes";
import { gatewaySubnet, selectTunnel, vpnGatewayBgpIps, vpnGatewayForVnet, vpnGateways } from "./vpnGateway";
import { edgeRouteFor, erGatewayForVnet, erGatewayIp, erGateways, erPathFor } from "./expressRoute";
import { FRONT_DOOR_BACKEND_IP, FRONT_DOOR_IP, frontDoorEndpointByHost, fdOriginEnabled, matchFdRoute, originConnection, resolveOriginHost, selectFdOrigin } from "./frontDoor";
import type { AppGateway, Direction, ErGateway, FdOrigin, FdOriginGroup, FdProtocol, Protocol, Topology, Vm, VpnGateway } from "./types";
import type { EffectiveRoute } from "./routes";

export type Verdict = "pass" | "fail" | "info";
export type Symptom = "reply" | "timeout" | "refused";

export interface TraceStep {
  kind: "nsg" | "route" | "peering" | "appliance" | "firewall" | "host" | "listener" | "return" | "internet" | "service" | "loadbalancer" | "appgateway" | "vpn" | "expressroute" | "frontdoor";
  resource: string;
  detail: string;
  verdict: Verdict;
}

/** Use as sourceVmId to send from a simulated client on the internet. */
export const INTERNET_SOURCE = "internet";
export const DEFAULT_INTERNET_IP = "198.51.100.10";
/**
 * Default outbound access gives a VM "an Azure-chosen public IP that can change"; when that address matters (a VM
 * reaching a public load balancer frontend sees it as the client) the simulator shows this documentation address.
 */
export const DEFAULT_OUTBOUND_IP = "192.0.2.252";

export interface WalkRequest {
  sourceVmId: string;
  /** For the internet source: the client's public IP. */
  sourceIp?: string;
  destinationIp: string;
  protocol: Protocol;
  port?: number;
  /** Host name for HTTP(S), used by firewall application rules. */
  fqdn?: string;
  /** The HTTP request sent once connected (curl), for an application gateway's WAF. */
  http?: import("./types").HttpRequest;
}

export interface Trace {
  ok: boolean;
  symptom: Symptom;
  /** One sentence, shown in the terminal and explain panel. */
  summary: string;
  steps: TraceStep[];
  /** VMs and firewalls that forwarded the traffic, in order. */
  hops: string[];
  /** The flow as it arrived at the destination (after any NAT). */
  delivered?: Flow;
  /** When the destination is a storage account: which endpoint answered, and any refusal at the service. */
  service?: ServiceHit;
  /** For traffic that left Azure: the public IP the internet saw as the source. */
  egressIp?: string;
  /** When the destination is an application gateway: what an HTTP request gets. */
  gateway?: GatewayHit;
}

/**
 * An application gateway accepted the TCP connection (it ends the client's session at its listener),
 * and this is what an HTTP request then gets. Learn (http-response-codes): 404 when the host matches
 * no multi-site listener and there's no basic listener; 502 when the backend pool is empty, no member
 * is healthy, or an NSG or UDR blocks the gateway's connection to the backend.
 */
export interface GatewayHit {
  name: string;
  status: 200 | 403 | 404 | 502 | 504;
  /** Set when the answer came from Azure Front Door (name = profile). */
  frontDoor?: { endpoint: string; route?: string; origin?: string };
  /** The request path (no query string), e.g. /search. */
  path?: string;
  /** What the gateway's WAF policy made of the request (WAF_v2 with a policy). */
  waf?: WafVerdict;
  detail: string;
  rule?: string;
  /** The backend that served the request (status 200). */
  backend?: string;
  /** The gateway's own connection to the backend, as the backend sees it. */
  backendFlow?: Flow;
}

export interface ServiceHit {
  account: string;
  via: "private-endpoint" | "public";
  /** Set when the connection opens but the service refuses requests (HTTP 403). */
  denied?: string;
}

/** Anything with an IP the walk can arrive at: a test VM, or a firewall seen as a node. */
interface Node extends Vm {
  firewall?: boolean;
  /** Azure Firewall with DNS proxy on: listens on TCP and UDP 53. */
  dnsProxy?: boolean;
  /** A private endpoint: the storage account's name. */
  endpoint?: string;
  /** A DNS private resolver inbound endpoint: answers DNS on TCP and UDP 53 only. */
  resolverEndpoint?: boolean;
  /** A VPN or ExpressRoute gateway instance in GatewaySubnet. */
  vpnGateway?: boolean;
}

function erNode(t: Topology, gw: ErGateway): Node {
  return { id: gw.id, name: gw.name, subnetId: gatewaySubnet(t, gw.vnetId)?.id ?? "", privateIp: erGatewayIp(t, gw), ipForwarding: true, vpnGateway: true };
}

interface GatewayLeg {
  kind: "vpn" | "expressroute";
  /** Who to blame when it fails. */
  resource: string;
  node?: Node;
  remote?: Node;
  detail: string;
  /** Step text when the traffic arrives at the far side. */
  arrive?: string;
  error?: string;
}

/** Through a VPN tunnel or an ExpressRoute circuit, for a route with next hop Virtual network gateway. */
function throughGateway(t: Topology, vnetId: string, vnetName: string, route: EffectiveRoute, dstIp: string): GatewayLeg {
  if (route.expressRoute) {
    const gw = erGateways(t).find((g) => g.id === route.gatewayId);
    if (!gw) return { kind: "expressroute", resource: vnetName, detail: "", error: "The ExpressRoute gateway behind this route no longer exists." };
    const p = erPathFor(t, gw, dstIp);
    if (!p) return { kind: "expressroute", resource: gw.name, detail: "", error: `${gw.name} has no route to ${dstIp} learned from a connected circuit, so it drops the traffic.` };
    const edge = p.edge as Node;
    if (edge.privateIp !== dstIp && !edge.ipForwarding) return { kind: "expressroute", resource: edge.name, detail: "", error: `${edge.name} (the circuit's edge router) has IP forwarding off on its NIC, so it can't forward traffic into the on-premises network.` };
    return {
      kind: "expressroute", resource: gw.name, node: erNode(t, gw), remote: edge,
      detail: `${gw.name} sends it over ${p.route.connection.name} into circuit ${p.route.circuit.name} (private peering route ${p.route.prefix}, AS path ${p.route.asPath.join(" ")}).`,
      arrive: `The MSEEs hand it to ${edge.name}, the customer edge router on the provider link; it continues from ${edge.name}'s subnet.`,
    };
  }
  const x = throughTunnel(t, vnetId, route.gatewayId, dstIp);
  if (!x.gw && !route.gatewayId && erGatewayForVnet(t, vnetId)) {
    // udr-overview: "You can't create UDRs to force traffic to the ExpressRoute virtual network gateway".
    return { kind: "vpn", resource: vnetName, detail: "", error: `This VNet only has an ExpressRoute gateway, and a user-defined route can't send traffic to an ExpressRoute gateway: "with ExpressRoute, you must use BGP" (Learn udr-overview). The route drops the traffic.` };
  }
  if (x.error || !x.node || !x.remote) return { kind: "vpn", resource: x.gw?.name ?? `${vnetName} (no VPN gateway)`, detail: "", error: x.error };
  return { kind: "vpn", resource: x.gw!.name, node: x.node, remote: x.remote, detail: x.detail, arrive: `Arrives through the tunnel at ${x.remote.name} and continues from its GatewaySubnet.` };
}

/**
 * A customer edge router sending a destination it learned from a circuit into Azure: the MSEEs pass it to
 * the ExpressRoute gateway of the VNet that owns the prefix, and it continues from that GatewaySubnet.
 */
function fromEdge(t: Topology, node: Node, dstIp: string): { gw: ErGateway; node: Node; detail: string } | undefined {
  if (!node.bgp || node.firewall || node.vpnGateway) return undefined;
  const own = findSubnet(t, node.subnetId)?.vnet;
  if (own?.addressSpaces.some((a) => cidrContains(a, dstIp))) return undefined;
  const r = edgeRouteFor(t, node, dstIp);
  if (!r) return undefined;
  return { gw: r.gateway, node: erNode(t, r.gateway), detail: `${node.name} routes ${r.prefix} (learned from Microsoft over ${r.circuit.name}, next hop ${r.nextHop}) into the circuit; the MSEEs pass it to ${r.gateway.name}, which continues from its GatewaySubnet.` };
}

function vpnNode(t: Topology, gw: VpnGateway): Node {
  return { id: gw.id, name: gw.name, subnetId: gatewaySubnet(t, gw.vnetId)?.id ?? "", privateIp: vpnGatewayBgpIps(t, gw)[0], ipForwarding: true, vpnGateway: true };
}

/**
 * Into a VPN gateway and through one of its tunnels. Returns the remote gateway's node (the traffic
 * continues from the remote GatewaySubnet), or an error. udr-overview: a user route with next hop
 * Virtual network gateway is "supported only when the Virtual Network's gateway is a VPN gateway".
 */
function throughTunnel(t: Topology, vnetId: string, gatewayId: string | undefined, dstIp: string): { gw?: VpnGateway; node?: Node; remote?: Node; detail: string; error?: string } {
  const gw = gatewayId ? vpnGateways(t).find((g) => g.id === gatewayId) : vpnGatewayForVnet(t, vnetId);
  if (!gw) return { detail: "", error: "There's no VPN gateway in this VNet (or one used through gateway transit), so traffic sent to the virtual network gateway is dropped." };
  const tun = selectTunnel(t, gw, dstIp);
  if (!tun) return { gw, detail: "", error: `${gw.name} has no connected tunnel with a route to ${dstIp} (no local network gateway prefix or BGP route covers it), so it drops the traffic.` };
  const via = tun.source === "BGP" ? `BGP route ${tun.prefix} (AS path ${tun.asPath!.join(" ")})` : `${tun.prefix} from the local network gateway`;
  return { gw, node: vpnNode(t, gw), remote: vpnNode(t, tun.remoteGateway), detail: `${gw.name} sends it into the IPsec tunnel of ${tun.connection.name} (${via}) to ${tun.remoteGateway.name}.` };
}

function nodeByIp(t: Topology, ip: string): Node | undefined {
  const vm = t.vms.find((v) => v.privateIp === ip);
  if (vm) return vm;
  const pe = endpointByIp(t, ip);
  if (pe) {
    const sa = storageAccounts(t).find((x) => x.id === pe.storageAccountId);
    // The blob service answers on HTTPS 443 and HTTP 80 (HTTP requests are then refused when secure transfer is required).
    return { id: pe.id, name: pe.name, subnetId: pe.subnetId, privateIp: pe.privateIp, endpoint: sa?.name ?? "(deleted account)", listeners: [{ protocol: "Tcp", port: 443 }, { protocol: "Tcp", port: 80 }] };
  }
  const inbound = inboundEndpointAt(t, ip);
  if (inbound) {
    return { id: inbound.endpoint.id, name: `${inbound.resolver.name}/${inbound.endpoint.name}`, subnetId: inbound.endpoint.subnetId, privateIp: ip, resolverEndpoint: true, listeners: [{ protocol: "Udp", port: 53 }, { protocol: "Tcp", port: 53 }] };
  }
  const fw = firewallByPrivateIp(t, ip);
  return fw ? fwNode(t, fw.id) : undefined;
}

function fwNode(t: Topology, id: string): Node | undefined {
  const fw = firewalls(t).find((f) => f.id === id);
  if (!fw) return undefined;
  return { id: fw.id, name: fw.name, subnetId: fw.subnetId, privateIp: firewallPrivateIp(t, fw), ipForwarding: true, firewall: true, dnsProxy: firewallDns(t, fw).proxy };
}

/** Where a firewall rewrote the source: replies must come back through it. */
interface Nat {
  node: Node;
  originalSrc: string;
}

const MAX_HOPS = 16;

export function walk(t: Topology, req: WalkRequest): Trace {
  const steps: TraceStep[] = [];
  const nats: Nat[] = [];
  let flow: Flow;
  let fwd: ForwardResult;

  if (req.sourceVmId === INTERNET_SOURCE) {
    flow = { srcIp: req.sourceIp || DEFAULT_INTERNET_IP, dstIp: req.destinationIp, protocol: req.protocol, port: req.port, fqdn: req.fqdn, ...(req.http ? { http: req.http } : {}) };
    if (flow.dstIp === FRONT_DOOR_IP) {
      steps.push({ kind: "internet", resource: `Internet client ${flow.srcIp}`, detail: `Arrives at the nearest Front Door edge (anycast ${FRONT_DOOR_IP}).`, verdict: "pass" });
      return walkFrontDoor(t, flow, steps, []);
    }
    const ag = agwFrontendAt(t, flow.dstIp);
    if (ag?.frontend === "Public") return walkGatewayPublic(t, flow, ag.gw);
    const psa = storageByPublicIp(t, flow.dstIp);
    if (psa) {
      steps.push({ kind: "internet", resource: `Internet client ${flow.srcIp}`, detail: `Arrives at ${psa.name}'s public endpoint ${flow.dstIp}.`, verdict: "pass" });
      if (flow.protocol !== "Tcp" || (flow.port !== 443 && flow.port !== 80)) {
        steps.push({ kind: "service", resource: psa.name, detail: "Azure Storage's public endpoint only answers HTTPS 443 (and HTTP 80).", verdict: "fail" });
        return end(false, "timeout", `${psa.name}'s public endpoint only answers TCP 443 and 80.`, steps, []);
      }
      // Learn (storage-private-endpoints): with public network access disabled only private endpoints get in.
      const denied = psa.publicNetworkAccess === "Disabled" ? "Public network access is disabled on this storage account, so requests to its public endpoint get 403 AuthorizationFailure." : undefined;
      steps.push({ kind: "service", resource: psa.name, detail: denied ?? `Reached ${psa.name}'s public endpoint (public network access is enabled).`, verdict: denied ? "fail" : "pass" });
      return { ...end(true, "reply", `TCP connection to ${psa.name}'s public endpoint (${flow.dstIp}) on port ${flow.port} succeeded.`, steps, []), service: { account: psa.name, via: "public", denied } };
    }
    const pfe = lbPublicFrontendAt(t, flow.dstIp);
    if (pfe) return walkPublicLb(t, flow, pfe.lb.name, () => balance(t, pfe.lb, pfe.frontend.name, flow));
    const fw = firewallByPublicIp(t, flow.dstIp);
    if (!fw) {
      steps.push({ kind: "internet", resource: flow.dstIp, detail: "No public IP in the lab has this address.", verdict: "fail" });
      return end(false, "timeout", `Nothing in the lab answers at ${flow.dstIp}.`, steps, []);
    }
    steps.push({ kind: "internet", resource: `Internet client ${flow.srcIp}`, detail: `Arrives at ${fw.name}'s public IP ${fw.publicIp}.`, verdict: "pass" });
    const d = evaluateFirewall(t, fw, flow);
    steps.push({ kind: "firewall", resource: fw.name, detail: d.log, verdict: d.action === "Allow" ? "pass" : "fail" });
    if (d.action !== "Allow" || !d.translated) return end(false, "timeout", `${fw.name} dropped it: no DNAT rule matches.`, steps, []);
    const node = fwNode(t, fw.id)!;
    nats.push({ node, originalSrc: flow.srcIp });
    flow = { ...flow, srcIp: node.privateIp!, dstIp: d.translated.ip, port: d.translated.port };
    steps.push({ kind: "firewall", resource: fw.name, detail: `DNAT to ${flow.dstIp}:${flow.port}; source SNATed to ${flow.srcIp} so replies come back through the firewall.`, verdict: "pass" });
    fwd = forward(t, node, flow, steps, [fw.id], nats);
  } else {
    const src = t.vms.find((v) => v.id === req.sourceVmId);
    if (!src?.privateIp) return end(false, "timeout", "Source machine has no IP address.", steps, []);
    flow = { srcIp: src.privateIp, dstIp: req.destinationIp, protocol: req.protocol, port: req.port, fqdn: req.fqdn, ...(req.http ? { http: req.http } : {}) };
    fwd = forward(t, src, flow, steps, [], nats);
  }
  if (!fwd.ok) return end(false, fwd.symptom, fwd.summary, steps, fwd.hops);
  if (fwd.internet && flow.dstIp === FRONT_DOOR_IP) {
    // Out to the internet, then into Front Door: the edge sees the egress IP as the client.
    steps.push({ kind: "internet", resource: `Front Door edge ${FRONT_DOOR_IP}`, detail: `${fwd.summary} Arrives at the nearest Front Door edge.`, verdict: "pass" });
    const fd = walkFrontDoor(t, { ...flow, srcIp: fwd.egressIp ?? fwd.flow.srcIp }, steps, fwd.hops);
    return { ...fd, egressIp: fwd.egressIp };
  }
  const hpfe = fwd.internet ? lbPublicFrontendAt(t, flow.dstIp) : undefined;
  if (hpfe) {
    // A VM reaching a public load balancer frontend leaves Azure through its own outbound method (firewall, NAT gateway,
    // a load balancer's outbound SNAT or default outbound access: Learn load-balancer-outbound-connections) and comes back
    // in like any internet client, so the backend sees that public IP. Only an internal frontend is off limits to its own
    // backends (Learn load-balancer components, limitations).
    const src = fwd.egressIp ?? DEFAULT_OUTBOUND_IP;
    const how = fwd.egressIp ? `from ${src}` : `from an Azure-chosen default outbound IP (simulated as ${src})`;
    const arrive = `Comes back in from the internet ${how} to ${hpfe.lb.name}'s public frontend ${flow.dstIp}.`;
    const inner = walkPublicLb(t, { ...flow, srcIp: src }, hpfe.lb.name, () => balance(t, hpfe.lb, hpfe.frontend.name, { ...flow, srcIp: src }), { steps, hops: fwd.hops, arrive });
    return { ...inner, egressIp: fwd.egressIp };
  }
  if (fwd.internet) return { ...end(true, "reply", fwd.summary, steps, fwd.hops), service: fwd.service, egressIp: fwd.egressIp };

  const back = checkReturn(t, fwd, nats, steps);
  if (back) return end(false, "timeout", back, steps, fwd.hops);
  const target = fwd.target!;
  const final = fwd.flow;
  if (fwd.gateway) {
    const g = fwd.gateway;
    const http = g.status === 200 ? `HTTP requests are proxied to ${g.backend} (${g.backendFlow?.dstIp}:${g.backendFlow?.port}).` : `But HTTP requests get ${statusText(g.status)}: ${g.detail}`;
    return { ...end(true, "reply", `TCP connection to ${target.name} (${final.dstIp}) on port ${req.port} succeeded. ${http}`, steps, fwd.hops), delivered: g.backendFlow, gateway: g };
  }

  const shown = req.sourceVmId === INTERNET_SOURCE ? `${req.destinationIp} (${target.name}, ${final.dstIp})` : `${target.name} (${final.dstIp})`;
  const summary = flow.protocol === "Icmp"
    ? `Echo reply from ${shown}.`
    : `${flow.protocol.toUpperCase()} connection to ${shown} on port ${req.port} succeeded.`;
  const service: ServiceHit | undefined = target.endpoint ? { account: target.endpoint, via: "private-endpoint" } : undefined;
  return { ...end(true, "reply", summary, steps, fwd.hops), delivered: final, service };
}

/**
 * An internet client to a public load balancer frontend. The load balancer is pass-through: the
 * backend sees the client's IP (so its NSGs must allow it, and a Standard load balancer is closed
 * unless an NSG on the backend's subnet or NIC opens it), and the reply must leave the backend's
 * subnet straight to the internet. A 0.0.0.0/0 UDR to a firewall sends the reply there instead:
 * "asymmetric routing ... the firewall drops the return packet" (Learn azure/firewall/integrate-lb).
 */
function walkPublicLb(t: Topology, flow: Flow, lbName: string, decide: () => ReturnType<typeof balance>, prior?: { steps: TraceStep[]; hops: string[]; arrive: string }): Trace {
  const steps: TraceStep[] = prior?.steps ?? [];
  const hops = prior?.hops ?? [];
  steps.push({ kind: "internet", resource: prior ? `${lbName} (${flow.dstIp})` : `Internet client ${flow.srcIp}`, detail: prior?.arrive ?? `Arrives at ${lbName}'s public frontend ${flow.dstIp}.`, verdict: "pass" });
  const d = decide();
  steps.push({ kind: "loadbalancer", resource: `${lbName} (${flow.dstIp})`, detail: d.detail, verdict: d.ok ? "pass" : "fail" });
  if (d.answeredByLb) return end(true, "reply", `Echo reply from ${flow.dstIp} (${lbName} answers ping itself).`, steps, hops);
  if (d.unreachable) return end(false, "timeout", `Reply from ${flow.dstIp}: Destination host unreachable. ${d.detail}`, steps, hops);
  if (!d.ok || !d.backend || !d.flow) return end(false, "timeout", `${lbName}: ${d.detail}`, steps, hops);
  const backend = d.backend;
  const final = d.flow;
  if (!hasAnyNsg(t, backend)) {
    steps.push({ kind: "nsg", resource: backend.name, detail: "No NSG on the subnet or network interface. A Standard load balancer is closed to inbound traffic unless an NSG allows it, so the flow is dropped. Add an NSG with an inbound allow rule.", verdict: "fail" });
    return end(false, "timeout", `${backend.name} has no NSG, and a Standard public load balancer only lets in traffic an NSG allows.`, steps, hops);
  }
  if (!checkNsgs(t, backend, final, "Inbound", steps)) return end(false, "timeout", lastFail(steps), steps, hops);
  const got = deliver(backend, final, steps, hops);
  if (!got.ok) return end(false, got.symptom, got.summary, steps, hops);
  const route = lookupRoute(t, backend.subnetId, flow.srcIp);
  if (!route || route.nextHopType !== "Internet") {
    const where = !route ? "no route" : `route ${route.prefix} → ${route.nextHopType}${route.nextHopIp ? ` ${route.nextHopIp}` : ""} (${route.source === "User" ? route.name : "system route"})`;
    const app = route?.nextHopType === "VirtualAppliance" || isBgpRoute(route) ? nodeByIp(t, route!.nextHopIp ?? "") : undefined;
    const detail = app
      ? `The reply to ${flow.srcIp} follows ${where} to ${app.name}, not back through ${lbName}. ${app.name} never saw the request, so it drops the reply (asymmetric routing). Send the client's traffic in through the firewall (DNAT) instead, or add a route for the client's range with next hop Internet.`
      : `The reply to ${flow.srcIp} can't go back to the internet: ${where}.`;
    steps.push({ kind: "return", resource: backend.name, detail, verdict: "fail" });
    return end(false, "timeout", app ? "Asymmetric routing: the reply goes to an appliance instead of back through the load balancer." : `The reply can't get back: ${where}.`, steps, hops);
  }
  steps.push({ kind: "return", resource: backend.name, detail: `Reply goes back through ${lbName} to the client (route ${route.prefix} → Internet).`, verdict: "pass" });
  return { ...end(true, "reply", `${flow.protocol.toUpperCase()} connection to ${flow.dstIp} (${lbName} → ${backend.name}, ${final.dstIp}:${final.port}) on port ${flow.port} succeeded.`, steps, hops), delivered: final };
}

/**
 * Return path: NSGs are stateful so replies pass them, but routing must bring the reply back
 * through the same stateful appliances, or the appliance drops it. Each NAT splits the reply into
 * legs: to the translated source, then on to the original. Returns the failure summary, if any.
 */
function checkReturn(t: Topology, fwd: ForwardResult, nats: Nat[], steps: TraceStep[]): string | undefined {
  const target = fwd.target!;
  const final = fwd.flow;
  const legs: { from: Node; to: string }[] = [{ from: target, to: final.srcIp }];
  for (const n of [...nats].reverse()) legs.push({ from: n.node, to: n.originalSrc });
  const backHops: string[] = [];
  for (const leg of legs) {
    if (leg.from.firewall && !vnetOfIp(t, leg.to)) continue; // back out to the internet client
    const back = returnHops(t, leg.from, leg.to);
    if (back.error) {
      steps.push({ kind: "return", resource: leg.from.name, detail: back.error, verdict: "fail" });
      return `The reply can't get back: ${back.error}`;
    }
    backHops.push(...back.hops);
  }
  backHops.push(...nats.map((n) => n.node.id));
  const fwdSet = [...new Set(fwd.hops)].sort().join(",");
  const backSet = [...new Set(backHops)].sort().join(",");
  if (fwdSet !== backSet) {
    const name = (id: string) => t.vms.find((v) => v.id === id)?.name ?? firewalls(t).find((f) => f.id === id)?.name ?? vpnGateways(t).find((g) => g.id === id)?.name ?? id;
    const uniq = (h: string[]) => [...new Set(h)].map(name).join(", ") || "no appliance";
    const pe = target.endpoint
      ? " Private endpoints reply straight to the source address and ignore route tables, so an appliance in front of one must SNAT (Azure Firewall application rules always do)."
      : "";
    const detail = `Request went via ${uniq(fwd.hops)}, reply returns via ${uniq(backHops)}. A stateful appliance drops traffic it only sees one direction of.${pe}`;
    steps.push({ kind: "return", resource: target.name, detail, verdict: "fail" });
    return "Asymmetric routing: the reply takes a different path.";
  }
  steps.push({ kind: "return", resource: target.name, detail: "Reply follows the same path back; NSGs allow it as return traffic.", verdict: "pass" });
  return undefined;
}

interface ForwardResult {
  ok: boolean;
  symptom: Symptom;
  summary: string;
  hops: string[];
  target?: Node;
  internet?: boolean;
  /** The flow after any NAT on the way. */
  flow: Flow;
  service?: ServiceHit;
  egressIp?: string;
  gateway?: GatewayHit;
}

function forward(t: Topology, src: Node, startFlow: Flow, steps: TraceStep[], startHops: string[], nats: Nat[]): ForwardResult {
  let from = src;
  let flow = { ...startFlow };
  const hops: string[] = [...startHops];
  const fail = (symptom: Symptom, summary: string): ForwardResult => ({ ok: false, symptom, summary, hops, flow });

  for (let i = 0; i < MAX_HOPS; i++) {
    const loc = findSubnet(t, from.subnetId);
    if (!loc) return fail("timeout", `${from.name} is not in a subnet.`);

    // A customer edge router sends Azure-bound traffic into its circuit (the provider link isn't its NIC, so no NSG).
    const edge = fromEdge(t, from, flow.dstIp);
    if (edge) {
      if (from.id !== src.id && !hops.includes(from.id)) hops.push(from.id);
      if (hops.includes(edge.node.id)) {
        steps.push({ kind: "expressroute", resource: edge.node.name, detail: "Traffic came back to a gateway it already passed: routing loop.", verdict: "fail" });
        return fail("timeout", "Routing loop.");
      }
      steps.push({ kind: "expressroute", resource: from.name, detail: edge.detail, verdict: "pass" });
      hops.push(edge.node.id);
      from = edge.node;
      continue;
    }

    if (!checkNsgs(t, from, flow, "Outbound", steps)) return fail("timeout", lastFail(steps));

    const route = lookupRoute(t, loc.subnet.id, flow.dstIp);
    if (!route) return fail("timeout", "No route matches the destination.");
    const via = route.nextHopIp ? ` ${route.nextHopIp}` : "";
    const label = route.source === "User" ? route.name : route.gatewayId ? `gateway route from ${route.name}` : route.source === "VirtualNetworkGateway" ? `BGP route from ${route.name}${route.ecmp && route.ecmp > 1 ? `; ${route.ecmp} equal-cost next hops, Azure spreads flows across them` : ""}` : "system route";
    steps.push({ kind: "route", resource: `${loc.vnet.name}/${loc.subnet.name}`, detail: `${route.prefix} → ${route.nextHopType}${via} (${label})`, verdict: route.nextHopType === "None" ? "fail" : "pass" });

    // Route Server is control plane only: a BGP route's next hop is the NVA itself, reached like an appliance.
    switch (isBgpRoute(route) ? "VirtualAppliance" : route.nextHopType) {
      case "None":
        return fail("timeout", `Route ${route.prefix} has next hop None, so the traffic is dropped.`);
      case "VirtualNetworkGateway": {
        const x = throughGateway(t, loc.vnet.id, loc.vnet.name, route, flow.dstIp);
        if (x.error || !x.node || !x.remote) {
          steps.push({ kind: x.kind, resource: x.resource, detail: x.error!, verdict: "fail" });
          return fail("timeout", x.error!);
        }
        if (from.id !== x.node.id) {
          if (hops.includes(x.node.id)) {
            steps.push({ kind: x.kind, resource: x.node.name, detail: "Traffic came back to a gateway it already passed: routing loop.", verdict: "fail" });
            return fail("timeout", "Routing loop.");
          }
          hops.push(x.node.id);
        }
        steps.push({ kind: x.kind, resource: x.node.name, detail: x.detail, verdict: "pass" });
        if (hops.includes(x.remote.id)) {
          steps.push({ kind: x.kind, resource: x.remote.name, detail: "Traffic came back to a hop it already passed: routing loop.", verdict: "fail" });
          return fail("timeout", "Routing loop.");
        }
        // The edge router is the destination itself: it answers without forwarding.
        if (x.kind === "expressroute" && x.remote.privateIp === flow.dstIp) {
          steps.push({ kind: x.kind, resource: x.remote.name, detail: `The MSEEs hand it to ${x.remote.name}, the customer edge router on the provider link.`, verdict: "pass" });
          return deliver(x.remote, flow, steps, hops);
        }
        hops.push(x.remote.id);
        steps.push({ kind: x.kind, resource: x.remote.name, detail: x.arrive!, verdict: "pass" });
        from = x.remote;
        continue;
      }
      case "Internet": {
        const pag = agwFrontendAt(t, flow.dstIp);
        if (pag) {
          steps.push({ kind: "appgateway", resource: `${pag.gw.name} (public ${flow.dstIp})`, detail: "Reaching an application gateway's public frontend from inside Azure isn't simulated yet. Test it from the Internet client source, or use its private frontend IP.", verdict: "fail" });
          return fail("timeout", `Testing ${pag.gw.name}'s public frontend from a VM isn't simulated yet; use the Internet client.`);
        }
        const sa = storageByPublicIp(t, flow.dstIp);
        if (sa && flow.protocol === "Icmp") {
          steps.push({ kind: "service", resource: sa.name, detail: "Azure Storage's public endpoint doesn't answer ping; test with TCP 443 instead.", verdict: "fail" });
          return fail("timeout", `${sa.name}'s public endpoint doesn't answer ping.`);
        }
        const service = (): ServiceHit | undefined => {
          if (!sa) return undefined;
          // Learn (storage-private-endpoints): with public network access disabled only private endpoints get in.
          const denied = sa.publicNetworkAccess === "Disabled" ? "Public network access is disabled on this storage account, so requests to its public endpoint get 403 AuthorizationFailure." : undefined;
          steps.push({ kind: "service", resource: sa.name, detail: denied ?? `Reached ${sa.name}'s public endpoint (public network access is enabled).`, verdict: denied ? "fail" : "pass" });
          return { account: sa.name, via: "public", denied };
        };
        const what = sa ? `${sa.name}'s public endpoint` : flow.dstIp;
        if (from.firewall) {
          const fw = firewalls(t).find((f) => f.id === from.id)!;
          // Learn (firewall integrate-with-nat-gateway): with a NAT gateway on AzureFirewallSubnet the
          // firewall's outbound traffic leaves from the NAT gateway's public IPs, with no double NAT.
          const eg = firewallEgress(t, fw);
          steps.push({ kind: "internet", resource: eg.nat ? `${fw.name} → ${eg.nat.name}` : fw.name, detail: eg.nat ? `AzureFirewallSubnet uses NAT gateway ${eg.nat.name}, so the firewall's internet traffic leaves from the NAT gateway's public IP ${eg.ip}, not the firewall's own ${fw.publicIp}.` : `Leaves Azure from the firewall's public IP ${fw.publicIp}.`, verdict: "pass" });
          return { ok: true, symptom: "reply", summary: `Reached ${what} on the internet through ${fw.name}${eg.nat ? ` and ${eg.nat.name}` : ""}, from ${eg.ip} (simulated).`, hops, internet: true, flow: { ...flow, srcIp: eg.ip }, service: service(), egressIp: eg.ip };
        }
        // Learn (nat-overview): a NAT gateway takes precedence over instance public IPs, load balancer
        // outbound rules and default outbound access; only a UDR to an appliance or gateway beats it, and
        // that case never gets here (the route's next hop isn't Internet).
        const ng = natGatewayForSubnet(t, loc.subnet.id);
        if (ng) {
          const ip = natEgressIp(ng, flow.srcIp);
          if (!ip) {
            steps.push({ kind: "internet", resource: ng.name, detail: `${loc.subnet.name} uses NAT gateway ${ng.name}, but it has no public IP address, so it can't translate the traffic.`, verdict: "fail" });
            return fail("timeout", `NAT gateway ${ng.name} has no public IP address.`);
          }
          steps.push({ kind: "internet", resource: ng.name, detail: `${loc.subnet.name} uses NAT gateway ${ng.name}: source ${flow.srcIp} is SNATed to ${ip}${ng.publicIps.length > 1 ? ` (one of its ${ng.publicIps.length} public IPs)` : ""}. Replies come back through it.`, verdict: "pass" });
          return { ok: true, symptom: "reply", summary: `Reached ${what} on the internet through NAT gateway ${ng.name}, from ${ip} (simulated).`, hops, internet: true, flow: { ...flow, srcIp: ip }, service: service(), egressIp: ip };
        }
        // Learn (load-balancer-outbound-connections): outbound rules, then a load-balancing rule's
        // implicit SNAT, come before default outbound access.
        const lbo = lbOutboundFor(t, from.id, flow);
        if (lbo) {
          if (lbo.error || !lbo.ip) {
            steps.push({ kind: "loadbalancer", resource: lbo.lb.name, detail: lbo.error ?? "No public frontend IP to translate to.", verdict: "fail" });
            return fail("timeout", lbo.error ?? `${lbo.lb.name} has no public frontend IP for outbound.`);
          }
          const how = lbo.via === "outbound-rule" ? `outbound rule ${lbo.rule}` : `load-balancing rule ${lbo.rule}'s implicit outbound SNAT (not recommended: use an outbound rule or a NAT gateway)`;
          steps.push({ kind: "loadbalancer", resource: lbo.lb.name, detail: `${from.name} is in ${lbo.lb.name}'s backend pool: ${how} SNATs ${flow.srcIp} to the frontend IP ${lbo.ip}. Replies come back through the load balancer.`, verdict: "pass" });
          return { ok: true, symptom: "reply", summary: `Reached ${what} on the internet through ${lbo.lb.name}, from ${lbo.ip} (simulated).`, hops, internet: true, flow: { ...flow, srcIp: lbo.ip }, service: service(), egressIp: lbo.ip };
        }
        if (!loc.subnet.defaultOutboundAccess) {
          steps.push({ kind: "internet", resource: loc.subnet.name, detail: "Private subnet with no outbound method (no NAT gateway, load balancer outbound rule, public IP or firewall SNAT).", verdict: "fail" });
          return fail("timeout", "No outbound internet: the subnet is private and has no outbound method. Associate a NAT gateway with the subnet.");
        }
        steps.push({ kind: "internet", resource: loc.subnet.name, detail: "Leaves Azure through default outbound access (an Azure-chosen public IP that can change; not recommended).", verdict: "pass" });
        return { ok: true, symptom: "reply", summary: `Reached ${what} on the internet through default outbound access (simulated).`, hops, internet: true, flow, service: service() };
      }
      case "VnetLocal":
      case "VNetPeering":
      case "InterfaceEndpoint": {
        const ag = agwFrontendAt(t, flow.dstIp);
        if (ag) {
          const node = agwNode(ag.gw, flow.dstIp);
          if (!peeringAllows(t, from, node, flow, steps)) return fail("timeout", lastFail(steps));
          if (!checkNsgs(t, node, flow, "Inbound", steps)) return fail("timeout", lastFail(steps));
          const g = enterGateway(t, ag.gw, ag.frontend, flow, steps);
          if (!g.hit) return fail("timeout", g.summary);
          return { ok: true, symptom: "reply", summary: "", hops, target: node, flow, gateway: g.hit };
        }
        const fe = lbFrontendAt(t, flow.dstIp);
        if (fe) {
          const d = balance(t, fe.lb, fe.frontend.name, flow);
          steps.push({ kind: "loadbalancer", resource: `${fe.lb.name} (${fe.frontend.name} ${flow.dstIp})`, detail: d.detail, verdict: d.ok ? "pass" : "fail" });
          if (!d.ok || !d.backend || !d.flow) return fail("timeout", `${fe.lb.name}: ${d.detail}`);
          flow = d.flow;
          const backend: Node = d.backend;
          if (!peeringAllows(t, from, backend, flow, steps)) return fail("timeout", lastFail(steps));
          if (!checkNsgs(t, backend, flow, "Inbound", steps)) return fail("timeout", lastFail(steps));
          return deliver(backend, flow, steps, hops);
        }
        const target = nodeByIp(t, flow.dstIp);
        if (!target) {
          steps.push({ kind: "host", resource: flow.dstIp, detail: "No machine has this address.", verdict: "fail" });
          return fail("timeout", `Nothing is listening at ${flow.dstIp}.`);
        }
        if (!peeringAllows(t, from, target, flow, steps)) return fail("timeout", lastFail(steps));
        if (!checkNsgs(t, target, flow, "Inbound", steps)) return fail("timeout", lastFail(steps));
        return deliver(target, flow, steps, hops);
      }
      case "VirtualAppliance": {
        const nextIp = route.nextHopIp ?? "";
        const appliance = nodeByIp(t, nextIp);
        if (!appliance) {
          steps.push({ kind: "appliance", resource: nextIp || "(no IP)", detail: "Nothing has the route's next-hop IP.", verdict: "fail" });
          return fail("timeout", `Next-hop appliance ${nextIp} doesn't exist.`);
        }
        const toAppliance = lookupRoute(t, loc.subnet.id, nextIp);
        if (!toAppliance || (toAppliance.nextHopType !== "VnetLocal" && toAppliance.nextHopType !== "VNetPeering")) {
          steps.push({ kind: "appliance", resource: appliance.name, detail: "The next-hop IP isn't in this VNet or a peered VNet.", verdict: "fail" });
          return fail("timeout", `${appliance.name} can't be reached as a next hop.`);
        }
        if (!peeringAllows(t, from, appliance, flow, steps)) return fail("timeout", lastFail(steps));
        if (!checkNsgs(t, appliance, flow, "Inbound", steps)) return fail("timeout", lastFail(steps));
        if (appliance.privateIp === flow.dstIp) return deliver(appliance, flow, steps, hops);
        if (hops.includes(appliance.id)) {
          steps.push({ kind: "appliance", resource: appliance.name, detail: "Traffic came back to an appliance it already passed: routing loop.", verdict: "fail" });
          return fail("timeout", "Routing loop.");
        }
        if (appliance.firewall) {
          const fw = firewalls(t).find((f) => f.id === appliance.id)!;
          const d = evaluateFirewall(t, fw, flow);
          steps.push({ kind: "firewall", resource: fw.name, detail: d.log, verdict: d.action === "Allow" ? "pass" : "fail" });
          if (d.action !== "Allow") {
            const why = d.kind === "Default" ? "no rule allows it (deny by default)" : `rule ${d.rule} in ${d.collection} denies it`;
            return fail("timeout", `${fw.name} dropped it: ${why}.${d.note ? ` ${d.note}` : ""}`);
          }
          hops.push(appliance.id);
          if (d.snat) {
            const isInternet = !vnetOfIp(t, flow.dstIp) && !isPrivateIp(flow.dstIp);
            // Internet-bound SNAT happens at egress (the firewall's public IP, or its NAT gateway's).
            const newSrc = isInternet ? firewallEgress(t, fw).ip : appliance.privateIp!;
            nats.push({ node: appliance, originalSrc: flow.srcIp });
            steps.push({ kind: "firewall", resource: fw.name, detail: `SNAT: source ${flow.srcIp} becomes ${newSrc}${d.kind === "Application" ? " (application rules always SNAT)" : ""}.`, verdict: "info" });
            flow = { ...flow, srcIp: newSrc };
          }
          from = appliance;
          continue;
        }
        if (!appliance.ipForwarding) {
          steps.push({ kind: "appliance", resource: appliance.name, detail: "IP forwarding is off on its NIC, so it drops traffic not addressed to it.", verdict: "fail" });
          return fail("timeout", `${appliance.name} has IP forwarding off.`);
        }
        steps.push({ kind: "appliance", resource: appliance.name, detail: "Forwards the traffic (IP forwarding on).", verdict: "pass" });
        hops.push(appliance.id);
        from = appliance;
        continue;
      }
    }
  }
  return fail("timeout", "Too many hops: probable routing loop.");
}

function deliver(target: Node, flow: Flow, steps: TraceStep[], hops: string[]): ForwardResult {
  if (target.endpoint && flow.protocol === "Icmp") {
    steps.push({ kind: "listener", resource: target.name, detail: "Private endpoints carry only TCP and UDP, so ping never gets an answer. Test with TCP 443 (Test-NetConnection -Port 443, nc -zv or curl).", verdict: "fail" });
    return { ok: false, symptom: "timeout", summary: `${target.name} is a private endpoint: it doesn't answer ping.`, hops, flow };
  }
  // Learn (private-resolver-endpoints-rulesets): the inbound endpoint is a DNS listener; PacketWalk
  // only simulates DNS on it, so anything else (ping included) gets no answer.
  if (target.resolverEndpoint && (flow.protocol === "Icmp" || flow.port !== 53)) {
    steps.push({ kind: "listener", resource: target.name, detail: "A DNS private resolver inbound endpoint only answers DNS (TCP and UDP 53). Test it with nslookup <name> <endpoint IP> from a VM.", verdict: "fail" });
    return { ok: false, symptom: "timeout", summary: `${target.name} is a DNS resolver inbound endpoint: it only answers DNS on port 53.`, hops, flow };
  }
  // Learn (azure-firewall dns-settings): with DNS proxy on, "the firewall listens on port 53". The
  // query is addressed to the firewall, so its network and application rules don't apply to it.
  if (target.firewall && flow.port === 53 && flow.protocol !== "Icmp") {
    if (target.dnsProxy) {
      steps.push({ kind: "listener", resource: target.name, detail: `DNS proxy listening on ${flow.protocol.toUpperCase()} 53.`, verdict: "pass" });
      return { ok: true, symptom: "reply", summary: "", hops, target, flow };
    }
    steps.push({ kind: "firewall", resource: target.name, detail: "DNS proxy is off in the firewall policy, so the firewall doesn't listen on port 53.", verdict: "fail" });
    return { ok: false, symptom: "timeout", summary: `${target.name} has DNS proxy off, so nothing answers on port 53.`, hops, flow };
  }
  if (target.firewall) {
    steps.push({ kind: "firewall", resource: target.name, detail: "Azure Firewall doesn't answer connections to its own private IP; it only filters traffic passing through.", verdict: "fail" });
    return { ok: false, symptom: "timeout", summary: `${target.name} doesn't answer on its own address.`, hops, flow };
  }
  if (flow.protocol === "Icmp") {
    if (target.blocksIcmp) {
      steps.push({ kind: "listener", resource: target.name, detail: "The OS firewall blocks ICMP echo.", verdict: "fail" });
      return { ok: false, symptom: "timeout", summary: `${target.name}'s OS firewall blocks ping.`, hops, flow };
    }
    steps.push({ kind: "listener", resource: target.name, detail: "Answers ICMP echo.", verdict: "pass" });
    return { ok: true, symptom: "reply", summary: "", hops, target, flow };
  }
  // A VM with the DNS server role answers DNS on UDP and TCP 53.
  const open = target.listeners?.some((l) => l.protocol === flow.protocol && l.port === flow.port) || (!!target.dnsServer && flow.port === 53);
  if (!open) {
    steps.push({ kind: "listener", resource: target.name, detail: `Nothing listens on ${flow.protocol.toUpperCase()} ${flow.port}.`, verdict: "fail" });
    return { ok: false, symptom: "refused", summary: `Connection refused: ${target.name} has nothing on port ${flow.port}.`, hops, flow };
  }
  steps.push({ kind: "listener", resource: target.name, detail: `Listening on ${flow.protocol.toUpperCase()} ${flow.port}.`, verdict: "pass" });
  return { ok: true, symptom: "reply", summary: "", hops, target, flow };
}

/** Outbound: NIC NSG then subnet NSG. Inbound: subnet NSG then NIC NSG. */
function checkNsgs(t: Topology, vm: Node, flow: Flow, direction: Direction, steps: TraceStep[]): boolean {
  // NSGs are disabled on AzureFirewallSubnet (the platform protects the firewall itself), and aren't
  // supported on GatewaySubnet (validation refuses one there).
  if (vm.firewall || vm.vpnGateway) return true;
  const loc = findSubnet(t, vm.subnetId)!;
  let subnetNsg = loc.subnet.nsgId ? t.nsgs.find((n) => n.id === loc.subnet.nsgId) : undefined;
  if (vm.endpoint && subnetNsg && !endpointPolicies(loc.subnet).nsg) {
    steps.push({ kind: "nsg", resource: `${subnetNsg.name} (subnet of ${vm.name})`, detail: `Not applied: network policies for private endpoints are disabled on ${loc.subnet.name}, so its NSG doesn't filter traffic to private endpoints.`, verdict: "info" });
    subnetNsg = undefined;
  }
  const nicNsg = vm.nicNsgId ? t.nsgs.find((n) => n.id === vm.nicNsgId) : undefined;
  const order = direction === "Outbound" ? [["NIC", nicNsg], ["subnet", subnetNsg]] : [["subnet", subnetNsg], ["NIC", nicNsg]];
  for (const [where, nsg] of order as [string, typeof nicNsg][]) {
    if (!nsg) continue;
    const d = evaluateNsg(t, nsg, flow, direction, loc.subnet.id);
    const ok = d.access === "Allow";
    steps.push({ kind: "nsg", resource: `${nsg.name} (${where} of ${vm.name})`, detail: `${direction}: ${d.rule.name} (priority ${d.rule.priority}) → ${d.access}`, verdict: ok ? "pass" : "fail" });
    if (!ok) return false;
  }
  return true;
}

/** Crossing a peering with traffic from outside the sending VNet needs "allow forwarded traffic" on the receiving side. */
function peeringAllows(t: Topology, from: Vm, to: Vm, flow: Flow, steps: TraceStep[]): boolean {
  const a = findSubnet(t, from.subnetId)!.vnet;
  const b = findSubnet(t, to.subnetId)!.vnet;
  if (a.id === b.id) return true;
  const forwarded = !a.addressSpaces.some((c) => cidrContains(c, flow.srcIp));
  // Gateway transit: a spoke that uses the hub's gateway gets traffic from the gateway without "allow
  // forwarded traffic" (virtual-network-manage-peering: the spoke uses the remote gateway).
  if ((from as Node).vpnGateway && link(t, b.id, a.id)?.useRemoteGateways && link(t, a.id, b.id)?.allowGatewayTransit) {
    steps.push({ kind: "peering", resource: `${a.name} → ${b.name}`, detail: `From ${from.name} over gateway transit (${b.name} uses ${a.name}'s gateway).`, verdict: "pass" });
    return true;
  }
  if (!forwarded) {
    steps.push({ kind: "peering", resource: `${a.name} → ${b.name}`, detail: "Crosses the peering.", verdict: "pass" });
    return true;
  }
  const allowed = link(t, b.id, a.id)?.allowForwardedTraffic === true;
  steps.push({
    kind: "peering",
    resource: `${a.name} → ${b.name}`,
    detail: allowed ? "Forwarded traffic allowed on the receiving side." : `Traffic forwarded from outside ${a.name}, but ${b.name}'s peering doesn't allow forwarded traffic.`,
    verdict: allowed ? "pass" : "fail",
  });
  return allowed;
}

/** Routing-only walk for the reply, collecting the appliances it passes. */
function returnHops(t: Topology, from: Node, dstIp: string): { hops: string[]; error?: string } {
  const hops: string[] = [];
  const reply: Flow = { srcIp: from.privateIp!, dstIp, protocol: "Tcp" };
  const crossing = (a: Vm, b: Vm): string | undefined => {
    const scratch: TraceStep[] = [];
    return peeringAllows(t, a, b, reply, scratch) ? undefined : `reply blocked: ${scratch[scratch.length - 1].detail}`;
  };
  // A private endpoint answers straight back to the source, whatever the route tables say
  // (Learn inspect-traffic-with-azure-firewall: appliances in front of one must SNAT for symmetry).
  if (from.endpoint) {
    const own = findSubnet(t, from.subnetId)!.vnet;
    const back = vnetOfIp(t, dstIp);
    if (!back || (back.id !== own.id && !peeredVnets(t, own.id).some((v) => v.id === back.id))) return { hops, error: `${from.name} has no direct path back to ${dstIp}` };
    const origin = nodeByIp(t, dstIp);
    const err = origin ? crossing(from, origin) : undefined;
    return err ? { hops, error: err } : { hops };
  }
  let at: Node = from;
  for (let i = 0; i < MAX_HOPS; i++) {
    const edge = fromEdge(t, at, dstIp);
    if (edge) {
      if (at.id !== from.id && !hops.includes(at.id)) hops.push(at.id);
      if (hops.includes(edge.node.id)) return { hops, error: "routing loop on the way back" };
      hops.push(edge.node.id);
      at = edge.node;
      continue;
    }
    const route = lookupRoute(t, at.subnetId, dstIp);
    if (!route || route.nextHopType === "None") return { hops, error: `no route from ${at.name} back to ${dstIp}` };
    if (route.nextHopType === "VnetLocal" || route.nextHopType === "VNetPeering") {
      const origin = nodeByIp(t, dstIp);
      const err = origin ? crossing(at, origin) : undefined;
      return err ? { hops, error: err } : { hops };
    }
    if (route.nextHopType === "VirtualNetworkGateway" && !isBgpRoute(route)) {
      const v = findSubnet(t, at.subnetId)!.vnet;
      const x = throughGateway(t, v.id, v.name, route, dstIp);
      if (x.error || !x.node || !x.remote) return { hops, error: `reply from ${at.name}: ${x.error}` };
      if (at.id !== x.node.id) hops.push(x.node.id);
      if (hops.includes(x.remote.id)) return { hops, error: "routing loop on the way back" };
      if (x.kind === "expressroute" && x.remote.privateIp === dstIp) return { hops };
      hops.push(x.remote.id);
      at = x.remote;
      continue;
    }
    if (route.nextHopType !== "VirtualAppliance" && !isBgpRoute(route)) return { hops, error: `reply route from ${at.name} points to ${route.nextHopType}` };
    const app = nodeByIp(t, route.nextHopIp ?? "");
    if (!app || !app.ipForwarding) return { hops, error: `reply next hop ${route.nextHopIp} can't forward` };
    const err = crossing(at, app);
    if (err) return { hops, error: err };
    if (hops.includes(app.id)) return { hops, error: "routing loop on the way back" };
    hops.push(app.id);
    at = app;
  }
  return { hops, error: "too many hops on the way back" };
}

function lastFail(steps: TraceStep[]): string {
  const s = [...steps].reverse().find((x) => x.verdict === "fail");
  return s ? `${s.resource}: ${s.detail}` : "Blocked.";
}

function end(ok: boolean, symptom: Symptom, summary: string, steps: TraceStep[], hops: string[]): Trace {
  return { ok, symptom, summary, steps, hops };
}

// ---- Application Gateway (reverse proxy) ----

export const statusText = (code: number) => code === 200 ? "200 OK" : code === 403 ? "403 Forbidden" : code === 404 ? "404 Not Found" : code === 504 ? "504 Gateway Timeout" : "502 Bad Gateway";

function agwNode(gw: AppGateway, ip: string): Node {
  return { id: gw.id, name: gw.name, subnetId: gw.subnetId, privateIp: ip };
}

function agwHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * The gateway's own TCP connection from one of its instances to a backend: its subnet's outbound NSG
 * and routes, peering, the backend's inbound NSGs and listener, then the reply's path back to the
 * instance (a UDR that sends it through a firewall the request didn't cross is asymmetric: Learn
 * troubleshoot-http-502-bad-gateway, "asymmetric return-path routing").
 */
function gatewayLeg(t: Topology, gw: AppGateway, srcIp: string, dstIp: string, port: number, steps: TraceStep[]): { ok: boolean; detail: string; flow: Flow } {
  const node = agwNode(gw, srcIp);
  const flow: Flow = { srcIp, dstIp, protocol: "Tcp", port };
  const nats: Nat[] = [];
  const fwd = forward(t, node, flow, steps, [], nats);
  if (!fwd.ok) return { ok: false, detail: fwd.summary || lastFail(steps), flow };
  if (fwd.internet) return { ok: false, detail: "backends on the internet aren't simulated yet.", flow };
  if (fwd.gateway) return { ok: false, detail: "chaining one application gateway behind another isn't simulated.", flow };
  const back = checkReturn(t, fwd, nats, steps);
  if (back) return { ok: false, detail: back, flow };
  return { ok: true, detail: "", flow: fwd.flow };
}

export interface AgwTargetHealth {
  name: string;
  ip?: string;
  vmId?: string;
  healthy: boolean;
  reason: string;
}

/**
 * Backend health for one pool under one backend setting, as the portal's Backend health blade shows
 * it. Learn (application-gateway-probe-overview): the probe (default: GET / on the settings' protocol
 * and port) is healthy on a 200-399 answer; the gateway "automatically stops sending traffic to any
 * server it considers unhealthy". Apps are taken to answer 200 on any listening port.
 */
export function agwBackendHealth(t: Topology, gw: AppGateway, poolName: string, settingsName: string): AgwTargetHealth[] {
  const targets = agwPoolTargets(t, gw, poolName);
  const settings = gw.backendSettings.find((s) => s.name === settingsName);
  const src = agwInstanceIps(t, gw)[0];
  return targets.map((x) => {
    const base = { name: x.name, ip: x.ip, vmId: x.vmId };
    if (!settings) return { ...base, healthy: false, reason: `Backend setting ${settingsName} doesn't exist.` };
    const probe = effectiveProbe(gw, settings);
    if (probe.missing) return { ...base, healthy: false, reason: `Health probe ${probe.name} doesn't exist.` };
    if (!x.ip) return { ...base, healthy: false, reason: "The target has no IP address." };
    if (!src) return { ...base, healthy: false, reason: "The gateway has no instance address (its subnet is full)." };
    const scratch: TraceStep[] = [];
    const leg = gatewayLeg(t, gw, src, x.ip, probe.port, scratch);
    const what = `${probe.protocol.toUpperCase()} GET ${probe.path} on port ${probe.port}`;
    return leg.ok
      ? { ...base, healthy: true, reason: `${what} answers 200 (${probe.custom ? `custom probe ${probe.name}` : "default probe"}).` }
      : { ...base, healthy: false, reason: `${what} from ${src} fails: ${leg.detail}` };
  });
}

/**
 * A TCP connection arriving at a listener. The gateway accepts it (it ends the client's session), then
 * routes the HTTP request: rule by priority, a healthy member of the rule's pool, and a new connection
 * from one of its instances to that member on the backend settings' port.
 */
function enterGateway(t: Topology, gw: AppGateway, frontend: "Public" | "Private", flow: Flow, steps: TraceStep[]): { summary: string; hit?: GatewayHit } {
  const r = gatewayAnswer(t, gw, frontend, flow, steps);
  if (r.hit) r.hit.path = splitUri(flow.http?.uri ?? "/").path || "/";
  return r;
}

function gatewayAnswer(t: Topology, gw: AppGateway, frontend: "Public" | "Private", flow: Flow, steps: TraceStep[]): { summary: string; hit?: GatewayHit } {
  const res = `${gw.name} (${frontend.toLowerCase()} ${flow.dstIp})`;
  if (flow.protocol !== "Tcp") {
    steps.push({ kind: "appgateway", resource: res, detail: "Application Gateway only takes TCP connections on its listener ports; ping and UDP aren't simulated here. Test TCP to a listener port (nc -zv, Test-NetConnection -Port, curl).", verdict: "fail" });
    return { summary: `${gw.name} only answers TCP on its listener ports.` };
  }
  const m = routeRequest(gw, frontend, flow.port, flow.fqdn);
  if (m.kind === "no-listener") {
    steps.push({ kind: "appgateway", resource: res, detail: `No listener on the ${frontend.toLowerCase()} frontend IP for port ${flow.port}.`, verdict: "fail" });
    return { summary: `${gw.name} has no listener on port ${flow.port} of its ${frontend.toLowerCase()} frontend.` };
  }
  const names = m.kind === "rule" ? m.listener.name : m.listeners.map((l) => l.name).join(", ");
  steps.push({ kind: "appgateway", resource: res, detail: `Listener ${names} accepts the TCP connection on port ${flow.port}. The gateway ends the client's session here and proxies HTTP requests.`, verdict: "pass" });
  // WAF_v2: the listener's (per-site) or the gateway's (global) WAF policy inspects the request before
  // it's routed (Learn ag-overview: a blocked request gets 403 and is never forwarded to the back end).
  const wp = effectiveWafPolicy(t, gw, m.kind === "rule" ? m.listener : undefined);
  let waf: WafVerdict | undefined;
  if (wp) {
    const req = flow.http ?? defaultRequest(flow.fqdn ?? flow.dstIp);
    waf = evaluateWaf(wp.policy, req, flow.srcIp, wp.scope);
    const matched = waf.log.map((e) => `${e.ruleId} ${e.action}`).join(", ");
    steps.push({ kind: "appgateway", resource: `WAF policy ${wp.policy.name} (${wp.scope === "PerSite" ? "per-site" : "global"}, ${wp.policy.mode})`, detail: `${req.method} ${req.uri}: ${waf.summary}${matched ? ` Log: ${matched}.` : ""}`, verdict: waf.blocked ? "fail" : waf.detected ? "info" : "pass" });
    if (waf.blocked) return { summary: "", hit: { name: gw.name, status: 403, detail: waf.summary, rule: m.kind === "rule" ? m.rule.name : undefined, waf } };
  }
  const status = (code: 404 | 502, detail: string, rule?: string): { summary: string; hit: GatewayHit } => {
    steps.push({ kind: "appgateway", resource: gw.name, detail: `HTTP ${statusText(code)}: ${detail}`, verdict: "fail" });
    return { summary: "", hit: { name: gw.name, status: code, detail, rule, waf } };
  };
  if (m.kind === "no-host") {
    const host = flow.fqdn ? `Host ${flow.fqdn}` : "A request by IP address (no host name)";
    return status(404, `${host} matches none of the multi-site listeners (${m.listeners.flatMap((l) => l.hostNames ?? []).join(", ")}) and there's no basic listener on this port.`);
  }
  const rule = m.rule;
  const settings = gw.backendSettings.find((s) => s.name === rule.backendSettings);
  const targets = agwPoolTargets(t, gw, rule.backendPool);
  if (!settings) return status(502, `Rule ${rule.name}'s backend setting ${rule.backendSettings} doesn't exist.`, rule.name);
  if (!targets.length) return status(502, `Rule ${rule.name} sends requests to backend pool ${rule.backendPool}, which is empty.`, rule.name);
  const health = agwBackendHealth(t, gw, rule.backendPool, settings.name);
  const up = health.filter((h) => h.healthy);
  if (!up.length) return status(502, `No healthy backend in pool ${rule.backendPool} (${health[0].name}: ${health[0].reason})`, rule.name);
  const key = `${flow.srcIp}|${flow.dstIp}|${flow.port}|${flow.fqdn ?? ""}`;
  const pick = up[agwHash(key) % up.length];
  const instances = agwInstanceIps(t, gw);
  const inst = instances[agwHash(`i|${key}`) % instances.length];
  steps.push({ kind: "appgateway", resource: gw.name, detail: `Rule ${rule.name} (priority ${rule.priority}) sends it to pool ${rule.backendPool} (${up.length} of ${health.length} healthy): a new connection from instance ${inst} to ${pick.name} ${pick.ip}:${settings.port} (backend setting ${settings.name}). The backend sees ${inst} as the source; the client's IP is in X-Forwarded-For.`, verdict: "pass" });
  const leg = gatewayLeg(t, gw, inst, pick.ip!, settings.port, steps);
  if (!leg.ok) return status(502, `${gw.name} can't connect to ${pick.name} ${pick.ip}:${settings.port}: ${leg.detail}`, rule.name);
  return { summary: "", hit: { name: gw.name, status: 200, detail: `Proxied to ${pick.name} by rule ${rule.name}.`, rule: rule.name, backend: pick.name, backendFlow: leg.flow, waf } };
}

/** An internet client to the gateway's public frontend: the gateway subnet's inbound NSG, then the gateway. */
function walkGatewayPublic(t: Topology, flow: Flow, gw: AppGateway): Trace {
  const steps: TraceStep[] = [];
  steps.push({ kind: "internet", resource: `Internet client ${flow.srcIp}`, detail: `Arrives at ${gw.name}'s public frontend ${flow.dstIp}.`, verdict: "pass" });
  const node = agwNode(gw, agwInstanceIps(t, gw)[0] ?? flow.dstIp);
  if (!checkNsgs(t, node, flow, "Inbound", steps)) return end(false, "timeout", lastFail(steps), steps, []);
  const g = enterGateway(t, gw, "Public", flow, steps);
  if (!g.hit) return end(false, "timeout", g.summary, steps, []);
  const h = g.hit;
  const http = h.status === 200 ? `HTTP requests are proxied to ${h.backend} (${h.backendFlow?.dstIp}:${h.backendFlow?.port}).` : `But HTTP requests get ${statusText(h.status)}: ${h.detail}`;
  return { ...end(true, "reply", `TCP connection to ${gw.name} (${flow.dstIp}) on port ${flow.port} succeeded. ${http}`, steps, []), delivered: h.backendFlow, gateway: h };
}

// ---- Azure Front Door (global reverse proxy, see frontDoor.ts) ----

export interface FdOriginHealth {
  name: string;
  hostName: string;
  ip?: string;
  enabled: boolean;
  healthy: boolean;
  reason: string;
}

/** Front Door's connection to an origin from the AzureFrontDoor.Backend range, as an internet client of the lab. */
function originLeg(t: Topology, origin: FdOrigin, port: number, http: import("./types").HttpRequest): { trace?: Trace; ip?: string; error?: string } {
  const r = resolveOriginHost(t, origin.hostName);
  if (!r.ip) return { error: r.error };
  if (r.ip === FRONT_DOOR_IP) return { ip: r.ip, error: "Using another Front Door endpoint as an origin isn't simulated." };
  const host = origin.originHostHeader?.trim() || origin.hostName.trim();
  const tr = walk(t, { sourceVmId: INTERNET_SOURCE, sourceIp: FRONT_DOOR_BACKEND_IP, destinationIp: r.ip, protocol: "Tcp", port, fqdn: host, http: { ...http, headers: { ...http.headers, host } } });
  for (const s of tr.steps) s.resource = s.resource.replace(`Internet client ${FRONT_DOOR_BACKEND_IP}`, `Front Door (AzureFrontDoor.Backend ${FRONT_DOOR_BACKEND_IP})`);
  return { trace: tr, ip: r.ip };
}

/** The HTTP status an origin's answer gives, or why it failed. */
function originStatus(tr: Trace): { status: 200 | 403 | 404 | 502 | 504; detail: string } {
  if (!tr.ok) return { status: 504, detail: tr.summary };
  if (tr.gateway) return { status: tr.gateway.status, detail: tr.gateway.detail };
  if (tr.service?.denied) return { status: 403, detail: tr.service.denied };
  return { status: 200, detail: tr.summary };
}

/**
 * Health of each origin in a group, as the origin group's health view shows it. Learn (health-probes): a
 * probe is healthy only on 200 OK, it uses the origin's port for the probe protocol, and disabled origins
 * are excluded. With probes disabled (single origin), the origin is taken as healthy.
 */
export function frontDoorOriginHealth(t: Topology, group: FdOriginGroup): FdOriginHealth[] {
  return group.origins.map((o) => {
    const base = { name: o.name, hostName: o.hostName, enabled: fdOriginEnabled(o) };
    if (!base.enabled) return { ...base, healthy: false, reason: "Disabled: Front Door doesn't send it requests or probes." };
    const p = group.probe;
    if (!p) return { ...base, ip: resolveOriginHost(t, o.hostName).ip, healthy: true, reason: "Health probes are disabled, so Front Door treats the origin as healthy." };
    const port = p.protocol === "Http" ? o.httpPort ?? 80 : o.httpsPort ?? 443;
    const leg = originLeg(t, o, port, { method: p.method, uri: p.path, headers: { host: o.hostName, "user-agent": "Edge Health Probe" } });
    const what = `${p.protocol.toUpperCase()} ${p.method} ${p.path} on port ${port}`;
    if (!leg.trace) return { ...base, ip: leg.ip, healthy: false, reason: `${what}: ${leg.error}` };
    const st = originStatus(leg.trace);
    return st.status === 200
      ? { ...base, ip: leg.ip, healthy: true, reason: `${what} answers 200 OK.` }
      : { ...base, ip: leg.ip, healthy: false, reason: `${what} ${st.status === 504 ? "gets no answer" : `answers ${statusText(st.status)}`}: ${st.detail}` };
  });
}

/**
 * A client's TCP connection at a Front Door edge: Front Door ends it, matches the host to an endpoint and the
 * request to a route, picks an origin from the route's origin group, and opens its own connection to it.
 */
function walkFrontDoor(t: Topology, flow: Flow, steps: TraceStep[], hops: string[]): Trace {
  const edge = `Front Door edge (${FRONT_DOOR_IP})`;
  if (flow.protocol !== "Tcp" || (flow.port !== 80 && flow.port !== 443)) {
    steps.push({ kind: "frontdoor", resource: edge, detail: "Front Door only accepts HTTP on TCP 80 and HTTPS on TCP 443; it doesn't answer ping or other ports.", verdict: "fail" });
    return end(false, "timeout", "Front Door only answers HTTP on port 80 and HTTPS on port 443.", steps, hops);
  }
  const protocol: FdProtocol = flow.port === 443 ? "Https" : "Http";
  const http = flow.http ?? defaultRequest(flow.fqdn ?? flow.dstIp);
  const path = splitUri(http.uri).path || "/";
  const answer = (hit: GatewayHit, tr?: Trace): Trace => {
    const text = hit.status === 200 ? `HTTP requests are served by origin ${hit.frontDoor?.origin} through Front Door.` : `But HTTP requests get ${statusText(hit.status)}: ${hit.detail}`;
    return { ...end(true, "reply", `TCP connection to Front Door (${flow.fqdn ?? FRONT_DOOR_IP}) on port ${flow.port} succeeded. ${text}`, steps, [...hops, ...(tr?.hops ?? [])]), delivered: tr?.delivered, gateway: { ...hit, path } };
  };
  const ep = frontDoorEndpointByHost(t, flow.fqdn);
  if (!ep) {
    const detail = flow.fqdn
      ? `Host ${flow.fqdn} isn't the domain of any Front Door endpoint, so Front Door rejects the request with 404 (route matching: no exact frontend host match).`
      : "A request by IP address has no host name, so it matches no Front Door endpoint and gets 404. Use the endpoint's host name.";
    steps.push({ kind: "frontdoor", resource: edge, detail, verdict: "fail" });
    return answer({ name: "Front Door", status: 404, detail, frontDoor: { endpoint: "" } });
  }
  const res = `${ep.profile.name}/${ep.endpoint}`;
  const m = matchFdRoute(ep.profile, ep.endpoint, protocol, http.uri);
  if (m.kind === "no-route") {
    steps.push({ kind: "frontdoor", resource: res, detail: m.detail, verdict: "fail" });
    return answer({ name: ep.profile.name, status: 404, detail: m.detail, frontDoor: { endpoint: ep.endpoint } });
  }
  const route = m.route;
  steps.push({ kind: "frontdoor", resource: res, detail: `${protocol.toUpperCase()} ${http.method} ${path} matches route ${route.name} (pattern ${m.pattern}), which sends it to origin group ${route.originGroup}.`, verdict: "pass" });
  const group = ep.profile.originGroups.find((g) => g.name === route.originGroup);
  if (!group) {
    const detail = `Route ${route.name}'s origin group ${route.originGroup} doesn't exist.`;
    steps.push({ kind: "frontdoor", resource: res, detail, verdict: "fail" });
    return answer({ name: ep.profile.name, status: 504, detail, rule: route.name, frontDoor: { endpoint: ep.endpoint, route: route.name } });
  }
  const health = frontDoorOriginHealth(t, group);
  const pick = selectFdOrigin(group, (o) => health.find((h) => h.name === o.name)?.healthy ?? false, `${flow.srcIp}|${flow.fqdn}|${http.uri}`);
  if (!pick.origin) {
    steps.push({ kind: "frontdoor", resource: `${ep.profile.name}/${group.name}`, detail: pick.detail, verdict: "fail" });
    return answer({ name: ep.profile.name, status: 504, detail: pick.detail, rule: route.name, frontDoor: { endpoint: ep.endpoint, route: route.name } });
  }
  const origin = pick.origin;
  const conn = originConnection(route, origin, protocol);
  steps.push({ kind: "frontdoor", resource: `${ep.profile.name}/${group.name}`, detail: `${pick.detail} Sends it to ${origin.name} (${origin.hostName}) over ${conn.protocol.toUpperCase()} port ${conn.port} (forwarding protocol ${route.forwardingProtocol}), from the AzureFrontDoor.Backend range. The origin sees Front Door's address as the source; the client's IP is in X-Forwarded-For.`, verdict: pick.allDown ? "info" : "pass" });
  const leg = originLeg(t, origin, conn.port, http);
  const fd = { endpoint: ep.endpoint, route: route.name, origin: origin.name };
  if (!leg.trace) {
    steps.push({ kind: "frontdoor", resource: origin.name, detail: leg.error ?? "The origin can't be reached.", verdict: "fail" });
    return answer({ name: ep.profile.name, status: 504, detail: `${origin.name}: ${leg.error}`, rule: route.name, frontDoor: fd });
  }
  steps.push(...leg.trace.steps);
  const st = originStatus(leg.trace);
  const backend = leg.trace.gateway?.backend ?? (leg.trace.delivered ? nodeByIp(t, leg.trace.delivered.dstIp)?.name : undefined) ?? leg.trace.service?.account;
  if (st.status === 504) {
    const detail = `Origin ${origin.name} (${origin.hostName}) didn't answer: ${st.detail}`;
    steps.push({ kind: "frontdoor", resource: ep.profile.name, detail: `HTTP 504 Gateway Timeout: ${detail}`, verdict: "fail" });
    return answer({ name: ep.profile.name, status: 504, detail, rule: route.name, frontDoor: fd }, leg.trace);
  }
  if (st.status !== 200) return answer({ name: ep.profile.name, status: st.status, detail: `Origin ${origin.name} answered ${statusText(st.status)}: ${st.detail}`, rule: route.name, frontDoor: fd, waf: leg.trace.gateway?.waf }, leg.trace);
  return answer({ name: ep.profile.name, status: 200, detail: `Served by ${origin.name}${backend ? ` (${backend})` : ""}.`, rule: route.name, backend: backend ?? origin.name, backendFlow: leg.trace.delivered, frontDoor: fd, waf: leg.trace.gateway?.waf }, leg.trace);
}
