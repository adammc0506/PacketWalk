// Azure Load Balancer (Standard SKU, internal or public frontends).
// Learn: https://learn.microsoft.com/azure/load-balancer/components
//        https://learn.microsoft.com/azure/load-balancer/load-balancer-custom-probe-overview
//        https://learn.microsoft.com/azure/load-balancer/load-balancer-faqs
// Load Balancer is a pass-through layer 4 service: without floating IP the backend sees its own IP
// as the destination (Learn load-balancer-floating-ip: "Azure exposes the VM instances' IP address")
// and the client's IP as the source, so backend NSGs and replies work as for direct traffic.

import { cidrContains, parseCidr } from "../shared/ip";
import { isPrivateIp } from "./firewall";
import { findSubnet } from "./model";
import { securityVerdict, type Flow } from "./nsg";
import type { LbFrontend, LbInboundNatRule, LbOutboundRule, LbProbe, LbRule, LoadBalancer, Topology, Vm } from "./types";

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
  const nat = matchNatRule(t, lb, frontend, flow);
  if (nat) return forwardNat(t, lb, nat, flow);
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

// ---- Inbound NAT rules (port forwarding) ----
// Learn inbound-nat-rules: "The load balancer receives the traffic on a port, and based on the inbound
// NAT rule, forwards the traffic to a designated virtual machine on a specific backend port ... unlike
// load balancing rules, inbound NAT rules don't need a health probe." V1 maps one frontend port to one
// VM; V2 references the backend pool and gives each VM a port from a preallocated frontend port range.

export const inboundNatRulesOf = (lb: LoadBalancer): LbInboundNatRule[] => lb.inboundNatRules ?? [];

/** V2 (backend pool) rule, as opposed to V1 (single VM). */
export const isPoolNatRule = (r: LbInboundNatRule) => !!r.backendPool;

export interface NatPortMapping {
  rule: LbInboundNatRule;
  vm: Vm;
  frontendPort: number;
  backendPort: number;
}

/**
 * The frontend port each VM gets from an inbound NAT rule (the portal's "port mapping" view). V2:
 * Learn says mappings are made "to the backend pool from the preallocated range"; the simulation
 * hands them out in pool order from the range start, and a VM past the end of the range gets none.
 */
export function natPortMappings(t: Topology, lb: LoadBalancer, r: LbInboundNatRule): NatPortMapping[] {
  const vmOf = (id: string) => t.vms.find((v) => v.id === id);
  if (!isPoolNatRule(r)) {
    const vm = r.vmId ? vmOf(r.vmId) : undefined;
    return vm && r.frontendPort !== undefined ? [{ rule: r, vm, frontendPort: r.frontendPort, backendPort: r.backendPort }] : [];
  }
  const pool = lb.backendPools.find((p) => p.name === r.backendPool);
  const start = r.frontendPortRangeStart ?? 0;
  const end = r.frontendPortRangeEnd ?? -1;
  const vms = (pool?.vmIds ?? []).map(vmOf).filter((v): v is Vm => !!v);
  return vms.map((vm, i) => ({ rule: r, vm, frontendPort: start + i, backendPort: r.backendPort })).filter((m) => m.frontendPort <= end);
}

/** The inbound NAT rule mapping that takes a TCP/UDP flow arriving at a frontend port, if any. */
export function matchNatRule(t: Topology, lb: LoadBalancer, frontend: string, flow: Pick<Flow, "protocol" | "port">): NatPortMapping | undefined {
  if (flow.protocol === "Icmp") return undefined;
  for (const r of inboundNatRulesOf(lb).filter((x) => x.frontend === frontend && x.protocol === flow.protocol)) {
    const m = natPortMappings(t, lb, r).find((x) => x.frontendPort === flow.port);
    if (m) return m;
  }
  return undefined;
}

function forwardNat(t: Topology, lb: LoadBalancer, m: NatPortMapping, flow: Flow): LbDecision {
  const pub = isPublicLb(lb);
  // Learn (components, limitations): a backend can't reach its own internal load balancer's frontend.
  if (!pub && m.vm.privateIp === flow.srcIp) {
    return { ok: false, detail: `The source is the inbound NAT rule's own target ${m.vm.name}: a backend VM can't reach the frontend of its own internal load balancer.` };
  }
  if (!m.vm.privateIp) return { ok: false, detail: `Inbound NAT rule ${m.rule.name}: ${m.vm.name} has no IP address.` };
  const kind = isPoolNatRule(m.rule) ? `backend pool ${m.rule.backendPool}, port mapping for ${m.vm.name}` : "single VM";
  return {
    ok: true, backend: m.vm,
    flow: { ...flow, dstIp: m.vm.privateIp, port: m.backendPort },
    detail: `Inbound NAT rule ${m.rule.name} (${kind}) forwards ${flow.protocol.toUpperCase()} ${flow.port} to ${m.vm.name} ${m.vm.privateIp}:${m.backendPort}; no health probe is checked and the source IP is kept.`,
  };
}

// ---- Outbound connectivity through a public load balancer ----
// Learn load-balancer-outbound-connections, "listed in order of priority when multiple methods are
// used": 1 NAT gateway, 2 instance public IP (not simulated), 3 load balancer outbound rules,
// 4 a load-balancing rule's implicit outbound SNAT, 5 default outbound access.

export const outboundRulesOf = (lb: LoadBalancer): LbOutboundRule[] => lb.outboundRules ?? [];

const covers = (ruleProtocol: "Tcp" | "Udp" | "All", protocol: Flow["protocol"]) => ruleProtocol === "All" || ruleProtocol === protocol;

export interface LbOutbound {
  lb: LoadBalancer;
  /** "outbound-rule" (method 3) or "lb-rule" (method 4, implicit). */
  via: "outbound-rule" | "lb-rule";
  rule: string;
  /** The public IP the flow is SNATed to. */
  ip?: string;
  /** Set when the load balancer is the VM's outbound method but can't carry this flow. */
  error?: string;
}

/**
 * The load balancer that gives a VM outbound internet access for this protocol, if any. Outbound
 * rules first (any of their frontends' IPs may be used; Learn: "We don't recommend building any
 * dependencies on which frontend IP can be selected", so a stable hash picks one), then the implicit
 * SNAT of load-balancing rules that haven't disabled it, for the rule's own protocol only (Learn
 * outbound-rules scenario 6). "Load balancer doesn't support ICMP for outbound NAT, the only supported
 * protocols are TCP and UDP" (outbound-rules limitations): a VM whose outbound method is a load
 * balancer gets an error for ICMP. Internal load balancers give no outbound access (scenario 5).
 */
export function lbOutboundFor(t: Topology, vmId: string, flow: Pick<Flow, "protocol" | "dstIp">): LbOutbound | undefined {
  for (const lb of loadBalancers(t).filter(isPublicLb)) {
    const pools = new Set(lb.backendPools.filter((p) => p.vmIds.includes(vmId)).map((p) => p.name));
    if (!pools.size) continue;
    const ips = (names: string[]) => names.map((n) => lb.frontends.find((f) => f.name === n)?.publicIp).filter((x): x is string => !!x);
    const orules = outboundRulesOf(lb).filter((r) => pools.has(r.backendPool));
    if (flow.protocol === "Icmp" && orules.length) {
      return { lb, via: "outbound-rule", rule: orules[0].name, error: `${lb.name}'s outbound rule ${orules[0].name} is this VM's outbound method, and Load Balancer doesn't support ICMP for outbound NAT (only TCP and UDP). Test with TCP, for example curl.` };
    }
    for (const r of orules.filter((x) => covers(x.protocol, flow.protocol))) {
      const list = ips(r.frontends);
      if (list.length) return { lb, via: "outbound-rule", rule: r.name, ip: list[hash(`${vmId}|${flow.dstIp}`) % list.length] };
    }
    const implicit = lb.rules.filter((r) => pools.has(r.backendPool) && !r.disableOutboundSnat && r.protocol !== "All");
    if (flow.protocol === "Icmp" && implicit.length) {
      return { lb, via: "lb-rule", rule: implicit[0].name, error: `${lb.name}'s load-balancing rule ${implicit[0].name} gives this VM implicit outbound SNAT, and Load Balancer doesn't support ICMP for outbound NAT (only TCP and UDP). Test with TCP, for example curl.` };
    }
    for (const r of implicit.filter((x) => x.protocol === flow.protocol)) {
      const ip = ips([r.frontend])[0];
      if (ip) return { lb, via: "lb-rule", rule: r.name, ip };
    }
  }
  return undefined;
}

/** Learn (load-balancer-outbound-connections, default port allocation table), per frontend IP. */
export function defaultSnatPorts(poolSize: number): number {
  const table: [number, number][] = [[50, 1024], [100, 512], [200, 256], [400, 128], [800, 64], [1000, 32]];
  return table.find(([max]) => poolSize <= max)?.[1] ?? 32;
}

/**
 * SNAT ports each instance gets from an outbound rule. Learn: a manual allocation is per instance;
 * default allocation is MIN(table value for the pool size * number of frontend IPs, 1024).
 */
export function snatPortsPerInstance(lb: LoadBalancer, r: LbOutboundRule): number {
  if (r.allocatedOutboundPorts) return r.allocatedOutboundPorts;
  const size = lb.backendPools.find((p) => p.name === r.backendPool)?.vmIds.length ?? 0;
  return Math.min(defaultSnatPorts(Math.max(size, 1)) * Math.max(r.frontends.length, 1), 1024);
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
    // Outbound rules (Learn outbound-rules).
    const orules = outboundRulesOf(lb);
    dup("outbound rule", orules.map((x) => x.name));
    if (orules.length && !pub) err(lb.name, "Outbound rules are only available on a public load balancer; give internal load balancer backends outbound access with a NAT gateway instead.");
    for (const o of orules) {
      if (!o.frontends.length) err(r(o.name), "An outbound rule needs at least one frontend IP configuration.");
      for (const fn of o.frontends) {
        if (!lb.frontends.some((f) => f.name === fn)) err(r(o.name), `Frontend ${fn} doesn't exist.`);
        // ARM: LoadBalancingRuleMustDisableSNATSinceSameFrontendIPConfigurationIsReferencedByOutboundRule.
        // Learn: "The operation to configure an outbound rule fails if you attempt to redefine an IP
        // address that is used for inbound. Disable the outbound NAT of the load-balancing rule first."
        const clash = lb.rules.find((x) => x.frontend === fn && !x.disableOutboundSnat);
        if (clash) err(r(clash.name), `Load-balancing rule ${clash.name} must disable outbound SNAT (Use outbound rules) because its frontend ${fn} is also used by outbound rule ${o.name}.`);
      }
      const pool = lb.backendPools.find((p) => p.name === o.backendPool);
      if (!pool) err(r(o.name), `Backend pool ${o.backendPool} doesn't exist.`);
      else if (!pool.vmIds.length) warn(r(o.name), `Backend pool ${pool.name} is empty, so the outbound rule translates nothing.`);
      if (!["Tcp", "Udp", "All"].includes(o.protocol)) err(r(o.name), "The protocol must be TCP, UDP or All.");
      const idle = o.idleTimeoutMinutes ?? 4;
      if (!Number.isInteger(idle) || idle < 4 || idle > 120) err(r(o.name), "The outbound idle timeout must be 4 to 120 minutes.");
      const ports = o.allocatedOutboundPorts ?? 0;
      // Learn (outbound-rules scenario 2): multiples of 8, and no more than 64,000 per frontend IP in total.
      if (!Number.isInteger(ports) || ports < 0 || ports % 8 !== 0) err(r(o.name), "Ports per instance must be 0 (default allocation) or a multiple of 8.");
      else if (ports && pool && ports * Math.max(pool.vmIds.length, 1) > 64000 * Math.max(o.frontends.length, 1)) err(r(o.name), `${ports} ports for each of ${pool.vmIds.length} instance(s) is more than the ${64000 * o.frontends.length} SNAT ports its ${o.frontends.length} frontend IP(s) offer. Add frontend IPs or lower the ports per instance.`);
      if (pool) {
        for (const id of pool.vmIds) {
          const vm = t.vms.find((v) => v.id === id);
          const ng = vm && findSubnet(t, vm.subnetId)?.subnet.natGatewayId;
          // Learn (load-balancer-outbound-connections): NAT gateway takes precedence over the load balancer.
          if (vm && ng) warn(r(o.name), `${vm.name}'s subnet uses a NAT gateway, which takes precedence over outbound rule ${o.name}.`);
        }
      }
    }
    // Inbound NAT rules. Port limits from the ARM template reference (Microsoft.Network loadBalancers,
    // InboundNatRulePropertiesFormat): frontendPort and frontendPortRangeStart/End 1-65534, backendPort
    // 1-65535; idle timeout 4-100 minutes for inbound rules (Learn load-balancer-tcp-idle-timeout).
    const nrules = inboundNatRulesOf(lb);
    dup("inbound NAT rule", nrules.map((x) => x.name));
    const portOk = (n: number | undefined, max: number) => n !== undefined && Number.isInteger(n) && n >= 1 && n <= max;
    const taken: { owner: string; frontend: string; protocol: string; from: number; to: number }[] = lb.rules
      .filter((x) => !isHaPorts(x)).map((x) => ({ owner: `load-balancing rule ${x.name}`, frontend: x.frontend, protocol: x.protocol, from: x.frontendPort, to: x.frontendPort }));
    for (const n of nrules) {
      if (!lb.frontends.some((f) => f.name === n.frontend)) err(r(n.name), `Frontend ${n.frontend} doesn't exist.`);
      if (!["Tcp", "Udp"].includes(n.protocol)) err(r(n.name), "The protocol must be TCP or UDP.");
      if (!portOk(n.backendPort, 65535)) err(r(n.name), "The backend port must be between 1 and 65535.");
      const idle = n.idleTimeoutMinutes ?? 4;
      if (!Number.isInteger(idle) || idle < 4 || idle > 100) err(r(n.name), "The idle timeout of an inbound NAT rule must be 4 to 100 minutes.");
      let from: number | undefined;
      let to: number | undefined;
      if (n.backendPool) {
        if (n.vmId || n.frontendPort !== undefined) err(r(n.name), "An inbound NAT rule targets either one virtual machine (with a frontend port) or a backend pool (with a frontend port range), not both.");
        const pool = lb.backendPools.find((p) => p.name === n.backendPool);
        if (!pool) err(r(n.name), `Backend pool ${n.backendPool} doesn't exist.`);
        if (!portOk(n.frontendPortRangeStart, 65534) || !portOk(n.frontendPortRangeEnd, 65534)) err(r(n.name), "The frontend port range start and end must be between 1 and 65534.");
        else if (n.frontendPortRangeEnd! < n.frontendPortRangeStart!) err(r(n.name), "The frontend port range end can't be lower than its start.");
        else {
          from = n.frontendPortRangeStart; to = n.frontendPortRangeEnd;
          const size = to! - from! + 1;
          const count = pool ? pool.vmIds.filter((id) => t.vms.some((v) => v.id === id)).length : 0;
          // Learn (inbound-nat-rules): "If the predefined frontend port range doesn't have a sufficient
          // number of frontend ports available, scaling up the backend pool is blocked."
          if (count > size) err(r(n.name), `Frontend ports ${from}-${to} give ${size} port mapping${size === 1 ? "" : "s"}, but backend pool ${pool!.name} has ${count} machines. Widen the range (maximum number of machines in the backend pool) before adding more machines.`);
        }
      } else {
        if (!n.vmId) err(r(n.name), "An inbound NAT rule needs a target virtual machine or a backend pool.");
        if (!portOk(n.frontendPort, 65534)) err(r(n.name), "The frontend port must be between 1 and 65534.");
        else { from = n.frontendPort; to = n.frontendPort; }
        const vm = n.vmId ? t.vms.find((v) => v.id === n.vmId) : undefined;
        if (n.vmId && !vm) err(r(n.name), "The target virtual machine no longer exists.");
        if (vm) {
          const loc = findSubnet(t, vm.subnetId);
          if (pub && loc) vnetId ??= loc.vnet.id;
          if (vnetId && loc && loc.vnet.id !== vnetId) err(r(n.name), `${vm.name} is in ${loc.vnet.name}, but a load balancer's backend instances must be in ${pub ? "one virtual network" : "its frontend's virtual network"}.`);
          if (pub && !hasAnyNsg(t, vm)) warn(r(n.name), `${vm.name} has no NSG on its subnet or network interface. A Standard public load balancer is closed to inbound traffic unless an NSG allows it, so inbound NAT rule ${n.name} forwards nothing.`);
        }
      }
      if (from !== undefined && to !== undefined) {
        // A frontend port (or range) on one frontend and protocol can only be used by one rule.
        const clash = taken.find((x) => x.frontend === n.frontend && x.protocol === n.protocol && x.from <= to! && from! <= x.to);
        if (clash) err(r(n.name), `${n.protocol.toUpperCase()} ${from === to ? `port ${from}` : `ports ${from}-${to}`} on frontend ${n.frontend} overlap${from === to ? "s" : ""} ${clash.owner}; each frontend port can be used by one rule.`);
        taken.push({ owner: `inbound NAT rule ${n.name}`, frontend: n.frontend, protocol: n.protocol, from, to });
      }
    }
  }
  return out;
}
