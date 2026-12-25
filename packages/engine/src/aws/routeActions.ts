// Adding, changing and deleting routes. Internet gateways are the only targets until NAT gateways arrive (step 1.3b).
import type { Cidr } from "../shared/ip";
import { canonicalCidr, cidrCovers } from "./cidr";
import { noGateway, noTable, QUOTAS, replace } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { RESERVED_DESTINATION, routesOf } from "./routes";
import type { AwsTopology, Route, RouteTable } from "./topology";

/** The gateway must be "attached to your VPC": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateRoute.html */
function gatewayProblem(t: AwsTopology, rt: RouteTable, id: string): AwsError | null {
  const igw = t.internetGateways.find((g) => g.id === id);
  if (!igw) return noGateway(id).error;
  if (!igw.vpcId) return refuse("Gateway.NotAttached", `${id} is not attached to a VPC. Attach it to ${rt.vpcId} first.`).error;
  return igw.vpcId === rt.vpcId ? null : refuse("InvalidParameterValue", `Route table ${rt.id} and internet gateway ${id} belong to different VPCs.`).error;
}

/** https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html ("Rules and considerations"). `routes` are the table's others, the local ones included. */
function destinationProblem(cidr: Cidr, routes: Route[]): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  if (cidrCovers(RESERVED_DESTINATION, cidr)) return bad(`${cidr} is inside ${RESERVED_DESTINATION}, which AWS reserves for services such as instance metadata. No route can be added for it.`);
  if (routes.some((r) => r.destination === cidr)) return { code: "RouteAlreadyExists", message: `The route identified by ${cidr} already exists.` };
  // "The target must be a NAT gateway, network interface, or Gateway Load Balancer endpoint."
  const local = routes.find((r) => r.target.type === "local" && cidrCovers(r.destination, cidr));
  return local ? bad(`${cidr} is more specific than the local route ${local.destination}. Such a route can't go to an internet gateway: only to a NAT gateway, a network interface or a Gateway Load Balancer endpoint.`) : null;
}

/** The destination is stored in canonical form: 100.68.0.18/18 becomes 100.68.0.0/18 (API_CreateRoute.html). */
export function createRoute(t: AwsTopology, routeTableId: string, input: { destination: string; gatewayId: string }): Result {
  const rt = t.routeTables.find((r) => r.id === routeTableId);
  if (!rt) return noTable(routeTableId);
  const destination = canonicalCidr(input.destination);
  if (!destination) return refuse("InvalidParameterValue", `Value (${input.destination.trim()}) for parameter destinationCidrBlock is invalid. This is not a valid IPv4 CIDR block, such as 0.0.0.0/0. A single address needs /32.`);
  const problem = destinationProblem(destination, routesOf(t, rt)) ?? gatewayProblem(t, rt, input.gatewayId);
  if (problem) return { error: problem };
  if (rt.routes.length >= QUOTAS.routesPerRouteTable) return refuse("RouteLimitExceeded", `${routeTableId} has reached the default quota of ${QUOTAS.routesPerRouteTable} routes.`);
  const route: Route = { destination, target: { type: "internet-gateway", id: input.gatewayId } };
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { routes: [...rt.routes, route] }) } };
}

/** "You can only modify routes that you've added": https://docs.aws.amazon.com/vpc/latest/userguide/WorkWithRouteTables.html */
function addedRoute(t: AwsTopology, routeTableId: string, destination: Cidr): { rt: RouteTable; error?: undefined } | { error: AwsError } {
  const rt = t.routeTables.find((r) => r.id === routeTableId);
  if (!rt) return noTable(routeTableId);
  if (rt.routes.some((r) => r.destination === destination)) return { rt };
  if (routesOf(t, rt).some((r) => r.destination === destination)) return refuse("InvalidParameterValue", `${destination} is a local route. You can only change or remove routes that you've added.`);
  return refuse("InvalidRoute.NotFound", `No route with destination-cidr-block ${destination} in route table ${routeTableId}`);
}

/** Send an existing route somewhere else: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReplaceRoute.html */
export function replaceRoute(t: AwsTopology, routeTableId: string, destination: Cidr, gatewayId: string): Result {
  const found = addedRoute(t, routeTableId, destination);
  if (found.error) return { error: found.error };
  const problem = gatewayProblem(t, found.rt, gatewayId);
  if (problem) return { error: problem };
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { routes: found.rt.routes.map((r) => (r.destination === destination ? { destination, target: { type: "internet-gateway", id: gatewayId } } : r)) }) } };
}

export function deleteRoute(t: AwsTopology, routeTableId: string, destination: Cidr): Result {
  const found = addedRoute(t, routeTableId, destination);
  if (found.error) return { error: found.error };
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { routes: found.rt.routes.filter((r) => r.destination !== destination) }) } };
}

/** For `validate`. A blackhole route isn't a problem here: AWS keeps those. */
export function routeProblems(t: AwsTopology): (AwsError | null)[] {
  return t.routeTables.flatMap((rt) => rt.routes.map((r, i): AwsError | null => {
    if (r.target.type !== "internet-gateway") return null;
    const destination = canonicalCidr(r.destination);
    if (!destination) return { code: "InvalidParameterValue", message: `'${r.destination}' in ${rt.id} isn't an IPv4 CIDR block.` };
    return destinationProblem(destination, routesOf(t, { ...rt, routes: rt.routes.slice(0, i) }));
  }));
}
