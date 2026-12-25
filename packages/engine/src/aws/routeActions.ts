// Adding, changing and deleting routes to internet gateways, NAT gateways, VPC peering connections, transit gateways, virtual private gateways and firewall endpoints.
import type { Cidr } from "../shared/ip";
import { canonicalCidr, cidrCovers } from "./cidr";
import { noEndpoint, noGateway, noNatGateway, noPeering, noTable, QUOTAS, replace } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { noVpnGateway } from "./vpn";
import { usableTgws } from "./transitGateways";
import { edgeGatewayOf, RESERVED_DESTINATION, routesOf, targetLabel } from "./routes";
import type { AwsTopology, Route, RouteTable, RouteTarget } from "./topology";

/** The API has a parameter per kind of target, and a route has one target: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateRoute.html. `gatewayId` is "the ID of an internet gateway or virtual private gateway". */
type TargetKey = "gatewayId" | "natGatewayId" | "vpcPeeringConnectionId" | "transitGatewayId" | "vpcEndpointId";
export type TargetInput = { [K in TargetKey]: { [P in K]: string } & { [P in Exclude<TargetKey, K>]?: undefined } }[TargetKey];
const targetOf = (x: TargetInput): Exclude<RouteTarget, { type: "local" }> => (x.natGatewayId !== undefined ? { type: "nat-gateway", id: x.natGatewayId } : x.vpcEndpointId !== undefined ? { type: "firewall-endpoint", id: x.vpcEndpointId }
  : x.vpcPeeringConnectionId !== undefined ? { type: "vpc-peering-connection", id: x.vpcPeeringConnectionId } : x.transitGatewayId !== undefined ? { type: "transit-gateway", id: x.transitGatewayId } : { type: x.gatewayId!.startsWith("vgw-") ? "vpn-gateway" : "internet-gateway", id: x.gatewayId! });

/** The gateway must be "attached to your VPC": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateRoute.html */
function targetProblem(t: AwsTopology, rt: RouteTable, { type, id }: Exclude<RouteTarget, { type: "local" }>): AwsError | null {
  if (type === "nat-gateway") {
    // "Connections must always be initiated from within the VPC containing the NAT gateway": https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html
    const nat = t.natGateways.find((n) => n.id === id);
    if (!nat) return noNatGateway(id).error;
    return nat.vpcId === rt.vpcId ? null : refuse("InvalidParameterValue", `Route table ${rt.id} and NAT gateway ${id} belong to different VPCs.`).error;
  }
  if (type === "vpc-peering-connection") {
    // Any destination is accepted: whether the peer VPC has it shows when traffic gets there (see `throughPeering` in walk.ts). One that's still pending is fine
    // too: https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-routing.html. The docs say nothing about a failed one.
    const p = t.peeringConnections.find((x) => x.id === id);
    if (!p) return noPeering(id).error;
    if (p.requesterVpcId !== rt.vpcId && p.accepterVpcId !== rt.vpcId) return refuse("InvalidParameterValue", `Route table ${rt.id} is in ${rt.vpcId}, which isn't one of the two VPCs of ${id}.`).error;
    return p.status === "failed" ? refuse("InvalidStateTransition", `${id} is failed, so nothing can be routed to it.`).error : null;
  }
  if (type === "transit-gateway") {
    // "The route table cannot use the transit gateway until it has successfully attached to the VPC":
    // https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-route.html
    const attachment = t.transitGatewayAttachments.find((a) => a.transitGatewayId === id && a.vpcId === rt.vpcId);
    if (!attachment && !usableTgws(t).some((g) => g.id === id)) return refuse("InvalidParameterValue", `The transit gateway '${id}' does not exist.`).error;
    // No page says whether AWS takes a route to one that isn't accepted yet: refused here, as without an attachment.
    if (attachment?.status) return refuse("InvalidParameterValue", `The attachment of ${rt.vpcId} to ${id} is pending acceptance. The owner of ${id} has to accept it first.`).error;
    return attachment ? null : refuse("InvalidParameterValue", `${id} has no attachment to ${rt.vpcId}. Attach the VPC first.`).error;
  }
  if (type === "vpn-gateway") {
    const vgw = t.vpnGateways.find((g) => g.id === id);
    if (!vgw) return noVpnGateway(id).error;
    if (!vgw.vpcId) return refuse("Gateway.NotAttached", `${id} is not attached to a VPC. Attach it to ${rt.vpcId} first.`).error;
    return vgw.vpcId === rt.vpcId ? null : refuse("InvalidParameterValue", `Route table ${rt.id} and virtual private gateway ${id} belong to different VPCs.`).error;
  }
  if (type === "firewall-endpoint") {
    // VpcEndpointId is "Supported for Gateway Load Balancer endpoints only" (API_CreateRoute.html). A firewall's endpoints are of that kind: it "uses a Gateway Load Balancer"
    // (https://docs.aws.amazon.com/network-firewall/latest/developerguide/troubleshooting-general-issues.html).
    if (t.vpcEndpoints.some((e) => e.id === id)) return refuse("InvalidParameterValue", `${id} is a gateway or an interface endpoint, which can't be the target of a route you add. Only the endpoint of a firewall can.`).error;
    const f = t.networkFirewalls.find((x) => x.interfaces.some((n) => n.endpointId === id));
    if (!f) return noEndpoint(id).error;
    return f.vpcId === rt.vpcId ? null : refuse("InvalidParameterValue", `Route table ${rt.id} and endpoint ${id} belong to different VPCs.`).error;
  }
  const igw = t.internetGateways.find((g) => g.id === id);
  if (!igw) return noGateway(id).error;
  if (!igw.vpcId) return refuse("Gateway.NotAttached", `${id} is not attached to a VPC. Attach it to ${rt.vpcId} first.`).error;
  return igw.vpcId === rt.vpcId ? null : refuse("InvalidParameterValue", `Route table ${rt.id} and internet gateway ${id} belong to different VPCs.`).error;
}

/** https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html ("Rules and considerations"). `routes` are the table's others, the local ones included. */
function destinationProblem(cidr: Cidr, routes: Route[]): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  if (cidrCovers(RESERVED_DESTINATION, cidr)) return bad(`${cidr} is inside ${RESERVED_DESTINATION}, which AWS reserves for services such as instance metadata. No route can be added for it.`);
  // An endpoint route for the same range isn't in the way: its destination is a prefix list, and the new route wins (see `routesOf`).
  // Nor is a propagated one: a table can have both, and the static one wins (route-tables-priority.html, same guide, has an example).
  if (routes.some((r) => r.destination === cidr && !r.prefixListId && !r.propagated)) return { code: "RouteAlreadyExists", message: `The route identified by ${cidr} already exists.` };
  return null;
}

/**
 * A route more specific than the local one: "The destination must match the entire IPv4 or IPv6 CIDR block of a subnet in your VPC. The target must be a NAT gateway,
 * network interface, or Gateway Load Balancer endpoint." Same page as `destinationProblem`. route-table-options.html (same guide) lists a "Network Firewall endpoint" too.
 */
function insideVpcProblem(t: AwsTopology, rt: RouteTable, cidr: Cidr, target: RouteTarget): AwsError | null {
  const local = routesOf(t, rt).find((r) => r.target.type === "local" && r.destination !== cidr && cidrCovers(r.destination, cidr));
  if (!local) return null;
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message: `${cidr} is more specific than the local route ${local.destination}. ${message}` });
  if (target.type !== "nat-gateway" && target.type !== "firewall-endpoint") return bad(`Such a route can't go to ${target.type === "internet-gateway" ? "an internet gateway" : target.type === "transit-gateway" ? "a transit gateway" : target.type === "vpn-gateway" ? "a virtual private gateway" : "a VPC peering connection"}: only to a NAT gateway, a network interface or a Gateway Load Balancer endpoint, such as a firewall's.`);
  return t.subnets.some((s) => s.vpcId === rt.vpcId && s.cidr === cidr) ? null : bad("Its destination must be the whole CIDR block of one of the VPC's subnets.");
}

/**
 * What a gateway route table can't have. "You can only specify `local`, a Gateway Load Balancer endpoint, or a network interface as a target", "You cannot specify a prefix list as a destination" and "You cannot add routes to any CIDR blocks outside of the
 * ranges in your VPC, including ranges larger than the individual VPC CIDR blocks": https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html. A firewall's endpoint is of the first kind (see `targetProblem`), and the page gives no error codes.
 * Inside the VPC the destination has to be a whole subnet's block, as in any table: see `insideVpcProblem`.
 */
export function gatewayRouteProblem(t: AwsTopology, rt: RouteTable, { destination, target, prefixListId }: Route): AwsError | null {
  const bad = (message: string) => refuse("InvalidParameterValue", message).error;
  if (target.type === "local") return null;
  if (prefixListId) return bad(`${rt.id} can't have the route to ${prefixListId}: a gateway route table can't have a prefix list as a destination.`);
  if (target.type !== "firewall-endpoint") return bad(`${rt.id} can't have the route for ${destination} to ${target.id}: in a gateway route table a route can only go to a Gateway Load Balancer endpoint, such as a firewall's, or a network interface.`);
  const blocks = t.vpcs.find((v) => v.id === rt.vpcId)?.cidrs ?? [];
  return blocks.some((b) => cidrCovers(b, destination)) ? null : bad(`${rt.id} can't have the route for ${destination}: in a gateway route table every destination has to be inside the VPC, ${blocks.join(" or ")}.`);
}

/** The destination is stored in canonical form: 100.68.0.18/18 becomes 100.68.0.0/18 (API_CreateRoute.html). */
export function createRoute(t: AwsTopology, routeTableId: string, input: { destination: string } & TargetInput): Result {
  const rt = t.routeTables.find((r) => r.id === routeTableId);
  if (!rt) return noTable(routeTableId);
  const destination = canonicalCidr(input.destination);
  if (!destination) return refuse("InvalidParameterValue", `Value (${input.destination.trim()}) for parameter destinationCidrBlock is invalid. This is not a valid IPv4 CIDR block, such as 0.0.0.0/0. A single address needs /32.`);
  const target = targetOf(input);
  const problem = destinationProblem(destination, routesOf(t, rt)) ?? (edgeGatewayOf(t, rt) ? gatewayRouteProblem(t, rt, { destination, target }) : null) ?? insideVpcProblem(t, rt, destination, target) ?? targetProblem(t, rt, target);
  if (problem) return { error: problem };
  if (routesOf(t, rt).filter((r) => !r.propagated).length >= QUOTAS.routesPerRouteTable) return refuse("RouteLimitExceeded", `${routeTableId} has reached the default quota of ${QUOTAS.routesPerRouteTable} routes. Local routes count too.`);
  const route: Route = { destination, target };
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { routes: [...rt.routes, route] }) } };
}

/** "You can only modify routes that you've added": https://docs.aws.amazon.com/vpc/latest/userguide/WorkWithRouteTables.html */
function addedRoute(t: AwsTopology, routeTableId: string, destination: Cidr): { rt: RouteTable; error?: undefined } | { error: AwsError } {
  const rt = t.routeTables.find((r) => r.id === routeTableId);
  if (!rt) return noTable(routeTableId);
  if (rt.routes.some((r) => r.destination === destination)) return { rt };
  // "You cannot modify or delete them": https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html
  const endpoint = routesOf(t, rt).find((r) => r.prefixListId && (r.prefixListId === destination || r.destination === destination));
  if (endpoint) return refuse("InvalidParameterValue", `The route to ${endpoint.prefixListId} belongs to ${targetLabel(endpoint)}. To remove it, take ${routeTableId} out of the endpoint's route tables.`);
  const propagated = routesOf(t, rt).find((r) => r.propagated && r.destination === destination);
  if (propagated) return refuse("InvalidParameterValue", `The route to ${destination} is propagated from ${targetLabel(propagated)}. You can only change or remove routes that you've added. To remove it, turn off route propagation.`);
  if (routesOf(t, rt).some((r) => r.destination === destination)) return refuse("InvalidParameterValue", `${destination} is a local route. You can only change or remove routes that you've added.`);
  return refuse("InvalidRoute.NotFound", `No route with destination-cidr-block ${destination} in route table ${routeTableId}`);
}

/** Send an existing route somewhere else. A plain string is an internet gateway's id. https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReplaceRoute.html */
export function replaceRoute(t: AwsTopology, routeTableId: string, destination: Cidr, to: string | TargetInput): Result {
  const found = addedRoute(t, routeTableId, destination);
  if (found.error) return { error: found.error };
  const target = targetOf(typeof to === "string" ? { gatewayId: to } : to);
  const problem = (edgeGatewayOf(t, found.rt) ? gatewayRouteProblem(t, found.rt, { destination, target }) : null) ?? insideVpcProblem(t, found.rt, destination, target) ?? targetProblem(t, found.rt, target);
  if (problem) return { error: problem };
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { routes: found.rt.routes.map((r) => (r.destination === destination ? { destination, target } : r)) }) } };
}

export function deleteRoute(t: AwsTopology, routeTableId: string, destination: Cidr): Result {
  const found = addedRoute(t, routeTableId, destination);
  if (found.error) return { error: found.error };
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { routes: found.rt.routes.filter((r) => r.destination !== destination) }) } };
}

/**
 * For `validate`. A blackhole route isn't a problem here: AWS keeps those. Nor is a NAT gateway route for a subnet that was deleted later: the docs don't say
 * what happens to it, so it stays.
 */
export function routeProblems(t: AwsTopology): (AwsError | null)[] {
  return t.routeTables.flatMap((rt) => rt.routes.map((r, i): AwsError | null => {
    if (r.target.type === "local") return null;
    const destination = canonicalCidr(r.destination);
    if (!destination) return { code: "InvalidParameterValue", message: `'${r.destination}' in ${rt.id} isn't an IPv4 CIDR block.` };
    return destinationProblem(destination, routesOf(t, { ...rt, routes: rt.routes.slice(0, i) })) ?? (r.target.type !== "nat-gateway" && r.target.type !== "firewall-endpoint" ? insideVpcProblem(t, rt, destination, r.target) : null);
  }));
}
