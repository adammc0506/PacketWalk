// Azure Load Balancer (Standard SKU, internal or public frontends).
// Learn: https://learn.microsoft.com/azure/load-balancer/components
//        https://learn.microsoft.com/azure/load-balancer/load-balancer-custom-probe-overview
//        https://learn.microsoft.com/azure/load-balancer/load-balancer-faqs
// Load Balancer is a pass-through layer 4 service: without floating IP the backend sees its own IP
// as the destination (Learn load-balancer-floating-ip: "Azure exposes the VM instances' IP address")
// and the client's IP as the source, so backend NSGs and replies work as for direct traffic.

import { cidrContains, parseCidr } from "./ip";
import { isPrivateIp } from "./firewall";
import { findSubnet } from "./model";
import { securityVerdict, type Flow } from "./nsg";
import type { LbFrontend, LbProbe, LbRule, LoadBalancer, Topology, Vm } from "./types";

/** Source of every IPv4 health probe (Learn load-balancer-custom-probe-overview). */
export const PROBE_SOURCE = "168.63.129.16";

const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);

export const loadBalancers = (t: Topology): LoadBalancer[] => t.loadBalancers ?? [];

/** The load balancer frontend that owns this private IP, if any. */
export function lbFrontendAt(t: Topology, ip: string) {
  for (const lb of loadBalancers(t)) {
    const frontend = lb.frontends.find((f) => !f.publicIp && f.privateIp === ip);
    if (frontend) return { lb, frontend };
  }
  return undefined;
}

/** The public load balancer frontend that owns this public IP, if any. */
export function lbPublicFrontendAt(t: Topology, ip: string) {
  for (const lb of loadBalancers(t)) {
    const frontend = lb.frontends.find((f) => f.publicIp === ip);
    if (frontend) return { lb, frontend };
  }
  return undefined;
}

/** Learn (skus): a load balancer is Internal or Public; its frontends decide which. */
export const isPublicLb = (lb: LoadBalancer) => lb.frontends.some((f) => !!f.publicIp);

/** The frontend's address as clients use it: its public IP, or its private IP. */
export const frontendIp = (f: LbFrontend) => f.publicIp ?? f.privateIp;

/** Public IPs already used by firewalls, public load balancer frontends, NAT gateways and application gateways. */
export function usedPublicIps(t: Topology): Set<string> {
  return new Set([...(t.firewalls ?? []).map((f) => f.publicIp), ...loadBalancers(t).flatMap((l) => l.frontends.map((f) => f.publicIp).filter((x): x is string => !!x)), ...(t.natGateways ?? []).flatMap((n) => n.publicIps), ...(t.appGateways ?? []).map((g) => g.publicIp).filter((x): x is string => !!x), ...(t.routeServers ?? []).map((r) => r.publicIp), ...(t.vpnGateways ?? []).flatMap((g) => g.publicIps)]);
}

/** The next free simulated public IP in 203.0.113.0/24 (TEST-NET-3), from .100 up for load balancers. */
export function nextPublicIp(used: Set<string>, from = 100): string {
  let n = from;
  while (used.has(`203.0.113.${n}`) && n < 254) n++;
  return `203.0.113.${n}`;
}

/**
 * The VMs in a load balancer's backend pools that have no NSG on their subnet or NIC. Learn
 * (troubleshoot no-inbound-connectivity-standard-external-load-balancers): "Standard load balancers
 * and standard public IP addresses are closed to inbound connections unless network security groups
 * open them ... If you don't have an NSG on a subnet or network interface card (NIC) of your virtual
 * machine resource, traffic isn't allowed to reach the resource."
 */
export function hasAnyNsg(t: Topology, vm: Vm): boolean {
  return !!vm.nicNsgId || !!findSubnet(t, vm.subnetId)?.subnet.nsgId;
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
  /** Ping to a public frontend: the load balancer itself answers (Learn load-balancer-test-frontend-reachability). */
  answeredByLb?: boolean;
  /** Set when a ping is refused with "Destination host unreachable" rather than timing out. */
  unreachable?: boolean;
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
  const pub = isPublicLb(lb);
  if (pub && flow.protocol === "Icmp") return pingPublic(t, lb, frontend);
  const rule = matchRule(lb, frontend, flow);
  if (!rule) {
    const detail = flow.protocol === "Icmp"
      ? `Internal load balancer frontends don't answer ping unless an HA ports rule carries ICMP. Test with the rule's TCP port instead.`
      : `No load-balancing rule on frontend ${frontend} for ${what}, so the flow is dropped.`;
    return { ok: false, detail };
  }
  const health = ruleHealth(t, lb, rule);
  const pool = lb.backendPools.find((p) => p.name === rule.backendPool);
  const member = pub ? undefined : lb.backendPools.find((p) => p.vmIds.some((id) => t.vms.find((v) => v.id === id)?.privateIp === flow.srcIp));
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

/**
 * Ping to a public frontend. Learn (load-balancer-test-frontend-reachability): "ICMP ping requests
 * are not sent to the backend instances; they are handled by the Load Balancer", can't be disabled
 * (so NSGs don't matter), and the reply depends on probe state: at least one instance probed up =
 * echo replies, all probed down = Destination host unreachable, no backends or no rules = timeout.
 */
function pingPublic(t: Topology, lb: LoadBalancer, frontend: string): LbDecision {
  const rules = lb.rules.filter((r) => r.frontend === frontend);
  const health = rules.flatMap((r) => ruleHealth(t, lb, r));
  if (!rules.length || !health.length) return { ok: false, detail: `Frontend ${frontend} has no load-balancing rule with backend instances, so the ping goes unanswered.` };
  if (health.some((h) => h.up)) return { ok: true, answeredByLb: true, detail: `${lb.name} answers the ping itself (pings aren't sent to the backends) because at least one backend instance is probed up.` };
  return { ok: false, unreachable: true, detail: `Every backend instance is probed down (${health[0].vm.name}: ${health[0].reason}), so ${lb.name} answers "Destination host unreachable".` };
}

/** Validation for load balancers. `ips` holds addresses already taken (VMs, endpoints) and is extended. */
export function loadBalancerIssues(t: Topology, ips: Map<string, string>, special: (subnetName: string) => boolean) {
  const out: { severity: "error" | "warning"; resource: string; message: string }[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const names = loadBalancers(t).map((l) => l.name);
  const publicSeen = new Map<string, string>();
  // Learn (load-balancer-common-deployment-errors): a NIC can be in the backend of at most one
  // internal and one public load balancer (AnotherInternalLoadBalancerExists,
  // VMScaleSetCannotUseMultipleLoadBalancersOfSameType).
  for (const vm of t.vms) {
    for (const kind of ["internal", "public"] as const) {
      const lbs = loadBalancers(t).filter((l) => (kind === "public") === isPublicLb(l) && l.backendPools.some((p) => p.vmIds.includes(vm.id)));
      if (lbs.length > 1) err(lbs[1].name, `${vm.name} is already in the backend of ${kind} load balancer ${lbs[0].name}; a network interface can be in only one ${kind} and one ${kind === "public" ? "internal" : "public"} load balancer.`);
    }
  }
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
    const pub = isPublicLb(lb);
    if (pub && lb.frontends.some((f) => !f.publicIp)) err(lb.name, "A load balancer is either public or internal: its frontends must all use public IP addresses or all use private ones.");
    for (const f of lb.frontends) {
      if (f.publicIp) {
        if (!isIp(f.publicIp)) err(r(f.name), `${f.publicIp} isn't a valid public IP address.`);
        else if (isPrivateIp(f.publicIp)) err(r(f.name), `${f.publicIp} is a private address; a public frontend needs a public IP.`);
        const fw = (t.firewalls ?? []).find((x) => x.publicIp === f.publicIp);
        const other = publicSeen.get(f.publicIp);
        if (fw) err(r(f.name), `Public IP ${f.publicIp} is already used by ${fw.name}.`);
        else if (other) err(r(f.name), `Public IP ${f.publicIp} is already used by ${other}.`);
        publicSeen.set(f.publicIp, r(f.name));
        continue;
      }
      if (!f.subnetId) { err(r(f.name), "An internal frontend needs a subnet."); continue; }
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
        // A public load balancer has no frontend subnet: its first backend fixes the virtual network.
        if (pub && loc) vnetId ??= loc.vnet.id;
        if (vnetId && loc && loc.vnet.id !== vnetId) err(r(p.name), pub ? `${vm.name} is in ${loc.vnet.name}, but all of a load balancer's backend instances must be in one virtual network.` : `${vm.name} is in ${loc.vnet.name}, but a load balancer's backend instances must be in its frontend's virtual network.`);
        if (pub && !hasAnyNsg(t, vm) && lb.rules.some((x) => x.backendPool === p.name)) warn(r(p.name), `${vm.name} has no NSG on its subnet or network interface. A Standard public load balancer is closed to inbound traffic unless an NSG allows it, so nothing reaches ${vm.name} through ${lb.name}.`);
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
      // Learn (skus): HA ports are "Available for Internal Load Balancer" only.
      if (x.protocol === "All" && pub) err(r(x.name), "HA ports rules (protocol All) are only available on internal load balancers.");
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
