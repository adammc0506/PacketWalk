// AWS WAF: making and changing web ACLs, their rules and IP sets, and associating them with load balancers. A distribution's web ACL is a setting of the distribution: see `setDistributionWebAcl` in cloudfront.ts. What a web ACL does with a request is in wafInspection.ts.
// Pages without a full address are in https://docs.aws.amazon.com/waf/latest/developerguide/, and those that start with API_ in https://docs.aws.amazon.com/waf/latest/APIReference/
// Codes are the API's own (API_CreateWebACL.html, API_CreateIPSet.html, API_DeleteWebACL.html, API_AssociateWebACL.html). It has few, so most mistakes share WAFInvalidParameterException, with our own wording.
import { setDistributionWebAcl } from "./cloudfront";
import { nameTag, noLoadBalancer, noWafItem, QUOTAS, replace } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { isNetwork } from "./loadBalancers";
import type { AwsTopology, Distribution, IpSet, LoadBalancer, ManagedRuleGroupName, WafAction, WafComponent, WafManagedRule, WafRule, WafScope, WafStatement, WafStringMatch, WafTransformation, WebAcl } from "./topology";
import { labelOf } from "./topology";
import { MANAGED_RULE_GROUPS } from "./wafInspection";

export const WAF_TRANSFORMATIONS: WafTransformation[] = ["URL_DECODE", "COMPRESS_WHITE_SPACE", "LOWERCASE"];
export const WAF_STRING_MATCHES: WafStringMatch[] = ["EXACTLY", "STARTS_WITH", "ENDS_WITH", "CONTAINS", "CONTAINS_WORD"];
export const WAF_ACTIONS: WafAction[] = ["allow", "block", "count"];
export const WAF_COMPONENTS: WafComponent["type"][] = ["uri-path", "query-string", "all-query-arguments", "single-query-argument", "single-header", "method", "body"];

const invalid = (message: string): AwsError => refuse("WAFInvalidParameterException", message).error;
const tooMany = (message: string): AwsError => refuse("WAFLimitsExceededException", message).error;
const duplicate = (message: string): AwsError => refuse("WAFDuplicateItemException", message).error;

/** "Length Constraints: Minimum length of 1. Maximum length of 128. Pattern: ^[\w\-]+$" (Name in API_CreateWebACL.html, and the same in API_CreateIPSet.html and API_Rule.html). */
const nameProblem = (what: string, name: string): AwsError | null => (/^[A-Za-z0-9_-]{1,128}$/.test(name) ? null : invalid(`${what} needs a name of 1 to 128 letters, digits, hyphens and underscores.`));

/** A UUID, as in "my-webacl-name|1234a1a-a1b1-12a1-abcd-a123b123456|REGIONAL": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-wafv2-webacl.html */
const newUuid = (): string => [8, 4, 4, 4, 12].map((n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("")).join("-");

// -- Scopes

/**
 * "Specifies whether this is for an Amazon CloudFront distribution or for a regional application. [...] For CLOUDFRONT, you must create your WAFv2 resources in the US East (N. Virginia) Region, us-east-1": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-wafv2-webacl.html
 * So the two kinds are in two Regions, which each have their own quotas (limits.html), and here their own names.
 */
export const scopeOf = (x: { scope?: WafScope }): WafScope => x.scope ?? "regional";
export const CLOUDFRONT_WAF_REGION = "us-east-1";
/** Regional ones have no `scope`, like those in saves from before there were two. */
const scoped = (scope: WafScope = "regional") => (scope === "cloudfront" ? { scope } : {});
const alike = <T extends { scope?: WafScope }>(list: T[], x: { scope?: WafScope }): T[] => list.filter((y) => scopeOf(y) === scopeOf(x));

// -- IP sets

const statementsOf = (a: WebAcl): WafStatement[] => a.rules.flatMap((r) => (r.type === "own" ? r.statements : []));
export const webAclsUsing = (t: AwsTopology, ipSetId: string): WebAcl[] => t.webAcls.filter((a) => statementsOf(a).some((s) => s.type === "ip-set" && s.ipSetId === ipSetId));

/** "All addresses must be specified using Classless Inter-Domain Routing (CIDR) notation. AWS WAF supports all IPv4 and IPv6 CIDR ranges except for /0", and there may be none (API_CreateIPSet.html). */
function addressesProblem(addresses: string[]): AwsError | null {
  if (addresses.length > QUOTAS.addressesPerIpSet) return tooMany(`An IP set holds up to ${QUOTAS.addressesPerIpSet} addresses.`);
  for (const a of addresses) {
    if (a.includes(":")) return invalid(`'${a}': IPv6 isn't simulated.`);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(a);
    if (!m || m.slice(1, 5).some((o) => Number(o) > 255) || Number(m[5] ?? 32) > 32) return invalid(`'${a}' isn't an IPv4 address block.`);
    if (m[5] === undefined) return invalid(`'${a}' needs CIDR notation. For one address that's ${a}/32.`);
    if (Number(m[5]) === 0) return invalid(`'${a}': AWS WAF supports every CIDR range except /0.`);
  }
  return null;
}
const tidy = (addresses: string[]) => [...new Set(addresses.map((a) => a.trim()).filter(Boolean))];

export function createIpSet(t: AwsTopology, input: { name: string; addresses: string[]; tag?: string; scope?: WafScope }): Result {
  const s: IpSet = { id: newUuid(), tags: nameTag(input.tag), name: input.name.trim(), ...scoped(input.scope), addresses: tidy(input.addresses) };
  if (alike(t.ipSets, s).length >= QUOTAS.ipSetsPerRegion) return { error: tooMany(`You've reached the default quota of ${QUOTAS.ipSetsPerRegion} IP sets per Region.`) };
  const problem = nameProblem("An IP set", s.name) ?? (alike(t.ipSets, s).some((x) => x.name === s.name) ? duplicate(`There's already an IP set called ${s.name}.`) : null) ?? addressesProblem(s.addresses);
  return problem ? { error: problem } : { topology: { ...t, ipSets: [...t.ipSets, s] }, id: s.id };
}

/** "When you update the referenced set, AWS WAF automatically updates all rules that reference it" (waf-rule-statement-type-ipset-match.html). */
export function setIpSetAddresses(t: AwsTopology, id: string, addresses: string[]): Result {
  if (!t.ipSets.some((s) => s.id === id)) return noWafItem("IP set", id);
  const list = tidy(addresses);
  const problem = addressesProblem(list);
  return problem ? { error: problem } : { topology: { ...t, ipSets: replace(t.ipSets, id, { addresses: list }) } };
}

/** "AWS WAF checks to see if the entity is currently being used in a protection pack (web ACL)" (waf-ip-set-managing.html). WAFAssociatedItemException: "your resource is being used by another resource". */
export function deleteIpSet(t: AwsTopology, id: string): Result {
  if (!t.ipSets.some((s) => s.id === id)) return noWafItem("IP set", id);
  const users = webAclsUsing(t, id);
  if (users.length) return refuse("WAFAssociatedItemException", `AWS WAF couldn't perform the operation because your resource is being used by another resource: ${users.map((a) => a.name).join(", ")}.`);
  return { topology: { ...t, ipSets: t.ipSets.filter((s) => s.id !== id) } };
}

// -- Capacity

/** "Exactly matches string – 2, Starts with string – 2, Ends with string – 2, Contains string – 10, Contains word – 10" (waf-rule-statement-type-string-match.html). */
const STRING_WCUS: Record<WafStringMatch, number> = { EXACTLY: 2, STARTS_WITH: 2, ENDS_WITH: 2, CONTAINS: 10, CONTAINS_WORD: 10 };

/**
 * IP set match: 1. SQL injection: 20 with the sensitivity level Low, the default and the only one simulated (waf-rule-statement-type-sqli-match.html). Cross-site scripting: 40 (waf-rule-statement-type-xss-match.html).
 * "If you use the request component All query parameters, add 10 WCUs. [...] For each Text transformation that you apply, add 10 WCUs" (waf-rule-statements-match.html). A NOT or AND statement's "depends on the nested statements"
 * (waf-rule-statement-type-not.html and -and.html), so here it adds nothing.
 */
export function statementWcus(s: WafStatement): number {
  if (s.type === "ip-set") return 1;
  const base = s.type === "string" ? STRING_WCUS[s.match] : s.type === "sql-injection" ? 20 : 40;
  return base + (s.component.type === "all-query-arguments" ? 10 : 0) + 10 * s.transformations.length;
}
/** "A rule group uses its capacity setting in a protection pack (web ACL)" (aws-waf-capacity-units.html). */
export const ruleWcus = (r: WafRule): number => (r.type === "managed" ? MANAGED_RULE_GROUPS[r.group].wcus : r.statements.reduce((n, s) => n + statementWcus(s), 0));
/** The sum. On AWS it's "equal to or less than" that, because AWS WAF can count a transformation that rules share once (aws-waf-capacity-units.html). */
export const webAclWcus = (a: Pick<WebAcl, "rules">): number => a.rules.reduce((n, r) => n + ruleWcus(r), 0);

// -- Web ACLs and rules

function componentProblem(c: WafComponent): AwsError | null {
  if (!WAF_COMPONENTS.includes(c.type)) return invalid("Choose the part of the request to inspect.");
  if (!("name" in c)) return null;
  if (!c.name.trim()) return invalid(`Name the ${c.type === "single-header" ? "header" : "query parameter"} to inspect.`);
  // "The maximum length for the name of the argument is 30 characters" (waf-rule-statement-fields-list.html).
  return c.type === "single-query-argument" && c.name.trim().length > 30 ? invalid("The name of a query parameter can have up to 30 characters.") : null;
}

function statementProblem(t: AwsTopology, a: Pick<WebAcl, "scope">, s: WafStatement): AwsError | null {
  if (s.type === "ip-set") {
    const set = t.ipSets.find((x) => x.id === s.ipSetId);
    if (!set) return s.ipSetId ? noWafItem("IP set", s.ipSetId).error : invalid("Choose an IP set. If there is none yet, create one first.");
    // "You can use regional IP sets only in protection packs (web ACLs) that protect regional resources. To use an IP set in protection packs (web ACLs) that protect Amazon CloudFront distributions, you must use Global (CloudFront)" (waf-ip-set-managing.html).
    return scopeOf(set) === scopeOf(a) ? null : invalid(scopeOf(a) === "cloudfront" ? `The IP set ${set.name} is regional. A web ACL for CloudFront needs one for Global (CloudFront).` : `The IP set ${set.name} is for Global (CloudFront). A regional web ACL needs a regional one.`);
  }
  if (s.transformations.length > QUOTAS.transformationsPerStatement) return tooMany(`A statement can have up to ${QUOTAS.transformationsPerStatement} text transformations.`);
  if (s.type === "string") {
    if (!s.search) return invalid("Give the string to match.");
    // "The maximum length of the value is 200 bytes", and for CONTAINS_WORD it "must contain only alphanumeric characters or underscore": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-properties-wafv2-webacl-bytematchstatement.html
    if (s.search.length > QUOTAS.charactersPerStringMatch) return tooMany(`The string to match can have up to ${QUOTAS.charactersPerStringMatch} characters.`);
    if (s.match === "CONTAINS_WORD" && !/^\w+$/.test(s.search)) return invalid("A word to match has only letters, digits and underscores.");
  }
  return componentProblem(s.component);
}

/** `others` are the web ACL's other rules. */
function ruleProblem(t: AwsTopology, a: Pick<WebAcl, "scope">, r: WafRule, others: WafRule[]): AwsError | null {
  const named = nameProblem("A rule", r.name);
  if (named) return named;
  // The docs don't say what a second rule with the same name leads to. Here names tell rules apart.
  if (others.some((x) => x.name === r.name)) return invalid(`The web ACL already has a rule called ${r.name}.`);
  // "The priorities don't need to be consecutive, but they must all be different", with a minimum of 0 (API_Rule.html).
  if (!Number.isInteger(r.priority) || r.priority < 0) return invalid("A priority is a whole number from 0.");
  const taken = others.find((x) => x.priority === r.priority);
  if (taken) return invalid(`Rule ${taken.name} already has priority ${r.priority}. Each rule needs its own.`);
  if (r.type === "managed") {
    const group = MANAGED_RULE_GROUPS[r.group];
    if (!group) return invalid(`PacketWalk doesn't simulate the managed rule group ${r.group}.`);
    const unknown = Object.keys(r.ruleActions).find((n) => !group.rules.some((x) => x.name === n));
    return unknown ? invalid(`${r.group} has no rule ${unknown} in PacketWalk.`) : null;
  }
  if (!r.statements.length) return invalid("A rule needs at least one statement.");
  return r.statements.map((s) => statementProblem(t, a, s)).find((p) => p) ?? null;
}

function capacityProblem(a: Pick<WebAcl, "rules">): AwsError | null {
  const references = a.rules.flatMap((r) => (r.type === "own" ? r.statements.filter((s) => s.type === "ip-set") : [])).length;
  if (references > QUOTAS.referenceStatementsPerWebAcl) return tooMany(`A web ACL can have up to ${QUOTAS.referenceStatementsPerWebAcl} statements that name an IP set.`);
  const wcus = webAclWcus(a);
  return wcus > QUOTAS.wcusPerWebAcl ? tooMany(`These rules take ${wcus} web ACL capacity units (WCUs). A web ACL can have up to ${QUOTAS.wcusPerWebAcl}.`) : null;
}

const byId = (t: AwsTopology, id: string) => t.webAcls.find((a) => a.id === id);
export const distributionsWithWebAcl = (t: AwsTopology, id: string): Distribution[] => t.distributions.filter((d) => d.webAclId === id);
export const balancersWithWebAcl = (t: AwsTopology, id: string): LoadBalancer[] => t.loadBalancers.filter((l) => l.webAclId === id);

/** The default action has to be there, and is Allow or Block (web-acl-default-action.html). */
export function createWebAcl(t: AwsTopology, input: { name: string; defaultAction: WebAcl["defaultAction"]; tag?: string; scope?: WafScope; loadBalancerIds?: string[]; distributionIds?: string[] }): Result {
  const a: WebAcl = { id: newUuid(), tags: nameTag(input.tag), name: input.name.trim(), ...scoped(input.scope), defaultAction: input.defaultAction, rules: [] };
  if (alike(t.webAcls, a).length >= QUOTAS.webAclsPerRegion) return { error: tooMany(`You've reached the default quota of ${QUOTAS.webAclsPerRegion} web ACLs per Region.`) };
  const problem = nameProblem("A web ACL", a.name) ?? (alike(t.webAcls, a).some((x) => x.name === a.name) ? duplicate(`There's already a web ACL called ${a.name}.`) : null);
  if (problem) return { error: problem };
  let topology: AwsTopology = { ...t, webAcls: [...t.webAcls, a] };
  for (const id of input.loadBalancerIds ?? []) {
    const r = associateWebAcl(topology, a.id, id);
    if (r.error) return r;
    topology = r.topology;
  }
  for (const id of input.distributionIds ?? []) {
    const r = setDistributionWebAcl(topology, id, a.id);
    if (r.error) return r;
    topology = r.topology;
  }
  return { topology, id: a.id };
}

export const setWebAclDefaultAction = (t: AwsTopology, id: string, defaultAction: WebAcl["defaultAction"]): Result => (byId(t, id) ? { topology: { ...t, webAcls: replace(t.webAcls, id, { defaultAction }) } } : noWafItem("web ACL", id));

/** Add a rule, or replace the one called `name`. */
export function saveWebAclRule(t: AwsTopology, id: string, rule: WafRule, name?: string): Result {
  const a = byId(t, id);
  if (!a) return noWafItem("web ACL", id);
  if (name !== undefined && !a.rules.some((r) => r.name === name)) return noWafItem("rule", name);
  const others = a.rules.filter((r) => r.name !== name);
  const clean: WafRule = rule.type === "managed" ? { ...rule, name: rule.name.trim() } : { ...rule, name: rule.name.trim(), statements: rule.statements.map((s) => ("component" in s && "name" in s.component ? { ...s, component: { ...s.component, name: s.component.name.trim() } } : s)) };
  const rules = [...others, clean].sort((x, y) => x.priority - y.priority);
  const problem = ruleProblem(t, a, clean, others) ?? capacityProblem({ rules });
  return problem ? { error: problem } : { topology: { ...t, webAcls: replace(t.webAcls, id, { rules }) } };
}

export function deleteWebAclRule(t: AwsTopology, id: string, name: string): Result {
  const a = byId(t, id);
  if (!a) return noWafItem("web ACL", id);
  if (!a.rules.some((r) => r.name === name)) return noWafItem("rule", name);
  return { topology: { ...t, webAcls: replace(t.webAcls, id, { rules: a.rules.filter((r) => r.name !== name) }) } };
}

/** Of the load balancers only an Application Load Balancer can have one (web-acl-associating-aws-resource.html). The code covers an ARN that "corresponds to a resource with which a web ACL can't be associated". */
const canHave = (l: LoadBalancer): AwsError | null => (isNetwork(l) ? invalid(`${l.name} is a Network Load Balancer. AWS WAF protects Application Load Balancers.`) : null);

/** The other way round is in `setDistributionWebAcl`. */
const wrongScope = (a: WebAcl, l: LoadBalancer): AwsError | null => (scopeOf(a) === "cloudfront" ? invalid(`${a.name} is a web ACL for CloudFront distributions. ${l.name} needs a regional one.`) : null);

/**
 * "You can associate each AWS resource with only one protection pack (web ACL). The relationship between protection pack (web ACL) and AWS resources is one-to-many" (web-acl-associating-aws-resource.html).
 * API_AssociateWebACL.html doesn't say whether a second one replaces the first or is refused, so PacketWalk asks to disassociate it first.
 */
export function associateWebAcl(t: AwsTopology, id: string, loadBalancerId: string): Result {
  const a = byId(t, id);
  if (!a) return noWafItem("web ACL", id);
  const l = t.loadBalancers.find((x) => x.id === loadBalancerId);
  if (!l) return noLoadBalancer(loadBalancerId);
  const problem = canHave(l) ?? wrongScope(a, l) ?? (l.webAclId && l.webAclId !== id ? refuse("WAFInvalidOperationException", `${l.name} already has the web ACL ${byId(t, l.webAclId)?.name ?? l.webAclId}, and can have only one. Disassociate that one first.`).error : null);
  return problem ? { error: problem } : { topology: { ...t, loadBalancers: replace(t.loadBalancers, l.id, { webAclId: id }) } };
}

export function disassociateWebAcl(t: AwsTopology, loadBalancerId: string): Result {
  if (!t.loadBalancers.some((x) => x.id === loadBalancerId)) return noLoadBalancer(loadBalancerId);
  return { topology: { ...t, loadBalancers: t.loadBalancers.map((l) => { if (l.id !== loadBalancerId) return l; const { webAclId: _was, ...rest } = l; return rest; }) } };
}

/** "Before deleting any web ACL, first disassociate it from all resources" (API_DeleteWebACL.html). */
export function deleteWebAcl(t: AwsTopology, id: string): Result {
  if (!byId(t, id)) return noWafItem("web ACL", id);
  const users = [...balancersWithWebAcl(t, id).map((l) => l.name), ...distributionsWithWebAcl(t, id).map(labelOf)];
  if (users.length) return refuse("WAFAssociatedItemException", `AWS WAF couldn't perform the operation because your resource is associated with another resource: ${users.join(", ")}. Disassociate it first.`);
  return { topology: { ...t, webAcls: t.webAcls.filter((a) => a.id !== id) } };
}

/** The name a managed rule group gets when nothing else is picked: AWS's vendor name, then the group's. */
export const managedRuleName = (group: ManagedRuleGroupName): string => `AWS-${group}`;
export const newManagedRule = (group: ManagedRuleGroupName, priority: number, more: Partial<WafManagedRule> = {}): WafManagedRule => ({ type: "managed", name: managedRuleName(group), priority, group, ruleActions: {}, ...more });

/** For `validate`. */
export const wafProblems = (t: AwsTopology): (AwsError | null)[] => [
  ...t.ipSets.flatMap((s, i) => [nameProblem("An IP set", s.name), alike(t.ipSets.slice(0, i), s).some((x) => x.name === s.name) ? duplicate(`There's already an IP set called ${s.name}.`) : null, addressesProblem(s.addresses)]),
  ...t.webAcls.flatMap((a, i) => [nameProblem("A web ACL", a.name), alike(t.webAcls.slice(0, i), a).some((x) => x.name === a.name) ? duplicate(`There's already a web ACL called ${a.name}.`) : null, ...a.rules.map((r, n) => ruleProblem(t, a, r, a.rules.slice(0, n))), capacityProblem(a)]),
  ...t.loadBalancers.flatMap((l) => { if (l.webAclId === undefined) return []; const a = byId(t, l.webAclId); return [canHave(l), a ? wrongScope(a, l) : noWafItem("web ACL", l.webAclId).error]; }),
];
