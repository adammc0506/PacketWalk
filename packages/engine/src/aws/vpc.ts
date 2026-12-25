// VPC, subnet and route table actions. Each returns a new topology or the refusal AWS would give; none changes its input.
import type { Cidr } from "../shared/ip";
import { canonicalCidr, cidrCovers, subnetCidrProblem, vpcCidrProblem } from "./cidr";
import { refuse, type AwsError, type Result } from "./errors";
import { AVAILABILITY_ZONES, labelOf, newId, type AwsTopology, type Resource, type RouteTable, type Subnet, type Tag, type Vpc } from "./topology";

/** Default quotas. AWS raises them on request; PacketWalk doesn't. https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html */
export const QUOTAS = { vpcsPerRegion: 5, subnetsPerVpc: 200, cidrsPerVpc: 5, routeTablesPerVpc: 200 } as const;

const nameTag = (name?: string): Tag[] => (name?.trim() ? [{ key: "Name", value: name.trim() }] : []);
const noVpc = (id: string) => refuse("InvalidVpcID.NotFound", `The vpc ID '${id}' does not exist`);
const noSubnet = (id: string) => refuse("InvalidSubnetID.NotFound", `The subnet ID '${id}' does not exist`);
const noTable = (id: string) => refuse("InvalidRouteTableID.NotFound", `The routeTable ID '${id}' does not exist`);

const replace = <T extends Resource>(list: T[], id: string, change: Partial<T>): T[] => list.map((x) => (x.id === id ? { ...x, ...change } : x));

/** A new VPC comes with its main route table: https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html */
export function createVpc(t: AwsTopology, input: { name?: string; cidr: string }): Result {
  if (t.vpcs.length >= QUOTAS.vpcsPerRegion) return refuse("VpcLimitExceeded", `The maximum number of VPCs has been reached (${QUOTAS.vpcsPerRegion} per Region by default).`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const problem = vpcCidrProblem(input.cidr);
  if (problem) return { error: problem };
  const main: RouteTable = { id: newId("rtb"), tags: [], vpcId: newId("vpc"), routes: [] };
  const vpc: Vpc = { id: main.vpcId, tags: nameTag(input.name), cidrs: [canonicalCidr(input.cidr)!], mainRouteTableId: main.id };
  return { topology: { ...t, vpcs: [...t.vpcs, vpc], routeTables: [...t.routeTables, main] }, id: vpc.id };
}

/**
 * Deletes the VPC's subnets and route tables with it, as the console does (the API and CLI ask for them to be deleted first):
 * https://docs.aws.amazon.com/vpc/latest/userguide/delete-vpc.html
 */
export function deleteVpc(t: AwsTopology, id: string): Result {
  if (!t.vpcs.some((v) => v.id === id)) return noVpc(id);
  return { topology: {
    ...t, vpcs: t.vpcs.filter((v) => v.id !== id),
    subnets: t.subnets.filter((s) => s.vpcId !== id), routeTables: t.routeTables.filter((r) => r.vpcId !== id),
  } };
}

/** Add a secondary CIDR block. Its local route appears in every route table of the VPC (see `routesOf`). */
export function associateVpcCidr(t: AwsTopology, vpcId: string, cidr: string): Result {
  const vpc = t.vpcs.find((v) => v.id === vpcId);
  if (!vpc) return noVpc(vpcId);
  const problem = vpcCidrProblem(cidr, vpc.cidrs, t.routeTables.filter((r) => r.vpcId === vpcId));
  if (problem) return { error: problem };
  // The error-code page has no code for this quota.
  if (vpc.cidrs.length >= QUOTAS.cidrsPerVpc) return refuse("ResourceLimitExceeded", `${vpcId} already has ${QUOTAS.cidrsPerVpc} IPv4 CIDR blocks, the default quota. The primary block counts.`);
  return { topology: { ...t, vpcs: replace(t.vpcs, vpcId, { cidrs: [...vpc.cidrs, canonicalCidr(cidr)!] }) } };
}

/**
 * Remove a secondary CIDR block. Never the primary one, and only once its subnets are gone:
 * https://docs.aws.amazon.com/vpc/latest/userguide/add-ipv4-cidr.html
 */
export function disassociateVpcCidr(t: AwsTopology, vpcId: string, cidr: Cidr): Result {
  const vpc = t.vpcs.find((v) => v.id === vpcId);
  if (!vpc) return noVpc(vpcId);
  if (!vpc.cidrs.includes(cidr)) return refuse("InvalidParameterValue", `${cidr} isn't associated with ${vpcId}.`);
  if (vpc.cidrs[0] === cidr) return refuse("OperationNotPermitted", `${cidr} is the primary CIDR block of ${vpcId}. You can't disassociate the block the VPC was created with.`);
  const inside = t.subnets.filter((s) => s.vpcId === vpcId && cidrCovers(cidr, s.cidr));
  if (inside.length) return refuse("DependencyViolation", `${cidr} has dependent resources: delete ${inside.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, vpcs: replace(t.vpcs, vpcId, { cidrs: vpc.cidrs.filter((c) => c !== cidr) }) } };
}

/**
 * Without a zone AWS chooses one, and doesn't promise a different one each time
 * (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateSubnet.html). PacketWalk always takes the first.
 */
export function createSubnet(t: AwsTopology, input: { vpcId: string; name?: string; az?: string; cidr: string }): Result {
  const vpc = t.vpcs.find((v) => v.id === input.vpcId);
  if (!vpc) return noVpc(input.vpcId);
  const az = input.az || AVAILABILITY_ZONES[0];
  if (!AVAILABILITY_ZONES.includes(az)) return refuse("InvalidZone.NotFound", `The Availability Zone '${az}' does not exist. Use one of ${AVAILABILITY_ZONES.join(", ")}.`);
  const siblings = t.subnets.filter((s) => s.vpcId === vpc.id);
  if (siblings.length >= QUOTAS.subnetsPerVpc) return refuse("SubnetLimitExceeded", `${vpc.id} has reached the default quota of ${QUOTAS.subnetsPerVpc} subnets.`);
  const problem = tagProblem(nameTag(input.name)) ?? subnetCidrProblem(input.cidr, vpc, siblings);
  if (problem) return { error: problem };
  const subnet: Subnet = { id: newId("subnet"), tags: nameTag(input.name), vpcId: vpc.id, az, cidr: canonicalCidr(input.cidr)! };
  return { topology: { ...t, subnets: [...t.subnets, subnet] }, id: subnet.id };
}

/** Refused while the subnet has network interfaces, which arrive with instances in step 1.3: https://docs.aws.amazon.com/vpc/latest/userguide/subnet-deleting.html */
export function deleteSubnet(t: AwsTopology, id: string): Result {
  if (!t.subnets.some((s) => s.id === id)) return noSubnet(id);
  return { topology: { ...t, subnets: t.subnets.filter((s) => s.id !== id) } };
}

export function createRouteTable(t: AwsTopology, input: { vpcId: string; name?: string }): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  // "The main route table counts toward this quota."
  if (t.routeTables.filter((r) => r.vpcId === input.vpcId).length >= QUOTAS.routeTablesPerVpc) return refuse("RouteTableLimitExceeded", `${input.vpcId} has reached the default quota of ${QUOTAS.routeTablesPerVpc} route tables.`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const rt: RouteTable = { id: newId("rtb"), tags: nameTag(input.name), vpcId: input.vpcId, routes: [] };
  return { topology: { ...t, routeTables: [...t.routeTables, rt] }, id: rt.id };
}

/** Not the main one, and not while subnets are associated: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteRouteTable.html */
export function deleteRouteTable(t: AwsTopology, id: string): Result {
  if (!t.routeTables.some((r) => r.id === id)) return noTable(id);
  if (t.vpcs.some((v) => v.mainRouteTableId === id)) return refuse("DependencyViolation", `${id} is the main route table of its VPC, which can't be deleted. Make another table the main one first.`);
  const used = t.subnets.filter((s) => s.routeTableId === id);
  if (used.length) return refuse("DependencyViolation", `The routeTable '${id}' has dependencies and cannot be deleted. Disassociate ${used.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, routeTables: t.routeTables.filter((r) => r.id !== id) } };
}

/**
 * Associate a subnet with a table, or with none (`undefined`): then it follows the main table again.
 * A subnet has one table at a time, so this replaces any association it has.
 * https://docs.aws.amazon.com/vpc/latest/userguide/create-vpc-route-table.html
 * Same VPC only: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-ec2-subnetroutetableassociation.html
 */
export function associateRouteTable(t: AwsTopology, subnetId: string, routeTableId: string | undefined): Result {
  const subnet = t.subnets.find((s) => s.id === subnetId);
  if (!subnet) return noSubnet(subnetId);
  if (routeTableId) {
    const rt = t.routeTables.find((r) => r.id === routeTableId);
    if (!rt) return noTable(routeTableId);
    if (rt.vpcId !== subnet.vpcId) return refuse("InvalidParameterValue", `${routeTableId} and ${subnetId} belong to different VPCs.`);
  }
  const { routeTableId: _old, ...rest } = subnet;
  return { topology: { ...t, subnets: t.subnets.map((s) => (s.id === subnetId ? { ...rest, ...(routeTableId ? { routeTableId } : {}) } : s)) } };
}

/** "Set main route table". Subnets without an explicit association move to it: https://docs.aws.amazon.com/vpc/latest/userguide/Route_Replacing_Main_Table.html */
export function setMainRouteTable(t: AwsTopology, routeTableId: string): Result {
  const rt = t.routeTables.find((r) => r.id === routeTableId);
  if (!rt) return noTable(routeTableId);
  return { topology: { ...t, vpcs: replace(t.vpcs, rt.vpcId, { mainRouteTableId: rt.id }) } };
}

/** Limits on tags: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_Tags.html */
export function tagProblem(tags: Tag[]): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  if (tags.length > 50) return { code: "TagLimitExceeded", message: "A resource can have at most 50 tags." };
  const length = (s: string) => [...s].length;
  for (const { key, value } of tags) {
    if (!key) return bad("Tag keys can't be empty.");
    if (length(key) > 128) return bad(`Tag key '${key.slice(0, 20)}...' is longer than 128 characters.`);
    if (length(value) > 256) return bad(`The value of tag '${key}' is longer than 256 characters.`);
    if (key.startsWith("aws:")) return bad(`Tag key '${key}' starts with aws:, which is reserved for AWS use.`);
  }
  const keys = tags.map((g) => g.key);
  const twice = keys.find((k, i) => keys.indexOf(k) !== i);
  return twice === undefined ? null : bad(`Tag key '${twice}' is there twice. Each key can have only one value (keys are case-sensitive).`);
}

/** Replace all of a resource's tags. */
export function setTags(t: AwsTopology, id: string, tags: Tag[]): Result {
  const problem = tagProblem(tags);
  if (problem) return { error: problem };
  return { topology: { ...t, vpcs: replace(t.vpcs, id, { tags }), subnets: replace(t.subnets, id, { tags }), routeTables: replace(t.routeTables, id, { tags }) } };
}

/** Everything wrong with a whole network, for ones that weren't built with the actions above (templates now, imports later). */
export function validate(t: AwsTopology): AwsError[] {
  const problems: (AwsError | null)[] = [];
  const add = (r: { error?: AwsError }) => problems.push(r.error ?? null);
  for (const v of t.vpcs) {
    v.cidrs.forEach((c, i) => problems.push(vpcCidrProblem(c, v.cidrs.slice(0, i))));
    if (!t.routeTables.some((r) => r.id === v.mainRouteTableId && r.vpcId === v.id)) add(noTable(v.mainRouteTableId));
  }
  for (const r of t.routeTables) if (!t.vpcs.some((v) => v.id === r.vpcId)) add(noVpc(r.vpcId));
  t.subnets.forEach((s, i) => {
    const vpc = t.vpcs.find((v) => v.id === s.vpcId);
    if (!vpc) { add(noVpc(s.vpcId)); return; }
    if (!AVAILABILITY_ZONES.includes(s.az)) add(refuse("InvalidZone.NotFound", `The Availability Zone '${s.az}' does not exist.`));
    problems.push(subnetCidrProblem(s.cidr, vpc, t.subnets.slice(0, i).filter((x) => x.vpcId === vpc.id)));
    if (s.routeTableId) { const r = associateRouteTable(t, s.id, s.routeTableId); if (r.error) add(r); }
  });
  for (const r of [...t.vpcs, ...t.subnets, ...t.routeTables]) problems.push(tagProblem(r.tags));
  return problems.filter((p): p is AwsError => !!p);
}
