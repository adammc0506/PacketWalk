// Web Application Firewall on Application Gateway (WAF_v2): policies, custom rules, a simulated subset
// of the managed rule sets, and request inspection.
// Learn: https://learn.microsoft.com/azure/web-application-firewall/ag/ag-overview
//        https://learn.microsoft.com/azure/web-application-firewall/ag/policy-overview
//        https://learn.microsoft.com/azure/web-application-firewall/ag/per-site-policies
//        https://learn.microsoft.com/azure/web-application-firewall/ag/custom-waf-rules-overview
//        https://learn.microsoft.com/azure/web-application-firewall/ag/application-gateway-crs-rulegroups-rules
//        https://learn.microsoft.com/troubleshoot/azure/application-gateway/troubleshoot-waf-anomaly-scoring-rule-949110-blocks
//
// Order (custom-waf-rules-overview): custom rules first, by priority ("These rules have a higher priority
// than the rest of the rules in the managed rule sets"). Allow stops evaluation and skips the managed
// rules; Block blocks in Prevention mode and only logs in Detection mode, and evaluation stops either way;
// Log writes to the log and evaluation continues. Then the managed rules use anomaly scoring: Critical 5,
// Error 4, Warning 3, Notice 2; a score of 5 or more blocks in Prevention mode (mandatory rule 949110)
// and is only logged in Detection mode. A blocked client gets 403 and the request never reaches a backend.

import { cidrContains } from "../shared/ip";
import type { AgwListener, AppGateway, HttpRequest, Topology, WafCustomRule, WafExclusion, WafMatchCondition, WafPolicy, WafRuleSet } from "./types";

export const wafPolicies = (t: Topology): WafPolicy[] => t.wafPolicies ?? [];

/** Learn (custom-waf-rules-overview): "You can create up to 100 WAF custom rules", priority 1 to 100. */
export const WAF_MAX_CUSTOM_RULES = 100;
export const WAF_MAX_PRIORITY = 100;
/** Learn (application-gateway-crs-rulegroups-rules): the anomaly score that blocks (Prevention) or is logged (Detection). */
export const WAF_ANOMALY_THRESHOLD = 5;
export const WAF_RULE_SETS: WafRuleSet[] = ["DRS 2.2", "DRS 2.1", "CRS 3.2"];
/** Learn: "When creating a new WAF policy you should use the latest, recommended ruleset version DRS 2.2." */
export const WAF_DEFAULT_RULE_SET: WafRuleSet = "DRS 2.2";
export const WAF_MANDATORY_RULE = "949110";

export type WafSeverity = "Critical" | "Error" | "Warning" | "Notice";
export const SEVERITY_SCORE: Record<WafSeverity, number> = { Critical: 5, Error: 4, Warning: 3, Notice: 2 };

type Target = { name: string; value: string; kind: "arg" | "argname" | "header" | "cookie" | "uri" | "uriraw" };

export interface ManagedRule {
  id: string;
  group: string;
  description: string;
  severity: WafSeverity;
  /** Rule sets the rule is part of. */
  sets: WafRuleSet[];
  /** Which parts of the request it inspects. */
  targets: Target["kind"][];
  /** Header names it inspects (when targets has "header"). */
  headers?: string[];
  test: (value: string) => string | undefined;
}

const ALL: WafRuleSet[] = ["DRS 2.2", "DRS 2.1", "CRS 3.2"];
const re = (r: RegExp) => (v: string) => r.exec(v)?.[0];

/**
 * The managed rules PacketWalk simulates: a handful of paranoia-level-1 rules from the published tables
 * (ids, descriptions and severities from application-gateway-crs-rulegroups-rules; the DRS 2.2 and CRS 3.2
 * tables list them, DRS 2.1 has the same rule groups). The real rules use libinjection and long regular
 * expressions; these patterns only catch the classic examples, so treat them as a teaching model.
 */
export const MANAGED_RULES: ManagedRule[] = [
  { id: "913100", group: "REQUEST-913-SCANNER-DETECTION", description: "Found User-Agent associated with security scanner", severity: "Critical", sets: ["CRS 3.2"], targets: ["header"], headers: ["user-agent"],
    test: re(/nikto|sqlmap|nmap|masscan|dirbuster|wpscan|acunetix|nessus|openvas|w3af|zgrab/i) },
  { id: "930100", group: "LFI", description: "Path Traversal Attack (/../)", severity: "Critical", sets: ALL, targets: ["uriraw"],
    test: re(/(?:%2e|\.)(?:%2e|\.)(?:%2f|%5c)|%2e%2e(?:\/|\\)/i) },
  { id: "930110", group: "LFI", description: "Path Traversal Attack (/../)", severity: "Critical", sets: ALL, targets: ["uri", "arg"],
    test: re(/(?:^|[\\/])\.\.(?:[\\/]|$)/) },
  { id: "932100", group: "RCE", description: "Remote Command Execution: Unix Command Injection", severity: "Critical", sets: ALL, targets: ["arg"],
    test: re(/(?:;|\||&&|`|\$\()\s*(?:cat|ls|id|whoami|uname|wget|curl|nc|bash|sh|rm|ping|chmod)\b/i) },
  { id: "941100", group: "XSS", description: "XSS Attack Detected via libinjection", severity: "Critical", sets: ALL, targets: ["arg", "argname", "cookie", "header"], headers: ["user-agent", "referer"],
    test: re(/<\s*script\b|javascript\s*:|\bon(?:error|load|click|mouseover|focus)\s*=|<\s*iframe\b|<\s*svg\b[^>]*\bon\w+\s*=/i) },
  { id: "942100", group: "SQLI", description: "SQL Injection Attack Detected via libinjection", severity: "Critical", sets: ALL, targets: ["arg", "argname", "cookie", "header"], headers: ["user-agent", "referer"],
    test: re(/['"`]\s*(?:or|and)\s+['"`]?\w+['"`]?\s*(?:=|like)\s*['"`]?\w+|\bunion\s+(?:all\s+)?select\b|['"`]\s*;\s*(?:drop|delete|insert|update|shutdown)\b|['"`]\s*(?:--|#)|\b(?:sleep|benchmark|waitfor\s+delay)\s*\(?\s*['"\d]/i) },
];

export const managedRulesFor = (set: WafRuleSet) => MANAGED_RULES.filter((r) => r.sets.includes(set));

// ---- Request parsing ----

const decode = (s: string) => {
  try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s.replace(/\+/g, " "); }
};

export function splitUri(uri: string): { path: string; query: string } {
  const i = uri.indexOf("?");
  return i < 0 ? { path: uri, query: "" } : { path: uri.slice(0, i), query: uri.slice(i + 1) };
}

function parseArgs(s: string): { name: string; value: string }[] {
  return s.split("&").filter(Boolean).map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? { name: decode(p), value: "" } : { name: decode(p.slice(0, i)), value: decode(p.slice(i + 1)) };
  });
}

export function cookies(req: HttpRequest): { name: string; value: string }[] {
  const c = req.headers["cookie"];
  if (!c) return [];
  return c.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? { name: p, value: "" } : { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() };
  });
}

const postArgs = (req: HttpRequest) => (req.body && !/json|xml/i.test(req.headers["content-type"] ?? "") ? parseArgs(req.body) : []);

/** A plain GET for requests made without details (nc, Test-NetConnection, troubleshoot). */
export function defaultRequest(host: string, path = "/"): HttpRequest {
  return { method: "GET", uri: path, headers: { host, "user-agent": "curl/8.5.0", accept: "*/*" } };
}

// ---- Exclusions ----

function excluded(list: WafExclusion[], variable: WafExclusion["variable"], name: string): boolean {
  const n = name.toLowerCase();
  return list.some((e) => {
    if (e.variable !== variable) return false;
    if (e.operator === "EqualsAny") return true;
    const s = e.selector.trim().toLowerCase();
    if (!s) return false;
    return e.operator === "Equals" ? n === s : e.operator === "StartsWith" ? n.startsWith(s) : e.operator === "EndsWith" ? n.endsWith(s) : n.includes(s);
  });
}

function managedTargets(req: HttpRequest, ex: WafExclusion[]): Target[] {
  const { path, query } = splitUri(req.uri);
  const args = [...parseArgs(query), ...postArgs(req)].filter((a) => !excluded(ex, "RequestArgNames", a.name));
  return [
    { name: "REQUEST_URI_RAW", value: req.uri, kind: "uriraw" },
    { name: "REQUEST_FILENAME", value: decode(path), kind: "uri" },
    ...args.map((a) => ({ name: `ARGS:${a.name}`, value: a.value, kind: "arg" as const })),
    ...args.map((a) => ({ name: "ARGS_NAMES", value: a.name, kind: "argname" as const })),
    ...cookies(req).filter((c) => !excluded(ex, "RequestCookieNames", c.name)).map((c) => ({ name: `REQUEST_COOKIES:${c.name}`, value: decode(c.value), kind: "cookie" as const })),
    ...Object.entries(req.headers).filter(([h]) => !excluded(ex, "RequestHeaderNames", h)).map(([h, v]) => ({ name: `REQUEST_HEADERS:${h}`, value: v, kind: "header" as const })),
  ];
}

// ---- Custom rules ----

function htmlDecode(s: string) {
  return s.replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/gi, "&");
}

function transform(v: string, ts: WafMatchCondition["transforms"]): string {
  let s = v;
  for (const x of ts ?? []) {
    if (x === "Lowercase") s = s.toLowerCase();
    else if (x === "Uppercase") s = s.toUpperCase();
    else if (x === "Trim") s = s.trim();
    else if (x === "UrlDecode") s = decode(s);
    else if (x === "UrlEncode") s = encodeURIComponent(s);
    else if (x === "RemoveNulls") s = s.replace(/\0/g, "");
    else if (x === "HtmlEntityDecode") s = htmlDecode(s);
  }
  return s;
}

/** The value a match condition looks at, or undefined when the request doesn't have it. */
function conditionInput(c: WafMatchCondition, req: HttpRequest, clientIp: string): string | undefined {
  const sel = (c.selector ?? "").trim().toLowerCase();
  switch (c.variable) {
    case "RemoteAddr": return clientIp;
    case "RequestMethod": return req.method;
    case "QueryString": return splitUri(req.uri).query;
    case "RequestUri": return req.uri;
    case "RequestBody": return req.body;
    case "RequestHeaders": return sel ? Object.entries(req.headers).find(([h]) => h.toLowerCase() === sel)?.[1] : Object.entries(req.headers).map(([h, v]) => `${h}: ${v}`).join("\n");
    case "RequestCookies": return sel ? cookies(req).find((x) => x.name.toLowerCase() === sel)?.value : req.headers["cookie"];
    case "PostArgs": return sel ? postArgs(req).find((x) => x.name.toLowerCase() === sel)?.value : req.body;
  }
}

const isIpOrCidr = (v: string) => /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(v.trim()) && v.trim().split("/")[0].split(".").every((o) => Number(o) <= 255) && (!v.includes("/") || Number(v.split("/")[1]) <= 32);

export function conditionMatches(c: WafMatchCondition, req: HttpRequest, clientIp: string): boolean {
  const raw = conditionInput(c, req, clientIp);
  if (raw === undefined) return !!c.negate;
  const v = transform(raw, c.transforms);
  const values = c.values.map((x) => x);
  const num = Number(v);
  let hit: boolean;
  switch (c.operator) {
    case "Any": hit = true; break;
    case "IPMatch": hit = values.some((x) => isIpOrCidr(x) && cidrContains(x.includes("/") ? x.trim() : `${x.trim()}/32`, v.trim())); break;
    case "Equal": hit = values.some((x) => v === x); break;
    case "Contains": hit = values.some((x) => v.includes(x)); break;
    case "BeginsWith": hit = values.some((x) => v.startsWith(x)); break;
    case "EndsWith": hit = values.some((x) => v.endsWith(x)); break;
    case "Regex": hit = values.some((x) => { try { return new RegExp(x).test(v); } catch { return false; } }); break;
    case "LessThan": hit = values.some((x) => num < Number(x)); break;
    case "GreaterThan": hit = values.some((x) => num > Number(x)); break;
    case "LessThanOrEqual": hit = values.some((x) => num <= Number(x)); break;
    case "GreaterThanOrEqual": hit = values.some((x) => num >= Number(x)); break;
    case "GeoMatch": hit = false; break;
  }
  return c.negate ? !hit : hit;
}

export const customRuleMatches = (r: WafCustomRule, req: HttpRequest, clientIp: string) =>
  r.conditions.length > 0 && r.conditions.every((c) => conditionMatches(c, req, clientIp));

// ---- Evaluation ----

export interface WafLogEntry {
  ruleId: string;
  /** Rule group for managed rules, "Custom" for custom rules. */
  group: string;
  message: string;
  /** Learn: matched rules log Matched; the rule that decides logs Blocked (Prevention) or Detected (Detection). */
  action: "Matched" | "Blocked" | "Detected" | "Allowed" | "Log";
  data?: string;
}

export interface WafVerdict {
  policy: string;
  /** As in the WAF log's policyScope. */
  scope: "Global" | "PerSite";
  mode: WafPolicy["mode"];
  /** The request was refused with 403. */
  blocked: boolean;
  /** Something would have blocked it, but the policy is in Detection mode (or a Block rule only logged). */
  detected: boolean;
  /** Anomaly score from the managed rules (0 when they didn't run). */
  score: number;
  log: WafLogEntry[];
  /** One sentence for the trace. */
  summary: string;
}

/** The WAF policy that inspects requests on a listener: per-site beats global (Learn per-site-policies). */
export function effectiveWafPolicy(t: Topology, gw: AppGateway, listener?: AgwListener): { policy: WafPolicy; scope: "Global" | "PerSite" } | undefined {
  if (gw.sku !== "WAF_v2") return undefined;
  const site = listener?.wafPolicyId ? wafPolicies(t).find((p) => p.id === listener.wafPolicyId) : undefined;
  if (site) return { policy: site, scope: "PerSite" };
  const global = gw.wafPolicyId ? wafPolicies(t).find((p) => p.id === gw.wafPolicyId) : undefined;
  return global ? { policy: global, scope: "Global" } : undefined;
}

export function evaluateWaf(policy: WafPolicy, req: HttpRequest, clientIp: string, scope: "Global" | "PerSite" = "Global"): WafVerdict {
  const base = { policy: policy.name, scope, mode: policy.mode, blocked: false, detected: false, score: 0, log: [] as WafLogEntry[] };
  if ((policy.state ?? "Enabled") === "Disabled") return { ...base, summary: `WAF policy ${policy.name} is disabled, so requests aren't inspected.` };
  const prevent = policy.mode === "Prevention";
  const log: WafLogEntry[] = [];
  for (const r of [...policy.customRules].filter((x) => x.enabled !== false).sort((a, b) => a.priority - b.priority)) {
    if (!customRuleMatches(r, req, clientIp)) continue;
    if (r.action === "Allow") {
      log.push({ ruleId: r.name, group: "Custom", message: `Custom rule ${r.name} (priority ${r.priority}) allows the request; no further custom or managed rules run.`, action: "Allowed" });
      return { ...base, log, summary: `Custom rule ${r.name} allowed the request; managed rules were skipped.` };
    }
    if (r.action === "Block") {
      log.push({ ruleId: r.name, group: "Custom", message: `Custom rule ${r.name} (priority ${r.priority}) matched with action Block.`, action: prevent ? "Blocked" : "Detected" });
      return prevent
        ? { ...base, log, blocked: true, summary: `Custom rule ${r.name} blocked the request (Prevention mode): 403 Forbidden.` }
        : { ...base, log, detected: true, summary: `Custom rule ${r.name} would block the request, but ${policy.name} is in Detection mode, so it's only logged and passed to the backend.` };
    }
    log.push({ ruleId: r.name, group: "Custom", message: `Custom rule ${r.name} (priority ${r.priority}) matched with action Log; evaluation continues.`, action: "Log" });
  }
  const disabled = new Set((policy.disabledRules ?? []).map((x) => x.trim()));
  const targets = managedTargets(req, policy.exclusions ?? []);
  let score = 0;
  let last = -1;
  for (const rule of managedRulesFor(policy.ruleSet)) {
    if (disabled.has(rule.id)) continue;
    for (const tg of targets) {
      if (!rule.targets.includes(tg.kind)) continue;
      if (tg.kind === "header" && !(rule.headers ?? []).includes(tg.name.slice("REQUEST_HEADERS:".length).toLowerCase())) continue;
      const m = rule.test(tg.value);
      if (m === undefined) continue;
      score += SEVERITY_SCORE[rule.severity];
      log.push({ ruleId: rule.id, group: rule.group, message: rule.description, action: "Matched", data: `Matched Data: ${m} found within ${tg.name}: ${tg.value}` });
      last = log.length - 1;
      break;
    }
  }
  if (score >= WAF_ANOMALY_THRESHOLD) {
    log[last] = { ...log[last], action: prevent ? "Blocked" : "Detected" };
    log.push({ ruleId: WAF_MANDATORY_RULE, group: "BLOCKING-EVALUATION", message: `Mandatory rule. Cannot be disabled. Inbound Anomaly Score Exceeded (Total Score: ${score})`, action: prevent ? "Blocked" : "Detected" });
    const ids = log.filter((e) => e.group !== "Custom" && e.ruleId !== WAF_MANDATORY_RULE).map((e) => e.ruleId).join(", ");
    return prevent
      ? { ...base, log, score, blocked: true, summary: `Managed rules ${ids} matched (anomaly score ${score}, threshold ${WAF_ANOMALY_THRESHOLD}), so ${policy.name} blocked the request (Prevention mode): 403 Forbidden.` }
      : { ...base, log, score, detected: true, summary: `Managed rules ${ids} matched (anomaly score ${score}), but ${policy.name} is in Detection mode, so the request is logged and passed to the backend.` };
  }
  const note = score ? `Managed rules matched with anomaly score ${score}, below the threshold of ${WAF_ANOMALY_THRESHOLD}; the request passes.` : "No custom or managed rule blocks the request.";
  return { ...base, log, score, summary: note };
}

// ---- Validation ----

type Issue = { severity: "error" | "warning"; resource: string; message: string };

export function wafIssues(t: Topology): Issue[] {
  const out: Issue[] = [];
  const err = (resource: string, message: string) => out.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => out.push({ severity: "warning", resource, message });
  const pols = wafPolicies(t);
  const names = pols.map((p) => p.name.toLowerCase());
  pols.filter((p, i) => names.indexOf(p.name.toLowerCase()) !== i).forEach((p) => err(p.name, `Another WAF policy is already called ${p.name}.`));
  const gws = t.appGateways ?? [];
  for (const p of pols) {
    if (!WAF_RULE_SETS.includes(p.ruleSet)) err(p.name, `Rule set ${p.ruleSet} isn't one PacketWalk simulates (${WAF_RULE_SETS.join(", ")}).`);
    if (p.customRules.length > WAF_MAX_CUSTOM_RULES) err(p.name, `A WAF policy can have up to ${WAF_MAX_CUSTOM_RULES} custom rules.`);
    const rn = p.customRules.map((r) => r.name.toLowerCase());
    const prio = new Map<number, string>();
    for (const [i, r] of p.customRules.entries()) {
      const res = `${p.name}/${r.name || "(unnamed rule)"}`;
      if (!r.name.trim()) err(res, "Give the custom rule a name; it identifies the rule in the WAF log.");
      if (rn.indexOf(r.name.toLowerCase()) !== i) err(res, `Another custom rule is already called ${r.name}.`);
      if (!Number.isInteger(r.priority) || r.priority < 1 || r.priority > WAF_MAX_PRIORITY) err(res, `Custom rule priority must be a whole number from 1 to ${WAF_MAX_PRIORITY}.`);
      const other = prio.get(r.priority);
      if (other) err(res, `Custom rule ${other} already has priority ${r.priority}; priorities must be unique.`);
      prio.set(r.priority, r.name);
      if (!r.conditions.length) err(res, "A custom rule needs at least one match condition.");
      for (const c of r.conditions) {
        if (c.operator === "GeoMatch") err(res, "GeoMatch conditions aren't simulated yet.");
        if (c.operator !== "Any" && !c.values.some((v) => v !== "")) err(res, `The ${c.variable} ${c.operator} condition needs at least one match value.`);
        if (c.operator === "IPMatch") {
          if (c.variable !== "RemoteAddr") err(res, "IPMatch compares IP addresses, so use it with RemoteAddr.");
          for (const v of c.values) if (v && !isIpOrCidr(v)) err(res, `${v} isn't an IP address or CIDR range.`);
        }
        if (c.operator === "Regex") for (const v of c.values) { try { new RegExp(v); } catch { err(res, `${v} isn't a valid regular expression.`); } }
        if (["LessThan", "GreaterThan", "LessThanOrEqual", "GreaterThanOrEqual"].includes(c.operator)) for (const v of c.values) if (v && Number.isNaN(Number(v))) err(res, `${c.operator} needs a number, not ${v}.`);
        if (["RequestHeaders", "RequestCookies", "PostArgs"].includes(c.variable) && !(c.selector ?? "").trim()) warn(res, `The ${c.variable} condition has no selector, so it looks at all of them at once.`);
      }
    }
    for (const id of p.disabledRules ?? []) {
      // Learn (troubleshoot-waf-anomaly-scoring-rule-949110-blocks): "You can't disable a mandatory rule."
      if (id.trim() === WAF_MANDATORY_RULE) err(p.name, `Rule ${WAF_MANDATORY_RULE} is a mandatory rule and can't be disabled. Disable the rule that matched, or add an exclusion.`);
      else if (!/^\d{6}$/.test(id.trim())) err(p.name, `${id} isn't a managed rule id (six digits, like 942100).`);
      else if (!wafRuleGroup(p.ruleSet, id)) warn(p.name, `Rule ${id} isn't in any ${p.ruleSet} rule group, so disabling it changes nothing (and it can't be exported).`);
      else if (MANAGED_RULES.some((r) => r.id === id.trim()) && !MANAGED_RULES.find((r) => r.id === id.trim())!.sets.includes(p.ruleSet)) warn(p.name, `Rule ${id} isn't part of ${p.ruleSet}, so disabling it changes nothing.`);
    }
    for (const e of p.exclusions ?? []) if (e.operator !== "EqualsAny" && !e.selector.trim()) err(p.name, `The ${e.variable} exclusion needs a selector (or use the EqualsAny operator).`);
    const used = gws.some((g) => g.wafPolicyId === p.id || g.listeners.some((l) => l.wafPolicyId === p.id));
    // Learn (policy-overview): "it must be associated to an application gateway to take effect".
    if (!used) warn(p.name, "This WAF policy isn't associated with an application gateway or listener, so it has no effect.");
  }
  for (const gw of gws) {
    const waf = gw.sku === "WAF_v2";
    const refs = [gw.wafPolicyId, ...gw.listeners.map((l) => l.wafPolicyId)].filter((x): x is string => !!x);
    // Learn (policy-overview): "WAF policy associations are only supported for the Application Gateway WAF_v2 SKU."
    if (!waf && refs.length) err(gw.name, "WAF policy associations are only supported for the Application Gateway WAF_v2 SKU. Change the tier to WAF V2 or remove the policy.");
    if (gw.wafPolicyId && !pols.some((p) => p.id === gw.wafPolicyId)) err(gw.name, "The gateway's WAF policy doesn't exist.");
    for (const l of gw.listeners) if (l.wafPolicyId && !pols.some((p) => p.id === l.wafPolicyId)) err(`${gw.name}/${l.name}`, "The listener's WAF policy doesn't exist.");
    // Learn (ag-overview): "To use a web application firewall on Application Gateway, you must create a WAF policy."
    if (waf) {
      const bare = gw.listeners.filter((l) => !gw.wafPolicyId && !l.wafPolicyId);
      if (bare.length) warn(gw.name, `WAF_v2 gateway without a WAF policy for ${bare.map((l) => l.name).join(", ")}: those requests aren't inspected. Associate a WAF policy with the gateway.`);
    }
  }
  return out;
}

/** The gateways and listeners a policy is associated with, for the policy blade. */
export function wafAssociations(t: Topology, policyId: string): { gw: AppGateway; listener?: AgwListener }[] {
  const out: { gw: AppGateway; listener?: AgwListener }[] = [];
  for (const gw of t.appGateways ?? []) {
    if (gw.wafPolicyId === policyId) out.push({ gw });
    for (const l of gw.listeners) if (l.wafPolicyId === policyId) out.push({ gw, listener: l });
  }
  return out;
}

// ---- ARM / azurerm names (Application Gateway slice 5: WAF policies in IaC) ----
// Learn (azure/templates/microsoft.network/applicationgatewaywebapplicationfirewallpolicies):
// managedRules.managedRuleSets[] { ruleSetType, ruleSetVersion, ruleGroupOverrides[] { ruleGroupName,
// rules[] { ruleId, state } } }. Learn (ag/upgrade-ruleset-version): DRS is ruleSetType
// "Microsoft_DefaultRuleSet" with version "2.2" (or "2.1"); CRS is ruleSetType "OWASP" ("3.2").

export const WAF_ARM_RULE_SET: Record<WafRuleSet, { type: string; version: string }> = {
  "DRS 2.2": { type: "Microsoft_DefaultRuleSet", version: "2.2" },
  "DRS 2.1": { type: "Microsoft_DefaultRuleSet", version: "2.1" },
  "CRS 3.2": { type: "OWASP", version: "3.2" },
};

/** The simulated rule set for an ARM ruleSetType + ruleSetVersion, or undefined if it isn't simulated. */
export function ruleSetFromArm(type: string, version: string): WafRuleSet | undefined {
  return WAF_RULE_SETS.find((s) => WAF_ARM_RULE_SET[s].type.toLowerCase() === type.toLowerCase() && WAF_ARM_RULE_SET[s].version === version.trim());
}

/**
 * The rule group a managed rule id belongs to, as ruleGroupOverrides names it. Learn
 * (ag/application-gateway-crs-rulegroups-rules): DRS 2.x groups are General (200xxx), METHOD-ENFORCEMENT (911),
 * PROTOCOL-ENFORCEMENT (920), PROTOCOL-ATTACK (921), LFI (930), RFI (931), RCE (932), PHP (933), NodeJS (934),
 * XSS (941), SQLI (942), SESSION-FIXATION (943), SESSION-JAVA (944) and the MS-ThreatIntel groups (99001 CVEs,
 * 99005 WebShells, 99030 AppSec, 99031 SQLI, 99032 XSS on DRS 2.2 only). CRS 3.2 groups are
 * REQUEST-<nnn>-<NAME> (913 SCANNER-DETECTION is CRS only), General and Known-CVEs (800xxx).
 */
export function wafRuleGroup(set: WafRuleSet, ruleId: string): string | undefined {
  const id = ruleId.trim();
  if (!/^\d{6}$/.test(id)) return undefined;
  const p3 = id.slice(0, 3);
  if (p3 === "200") return "General";
  if (set === "CRS 3.2") {
    if (p3 === "800") return "Known-CVEs";
    const crs: Record<string, string> = {
      "911": "METHOD-ENFORCEMENT", "913": "SCANNER-DETECTION", "920": "PROTOCOL-ENFORCEMENT", "921": "PROTOCOL-ATTACK",
      "930": "APPLICATION-ATTACK-LFI", "931": "APPLICATION-ATTACK-RFI", "932": "APPLICATION-ATTACK-RCE", "933": "APPLICATION-ATTACK-PHP",
      "941": "APPLICATION-ATTACK-XSS", "942": "APPLICATION-ATTACK-SQLI", "943": "APPLICATION-ATTACK-SESSION-FIXATION", "944": "APPLICATION-ATTACK-JAVA",
    };
    return crs[p3] ? `REQUEST-${p3}-${crs[p3]}` : undefined;
  }
  const intel: Record<string, string> = { "99001": "MS-ThreatIntel-CVEs", "99005": "MS-ThreatIntel-WebShells", "99030": "MS-ThreatIntel-AppSec", "99031": "MS-ThreatIntel-SQLI", ...(set === "DRS 2.2" ? { "99032": "MS-ThreatIntel-XSS" } : {}) };
  if (intel[id.slice(0, 5)]) return intel[id.slice(0, 5)];
  const drs: Record<string, string> = {
    "911": "METHOD-ENFORCEMENT", "920": "PROTOCOL-ENFORCEMENT", "921": "PROTOCOL-ATTACK", "930": "LFI", "931": "RFI", "932": "RCE",
    "933": "PHP", "934": "NodeJS", "941": "XSS", "942": "SQLI", "943": "SESSION-FIXATION", "944": "SESSION-JAVA",
  };
  return drs[p3];
}

/** A policy's disabled rules grouped the way ruleGroupOverrides wants them; ids with no known group are left out. */
export function wafRuleGroupOverrides(p: WafPolicy): { group: string; ruleIds: string[] }[] {
  const out = new Map<string, string[]>();
  for (const id of [...new Set((p.disabledRules ?? []).map((x) => x.trim()))]) {
    const g = wafRuleGroup(p.ruleSet, id);
    if (!g || id === WAF_MANDATORY_RULE) continue;
    out.set(g, [...(out.get(g) ?? []), id]);
  }
  return [...out].map(([group, ruleIds]) => ({ group, ruleIds }));
}

/**
 * Lab marks for one request a WAF inspected: `waf-uri:<outcome>:<src>:<dst><path>` and, for each managed rule
 * that matched, `waf-match:<rule id>:<target>:<outcome>:<src>:<dst>` (target like ARGS:q), where outcome is
 * blocked, detected or passed. Labs use them to tell an attack on one field from a false positive on another.
 */
export function wafTestMarks(verdict: WafVerdict | undefined, path: string | undefined, src: string, dst: string): string[] {
  if (!verdict) return [];
  const outcome = verdict.blocked ? "blocked" : verdict.detected ? "detected" : "passed";
  const marks = [`waf-uri:${outcome}:${src}:${dst}${path ?? "/"}`];
  for (const e of verdict.log) {
    const target = e.data && /found within (\S+?): /.exec(e.data)?.[1];
    if (target) marks.push(`waf-match:${e.ruleId}:${target}:${outcome}:${src}:${dst}`);
  }
  return marks;
}
