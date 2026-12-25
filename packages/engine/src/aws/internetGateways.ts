// Internet gateways: created on their own, then attached to one VPC. They do nothing until a route points at them.
import { nameTag, noGateway, noTable, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { isPrivateNat } from "./natGateways";
import { instancesInVpc, publicIpOf } from "./instances";
import { gatewayRouteProblem } from "./routeActions";
import { isMain, routesOf } from "./routes";
import { labelOf, newId, type AwsTopology, type InternetGateway } from "./topology";

export const gatewayOf = (t: AwsTopology, vpcId: string): InternetGateway | undefined => t.internetGateways.find((g) => g.vpcId === vpcId);

/** It starts detached: https://docs.aws.amazon.com/vpc/latest/userguide/working-with-igw.html */
export function createInternetGateway(t: AwsTopology, input: { name?: string } = {}): Result {
  if (t.internetGateways.length >= QUOTAS.internetGatewaysPerRegion) return refuse("InternetGatewayLimitExceeded", `The maximum number of internet gateways has been reached (${QUOTAS.internetGatewaysPerRegion} per Region by default).`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const igw: InternetGateway = { id: newId("igw"), tags: nameTag(input.name) };
  return { topology: { ...t, internetGateways: [...t.internetGateways, igw] }, id: igw.id };
}

/**
 * "You can attach only one internet gateway to a VPC at a time": https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html
 * and "you also cannot attach an internet gateway to more than one VPC at a time": Resource.AlreadyAssociated on
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html, which has no code of its own for the first.
 */
export function attachInternetGateway(t: AwsTopology, id: string, vpcId: string): Result {
  const igw = t.internetGateways.find((g) => g.id === id);
  if (!igw) return noGateway(id);
  if (!t.vpcs.some((v) => v.id === vpcId)) return noVpc(vpcId);
  if (igw.vpcId) return refuse("Resource.AlreadyAssociated", `${id} is already attached to ${igw.vpcId}. Detach it first.`);
  const other = gatewayOf(t, vpcId);
  if (other) return refuse("InvalidParameterValue", `${vpcId} already has an internet gateway attached: ${labelOf(other)}. A VPC can have one at a time.`);
  return { topology: { ...t, internetGateways: replace(t.internetGateways, id, { vpcId }) } };
}

/**
 * "The VPC must not contain any running instances with Elastic IP addresses or public IPv4 addresses":
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DetachInternetGateway.html
 * Nor other "resources with associated public IP addresses or Elastic IP addresses", which every public NAT gateway is, and every internet-facing load balancer:
 * https://docs.aws.amazon.com/vpc/latest/userguide/delete-igw.html
 * Routes to it stay, as blackhole routes (see `routeState`). Its edge association goes: only a gateway "attached to your VPC" can have one (API_AssociateRouteTable.html). The docs don't say what happens to it when the gateway is detached.
 */
export function detachInternetGateway(t: AwsTopology, id: string): Result {
  const igw = t.internetGateways.find((g) => g.id === id);
  if (!igw) return noGateway(id);
  if (!igw.vpcId) return refuse("Gateway.NotAttached", `${id} is not attached to a VPC.`);
  const mapped = instancesInVpc(t, igw.vpcId).filter((i) => i.state === "running" && publicIpOf(t, i));
  if (mapped.length) return refuse("DependencyViolation", `${igw.vpcId} has running instances with a public address: ${mapped.map(labelOf).join(", ")}. Stop or terminate them, or take the address away, before detaching the gateway.`);
  const nats = t.natGateways.filter((n) => n.vpcId === igw.vpcId && !isPrivateNat(n));
  if (nats.length) return refuse("DependencyViolation", `${igw.vpcId} has NAT gateways, which use public addresses: ${nats.map(labelOf).join(", ")}. Delete them before detaching the gateway.`);
  const facing = t.loadBalancers.filter((l) => l.vpcId === igw.vpcId && l.scheme === "internet-facing");
  if (facing.length) return refuse("DependencyViolation", `${igw.vpcId} has internet-facing load balancers, which use public addresses: ${facing.map(labelOf).join(", ")}. Delete them before detaching the gateway.`);
  return { topology: { ...t, internetGateways: t.internetGateways.map((g) => { if (g.id !== id) return g; const { vpcId: _was, routeTableId: _table, ...rest } = g; return rest; }) } };
}

/** "You must detach the internet gateway from the VPC before you can delete it": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteInternetGateway.html */
export function deleteInternetGateway(t: AwsTopology, id: string): Result {
  const igw = t.internetGateways.find((g) => g.id === id);
  if (!igw) return noGateway(id);
  if (igw.vpcId) return refuse("DependencyViolation", `The internetGateway '${id}' has dependencies and cannot be deleted. Detach it from ${igw.vpcId} first.`);
  return { topology: { ...t, internetGateways: t.internetGateways.filter((g) => g.id !== id) } };
}

/**
 * An edge association: "associates [...] an internet gateway [...] attached to your VPC with a route table in your VPC" (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AssociateRouteTable.html), or with none (`undefined`).
 * Refused when the table has a route that a gateway route table can't have: https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html ("Rules and considerations").
 * "You can't set a gateway route table as the main route table" (subnet-route-tables.html, same guide), so the main one can't become a gateway route table either.
 * A gateway follows one table here, as a subnet does, so this replaces the association it has. Neither page says whether a subnet can use the same table: it can here.
 */
export function associateGatewayRouteTable(t: AwsTopology, id: string, routeTableId: string | undefined): Result {
  const igw = t.internetGateways.find((g) => g.id === id);
  if (!igw) return noGateway(id);
  if (routeTableId) {
    const rt = t.routeTables.find((r) => r.id === routeTableId);
    if (!rt) return noTable(routeTableId);
    if (!igw.vpcId) return refuse("Gateway.NotAttached", `${id} is not attached to a VPC. Attach it to ${rt.vpcId} first.`);
    if (igw.vpcId !== rt.vpcId) return refuse("InvalidParameterValue", `Route table ${rt.id} and internet gateway ${id} belong to different VPCs.`);
    if (isMain(t, rt)) return refuse("InvalidParameterValue", `${rt.id} is the main route table of its VPC, which can't be a gateway route table. Create a route table for the gateway.`);
    // "Route propagation is enabled for the route table" is one of the page's reasons to refuse.
    if (rt.propagatingVgwIds?.length) return refuse("InvalidParameterValue", `${rt.id} has route propagation from ${rt.propagatingVgwIds.join(", ")}, which a gateway route table can't have. Turn it off first.`);
    for (const r of routesOf(t, rt)) { const problem = gatewayRouteProblem(t, rt, r); if (problem) return { error: problem }; }
  }
  const { routeTableId: _old, ...rest } = igw;
  return { topology: { ...t, internetGateways: t.internetGateways.map((g) => (g.id === id ? { ...rest, ...(routeTableId ? { routeTableId } : {}) } : g)) } };
}

/** For `validate`: what the actions above would have refused. */
export function internetGatewayProblems(t: AwsTopology): (AwsError | null)[] {
  return t.internetGateways.map((g, i) => {
    if (!g.vpcId) return null;
    const { vpcId, ...detached } = g;
    return attachInternetGateway({ ...t, internetGateways: [...t.internetGateways.slice(0, i), detached] }, g.id, vpcId).error ?? associateGatewayRouteTable(t, g.id, g.routeTableId).error ?? null;
  });
}
