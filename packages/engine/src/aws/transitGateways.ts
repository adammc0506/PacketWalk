// Transit gateways: a router between VPCs, VPN connections and Direct Connect gateways, with attachments and route tables of its own.
// Rules: https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html, unless another page is named. An attachment is to a VPC, to a VPN connection (vpn.ts makes and deletes those), or to a Direct Connect gateway (directConnect.ts).
// The page with the API's error codes (see errors.ts) has none for transit gateways, so refusals use its general ones.
import { cidrContains, cidrsOverlap, nextFreeIp, parseCidr, type Cidr } from "../shared/ip";
import { canonicalCidr } from "./cidr";
import { nameTag, noSubnet, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { siteCidrsOf, vifsOfDxGateway, vifUp } from "./directConnect";
import { usedIps } from "./instances";
import { labelOf, newId, type AnyTgwAttachment, type AwsTopology, type RouteTable, type Subnet, type TransitGateway, type TransitGatewayAttachment, type TransitGatewayDxAttachment, type TransitGatewayRouteTable, type TransitGatewayVpnAttachment, type Vpc, type VpnConnection } from "./topology";
import { connectionUp, customerGatewayOf, remoteCidrs } from "./vpn";

const missing = (what: string, id: string) => refuse("InvalidParameterValue", `The ${what} '${id}' does not exist.`);
export const noTgw = (id: string) => missing("transit gateway", id);
const noAttachment = (id: string) => missing("transit gateway attachment", id);
const noTgwTable = (id: string) => missing("transit gateway route table", id);

/** Those to VPCs. */
export const attachmentsOf = (t: AwsTopology, tgwId: string): TransitGatewayAttachment[] => t.transitGatewayAttachments.filter((a) => a.transitGatewayId === tgwId);
export const vpnAttachmentsOf = (t: AwsTopology, tgwId: string): TransitGatewayVpnAttachment[] => t.transitGatewayVpnAttachments.filter((a) => a.transitGatewayId === tgwId);
export const dxAttachmentsOf = (t: AwsTopology, tgwId: string): TransitGatewayDxAttachment[] => t.transitGatewayDxAttachments.filter((a) => a.transitGatewayId === tgwId);
export const allAttachmentsOf = (t: AwsTopology, tgwId: string): AnyTgwAttachment[] => [...attachmentsOf(t, tgwId), ...vpnAttachmentsOf(t, tgwId), ...dxAttachmentsOf(t, tgwId)];
/** All of them, of every transit gateway. */
export const everyAttachment = (t: AwsTopology): AnyTgwAttachment[] => [...t.transitGatewayAttachments, ...t.transitGatewayVpnAttachments, ...t.transitGatewayDxAttachments];
export const isVpnAttachment = (a: AnyTgwAttachment): a is TransitGatewayVpnAttachment => "vpnConnectionId" in a;
export const isDxAttachment = (a: AnyTgwAttachment): a is TransitGatewayDxAttachment => "dxGatewayId" in a;
export const isVpcAttachment = (a: AnyTgwAttachment): a is TransitGatewayAttachment => "vpcId" in a;
/** An attachment of any kind. */
export const anyAttachment = (t: AwsTopology, id: string | undefined): AnyTgwAttachment | undefined => everyAttachment(t).find((a) => a.id === id);
export const dxAttachmentBetween = (t: AwsTopology, dxGatewayId: string | undefined, tgwId: string): TransitGatewayDxAttachment | undefined => t.transitGatewayDxAttachments.find((a) => a.dxGatewayId === dxGatewayId && a.transitGatewayId === tgwId);
export const connectionOf = (t: AwsTopology, a: TransitGatewayVpnAttachment): VpnConnection | undefined => t.vpnConnections.find((c) => c.id === a.vpnConnectionId);
export const attachmentsInVpc = (t: AwsTopology, vpcId: string): TransitGatewayAttachment[] => t.transitGatewayAttachments.filter((a) => a.vpcId === vpcId);
/** "A transit gateway cannot have more than one VPC attachment to the same VPC": https://docs.aws.amazon.com/vpc/latest/tgw/transit-gateway-quotas.html */
export const attachmentBetween = (t: AwsTopology, tgwId: string, vpcId: string): TransitGatewayAttachment | undefined => attachmentsOf(t, tgwId).find((a) => a.vpcId === vpcId);
export const tgwTablesOf = (t: AwsTopology, tgwId: string): TransitGatewayRouteTable[] => t.transitGatewayRouteTables.filter((r) => r.transitGatewayId === tgwId);
/** The subnets an attachment uses, one per Availability Zone, in the order of the zones. */
export const attachmentSubnets = (t: AwsTopology, a: TransitGatewayAttachment): Subnet[] =>
  a.interfaces.flatMap((n) => t.subnets.filter((s) => s.id === n.subnetId)).sort((x, y) => x.az.localeCompare(y.az));
/** VPC route tables, in any VPC, with a route to it. */
export const tablesWithTgw = (t: AwsTopology, id: string): RouteTable[] => t.routeTables.filter((r) => r.routes.some((x) => x.target.type === "transit-gateway" && x.target.id === id));

const tgwLimit = (message: string) => refuse("ResourceLimitExceeded", message);

export interface TransitGatewayInput {
  name?: string;
  description?: string;
  /** "Default route table association" and "Default route table propagation". Both on, unless they're turned off. */
  defaultAssociation?: boolean;
  defaultPropagation?: boolean;
  /** "VPN ECMP support". "Enabled by default": https://docs.aws.amazon.com/cli/latest/reference/ec2/create-transit-gateway.html */
  vpnEcmp?: boolean;
}

/** The Amazon side's ASN: always the default (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_TransitGatewayRequestOptions.html). */
export const TGW_ASN = 64512;

/**
 * "Your transit gateway automatically comes with a default route table", used for association and propagation. "If you disable both route propagation and route
 * table association, AWS does not create a default route table"; with one of the two enabled it does.
 */
export function createTransitGateway(t: AwsTopology, input: TransitGatewayInput): Result {
  if (t.transitGateways.length >= QUOTAS.transitGatewaysPerAccount) return tgwLimit(`The account has reached the default quota of ${QUOTAS.transitGatewaysPerAccount} transit gateways.`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const association = input.defaultAssociation ?? true, propagation = input.defaultPropagation ?? true;
  const id = newId("tgw");
  const table: TransitGatewayRouteTable | undefined = association || propagation ? { id: newId("tgw-rtb"), tags: [], transitGatewayId: id, propagatingIds: [], routes: [] } : undefined;
  const tgw: TransitGateway = {
    id, tags: nameTag(input.name), ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    ...(association ? { associationDefaultRouteTableId: table!.id } : {}), ...(propagation ? { propagationDefaultRouteTableId: table!.id } : {}), ...(input.vpnEcmp === false ? { vpnEcmp: false as const } : {}),
  };
  return { topology: { ...t, transitGateways: [...t.transitGateways, tgw], transitGatewayRouteTables: [...t.transitGatewayRouteTables, ...(table ? [table] : [])] }, id };
}

/** "You need to delete all attachments before you can delete a transit gateway": https://docs.aws.amazon.com/pdfs/vpc/latest/tgw/vpc-tgw.pdf. The guide asks for nothing else, so its route tables go with it. */
export function deleteTransitGateway(t: AwsTopology, id: string): Result {
  if (!t.transitGateways.some((g) => g.id === id)) return noTgw(id);
  const left = allAttachmentsOf(t, id);
  if (left.length) return refuse("DependencyViolation", `${id} still has attachments. Delete ${left.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, transitGateways: t.transitGateways.filter((g) => g.id !== id), transitGatewayRouteTables: t.transitGatewayRouteTables.filter((r) => r.transitGatewayId !== id) } };
}

/** "You must specify at least one subnet" and "only one subnet per Availability Zone": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateTransitGatewayVpcAttachment.html */
function subnetsProblem(t: AwsTopology, vpcId: string, subnetIds: string[]): AwsError | null {
  if (!subnetIds.length) return refuse("MissingParameter", "An attachment needs at least one subnet.").error;
  const zones = new Map<string, string>();
  for (const id of subnetIds) {
    const s = t.subnets.find((x) => x.id === id);
    if (!s) return noSubnet(id).error;
    if (s.vpcId !== vpcId) return refuse("InvalidParameterValue", `${id} isn't in ${vpcId}.`).error;
    if (zones.has(s.az)) return refuse("InvalidParameterValue", `${zones.get(s.az)} and ${id} are both in ${s.az}. An attachment has one subnet per Availability Zone.`).error;
    zones.set(s.az, id);
  }
  return null;
}

/** "The transit gateway places a network interface in that subnet using one IP address from the subnet." Interfaces that are there already stay as they are. */
function interfacesIn(t: AwsTopology, subnetIds: string[], old: TransitGatewayAttachment["interfaces"] = []): { interfaces: TransitGatewayAttachment["interfaces"] } | { error: AwsError } {
  const interfaces: TransitGatewayAttachment["interfaces"] = [];
  for (const subnetId of subnetIds) {
    const kept = old.find((n) => n.subnetId === subnetId);
    const privateIp = kept?.privateIp ?? nextFreeIp(t.subnets.find((s) => s.id === subnetId)!.cidr, usedIps(t, subnetId));
    if (!privateIp) return refuse("InsufficientFreeAddressesInSubnet", `${subnetId} has no free address for the transit gateway's network interface.`);
    interfaces.push(kept ?? { subnetId, id: newId("eni"), privateIp });
  }
  return { interfaces };
}

/**
 * Attach a VPC. With the transit gateway's defaults on, the attachment is associated with the default route table and propagates to it. Overlapping blocks are
 * accepted: see `propagationBlocked`. No route is added in the VPC: "you must add a route to your subnet route table".
 */
export function createVpcAttachment(t: AwsTopology, input: { name?: string; transitGatewayId: string; vpcId: string; subnetIds: string[]; applianceMode?: boolean }): Result {
  const tgw = t.transitGateways.find((g) => g.id === input.transitGatewayId);
  if (!tgw) return noTgw(input.transitGatewayId);
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  const there = attachmentBetween(t, tgw.id, input.vpcId);
  if (there) return refuse("Resource.AlreadyAssociated", `${input.vpcId} is already attached to ${tgw.id}, by ${labelOf(there)}. To use more Availability Zones, add subnets to that attachment.`);
  if (attachmentsInVpc(t, input.vpcId).length >= QUOTAS.transitGatewaysPerVpc) return tgwLimit(`${input.vpcId} has reached the quota of ${QUOTAS.transitGatewaysPerVpc} transit gateways per VPC.`);
  const problem = tagProblem(nameTag(input.name)) ?? subnetsProblem(t, input.vpcId, input.subnetIds);
  if (problem) return { error: problem };
  const made = interfacesIn(t, input.subnetIds);
  if ("error" in made) return made;
  const id = newId("tgw-attach");
  const { associationDefaultRouteTableId: routeTableId, propagationDefaultRouteTableId } = tgw;
  const attachment: TransitGatewayAttachment = { id, tags: nameTag(input.name), transitGatewayId: tgw.id, vpcId: input.vpcId, interfaces: made.interfaces, applianceMode: !!input.applianceMode, ...(routeTableId ? { routeTableId } : {}) };
  return { topology: {
    ...t, transitGatewayAttachments: [...t.transitGatewayAttachments, attachment],
    transitGatewayRouteTables: t.transitGatewayRouteTables.map((r) => (r.id === propagationDefaultRouteTableId ? { ...r, propagatingIds: [...r.propagatingIds, id] } : r)),
  }, id };
}

/**
 * The attachment that comes with a VPN connection. The defaults apply to it as to any other: "automatic association with the default association route table" and "automatic propagation of routes to the default propagation route table"
 * (https://docs.aws.amazon.com/cli/latest/reference/ec2/create-transit-gateway.html).
 */
export function withVpnAttachment(t: AwsTopology, tgw: TransitGateway, vpnConnectionId: string): AwsTopology {
  const id = newId("tgw-attach");
  const attachment: TransitGatewayVpnAttachment = { id, tags: [], transitGatewayId: tgw.id, vpnConnectionId, ...(tgw.associationDefaultRouteTableId ? { routeTableId: tgw.associationDefaultRouteTableId } : {}) };
  return {
    ...t, transitGatewayVpnAttachments: [...t.transitGatewayVpnAttachments, attachment],
    transitGatewayRouteTables: t.transitGatewayRouteTables.map((r) => (r.id === tgw.propagationDefaultRouteTableId ? { ...r, propagatingIds: [...r.propagatingIds, id] } : r)),
  };
}

/** The attachment that is a Direct Connect gateway's association. The same defaults apply to it. */
export function withDxAttachment(t: AwsTopology, tgw: TransitGateway, dxGatewayId: string, allowedPrefixes: Cidr[]): { topology: AwsTopology; id: string } {
  const id = newId("tgw-attach");
  const attachment: TransitGatewayDxAttachment = { id, tags: [], transitGatewayId: tgw.id, dxGatewayId, allowedPrefixes, ...(tgw.associationDefaultRouteTableId ? { routeTableId: tgw.associationDefaultRouteTableId } : {}) };
  return { id, topology: {
    ...t, transitGatewayDxAttachments: [...t.transitGatewayDxAttachments, attachment],
    transitGatewayRouteTables: t.transitGatewayRouteTables.map((r) => (r.id === tgw.propagationDefaultRouteTableId ? { ...r, propagatingIds: [...r.propagatingIds, id] } : r)),
  } };
}

/** Without an attachment of any kind, and without its propagations. */
export const withoutTgwAttachment = (t: AwsTopology, id: string): AwsTopology => ({
  ...t, transitGatewayAttachments: t.transitGatewayAttachments.filter((a) => a.id !== id), transitGatewayVpnAttachments: t.transitGatewayVpnAttachments.filter((a) => a.id !== id),
  transitGatewayDxAttachments: t.transitGatewayDxAttachments.filter((a) => a.id !== id),
  transitGatewayRouteTables: t.transitGatewayRouteTables.map((r) => (r.propagatingIds.includes(id) ? { ...r, propagatingIds: r.propagatingIds.filter((x) => x !== id) } : r)),
});
/** "To delete a VPN attachment", delete the VPN connection: https://docs.aws.amazon.com/vpc/latest/tgw/delete-vpn-attachment.html */
export const withoutVpnAttachment = (t: AwsTopology, vpnConnectionId: string): AwsTopology => t.transitGatewayVpnAttachments.filter((a) => a.vpnConnectionId === vpnConnectionId).reduce((x, a) => withoutTgwAttachment(x, a.id), t);

/** Appliance mode, and which subnets it uses: https://docs.aws.amazon.com/vpc/latest/tgw/modify-vpc-attachment.html */
export function modifyVpcAttachment(t: AwsTopology, id: string, change: { subnetIds?: string[]; applianceMode?: boolean }): Result {
  const a = t.transitGatewayAttachments.find((x) => x.id === id);
  if (!a) return noAttachment(id);
  let interfaces = a.interfaces;
  if (change.subnetIds) {
    const problem = subnetsProblem(t, a.vpcId, change.subnetIds);
    if (problem) return { error: problem };
    const made = interfacesIn(t, change.subnetIds, a.interfaces);
    if ("error" in made) return made;
    interfaces = made.interfaces;
  }
  return { topology: { ...t, transitGatewayAttachments: replace(t.transitGatewayAttachments, id, { interfaces, applianceMode: change.applianceMode ?? a.applianceMode }) } };
}

/** Its association and propagations go with it. Static routes to it stay and turn into blackholes, like a VPC's route to it: see `tgwRoutesOf`. */
export function deleteVpcAttachment(t: AwsTopology, id: string): Result {
  if (!t.transitGatewayAttachments.some((a) => a.id === id)) return noAttachment(id);
  return { topology: withoutTgwAttachment(t, id) };
}

export function createTgwRouteTable(t: AwsTopology, input: { name?: string; transitGatewayId: string }): Result {
  if (!t.transitGateways.some((g) => g.id === input.transitGatewayId)) return noTgw(input.transitGatewayId);
  if (tgwTablesOf(t, input.transitGatewayId).length >= QUOTAS.tgwRouteTablesPerTgw) return tgwLimit(`${input.transitGatewayId} has reached the default quota of ${QUOTAS.tgwRouteTablesPerTgw} route tables.`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const table: TransitGatewayRouteTable = { id: newId("tgw-rtb"), tags: nameTag(input.name), transitGatewayId: input.transitGatewayId, propagatingIds: [], routes: [] };
  return { topology: { ...t, transitGatewayRouteTables: [...t.transitGatewayRouteTables, table] }, id: table.id };
}

export const defaultRolesOf = (t: AwsTopology, table: TransitGatewayRouteTable): { association: boolean; propagation: boolean } => {
  const tgw = t.transitGateways.find((g) => g.id === table.transitGatewayId);
  return { association: tgw?.associationDefaultRouteTableId === table.id, propagation: tgw?.propagationDefaultRouteTableId === table.id };
};

/** "You must disassociate all attachments from it", and it can't be a default one: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteTransitGatewayRouteTable.html */
export function deleteTgwRouteTable(t: AwsTopology, id: string): Result {
  const table = t.transitGatewayRouteTables.find((r) => r.id === id);
  if (!table) return noTgwTable(id);
  const roles = defaultRolesOf(t, table);
  if (roles.association || roles.propagation) return refuse("OperationNotPermitted", `${id} is the default ${[roles.association && "association", roles.propagation && "propagation"].filter(Boolean).join(" and ")} route table of ${table.transitGatewayId}, which can't be deleted.`);
  const used = everyAttachment(t).filter((a) => a.routeTableId === id);
  if (used.length) return refuse("DependencyViolation", `${id} still has associations. Delete those of ${used.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, transitGatewayRouteTables: t.transitGatewayRouteTables.filter((r) => r.id !== id) } };
}

/** A route table and an attachment of the same transit gateway. */
function pair(t: AwsTopology, tableId: string, attachmentId: string): { table: TransitGatewayRouteTable; attachment: AnyTgwAttachment; error?: undefined } | { error: AwsError } {
  const table = t.transitGatewayRouteTables.find((r) => r.id === tableId);
  if (!table) return noTgwTable(tableId);
  const attachment = anyAttachment(t, attachmentId);
  if (!attachment) return noAttachment(attachmentId);
  return attachment.transitGatewayId === table.transitGatewayId ? { table, attachment } : refuse("InvalidParameterValue", `${tableId} and ${attachmentId} belong to different transit gateways.`);
}

/**
 * The table that routes what comes from an attachment. "You can associate only one route table with an attachment":
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AssociateTransitGatewayRouteTable.html. To change it, "you must disassociate the transit gateway route table
 * that is currently associated": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-transitgatewayroutetableassociation.html
 */
export function associateTgwRouteTable(t: AwsTopology, tableId: string, attachmentId: string): Result {
  const found = pair(t, tableId, attachmentId);
  if (found.error) return { error: found.error };
  const now = found.attachment.routeTableId;
  if (now) return refuse("Resource.AlreadyAssociated", `${attachmentId} is already associated with ${now}. Delete that association first.`);
  return { topology: { ...t, transitGatewayAttachments: replace(t.transitGatewayAttachments, attachmentId, { routeTableId: tableId }), transitGatewayVpnAttachments: replace(t.transitGatewayVpnAttachments, attachmentId, { routeTableId: tableId }), transitGatewayDxAttachments: replace(t.transitGatewayDxAttachments, attachmentId, { routeTableId: tableId }) } };
}

export function disassociateTgwRouteTable(t: AwsTopology, tableId: string, attachmentId: string): Result {
  const found = pair(t, tableId, attachmentId);
  if (found.error) return { error: found.error };
  if (found.attachment.routeTableId !== tableId) return refuse("InvalidParameterValue", `${attachmentId} isn't associated with ${tableId}.`);
  const clear = <T extends AnyTgwAttachment>(list: T[]): T[] => list.map((a) => { if (a.id !== attachmentId) return a; const { routeTableId: _was, ...rest } = a; return rest as T; });
  return { topology: { ...t, transitGatewayAttachments: clear(t.transitGatewayAttachments), transitGatewayVpnAttachments: clear(t.transitGatewayVpnAttachments), transitGatewayDxAttachments: clear(t.transitGatewayDxAttachments) } };
}

/** "An attachment can propagate its routes to one or more route tables", whichever one it's associated with. A VPN connection with static routing may be turned on here too, but has nothing to propagate: see `tgwRoutesOf`. */
export function setTgwPropagation(t: AwsTopology, tableId: string, attachmentId: string, on: boolean): Result {
  const found = pair(t, tableId, attachmentId);
  if (found.error) return { error: found.error };
  if (found.table.propagatingIds.includes(attachmentId) === on) return refuse("InvalidParameterValue", on ? `${attachmentId} already propagates to ${tableId}.` : `${attachmentId} doesn't propagate to ${tableId}.`);
  return { topology: { ...t, transitGatewayRouteTables: replace(t.transitGatewayRouteTables, tableId, { propagatingIds: on ? [...found.table.propagatingIds, attachmentId] : found.table.propagatingIds.filter((x) => x !== attachmentId) }) } };
}

/** "Create a static route for a VPC ... or ... a blackhole route that drops traffic that matches the route": https://docs.aws.amazon.com/vpc/latest/tgw/tgw-create-static-route.html. Without an attachment it's a blackhole. */
export function createTgwRoute(t: AwsTopology, tableId: string, input: { destination: string; attachmentId?: string }): Result {
  const table = t.transitGatewayRouteTables.find((r) => r.id === tableId);
  if (!table) return noTgwTable(tableId);
  const destination = canonicalCidr(input.destination);
  if (!destination) return refuse("InvalidParameterValue", `'${input.destination.trim()}' isn't an IPv4 CIDR block, such as 10.0.0.0/8. A single address needs /32.`);
  if (input.attachmentId) { const found = pair(t, tableId, input.attachmentId); if (found.error) return { error: found.error }; }
  if (table.routes.some((r) => r.destination === destination)) return refuse("RouteAlreadyExists", `${tableId} already has a static route for ${destination}. Delete it first.`);
  return { topology: { ...t, transitGatewayRouteTables: replace(t.transitGatewayRouteTables, tableId, { routes: [...table.routes, { destination, ...(input.attachmentId ? { attachmentId: input.attachmentId } : {}) }] }) } };
}

/** Static routes only: propagated ones follow the propagation. */
export function deleteTgwRoute(t: AwsTopology, tableId: string, destination: Cidr): Result {
  const table = t.transitGatewayRouteTables.find((r) => r.id === tableId);
  if (!table) return noTgwTable(tableId);
  if (!table.routes.some((r) => r.destination === destination)) return refuse("InvalidRoute.NotFound", `${tableId} has no static route for ${destination}.`);
  return { topology: { ...t, transitGatewayRouteTables: replace(t.transitGatewayRouteTables, tableId, { routes: table.routes.filter((r) => r.destination !== destination) }) } };
}

/**
 * The VPC that keeps an attachment's routes from being propagated, if there is one: "If you attach a VPC to a transit gateway and its CIDR is identical to, or overlaps
 * with, the CIDR of another VPC that's already attached to the transit gateway, the routes for the newly attached VPC aren't propagated":
 * https://docs.aws.amazon.com/vpc/latest/tgw/tgw-vpc-attachments.html. PacketWalk looks at how things are now, so once the other VPC is detached the routes appear.
 */
export function propagationBlocked(t: AwsTopology, a: TransitGatewayAttachment): Vpc | undefined {
  const vpc = t.vpcs.find((v) => v.id === a.vpcId);
  const all = attachmentsOf(t, a.transitGatewayId);
  const before = all.slice(0, all.findIndex((x) => x.id === a.id)).flatMap((x) => t.vpcs.filter((v) => v.id === x.vpcId));
  return before.find((v) => v.cidrs.some((c) => vpc?.cidrs.some((d) => cidrsOverlap(c, d))));
}

export interface TgwRoute { destination: Cidr; type: "static" | "propagated"; /** Absent on a route made as a blackhole. */ attachmentId?: string; /** With ECMP: the other attachments of the same kind that share the traffic. */ also?: string[]; state: "active" | "blackhole" }

/**
 * What's in a transit gateway route table, most specific first. "For a VPC attachment, the CIDR blocks of the VPC are propagated", and "when a static route and a
 * propagated route have the same destination, the static route has the higher priority, so the propagated route is not included in the route table".
 * States: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_TransitGatewayRoute.html. The docs don't spell out that a static route is a blackhole once its attachment is deleted.
 *
 * VPN attachments:
 * - "When dynamic routing is used with a VPN attachment [...] you can propagate the routes learned from the on-premises router through BGP to any of the transit gateway route tables". While the connection is down there's no BGP session, and so no route ("when the VPN connection is up, the BGP session is established").
 * - "For static VPNs, you'll also need to first add the static routes to the transit gateway route table" (https://docs.aws.amazon.com/vpc/latest/tgw/tgw-vpn-attachments.html). So they propagate nothing.
 * - A static route to a connection that's down is a blackhole, and still keeps the propagated route out. The guide doesn't say so: it's from AWS's own forum, https://repost.aws/questions/QUVRhZgm0NQsOUPO53eXx3cw/aws-transit-gateway-backup-vpn-path-behavior. Traffic is lost either way.
 * - For the same block: static, "VPC-propagated routes", then "Site-to-Site VPN-propagated routes". "AWS Transit Gateway only shows a preferred route."
 * - Two VPN connections with the same block share the traffic (ECMP), if it's on and their ASNs are the same: "BGP Multipath AS-Path Relax is not supported, so you can't use ECMP over different Autonomous System Numbers". Otherwise "AWS can't guarantee a consistent route prioritization order": here the older one wins, as on a virtual private gateway.
 *
 * Direct Connect gateway attachments:
 * - "When dynamic routing is used with a VPN attachment [...] or a Direct Connect gateway attachment, you can propagate the routes learned from the on-premises router through BGP". Without a virtual interface that's up there's none.
 * - For the same block "Direct Connect gateway-propagated routes" come after VPC-propagated ones and before those of VPN connections: "the Site-to-Site VPN, which is the backup route, will only display when the Direct Connect gateway is no longer advertised". A VPN connection's static route comes before both.
 * - Attachments to several Direct Connect gateways "automatically support ECMP [...] when the network prefix, prefix length, and AS_PATH are exactly the same". Whether a path has the Direct Connect gateway's ASN in it isn't said, so both that and the router's have to be the same here. Otherwise the older one wins, as above.
 * - A static route to one stays active while its virtual interfaces are down: the attachment is still there, and no page says otherwise. Traffic is lost all the same: see `overDxGateway` in walk.ts.
 */
export function tgwRoutesOf(t: AwsTopology, table: TransitGatewayRouteTable): TgwRoute[] {
  const attachments = attachmentsOf(t, table.transitGatewayId);
  const vpns = vpnAttachmentsOf(t, table.transitGatewayId).flatMap((a) => { const c = connectionOf(t, a); return c && connectionUp(c) ? [{ id: a.id, connection: c, asn: customerGatewayOf(t, c)?.bgpAsn }] : []; });
  const direct = dxAttachmentsOf(t, table.transitGatewayId);
  const fixed = table.routes.map((r): TgwRoute => ({ ...r, type: "static", state: [...attachments, ...vpns, ...direct].some((a) => a.id === r.attachmentId) ? "active" : "blackhole" }));
  const propagated = attachments.filter((a) => table.propagatingIds.includes(a.id) && !propagationBlocked(t, a))
    .flatMap((a) => (t.vpcs.find((v) => v.id === a.vpcId)?.cidrs ?? []).map((destination): TgwRoute => ({ destination, type: "propagated", attachmentId: a.id, state: "active" })));
  const ecmp = t.transitGateways.find((g) => g.id === table.transitGatewayId)?.vpnEcmp !== false;
  const learned = vpns.filter((a) => table.propagatingIds.includes(a.id) && !a.connection.staticRoutesOnly).flatMap((a) => remoteCidrs(t, a.connection).map((destination) => ({ ...a, destination })));
  const overVpn = learned.filter((a, i) => learned.findIndex((b) => b.destination === a.destination) === i).map(({ id, asn, destination }): TgwRoute => {
    const also = ecmp ? learned.filter((b) => b.destination === destination && b.id !== id && b.asn === asn).map((b) => b.id) : [];
    return { destination, type: "propagated", attachmentId: id, ...(also.length ? { also } : {}), state: "active" };
  });
  const heard = direct.filter((a) => table.propagatingIds.includes(a.id)).flatMap((a) => {
    const asn = t.dxGateways.find((g) => g.id === a.dxGatewayId)?.amazonSideAsn;
    const routes = vifsOfDxGateway(t, a.dxGatewayId).filter((v) => vifUp(t, v)).flatMap((v) => siteCidrsOf(t, v).map((destination) => ({ id: a.id, destination, path: `${asn} ${v.bgpAsn}` })));
    return routes.filter((r, i) => routes.findIndex((x) => x.destination === r.destination) === i);
  });
  const overDx = heard.filter((a, i) => heard.findIndex((b) => b.destination === a.destination) === i).map(({ id, path, destination }): TgwRoute => {
    const also = heard.filter((b) => b.destination === destination && b.id !== id && b.path === path).map((b) => b.id);
    return { destination, type: "propagated", attachmentId: id, ...(also.length ? { also } : {}), state: "active" };
  });
  /** In order of priority. */
  const ranked = [...fixed, ...propagated, ...overDx, ...overVpn];
  // Static routes are unique in a table, and VPCs whose blocks overlap don't both propagate.
  return ranked.filter((r, i) => ranked.findIndex((x) => x.destination === r.destination) === i).sort((a, b) => parseCidr(b.destination).prefix - parseCidr(a.destination).prefix);
}

/** "The most specific route for the destination address." Expects `routes` as `tgwRoutesOf` returns them. */
export const matchTgwRoute = (routes: TgwRoute[], ip: string): TgwRoute | undefined => routes.find((r) => cidrContains(r.destination, ip));

/** Both VPCs are attached to one transit gateway. Whether its route tables let them talk is another matter. */
export const shareTransitGateway = (t: AwsTopology, a: string, b: string): boolean => attachmentsInVpc(t, a).some((x) => attachmentBetween(t, x.transitGatewayId, b));

/** For `validate`: what the actions above would never have made. */
export function transitGatewayProblems(t: AwsTopology): (AwsError | null)[] {
  const bad = (message: string) => refuse("InvalidParameterValue", message).error;
  const tables = t.transitGateways.flatMap((g) => [g.associationDefaultRouteTableId, g.propagationDefaultRouteTableId].map((id) => (id && !tgwTablesOf(t, g.id).some((r) => r.id === id) ? noTgwTable(id).error : null)));
  const attachments = t.transitGatewayAttachments.flatMap((a, i) => {
    const before = { ...t, transitGatewayAttachments: t.transitGatewayAttachments.slice(0, i), vpcEndpoints: [] };
    return [
      t.transitGateways.some((g) => g.id === a.transitGatewayId) ? null : noTgw(a.transitGatewayId).error,
      t.vpcs.some((v) => v.id === a.vpcId) ? subnetsProblem(t, a.vpcId, a.interfaces.map((n) => n.subnetId)) : noVpc(a.vpcId).error,
      attachmentBetween(before, a.transitGatewayId, a.vpcId) ? bad(`${a.vpcId} is attached to ${a.transitGatewayId} more than once.`) : null,
      a.routeTableId && !tgwTablesOf(t, a.transitGatewayId).some((r) => r.id === a.routeTableId) ? noTgwTable(a.routeTableId).error : null,
      ...a.interfaces.map((n) => {
        const subnet = t.subnets.find((s) => s.id === n.subnetId);
        return !subnet || cidrContains(subnet.cidr, n.privateIp) && !usedIps(before, subnet.id).includes(n.privateIp) ? null : bad(`${n.privateIp}, the address of ${a.id} in ${subnet.id}, is in use or outside the subnet.`);
      }),
    ];
  });
  const vpns = t.transitGatewayVpnAttachments.flatMap((a, i) => [
    t.transitGateways.some((g) => g.id === a.transitGatewayId) ? null : noTgw(a.transitGatewayId).error,
    connectionOf(t, a)?.transitGatewayId === a.transitGatewayId ? null : bad(`${a.id} has no VPN connection on ${a.transitGatewayId}.`),
    t.transitGatewayVpnAttachments.slice(0, i).some((x) => x.vpnConnectionId === a.vpnConnectionId) ? bad(`${a.vpnConnectionId} has more than one attachment.`) : null,
    a.routeTableId && !tgwTablesOf(t, a.transitGatewayId).some((r) => r.id === a.routeTableId) ? noTgwTable(a.routeTableId).error : null,
  ]);
  // The rest of an association with a Direct Connect gateway is checked in `directConnectProblems`.
  const direct = t.transitGatewayDxAttachments.map((a) => (a.routeTableId && !tgwTablesOf(t, a.transitGatewayId).some((r) => r.id === a.routeTableId) ? noTgwTable(a.routeTableId).error : null));
  const routes = t.transitGatewayRouteTables.flatMap((r) => [
    t.transitGateways.some((g) => g.id === r.transitGatewayId) ? null : noTgw(r.transitGatewayId).error,
    ...r.propagatingIds.map((id) => (allAttachmentsOf(t, r.transitGatewayId).some((a) => a.id === id) ? null : noAttachment(id).error)),
    ...r.routes.map((x, i) => (canonicalCidr(x.destination) !== x.destination ? bad(`'${x.destination}' in ${r.id} isn't an IPv4 CIDR block.`) : r.routes.slice(0, i).some((y) => y.destination === x.destination) ? bad(`${r.id} has two static routes for ${x.destination}.`) : null)),
  ]);
  return [...tables, ...attachments, ...vpns, ...direct, ...routes];
}
