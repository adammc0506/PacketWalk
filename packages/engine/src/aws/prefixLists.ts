// Customer-managed prefix lists: a named set of CIDR blocks that security group rules can use. IPv4 only.
import { canonicalCidr } from "./cidr";
import { noPrefixList, QUOTAS, replace } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { ruleCount } from "./securityGroups";
import { labelOf, newId, type AwsTopology, type PrefixList, type SecurityGroup } from "./topology";

export type PrefixListEntry = PrefixList["entries"][number];

/** Name and size: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateManagedPrefixList.html and, for the size, amazon-vpc-limits.html */
function shapeProblem(p: { name: string; maxEntries: number; entries: PrefixListEntry[] }): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  if (!p.name) return { code: "MissingParameter", message: "The request must contain the parameter PrefixListName." };
  if (p.name.length > 255) return bad("The prefix list name is longer than 255 characters.");
  if (p.name.startsWith("com.amazonaws")) return bad("A prefix list name can't start with com.amazonaws: those are AWS-managed prefix lists.");
  if (!Number.isInteger(p.maxEntries) || p.maxEntries < 1 || p.maxEntries > QUOTAS.entriesPerPrefixList) return bad(`Max entries must be a whole number from 1 to ${QUOTAS.entriesPerPrefixList}.`);
  const broken = p.entries.find((e) => !canonicalCidr(e.cidr));
  if (broken) return bad(`'${broken.cidr.trim()}' isn't an IPv4 CIDR block, such as 203.0.113.0/24.`);
  if (p.entries.some((e) => (e.description?.trim().length ?? 0) > 255)) return bad("An entry's description is longer than 255 characters.");
  return p.entries.length > p.maxEntries ? bad(`The prefix list has ${p.entries.length} entries, more than its maximum of ${p.maxEntries}. Resize it first.`) : null;
}

const stored = (entries: PrefixListEntry[]): PrefixListEntry[] =>
  entries.map((e) => ({ cidr: canonicalCidr(e.cidr)!, ...(e.description?.trim() ? { description: e.description.trim() } : {}) }));

export function createPrefixList(t: AwsTopology, input: { name: string; maxEntries: number; entries?: PrefixListEntry[] }): Result {
  // The error-code page has no code for this quota.
  if (t.prefixLists.length >= QUOTAS.prefixListsPerRegion) return refuse("ResourceLimitExceeded", `The default quota of ${QUOTAS.prefixListsPerRegion} prefix lists per Region has been reached.`);
  const shape = { name: input.name.trim(), maxEntries: input.maxEntries, entries: input.entries ?? [] };
  const problem = shapeProblem(shape);
  if (problem) return { error: problem };
  const list: PrefixList = { id: newId("pl"), tags: [], ...shape, entries: stored(shape.entries), version: 1 };
  return { topology: { ...t, prefixLists: [...t.prefixLists, list] }, id: list.id };
}

export const groupsUsingList = (t: AwsTopology, id: string): SecurityGroup[] =>
  t.securityGroups.filter((g) => [...g.inbound, ...g.outbound].some((r) => "prefixListId" in r.peer && r.peer.prefixListId === id));

/**
 * Change the entries, which makes a new version. Everything that uses the list follows the latest one.
 * https://docs.aws.amazon.com/vpc/latest/userguide/managed-prefix-lists.html
 */
export function setPrefixListEntries(t: AwsTopology, id: string, entries: PrefixListEntry[]): Result {
  const list = t.prefixLists.find((p) => p.id === id);
  if (!list) return noPrefixList(id);
  const problem = shapeProblem({ ...list, entries });
  if (problem) return { error: problem };
  return { topology: { ...t, prefixLists: replace(t.prefixLists, id, { entries: stored(entries), version: list.version + 1 }) } };
}

/** The new size counts in every rule that uses the list. If one can't take it, nothing changes: https://docs.aws.amazon.com/vpc/latest/userguide/work-with-cust-managed-prefix-lists.html */
export function resizePrefixList(t: AwsTopology, id: string, maxEntries: number): Result {
  const list = t.prefixLists.find((p) => p.id === id);
  if (!list) return noPrefixList(id);
  const problem = shapeProblem({ ...list, maxEntries });
  if (problem) return { error: problem };
  const next = { ...t, prefixLists: replace(t.prefixLists, id, { maxEntries }) };
  const full = groupsUsingList(t, id).filter((g) => [g.inbound, g.outbound].some((rules) => ruleCount(next, rules) > QUOTAS.rulesPerSecurityGroup));
  if (maxEntries > list.maxEntries && full.length) return refuse("RulesPerSecurityGroupLimitExceeded", `${full.map(labelOf).join(", ")} can't take a list of ${maxEntries}: a security group has room for ${QUOTAS.rulesPerSecurityGroup} rules in each direction, and the list counts as its maximum size.`);
  return { topology: next };
}

/** Only once nothing refers to it (same page). */
export function deletePrefixList(t: AwsTopology, id: string): Result {
  if (!t.prefixLists.some((p) => p.id === id)) return noPrefixList(id);
  const users = groupsUsingList(t, id);
  if (users.length) return refuse("DependencyViolation", `The prefix list '${id}' is in use: remove it from the rules of ${users.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, prefixLists: t.prefixLists.filter((p) => p.id !== id) } };
}

export const prefixListProblems = (t: AwsTopology): (AwsError | null)[] => t.prefixLists.map(shapeProblem);
