// AWS Network Firewall: making and changing firewalls, firewall policies and rule groups. What a policy does with traffic is in firewallInspection.ts, and how traffic gets to a firewall in walk.ts.
// Pages without a full address are in https://docs.aws.amazon.com/network-firewall/latest/developerguide/, and those that start with API_ in https://docs.aws.amazon.com/network-firewall/latest/APIReference/
// Policies are of the kind AWS now calls Classic, with stateless and stateful rule groups. Next Generation policies aren't simulated.
// The API has few error codes (API_CreateRuleGroup.html, API_DeleteFirewall.html), so most mistakes share InvalidRequestException, with our own wording.
import { cidrContains, nextFreeIp, type Cidr } from "../shared/ip";
import { canonicalCidr } from "./cidr";
import { nameTag, newUuid, noFirewallItem, noSubnet, noVpc, QUOTAS, replace } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { domainRules, portBounds } from "./firewallInspection";
import { usedIps } from "./instances";
import { labelOf, newId, type AwsTopology, type DomainList, type FirewallPolicy, type FirewallRuleGroup, type FirewallRuleOrder, type NetworkFirewall, type RouteTable, type StatefulRule, type StatelessRule, type Subnet } from "./topology";

const invalid = (message: string): AwsError => refuse("InvalidRequestException", message).error;
const tooMany = (message: string) => refuse("LimitExceededException", message);
/** "The operation failed because it's not valid. For example, you might have tried to delete a rule group or firewall policy that's in use" (API_DeleteFirewall.html). */
const notNow = (message: string) => refuse("InvalidOperationException", message);
const noFirewall = (id: string) => noFirewallItem("firewall", id);
const noPolicy = (id: string) => noFirewallItem("firewall policy", id);
const noRuleGroup = (id: string) => noFirewallItem("rule group", id);

/** Letters, digits and hyphens, 1 to 128 (API_CreateRuleGroup.html, and the same for firewalls and policies). The name is the last part of the ARN, so no two can share one. */
function nameProblem(name: string, others: { name: string }[], what: string): AwsError | null {
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(name)) return invalid(`The name of a ${what} has 1 to 128 letters, digits and hyphens, and nothing else.`);
  return others.some((o) => o.name === name) ? invalid(`There's already a ${what} with the name ${name} in this Region.`) : null;
}

const PRIORITIES = [1, 65535] as const;
const priorityOk = (n: number) => Number.isInteger(n) && n >= PRIORITIES[0] && n <= PRIORITIES[1];
/** "You must ensure that the priority settings are unique" for the rules in a stateless group (create-rule-group in the CLI reference) and for the groups in a policy (API_StatelessRuleGroupReference.html, API_StatefulRuleGroupReference.html). */
function prioritiesProblem(list: number[], what: string): AwsError | null {
  const bad = list.find((n) => !priorityOk(n));
  if (bad !== undefined) return invalid(`A priority is a whole number from ${PRIORITIES[0]} to ${PRIORITIES[1]}.`);
  const twice = list.find((n, i) => list.indexOf(n) !== i);
  return twice === undefined ? null : invalid(`Two ${what} have the priority ${twice}. Each needs one of its own.`);
}

// -- Rule groups

const cidrProblem = (c: string): AwsError | null => (canonicalCidr(c) ? null : invalid(`'${c}' isn't an IPv4 CIDR block, such as 10.0.0.0/16. A single address needs /32.`));
/** "An individual port, for example 1994 and you can specify a port range, for example 1990:1994" (API_Header.html). 0 to 65535 (create-rule-group in the CLI reference). */
function portProblem(p: string): AwsError | null {
  const [from, to] = /^\d{1,5}(:\d{1,5})?$/.test(p) ? portBounds(p) : [NaN, NaN];
  return from <= to && to <= 65535 ? null : invalid(`'${p}' isn't a port, such as 443, or a range, such as 1024:65535.`);
}
const firstProblem = <T>(list: T[], check: (x: T) => AwsError | null): AwsError | null => list.reduce<AwsError | null>((found, x) => found ?? check(x), null);

function statelessRuleProblem(r: StatelessRule): AwsError | null {
  // Ports are "only used for protocols 6 (TCP) and 17 (UDP)" (API_MatchAttributes.html). That page doesn't say what a rule for every protocol does with them, so here a rule with ports has to name those protocols.
  if ((r.sourcePorts.length || r.destinationPorts.length) && (!r.protocols.length || r.protocols.includes("icmp"))) return invalid("Ports are only for TCP and UDP. Pick one or both of those protocols, and no other, for a rule with ports.");
  return firstProblem([...r.sources, ...r.destinations], cidrProblem) ?? firstProblem([...r.sourcePorts, ...r.destinationPorts], portProblem);
}

function statefulRuleProblem(r: StatefulRule): AwsError | null {
  // "REJECT is available only for TCP traffic" (rule-action.html).
  if (r.action === "REJECT" && r.protocol !== "TCP") return invalid("Reject is only for TCP. Use Drop for other protocols.");
  if ((r.protocol === "IP" || r.protocol === "ICMP") && (r.sourcePort !== "ANY" || r.destinationPort !== "ANY")) return invalid(`A rule for ${r.protocol} has no ports. Choose TCP or UDP, or leave the ports at ANY.`);
  return firstProblem([r.source, r.destination].filter((c) => c !== "ANY"), cidrProblem) ?? firstProblem([r.sourcePort, r.destinationPort].filter((p) => p !== "ANY"), portProblem);
}

/**
 * "Explicit names" and names with "an initial '.'" (stateful-rule-groups-domain-names.html). Domains and protocols are both required (API_RulesSourceList.html). What else a name may hold isn't documented: here letters, digits, hyphens and underscores, as in DNS.
 * Resolved IP validation (AWS_ROUTE_53_RESOLVED_DOMAIN) isn't simulated.
 */
function domainListProblem(d: DomainList): AwsError | null {
  if (!d.protocols.length) return invalid("Pick at least one protocol, HTTP or HTTPS.");
  if (!d.domains.length) return invalid("A domain list needs at least one domain name.");
  const name = (s: string) => (s.length <= 254 && /^\.?[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/.test(s) && !/^[\d.]+$/.test(s) ? null : invalid(`'${s}' isn't a domain name, such as example.com, or .example.com for that and every name under it. A * isn't used here.`));
  return firstProblem(d.domains, name) ?? homeNetProblem(d.homeNet);
}
const homeNetProblem = (blocks: Cidr[] | undefined): AwsError | null => (!blocks ? null : blocks.length ? firstProblem(blocks, cidrProblem) : invalid("HOME_NET needs at least one CIDR block."));

/**
 * What the rules need. Stateless: "multiply the capacity requirement values of each of the rule's match settings", where a setting without criteria counts as 1 and any other as its number of elements, and add up the rules.
 * Stateful: "the number of individual rules" (API_CreateRuleGroup.html, whose example is a test).
 * For a domain list no page says what counts. Here it's each rule that AWS makes from it (`domainRules`).
 */
export const capacityNeeded = (g: Pick<FirewallRuleGroup, "type" | "rules"> & { ruleOrder?: FirewallRuleOrder; domainList?: DomainList }): number => (g.domainList ? domainRules({ ruleOrder: g.ruleOrder!, domainList: g.domainList }).length : g.type === "STATEFUL" ? g.rules.length
  : (g.rules as StatelessRule[]).reduce((sum, r) => sum + [r.protocols, r.sources, r.destinations, r.sourcePorts, r.destinationPorts].reduce((n, list) => n * Math.max(1, list.length), 1), 0));

function rulesProblem(g: FirewallRuleGroup): AwsError | null {
  const problem = g.type === "STATELESS" ? prioritiesProblem(g.rules.map((r) => r.priority), "rules") ?? firstProblem(g.rules, statelessRuleProblem) : g.domainList ? domainListProblem(g.domainList) ?? (g.rules.length ? invalid("A domain list rule group has no other rules.") : null) : firstProblem(g.rules, statefulRuleProblem);
  if (problem) return problem;
  const twice = g.type === "STATEFUL" && g.rules.find((r, i) => g.rules.findIndex((x) => x.sid === r.sid) !== i);
  if (twice) return invalid(`Two rules have the signature id ${twice.sid}.`);
  const needs = capacityNeeded(g);
  // "When you update a rule group, you are limited to this capacity."
  return needs > g.capacity ? tooMany(`These rules need a capacity of ${needs}, and ${g.name} has ${g.capacity}. A rule group's capacity can't be changed: make a new group with more room.`).error : null;
}

export type FirewallRuleGroupInput = { name: string; tag?: string; capacity: number } & ({ type: "STATELESS" } | { type: "STATEFUL"; ruleOrder: FirewallRuleOrder; domainList?: DomainList });

/** It starts empty here, unless it's a domain list. "Rule group capacity is fixed at creation", and so are the name and the type (API_CreateRuleGroup.html, aws-resource-networkfirewall-rulegroup.html in the CloudFormation reference). */
export function createFirewallRuleGroup(t: AwsTopology, input: FirewallRuleGroupInput): Result {
  const name = input.name.trim();
  const problem = nameProblem(name, t.firewallRuleGroups.filter((g) => g.type === input.type), `${input.type.toLowerCase()} rule group`);
  if (problem) return { error: problem };
  if (!Number.isInteger(input.capacity) || input.capacity < 1 || input.capacity > QUOTAS.firewallRuleGroupCapacity) return { error: invalid(`The capacity is a whole number from 1 to ${QUOTAS.firewallRuleGroupCapacity.toLocaleString("en-GB")}.`) };
  if (t.firewallRuleGroups.filter((g) => g.type === input.type).length >= QUOTAS.firewallRuleGroupsPerRegion) return tooMany(`The Region has reached the default quota of ${QUOTAS.firewallRuleGroupsPerRegion} ${input.type.toLowerCase()} rule groups.`);
  const base = { id: newUuid(), tags: nameTag(input.tag), name, capacity: input.capacity, rules: [] };
  const g: FirewallRuleGroup = input.type === "STATELESS" ? { ...base, type: "STATELESS" } : { ...base, type: "STATEFUL", ruleOrder: input.ruleOrder, ...(input.domainList ? { domainList: tidyList(input.domainList) } : {}) };
  const bad = rulesProblem(g);
  if (bad) return { error: bad };
  return { topology: { ...t, firewallRuleGroups: [...t.firewallRuleGroups, g] }, id: g.id };
}

const tidyList = ({ homeNet, ...d }: DomainList): DomainList => ({ ...d, domains: [...new Set(d.domains.map((x) => x.trim().toLowerCase()).filter(Boolean))], ...(homeNet ? { homeNet: blocks(homeNet) } : {}) });
/** All of its settings can change except the rule order, without interruption (aws-properties-networkfirewall-rulegroup-rulessourcelist.html in the CloudFormation reference). */
export function setDomainList(t: AwsTopology, id: string, list: DomainList): Result {
  const g = t.firewallRuleGroups.find((x) => x.id === id);
  return g?.type === "STATEFUL" && g.domainList ? setRules(t, { ...g, domainList: tidyList(list) }) : noRuleGroup(id);
}

const setRules = (t: AwsTopology, g: FirewallRuleGroup): Result => {
  const problem = rulesProblem(g);
  return problem ? { error: problem } : { topology: { ...t, firewallRuleGroups: t.firewallRuleGroups.map((x) => (x.id === g.id ? g : x)) } };
};
const blocks = (list: string[]) => [...new Set(list.map((c) => canonicalCidr(c) ?? c.trim()))];

/** Add a rule, or change the one that has the priority `was`. The rules are kept in the order of their priorities. */
export function saveStatelessRule(t: AwsTopology, id: string, rule: StatelessRule, was?: number): Result {
  const g = t.firewallRuleGroups.find((x) => x.id === id);
  if (g?.type !== "STATELESS") return noRuleGroup(id);
  const tidy = { ...rule, sources: blocks(rule.sources), destinations: blocks(rule.destinations) };
  return setRules(t, { ...g, rules: [...g.rules.filter((r) => r.priority !== was), tidy].sort((a, b) => a.priority - b.priority) });
}
export function deleteStatelessRule(t: AwsTopology, id: string, priority: number): Result {
  const g = t.firewallRuleGroups.find((x) => x.id === id);
  if (g?.type !== "STATELESS" || !g.rules.some((r) => r.priority === priority)) return noRuleGroup(id);
  return setRules(t, { ...g, rules: g.rules.filter((r) => r.priority !== priority) });
}

const statefulGroup = (t: AwsTopology, id: string) => t.firewallRuleGroups.find((x): x is Extract<FirewallRuleGroup, { type: "STATEFUL" }> => x.id === id && x.type === "STATEFUL" && !x.domainList);
/** Add a rule at the end, or change the one with this `sid`. A new rule gets the next free one: "You must include a sid" (create-rule-group in the CLI reference). */
export function saveStatefulRule(t: AwsTopology, id: string, rule: Omit<StatefulRule, "sid">, sid?: number): Result {
  const g = statefulGroup(t, id);
  if (!g || (sid !== undefined && !g.rules.some((r) => r.sid === sid))) return noRuleGroup(id);
  const side = (c: string) => (c === "ANY" ? c : canonicalCidr(c) ?? c.trim());
  const tidy: StatefulRule = { ...rule, source: side(rule.source), destination: side(rule.destination), sid: sid ?? Math.max(0, ...g.rules.map((r) => r.sid)) + 1 };
  return setRules(t, { ...g, rules: sid === undefined ? [...g.rules, tidy] : g.rules.map((r) => (r.sid === sid ? tidy : r)) });
}
export function deleteStatefulRule(t: AwsTopology, id: string, sid: number): Result {
  const g = statefulGroup(t, id);
  if (!g?.rules.some((r) => r.sid === sid)) return noRuleGroup(id);
  return setRules(t, { ...g, rules: g.rules.filter((r) => r.sid !== sid) });
}
/** One place up. The order only counts in strict order. */
export function moveStatefulRuleUp(t: AwsTopology, id: string, sid: number): Result {
  const g = statefulGroup(t, id);
  const at = g ? g.rules.findIndex((r) => r.sid === sid) : -1;
  if (!g || at < 0) return noRuleGroup(id);
  return at === 0 ? { topology: t } : setRules(t, { ...g, rules: [...g.rules.slice(0, at - 1), g.rules[at], g.rules[at - 1], ...g.rules.slice(at + 1)] });
}

export const policiesUsing = (t: AwsTopology, groupId: string): FirewallPolicy[] => t.firewallPolicies.filter((p) => [...p.statelessGroups, ...p.statefulGroups].some((x) => x.id === groupId));
export const firewallsUsing = (t: AwsTopology, policyId: string): NetworkFirewall[] => t.networkFirewalls.filter((f) => f.policyId === policyId);

export function deleteFirewallRuleGroup(t: AwsTopology, id: string): Result {
  const g = t.firewallRuleGroups.find((x) => x.id === id);
  if (!g) return noRuleGroup(id);
  const used = policiesUsing(t, id);
  if (used.length) return notNow(`${g.name} is in use. Take it out of the firewall polic${used.length > 1 ? "ies" : "y"} ${used.map((p) => p.name).join(", ")} first.`);
  return { topology: { ...t, firewallRuleGroups: t.firewallRuleGroups.filter((x) => x.id !== id) } };
}

// -- Firewall policies

function policyProblem(t: AwsTopology, p: FirewallPolicy): AwsError | null {
  // "The stateful default action is optional, and is only valid when using the strict rule order" (aws-properties-networkfirewall-firewallpolicy-firewallpolicy.html in the CloudFormation reference).
  if (p.statefulDefaultAction && p.ruleOrder !== "STRICT_ORDER") return invalid("A default action for stateful rules is only for policies with strict order.");
  const home = homeNetProblem(p.homeNet);
  if (home) return home;
  let rules = 0;
  for (const [type, list] of [["STATELESS", p.statelessGroups], ["STATEFUL", p.statefulGroups]] as const) {
    if (list.length > QUOTAS.ruleGroupsPerFirewallPolicy) return tooMany(`A firewall policy has at most ${QUOTAS.ruleGroupsPerFirewallPolicy} ${type.toLowerCase()} rule groups.`).error;
    const problem = prioritiesProblem(list.map((x) => x.priority), "rule groups");
    if (problem) return problem;
    rules = 0;
    for (const { id } of list) {
      const g = t.firewallRuleGroups.find((x) => x.id === id);
      if (g?.type !== type) return noRuleGroup(id).error;
      if (list.filter((x) => x.id === id).length > 1) return invalid(`${g.name} is in the policy twice.`);
      // "The stateful rule groups that you use in your policy must have stateful rule options settings that are compatible with these settings" (same CloudFormation page).
      if (g.type === "STATEFUL" && g.ruleOrder !== p.ruleOrder) return invalid(`${g.name} is a rule group for ${ruleOrderText(g.ruleOrder)} order, and the policy evaluates stateful rules in ${ruleOrderText(p.ruleOrder)} order. They have to be the same.`);
      // "When you reference a rule group from a firewall policy, Network Firewall reserves this capacity for the rule group" (API_CreateRuleGroup.html).
      rules += g.capacity;
    }
    if (rules > QUOTAS.rulesPerFirewallPolicy) return tooMany(`The ${type.toLowerCase()} rule groups of a policy can reserve a capacity of ${QUOTAS.rulesPerFirewallPolicy.toLocaleString("en-GB")} together. These reserve ${rules.toLocaleString("en-GB")}.`).error;
  }
  return null;
}
export const ruleOrderText = (o: FirewallRuleOrder): string => (o === "STRICT_ORDER" ? "strict" : "action");

export interface FirewallPolicyInput {
  name: string; tag?: string;
  ruleOrder: FirewallRuleOrder;
  statelessDefaultAction: FirewallPolicy["statelessDefaultAction"];
  statefulDefaultAction?: FirewallPolicy["statefulDefaultAction"];
}
export function createFirewallPolicy(t: AwsTopology, input: FirewallPolicyInput): Result {
  const { ruleOrder, statelessDefaultAction, statefulDefaultAction } = input;
  const p: FirewallPolicy = { id: newUuid(), tags: nameTag(input.tag), name: input.name.trim(), ruleOrder, statelessDefaultAction, ...(statefulDefaultAction ? { statefulDefaultAction } : {}), statelessGroups: [], statefulGroups: [] };
  const problem = nameProblem(p.name, t.firewallPolicies, "firewall policy") ?? policyProblem(t, p);
  if (problem) return { error: problem };
  if (t.firewallPolicies.length >= QUOTAS.firewallPoliciesPerRegion) return tooMany(`The Region has reached the default quota of ${QUOTAS.firewallPoliciesPerRegion} firewall policies.`);
  return { topology: { ...t, firewallPolicies: [...t.firewallPolicies, p] }, id: p.id };
}

/** Not the rule order: "You can configure RuleOrder settings only when you first create the policy" (firewall-policy-settings.html). `statefulDefaultAction: null` takes it away, and so does `homeNet: null`, which goes back to the block of the firewall's own VPC. */
export function updateFirewallPolicy(t: AwsTopology, id: string, change: { statelessDefaultAction?: FirewallPolicy["statelessDefaultAction"]; statefulDefaultAction?: NonNullable<FirewallPolicy["statefulDefaultAction"]> | null; homeNet?: Cidr[] | null }): Result {
  const p = t.firewallPolicies.find((x) => x.id === id);
  if (!p) return noPolicy(id);
  const { statefulDefaultAction: before, homeNet: old, ...rest } = p;
  const homeNet = change.homeNet === undefined ? old : change.homeNet ? blocks(change.homeNet) : undefined;
  const after = change.statefulDefaultAction === undefined ? before : change.statefulDefaultAction ?? undefined;
  return savePolicy(t, { ...rest, statelessDefaultAction: change.statelessDefaultAction ?? p.statelessDefaultAction, ...(after ? { statefulDefaultAction: after } : {}), ...(homeNet ? { homeNet } : {}) });
}
const savePolicy = (t: AwsTopology, p: FirewallPolicy): Result => {
  const problem = policyProblem(t, p);
  return problem ? { error: problem } : { topology: { ...t, firewallPolicies: t.firewallPolicies.map((x) => (x.id === p.id ? p : x)) } };
};
const listOf = (g: FirewallRuleGroup) => (g.type === "STATELESS" ? "statelessGroups" as const : "statefulGroups" as const);

/** Without a priority the group goes last, 100 after the one before: "number them so there's a wide range in between, for example use 100, 200" (API_StatefulRuleGroupReference.html). For a group that's there already this changes the priority. */
export function addRuleGroupToPolicy(t: AwsTopology, policyId: string, groupId: string, priority?: number): Result {
  const p = t.firewallPolicies.find((x) => x.id === policyId), g = t.firewallRuleGroups.find((x) => x.id === groupId);
  if (!p) return noPolicy(policyId);
  if (!g) return noRuleGroup(groupId);
  const others = p[listOf(g)].filter((x) => x.id !== groupId);
  const last = Math.max(0, ...others.map((x) => x.priority));
  return savePolicy(t, { ...p, [listOf(g)]: [...others, { id: groupId, priority: priority ?? Math.min(last + 100, PRIORITIES[1]) }].sort((a, b) => a.priority - b.priority) });
}
export function removeRuleGroupFromPolicy(t: AwsTopology, policyId: string, groupId: string): Result {
  const p = t.firewallPolicies.find((x) => x.id === policyId), g = t.firewallRuleGroups.find((x) => x.id === groupId);
  if (!p) return noPolicy(policyId);
  if (!g || !p[listOf(g)].some((x) => x.id === groupId)) return noRuleGroup(groupId);
  return savePolicy(t, { ...p, [listOf(g)]: p[listOf(g)].filter((x) => x.id !== groupId) });
}
export function deleteFirewallPolicy(t: AwsTopology, id: string): Result {
  const p = t.firewallPolicies.find((x) => x.id === id);
  if (!p) return noPolicy(id);
  const used = firewallsUsing(t, id);
  if (used.length) return notNow(`${p.name} is in use by ${used.map((f) => f.name).join(", ")}. A firewall always has a policy, so give it another one first.`);
  return { topology: { ...t, firewallPolicies: t.firewallPolicies.filter((x) => x.id !== id) } };
}

// -- Firewalls

export const firewallSubnets = (t: AwsTopology, f: NetworkFirewall): Subnet[] => f.interfaces.flatMap((n) => t.subnets.filter((s) => s.id === n.subnetId));
/** The firewall and subnet that an endpoint id belongs to. */
export function firewallEndpoint(t: AwsTopology, endpointId: string): { firewall: NetworkFirewall; endpointId: string; privateIp: string; subnet: Subnet } | undefined {
  for (const firewall of t.networkFirewalls) {
    const n = firewall.interfaces.find((x) => x.endpointId === endpointId);
    const subnet = n && t.subnets.find((s) => s.id === n.subnetId);
    if (subnet) return { firewall, endpointId, privateIp: n.privateIp, subnet };
  }
  return undefined;
}
/** Route tables with a route to one of the firewall's endpoints, or to this one. */
export const tablesWithFirewall = (t: AwsTopology, f: NetworkFirewall, endpointId?: string): RouteTable[] => t.routeTables.filter((r) => r.routes.some((x) => x.target.type === "firewall-endpoint" && f.interfaces.some((n) => n.endpointId === (x.target as { id: string }).id && (!endpointId || n.endpointId === endpointId))));

/** "At least one zone and subnet" (vpc-config-subnets.html), all in one VPC, and "each must belong to a different Availability Zone" (aws-resource-networkfirewall-firewall.html in the CloudFormation reference). */
function subnetsProblem(t: AwsTopology, vpcId: string, subnetIds: string[]): AwsError | null {
  if (!subnetIds.length) return invalid("A firewall needs at least one subnet for an endpoint.");
  const zones = new Map<string, string>();
  for (const id of subnetIds) {
    const s = t.subnets.find((x) => x.id === id);
    if (!s) return noSubnet(id).error;
    if (s.vpcId !== vpcId) return invalid(`${id} isn't in ${vpcId}.`);
    if (zones.has(s.az)) return invalid(`${zones.get(s.az)} and ${id} are both in ${s.az}. A firewall has one subnet per Availability Zone.`);
    zones.set(s.az, id);
  }
  return null;
}

/** An endpoint in each subnet, with an address from it. The ones there already stay. */
function interfacesIn(t: AwsTopology, subnetIds: string[], old: NetworkFirewall["interfaces"] = []): { interfaces: NetworkFirewall["interfaces"] } | { error: AwsError } {
  const interfaces: NetworkFirewall["interfaces"] = [];
  for (const subnetId of subnetIds) {
    const kept = old.find((n) => n.subnetId === subnetId);
    const privateIp = kept?.privateIp ?? nextFreeIp(t.subnets.find((s) => s.id === subnetId)!.cidr, usedIps(t, subnetId));
    if (!privateIp) return { error: invalid(`${subnetId} has no free address. A firewall subnet needs at least one.`) };
    interfaces.push(kept ?? { subnetId, id: newId("eni"), privateIp, endpointId: newId("vpce") });
  }
  return { interfaces };
}

export interface FirewallInput { name: string; tag?: string; vpcId: string; subnetIds: string[]; policyId: string; deleteProtection?: boolean; subnetChangeProtection?: boolean; policyChangeProtection?: boolean }

/** The three protections: "When you create a firewall, the operation initializes this flag to TRUE" (CreateFirewall in https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/NetworkFirewall.html). It filters nothing until route tables lead to its endpoints. */
export function createFirewall(t: AwsTopology, input: FirewallInput): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  const name = input.name.trim();
  const problem = nameProblem(name, t.networkFirewalls, "firewall") ?? subnetsProblem(t, input.vpcId, input.subnetIds);
  if (problem) return { error: problem };
  if (!t.firewallPolicies.some((p) => p.id === input.policyId)) return noPolicy(input.policyId);
  if (t.networkFirewalls.length >= QUOTAS.firewallsPerRegion) return tooMany(`The Region has reached the default quota of ${QUOTAS.firewallsPerRegion} firewalls.`);
  const made = interfacesIn(t, input.subnetIds);
  if ("error" in made) return made;
  const f: NetworkFirewall = {
    id: newUuid(), tags: nameTag(input.tag), name, vpcId: input.vpcId, policyId: input.policyId, interfaces: made.interfaces,
    deleteProtection: input.deleteProtection ?? true, subnetChangeProtection: input.subnetChangeProtection ?? true, policyChangeProtection: input.policyChangeProtection ?? true,
  };
  return { topology: { ...t, networkFirewalls: [...t.networkFirewalls, f] }, id: f.id };
}

export function setFirewallProtection(t: AwsTopology, id: string, change: Partial<Pick<NetworkFirewall, "deleteProtection" | "subnetChangeProtection" | "policyChangeProtection">>): Result {
  if (!t.networkFirewalls.some((f) => f.id === id)) return noFirewall(id);
  return { topology: { ...t, networkFirewalls: replace<NetworkFirewall>(t.networkFirewalls, id, change) } };
}

const inUse = (tables: RouteTable[]) => `Route tables still lead to it: ${tables.map(labelOf).join(", ")}. Remove those routes, or send them elsewhere, first.`;

/** AssociateSubnets and DisassociateSubnets. AWS's pages ask to take an endpoint out of the route tables only for deleting a firewall; the same goes for one that goes with its subnet here. */
export function setFirewallSubnets(t: AwsTopology, id: string, subnetIds: string[]): Result {
  const f = t.networkFirewalls.find((x) => x.id === id);
  if (!f) return noFirewall(id);
  if (f.subnetChangeProtection) return notNow(`Subnet change protection is on for ${f.name}. Turn it off first.`);
  const problem = subnetsProblem(t, f.vpcId, subnetIds);
  if (problem) return { error: problem };
  for (const n of f.interfaces) if (!subnetIds.includes(n.subnetId)) { const tables = tablesWithFirewall(t, f, n.endpointId); if (tables.length) return notNow(`The endpoint ${n.endpointId} in ${n.subnetId} is in use. ${inUse(tables)}`); }
  const made = interfacesIn(t, subnetIds, f.interfaces);
  return "error" in made ? made : { topology: { ...t, networkFirewalls: replace(t.networkFirewalls, id, made) } };
}

export function associateFirewallPolicy(t: AwsTopology, id: string, policyId: string): Result {
  const f = t.networkFirewalls.find((x) => x.id === id);
  if (!f) return noFirewall(id);
  if (!t.firewallPolicies.some((p) => p.id === policyId)) return noPolicy(policyId);
  if (f.policyChangeProtection) return notNow(`Firewall policy change protection is on for ${f.name}. Turn it off first.`);
  return { topology: { ...t, networkFirewalls: replace(t.networkFirewalls, id, { policyId }) } };
}

/** "This operation requires the firewall's DeleteProtection flag to be FALSE" (API_DeleteFirewall.html), and you first "remove the firewall from any route tables that mention it" (firewall-deleting.html). */
export function deleteFirewall(t: AwsTopology, id: string): Result {
  const f = t.networkFirewalls.find((x) => x.id === id);
  if (!f) return noFirewall(id);
  if (f.deleteProtection) return notNow(`Delete protection is on for ${f.name}. Turn it off first.`);
  const tables = tablesWithFirewall(t, f);
  if (tables.length) return notNow(`${f.name} is in use. ${inUse(tables)}`);
  return { topology: { ...t, networkFirewalls: t.networkFirewalls.filter((x) => x.id !== id) } };
}

/** For `validate`: what the actions above would never have made. */
export function networkFirewallProblems(t: AwsTopology): (AwsError | null)[] {
  return [
    ...t.firewallRuleGroups.flatMap((g, i) => [nameProblem(g.name, t.firewallRuleGroups.slice(0, i).filter((x) => x.type === g.type), "rule group"), rulesProblem(g)]),
    ...t.firewallPolicies.flatMap((p, i) => [nameProblem(p.name, t.firewallPolicies.slice(0, i), "firewall policy"), policyProblem(t, p)]),
    ...t.networkFirewalls.flatMap((f, i) => {
      const before = { ...t, networkFirewalls: t.networkFirewalls.slice(0, i) };
      return [
        nameProblem(f.name, before.networkFirewalls, "firewall"), t.firewallPolicies.some((p) => p.id === f.policyId) ? null : noPolicy(f.policyId).error,
        t.vpcs.some((v) => v.id === f.vpcId) ? subnetsProblem(t, f.vpcId, f.interfaces.map((n) => n.subnetId)) : noVpc(f.vpcId).error,
        ...f.interfaces.map((n) => { const s = t.subnets.find((x) => x.id === n.subnetId); return !s || (cidrContains(s.cidr, n.privateIp) && !usedIps(before, s.id).includes(n.privateIp)) ? null : invalid(`${n.privateIp}, the address of ${f.name} in ${s.id}, is in use or outside the subnet.`); }),
      ];
    }),
  ];
}
