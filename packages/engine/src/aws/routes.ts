// Which route table a subnet uses, what's in it, and which route a packet takes.
import { cidrCovers } from "./cidr";
import { cidrContains, parseCidr, type Cidr } from "../shared/ip";
import { serviceOf } from "./services";
import { propagatedRoutes } from "./vpn";
import { gatewayEndpoints, type AwsTopology, type InternetGateway, type Route, type RouteTable, type Subnet, type Vpc } from "./topology";

/**
 * All routes in a table, most specific first. Every table has a local route for each of the VPC's CIDR blocks, so adding a block adds
 * its route everywhere: https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html
 * A gateway endpoint has a route in each of its tables, to the service's prefix list. It comes after one that someone added for exactly the same range: "If there is a route that
 * specifies the exact IP address range for the service [...] that route takes precedence over the endpoint route" (https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html).
 * Propagated routes come last among equals: "static routes", then "prefix list routes", then "propagated routes" (https://docs.aws.amazon.com/vpc/latest/userguide/route-tables-priority.html). And those that overlap with a local route come after everything:
 * "the local route is most preferred even if the propagated routes are more specific" (https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-route-priority.html). The first page says that the more specific one always wins, without a word on local routes: the exception on the second is the more exact.
 */
export function routesOf(t: AwsTopology, rt: RouteTable): Route[] {
  const vpc = t.vpcs.find((v) => v.id === rt.vpcId);
  const local = (vpc?.cidrs ?? []).map((destination): Route => ({ destination, target: { type: "local" } }));
  const endpoints = gatewayEndpoints(t).filter((e) => e.routeTableIds.includes(rt.id)).map((e): Route => {
    const { list } = serviceOf(e.service);
    return { destination: list.entries[0].cidr, prefixListId: list.id, target: { type: "vpc-endpoint", id: e.id } };
  });
  const propagated = propagatedRoutes(t, rt).map(({ destination, gatewayId }): Route => ({ destination, target: { type: "vpn-gateway", id: gatewayId }, propagated: true }));
  const inside = (r: Route) => !!vpc?.cidrs.some((c) => cidrCovers(c, r.destination));
  return [...[...local, ...rt.routes, ...endpoints, ...propagated.filter((r) => !inside(r))].sort((a, b) => parseCidr(b.destination).prefix - parseCidr(a.destination).prefix), ...propagated.filter(inside)];
}

export const isMain = (t: AwsTopology, rt: RouteTable): boolean => t.vpcs.some((v) => v.mainRouteTableId === rt.id);

/**
 * The route table a subnet uses: the one it's explicitly associated with, or else the VPC's main one.
 * https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html
 */
export function routeTableFor(t: AwsTopology, subnet: Subnet): { table: RouteTable; explicit: boolean } | undefined {
  const find = (id?: string) => t.routeTables.find((r) => r.id === id);
  const own = find(subnet.routeTableId);
  if (own) return { table: own, explicit: true };
  const main = find(t.vpcs.find((v) => v.id === subnet.vpcId)?.mainRouteTableId);
  return main && { table: main, explicit: false };
}

/** A table's subnets, as on the console's "Subnet associations" tab: https://docs.aws.amazon.com/vpc/latest/userguide/WorkWithRouteTables.html */
export function associationsOf(t: AwsTopology, rt: RouteTable): { explicit: Subnet[]; implicit: Subnet[] } {
  return {
    explicit: t.subnets.filter((s) => s.routeTableId === rt.id),
    // Only the main table has implicit associations.
    implicit: isMain(t, rt) ? t.subnets.filter((s) => s.vpcId === rt.vpcId && !s.routeTableId) : [],
  };
}

/**
 * The route table associated with an internet gateway, which AWS then calls a gateway route table, and the association an edge association:
 * https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html
 */
export const gatewayTableOf = (t: AwsTopology, igw: InternetGateway): RouteTable | undefined => t.routeTables.find((r) => r.id === igw.routeTableId);
/** The internet gateway a table is associated with. */
export const edgeGatewayOf = (t: AwsTopology, rt: RouteTable): InternetGateway | undefined => t.internetGateways.find((g) => g.routeTableId === rt.id);

/** The routes that apply to a subnet, and why. */
export function effectiveRoutes(t: AwsTopology, subnet: Subnet): { table: RouteTable; explicit: boolean; routes: Route[] } | undefined {
  const used = routeTableFor(t, subnet);
  return used && { ...used, routes: routesOf(t, used.table) };
}

/**
 * The route for a destination address: the most specific one that matches ("longest prefix match"), or undefined.
 * https://docs.aws.amazon.com/vpc/latest/userguide/route-tables-priority.html
 * Expects `routes` as `routesOf` returns them, most specific first.
 */
export const matchRoute = (routes: Route[], ip: string): Route | undefined => (cidrContains(RESERVED_DESTINATION, ip) ? undefined : routes.find((r) => cidrContains(r.destination, ip)));

/**
 * For services such as instance metadata and the Amazon DNS server. No route can be for part of it, and a wider route doesn't cover it:
 * "packets destined for addresses in 169.254.168.0/22 will not be forwarded". https://docs.aws.amazon.com/vpc/latest/userguide/subnet-route-tables.html
 */
export const RESERVED_DESTINATION: Cidr = "169.254.168.0/22";

/**
 * "The `blackhole` state indicates that the route's target isn't available (for example, the specified gateway isn't attached to the VPC ...)".
 * The route itself stays: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_Route.html
 */
export function routeState(t: AwsTopology, rt: RouteTable, { target }: Route): "active" | "blackhole" {
  // An endpoint's routes go when it does, so its target is always there.
  if (target.type === "local" || target.type === "vpc-endpoint") return "active";
  // "You can add a route for a VPC peering connection that's in the `pending-acceptance` state. However, the route has a state of `blackhole`, and has no effect
  // until the VPC peering connection is in the `active` state": https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-routing.html
  if (target.type === "vpc-peering-connection") return t.peeringConnections.some((p) => p.id === target.id && p.status === "active" && (p.requesterVpcId === rt.vpcId || p.accepterVpcId === rt.vpcId)) ? "active" : "blackhole";
  // Without an attachment in this VPC the transit gateway isn't available to it: https://docs.aws.amazon.com/vpc/latest/userguide/route-table-options.html ("Routing for a transit gateway").
  if (target.type === "transit-gateway") return t.transitGatewayAttachments.some((a) => a.transitGatewayId === target.id && a.vpcId === rt.vpcId && !a.status) ? "active" : "blackhole";
  if (target.type === "vpn-gateway") return t.vpnGateways.some((g) => g.id === target.id && g.vpcId === rt.vpcId) ? "active" : "blackhole";
  // A firewall can only be deleted once no route leads to it (see `deleteFirewall`), so this blackhole comes from networks made elsewhere.
  if (target.type === "firewall-endpoint") return t.networkFirewalls.some((f) => f.vpcId === rt.vpcId && f.interfaces.some((n) => n.endpointId === target.id)) ? "active" : "blackhole";
  // "If you delete a NAT gateway, the NAT gateway routes remain in a blackhole status": https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-working-with.html
  const targets = target.type === "internet-gateway" ? t.internetGateways : t.natGateways;
  return targets.some((g) => g.id === target.id && g.vpcId === rt.vpcId) ? "active" : "blackhole";
}

/**
 * Public means one thing: the subnet's route table has a route to an internet gateway. Its name, its instances' public addresses and the
 * auto-assign setting don't count. https://docs.aws.amazon.com/vpc/latest/userguide/configure-subnets.html ("Subnet types").
 * A blackhole route doesn't count either: there's no gateway at the end of it.
 */
export function isPublicSubnet(t: AwsTopology, subnet: Subnet): boolean {
  const table = routeTableFor(t, subnet)?.table;
  return !!table?.routes.some((r) => r.target.type === "internet-gateway" && routeState(t, table, r) === "active");
}

/** Whether what leaves the subnet can get to an internet gateway: directly, or through a firewall endpoint whose own subnet leads there (https://docs.aws.amazon.com/network-firewall/latest/developerguide/arch-single-zone-igw.html). Such a subnet isn't public in the sense above. */
export function leadsToInternetGateway(t: AwsTopology, subnet: Subnet): boolean {
  if (isPublicSubnet(t, subnet)) return true;
  const table = routeTableFor(t, subnet)?.table;
  return !!table?.routes.some(({ target }) => {
    const at = target.type === "firewall-endpoint" ? t.networkFirewalls.flatMap((f) => f.interfaces).find((n) => n.endpointId === target.id) : undefined;
    const next = at && t.subnets.find((s) => s.id === at.subnetId);
    return !!next && isPublicSubnet(t, next);
  });
}

export const targetLabel = (r: Route): string => (r.target.type === "local" ? "local" : r.target.id);

/** Where a route is for, as the console shows it: a prefix list by its id. */
export const destinationLabel = (r: Route): string => r.prefixListId ?? r.destination;

export const vpcOf = (t: AwsTopology, r: { vpcId: string }): Vpc | undefined => t.vpcs.find((v) => v.id === r.vpcId);
