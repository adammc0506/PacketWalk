// Network ACLs: numbered rules that allow or deny, read in order at the subnet's edge, for replies too.
import { cidrContains } from "../shared/ip";
import { canonicalCidr } from "./cidr";
import { nameTag, noAcl, noSubnet, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { matchesTraffic, trafficMatch, type TrafficSample } from "./rules";
import { labelOf, newId, type AwsTopology, type Direction, type NetworkAcl, type NetworkAclEntry, type Subnet } from "./topology";

/**
 * The last rule in each direction, which can't be changed or deleted. The API numbers it 32767, the console shows `*`.
 * https://docs.aws.amazon.com/vpc/latest/userguide/custom-network-acl.html, .../APIReference/API_CreateNetworkAcl.html (the example)
 */
export const FINAL_ENTRY: NetworkAclEntry = { number: 32767, protocol: "-1", cidr: "0.0.0.0/0", action: "deny" };
export const entryLabel = (e: NetworkAclEntry): string => (e.number === FINAL_ENTRY.number ? "*" : String(e.number));

/** The rules in the order AWS reads them, the final `*` included. */
export const entriesOf = (acl: NetworkAcl, direction: Direction): NetworkAclEntry[] => [...[...acl[direction]].sort((a, b) => a.number - b.number), FINAL_ENTRY];

export const isDefaultAcl = (t: AwsTopology, acl: NetworkAcl): boolean => t.vpcs.some((v) => v.defaultNetworkAclId === acl.id);

/**
 * The one network ACL a subnet uses: the one it was associated with, or else the VPC's default one.
 * https://docs.aws.amazon.com/vpc/latest/userguide/vpc-network-acls.html
 */
export const networkAclFor = (t: AwsTopology, subnet: Subnet): NetworkAcl | undefined => {
  const id = subnet.networkAclId ?? t.vpcs.find((v) => v.id === subnet.vpcId)?.defaultNetworkAclId;
  return t.networkAcls.find((a) => a.id === id);
};
export const subnetsOfAcl = (t: AwsTopology, acl: NetworkAcl): Subnet[] => t.subnets.filter((s) => networkAclFor(t, s)?.id === acl.id);

/** A new network ACL has only the `*` rules, so it blocks everything, and no subnet uses it yet: https://docs.aws.amazon.com/vpc/latest/userguide/create-network-acl.html */
export function createNetworkAcl(t: AwsTopology, input: { vpcId: string; name?: string }): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  if (t.networkAcls.filter((a) => a.vpcId === input.vpcId).length >= QUOTAS.networkAclsPerVpc) return refuse("NetworkAclLimitExceeded", `${input.vpcId} has reached the default quota of ${QUOTAS.networkAclsPerVpc} network ACLs.`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const acl: NetworkAcl = { id: newId("acl"), tags: nameTag(input.name), vpcId: input.vpcId, inbound: [], outbound: [] };
  return { topology: { ...t, networkAcls: [...t.networkAcls, acl] }, id: acl.id };
}

/** Not the default one, and not while subnets use it: https://docs.aws.amazon.com/vpc/latest/userguide/delete-network-acl.html */
export function deleteNetworkAcl(t: AwsTopology, id: string): Result {
  const acl = t.networkAcls.find((a) => a.id === id);
  if (!acl) return noAcl(id);
  // The error-code page has no code of its own for this.
  if (isDefaultAcl(t, acl)) return refuse("OperationNotPermitted", `${id} is the default network ACL of its VPC, which can't be deleted. You can change its rules.`);
  const used = subnetsOfAcl(t, acl);
  if (used.length) return refuse("DependencyViolation", `The networkAcl '${id}' has dependencies and cannot be deleted. Associate ${used.map(labelOf).join(", ")} with another network ACL first.`);
  return { topology: { ...t, networkAcls: t.networkAcls.filter((a) => a.id !== id) } };
}

/**
 * Give a subnet another network ACL, or (`undefined`) the VPC's default one, which is where a subnet goes when it's removed from one.
 * It has one at a time, so this replaces the old association. https://docs.aws.amazon.com/vpc/latest/userguide/network-acl-associations.html
 */
export function associateNetworkAcl(t: AwsTopology, subnetId: string, aclId: string | undefined): Result {
  const subnet = t.subnets.find((s) => s.id === subnetId);
  if (!subnet) return noSubnet(subnetId);
  const acl = aclId === undefined ? undefined : t.networkAcls.find((a) => a.id === aclId);
  if (aclId !== undefined && !acl) return noAcl(aclId);
  if (acl && acl.vpcId !== subnet.vpcId) return refuse("InvalidParameterValue", `${acl.id} and ${subnetId} belong to different VPCs.`);
  const { networkAclId: _old, ...rest } = subnet;
  const next: Subnet = acl && !isDefaultAcl(t, acl) ? { ...rest, networkAclId: acl.id } : rest;
  return { topology: { ...t, subnets: t.subnets.map((s) => (s.id === subnetId ? next : s)) } };
}

/** A rule in its stored form, or the refusal: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateNetworkAclEntry.html */
function checkEntry(input: NetworkAclEntry, others: NetworkAclEntry[]): { entry: NetworkAclEntry; error?: undefined } | { error: AwsError } {
  if (!Number.isInteger(input.number) || input.number < 1 || input.number > 32766) return refuse("InvalidParameterValue", "The rule number must be a whole number from 1 to 32766.");
  if (others.some((e) => e.number === input.number)) return refuse("NetworkAclEntryAlreadyExists", `The network ACL entry identified by ${input.number} already exists.`);
  const traffic = trafficMatch(input, "network-acl");
  if (traffic.error) return traffic;
  const cidr = canonicalCidr(input.cidr);
  if (!cidr) return refuse("InvalidParameterValue", `Value (${input.cidr.trim()}) for parameter cidrBlock is invalid. This is not a valid IPv4 CIDR block. Network ACL rules can't name a security group.`);
  // The quota page gives the maximum number of rules, and doesn't say whether the `*` rule counts. PacketWalk counts numbered rules.
  if (others.length >= QUOTAS.rulesPerNetworkAcl) return refuse("NetworkAclEntryLimitExceeded", `The network ACL has reached the default quota of ${QUOTAS.rulesPerNetworkAcl} rules in this direction.`);
  return { entry: { number: input.number, ...traffic.match, cidr, action: input.action } };
}

export function addNetworkAclEntry(t: AwsTopology, aclId: string, direction: Direction, input: NetworkAclEntry): Result {
  const acl = t.networkAcls.find((a) => a.id === aclId);
  if (!acl) return noAcl(aclId);
  const checked = checkEntry(input, acl[direction]);
  if (checked.error) return { error: checked.error };
  return { topology: { ...t, networkAcls: replace(t.networkAcls, aclId, { [direction]: [...acl[direction], checked.entry] }) } };
}

const noEntry = (number: number) => refuse("InvalidNetworkAclEntry.NotFound", `The network ACL entry identified by ${number} does not exist`);

/** Edit a rule as the console does: the old rule is removed and a new one added. https://docs.aws.amazon.com/vpc/latest/userguide/create-network-acl.html */
export function editNetworkAclEntry(t: AwsTopology, aclId: string, direction: Direction, number: number, input: NetworkAclEntry): Result {
  const acl = t.networkAcls.find((a) => a.id === aclId);
  if (!acl) return noAcl(aclId);
  if (!acl[direction].some((e) => e.number === number)) return noEntry(number);
  const others = acl[direction].filter((e) => e.number !== number);
  const checked = checkEntry(input, others);
  if (checked.error) return { error: checked.error };
  return { topology: { ...t, networkAcls: replace(t.networkAcls, aclId, { [direction]: [...others, checked.entry] }) } };
}

export function deleteNetworkAclEntry(t: AwsTopology, aclId: string, direction: Direction, number: number): Result {
  const acl = t.networkAcls.find((a) => a.id === aclId);
  if (!acl) return noAcl(aclId);
  if (!acl[direction].some((e) => e.number === number)) return noEntry(number);
  return { topology: { ...t, networkAcls: replace(t.networkAcls, aclId, { [direction]: acl[direction].filter((e) => e.number !== number) }) } };
}

/**
 * The first rule that matches decides, lowest number first, and `*` denies the rest. Stateless: check replies with a sample of their own.
 * Only for traffic that enters or leaves the subnet. https://docs.aws.amazon.com/vpc/latest/userguide/vpc-network-acls.html
 */
export function networkAclVerdict(acl: NetworkAcl, direction: Direction, sample: TrafficSample): { allowed: boolean; entry: NetworkAclEntry } {
  const entry = entriesOf(acl, direction).find((e) => matchesTraffic(e, sample) && cidrContains(e.cidr, sample.remoteIp))!;
  return { allowed: entry.action === "allow", entry };
}

/** For `validate`: what the actions above would have refused, and VPCs without their default network ACL. */
export function networkAclProblems(t: AwsTopology): (AwsError | null)[] {
  const problems: (AwsError | null)[] = t.vpcs.filter((v) => !t.networkAcls.some((a) => a.id === v.defaultNetworkAclId && a.vpcId === v.id)).map((v) => noAcl(v.defaultNetworkAclId).error);
  for (const a of t.networkAcls) {
    if (!t.vpcs.some((v) => v.id === a.vpcId)) problems.push(noVpc(a.vpcId).error);
    for (const d of ["inbound", "outbound"] as const) a[d].forEach((e, i) => problems.push(checkEntry(e, a[d].slice(0, i)).error ?? null));
  }
  for (const s of t.subnets) if (s.networkAclId) problems.push(associateNetworkAcl(t, s.id, s.networkAclId).error ?? null);
  return problems;
}
