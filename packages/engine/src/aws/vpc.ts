// VPC, subnet and route table actions. Each returns a new topology or the refusal AWS would give; none changes its input.
import { iamProblems } from "./iam";
import { accountView } from "./accounts";
import { roleProblems } from "./iamRoles";
import { repositoryProblems } from "./codeCommit";
import { pipelineProblems } from "./codePipeline";
import { organizationProblems } from "./organizations";
import type { Cidr } from "../shared/ip";
import { canonicalCidr, cidrCovers, subnetCidrProblem, vpcCidrProblem } from "./cidr";
import { refuse, type AwsError, type Result } from "./errors";
import { nameTag, noSubnet, noTable, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { newDefaultNetworkAcl, newDefaultSecurityGroup } from "./defaults";
import { hostedZoneProblems, zoneTagProblem } from "./hostedZones";
import { resolverProblems, resolverTagProblem } from "./resolver";
import { dnsProblems } from "./dns";
import { loadBalancerProblems } from "./loadBalancers";
import { wafProblems } from "./waf";
import { distributionProblems } from "./cloudfront";
import { networkFirewallProblems } from "./networkFirewall";
import { elasticIpProblems } from "./elasticIps";
import { instanceProblems, instancesInVpc } from "./instances";
import { internetGatewayProblems } from "./internetGateways";
import { natGatewayProblems, natGatewaysInVpc } from "./natGateways";
import { networkAclProblems } from "./networkAcls";
import { newCidrAndPeerings, peeringProblems, peeringsOf, requestFromAbroad } from "./peering";
import { bucketProblems } from "./buckets";
import { interfaceEndpointProblems } from "./interfaceEndpoints";
import { vpcEndpointProblems } from "./vpcEndpoints";
import { prefixListProblems } from "./prefixLists";
import { routeProblems } from "./routeActions";
import { edgeGatewayOf, routesOf } from "./routes";
import { securityGroupProblems } from "./securityGroups";
import { directConnectProblems } from "./directConnect";
import { vpnGatewayOf, vpnProblems, withoutAttachment } from "./vpn";
import { attachmentsInVpc, transitGatewayProblems } from "./transitGateways";
import { resourceShareProblems } from "./resourceShares";
import { AVAILABILITY_ZONES, interfaceEndpoints, labelOf, newId, type AwsTopology, type Instance, type Resource, type RouteTable, type Subnet, type Tag, type Vpc, type VpcEndpoint } from "./topology";

/**
 * A new VPC comes with its main route table, its default security group and its default network ACL:
 * https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html, default-security-group.html and default-network-acl.html
 */
export function createVpc(t: AwsTopology, input: { name?: string; cidr: string }): Result {
  if (t.vpcs.length >= QUOTAS.vpcsPerRegion) return refuse("VpcLimitExceeded", `The maximum number of VPCs has been reached (${QUOTAS.vpcsPerRegion} per Region by default).`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const problem = vpcCidrProblem(input.cidr);
  if (problem) return { error: problem };
  const main: RouteTable = { id: newId("rtb"), tags: [], vpcId: newId("vpc"), routes: [] };
  const acl = newDefaultNetworkAcl(main.vpcId, newId("acl"));
  const group = newDefaultSecurityGroup(main.vpcId, newId("sg"), [newId("sgr"), newId("sgr")]);
  const vpc: Vpc = { id: main.vpcId, tags: nameTag(input.name), cidrs: [canonicalCidr(input.cidr)!], mainRouteTableId: main.id, defaultNetworkAclId: acl.id };
  return { topology: {
    ...t, vpcs: [...t.vpcs, vpc], routeTables: [...t.routeTables, main],
    securityGroups: [...t.securityGroups, group], networkAcls: [...t.networkAcls, acl],
  }, id: vpc.id };
}

/**
 * Refused until its instances are terminated and its NAT gateways, transit gateway attachments, interface endpoints, Resolver endpoints, load balancers and firewalls deleted. Deletes the VPC's subnets, route tables, security groups, network ACLs, gateway endpoints and internet gateway with it, as the
 * console does (the API and CLI ask for them to be deleted first):
 * https://docs.aws.amazon.com/vpc/latest/userguide/delete-vpc.html
 * Its peering connections go too: https://docs.aws.amazon.com/vpc/latest/peering/delete-vpc-peering-connection.html, which says so of active ones, and of requests to
 * another account. A request from another account has to be rejected first (see `requestFromAbroad`). A custom DHCP option set stays: "If you delete a VPC, the DHCP option set that is associated with the VPC is disassociated" (DHCPOptionSetConcepts.html, VPC user guide). We do the same with a request inside the account. Routes to them, and rules that name the VPC's groups, stay in the other VPC.
 * Its virtual private gateway is only detached: of a VPN connection the page says "we recommend that you keep the Site-to-Site VPN connection and the gateways" for use with another VPC.
 * Target groups aren't mentioned there either, and none of their pages says what happens to them: here they stay, without their VPC.
 * delete-vpc.html doesn't mention Route 53 private hosted zones, and a zone can't lose its last VPC (API_DisassociateVPCFromHostedZone.html): a zone here keeps the association with a VPC that's gone, and so does a Resolver rule.
 */
export function deleteVpc(t: AwsTopology, id: string): Result {
  if (!t.vpcs.some((v) => v.id === id)) return noVpc(id);
  const first = whatToRemove(instancesInVpc(t, id), [...natGatewaysInVpc(t, id), ...attachmentsInVpc(t, id), ...[...interfaceEndpoints(t), ...t.resolverEndpoints, ...t.loadBalancers, ...t.networkFirewalls].filter((e) => e.vpcId === id)]);
  if (first) return refuse("DependencyViolation", `The vpc '${id}' has dependencies and cannot be deleted. ${first}`);
  const request = requestFromAbroad(t, id);
  if (request) return refuse("DependencyViolation", `The vpc '${id}' has dependencies and cannot be deleted. ${labelOf(request)} is a peering request from another account that waits for an answer. Reject it first.`);
  const peerings = peeringsOf(t, id);
  const vgw = vpnGatewayOf(t, id);
  return { topology: {
    ...(vgw ? withoutAttachment(t, vgw.id) : t), vpcs: t.vpcs.filter((v) => v.id !== id), peeringConnections: t.peeringConnections.filter((p) => !peerings.includes(p)), internetGateways: t.internetGateways.filter((g) => g.vpcId !== id),
    subnets: t.subnets.filter((s) => s.vpcId !== id), routeTables: t.routeTables.filter((r) => r.vpcId !== id),
    securityGroups: t.securityGroups.filter((g) => g.vpcId !== id), networkAcls: t.networkAcls.filter((a) => a.vpcId !== id),
    vpcEndpoints: t.vpcEndpoints.filter((e) => e.vpcId !== id),
  } };
}

/** "Terminate x, y, and delete z first.", or "" when there's nothing in the way. */
function whatToRemove(instances: Instance[], deletes: Resource[]): string {
  const names = (list: Resource[]) => list.map(labelOf).join(", ");
  if (instances.length) return `Terminate ${names(instances)}${deletes.length ? `, and delete ${names(deletes)}` : ""} first.`;
  return deletes.length ? `Delete ${names(deletes)} first.` : "";
}

/** Add a secondary CIDR block. Its local route appears in every route table of the VPC (see `routesOf`). */
export function associateVpcCidr(t: AwsTopology, vpcId: string, cidr: string): Result {
  const vpc = t.vpcs.find((v) => v.id === vpcId);
  if (!vpc) return noVpc(vpcId);
  const problem = vpcCidrProblem(cidr, vpc.cidrs, t.routeTables.filter((r) => r.vpcId === vpcId));
  if (problem) return { error: problem };
  // The error-code page has no code for this quota.
  if (vpc.cidrs.length >= QUOTAS.cidrsPerVpc) return refuse("ResourceLimitExceeded", `${vpcId} already has ${QUOTAS.cidrsPerVpc} IPv4 CIDR blocks, the default quota. The primary block counts.`);
  // Its local route has to fit in every route table: "You cannot associate a CIDR block if this results in you exceeding your quotas" (vpc-cidr-blocks.html).
  const full = t.routeTables.find((r) => r.vpcId === vpcId && routesOf(t, r).filter((x) => !x.propagated).length >= QUOTAS.routesPerRouteTable);
  if (full) return refuse("RouteLimitExceeded", `${labelOf(full)} has reached the default quota of ${QUOTAS.routesPerRouteTable} routes, so it has no room for the local route of ${canonicalCidr(cidr)}.`);
  const peered = newCidrAndPeerings(t, vpcId, canonicalCidr(cidr)!);
  if (peered.error) return { error: peered.error };
  return { topology: { ...t, vpcs: replace(t.vpcs, vpcId, { cidrs: [...vpc.cidrs, canonicalCidr(cidr)!] }), peeringConnections: t.peeringConnections.map((p) => (peered.fails.includes(p.id) ? { ...p, status: "failed" } : p)) } };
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

/** Refused while the subnet has network interfaces, so also while an instance there is stopped, or a NAT gateway, a transit gateway attachment, an interface endpoint, a Resolver endpoint, a load balancer or a firewall endpoint is in it: https://docs.aws.amazon.com/vpc/latest/userguide/subnet-deleting.html */
export function deleteSubnet(t: AwsTopology, id: string): Result {
  if (!t.subnets.some((s) => s.id === id)) return noSubnet(id);
  const first = whatToRemove(t.instances.filter((i) => i.subnetId === id), t.natGateways.filter((n) => n.availabilityMode === "zonal" && n.subnetId === id));
  const attached: Resource[] = [...t.transitGatewayAttachments, ...interfaceEndpoints(t), ...t.resolverEndpoints, ...t.loadBalancers, ...t.networkFirewalls].filter((a) => a.interfaces.some((n) => n.subnetId === id));
  if (first) return refuse("DependencyViolation", `The subnet '${id}' has dependencies and cannot be deleted. ${first}`);
  if (attached.length) return refuse("DependencyViolation", `The subnet '${id}' has dependencies and cannot be deleted. ${attached.map(labelOf).join(", ")} has a network interface in it: take the subnet out of it, or delete it, first.`);
  return { topology: { ...t, subnets: t.subnets.filter((s) => s.id !== id) } };
}

/** "Edit subnet settings". New instances only; the ones already there keep what they have: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifySubnetAttribute.html */
export function setAutoAssignPublicIp(t: AwsTopology, id: string, on: boolean): Result {
  if (!t.subnets.some((s) => s.id === id)) return noSubnet(id);
  return { topology: { ...t, subnets: replace(t.subnets, id, { mapPublicIpOnLaunch: on }) } };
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

/** Not the main one, and not while subnets are associated: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteRouteTable.html. Nor while a gateway is: "only if it has no associations" (subnet-route-tables.html, VPC user guide). That page doesn't mention gateway endpoints: here the table leaves theirs. */
export function deleteRouteTable(t: AwsTopology, id: string): Result {
  if (!t.routeTables.some((r) => r.id === id)) return noTable(id);
  if (t.vpcs.some((v) => v.mainRouteTableId === id)) return refuse("DependencyViolation", `${id} is the main route table of its VPC, which can't be deleted. Make another table the main one first.`);
  const used = t.subnets.filter((s) => s.routeTableId === id);
  if (used.length) return refuse("DependencyViolation", `The routeTable '${id}' has dependencies and cannot be deleted. Disassociate ${used.map(labelOf).join(", ")} first.`);
  const edge = t.internetGateways.find((g) => g.routeTableId === id);
  if (edge) return refuse("DependencyViolation", `The routeTable '${id}' has dependencies and cannot be deleted. Remove its edge association with ${labelOf(edge)} first.`);
  return { topology: { ...t, routeTables: t.routeTables.filter((r) => r.id !== id), vpcEndpoints: t.vpcEndpoints.map((e): VpcEndpoint => (e.routeTableIds.includes(id) ? { ...e, routeTableIds: e.routeTableIds.filter((x) => x !== id) } : e)) } };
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
  // "You can't set a gateway route table as the main route table": https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html
  const edge = edgeGatewayOf(t, rt);
  if (edge) return refuse("InvalidParameterValue", `${routeTableId} is the gateway route table of ${labelOf(edge)}, which can't be the main route table.`);
  return { topology: { ...t, vpcs: replace(t.vpcs, rt.vpcId, { mainRouteTableId: rt.id }) } };
}

/** Replace all of a resource's tags. */
export function setTags(t: AwsTopology, id: string, tags: Tag[]): Result {
  const problem = t.hostedZones.some((z) => z.id === id) ? zoneTagProblem(tags) : [...t.resolverEndpoints, ...t.resolverRules].some((r) => r.id === id) ? resolverTagProblem(tags) : tagProblem(tags);
  if (problem) return { error: problem };
  const set = <T extends Resource>(list: T[]): T[] => list.map((x) => (x.id === id ? { ...x, tags } : x));
  return { topology: {
    ...t, vpcs: set(t.vpcs), subnets: set(t.subnets), routeTables: set(t.routeTables),
    securityGroups: set(t.securityGroups), networkAcls: set(t.networkAcls), prefixLists: set(t.prefixLists), dhcpOptions: set(t.dhcpOptions), hostedZones: set(t.hostedZones),
    internetGateways: set(t.internetGateways), natGateways: set(t.natGateways), peeringConnections: set(t.peeringConnections), transitGateways: set(t.transitGateways), transitGatewayAttachments: set(t.transitGatewayAttachments), transitGatewayVpnAttachments: set(t.transitGatewayVpnAttachments), transitGatewayDxAttachments: set(t.transitGatewayDxAttachments), transitGatewayRouteTables: set(t.transitGatewayRouteTables), resourceShares: set(t.resourceShares), customerGateways: set(t.customerGateways), vpnGateways: set(t.vpnGateways), vpnConnections: set(t.vpnConnections), dxConnections: set(t.dxConnections), virtualInterfaces: set(t.virtualInterfaces), dxGateways: set(t.dxGateways), instances: set(t.instances), elasticIps: set(t.elasticIps), vpcEndpoints: set(t.vpcEndpoints), buckets: set(t.buckets), resolverEndpoints: set(t.resolverEndpoints), resolverRules: set(t.resolverRules), loadBalancers: set(t.loadBalancers), targetGroups: set(t.targetGroups), webAcls: set(t.webAcls), ipSets: set(t.ipSets), distributions: set(t.distributions), networkFirewalls: set(t.networkFirewalls), firewallPolicies: set(t.firewallPolicies), firewallRuleGroups: set(t.firewallRuleGroups), iamUsers: set(t.iamUsers), iamPolicies: set(t.iamPolicies), iamRoles: set(t.iamRoles),
    repositories: set(t.repositories), pipelines: set(t.pipelines),
  } };
}

/** Everything wrong with a whole network, for ones that weren't built with the actions above (templates now, imports later). */
export function validate(all: AwsTopology): AwsError[] {
  // Names and quotas count per account.
  if (!all.whole && accountView(all) !== all) return all.organization!.accounts.flatMap((a, i) => validate({ ...accountView(all, a.id), ...(i ? { organization: undefined } : {}) }));
  const t = all;
  const problems: (AwsError | null)[] = all.whole && !all.organization ? [] : organizationProblems(all);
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
  problems.push(...iamProblems(t), ...roleProblems(t), ...securityGroupProblems(t), ...networkAclProblems(t), ...prefixListProblems(t), ...dnsProblems(t), ...hostedZoneProblems(t), ...internetGatewayProblems(t), ...routeProblems(t), ...instanceProblems(t), ...natGatewayProblems(t), ...elasticIpProblems(t), ...peeringProblems(t), ...transitGatewayProblems(t), ...resourceShareProblems(t), ...vpnProblems(t), ...directConnectProblems(t), ...vpcEndpointProblems(t), ...interfaceEndpointProblems(t), ...bucketProblems(t), ...resolverProblems(t), ...loadBalancerProblems(t), ...wafProblems(t), ...distributionProblems(t), ...networkFirewallProblems(t), ...repositoryProblems(t), ...pipelineProblems(t));
  for (const r of [...t.vpcs, ...t.subnets, ...t.routeTables, ...t.securityGroups, ...t.networkAcls, ...t.prefixLists, ...t.dhcpOptions, ...t.internetGateways, ...t.natGateways, ...t.peeringConnections, ...t.transitGateways, ...t.transitGatewayAttachments, ...t.transitGatewayVpnAttachments, ...t.transitGatewayDxAttachments, ...t.transitGatewayRouteTables, ...t.resourceShares, ...t.customerGateways, ...t.vpnGateways, ...t.vpnConnections, ...t.dxConnections, ...t.virtualInterfaces, ...t.dxGateways, ...t.instances, ...t.elasticIps, ...t.loadBalancers, ...t.targetGroups, ...t.webAcls, ...t.ipSets, ...t.distributions, ...t.networkFirewalls, ...t.firewallPolicies, ...t.firewallRuleGroups, ...t.repositories]) problems.push(tagProblem(r.tags));
  return problems.filter((p): p is AwsError => !!p);
}
