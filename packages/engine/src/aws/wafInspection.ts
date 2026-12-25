// What a web ACL does with a request: its rules in order of priority, and the part of AWS's managed rule groups that PacketWalk simulates.
// Pages without a full address are in https://docs.aws.amazon.com/waf/latest/developerguide/
import { ATTACKS, cookies, decode, parseArgs, splitUri, type WebRequest } from "../shared/http";
import { cidrContains } from "../shared/ip";
import type { AwsTopology, ManagedRuleGroupName, WafAction, WafComponent, WafScope, WafStatement, WafTransformation, WebAcl } from "./topology";

/** "For Application Load Balancer, by default, AWS WAF can inspect the first 8 KB" of the body. "For CloudFront [...] by default, AWS WAF can inspect the first 16 KB" (waf-oversize-request-components.html). Raising that isn't simulated. */
export const WAF_BODY_LIMITS: Record<WafScope, number> = { regional: 8192, cloudfront: 16_384 };
const bytes = (s: string): number => new TextEncoder().encode(s).length;
const firstBytes = (s: string, n: number): string => new TextDecoder().decode(new TextEncoder().encode(s).slice(0, n));

/** What a browser sends when nothing else is said. An empty User-Agent means none at all, as with `curl -A ""`. */
export function browserRequest(host: string, uri: string, more: Partial<WebRequest> = {}): WebRequest {
  const { "user-agent": agent, ...headers } = { host, "user-agent": "Mozilla/5.0", accept: "*/*", ...more.headers };
  return { method: "GET", uri, ...more, headers: { ...headers, ...(agent ? { "user-agent": agent } : {}) } };
}

const raw = (s: string) => s;

/**
 * The values a component has, exactly as the client sent them: "If you don't use a text transformation with this option, AWS WAF doesn't normalize the URI and inspects it exactly as it receives it". None at all when the request doesn't have it, and then "AWS WAF
 * evaluates the request as not matching the rule criteria". Names of headers and query parameters aren't case-sensitive, and of a parameter that's there twice it "inspects all the values for a match, using OR logic" (waf-rule-statement-fields-list.html).
 * The body is read up to the limit: `Continue`, the oversize handling PacketWalk always uses, inspects "the request component contents that are within the size limits" (waf-oversize-request-components.html).
 */
function valuesOf(c: WafComponent, r: WebRequest, limit: number): string[] {
  const { path, query } = splitUri(r.uri.split("#")[0]);
  switch (c.type) {
    case "uri-path": return [path];
    case "query-string": return query ? [query] : [];
    case "method": return [r.method];
    case "body": return r.body ? [firstBytes(r.body, limit)] : [];
    case "all-query-arguments": return parseArgs(query, raw).map((a) => a.value);
    case "single-query-argument": return parseArgs(query, raw).filter((a) => a.name.toLowerCase() === c.name.toLowerCase()).map((a) => a.value);
    case "single-header": return Object.entries(r.headers).filter(([h]) => h.trim().toLowerCase() === c.name.trim().toLowerCase()).map(([, v]) => v);
  }
}

/** waf-rule-statement-transformation.html. LOWERCASE "converts uppercase letters (A-Z) to lowercase (a-z)"; COMPRESS_WHITE_SPACE makes tabs, line ends and non-breaking spaces a space, and several spaces one. The page doesn't say what URL_DECODE does with a +: here it's a space, as in a form. */
const TRANSFORM: Record<WafTransformation, (s: string) => string> = {
  URL_DECODE: decode,
  COMPRESS_WHITE_SPACE: (s) => s.replace(/[\f\t\n\r\v\u00a0]/g, " ").replace(/ {2,}/g, " "),
  LOWERCASE: (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()),
};

/** "For alphabetic characters A-Z and a-z, the value is case sensitive". CONTAINS_WORD needs a character other than a letter, digit or underscore, or nothing, on both sides: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-properties-wafv2-webacl-bytematchstatement.html */
function stringMatches(s: Extract<WafStatement, { type: "string" }>, value: string): boolean {
  switch (s.match) {
    case "EXACTLY": return value === s.search;
    case "STARTS_WITH": return value.startsWith(s.search);
    case "ENDS_WITH": return value.endsWith(s.search);
    case "CONTAINS": return value.includes(s.search);
    case "CONTAINS_WORD": return new RegExp(`(?<![A-Za-z0-9_])${s.search}(?![A-Za-z0-9_])`).test(value);
  }
}

/** An IP set statement uses "the IP address from the web request origin" (waf-rule-statement-type-ipset-match.html); a forwarded header instead isn't simulated. */
export function statementMatches(t: AwsTopology, s: WafStatement, r: WebRequest, clientIp: string, limit: number = WAF_BODY_LIMITS.regional): boolean {
  const hit = s.type === "ip-set" ? !!t.ipSets.find((x) => x.id === s.ipSetId)?.addresses.some((c) => cidrContains(c, clientIp))
    : valuesOf(s.component, r, limit).map((v) => s.transformations.reduce((x, f) => TRANSFORM[f](x), v)).some((v) => (s.type === "string" ? stringMatches(s, v) : (s.type === "sql-injection" ? ATTACKS.sqlInjection : ATTACKS.crossSiteScripting).test(v)));
  return hit !== !!s.negated;
}

// -- Managed rule groups

export interface ManagedRule { name: string; about: string; /** `limit`: how much of the body it can read. */ matches: (r: WebRequest, limit: number) => boolean }

const path = (r: WebRequest) => decode(splitUri(r.uri).path);
const query = (r: WebRequest) => splitUri(r.uri.split("#")[0]).query;
const args = (r: WebRequest) => parseArgs(query(r)).map((a) => a.value);
/** What's within the limit, both as sent and decoded, because a form's fields are encoded. */
const body = (r: WebRequest, limit: number) => { const b = firstBytes(r.body ?? "", limit); return [b, decode(b)]; };
const cookieValues = (r: WebRequest) => cookies(r).map((c) => decode(c.value));
const any = (values: string[], pattern: RegExp) => values.some((v) => pattern.test(v));

const RFI = /\b(?:https?|ftps?|file):\/\/\d{1,3}(?:\.\d{1,3}){3}/i;
/** The instance metadata service's address: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/retrieve-iid.html */
const METADATA = /169\.254\.169\.254/;
const UNSAFE_EXTENSION = /\.(?:log|ini)$/i;

/**
 * Some rules of two AWS managed rule groups. Names, what each inspects, the size limits and the capacity: aws-managed-rule-groups-baseline.html and aws-managed-rule-groups-use-case.html. Every rule here has the action Block there.
 * "To protect the intellectual property of the rule group providers, you can't view all of the details for the individual rules within a rule group" (waf-managed-rule-groups.html), so these know the examples on those pages and the classic attacks in shared/http.ts. The pages don't give the order of the rules or their transformations either: here it's the order of the page, on decoded text.
 */
export const MANAGED_RULE_GROUPS: Record<ManagedRuleGroupName, { label: string; wcus: number; rules: ManagedRule[] }> = {
  AWSManagedRulesCommonRuleSet: { label: "Core rule set", wcus: 700, rules: [
    { name: "NoUserAgent_HEADER", about: "No User-Agent header", matches: (r) => !r.headers["user-agent"] },
    { name: "UserAgent_BadBots_HEADER", about: "A bad bot's User-Agent, such as nessus or nmap", matches: (r) => /nessus|nmap/i.test(r.headers["user-agent"] ?? "") },
    { name: "SizeRestrictions_QUERYSTRING", about: "A query string over 2,048 bytes", matches: (r) => bytes(query(r)) > 2048 },
    { name: "SizeRestrictions_Cookie_HEADER", about: "Cookies over 10,240 bytes", matches: (r) => bytes(r.headers.cookie ?? "") > 10_240 },
    { name: "SizeRestrictions_BODY", about: "A body over 8 KB (8,192 bytes)", matches: (r) => bytes(r.body ?? "") > 8192 },
    { name: "SizeRestrictions_URIPATH", about: "A path over 1,024 bytes", matches: (r) => bytes(splitUri(r.uri).path) > 1024 },
    { name: "EC2MetaDataSSRF_QUERYARGUMENTS", about: "An attempt to get at EC2 metadata, in a query argument", matches: (r) => any(args(r), METADATA) },
    { name: "GenericLFI_QUERYARGUMENTS", about: "Path traversal such as ../../ in a query argument", matches: (r) => any(args(r), ATTACKS.pathTraversal) },
    { name: "GenericLFI_URIPATH", about: "Path traversal such as ../../ in the path", matches: (r) => ATTACKS.pathTraversal.test(path(r)) },
    { name: "GenericLFI_BODY", about: "Path traversal such as ../../ in the body", matches: (r, n) => any(body(r, n).concat(parseArgs(r.body ?? "").map((a) => a.value)), ATTACKS.pathTraversal) },
    { name: "RestrictedExtensions_URIPATH", about: "A path to an unsafe system file, such as .log or .ini", matches: (r) => UNSAFE_EXTENSION.test(path(r)) },
    { name: "RestrictedExtensions_QUERYARGUMENTS", about: "A query argument with such a file", matches: (r) => any(args(r), UNSAFE_EXTENSION) },
    { name: "GenericRFI_QUERYARGUMENTS", about: "A URL with an IPv4 address in a query argument", matches: (r) => any(args(r), RFI) },
    { name: "GenericRFI_BODY", about: "A URL with an IPv4 address in the body", matches: (r, n) => any(body(r, n), RFI) },
    { name: "CrossSiteScripting_COOKIE", about: "Cross-site scripting in a cookie", matches: (r) => any(cookieValues(r), ATTACKS.crossSiteScripting) },
    { name: "CrossSiteScripting_QUERYARGUMENTS", about: "Cross-site scripting in a query argument, such as <script>alert(\"hello\")</script>", matches: (r) => any(args(r), ATTACKS.crossSiteScripting) },
    { name: "CrossSiteScripting_BODY", about: "Cross-site scripting in the body", matches: (r, n) => any(body(r, n), ATTACKS.crossSiteScripting) },
    { name: "CrossSiteScripting_URIPATH", about: "Cross-site scripting in the path", matches: (r) => ATTACKS.crossSiteScripting.test(path(r)) },
  ] },
  AWSManagedRulesSQLiRuleSet: { label: "SQL database", wcus: 200, rules: [
    { name: "SQLi_QUERYARGUMENTS", about: "SQL injection in a query argument", matches: (r) => any(args(r), ATTACKS.sqlInjection) },
    { name: "SQLi_BODY", about: "SQL injection in the body", matches: (r, n) => any(body(r, n), ATTACKS.sqlInjection) },
    { name: "SQLi_COOKIE", about: "SQL injection in a cookie", matches: (r) => any(cookieValues(r), ATTACKS.sqlInjection) },
    { name: "SQLi_URIPATH", about: "SQL injection in the path", matches: (r) => ATTACKS.sqlInjection.test(path(r)) },
  ] },
};

// -- The web ACL

/** A rule that matched. `inGroup` is the managed rule group's own rule. */
export interface WafMatch { rule: string; inGroup?: string }
export interface WafVerdict {
  webAcl: WebAcl;
  action: "allow" | "block";
  /** What decided. Absent: no rule did, so the default action. */
  by?: WafMatch;
  /** Rules that matched and only counted, in the order they ran. */
  counted: WafMatch[];
  /** In a sentence or two. */
  why: string;
}

const matchText = (m: WafMatch) => (m.inGroup ? `${m.inGroup} in ${m.rule}` : m.rule);

/**
 * "It evaluates the rules from the lowest numeric priority setting on up until it either finds a match that terminates the evaluation or exhausts all of the rules" (web-acl-processing-order.html). "Allow and Block actions stop all other processing", Count goes on, and "if the rule
 * evaluation doesn't result in any terminating action, then AWS WAF applies the protection pack (web ACL) default action" (web-acl-rule-actions.html). That holds inside a rule group too. An override of a rule's action is "handled exactly as if the configured rule's action were the
 * override setting"; one of the whole group to Count leaves the group's evaluation as it is, up to its first terminating match, and then "the result of the rule group evaluation is only a Count action" (web-acl-rule-group-override-options.html).
 */
export function inspectRequest(t: AwsTopology, webAcl: WebAcl, r: WebRequest, clientIp: string): WafVerdict {
  const counted: WafMatch[] = [];
  const limit = WAF_BODY_LIMITS[webAcl.scope ?? "regional"];
  const done = (action: "allow" | "block", by?: WafMatch): WafVerdict => {
    const count = counted.length ? ` Counted on the way: ${counted.map(matchText).join(", ")}.` : "";
    const cause = by ? `Rule ${matchText(by)} ${action === "block" ? "blocks" : "allows"} it` : `No rule blocks or allows it, and the default action is ${action === "block" ? "Block" : "Allow"}`;
    return { webAcl, action, ...(by ? { by } : {}), counted, why: `AWS WAF, with the web ACL ${webAcl.name}: ${cause}.${count}` };
  };
  for (const rule of [...webAcl.rules].sort((a, b) => a.priority - b.priority)) {
    if (rule.type === "own") {
      if (!rule.statements.every((s) => statementMatches(t, s, r, clientIp, limit))) continue;
      if (rule.action !== "count") return done(rule.action, { rule: rule.name });
      counted.push({ rule: rule.name });
      continue;
    }
    for (const own of MANAGED_RULE_GROUPS[rule.group].rules) {
      if (!own.matches(r, limit)) continue;
      const action: WafAction = rule.ruleActions[own.name] ?? "block";
      const match = { rule: rule.name, inGroup: own.name };
      if (action !== "count" && !rule.overrideToCount) return done(action, match);
      counted.push(match);
      if (action !== "count") break;
    }
  }
  return done(webAcl.defaultAction);
}
