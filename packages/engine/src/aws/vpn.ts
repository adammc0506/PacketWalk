// AWS Site-to-Site VPN, to a virtual private gateway or a transit gateway: customer gateways, connections with their two tunnels, static or dynamic (BGP) routing, and route propagation into the VPC's route tables.
// Pages without a full address are in https://docs.aws.amazon.com/vpn/latest/s2svpn/.
//
// PacketWalk has no real on-premises network, so each customer gateway carries a small simulated one, `site`: its CIDR blocks and a few hosts. AWS knows nothing of it. The same goes for what a customer gateway device
// does with a connection: whether each of its tunnels is configured (`up`), and what it sends into them (`deviceRoutes`, for static routing). Nothing is encrypted: it's data plus checks.
import { cidrContains, cidrsOverlap, intToIp, parseCidr, type Cidr } from "../shared/ip";
import { wholeOf } from "./accounts";
import { canonicalCidr } from "./cidr";
import { nameTag, noTable, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { advertisedOver, isVif, siteCidrsOf, vifsOfCustomer, vifsOfDxGateway, vifsOfVpnGateway, vifUp, withoutAssociation, type SiteLink } from "./directConnect";
import { refuse, type AwsError, type Result } from "./errors";
import { freePublicIp, publicIpOf } from "./instances";
import { liveAttachmentsOf, connectionOf, isVpnAttachment, anyAttachment, isDxAttachment, notYours, TGW_ASN, tgwRoutesOf, vpnAttachmentsOf, withoutVpnAttachment, withVpnAttachment } from "./transitGateways";
import { labelOf, newId, type AwsTopology, type CustomerGateway, type ListeningPort, type OnPremisesHost, type RouteTable, type TransitGatewayVpnAttachment, type VpnConnection, type VpnGateway } from "./topology";

export const noVpnGateway = (id: string) => refuse("InvalidVpnGatewayID.NotFound", `The vpnGateway ID '${id}' does not exist`);
export const noCustomerGateway = (id: string) => refuse("InvalidCustomerGatewayID.NotFound", `The customerGateway ID '${id}' does not exist`);
export const noVpnConnection = (id: string) => refuse("InvalidVpnConnectionID.NotFound", `The vpnConnection ID '${id}' does not exist`);
const bad = (message: string) => refuse("InvalidParameterValue", message);

export const vpnGatewayOf = (t: AwsTopology, vpcId: string): VpnGateway | undefined => t.vpnGateways.find((g) => g.vpcId === vpcId);
export const connectionsOfGateway = (t: AwsTopology, id: string): VpnConnection[] => t.vpnConnections.filter((c) => c.vpnGatewayId === id);
export const connectionsOfCustomer = (t: AwsTopology, id: string): VpnConnection[] => t.vpnConnections.filter((c) => c.customerGatewayId === id);
export const customerGatewayOf = (t: AwsTopology, c: VpnConnection): CustomerGateway | undefined => t.customerGateways.find((g) => g.id === c.customerGatewayId);
/** The attachment of a connection on a transit gateway. */
export const vpnAttachmentOf = (t: AwsTopology, c: VpnConnection): TransitGatewayVpnAttachment | undefined => t.transitGatewayVpnAttachments.find((a) => a.vpnConnectionId === c.id);
/** The VPCs at AWS's end: the one of the virtual private gateway, or all that the transit gateway attaches. Whether routes lead there is another matter. */
export const vpcsBehind = (t: AwsTopology, c: VpnConnection): string[] => (c.transitGatewayId ? liveAttachmentsOf(t, c.transitGatewayId).map((a) => a.vpcId) : [t.vpnGateways.find((g) => g.id === c.vpnGatewayId)?.vpcId ?? []].flat());
export const siteHosts = (t: AwsTopology): { host: OnPremisesHost; at: CustomerGateway }[] => t.customerGateways.flatMap((at) => at.site.hosts.map((host) => ({ host, at })));

/** "AWS selects one of the two redundant tunnels as the primary egress path", and "the health of a tunnel endpoint takes precedence over other routing attributes" (vpn-route-priority.html). So one that's up is enough. */
export const connectionUp = (c: VpnConnection): boolean => c.tunnels.some((n) => n.up);
/** The tunnel in use: which one AWS picks isn't documented, so it's the first that's up. */
export const activeTunnel = (c: VpnConnection): { n: 1 | 2; outsideIp: string } | undefined => { const n = c.tunnels.findIndex((x) => x.up); return n < 0 ? undefined : { n: n === 0 ? 1 : 2, outsideIp: c.tunnels[n].outsideIp }; };

// ---- Customer gateways

/** "Default: 65000": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateCustomerGateway.html. cgw-options.html says 64512, which is the default of the Amazon side. */
export const DEFAULT_CUSTOMER_ASN = 65000;
/** The Amazon side's: how_it_works.html ("the virtual private gateway is created with the default ASN (64512)"). */
export const DEFAULT_AMAZON_ASN = 64512;
/** RFC 1918 and RFC 6598, and what no internet host has. "The internet-routable IP address for the device's external interface" (SetUpVPNConnections.html); private ones are for connections over Direct Connect only. */
const NOT_ROUTABLE: Cidr[] = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/3"];
const isIp = (ip: string): boolean => /^\d+(\.\d+){3}$/.test(ip) && ip.split(".").every((n) => Number(n) <= 255 && String(Number(n)) === n);

export interface CustomerGatewayInput { name?: string; ipAddress: string; bgpAsn?: number; deviceName?: string; siteCidrs?: string[] }

/** Public ones work "except 7224 (reserved in all Regions)" and three that are reserved in other Regions than this one: 9059 is in eu-west-1 (cgw-options.html). The range ends at 4,294,967,295 there, and at 4294967294 in the template reference (aws-resource-ec2-customergateway.html): here at the lower one. */
function customerAsnProblem(asn: number): AwsError | null {
  if (!Number.isInteger(asn) || asn < 1 || asn > 4294967294) return bad(`${asn} isn't an ASN between 1 and 4294967294.`).error;
  return asn === 7224 ? bad("ASN 7224 is reserved by AWS in all Regions.").error : null;
}

/** PacketWalk's own check of the simulated site. At most 100 blocks: "Dynamic routes advertised from a customer gateway device to a Site-to-Site VPN connection on a virtual private gateway: 100", which can't be raised (vpn-limits.html). */
function siteCidrsProblem(cidrs: string[]): AwsError | null {
  const wrong = cidrs.find((c) => !canonicalCidr(c));
  if (wrong !== undefined) return bad(`'${wrong.trim()}' isn't an IPv4 CIDR block, such as 192.168.0.0/16.`).error;
  const all = cidrs.map((c) => canonicalCidr(c)!);
  const twice = all.find((c, i) => all.slice(0, i).some((d) => cidrsOverlap(c, d)));
  if (twice) return bad(`${twice} overlaps with another block of the on-premises network.`).error;
  return all.length > QUOTAS.routesPerVpnConnection ? bad(`A customer gateway device can advertise at most ${QUOTAS.routesPerVpnConnection} routes to a virtual private gateway.`).error : null;
}

export function createCustomerGateway(t: AwsTopology, input: CustomerGatewayInput): Result {
  const ipAddress = input.ipAddress.trim(), bgpAsn = input.bgpAsn ?? DEFAULT_CUSTOMER_ASN, deviceName = input.deviceName?.trim() ?? "";
  if (!isIp(ipAddress)) return bad(`Value (${ipAddress}) for parameter ipAddress is invalid. It must be an IPv4 address.`);
  if (NOT_ROUTABLE.some((c) => cidrContains(c, ipAddress))) return bad(`${ipAddress} isn't internet-routable. A customer gateway needs the static public address of the device, or of the NAT device in front of it.`);
  const problem = customerAsnProblem(bgpAsn) ?? (deviceName.length > 255 ? bad("A device name has at most 255 characters.").error : null) ?? tagProblem(nameTag(input.name)) ?? siteCidrsProblem(input.siteCidrs ?? []);
  if (problem) return { error: problem };
  // "An identical request returns information about the existing customer gateway; it doesn't create a new customer gateway" (API_CreateCustomerGateway.html).
  const same = t.customerGateways.find((g) => g.ipAddress === ipAddress && g.bgpAsn === bgpAsn && (g.deviceName ?? "") === deviceName);
  if (same) return { topology: t, id: same.id };
  if (t.customerGateways.length >= QUOTAS.customerGatewaysPerRegion) return refuse("CustomerGatewayLimitExceeded", `The maximum number of customer gateways has been reached (${QUOTAS.customerGatewaysPerRegion} per Region by default).`);
  const gateway: CustomerGateway = { id: newId("cgw"), tags: nameTag(input.name), ipAddress, bgpAsn, ...(deviceName ? { deviceName } : {}), site: { cidrs: (input.siteCidrs ?? []).map((c) => canonicalCidr(c)!), hosts: [] } };
  return { topology: { ...t, customerGateways: [...t.customerGateways, gateway] }, id: gateway.id };
}

/** "You can't delete a customer gateway that's being used in a Site-to-Site VPN connection" (delete-cgw.html). */
export function deleteCustomerGateway(t: AwsTopology, id: string): Result {
  if (!t.customerGateways.some((g) => g.id === id)) return noCustomerGateway(id);
  const used = connectionsOfCustomer(t, id);
  if (used.length) return refuse("DependencyViolation", `The customerGateway '${id}' is in use and cannot be deleted. Delete ${used.map(labelOf).join(", ")} first.`);
  // AWS would allow it: virtual interfaces don't use customer gateways. But the simulated network goes with it, and theirs is that one.
  const vifs = vifsOfCustomer(t, id);
  if (vifs.length) return refuse("DependencyViolation", `The simulated network behind '${id}' is at the other end of ${vifs.map(labelOf).join(", ")}. Delete that first.`);
  return { topology: { ...t, customerGateways: t.customerGateways.filter((g) => g.id !== id) } };
}

// ---- The simulated on-premises network

const changeSite = (t: AwsTopology, g: CustomerGateway, change: Partial<CustomerGateway["site"]>): Result => ({ topology: { ...t, customerGateways: replace(t.customerGateways, g.id, { site: { ...g.site, ...change } }) } });

export function setSiteCidrs(t: AwsTopology, id: string, cidrs: string[]): Result {
  const g = t.customerGateways.find((x) => x.id === id);
  if (!g) return noCustomerGateway(id);
  const problem = siteCidrsProblem(cidrs);
  if (problem) return { error: problem };
  const next = cidrs.map((c) => canonicalCidr(c)!);
  const lost = g.site.hosts.find((h) => !next.some((c) => cidrContains(c, h.ip)));
  return lost ? bad(`${lost.name} (${lost.ip}) would be outside the on-premises network. Remove it first.`) : changeSite(t, g, { cidrs: next });
}

function hostProblem(site: CustomerGateway["site"], { name, ip, listening }: Omit<OnPremisesHost, "id">): AwsError | null {
  if (!name) return bad("The host needs a name.").error;
  if (!isIp(ip) || !site.cidrs.some((c) => cidrContains(c, ip))) return bad(`'${ip}' isn't an address in the on-premises network${site.cidrs.length ? ` (${site.cidrs.join(", ")})` : ", which has no CIDR blocks yet"}.`).error;
  if (site.hosts.some((h) => h.ip === ip)) return bad(`${ip} is in use by ${site.hosts.find((h) => h.ip === ip)!.name}.`).error;
  return listening.every((l) => Number.isInteger(l.port) && l.port >= 1 && l.port <= 65535) ? null : bad("Ports are between 1 and 65535.").error;
}

export function addSiteHost(t: AwsTopology, id: string, input: { name: string; ip: string; listening?: ListeningPort[] }): Result {
  const g = t.customerGateways.find((x) => x.id === id);
  if (!g) return noCustomerGateway(id);
  const host: OnPremisesHost = { id: newId("host"), name: input.name.trim(), ip: input.ip.trim(), listening: input.listening ?? [] };
  const problem = hostProblem(g.site, host);
  return problem ? { error: problem } : { ...changeSite(t, g, { hosts: [...g.site.hosts, host] }), id: host.id } as Result;
}

export function removeSiteHost(t: AwsTopology, id: string, hostId: string): Result {
  const g = t.customerGateways.find((x) => x.id === id);
  if (!g) return noCustomerGateway(id);
  return g.site.hosts.some((h) => h.id === hostId) ? changeSite(t, g, { hosts: g.site.hosts.filter((h) => h.id !== hostId) }) : bad(`There's no host ${hostId} behind ${id}.`);
}

// ---- Virtual private gateways

/** "If you're using a 16-bit ASN, it must be in the 64512 to 65534 range. If you're using a 32-bit ASN, it must be in the 4200000000 to 4294967294 range": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpnGateway.html */
export const amazonAsnProblem = (asn: number): AwsError | null => (Number.isInteger(asn) && ((asn >= 64512 && asn <= 65534) || (asn >= 4200000000 && asn <= 4294967294)) ? null : bad(`${asn} isn't a private ASN. Use 64512 to 65534, or 4200000000 to 4294967294.`).error);

/** It starts detached: "After you create a virtual private gateway, you must attach it to your VPC" (SetUpVPNConnections.html). Its ASN can't be changed later (how_it_works.html). */
export function createVpnGateway(t: AwsTopology, input: { name?: string; amazonSideAsn?: number } = {}): Result {
  if (t.vpnGateways.length >= QUOTAS.vpnGatewaysPerRegion) return refuse("VpnGatewayLimitExceeded", `The maximum number of virtual private gateways has been reached (${QUOTAS.vpnGatewaysPerRegion} per Region by default).`);
  const amazonSideAsn = input.amazonSideAsn ?? DEFAULT_AMAZON_ASN;
  const problem = amazonAsnProblem(amazonSideAsn) ?? tagProblem(nameTag(input.name));
  if (problem) return { error: problem };
  const g: VpnGateway = { id: newId("vgw"), tags: nameTag(input.name), amazonSideAsn };
  return { topology: { ...t, vpnGateways: [...t.vpnGateways, g] }, id: g.id };
}

/** "You can attach one virtual private gateway to one VPC at a time": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AttachVpnGateway.html. The error code is for a gateway that has a VPC already; there's none for a VPC that has a gateway. */
export function attachVpnGateway(t: AwsTopology, id: string, vpcId: string): Result {
  const g = t.vpnGateways.find((x) => x.id === id);
  if (!g) return noVpnGateway(id);
  if (!t.vpcs.some((v) => v.id === vpcId)) return noVpc(vpcId);
  if (g.vpcId) return refuse("VpnGatewayAttachmentLimitExceeded", `${id} is already attached to ${g.vpcId}. Detach it first.`);
  const other = vpnGatewayOf(t, vpcId);
  if (other) return bad(`${vpcId} already has a virtual private gateway attached: ${labelOf(other)}. A VPC can have one at a time.`);
  return { topology: { ...t, vpnGateways: replace(t.vpnGateways, id, { vpcId }) } };
}

/** Without a VPC: also what happens to a gateway whose VPC is deleted. Propagation from it goes, because the gateway "must be attached to the same VPC that the routing tables are associated with" (API_EnableVgwRoutePropagation.html). The guide doesn't say whether it comes back with the gateway: here it doesn't. */
export function withoutAttachment(t: AwsTopology, id: string): AwsTopology {
  return { ...withoutAssociation(t, id), vpnGateways: t.vpnGateways.map((g) => { if (g.id !== id) return g; const { vpcId: _was, ...rest } = g; return rest; }), routeTables: t.routeTables.map((r) => (r.propagatingVgwIds?.includes(id) ? { ...r, propagatingVgwIds: r.propagatingVgwIds.filter((x) => x !== id) } : r)) };
}

/** Its connections stay. Routes someone added for it stay too, as blackholes: "the specified gateway isn't attached to the VPC" (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_Route.html). */
export function detachVpnGateway(t: AwsTopology, id: string): Result {
  const g = t.vpnGateways.find((x) => x.id === id);
  if (!g) return noVpnGateway(id);
  return g.vpcId ? { topology: withoutAttachment(t, id) } : refuse("InvalidVpnGatewayAttachment.NotFound", `${id} is not attached to a VPC.`);
}

/** "You can't delete a virtual private gateway that's still attached to a VPC" (delete-vgw.html). No page says what happens to one that a connection or a virtual interface still uses: here that has to go first. */
export function deleteVpnGateway(t: AwsTopology, id: string): Result {
  const g = t.vpnGateways.find((x) => x.id === id);
  if (!g) return noVpnGateway(id);
  if (g.vpcId) return refuse("DependencyViolation", `The vpnGateway '${id}' has dependencies and cannot be deleted. Detach it from ${g.vpcId} first.`);
  const used = [...connectionsOfGateway(t, id), ...t.virtualInterfaces.filter((v) => v.vpnGatewayId === id)];
  if (used.length) return refuse("DependencyViolation", `The vpnGateway '${id}' is in use and cannot be deleted. Delete ${used.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, vpnGateways: t.vpnGateways.filter((x) => x.id !== id) } };
}

/**
 * Let the gateway's routes appear in a route table by themselves, or not. "The routing table must be associated with the same VPC that the virtual private gateway is attached to":
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_EnableVgwRoutePropagation.html. A table can't be associated with a gateway when "route propagation is enabled for the route table"
 * (https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html), so it isn't allowed the other way round either.
 */
export function setVgwRoutePropagation(t: AwsTopology, routeTableId: string, gatewayId: string, on: boolean): Result {
  const rt = t.routeTables.find((r) => r.id === routeTableId);
  if (!rt) return noTable(routeTableId);
  const g = t.vpnGateways.find((x) => x.id === gatewayId);
  if (!g) return noVpnGateway(gatewayId);
  if (on && g.vpcId !== rt.vpcId) return g.vpcId ? bad(`Route table ${rt.id} and virtual private gateway ${gatewayId} belong to different VPCs.`) : refuse("Gateway.NotAttached", `${gatewayId} is not attached to a VPC. Attach it to ${rt.vpcId} first.`);
  if (on && t.internetGateways.some((x) => x.routeTableId === rt.id)) return bad(`${rt.id} is a gateway route table, which can't have route propagation.`);
  const now = (rt.propagatingVgwIds ?? []).filter((x) => x !== gatewayId);
  return { topology: { ...t, routeTables: replace(t.routeTables, routeTableId, { propagatingVgwIds: on ? [...now, gatewayId] : now }) } };
}

// ---- Connections

/** The reserved blocks of tunnel-configure.html ("Inside tunnel IPv4 CIDR"). */
export const RESERVED_INSIDE_CIDRS: Cidr[] = [0, 1, 2, 3, 4, 5].map((n) => `169.254.${n}.0/30`).concat("169.254.169.252/30");
/** "Default: A size /30 IPv4 CIDR block from the 169.254.0.0/16 range", which "must be unique across all Site-to-Site VPN connections that use the same virtual private gateway" (same page). Which one AWS picks isn't documented: here the first free one from 169.254.10.0 on. */
function insideCidrs(t: AwsTopology): [Cidr, Cidr] {
  const used = new Set(t.vpnConnections.flatMap((c) => c.tunnels.map((n) => n.insideCidr)));
  const { network } = parseCidr("169.254.10.0/30");
  const free: Cidr[] = [];
  for (let n = 0; free.length < 2; n++) { const cidr = `${intToIp(network + 4 * n)}/30`; if (!used.has(cidr)) free.push(cidr); }
  return [free[0], free[1]];
}

function cidrListProblem(cidrs: string[], what: string): AwsError | null {
  const wrong = cidrs.find((c) => !canonicalCidr(c));
  if (wrong !== undefined) return bad(`'${wrong.trim()}' isn't an IPv4 CIDR block, such as 192.168.0.0/16.`).error;
  if (new Set(cidrs.map((c) => canonicalCidr(c))).size < cidrs.length) return bad(`The same block is there twice in the ${what}.`).error;
  // "Static routes from a customer gateway device to a Site-to-Site VPN connection on a virtual private gateway: 100", not adjustable (vpn-limits.html).
  return cidrs.length > QUOTAS.routesPerVpnConnection ? bad(`A connection has at most ${QUOTAS.routesPerVpnConnection} static routes.`).error : null;
}

export interface VpnConnectionInput { name?: string; customerGatewayId: string; /** One of these two. */ vpnGatewayId?: string; transitGatewayId?: string; /** "Static". Otherwise "Dynamic (requires BGP)", the default. */ staticRoutesOnly?: boolean; staticRoutes?: string[] }

/**
 * Two tunnels, both down: "By default, your customer gateway device must bring up the tunnels" (how_it_works.html), and it has to be configured first. See `setTunnels`.
 * "If you select the option to use BGP advertisement, then you cannot specify static routes" (VPNRoutingTypes.html).
 * The Amazon side's ASN "must be different from the ASN that you specified for the customer gateway" (SetUpVPNConnections.html). Checked here, and only for BGP, which is what uses it.
 * A second connection between the same two gateways: InvalidOption.Conflict, on https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html.
 *
 * AWS also takes neither gateway: with "Not associated" as the target gateway type "you can choose the target gateway type at a later time" (SetUpVPNConnections.html). That isn't simulated.
 *
 * On a transit gateway instead: "If you specify a transit gateway, you cannot specify a virtual private gateway" (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpnConnection.html).
 * - Static routes go in its route tables: "For a VPN connection on a transit gateway, add, modify, or remove the static routes in the transit gateway route table" (vpn-edit-static-routes.html).
 * - That conflict is only for a virtual private gateway. For more bandwidth, "create another VPN attachment at the transit gateway to the same existing customer gateway": https://aws.amazon.com/blogs/networking-and-content-delivery/scaling-vpn-throughput-using-aws-transit-gateway
 * - No quota but the Region's: "subject to the total transit gateway attachments limit", 5,000 (vpn-limits.html).
 * - One ASN on both sides isn't settled by the guide for a transit gateway, so it's refused as not simulated.
 */
export function createVpnConnection(t: AwsTopology, input: VpnConnectionInput): Result {
  const cgw = t.customerGateways.find((g) => g.id === input.customerGatewayId);
  if (!cgw) return noCustomerGateway(input.customerGatewayId);
  if (input.vpnGatewayId && input.transitGatewayId) return refuse("InvalidParameterCombination", "Specify a virtual private gateway or a transit gateway, not both.");
  if (!input.vpnGatewayId && !input.transitGatewayId) return refuse("MissingParameter", "Choose a virtual private gateway or a transit gateway. AWS also has connections that aren't associated with a gateway yet, which PacketWalk doesn't simulate.");
  const tgw = t.transitGateways.find((g) => g.id === input.transitGatewayId);
  if (input.transitGatewayId && !tgw) return notYours(t, input.transitGatewayId);
  const vgw = t.vpnGateways.find((g) => g.id === input.vpnGatewayId);
  if (!tgw && !vgw) return noVpnGateway(input.vpnGatewayId!);
  const routes = input.staticRoutes ?? [], fixed = !!input.staticRoutesOnly;
  if (!fixed && routes.length) return bad("A connection with dynamic routing can't have static routes: the customer gateway device advertises them with BGP.");
  if (tgw && routes.length) return bad(`A connection on a transit gateway has no static routes of its own. Create them in the route tables of ${tgw.id}.`);
  if (tgw && !fixed && cgw.bgpAsn === TGW_ASN) return bad(`Not simulated: ${cgw.id} has the ASN of ${tgw.id}, ${TGW_ASN}. Use another one for BGP.`);
  if (vgw && !fixed && cgw.bgpAsn === vgw.amazonSideAsn) return bad(`${cgw.id} and ${vgw.id} have the same ASN, ${cgw.bgpAsn}. With BGP the two sides need different ones.`);
  const there = vgw ? connectionsOfGateway(t, vgw.id) : [];
  const twin = there.find((c) => c.customerGatewayId === cgw.id);
  if (twin) return refuse("InvalidOption.Conflict", `A VPN connection between ${vgw!.id} and ${cgw.id} already exists: ${labelOf(twin)}.`);
  if (t.vpnConnections.length >= QUOTAS.vpnConnectionsPerRegion || there.length >= QUOTAS.vpnConnectionsPerGateway) return refuse("VpnConnectionLimitExceeded", `The default quota of VPN connections has been reached (${QUOTAS.vpnConnectionsPerRegion} per Region, ${QUOTAS.vpnConnectionsPerGateway} per virtual private gateway).`);
  const problem = tagProblem(nameTag(input.name)) ?? cidrListProblem(routes, "static routes");
  if (problem) return { error: problem };
  // Each tunnel has a public address of its own (VPNTunnels.html).
  const first = freePublicIp(t), second = first && freePublicIp(t, first);
  if (!second) return refuse("ResourceLimitExceeded", "PacketWalk has no simulated public addresses left for the tunnels.");
  const [a, b] = insideCidrs(t);
  const c: VpnConnection = {
    id: newId("vpn"), tags: nameTag(input.name), customerGatewayId: cgw.id, ...(tgw ? { transitGatewayId: tgw.id } : { vpnGatewayId: vgw!.id }), staticRoutesOnly: fixed, staticRoutes: routes.map((r) => canonicalCidr(r)!),
    tunnels: [{ outsideIp: first, insideCidr: a, up: false }, { outsideIp: second, insideCidr: b, up: false }],
    // The sample configuration can't know the VPC's blocks either, but whoever sets up the device does.
    deviceRoutes: [],
  };
  if (fixed) c.deviceRoutes = [...new Set(wholeOf(t).vpcs.filter((v) => vpcsBehind(t, c).includes(v.id)).flatMap((v) => v.cidrs))].slice(0, QUOTAS.routesPerVpnConnection);
  const made = { ...t, vpnConnections: [...t.vpnConnections, c] };
  return { topology: tgw ? withVpnAttachment(made, tgw, c.id) : made, id: c.id };
}

/** On a transit gateway its attachment goes with it. Static routes to that stay, as blackholes. */
export function deleteVpnConnection(t: AwsTopology, id: string): Result {
  if (!t.vpnConnections.some((c) => c.id === id)) return noVpnConnection(id);
  return { topology: { ...withoutVpnAttachment(t, id), vpnConnections: t.vpnConnections.filter((c) => c.id !== id) } };
}

/**
 * ModifyVpnConnection: another customer gateway, virtual private gateway or transit gateway, https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVpnConnection.html
 * - All four ways between the two kinds of gateway are there. From a virtual private gateway with static routes to a transit gateway, "You must delete the static routes before you migrate to the new gateway".
 * - "the VPN endpoint's IP addresses on the AWS side and the tunnel options remain intact". It's unavailable "for a brief period", which takes no time here.
 * - The new gateway takes it by the same rules as a new connection. PacketWalk: with another customer gateway the tunnels are down, because that's another device, which has to be configured first.
 */
export function modifyVpnConnection(t: AwsTopology, id: string, input: Pick<VpnConnectionInput, "customerGatewayId" | "vpnGatewayId" | "transitGatewayId">): Result {
  const c = t.vpnConnections.find((x) => x.id === id);
  if (!c) return noVpnConnection(id);
  if (input.transitGatewayId && c.vpnGatewayId && c.staticRoutes.length) return refuse("IncorrectState", `${id} has static routes. Delete them before you move it to a transit gateway, and add them to the transit gateway's route table afterwards.`);
  const base = deleteVpnConnection(t, id);
  if (base.error) return base;
  const made = createVpnConnection(base.topology, { ...input, staticRoutesOnly: c.staticRoutesOnly, staticRoutes: c.staticRoutes });
  if (made.error) return made;
  const { customerGatewayId, vpnGatewayId, transitGatewayId, deviceRoutes } = made.topology.vpnConnections.find((x) => x.id === made.id)!, sameDevice = customerGatewayId === c.customerGatewayId;
  const { vpnGatewayId: _vgw, transitGatewayId: _tgw, ...rest } = c;
  const next: VpnConnection = { ...rest, customerGatewayId, ...(transitGatewayId ? { transitGatewayId } : { vpnGatewayId }), ...(sameDevice ? {} : { deviceRoutes, tunnels: c.tunnels.map((n) => ({ ...n, up: false })) as VpnConnection["tunnels"] }) };
  const vpnConnections = t.vpnConnections.map((x) => (x.id === id ? next : x)), tgw = t.transitGateways.find((g) => g.id === transitGatewayId);
  // On the same transit gateway, its attachment stays what it is.
  if (transitGatewayId === c.transitGatewayId) return { topology: { ...t, vpnConnections }, id };
  const moved = { ...withoutVpnAttachment(t, id), vpnConnections };
  return { topology: tgw ? withVpnAttachment(moved, tgw, id) : moved, id };
}

/** "Static IP prefixes". InvalidVpnConnection.InvalidType: "The specified VPN connection does not support static routes" (errors-overview.html, EC2 API reference). */
export function setVpnStaticRoutes(t: AwsTopology, id: string, cidrs: string[]): Result {
  const c = t.vpnConnections.find((x) => x.id === id);
  if (!c) return noVpnConnection(id);
  if (!c.staticRoutesOnly) return refuse("InvalidVpnConnection.InvalidType", `${id} uses dynamic routing, so it doesn't support static routes.`);
  // CreateVpnConnectionRoute is for "a VPN connection between an existing virtual private gateway and a VPN customer gateway" (its API page).
  if (c.transitGatewayId) return bad(`${id} is on a transit gateway. Add the static routes to the route tables of ${c.transitGatewayId} instead.`);
  const problem = cidrListProblem(cidrs, "static routes");
  return problem ? { error: problem } : { topology: { ...t, vpnConnections: replace(t.vpnConnections, id, { staticRoutes: cidrs.map((x) => canonicalCidr(x)!) }) } };
}

/** On the customer gateway device: which tunnels are configured, so that they come up. */
export function setTunnels(t: AwsTopology, id: string, up: [boolean, boolean]): Result {
  const c = t.vpnConnections.find((x) => x.id === id);
  if (!c) return noVpnConnection(id);
  return { topology: { ...t, vpnConnections: replace(t.vpnConnections, id, { tunnels: [{ ...c.tunnels[0], up: up[0] }, { ...c.tunnels[1], up: up[1] }] }) } };
}

/** On the customer gateway device: "You must configure your customer gateway device to route traffic from your on-premises network to the Site-to-Site VPN connection" (vpn-static-dynamic.html). With BGP it learns the VPC's blocks instead. */
export function setDeviceRoutes(t: AwsTopology, id: string, cidrs: string[]): Result {
  const c = t.vpnConnections.find((x) => x.id === id);
  if (!c) return noVpnConnection(id);
  if (!c.staticRoutesOnly) return bad(`${id} uses dynamic routing, so the device learns its routes with BGP.`);
  const problem = cidrListProblem(cidrs, "device's routes");
  return problem ? { error: problem } : { topology: { ...t, vpnConnections: replace(t.vpnConnections, id, { deviceRoutes: cidrs.map((x) => canonicalCidr(x)!) }) } };
}

// ---- Routes

/** What a connection tells its virtual private gateway: its static routes, or what the device advertises with BGP. PacketWalk's device advertises every block of its site. */
export const remoteCidrs = (t: AwsTopology, c: VpnConnection): Cidr[] => (c.staticRoutesOnly ? c.staticRoutes : customerGatewayOf(t, c)?.site.cidrs ?? []);

/** `connection` is a VPN connection or a virtual interface. `gatewayId`, for the latter: the virtual private gateway or transit gateway the route leads to, because a Direct Connect gateway can have many. */
export interface VpnRoute<L extends SiteLink = SiteLink> { destination: Cidr; connection: L; gatewayId?: string }
const longestFirst = <T extends { destination: Cidr }>(routes: T[]): T[] => [...routes].sort((a, b) => parseCidr(b.destination).prefix - parseCidr(a.destination).prefix);

/**
 * The prefixes a virtual private gateway knows, in the order it prefers them: "Longest prefix match applies, if all endpoints are healthy", then "BGP propagated routes from an Direct Connect connection" before "Manually added static routes for a Site-to-Site VPN connection" before "BGP propagated routes from a Site-to-Site VPN connection".
 * Two virtual interfaces with the same route share the traffic (ECMP): https://docs.aws.amazon.com/directconnect/latest/UserGuide/routing-and-bgp.html. Local preference communities aren't simulated.
 * "The health of a tunnel endpoint takes precedence over other routing attributes", so a connection that's down has no say (vpn-route-priority.html). The AS paths of two BGP connections are equally long here, and MEDs aren't simulated: then the older connection wins.
 */
export function vpnGatewayRoutes(t: AwsTopology, gatewayId: string): VpnRoute[] {
  const all = connectionsOfGateway(t, gatewayId).filter(connectionUp).flatMap((connection) => remoteCidrs(t, connection).map((destination) => ({ destination, connection })));
  const direct = vifsOfVpnGateway(t, gatewayId).filter((v) => vifUp(t, v)).flatMap((connection) => siteCidrsOf(t, connection).map((destination) => ({ destination, connection })));
  return longestFirst<VpnRoute>([...direct, ...all.filter((r) => r.connection.staticRoutesOnly), ...all.filter((r) => !r.connection.staticRoutesOnly)]);
}

/**
 * What route propagation puts in a route table: "the static IP prefixes that you specify for your VPN configuration are propagated to the route table when the status of the VPN connection is `UP`", and "similarly, for dynamic routing, the BGP-advertised routes from your customer gateway"
 * (SetUpVPNConnections.html). Those of a Direct Connect connection are propagated too (vpn-route-priority.html).
 */
export function propagatedRoutes(t: AwsTopology, rt: RouteTable): { destination: Cidr; gatewayId: string }[] {
  return (rt.propagatingVgwIds ?? []).filter((id) => t.vpnGateways.some((g) => g.id === id && g.vpcId === rt.vpcId))
    .flatMap((gatewayId) => [...new Set(vpnGatewayRoutes(t, gatewayId).map((r) => r.destination))].map((destination) => ({ destination, gatewayId })));
}

/**
 * What the customer gateway device sends into its tunnels, most specific first. With static routing its own routes; with BGP the VPC's blocks, which it receives from the virtual private gateway: the BGP section of Juniper_Troubleshooting.html shows it with a VPC's 10.110.0.0/16.
 * On a transit gateway, "the routes in the route table associated with the VPN attachment [...] are advertised to the customer gateway through BGP" (https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html), other VPN connections' too (vpn-limits.html). "Blackhole routes are not propagated to a
 * Site-to-Site VPN customer gateway via BGP" (vpn-route-priority.html). A device ignores routes that have been through its own AS (RFC 4271, section 9.1.2), such as what it advertised itself.
 * Over a virtual interface it learns what `advertisedOver` says, also when a VPN connection beside it has more specific routes: then those win (https://repost.aws/knowledge-center/dx-configure-dx-and-vpn-failover-tgw). Which way it prefers when both have the same block is up to whoever configures it: here Direct Connect, as AWS advises (a higher local preference for it: https://repost.aws/knowledge-center/direct-connect-asymmetric-routing).
 */
export function deviceRoutesOf(t: AwsTopology, cgw: CustomerGateway): VpnRoute[] {
  const advertised = (connection: VpnConnection): Cidr[] => {
    const table = t.transitGatewayRouteTables.find((r) => r.id === vpnAttachmentOf(t, connection)?.routeTableId);
    return (table ? tgwRoutesOf(t, table) : []).filter((r) => {
      const from = anyAttachment(t, r.attachmentId), other = from && isVpnAttachment(from) ? connectionOf(t, from) : undefined;
      // What another router advertised over Direct Connect has that router's ASN in its path. A static route starts at the transit gateway.
      const heard = from && isDxAttachment(from) && r.type === "propagated" ? vifsOfDxGateway(t, from.dxGatewayId).filter((v) => vifUp(t, v) && siteCidrsOf(t, v).includes(r.destination)) : [];
      if (heard.some((v) => v.customerGatewayId === cgw.id || v.bgpAsn === cgw.bgpAsn)) return false;
      return r.state === "active" && !(other && (other.customerGatewayId === cgw.id || customerGatewayOf(t, other)?.bgpAsn === cgw.bgpAsn));
    }).map((r) => r.destination);
  };
  const direct = vifsOfCustomer(t, cgw.id).filter((v) => vifUp(t, v)).flatMap((connection) => advertisedOver(t, connection).filter((r) => !r.filtered).map((r): VpnRoute => ({ destination: r.destination, connection, gatewayId: r.vpnGatewayId ?? r.transitGatewayId })));
  return longestFirst<VpnRoute>([...direct, ...connectionsOfCustomer(t, cgw.id).filter(connectionUp).flatMap((connection): VpnRoute[] => {
    if (connection.transitGatewayId && !connection.staticRoutesOnly) return advertised(connection).map((destination) => ({ destination, connection }));
    const vpcId = t.vpnGateways.find((g) => g.id === connection.vpnGatewayId)?.vpcId;
    return (connection.staticRoutesOnly ? connection.deviceRoutes : t.vpcs.find((v) => v.id === vpcId)?.cidrs ?? []).map((destination) => ({ destination, connection, ...(connection.vpnGatewayId ? { gatewayId: connection.vpnGatewayId } : {}) }));
  })]);
}

/** What `routes` says about an address. `tied`: another route that's just as good. One over Direct Connect is never tied with one over a VPN connection: it's preferred on both sides. */
export function matchVpnRoute(routes: VpnRoute[], ip: string): (VpnRoute & { tied?: VpnRoute }) | undefined {
  const [best, ...rest] = routes.filter((r) => cidrContains(r.destination, ip));
  const tied = best && rest.find((r) => r.destination === best.destination && isVif(r.connection) === isVif(best.connection) && (r.connection.id !== best.connection.id || r.gatewayId !== best.gatewayId));
  return best && { ...best, ...(tied ? { tied } : {}) };
}

/** Whose tunnel has this public address. */
export const tunnelAt = (t: AwsTopology, ip: string): VpnConnection | undefined => t.vpnConnections.find((c) => c.tunnels.some((n) => n.outsideIp === ip));

/** For `validate`: what the actions above would never have made. */
export function vpnProblems(t: AwsTopology): (AwsError | null)[] {
  const publicIps = new Set([...t.elasticIps.map((e) => e.publicIp), ...t.instances.flatMap((i) => publicIpOf(t, i) ?? [])]);
  return [
    ...t.customerGateways.map((g, i) => createCustomerGateway({ ...t, customerGateways: t.customerGateways.slice(0, i) }, { ...g, siteCidrs: g.site.cidrs }).error
      ?? (t.customerGateways.slice(0, i).some((x) => x.ipAddress === g.ipAddress && x.bgpAsn === g.bgpAsn && x.deviceName === g.deviceName) ? bad(`${g.id} is the same as another customer gateway.`).error : null)
      ?? g.site.hosts.map((h, n) => hostProblem({ cidrs: g.site.cidrs, hosts: g.site.hosts.slice(0, n) }, h)).find((p) => p) ?? null),
    ...t.vpnGateways.map((g, i) => {
      const { vpcId, ...detached } = g;
      return amazonAsnProblem(g.amazonSideAsn) ?? (vpcId ? attachVpnGateway({ ...t, vpnGateways: [...t.vpnGateways.slice(0, i), detached] }, g.id, vpcId).error ?? null : null);
    }),
    ...t.vpnConnections.map((c, i) => createVpnConnection({ ...t, vpnConnections: t.vpnConnections.slice(0, i) }, c).error
      ?? (c.transitGatewayId && !vpnAttachmentsOf(t, c.transitGatewayId).some((a) => a.vpnConnectionId === c.id) ? bad(`${c.id} has no attachment to ${c.transitGatewayId}.`).error : null)
      ?? cidrListProblem(c.deviceRoutes, "device's routes")
      ?? (c.tunnels.some((n) => publicIps.has(n.outsideIp) || t.vpnConnections.slice(0, i).some((x) => x.tunnels.some((y) => y.outsideIp === n.outsideIp))) ? bad(`A tunnel of ${c.id} has a public address that's in use.`).error : null)
      ?? (c.tunnels.some((n) => !cidrContains("169.254.0.0/16", n.insideCidr.split("/")[0]) || !n.insideCidr.endsWith("/30") || RESERVED_INSIDE_CIDRS.includes(n.insideCidr)) ? bad(`A tunnel of ${c.id} needs a /30 block of 169.254.0.0/16 that isn't reserved as its inside CIDR.`).error : null)),
    ...t.routeTables.flatMap((r) => (r.propagatingVgwIds ?? []).map((id) => setVgwRoutePropagation(t, r.id, id, true).error ?? null)),
  ];
}
