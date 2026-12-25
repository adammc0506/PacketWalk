// Security groups: allow rules only, every rule of every group is looked at, and replies are always let through.
import { cidrContains } from "../shared/ip";
import { canonicalCidr } from "./cidr";
import { noGroup, noPrefixList, noVpc, QUOTAS, replace } from "./common";
import { ownerOf, wholeOf } from "./accounts";
import { activePeering } from "./peering";
import { refuse, type AwsError, type Result } from "./errors";
import { findPrefixList } from "./services";
import { matchesTraffic, sameTraffic, trafficMatch, type TrafficSample } from "./rules";
import { interfaceEndpoints, labelOf, newId, type AwsTopology, type Direction, type Instance, type InterfaceEndpoint, type RulePeer, type SecurityGroup, type SecurityGroupRule, type TrafficMatch } from "./topology";

export type SecurityGroupRuleInput = TrafficMatch & { peer: RulePeer; description?: string };

/** Characters allowed in names and descriptions: API_CreateSecurityGroup.html and, for a rule's description, API_IpRange.html (same API reference). */
const TEXT = /^[a-zA-Z0-9 ._\-:/()#,@[\]+=&;{}!$*]*$/;
const textProblem = (what: string, text: string): AwsError | null => {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  if (text.length > 255) return bad(`The ${what} is longer than 255 characters.`);
  return TEXT.test(text) ? null : bad(`The ${what} has a character that isn't allowed. Use a-z, A-Z, 0-9, spaces, and ._-:/()#,@[]+=&;{}!$*`);
};

export const isDefaultGroup = (g: SecurityGroup): boolean => g.name === "default";

/**
 * Name and description are both required and can't be changed later. Names are unique in the VPC, whatever their case.
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSecurityGroup.html
 */
function nameProblem(t: AwsTopology, g: { vpcId: string; name: string; description: string }): AwsError | null {
  if (!g.name) return { code: "MissingParameter", message: "The request must contain the parameter GroupName." };
  if (!g.description) return { code: "MissingParameter", message: "The request must contain the parameter GroupDescription." };
  if (/^sg-/i.test(g.name)) return { code: "InvalidParameterValue", message: `Invalid group name '${g.name}': it can't start with sg-.` };
  const text = textProblem("security group name", g.name) ?? textProblem("description", g.description);
  if (text) return text;
  if (t.securityGroups.some((x) => x.vpcId === g.vpcId && x.name.toLowerCase() === g.name.toLowerCase())) return { code: "InvalidGroup.Duplicate", message: `The security group '${g.name}' already exists for VPC '${g.vpcId}'` };
  return null;
}

/** A new group lets nothing in and everything out: https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html */
export function createSecurityGroup(t: AwsTopology, input: { vpcId: string; name: string; description: string }): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  if (t.securityGroups.length >= QUOTAS.securityGroupsPerRegion) return refuse("SecurityGroupLimitExceeded", `The default quota of ${QUOTAS.securityGroupsPerRegion} security groups per Region has been reached.`);
  const group: SecurityGroup = {
    id: newId("sg"), tags: [], vpcId: input.vpcId, name: input.name.trim(), description: input.description.trim(),
    inbound: [], outbound: [{ id: newId("sgr"), protocol: "-1", peer: { cidr: "0.0.0.0/0" } }],
  };
  if (group.name.toLowerCase() === "default") return refuse("InvalidGroup.Reserved", "The name 'default' is reserved, and cannot be used to create a new security group.");
  const problem = nameProblem(t, group);
  if (problem) return { error: problem };
  return { topology: { ...t, securityGroups: [...t.securityGroups, group] }, id: group.id };
}

/** Other groups with a rule that names this one. A group's own rules don't count. */
export const groupsReferencing = (t: AwsTopology, id: string): SecurityGroup[] =>
  t.securityGroups.filter((g) => g.id !== id && [...g.inbound, ...g.outbound].some((r) => "groupId" in r.peer && r.peer.groupId === id));

/** Instances whose network interface uses the group. */
export const instancesInGroup = (t: AwsTopology, id: string): Instance[] => t.instances.filter((i) => i.networkInterface.securityGroupIds.includes(id));

/** Interface endpoints whose network interfaces use the group. */
export const endpointsInGroup = (t: AwsTopology, id: string): InterfaceEndpoint[] => interfaceEndpoints(t).filter((e) => e.securityGroupIds.includes(id));

/** Not the default group, not one in use, and not one that another group's rules name: https://docs.aws.amazon.com/vpc/latest/userguide/deleting-security-groups.html */
export function deleteSecurityGroup(t: AwsTopology, id: string): Result {
  const group = t.securityGroups.find((g) => g.id === id);
  if (!group) return noGroup(id);
  if (isDefaultGroup(group)) return refuse("CannotDelete", `The security group '${id}' is its VPC's default group. You can't delete it, but you can change its rules.`);
  const members = [...instancesInGroup(t, id), ...endpointsInGroup(t, id), ...[...t.resolverEndpoints, ...t.loadBalancers].filter((e) => e.securityGroupIds.includes(id))];
  if (members.length) return refuse("DependencyViolation", `The security group '${id}' has a dependent object: ${members.map(labelOf).join(", ")} ${members.length > 1 ? "use" : "uses"} it. Change the security groups there first.`);
  // Rules in a peer VPC don't stop it: "if the owner of the peer VPC deletes the referenced security group, the security group rule becomes stale".
  // https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-security-groups.html
  const users = groupsReferencing(t, id).filter((g) => g.vpcId === group.vpcId);
  if (users.length) return refuse("DependencyViolation", `The security group '${id}' has a dependent object: rules in ${users.map(labelOf).join(", ")} refer to it. Remove them first.`);
  return { topology: { ...t, securityGroups: t.securityGroups.filter((g) => g.id !== id) } };
}

/**
 * How much of the quota rules use up. A CIDR block or a security group counts as one rule, a customer-managed prefix list as its maximum
 * number of entries, and an AWS-managed one as its weight: "Security group size", https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html
 */
export const ruleCount = (t: AwsTopology, rules: SecurityGroupRule[]): number =>
  rules.reduce((n, { peer }) => n + ("prefixListId" in peer ? findPrefixList(t, peer.prefixListId)?.maxEntries ?? 1 : 1), 0);

/**
 * "a rule that references a deleted security group in the same VPC or in a peer VPC, or that references a security group in a peer VPC for which the VPC peering
 * connection has been deleted". It stays until someone removes it, and works again if the VPCs are peered again: vpc-peering-security-groups.html, as above.
 * A group in another account is looked up there: its owner can delete it without asking.
 */
export function isStaleRule(t: AwsTopology, group: SecurityGroup, { peer }: Pick<SecurityGroupRule, "peer">): boolean {
  if (!("groupId" in peer)) return false;
  const other = (peer.ownerId ? wholeOf(t) : t).securityGroups.find((g) => g.id === peer.groupId);
  return !other || (other.vpcId !== group.vpcId && !activePeering(t, group.vpcId, other.vpcId));
}

const samePeer = (a: RulePeer, b: RulePeer) => JSON.stringify(a) === JSON.stringify(b);

/** A rule in its stored form, or the refusal. `others` are the group's rules in the same direction, without the one being replaced. `stored`: it's there already, so it may be stale. */
function checkRule(t: AwsTopology, group: SecurityGroup, input: SecurityGroupRuleInput, others: SecurityGroupRule[], stored = false): { rule: Omit<SecurityGroupRule, "id">; error?: undefined } | { error: AwsError } {
  const traffic = trafficMatch(input, "security-group");
  if (traffic.error) return traffic;
  let peer = input.peer;
  if ("cidr" in peer) {
    const cidr = canonicalCidr(peer.cidr);
    if (!cidr) return refuse("InvalidPermission.Malformed", `'${peer.cidr.trim()}' isn't an IPv4 CIDR block, such as 203.0.113.0/24. A single address needs /32.`);
    peer = { cidr };
  } else if ("groupId" in peer) {
    // "To reference a security group that is in another AWS account but the same Region, include the account number with the ID of the security group. For example, 123456789012/sg-1a2b3c4d" (vpc-peering-security-groups.html).
    const [, given, groupId] = /^(?:(\d{12})\/)?([^]*)$/.exec(peer.groupId)!;
    const account = given ?? peer.ownerId, ownerId = account && account !== ownerOf(group) ? account : undefined;
    const other = ownerId ? wholeOf(t).securityGroups.find((g) => g.id === groupId && ownerOf(g) === ownerId) : t.securityGroups.find((g) => g.id === groupId);
    const mayBeStale = stored && !!peer.vpcId && peer.vpcId !== group.vpcId;
    if (!other && !mayBeStale) {
      const elsewhere = ownerId ? undefined : wholeOf(t).securityGroups.find((g) => g.id === groupId);
      return elsewhere ? refuse("InvalidGroup.NotFound", `The security group '${groupId}' does not exist in this account. For a group in another account, put its account number in front, as in 123456789012/sg-1a2b3c4d.`) : noGroup(groupId);
    }
    // The same VPC, or one it's peered with ("Security group referencing" on security-group-rules.html), and then "the VPC peering connection must be in the `active`
    // state": https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-security-groups.html
    if (other && other.vpcId !== group.vpcId) {
      if (!activePeering(t, group.vpcId, other.vpcId) && !mayBeStale) return refuse("InvalidGroup.NotFound", `You have specified two resources that belong to different networks: ${groupId} isn't in ${group.vpcId}, or in a VPC with an active peering connection to it.`);
      peer = { groupId, vpcId: other.vpcId, ...(ownerId ? { ownerId } : {}) };
    } else if (other) peer = { groupId };
  } else if (!findPrefixList(t, peer.prefixListId)) return noPrefixList(peer.prefixListId);
  const description = input.description?.trim();
  const text = textProblem("rule's description", description ?? "");
  if (text) return { error: text };
  // The API page says a second rule for the same canonical CIDR block is a duplicate. The description isn't part of what a rule allows.
  if (others.some((r) => sameTraffic(r, traffic.match) && samePeer(r.peer, peer))) return refuse("InvalidPermission.Duplicate", "The specified rule already exists in this security group.");
  const rule = { ...traffic.match, peer, ...(description ? { description } : {}) };
  if (ruleCount(t, [...others, { id: "", ...rule }]) > QUOTAS.rulesPerSecurityGroup) return refuse("RulesPerSecurityGroupLimitExceeded", `The maximum number of rules per security group has been reached (${QUOTAS.rulesPerSecurityGroup} in each direction by default). A prefix list counts as its maximum number of entries.`);
  return { rule };
}

/** https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AuthorizeSecurityGroupIngress.html, and the same for outbound rules. */
export function addSecurityGroupRule(t: AwsTopology, groupId: string, direction: Direction, input: SecurityGroupRuleInput): Result {
  const group = t.securityGroups.find((g) => g.id === groupId);
  if (!group) return noGroup(groupId);
  const checked = checkRule(t, group, input, group[direction]);
  if (checked.error) return { error: checked.error };
  const rule: SecurityGroupRule = { id: newId("sgr"), ...checked.rule };
  return { topology: { ...t, securityGroups: replace(t.securityGroups, groupId, { [direction]: [...group[direction], rule] }) }, id: rule.id };
}

const noRule = (id: string) => refuse("InvalidSecurityGroupRuleId.NotFound", `The security group rule ID '${id}' does not exist`);

/** Everything in a rule can change except the kind of source or destination: https://docs.aws.amazon.com/vpc/latest/userguide/working-with-security-group-rules.html */
export function modifySecurityGroupRule(t: AwsTopology, groupId: string, direction: Direction, ruleId: string, input: SecurityGroupRuleInput): Result {
  const group = t.securityGroups.find((g) => g.id === groupId);
  if (!group) return noGroup(groupId);
  const old = group[direction].find((r) => r.id === ruleId);
  if (!old) return noRule(ruleId);
  if (Object.keys(old.peer)[0] !== Object.keys(input.peer)[0]) return refuse("InvalidParameterValue", `You can't change the ${direction === "inbound" ? "source" : "destination"} type of a rule, such as from a CIDR block to a security group. Delete the rule and add a new one.`);
  const checked = checkRule(t, group, input, group[direction].filter((r) => r.id !== ruleId));
  if (checked.error) return { error: checked.error };
  return { topology: { ...t, securityGroups: replace(t.securityGroups, groupId, { [direction]: group[direction].map((r) => (r.id === ruleId ? { id: ruleId, ...checked.rule } : r)) }) }, id: ruleId };
}

export function deleteSecurityGroupRule(t: AwsTopology, groupId: string, direction: Direction, ruleId: string): Result {
  const group = t.securityGroups.find((g) => g.id === groupId);
  if (!group) return noGroup(groupId);
  if (!group[direction].some((r) => r.id === ruleId)) return noRule(ruleId);
  return { topology: { ...t, securityGroups: replace(t.securityGroups, groupId, { [direction]: group[direction].filter((r) => r.id !== ruleId) }) } };
}

/**
 * Is new traffic allowed? The rules of all the groups are added together, there are no deny rules and no order, and traffic no rule allows
 * is blocked. Replies aren't checked at all: security groups are stateful.
 * https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html
 * `remoteGroups` are the security groups of the other end, when it's reached by its private address. Rules that name a group need them.
 */
export function securityGroupVerdict(t: AwsTopology, groups: SecurityGroup[], direction: Direction, sample: TrafficSample & { remoteGroups?: string[] }): { allowed: boolean; matches: { group: SecurityGroup; rule: SecurityGroupRule }[] } {
  const covers = (peer: RulePeer): boolean =>
    "cidr" in peer ? cidrContains(peer.cidr, sample.remoteIp)
      : "groupId" in peer ? !!sample.remoteGroups?.includes(peer.groupId)
        : !!findPrefixList(t, peer.prefixListId)?.entries.some((e) => cidrContains(e.cidr, sample.remoteIp));
  const matches = groups.flatMap((group) => group[direction].filter((r) => matchesTraffic(r, sample) && covers(r.peer)).map((rule) => ({ group, rule })));
  return { allowed: matches.length > 0, matches };
}

/** For `validate`: what the actions above would have refused, and VPCs without a default group. */
export function securityGroupProblems(t: AwsTopology): (AwsError | null)[] {
  const problems: (AwsError | null)[] = t.vpcs.filter((v) => !t.securityGroups.some((g) => g.vpcId === v.id && isDefaultGroup(g)))
    .map((v) => refuse("InvalidGroup.NotFound", `${v.id} has no default security group`).error);
  t.securityGroups.forEach((g, i) => {
    if (!t.vpcs.some((v) => v.id === g.vpcId)) { problems.push(noVpc(g.vpcId).error); return; }
    problems.push(nameProblem({ ...t, securityGroups: t.securityGroups.slice(0, i) }, g));
    for (const d of ["inbound", "outbound"] as const) g[d].forEach((r, j) => problems.push(checkRule(t, g, r, g[d].slice(0, j), true).error ?? null));
  });
  return problems;
}
