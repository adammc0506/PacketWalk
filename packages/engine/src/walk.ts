// The packet walk: one flow, followed hop by hop through the checks Azure applies,
// stopping at the first that fails and naming it. Nothing is transmitted.

import { evaluateFirewall, isPrivateIp, firewallByPrivateIp, firewallByPublicIp, firewallDns, firewallPrivateIp, firewalls } from "./firewall";
import { cidrContains } from "./ip";
import { balance, hasAnyNsg, lbFrontendAt, lbPublicFrontendAt } from "./loadBalancer";
import { findSubnet, link, peeredVnets, vnetOfIp } from "./model";
import { firewallEgress, natEgressIp, natGatewayForSubnet } from "./natGateway";
import { evaluateNsg, type Flow } from "./nsg";
import { endpointByIp, endpointPolicies, storageAccounts, storageByPublicIp } from "./privatelink";
import { lookupRoute } from "./routes";
import type { Direction, Protocol, Topology, Vm } from "./types";

export type Verdict = "pass" | "fail" | "info";
export type Symptom = "reply" | "timeout" | "refused";

export interface TraceStep {
  kind: "nsg" | "route" | "peering" | "appliance" | "firewall" | "host" | "listener" | "return" | "internet" | "service" | "loadbalancer";
  resource: string;
  detail: string;
  verdict: Verdict;
}

/** Use as sourceVmId to send from a simulated client on the internet. */
export const INTERNET_SOURCE = "internet";
export const DEFAULT_INTERNET_IP = "198.51.100.10";

export interface WalkRequest {
  sourceVmId: string;
  /** For the internet source: the client's public IP. */
  sourceIp?: string;
  destinationIp: string;
  protocol: Protocol;
  port?: number;
  /** Host name for HTTP(S), used by firewall application rules. */
  fqdn?: string;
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
    flow = { srcIp: req.sourceIp || DEFAULT_INTERNET_IP, dstIp: req.destinationIp, protocol: req.protocol, port: req.port, fqdn: req.fqdn };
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
    flow = { srcIp: src.privateIp, dstIp: req.destinationIp, protocol: req.protocol, port: req.port, fqdn: req.fqdn };
    fwd = forward(t, src, flow, steps, [], nats);
  }
  if (!fwd.ok) return end(false, fwd.symptom, fwd.summary, steps, fwd.hops);
  if (fwd.internet) return { ...end(true, "reply", fwd.summary, steps, fwd.hops), service: fwd.service, egressIp: fwd.egressIp };

  // Return path: NSGs are stateful so replies pass them, but routing must bring the reply
  // back through the same stateful appliances, or the appliance drops it.
  // Each NAT splits the reply into legs: to the translated source, then on to the original.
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
      return end(false, "timeout", `The reply can't get back: ${back.error}`, steps, fwd.hops);
    }
    backHops.push(...back.hops);
  }
  backHops.push(...nats.map((n) => n.node.id));
  const fwdSet = [...new Set(fwd.hops)].sort().join(",");
  const backSet = [...new Set(backHops)].sort().join(",");
  if (fwdSet !== backSet) {
    const name = (id: string) => t.vms.find((v) => v.id === id)?.name ?? firewalls(t).find((f) => f.id === id)?.name ?? id;
    const uniq = (h: string[]) => [...new Set(h)].map(name).join(", ") || "no appliance";
    const pe = target.endpoint
      ? " Private endpoints reply straight to the source address and ignore route tables, so an appliance in front of one must SNAT (Azure Firewall application rules always do)."
      : "";
    const detail = `Request went via ${uniq(fwd.hops)}, reply returns via ${uniq(backHops)}. A stateful appliance drops traffic it only sees one direction of.${pe}`;
    steps.push({ kind: "return", resource: target.name, detail, verdict: "fail" });
    return end(false, "timeout", "Asymmetric routing: the reply takes a different path.", steps, fwd.hops);
  }
  steps.push({ kind: "return", resource: target.name, detail: "Reply follows the same path back; NSGs allow it as return traffic.", verdict: "pass" });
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
function walkPublicLb(t: Topology, flow: Flow, lbName: string, decide: () => ReturnType<typeof balance>): Trace {
  const steps: TraceStep[] = [];
  steps.push({ kind: "internet", resource: `Internet client ${flow.srcIp}`, detail: `Arrives at ${lbName}'s public frontend ${flow.dstIp}.`, verdict: "pass" });
  const d = decide();
  steps.push({ kind: "loadbalancer", resource: `${lbName} (${flow.dstIp})`, detail: d.detail, verdict: d.ok ? "pass" : "fail" });
  if (d.answeredByLb) return end(true, "reply", `Echo reply from ${flow.dstIp} (${lbName} answers ping itself).`, steps, []);
  if (d.unreachable) return end(false, "timeout", `Reply from ${flow.dstIp}: Destination host unreachable. ${d.detail}`, steps, []);
  if (!d.ok || !d.backend || !d.flow) return end(false, "timeout", `${lbName}: ${d.detail}`, steps, []);
  const backend = d.backend;
  const final = d.flow;
  if (!hasAnyNsg(t, backend)) {
    steps.push({ kind: "nsg", resource: backend.name, detail: "No NSG on the subnet or network interface. A Standard load balancer is closed to inbound traffic unless an NSG allows it, so the flow is dropped. Add an NSG with an inbound allow rule.", verdict: "fail" });
    return end(false, "timeout", `${backend.name} has no NSG, and a Standard public load balancer only lets in traffic an NSG allows.`, steps, []);
  }
  if (!checkNsgs(t, backend, final, "Inbound", steps)) return end(false, "timeout", lastFail(steps), steps, []);
  const got = deliver(backend, final, steps, []);
  if (!got.ok) return end(false, got.symptom, got.summary, steps, []);
  const route = lookupRoute(t, backend.subnetId, flow.srcIp);
  if (!route || route.nextHopType !== "Internet") {
    const where = !route ? "no route" : `route ${route.prefix} → ${route.nextHopType}${route.nextHopIp ? ` ${route.nextHopIp}` : ""} (${route.source === "User" ? route.name : "system route"})`;
    const app = route?.nextHopType === "VirtualAppliance" ? nodeByIp(t, route.nextHopIp ?? "") : undefined;
    const detail = app
      ? `The reply to ${flow.srcIp} follows ${where} to ${app.name}, not back through ${lbName}. ${app.name} never saw the request, so it drops the reply (asymmetric routing). Send the client's traffic in through the firewall (DNAT) instead, or add a route for the client's range with next hop Internet.`
      : `The reply to ${flow.srcIp} can't go back to the internet: ${where}.`;
    steps.push({ kind: "return", resource: backend.name, detail, verdict: "fail" });
    return end(false, "timeout", app ? "Asymmetric routing: the reply goes to an appliance instead of back through the load balancer." : `The reply can't get back: ${where}.`, steps, []);
  }
  steps.push({ kind: "return", resource: backend.name, detail: `Reply goes back through ${lbName} to the client (route ${route.prefix} → Internet).`, verdict: "pass" });
  return { ...end(true, "reply", `${flow.protocol.toUpperCase()} connection to ${flow.dstIp} (${lbName} → ${backend.name}, ${final.dstIp}:${final.port}) on port ${flow.port} succeeded.`, steps, []), delivered: final };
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
}

function forward(t: Topology, src: Node, startFlow: Flow, steps: TraceStep[], startHops: string[], nats: Nat[]): ForwardResult {
  let from = src;
  let flow = { ...startFlow };
  const hops: string[] = [...startHops];
  const fail = (symptom: Symptom, summary: string): ForwardResult => ({ ok: false, symptom, summary, hops, flow });

  for (let i = 0; i < MAX_HOPS; i++) {
    const loc = findSubnet(t, from.subnetId);
    if (!loc) return fail("timeout", `${from.name} is not in a subnet.`);

    if (!checkNsgs(t, from, flow, "Outbound", steps)) return fail("timeout", lastFail(steps));

    const route = lookupRoute(t, loc.subnet.id, flow.dstIp);
    if (!route) return fail("timeout", "No route matches the destination.");
    const via = route.nextHopIp ? ` ${route.nextHopIp}` : "";
    steps.push({ kind: "route", resource: `${loc.vnet.name}/${loc.subnet.name}`, detail: `${route.prefix} → ${route.nextHopType}${via} (${route.source === "User" ? route.name : "system route"})`, verdict: route.nextHopType === "None" ? "fail" : "pass" });

    switch (route.nextHopType) {
      case "None":
        return fail("timeout", `Route ${route.prefix} has next hop None, so the traffic is dropped.`);
      case "VirtualNetworkGateway":
        steps.push({ kind: "route", resource: route.name, detail: "Gateways are not simulated yet.", verdict: "fail" });
        return fail("timeout", "Next hop is a gateway, which isn't simulated yet.");
      case "Internet": {
        const pfe = lbPublicFrontendAt(t, flow.dstIp);
        if (pfe) {
          steps.push({ kind: "loadbalancer", resource: `${pfe.lb.name} (${pfe.frontend.name} ${flow.dstIp})`, detail: "Reaching a public load balancer frontend from inside Azure (out through an outbound public IP and back in) isn't simulated yet. Test it from the Internet client source.", verdict: "fail" });
          return fail("timeout", `Testing ${pfe.lb.name}'s public frontend from a VM isn't simulated yet; use the Internet client.`);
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
        if (!loc.subnet.defaultOutboundAccess) {
          steps.push({ kind: "internet", resource: loc.subnet.name, detail: "Private subnet with no outbound method (no NAT gateway, public IP or firewall SNAT).", verdict: "fail" });
          return fail("timeout", "No outbound internet: the subnet is private and has no outbound method. Associate a NAT gateway with the subnet.");
        }
        steps.push({ kind: "internet", resource: loc.subnet.name, detail: "Leaves Azure through default outbound access (an Azure-chosen public IP that can change; not recommended).", verdict: "pass" });
        return { ok: true, symptom: "reply", summary: `Reached ${what} on the internet through default outbound access (simulated).`, hops, internet: true, flow, service: service() };
      }
      case "VnetLocal":
      case "VNetPeering":
      case "InterfaceEndpoint": {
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
  // NSGs are disabled on AzureFirewallSubnet (the platform protects the firewall itself).
  if (vm.firewall) return true;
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
    const route = lookupRoute(t, at.subnetId, dstIp);
    if (!route || route.nextHopType === "None") return { hops, error: `no route from ${at.name} back to ${dstIp}` };
    if (route.nextHopType === "VnetLocal" || route.nextHopType === "VNetPeering") {
      const origin = nodeByIp(t, dstIp);
      const err = origin ? crossing(at, origin) : undefined;
      return err ? { hops, error: err } : { hops };
    }
    if (route.nextHopType !== "VirtualAppliance") return { hops, error: `reply route from ${at.name} points to ${route.nextHopType}` };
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
