// Azure Load Balancer (Standard SKU, internal frontends).
// Learn: https://learn.microsoft.com/azure/load-balancer/components
//        https://learn.microsoft.com/azure/load-balancer/load-balancer-custom-probe-overview
//        https://learn.microsoft.com/azure/load-balancer/load-balancer-faqs
// Load Balancer is a pass-through layer 4 service: without floating IP the backend sees its own IP
// as the destination (Learn load-balancer-floating-ip: "Azure exposes the VM instances' IP address")
// and the client's IP as the source, so backend NSGs and replies work as for direct traffic.

import { cidrContains, parseCidr } from "./ip";
import { findSubnet } from "./model";
import { securityVerdict, type Flow } from "./nsg";
import type { LbProbe, LbRule, LoadBalancer, Topology, Vm } from "./types";

/** Source of every IPv4 health probe (Learn load-balancer-custom-probe-overview). */
export const PROBE_SOURCE = "168.63.129.16";

export const loadBalancers = (t: Topology): LoadBalancer[] => t.loadBalancers ?? [];

/** The load balancer frontend that owns this private IP, if any. */
export function lbFrontendAt(t: Topology, ip: string) {
  for (const lb of loadBalancers(t)) {
    const frontend = lb.frontends.find((f) => f.privateIp === ip);
    if (frontend) return { lb, frontend };
  }
  return undefined;
}

export const isHaPorts = (r: LbRule) => r.protocol === "All" && r.frontendPort === 0 && r.backendPort === 0;

export interface ProbeResult {
  vm: Vm;
  up: boolean;
  /** Why it's up or down, in portal-like words. */
  reason: string;
}

/**
 * One backend instance's health on one probe. Learn (load-balancer-custom-probe-overview): probes
 * come from 168.63.129.16, which NSGs and guest firewalls must allow (the default rule
 * AllowAzureLoadBalancerInBound does); a TCP probe is up when the port accepts the connection, an
 * HTTP(S) probe when the instance answers 200. Apps are taken to answer 200 on any listening port.
 */
export function probeInstance(t: Topology, probe: LbProbe, vm: Vm): ProbeResult {
  if (!vm.privateIp) return { vm, up: false, reason: "The VM has no IP address." };
  const flow: Flow = { srcIp: PROBE_SOURCE, dstIp: vm.privateIp, protocol: "Tcp", port: probe.port };
  const v = securityVerdict(t, vm, flow, "Inbound");
  if (!v.allowed) {
    const d = v.decisive!.decision;
    return { vm, up: false, reason: `Probe from ${PROBE_SOURCE} (AzureLoadBalancer) denied by ${d.nsgName} rule ${d.rule.name}.` };
  }
  const listening = vm.listeners?.some((l) => l.protocol === "Tcp" && l.port === probe.port);
  if (!listening) return { vm, up: false, reason: `Nothing listens on TCP ${probe.port}, so the ${probe.protocol.toUpperCase()} probe fails.` };
  return { vm, up: true, reason: probe.protocol === "Tcp" ? `TCP ${probe.port} accepts the connection.` : `${probe.protocol.toUpperCase()} ${probe.port}${probe.requestPath ?? "/"} answers 200.` };
}

/** Health of every instance in a rule's backend pool, judged by the rule's probe. */
export function ruleHealth(t: Topology, lb: LoadBalancer, rule: LbRule): ProbeResult[] {
  const pool = lb.backendPools.find((p) => p.name === rule.backendPool);
  const probe = lb.probes.find((p) => p.name === rule.probe);
  const vms = (pool?.vmIds ?? []).map((id) => t.vms.find((v) => v.id === id)).filter((v): v is Vm => !!v);
  if (!probe) return vms.map((vm) => ({ vm, up: false, reason: "The rule's health probe doesn't exist." }));
  return vms.map((vm) => probeInstance(t, probe, vm));
}

/** Health of a pool against every probe that a rule pairs with it (for the backend pools view). */
export function poolHealth(t: Topology, lb: LoadBalancer, poolName: string): { probe: string; results: ProbeResult[] }[] {
  const probes = [...new Set(lb.rules.filter((r) => r.backendPool === poolName).map((r) => r.probe))];
  return probes.map((name) => {
    const probe = lb.probes.find((p) => p.name === name);
    const pool = lb.backendPools.find((p) => p.name === poolName);
    const vms = (pool?.vmIds ?? []).map((id) => t.vms.find((v) => v.id === id)).filter((v): v is Vm => !!v);
    return { probe: name, results: probe ? vms.map((vm) => probeInstance(t, probe, vm)) : [] };
  });
}

/** The load-balancing rule that takes a flow arriving at a frontend. */
export function matchRule(lb: LoadBalancer, frontend: string, flow: Pick<Flow, "protocol" | "port">): LbRule | undefined {
  const mine = lb.rules.filter((r) => r.frontend === frontend);
  if (flow.protocol !== "Icmp") {
    const exact = mine.find((r) => r.protocol === flow.protocol && r.frontendPort === flow.port);
    if (exact) return exact;
  }
  // Learn (components): an HA ports rule load-balances all TCP and UDP flows on all ports, and ICMP too.
  return mine.find(isHaPorts);
}

/** Five-tuple style hash, stable so the same test always picks the same instance. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export interface LbDecision {
  ok: boolean;
  /** One sentence for the trace. */
  detail: string;
  rule?: LbRule;
  backend?: Vm;
  /** The flow as the backend receives it. */
  flow?: Flow;
}

/**
 * What the load balancer does with a flow sent to one of its frontends. Learn: ICMP to an internal
 * frontend isn't answered unless an HA ports rule carries it (load-balancer-test-frontend-reachability,
 * components); with no rule for the port the flow goes nowhere; new flows only go to instances the
 * probe marks up; "Outbound flow from a backend VM to a frontend of an internal load balancer fails"
 * (components, limitations).
 */
export function balance(t: Topology, lb: LoadBalancer, frontend: string, flow: Flow): LbDecision {
  const what = flow.protocol === "Icmp" ? "ICMP" : `${flow.protocol.toUpperCase()} ${flow.port}`;
  const rule = matchRule(lb, frontend, flow);
  if (!rule) {
    const detail = flow.protocol === "Icmp"
      ? `Internal load balancer frontends don't answer ping unless an HA ports rule carries ICMP. Test with the rule's TCP port instead.`
      : `No load-balancing rule on frontend ${frontend} for ${what}, so the flow is dropped.`;
    return { ok: false, detail };
  }
  const health = ruleHealth(t, lb, rule);
  const pool = lb.backendPools.find((p) => p.name === rule.backendPool);
  const member = lb.backendPools.find((p) => p.vmIds.some((id) => t.vms.find((v) => v.id === id)?.privateIp === flow.srcIp));
  if (member) {
    return { ok: false, rule, detail: `The source is in ${lb.name}'s backend pool ${member.name}: a backend VM can't reach the frontend of its own internal load balancer.` };
  }
  if (!health.length) return { ok: false, rule, detail: `Rule ${rule.name}: backend pool ${pool ? pool.name : rule.backendPool} has no instances.` };
  const up = health.filter((h) => h.up);
  if (!up.length) {
    return { ok: false, rule, detail: `Rule ${rule.name}: every instance in ${rule.backendPool} is probed down by ${rule.probe} (${health[0].vm.name}: ${health[0].reason}), so no new flows are sent.` };
  }
  const pick = up[hash(`${flow.srcIp}|${flow.dstIp}|${flow.protocol}|${flow.port ?? ""}`) % up.length].vm;
  const port = isHaPorts(rule) ? flow.port : rule.backendPort;
  const healthy = `${up.length} of ${health.length} instance${health.length === 1 ? "" : "s"} healthy`;
  return {
    ok: true, rule, backend: pick,
    flow: { ...flow, dstIp: pick.privateIp!, port },
    detail: `Rule ${rule.name} (${healthy}) sends it to ${pick.name} ${pick.privateIp}${port !== undefined ? `:${port}` : ""}; the source IP is kept.`,
  };
}

/** Validation for load balancers. `ips` holds addresses already taken (VMs, endpoints) and is extended. */
export function loadBalancerIssues(t: Topology, ips: Map<string, string>, special: (subnetName: string) => boolean) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const names = loadBalancers(t).map((l) => l.name);
  names.filter((n, i) => names.indexOf(n) !== i).forEach((n) => err(n, `Another load balancer is already called ${n}.`));
  for (const lb of loadBalancers(t)) {
    const r = (child: string) => `${lb.name}/${child}`;
    const dup = (kind: string, list: string[]) => list.filter((n, i) => list.indexOf(n) !== i).forEach((n) => err(r(n), `${lb.name} already has a ${kind} called ${n}.`));
    dup("frontend IP configuration", lb.frontends.map((f) => f.name));
    dup("backend pool", lb.backendPools.map((p) => p.name));
    dup("health probe", lb.probes.map((p) => p.name));
    dup("load-balancing rule", lb.rules.map((x) => x.name));
    if (!lb.frontends.length) err(lb.name, "A load balancer needs at least one frontend IP configuration.");

    // Learn (components, limitations): "All load balancer frontends and their backend instances must be in a single virtual network."
    let vnetId: string | undefined;
    for (const f of lb.frontends) {
      const loc = findSubnet(t, f.subnetId);
      if (!loc) { err(r(f.name), "The frontend's subnet doesn't exist."); continue; }
      if (special(loc.subnet.name)) err(r(f.name), `A load balancer frontend can't be placed in ${loc.subnet.name}; it's reserved for its service.`);
      if (vnetId && vnetId !== loc.vnet.id) err(r(f.name), "All frontends of a load balancer must be in the same virtual network.");
      vnetId ??= loc.vnet.id;
      if (!f.privateIp) { err(r(f.name), `Subnet ${loc.subnet.name} has no free addresses left.`); continue; }
      if (!cidrContains(loc.subnet.prefix, f.privateIp)) { err(r(f.name), `${f.privateIp} is outside subnet ${loc.subnet.prefix}.`); continue; }
      const net = parseCidr(loc.subnet.prefix);
      const offset = parseCidr(`${f.privateIp}/32`).network - net.network;
      if (offset < 4 || offset === net.size - 1) err(r(f.name), `${f.privateIp} is one of the 5 addresses Azure reserves in each subnet.`);
      const other = ips.get(f.privateIp);
      if (other) err(r(f.name), `${f.privateIp} is already used by ${other}.`);
      ips.set(f.privateIp, r(f.name));
    }
    for (const p of lb.backendPools) {
      for (const id of p.vmIds) {
        const vm = t.vms.find((v) => v.id === id);
        if (!vm) { warn(r(p.name), "The backend pool lists a virtual machine that no longer exists; it's ignored."); continue; }
        const loc = findSubnet(t, vm.subnetId);
        if (vnetId && loc && loc.vnet.id !== vnetId) err(r(p.name), `${vm.name} is in ${loc.vnet.name}, but a load balancer's backend instances must be in its frontend's virtual network.`);
      }
      if (new Set(p.vmIds).size !== p.vmIds.length) err(r(p.name), "A backend pool can list each virtual machine once.");
    }
    for (const p of lb.probes) {
      if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) err(r(p.name), "The probe port must be between 1 and 65535.");
      // Learn (load-balancer-custom-probe-overview): HTTP probes don't support these ports.
      if (p.protocol !== "Tcp" && [19, 21, 25, 70, 110, 119, 143, 220, 993].includes(p.port)) err(r(p.name), `HTTP probes can't use port ${p.port}.`);
      if (p.protocol !== "Tcp" && !(p.requestPath ?? "").startsWith("/")) err(r(p.name), "An HTTP or HTTPS probe needs a path starting with /.");
      if (!lb.rules.some((x) => x.probe === p.name)) warn(r(p.name), "No load-balancing rule uses this probe.");
    }
    const seen = new Map<string, string>();
    for (const x of lb.rules) {
      if (!lb.frontends.some((f) => f.name === x.frontend)) err(r(x.name), `Frontend ${x.frontend} doesn't exist.`);
      const pool = lb.backendPools.find((p) => p.name === x.backendPool);
      if (!pool) err(r(x.name), `Backend pool ${x.backendPool} doesn't exist.`);
      else if (!pool.vmIds.length) warn(r(x.name), `Backend pool ${pool.name} is empty, so the rule has nowhere to send traffic.`);
      if (!lb.probes.some((p) => p.name === x.probe)) err(r(x.name), `Health probe ${x.probe} doesn't exist.`);
      if (x.protocol === "All") {
        // Learn (components): HA ports = protocol All and port 0, internal Standard only.
        if (x.frontendPort !== 0 || x.backendPort !== 0) err(r(x.name), "An HA ports rule (protocol All) uses port 0 for the frontend and backend.");
      } else {
        for (const port of [x.frontendPort, x.backendPort]) if (!Number.isInteger(port) || port < 1 || port > 65535) err(r(x.name), "Rule ports must be between 1 and 65535 (or 0 with protocol All for HA ports).");
      }
      const key = `${x.frontend}|${x.protocol}|${x.frontendPort}`;
      const first = seen.get(key);
      if (first) err(r(x.name), `Rule ${first} already uses ${x.protocol === "All" ? "HA ports" : `${x.protocol.toUpperCase()} ${x.frontendPort}`} on frontend ${x.frontend}.`);
      else seen.set(key, x.name);
    }
  }
  return out;
}
