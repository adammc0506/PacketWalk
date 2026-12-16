// The packet walk: one flow, followed hop by hop through the checks Azure applies,
// stopping at the first that fails and naming it. Nothing is transmitted.

import { cidrContains } from "./ip";
import { findSubnet, link, vmByIp } from "./model";
import { evaluateNsg, type Flow } from "./nsg";
import { lookupRoute } from "./routes";
import type { Direction, Protocol, Topology, Vm } from "./types";

export type Verdict = "pass" | "fail" | "info";
export type Symptom = "reply" | "timeout" | "refused";

export interface TraceStep {
  kind: "nsg" | "route" | "peering" | "appliance" | "host" | "listener" | "return" | "internet";
  resource: string;
  detail: string;
  verdict: Verdict;
}

export interface WalkRequest {
  sourceVmId: string;
  destinationIp: string;
  protocol: Protocol;
  port?: number;
}

export interface Trace {
  ok: boolean;
  symptom: Symptom;
  /** One sentence, shown in the terminal and explain panel. */
  summary: string;
  steps: TraceStep[];
  /** VMs that forwarded the traffic (appliances), in order. */
  hops: string[];
}

const MAX_HOPS = 16;

export function walk(t: Topology, req: WalkRequest): Trace {
  const steps: TraceStep[] = [];
  const src = t.vms.find((v) => v.id === req.sourceVmId);
  if (!src?.privateIp) return end(false, "timeout", "Source machine has no IP address.", steps, []);
  const flow: Flow = { srcIp: src.privateIp, dstIp: req.destinationIp, protocol: req.protocol, port: req.port };

  const fwd = forward(t, src, flow, steps);
  if (!fwd.ok) return end(false, fwd.symptom, fwd.summary, steps, fwd.hops);
  if (fwd.internet) return end(true, "reply", fwd.summary, steps, fwd.hops);

  // Return path: NSGs are stateful so replies pass them, but routing must bring the reply
  // back through the same stateful appliances, or the appliance drops it.
  const target = fwd.target!;
  const back = returnHops(t, target, flow.srcIp);
  if (back.error) {
    steps.push({ kind: "return", resource: target.name, detail: back.error, verdict: "fail" });
    return end(false, "timeout", `The reply can't get back: ${back.error}`, steps, fwd.hops);
  }
  const fwdSet = [...fwd.hops].sort().join(",");
  const backSet = [...back.hops].sort().join(",");
  if (fwdSet !== backSet) {
    const name = (id: string) => t.vms.find((v) => v.id === id)?.name ?? id;
    const detail = `Request went via ${fwd.hops.map(name).join(", ") || "no appliance"}, reply returns via ${back.hops.map(name).join(", ") || "no appliance"}. A stateful appliance drops traffic it only sees one direction of.`;
    steps.push({ kind: "return", resource: target.name, detail, verdict: "fail" });
    return end(false, "timeout", "Asymmetric routing: the reply takes a different path.", steps, fwd.hops);
  }
  steps.push({ kind: "return", resource: target.name, detail: "Reply follows the same path back; NSGs allow it as return traffic.", verdict: "pass" });
  const summary = flow.protocol === "Icmp"
    ? `Echo reply from ${target.name} (${flow.dstIp}).`
    : `${flow.protocol.toUpperCase()} connection to ${target.name} (${flow.dstIp}) on port ${flow.port} succeeded.`;
  return end(true, "reply", summary, steps, fwd.hops);
}

interface ForwardResult {
  ok: boolean;
  symptom: Symptom;
  summary: string;
  hops: string[];
  target?: Vm;
  internet?: boolean;
}

function forward(t: Topology, src: Vm, flow: Flow, steps: TraceStep[]): ForwardResult {
  let from = src;
  const hops: string[] = [];
  const fail = (symptom: Symptom, summary: string): ForwardResult => ({ ok: false, symptom, summary, hops });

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
        if (!loc.subnet.defaultOutboundAccess) {
          steps.push({ kind: "internet", resource: loc.subnet.name, detail: "Private subnet with no outbound method (no NAT Gateway, public IP or firewall SNAT).", verdict: "fail" });
          return fail("timeout", "No outbound internet: the subnet is private and has no outbound method.");
        }
        steps.push({ kind: "internet", resource: loc.subnet.name, detail: "Leaves Azure through default outbound access.", verdict: "pass" });
        return { ok: true, symptom: "reply", summary: `Reached ${flow.dstIp} on the internet (simulated).`, hops, internet: true };
      }
      case "VnetLocal":
      case "VNetPeering": {
        const target = vmByIp(t, flow.dstIp);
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
        const appliance = vmByIp(t, nextIp);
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
        if (!appliance.ipForwarding) {
          steps.push({ kind: "appliance", resource: appliance.name, detail: "IP forwarding is off on its NIC, so it drops traffic not addressed to it.", verdict: "fail" });
          return fail("timeout", `${appliance.name} has IP forwarding off.`);
        }
        if (hops.includes(appliance.id)) {
          steps.push({ kind: "appliance", resource: appliance.name, detail: "Traffic came back to an appliance it already passed: routing loop.", verdict: "fail" });
          return fail("timeout", "Routing loop.");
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

function deliver(target: Vm, flow: Flow, steps: TraceStep[], hops: string[]): ForwardResult {
  if (flow.protocol === "Icmp") {
    if (target.blocksIcmp) {
      steps.push({ kind: "listener", resource: target.name, detail: "The OS firewall blocks ICMP echo.", verdict: "fail" });
      return { ok: false, symptom: "timeout", summary: `${target.name}'s OS firewall blocks ping.`, hops };
    }
    steps.push({ kind: "listener", resource: target.name, detail: "Answers ICMP echo.", verdict: "pass" });
    return { ok: true, symptom: "reply", summary: "", hops, target };
  }
  const open = target.listeners?.some((l) => l.protocol === flow.protocol && l.port === flow.port);
  if (!open) {
    steps.push({ kind: "listener", resource: target.name, detail: `Nothing listens on ${flow.protocol.toUpperCase()} ${flow.port}.`, verdict: "fail" });
    return { ok: false, symptom: "refused", summary: `Connection refused: ${target.name} has nothing on port ${flow.port}.`, hops };
  }
  steps.push({ kind: "listener", resource: target.name, detail: `Listening on ${flow.protocol.toUpperCase()} ${flow.port}.`, verdict: "pass" });
  return { ok: true, symptom: "reply", summary: "", hops, target };
}

/** Outbound: NIC NSG then subnet NSG. Inbound: subnet NSG then NIC NSG. */
function checkNsgs(t: Topology, vm: Vm, flow: Flow, direction: Direction, steps: TraceStep[]): boolean {
  const loc = findSubnet(t, vm.subnetId)!;
  const subnetNsg = loc.subnet.nsgId ? t.nsgs.find((n) => n.id === loc.subnet.nsgId) : undefined;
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
function returnHops(t: Topology, from: Vm, dstIp: string): { hops: string[]; error?: string } {
  const hops: string[] = [];
  const reply: Flow = { srcIp: from.privateIp!, dstIp, protocol: "Tcp" };
  const crossing = (a: Vm, b: Vm): string | undefined => {
    const scratch: TraceStep[] = [];
    return peeringAllows(t, a, b, reply, scratch) ? undefined : `reply blocked: ${scratch[scratch.length - 1].detail}`;
  };
  let at = from;
  for (let i = 0; i < MAX_HOPS; i++) {
    const route = lookupRoute(t, at.subnetId, dstIp);
    if (!route || route.nextHopType === "None") return { hops, error: `no route from ${at.name} back to ${dstIp}` };
    if (route.nextHopType === "VnetLocal" || route.nextHopType === "VNetPeering") {
      const origin = vmByIp(t, dstIp);
      const err = origin ? crossing(at, origin) : undefined;
      return err ? { hops, error: err } : { hops };
    }
    if (route.nextHopType !== "VirtualAppliance") return { hops, error: `reply route from ${at.name} points to ${route.nextHopType}` };
    const app = vmByIp(t, route.nextHopIp ?? "");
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
