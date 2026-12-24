// Azure Application Gateway (Standard_v2): model helpers, request routing and validation.
// Learn: https://learn.microsoft.com/azure/application-gateway/application-gateway-components
//        https://learn.microsoft.com/azure/application-gateway/configuration-infrastructure
//        https://learn.microsoft.com/azure/application-gateway/multiple-site-overview
//        https://learn.microsoft.com/azure/application-gateway/application-gateway-probe-overview
//        https://learn.microsoft.com/azure/application-gateway/http-response-codes
// Unlike Load Balancer, Application Gateway is a reverse proxy: it ends the client's TCP connection
// at its listener and "opens a new TCP session with the backend server" (how-application-gateway-works).
// For private backends the source is an address from the gateway's subnet (probe overview: "If the
// server in the backend pool is a private endpoint, the source IP address will be from your application
// gateway subnet's address space"), so backend NSGs must allow the gateway subnet, not the client.
// The walk itself (client leg, backend leg, health) lives in walk.ts.

import { isPrivateIp } from "./firewall";
import { cidrContains, ipToInt, nextFreeIp, parseCidr } from "../shared/ip";
import { findSubnet } from "./model";
import type { AgwBackendSettings, AgwListener, AgwProbe, AgwRule, AppGateway, Nsg, Topology } from "./types";

export const appGateways = (t: Topology): AppGateway[] => t.appGateways ?? [];

export const AGW_DEFAULT_INSTANCES = 2;
/** Learn (configuration-infrastructure): v2 "can support up to 125 instances". */
export const AGW_MAX_INSTANCES = 125;
/** Learn (multiple-site-overview): "up to 5 host names per listener". */
export const AGW_MAX_HOSTNAMES = 5;
/** Learn (components, "Ports"): v2 listeners use ports 1 to 64999, except 53. */
export const AGW_MAX_PORT = 64999;

const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);

export const agwInstanceCount = (gw: AppGateway) => gw.instances ?? AGW_DEFAULT_INSTANCES;

/**
 * The private addresses the gateway's instances use in its subnet. Learn (configuration-infrastructure):
 * "Application Gateway uses one private IP address per instance, plus another private IP address if a
 * private frontend IP is configured." Gateways sharing the subnet take addresses in list order, after
 * every static private frontend IP is set aside.
 */
export function agwInstanceIps(t: Topology, gw: AppGateway): string[] {
  const loc = findSubnet(t, gw.subnetId);
  if (!loc) return [];
  const peers = appGateways(t).filter((g) => g.subnetId === gw.subnetId);
  const used = peers.map((g) => g.privateIp).filter((x): x is string => !!x);
  for (const g of peers) {
    const mine: string[] = [];
    for (let i = 0; i < Math.min(agwInstanceCount(g), AGW_MAX_INSTANCES); i++) {
      const ip = nextFreeIp(loc.subnet.prefix, used);
      if (!ip) break;
      used.push(ip);
      mine.push(ip);
    }
    if (g.id === gw.id) return mine;
  }
  return [];
}

/** The gateway whose public or private frontend owns this IP. */
export function agwFrontendAt(t: Topology, ip: string): { gw: AppGateway; frontend: "Public" | "Private" } | undefined {
  for (const gw of appGateways(t)) {
    if (gw.publicIp === ip) return { gw, frontend: "Public" };
    if (gw.privateIp === ip) return { gw, frontend: "Private" };
  }
  return undefined;
}

/** The subnet a gateway is in, as a list (for "what's in this subnet" checks elsewhere). */
export const agwSubnetIds = (t: Topology) => new Set(appGateways(t).map((g) => g.subnetId));

/**
 * Does a multi-site host name (with * and ? wildcards) match a request's host? Learn
 * (multiple-site-overview): "*" matches several characters and "?" one, from letters, digits, "-" and
 * "."; "*.contoso.com" doesn't match "contoso.com". Case-insensitive, as DNS names are.
 */
export function hostMatches(pattern: string, host: string): boolean {
  const re = pattern.trim().toLowerCase().replace(/[.+^${}()|[\]\\-]/g, (c) => `\\${c}`).replace(/\*/g, "[a-z0-9.-]*").replace(/\?/g, "[a-z0-9.-]");
  return new RegExp(`^${re}$`).test(host.trim().toLowerCase().replace(/\.$/, ""));
}

export const isBasicListener = (l: AgwListener) => !(l.hostNames ?? []).some((h) => h.trim());

export type RouteMatch =
  | { kind: "rule"; rule: AgwRule; listener: AgwListener }
  /** Listeners on the port, but the host matches no multi-site listener and there's no basic one: 404. */
  | { kind: "no-host"; listeners: AgwListener[] }
  /** Nothing listens on this frontend and port. */
  | { kind: "no-listener" };

/**
 * Which request routing rule serves a request. Learn (multiple-site-overview): "For v2 SKU use rule
 * priority to specify the processing order ... If incoming client traffic matches with multiple
 * listeners, the request routing rule with highest priority is used". A basic listener matches any
 * host; a request with no host name (an IP address) only matches a basic listener.
 */
export function routeRequest(gw: AppGateway, frontend: "Public" | "Private", port: number | undefined, host?: string): RouteMatch {
  const listeners = gw.listeners.filter((l) => l.frontend === frontend && l.port === port);
  if (!listeners.length) return { kind: "no-listener" };
  const rules = gw.rules.filter((r) => listeners.some((l) => l.name === r.listener)).sort((a, b) => a.priority - b.priority);
  for (const rule of rules) {
    const listener = listeners.find((l) => l.name === rule.listener)!;
    if (isBasicListener(listener) || (host && (listener.hostNames ?? []).some((h) => hostMatches(h, host)))) return { kind: "rule", rule, listener };
  }
  return { kind: "no-host", listeners };
}

/** A pool's targets as addresses, with the VM (if any) behind each. */
export function agwPoolTargets(t: Topology, gw: AppGateway, poolName: string): { ip?: string; name: string; vmId?: string }[] {
  const pool = gw.backendPools.find((p) => p.name === poolName);
  if (!pool) return [];
  const vms = (pool.vmIds ?? []).map((id) => {
    const vm = t.vms.find((v) => v.id === id);
    return { ip: vm?.privateIp, name: vm?.name ?? "(deleted VM)", vmId: id };
  });
  const ips = (pool.addresses ?? []).map((a) => ({ ip: a.trim(), name: t.vms.find((v) => v.privateIp === a.trim())?.name ?? a.trim() }));
  return [...vms, ...ips];
}

/**
 * The probe that checks a backend settings' targets. Learn (application-gateway-probe-overview): with
 * no custom probe the default probe sends GET to "<protocol>://127.0.0.1:<port>/", protocol and port
 * from the backend settings; a custom probe's port, if set, overrides the settings' port (v2).
 */
export function effectiveProbe(gw: AppGateway, settings: AgwBackendSettings): { name: string; protocol: AgwProbe["protocol"]; path: string; port: number; custom: boolean; missing?: boolean } {
  if (!settings.probe) return { name: "default probe", protocol: settings.protocol, path: "/", port: settings.port, custom: false };
  const p = gw.probes.find((x) => x.name === settings.probe);
  if (!p) return { name: settings.probe, protocol: settings.protocol, path: "/", port: settings.port, custom: true, missing: true };
  return { name: p.name, protocol: p.protocol, path: p.path, port: p.port ?? settings.port, custom: true };
}

/** Public IPs used by application gateways (for uniqueness against other public resources). */
export const agwPublicIps = (t: Topology) => appGateways(t).map((g) => g.publicIp).filter((x): x is string => !!x);

/**
 * Wildcard host name rules from Learn (multiple-site-overview): letters, digits, "-", "." and the
 * wildcards; at most one "*" per label, at most two "*" and four wildcards in all; "*?", "?*" and "**"
 * are invalid.
 */
export function hostNameProblem(h: string): string | undefined {
  const s = h.trim();
  if (!s) return "A host name can't be empty.";
  if (!/^[A-Za-z0-9.*?-]+$/.test(s)) return `${s}: host names may only use letters, digits, "-", "." and the wildcards * and ?.`;
  if (/\*\?|\?\*|\*\*/.test(s)) return `${s}: "*?", "?*" and "**" aren't allowed.`;
  if (s.split(".").some((label) => (label.match(/\*/g) ?? []).length > 1)) return `${s}: a label can contain "*" only once.`;
  if ((s.match(/\*/g) ?? []).length > 2) return `${s}: a host name can contain up to two "*".`;
  if ((s.match(/[*?]/g) ?? []).length > 4) return `${s}: a host name can contain up to four wildcard characters.`;
  return undefined;
}

/**
 * Does an NSG on the gateway subnet let GatewayManager reach the v2 infrastructure ports
 * 65200-65535? Learn (configuration-infrastructure): this inbound allow is required. Evaluated by
 * priority over the rules whose source could be GatewayManager (Any, Internet or the tag itself).
 */
export function gatewayManagerAllowed(nsg: Nsg): boolean {
  const DEFAULT_DENY = { name: "DenyAllInBound", priority: 65500, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" } as const;
  const rules = [...nsg.rules.filter((r) => r.direction === "Inbound"), DEFAULT_DENY].sort((a, b) => a.priority - b.priority);
  const covers = (field: string) => field.split(",").some((part) => {
    const p = part.trim();
    if (p === "*") return true;
    const [lo, hi] = p.includes("-") ? p.split("-").map(Number) : [Number(p), Number(p)];
    return p.includes("-") ? lo <= 65200 && hi >= 65535 : false;
  });
  const partly = (field: string) => field.split(",").some((part) => {
    const p = part.trim();
    if (p === "*") return true;
    const [lo, hi] = p.includes("-") ? p.split("-").map(Number) : [Number(p), Number(p)];
    return hi >= 65200 && lo <= 65535;
  });
  for (const r of rules) {
    if (r.protocol !== "*" && r.protocol !== "Tcp") continue;
    const src = r.source.split(",").map((x) => x.trim());
    if (!src.some((x) => x === "*" || x === "Any" || x === "Internet" || x === "GatewayManager")) continue;
    if (r.access === "Allow" && covers(r.destinationPorts)) return true;
    if (r.access === "Deny" && partly(r.destinationPorts)) return false;
  }
  return false;
}

type Issue = { severity: "error" | "warning"; resource: string; message: string };

/** Validation for application gateways. `ips` holds private addresses already taken and is extended. */
export function appGatewayIssues(t: Topology, ips: Map<string, string>, special: (subnetName: string) => boolean): Issue[] {
  const out: Issue[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const gws = appGateways(t);
  const names = gws.map((g) => g.name);
  names.filter((n, i) => names.indexOf(n) !== i).forEach((n) => err(n, `Another application gateway is already called ${n}.`));
  const otherPublic = new Map<string, string>();
  for (const f of t.firewalls ?? []) otherPublic.set(f.publicIp, f.name);
  for (const lb of t.loadBalancers ?? []) for (const f of lb.frontends) if (f.publicIp) otherPublic.set(f.publicIp, lb.name);
  for (const ng of t.natGateways ?? []) for (const ip of ng.publicIps) otherPublic.set(ip, ng.name);

  // Learn (configuration-infrastructure): "you can't deploy any other resource in the Application Gateway subnet".
  for (const sid of agwSubnetIds(t)) {
    const loc = findSubnet(t, sid);
    if (!loc) continue;
    const gw = gws.find((g) => g.subnetId === sid)!;
    const others = [
      ...t.vms.filter((v) => v.subnetId === sid).map((v) => `VM ${v.name}`),
      ...(t.privateEndpoints ?? []).filter((p) => p.subnetId === sid).map((p) => `private endpoint ${p.name}`),
      ...(t.loadBalancers ?? []).filter((l) => l.frontends.some((f) => f.subnetId === sid)).map((l) => `load balancer ${l.name}`),
      ...(t.firewalls ?? []).filter((f) => f.subnetId === sid).map((f) => `firewall ${f.name}`),
    ];
    if (others.length) err(gw.name, `Subnet ${loc.subnet.name} holds ${others.join(", ")}. An Application Gateway subnet is dedicated: only application gateways can be deployed in it.`);
    // Address budget: one per instance plus one per private frontend, inside the 5 reserved addresses.
    const peers = gws.filter((g) => g.subnetId === sid);
    const need = peers.reduce((n, g) => n + agwInstanceCount(g) + (g.privateIp ? 1 : 0), 0);
    const size = parseCidr(loc.subnet.prefix).size;
    if (need > size - 5) err(gw.name, `Subnet ${loc.subnet.name} (${loc.subnet.prefix}) has ${Math.max(0, size - 5)} usable addresses, but its application gateways need ${need} (one per instance, plus one per private frontend IP).`);
    else if (parseCidr(loc.subnet.prefix).prefix > 24) warn(gw.name, `Subnet ${loc.subnet.name} is ${loc.subnet.prefix}. Microsoft recommends at least a /24 for Application Gateway v2, so it has room to scale out.`);
    // Learn (configuration-infrastructure): forced tunnelling of 0.0.0.0/0 isn't supported on v2.
    const rt = loc.subnet.routeTableId ? t.routeTables.find((r) => r.id === loc.subnet.routeTableId) : undefined;
    const forced = rt?.routes.find((r) => r.prefix === "0.0.0.0/0" && r.nextHopType !== "Internet");
    if (forced) warn(gw.name, `Route table ${rt!.name} sends 0.0.0.0/0 to ${forced.nextHopType} on ${loc.subnet.name}. Redirecting 0.0.0.0/0 through an appliance or gateway isn't supported for Application Gateway v2.`);
    const nsg = loc.subnet.nsgId ? t.nsgs.find((n) => n.id === loc.subnet.nsgId) : undefined;
    if (nsg && !gatewayManagerAllowed(nsg)) warn(gw.name, `NSG ${nsg.name} on ${loc.subnet.name} doesn't allow inbound TCP 65200-65535 from GatewayManager. Application Gateway v2 needs this rule for its infrastructure.`);
    const lbDeny = nsg?.rules.filter((r) => r.direction === "Inbound" && r.access === "Deny").sort((a, b) => a.priority - b.priority)
      .find((r) => r.source.split(",").some((x) => ["*", "Any", "AzureLoadBalancer"].includes(x.trim())) && !nsg.rules.some((a) => a.direction === "Inbound" && a.access === "Allow" && a.priority < r.priority && a.source.trim() === "AzureLoadBalancer"));
    if (nsg && lbDeny) warn(gw.name, `NSG ${nsg.name} rule ${lbDeny.name} overrides AllowAzureLoadBalancerInBound on ${loc.subnet.name}. Application Gateway needs the AzureLoadBalancer allow, which must not be overridden by a deny rule.`);
  }

  for (const gw of gws) {
    const r = (child: string) => `${gw.name}/${child}`;
    const dup = (kind: string, list: string[]) => list.filter((n, i) => list.indexOf(n) !== i).forEach((n) => err(r(n), `${gw.name} already has a ${kind} called ${n}.`));
    dup("listener", gw.listeners.map((x) => x.name));
    dup("backend pool", gw.backendPools.map((x) => x.name));
    dup("backend setting", gw.backendSettings.map((x) => x.name));
    dup("health probe", gw.probes.map((x) => x.name));
    dup("rule", gw.rules.map((x) => x.name));

    const loc = findSubnet(t, gw.subnetId);
    if (!loc) err(gw.name, "The gateway's subnet doesn't exist.");
    else if (special(loc.subnet.name)) err(gw.name, `An application gateway can't be placed in ${loc.subnet.name}; it's reserved for its service.`);
    const n = agwInstanceCount(gw);
    if (!Number.isInteger(n) || n < 1 || n > AGW_MAX_INSTANCES) err(gw.name, `Instance count must be between 1 and ${AGW_MAX_INSTANCES}.`);
    else if (n < 2) warn(gw.name, "A single instance has no redundancy; Microsoft recommends at least two.");

    // Learn (components): "The Azure Application Gateway V2 SKU can be configured to support both a static
    // internal IP address and a static public IP address, or only a static public IP address." (Private-only
    // needs a network-isolated deployment, which isn't simulated.)
    if (!gw.publicIp) err(gw.name, "Application Gateway v2 needs a public frontend IP address (private-only gateways need network isolation, which isn't simulated).");
    else {
      if (!isIp(gw.publicIp)) err(gw.name, `${gw.publicIp} isn't a valid public IP address.`);
      else if (isPrivateIp(gw.publicIp)) err(gw.name, `${gw.publicIp} is a private address; the public frontend needs a public IP.`);
      const other = otherPublic.get(gw.publicIp);
      if (other) err(gw.name, `Public IP ${gw.publicIp} is already used by ${other}.`);
      otherPublic.set(gw.publicIp, gw.name);
    }
    if (gw.privateIp && loc) {
      if (!isIp(gw.privateIp) || !cidrContains(loc.subnet.prefix, gw.privateIp)) err(gw.name, `Private frontend IP ${gw.privateIp} must be an address in ${loc.subnet.name} (${loc.subnet.prefix}).`);
      else {
        const net = parseCidr(loc.subnet.prefix);
        const off = ipToInt(gw.privateIp) - net.network;
        if (off < 4 || off === net.size - 1) err(gw.name, `${gw.privateIp} is one of the 5 addresses Azure reserves in each subnet.`);
        const other = ips.get(gw.privateIp);
        if (other) err(gw.name, `${gw.privateIp} is already used by ${other}.`);
        ips.set(gw.privateIp, `${gw.name} (private frontend)`);
      }
    }
    for (const ip of agwInstanceIps(t, gw)) if (!ips.has(ip)) ips.set(ip, `${gw.name} (instance)`);

    const seen = new Map<string, string>();
    for (const l of gw.listeners) {
      if (!Number.isInteger(l.port) || l.port < 1 || l.port > AGW_MAX_PORT) err(r(l.name), `Listener ports must be between 1 and ${AGW_MAX_PORT} on Application Gateway v2.`);
      else if (l.port === 53) err(r(l.name), "Port 53 can't be used for a listener on Application Gateway v2.");
      if (l.frontend === "Private" && !gw.privateIp) err(r(l.name), "The listener uses the private frontend IP, but the gateway has none.");
      if (l.frontend === "Public" && !gw.publicIp) err(r(l.name), "The listener uses the public frontend IP, but the gateway has none.");
      const hosts = (l.hostNames ?? []).filter((h) => h.trim());
      if (hosts.length > AGW_MAX_HOSTNAMES) err(r(l.name), `A multi-site listener can have up to ${AGW_MAX_HOSTNAMES} host names.`);
      for (const h of hosts) { const p = hostNameProblem(h); if (p) err(r(l.name), p); }
      const key = `${l.frontend}|${l.port}|${hosts.map((h) => h.toLowerCase()).sort().join(",")}`;
      const first = seen.get(key);
      if (first) warn(r(l.name), `Listener ${first} already takes the same frontend, port and host names, so only the higher-priority rule's listener ever gets these requests.`);
      else seen.set(key, l.name);
      if (!gw.rules.some((x) => x.listener === l.name)) warn(r(l.name), "No routing rule uses this listener, so its requests have nowhere to go.");
    }
    // Learn (multiple-site-overview): highly recommended to put multi-site listeners before a basic one.
    for (const basic of gw.rules.filter((x) => { const l = gw.listeners.find((y) => y.name === x.listener); return l && isBasicListener(l); })) {
      const bl = gw.listeners.find((y) => y.name === basic.listener)!;
      const shadowed = gw.rules.filter((x) => { const l = gw.listeners.find((y) => y.name === x.listener); return l && !isBasicListener(l) && l.frontend === bl.frontend && l.port === bl.port && x.priority > basic.priority; });
      for (const s of shadowed) warn(r(s.name), `Rule ${basic.name} (priority ${basic.priority}) uses a basic listener on the same frontend and port, so it takes every request first and ${s.name} (priority ${s.priority}) never matches. Give multi-site rules a higher priority (lower number).`);
    }
    for (const p of gw.backendPools) {
      for (const id of p.vmIds ?? []) {
        const vm = t.vms.find((v) => v.id === id);
        if (!vm) warn(r(p.name), "The backend pool lists a virtual machine that no longer exists; it's ignored.");
      }
      for (const a of p.addresses ?? []) if (!isIp(a)) err(r(p.name), `${a} isn't a valid IP address (FQDN targets aren't simulated yet).`);
      if (new Set(p.vmIds ?? []).size !== (p.vmIds ?? []).length) err(r(p.name), "A backend pool can list each virtual machine once.");
    }
    for (const s of gw.backendSettings) {
      if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) err(r(s.name), "The backend port must be between 1 and 65535.");
      if (s.probe) {
        const p = gw.probes.find((x) => x.name === s.probe);
        if (!p) err(r(s.name), `Health probe ${s.probe} doesn't exist.`);
        // Learn (probe overview): the probe's protocol "has to match with the protocol defined in the backend HTTP settings".
        else if (p.protocol !== s.protocol) err(r(s.name), `Health probe ${p.name} uses ${p.protocol.toUpperCase()}, but these backend settings use ${s.protocol.toUpperCase()}; they must match.`);
      }
    }
    for (const p of gw.probes) {
      if (!p.path.startsWith("/")) err(r(p.name), "A probe path must start with /.");
      if (p.port !== undefined && (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535)) err(r(p.name), "The probe port must be between 1 and 65535.");
      if (!gw.backendSettings.some((s) => s.probe === p.name)) warn(r(p.name), "No backend setting uses this probe.");
    }
    const prio = new Map<number, string>();
    for (const x of gw.rules) {
      // Learn (multiple-site-overview): "an integer value from 1 to 20000 ... Each request routing rule must have a unique priority value."
      if (!Number.isInteger(x.priority) || x.priority < 1 || x.priority > 20000) err(r(x.name), "Rule priority must be a whole number from 1 to 20000.");
      const other = prio.get(x.priority);
      if (other) err(r(x.name), `Rule ${other} already has priority ${x.priority}; each request routing rule needs a unique priority.`);
      prio.set(x.priority, x.name);
      if (!gw.listeners.some((l) => l.name === x.listener)) err(r(x.name), `Listener ${x.listener} doesn't exist.`);
      const pool = gw.backendPools.find((p) => p.name === x.backendPool);
      if (!pool) err(r(x.name), `Backend pool ${x.backendPool} doesn't exist.`);
      else if (!(pool.vmIds ?? []).length && !(pool.addresses ?? []).length) warn(r(x.name), `Backend pool ${pool.name} is empty, so requests get 502 Bad Gateway.`);
      if (!gw.backendSettings.some((s) => s.name === x.backendSettings)) err(r(x.name), `Backend setting ${x.backendSettings} doesn't exist.`);
    }
    const used = gw.rules.map((x) => x.listener);
    used.filter((n, i) => used.indexOf(n) !== i).forEach((n) => warn(r(n), `More than one rule uses listener ${n}; only the highest-priority one ever serves it.`));
  }
  return out;
}
