// Azure Front Door Standard/Premium: profiles, endpoints, origin groups, origins and routes.
// Learn: https://learn.microsoft.com/azure/frontdoor/endpoint
//        https://learn.microsoft.com/azure/frontdoor/front-door-route-matching
//        https://learn.microsoft.com/azure/frontdoor/routing-methods
//        https://learn.microsoft.com/azure/frontdoor/health-probes
//        https://learn.microsoft.com/azure/frontdoor/origin-security
//        https://learn.microsoft.com/troubleshoot/azure/front-door/troubleshoot-issues
//
// Rules modelled here (quotes from those pages):
// - Endpoint host names are "<endpoint name>-<pseudorandom hash>.z01.azurefd.net"; by default (TenantReuse)
//   "Endpoints with the same name in the same Microsoft Entra tenant receive the same domain label", so the
//   simulated hash comes from the endpoint's name alone.
// - Route matching: "Check for routes with an exact match on the frontend host. If it doesn't find an exact
//   match, it rejects the request with a 404: Bad Request error." Then the path: "Check for routing rules with
//   an exact match to the request path. If it doesn't find an exact match, look for a routing rule with a
//   wildcard path that matches. If it doesn't find a matching path, reject the request with a 404". The most
//   specific wildcard wins (/abc/def/ghi matches /abc/* over /*). "The wildcard character * is only valid for
//   paths that don't have any other characters after it ... must be preceded by a slash". "Path patterns are
//   case insensitive", so /FOO and /foo are duplicates. The protocol (HTTP or HTTPS) is part of the match.
// - Origin selection: enabled and healthy origins, then the top priority (1-5, 1 is highest), then the
//   latency sensitivity window (default 0 ms), then weights (1-1000, default 50). Latency isn't simulated:
//   every origin is taken to be equally close, so weights decide among the top-priority origins.
// - Health: "A 200 OK status code indicates a healthy origin". Probes "use the same TCP ports configured for
//   routing client requests". "If health probes fail for every origin in an origin group, Front Door considers
//   all origins unhealthy and routes traffic in a round robin distribution across all of them." Probes may be
//   disabled only when "your origin group has a single origin"; "If your origin group has multiple origins and
//   more than one origin is enabled, you can't disable health probes."
// - Origin security: lock a public origin down to Front Door with an NSG rule on the AzureFrontDoor.Backend
//   service tag (probes and requests both come from it). The X-Azure-FDID header check isn't simulated.
// - An origin that doesn't answer gives the client 504 (troubleshoot-issues: "504 response from Azure Front Door").
// Not modelled yet: custom domains and certificates, caching, rule sets, WAF policies, Private Link origins
// (Premium), session affinity, HTTPS redirect, origin path, latency.

import { cidrContains } from "../shared/ip";
import { fdEndpointHost, FRONT_DOOR_BACKEND_PREFIX } from "./fdNames";
import { publicDns } from "./privatelink";
import { splitUri } from "./waf";
import type { FdOrigin, FdOriginGroup, FdProtocol, FdRoute, FrontDoorProfile, Topology } from "./types";
import type { Issue } from "./validate";

export { fdEndpointHost, FD_BASE_DOMAIN, FRONT_DOOR_BACKEND_IP, FRONT_DOOR_BACKEND_PREFIX, FRONT_DOOR_IP } from "./fdNames";

export const frontDoors = (t: Topology): FrontDoorProfile[] => t.frontDoors ?? [];

export const FD_DEFAULT_WEIGHT = 50;
export const FD_DEFAULT_PRIORITY = 1;
export const FD_DEFAULT_SAMPLE_SIZE = 4;
export const FD_DEFAULT_SUCCESSFUL_SAMPLES = 3;

export const isFrontDoorBackend = (ip: string) => cidrContains(FRONT_DOOR_BACKEND_PREFIX, ip);

const isIp = (s: string) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s.trim()) && s.trim().split(".").every((o) => Number(o) <= 255);

/** The profile and endpoint a host name belongs to (exact match, case-insensitive). */
export function frontDoorEndpointByHost(t: Topology, host: string | undefined): { profile: FrontDoorProfile; endpoint: string } | undefined {
  const h = (host ?? "").trim().toLowerCase().replace(/\.$/, "").replace(/:\d+$/, "");
  if (!h) return undefined;
  for (const profile of frontDoors(t)) for (const ep of profile.endpoints) if (fdEndpointHost(ep.name) === h) return { profile, endpoint: ep.name };
  return undefined;
}

export const fdOriginEnabled = (o: FdOrigin) => o.enabled !== false;
export const fdRouteEnabled = (r: FdRoute) => r.enabled !== false;
export const fdPriority = (o: FdOrigin) => o.priority ?? FD_DEFAULT_PRIORITY;
export const fdWeight = (o: FdOrigin) => o.weight ?? FD_DEFAULT_WEIGHT;

/** Pattern problems per Learn route matching ("*" only at the end, after a slash). */
export function patternProblem(p: string): string | undefined {
  if (!p.startsWith("/")) return `"${p}" must start with /.`;
  const star = p.indexOf("*");
  if (star >= 0 && (star !== p.length - 1 || p[star - 1] !== "/")) return `"${p}": the wildcard * is only valid at the end of a path, right after a slash.`;
  return undefined;
}

export type FdRouteMatch =
  | { kind: "route"; route: FdRoute; pattern: string }
  | { kind: "no-route"; detail: string };

/**
 * Route matching for one endpoint: protocol, then path (exact match first, then the longest wildcard).
 * The host is already matched by `frontDoorEndpointByHost`.
 */
export function matchFdRoute(profile: FrontDoorProfile, endpoint: string, protocol: FdProtocol, uri: string): FdRouteMatch {
  const path = (splitUri(uri).path || "/").toLowerCase();
  const routes = profile.routes.filter((r) => r.endpoint === endpoint && fdRouteEnabled(r));
  if (!routes.length) return { kind: "no-route", detail: `Endpoint ${endpoint} has no enabled route, so Front Door rejects the request with 404.` };
  const byProto = routes.filter((r) => r.protocols.includes(protocol));
  if (!byProto.length) return { kind: "no-route", detail: `No route on ${endpoint} accepts ${protocol.toUpperCase()} (routes accept ${[...new Set(routes.flatMap((r) => r.protocols))].join(", ")}), so the request gets 404.` };
  for (const r of byProto) for (const p of r.patterns) if (!p.endsWith("*") && p.toLowerCase() === path) return { kind: "route", route: r, pattern: p };
  let best: { route: FdRoute; pattern: string } | undefined;
  for (const r of byProto) for (const p of r.patterns) {
    if (!p.endsWith("/*")) continue;
    const prefix = p.slice(0, -1).toLowerCase(); // keeps the trailing slash: "/abc/"
    // "/abc/*" matches /abc/ and anything below it; "/*" matches every path.
    if (path.startsWith(prefix) && (!best || prefix.length > best.pattern.length - 1)) best = { route: r, pattern: p };
  }
  if (best) return { kind: "route", ...best };
  return { kind: "no-route", detail: `No route on ${endpoint} has a pattern matching ${path} (patterns: ${byProto.flatMap((r) => r.patterns).join(", ")}), so Front Door rejects it with 404. Add a catch-all /* pattern or one for this path.` };
}

/** Where an origin's host name points in the lab. */
export function resolveOriginHost(t: Topology, hostName: string): { ip?: string; error?: string } {
  const h = hostName.trim().toLowerCase();
  if (isIp(h)) return { ip: h };
  if (h.endsWith(".azurefd.net")) return { error: "Using another Front Door endpoint as an origin isn't simulated." };
  const a = publicDns(t, h);
  if (a?.type === "A") return { ip: a.ip };
  if (a?.type === "CNAME") {
    const b = publicDns(t, a.target);
    if (b?.type === "A") return { ip: b.ip };
  }
  return { error: `${hostName} doesn't resolve on the simulated internet (use a public IP in the lab or a storage blob host name).` };
}

/** The port and protocol Front Door uses to reach an origin for a request that arrived over `incoming`. */
export function originConnection(route: FdRoute, origin: FdOrigin, incoming: FdProtocol): { protocol: FdProtocol; port: number } {
  const protocol: FdProtocol = route.forwardingProtocol === "HttpOnly" ? "Http" : route.forwardingProtocol === "HttpsOnly" ? "Https" : incoming;
  return { protocol, port: protocol === "Http" ? origin.httpPort ?? 80 : origin.httpsPort ?? 443 };
}

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * Pick an origin (routing-methods decision flow). `healthy` maps origin name to its probe result.
 * Returns the candidates too, so the walk can explain the choice.
 */
export function selectFdOrigin(group: FdOriginGroup, healthy: (o: FdOrigin) => boolean, key: string): { origin?: FdOrigin; candidates: FdOrigin[]; allDown: boolean; detail: string } {
  const enabled = group.origins.filter(fdOriginEnabled);
  if (!enabled.length) return { candidates: [], allDown: false, detail: `Origin group ${group.name} has no enabled origin.` };
  const up = enabled.filter(healthy);
  const allDown = !up.length;
  // Complete health probe failure: round robin across all of them.
  const available = allDown ? enabled : up;
  const top = Math.min(...available.map(fdPriority));
  const candidates = available.filter((o) => fdPriority(o) === top);
  const total = candidates.reduce((s, o) => s + fdWeight(o), 0);
  let n = hash(key) % Math.max(1, total);
  let origin = candidates[0];
  for (const o of candidates) { if (n < fdWeight(o)) { origin = o; break; } n -= fdWeight(o); }
  const detail = allDown
    ? `Every origin in ${group.name} fails its health probe, so Front Door treats them all as unhealthy and sends requests round robin across all ${enabled.length}.`
    : `${up.length} of ${enabled.length} enabled origin(s) healthy; priority ${top} has ${candidates.map((o) => `${o.name} (weight ${fdWeight(o)})`).join(", ")}.`;
  return { origin, candidates, allDown, detail };
}

// ---- Validation ----

export function frontDoorIssues(t: Topology): Issue[] {
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });
  const hosts = new Map<string, string>();
  for (const p of frontDoors(t)) {
    if (p.sku !== "Standard_AzureFrontDoor" && p.sku !== "Premium_AzureFrontDoor") err(p.name, `Unknown SKU ${p.sku}.`);
    const dup = (what: string, names: string[]) => {
      const seen = new Set<string>();
      for (const n of names) { const k = n.toLowerCase(); if (seen.has(k)) err(p.name, `Duplicate ${what} name ${n}.`); seen.add(k); }
    };
    dup("endpoint", p.endpoints.map((e) => e.name));
    dup("origin group", p.originGroups.map((g) => g.name));
    dup("route", p.routes.map((r) => r.name));
    for (const e of p.endpoints) {
      // The name becomes a DNS label with "-" and the 16-character hash added, and a label is at most 63 characters.
      if (!/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,44}[a-zA-Z0-9])?$/.test(e.name)) err(`${p.name}/${e.name}`, "Endpoint names use up to 46 letters, numbers and hyphens, and start and end with a letter or number (the name plus its hash must fit in one 63-character DNS label).");
      const h = fdEndpointHost(e.name);
      const other = hosts.get(h);
      if (other) err(`${p.name}/${e.name}`, `Endpoint host name ${h} is already used by ${other} (endpoint names share a domain label in the tenant).`);
      hosts.set(h, `${p.name}/${e.name}`);
      if (!p.routes.some((r) => r.endpoint === e.name)) warn(`${p.name}/${e.name}`, "The endpoint has no route, so every request to it gets 404.");
    }
    for (const g of p.originGroups) {
      const gr = `${p.name}/${g.name}`;
      dup(`origin (in ${g.name})`, g.origins.map((o) => o.name));
      const enabled = g.origins.filter(fdOriginEnabled);
      if (!g.origins.length) warn(gr, "The origin group has no origins.");
      // health-probes: "If your origin group has multiple origins and more than one origin is enabled, you can't disable health probes."
      if (!g.probe && enabled.length > 1) err(gr, "Health probes can only be disabled when the origin group has a single enabled origin.");
      if (g.probe) {
        if (!g.probe.path.startsWith("/")) err(gr, "The health probe path must start with /.");
        if (!(g.probe.intervalSeconds > 0)) err(gr, "The probe interval must be a positive number of seconds.");
      }
      const n = g.sampleSize ?? FD_DEFAULT_SAMPLE_SIZE;
      const x = g.successfulSamplesRequired ?? FD_DEFAULT_SUCCESSFUL_SAMPLES;
      if (n < 1 || x < 1 || x > n) err(gr, "Successful samples required must be between 1 and the sample size.");
      if ((g.additionalLatencyMs ?? 0) < 0) err(gr, "Latency sensitivity can't be negative.");
      for (const o of g.origins) {
        const or = `${gr}/${o.name}`;
        const pr = fdPriority(o);
        const w = fdWeight(o);
        if (!Number.isInteger(pr) || pr < 1 || pr > 5) err(or, "Priority must be between 1 and 5.");
        if (!Number.isInteger(w) || w < 1 || w > 1000) err(or, "Weight must be between 1 and 1000.");
        for (const port of [o.httpPort ?? 80, o.httpsPort ?? 443]) if (!Number.isInteger(port) || port < 1 || port > 65535) err(or, `Port ${port} must be between 1 and 65535.`);
        if (!o.hostName.trim()) err(or, "The origin needs a host name or IP address.");
        else {
          const r = resolveOriginHost(t, o.hostName);
          if (r.error) warn(or, r.error);
          else if (r.ip && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(r.ip)) err(or, `${o.hostName} is a private address. Front Door reaches origins over the internet; private origins need Private Link (Premium), which isn't simulated yet.`);
        }
      }
    }
    for (const r of p.routes) {
      const rr = `${p.name}/${r.name}`;
      if (!p.endpoints.some((e) => e.name === r.endpoint)) err(rr, `Endpoint ${r.endpoint} doesn't exist.`);
      if (!p.originGroups.some((g) => g.name === r.originGroup)) err(rr, `Origin group ${r.originGroup} doesn't exist.`);
      if (!r.patterns.length) err(rr, "The route needs at least one pattern to match.");
      if (!r.protocols.length) err(rr, "The route needs at least one accepted protocol.");
      for (const pat of r.patterns) { const pp = patternProblem(pat); if (pp) err(rr, pp); }
      const lower = r.patterns.map((x) => x.toLowerCase());
      if (new Set(lower).size !== lower.length) err(rr, "Patterns are case insensitive, so these are duplicates.");
    }
    // Two routes on one endpoint can't claim the same pattern for the same protocol.
    for (const e of p.endpoints) {
      const seen = new Map<string, string>();
      for (const r of p.routes.filter((x) => x.endpoint === e.name)) for (const proto of r.protocols) for (const pat of r.patterns) {
        const k = `${proto}|${pat.toLowerCase()}`;
        const o = seen.get(k);
        if (o && o !== r.name) err(`${p.name}/${r.name}`, `Route ${o} already uses ${pat} for ${proto.toUpperCase()} on endpoint ${e.name}.`);
        seen.set(k, r.name);
      }
    }
  }
  return issues;
}
