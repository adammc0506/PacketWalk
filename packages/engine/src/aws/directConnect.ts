// AWS Direct Connect: dedicated connections, private and transit virtual interfaces, and Direct Connect gateways with the virtual private gateways or transit gateways associated with them.
// Pages without a full address are in https://docs.aws.amazon.com/directconnect/latest/UserGuide/. Public virtual interfaces, hosted connections, LAGs, MACsec, SiteLink, IPv6 and rate limits aren't simulated.
//
// The other end is the network behind a customer gateway, the simulated one that VPN connections use too (see vpn.ts), so that one site can have both. AWS itself needs no customer gateway for Direct Connect.
// Simulated as well: the cross connect in the Direct Connect location (`linkUp`), and the BGP session on the site's own router (`bgpUp`), which advertises every block of the site.
import { cidrContains, cidrsOverlap, intToIp, parseCidr, type Cidr } from "../shared/ip";
import { canonicalCidr, cidrCovers } from "./cidr";
import { newUuid, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { labelOf, type AwsTopology, type CustomerGateway, type DxConnection, type DxGateway, type Tag, type TransitGateway, type VirtualInterface, type VpnConnection, type VpnGateway } from "./topology";
import { liveAttachmentsOf, dxAttachmentBetween, TGW_ASN, withDxAttachment, withoutTgwAttachment } from "./transitGateways";
import { amazonAsnProblem, connectionsOfCustomer, connectionsOfGateway, connectionUp, customerGatewayOf, DEFAULT_AMAZON_ASN, vpcsBehind } from "./vpn";

/** The one code its actions have for a bad request, "One or more parameters are not valid": https://docs.aws.amazon.com/directconnect/latest/APIReference/API_CreatePrivateVirtualInterface.html */
const bad = (message: string) => refuse("DirectConnectClientException", message);
const noConnection = (id: string) => bad(`The connection '${id}' does not exist.`);
const noInterface = (id: string) => bad(`The virtual interface '${id}' does not exist.`);
const noDxGateway = (id: string) => bad(`The Direct Connect gateway '${id}' does not exist.`);
/** "dxcon-fg31dyv6" and "dxvif-ffhhk74f": https://docs.aws.amazon.com/cli/latest/userguide/cli_direct-connect_code_examples.html */
const dxId = (prefix: "dxcon" | "dxvif"): string => `${prefix}-${Array.from({ length: 8 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("")}`;
/** The patterns of ConnectionName, DirectConnectGatewayName and VirtualInterfaceName: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-directconnect-connection.html, -directconnectgateway.html and -privatevirtualinterface.html. */
const nameProblem = (name: string, most: number): AwsError | null => (new RegExp(`^[\\w \\-,/]{1,${most}}$`).test(name) ? null : bad(`'${name}' isn't a valid name. It needs 1 to ${most} letters, digits, spaces, hyphens, underscores, commas or slashes.`).error);

// ---- What's connected to what

/** Either way to a site on premises. */
export type SiteLink = VpnConnection | VirtualInterface;
export const isVif = (x: SiteLink): x is VirtualInterface => "vlan" in x;
export const dxConnectionOf = (t: AwsTopology, v: VirtualInterface): DxConnection | undefined => t.dxConnections.find((c) => c.id === v.connectionId);
export const vifsOfConnection = (t: AwsTopology, id: string): VirtualInterface[] => t.virtualInterfaces.filter((v) => v.connectionId === id);
export const vifsOfDxGateway = (t: AwsTopology, id: string): VirtualInterface[] => t.virtualInterfaces.filter((v) => v.dxGatewayId === id);
/** The Direct Connect gateway a virtual private gateway is associated with: one at most. */
export const dxGatewayOfVpnGateway = (t: AwsTopology, vpnGatewayId: string): DxGateway | undefined => t.dxGateways.find((g) => g.associations.some((a) => a.vpnGatewayId === vpnGatewayId));
/** The virtual interfaces that lead to a virtual private gateway, directly or through a Direct Connect gateway. It can have both: "can be associated with a Direct Connect gateway and also attached to a virtual interface" (virtualgateways.html). */
export const vifsOfVpnGateway = (t: AwsTopology, id: string): VirtualInterface[] => { const dxg = dxGatewayOfVpnGateway(t, id)?.id; return t.virtualInterfaces.filter((v) => v.vpnGatewayId === id || (!!dxg && v.dxGatewayId === dxg)); };
export const vifsOfCustomer = (t: AwsTopology, id: string): VirtualInterface[] => t.virtualInterfaces.filter((v) => v.customerGatewayId === id);
/** All ways from a virtual private gateway to sites, and from a site into AWS. */
export const linksOfGateway = (t: AwsTopology, id: string): SiteLink[] => [...vifsOfVpnGateway(t, id), ...connectionsOfGateway(t, id)];
export const linksOfCustomer = (t: AwsTopology, id: string): SiteLink[] => [...vifsOfCustomer(t, id), ...connectionsOfCustomer(t, id)];

/** The virtual private gateways at AWS's end. */
export function gatewaysOfVif(t: AwsTopology, v: VirtualInterface): VpnGateway[] {
  const ids = v.vpnGatewayId ? [v.vpnGatewayId] : t.dxGateways.find((g) => g.id === v.dxGatewayId)?.associations.map((a) => a.vpnGatewayId) ?? [];
  return t.vpnGateways.filter((g) => ids.includes(g.id));
}
/** The attachments of a Direct Connect gateway to transit gateways, which are its associations with them. */
export const dxAssociationsOf = (t: AwsTopology, dxGatewayId: string | undefined) => t.transitGatewayDxAttachments.filter((a) => a.dxGatewayId === dxGatewayId);
/** The transit gateways at AWS's end of a transit virtual interface. */
export const hubsOfVif = (t: AwsTopology, v: VirtualInterface): TransitGateway[] => (v.type === "transit" ? dxAssociationsOf(t, v.dxGatewayId).flatMap((a) => t.transitGateways.filter((g) => g.id === a.transitGatewayId)) : []);
/** For a transit gateway: every VPC it attaches, as with `vpcsBehind`. */
export const vpcsBehindLink = (t: AwsTopology, x: SiteLink): string[] => (isVif(x) ? [...gatewaysOfVif(t, x).flatMap((g) => g.vpcId ?? []), ...hubsOfVif(t, x).flatMap((g) => liveAttachmentsOf(t, g.id).map((a) => a.vpcId))] : vpcsBehind(t, x));

/** "available: The network link is up and the connection is ready for use", and "pending: The connection has been approved and is being initialized": https://docs.aws.amazon.com/directconnect/latest/APIReference/API_CreateConnection.html. One whose link has failed would be "down"; PacketWalk doesn't keep the two apart. */
export const dxConnectionState = (c: DxConnection): "available" | "pending or down" => (c.linkUp ? "available" : "pending or down");
/** "available: A virtual interface that is able to forward traffic", and "down: A virtual interface that is BGP down" (API_CreatePrivateVirtualInterface.html, same reference). There's no session without a link. */
export const vifUp = (t: AwsTopology, v: VirtualInterface): boolean => v.bgpUp && !!dxConnectionOf(t, v)?.linkUp;
export const linkUp = (t: AwsTopology, x: SiteLink): boolean => (isVif(x) ? vifUp(t, x) : connectionUp(x));

// ---- Connections

/** "The possible values are 1 Gbps, 10 Gbps, 100 Gbps, and 400 Gbps", which can't be changed later (dedicated_connection.html). Which location has which isn't checked. */
export const DX_BANDWIDTHS = ["1Gbps", "10Gbps", "100Gbps", "400Gbps"] as const;
/** Equinix LD5 in Slough, near London: https://aws.amazon.com/directconnect/locations. The code is on https://docs.cloud.google.com/network-connectivity/docs/interconnect/how-to/cci/aws/choose-locations; AWS's own list of codes is DescribeLocations. */
export const DX_LOCATION = "EqLD5";

/** It starts without a link: AWS reviews the request and provisions a port, and then a cross connect has to be ordered with the LOA-CFA (dedicated_connection.html). See `setDxLink`. */
export function createDxConnection(t: AwsTopology, input: { name: string; location?: string; bandwidth: DxConnection["bandwidth"]; tags?: Tag[] }): Result {
  const name = input.name.trim(), location = (input.location ?? DX_LOCATION).trim(), tags = input.tags ?? [];
  if (!/^[a-zA-Z0-9-]+$/.test(location)) return bad(`'${location}' isn't the code of a Direct Connect location, such as ${DX_LOCATION}.`);
  if (!DX_BANDWIDTHS.includes(input.bandwidth)) return bad(`A dedicated connection has a port speed of ${DX_BANDWIDTHS.join(", ")}.`);
  const problem = nameProblem(name, 200) ?? tagProblem(tags);
  if (problem) return { error: problem };
  if (t.dxConnections.filter((c) => c.location === location).length >= QUOTAS.dxConnectionsPerLocation) return bad(`The default quota of ${QUOTAS.dxConnectionsPerLocation} connections at ${location} has been reached.`);
  const c: DxConnection = { id: dxId("dxcon"), tags, name, location, bandwidth: input.bandwidth, linkUp: false };
  return { topology: { ...t, dxConnections: [...t.dxConnections, c] }, id: c.id };
}

/** The cross connect in the Direct Connect location. Simulated. */
export const setDxLink = (t: AwsTopology, id: string, up: boolean): Result => (t.dxConnections.some((c) => c.id === id) ? { topology: { ...t, dxConnections: replace(t.dxConnections, id, { linkUp: up }) } } : noConnection(id));

/** "You can delete a connection as long as there are no virtual interfaces attached to it" (deleteconnection.html). */
export function deleteDxConnection(t: AwsTopology, id: string): Result {
  if (!t.dxConnections.some((c) => c.id === id)) return noConnection(id);
  const used = vifsOfConnection(t, id);
  return used.length ? bad(`${id} still has virtual interfaces. Delete ${used.map(labelOf).join(", ")} first.`) : { topology: { ...t, dxConnections: t.dxConnections.filter((c) => c.id !== id) } };
}

// ---- Virtual interfaces

/** "AWS assigned IPv4 /29 CIDR addresses allocated from the RFC 3927 169.254.0.0/16 IPv4 Link-Local range" (create-private-vif.html). Which one it picks isn't documented: here the first free one from 169.254.100.0 on, away from the VPN tunnels' own. */
function peerAddresses(t: AwsTopology): { amazonAddress: string; customerAddress: string } {
  const used = new Set(t.virtualInterfaces.map((v) => v.amazonAddress));
  const { network } = parseCidr("169.254.100.0/29");
  for (let n = 0; ; n++) { const at = (host: number) => `${intToIp(network + 8 * n + host)}/29`; if (!used.has(at(1))) return { amazonAddress: at(1), customerAddress: at(2) }; }
}

interface VifInput { name: string; connectionId: string; vlan: number; bgpAsn: number; /** Whose network is at the other end. Simulated. */ customerGatewayId: string; tags?: Tag[] }
export interface PrivateVifInput extends VifInput { /** One of these two. */ vpnGatewayId?: string; dxGatewayId?: string }
export interface TransitVifInput extends VifInput { dxGatewayId: string }

/**
 * "A private virtual interface can be connected to either a Direct Connect gateway or a Virtual Private Gateway (VGW)": https://docs.aws.amazon.com/directconnect/latest/APIReference/API_CreatePrivateVirtualInterface.html
 * WorkingWithVirtualInterfaces.html has the rest: a VLAN "that's not already in use on your connection", "between 1 and 4094"; and "You can't use the same ASN for the customer gateway and virtual gateway/Direct Connect gateway on the virtual interface".
 * The ASN: "The valid values are 1 to 4294967294" (create-private-vif.html). It starts without a BGP session: the router has to be configured first. See `setVifBgp`.
 */
export const createPrivateVif = (t: AwsTopology, input: PrivateVifInput): Result => createVif(t, input, false);

/**
 * "A transit virtual interface should be used to access one or more transit gateways associated with Direct Connect gateways": https://docs.aws.amazon.com/directconnect/latest/APIReference/API_CreateTransitVirtualInterface.html
 * It always ends at a Direct Connect gateway (create-transit-vif-for-gateway.html). The VLAN, the ASNs and the addresses are as for a private one.
 */
export const createTransitVif = (t: AwsTopology, input: TransitVifInput): Result => createVif(t, input, true);

/**
 * Both kinds on one Direct Connect gateway: it can't have a transit gateway when it "is already associated with a virtual private gateway or is attached to a private virtual interface" (direct-connect-transit-gateways.html). No page says which request is refused when the virtual interface comes last,
 * only that a Direct Connect gateway carries traffic between transit virtual interfaces and transit gateways, and private ones and virtual private gateways. So it's refused here.
 */
function mixedVif(t: AwsTopology, g: DxGateway, transit: boolean): AwsError | null {
  const [vgw, hub] = [g.associations[0]?.vpnGatewayId, dxAssociationsOf(t, g.id)[0]?.transitGatewayId];
  if (transit && vgw) return bad(`${labelOf(g)} is associated with the virtual private gateway ${vgw}. A transit virtual interface needs a Direct Connect gateway for transit gateways.`).error;
  if (!transit && hub) return bad(`${labelOf(g)} is associated with the transit gateway ${hub}. A private virtual interface needs a Direct Connect gateway for virtual private gateways.`).error;
  const other = vifsOfDxGateway(t, g.id).find((v) => (v.type === "transit") !== transit);
  return other ? bad(`${labelOf(g)} already has a ${transit ? "private" : "transit"} virtual interface, ${labelOf(other)}. Use another Direct Connect gateway for this one.`).error : null;
}

function createVif(t: AwsTopology, input: PrivateVifInput, transit: boolean): Result {
  const name = input.name.trim(), tags = input.tags ?? [];
  if (!t.dxConnections.some((c) => c.id === input.connectionId)) return noConnection(input.connectionId);
  if (transit && (input.vpnGatewayId || !input.dxGatewayId)) return bad("A transit virtual interface needs a Direct Connect gateway.");
  if (!input.vpnGatewayId === !input.dxGatewayId) return bad("A private virtual interface needs a virtual private gateway or a Direct Connect gateway, and not both.");
  const end = input.dxGatewayId ? t.dxGateways.find((g) => g.id === input.dxGatewayId) : t.vpnGateways.find((g) => g.id === input.vpnGatewayId);
  if (!end) return input.dxGatewayId ? noDxGateway(input.dxGatewayId) : bad(`The virtual private gateway '${input.vpnGatewayId}' does not exist.`);
  if (!t.customerGateways.some((g) => g.id === input.customerGatewayId)) return bad("Choose the simulated network that your router belongs to.");
  if (!Number.isInteger(input.vlan) || input.vlan < 1 || input.vlan > 4094) return bad("A VLAN is a number between 1 and 4094.");
  const there = vifsOfConnection(t, input.connectionId), twin = there.find((v) => v.vlan === input.vlan);
  if (twin) return bad(`VLAN ${input.vlan} is already in use on ${input.connectionId}, by ${labelOf(twin)}.`);
  if (!Number.isInteger(input.bgpAsn) || input.bgpAsn < 1 || input.bgpAsn > 4294967294) return bad(`${input.bgpAsn} isn't an ASN between 1 and 4294967294.`);
  if (input.bgpAsn === end.amazonSideAsn) return bad(`${end.id} has the ASN ${end.amazonSideAsn} too. The two sides of the BGP session need different ones.`);
  const most = transit ? QUOTAS.transitInterfacesPerDxConnection : QUOTAS.virtualInterfacesPerDxConnection;
  if (there.filter((v) => (v.type === "transit") === transit).length >= most) return bad(`A dedicated connection has at most ${most} ${transit ? "transit" : "private"} virtual interfaces.`);
  if (there.length >= QUOTAS.allInterfacesPerDxConnection) return bad(`A dedicated connection has at most ${QUOTAS.allInterfacesPerDxConnection} virtual interfaces in all.`);
  if (input.dxGatewayId && vifsOfDxGateway(t, input.dxGatewayId).length >= QUOTAS.virtualInterfacesPerDxGateway) return bad(`A Direct Connect gateway has at most ${QUOTAS.virtualInterfacesPerDxGateway} virtual interfaces.`);
  const problem = (input.dxGatewayId ? mixedVif(t, end as DxGateway, transit) : null) ?? nameProblem(name, 100) ?? tagProblem(tags);
  if (problem) return { error: problem };
  const v: VirtualInterface = { id: dxId("dxvif"), tags, ...(transit ? { type: "transit" as const } : {}), name, connectionId: input.connectionId, vlan: input.vlan, bgpAsn: input.bgpAsn, ...(input.dxGatewayId ? { dxGatewayId: input.dxGatewayId } : { vpnGatewayId: input.vpnGatewayId }), ...peerAddresses(t), customerGatewayId: input.customerGatewayId, bgpUp: false };
  return { topology: { ...t, virtualInterfaces: [...t.virtualInterfaces, v] }, id: v.id };
}

/** The BGP session on the site's own router. Simulated. */
export const setVifBgp = (t: AwsTopology, id: string, up: boolean): Result => (t.virtualInterfaces.some((v) => v.id === id) ? { topology: { ...t, virtualInterfaces: replace(t.virtualInterfaces, id, { bgpUp: up }) } } : noInterface(id));
export const deleteVif = (t: AwsTopology, id: string): Result => (t.virtualInterfaces.some((v) => v.id === id) ? { topology: { ...t, virtualInterfaces: t.virtualInterfaces.filter((v) => v.id !== id) } } : noInterface(id));

// ---- Direct Connect gateways

/** "The ASN must be in the 64,512 to 65,534 range or 4,200,000,000 to 4,294,967,294 range" (create-direct-connect-gateway.html). The default is in the template reference. */
export function createDxGateway(t: AwsTopology, input: { name: string; amazonSideAsn?: number; tags?: Tag[] }): Result {
  const name = input.name.trim(), amazonSideAsn = input.amazonSideAsn ?? DEFAULT_AMAZON_ASN, tags = input.tags ?? [];
  const asn = amazonAsnProblem(amazonSideAsn);
  const problem = (asn && bad(asn.message).error) ?? nameProblem(name, 100) ?? tagProblem(tags);
  if (problem) return { error: problem };
  if (t.dxGateways.length >= QUOTAS.dxGatewaysPerAccount) return bad(`The default quota of ${QUOTAS.dxGatewaysPerAccount} Direct Connect gateways has been reached.`);
  const g: DxGateway = { id: newUuid(), tags, name, amazonSideAsn, associations: [] };
  return { topology: { ...t, dxGateways: [...t.dxGateways, g] }, id: g.id };
}

/** "You must first delete all virtual interfaces that are attached to the Direct Connect gateway and disassociate all virtual private gateways", and transit gateways alike: https://docs.aws.amazon.com/directconnect/latest/APIReference/API_DeleteDirectConnectGateway.html */
export function deleteDxGateway(t: AwsTopology, id: string): Result {
  const g = t.dxGateways.find((x) => x.id === id);
  if (!g) return noDxGateway(id);
  const vifs = vifsOfDxGateway(t, id);
  if (vifs.length) return bad(`${id} still has virtual interfaces. Delete ${vifs.map(labelOf).join(", ")} first.`);
  const left = [...g.associations.map((a) => a.vpnGatewayId), ...dxAssociationsOf(t, id).map((a) => a.transitGatewayId)];
  if (left.length) return bad(`${id} is still associated with ${left.join(", ")}. Disassociate that first.`);
  return { topology: { ...t, dxGateways: t.dxGateways.filter((x) => x.id !== id) } };
}

/** For a transit gateway "this parameter is required" (API_CreateDirectConnectGatewayAssociation.html). For a virtual private gateway the API lets you leave the list out, and no page of AWS's says what is advertised then. So it has to be given here, and the form starts with the VPC's own blocks. */
function prefixesProblem(prefixes: string[], transit = false): AwsError | null {
  const wrong = prefixes.find((p) => !canonicalCidr(p));
  if (wrong !== undefined) return bad(`'${wrong.trim()}' isn't an IPv4 CIDR block, such as 10.0.0.0/16.`).error;
  if (transit && !prefixes.length) return bad("An association with a transit gateway needs allowed prefixes.").error;
  return prefixes.length ? null : bad("Give at least one allowed prefix. PacketWalk doesn't simulate an empty list, because AWS doesn't document what it does.").error;
}
const canonical = (prefixes: string[]): Cidr[] => [...new Set(prefixes.map((p) => canonicalCidr(p)!))];

/**
 * "The virtual private gateway must be attached to a VPC and must not be associated with another Direct Connect gateway": https://docs.aws.amazon.com/directconnect/latest/APIReference/API_CreateDirectConnectGatewayAssociation.html
 * "The VPCs to which you connect through a Direct Connect gateway cannot have overlapping CIDR blocks" (virtualgateways.html). For a block added to a VPC later the page only says to "ensure" it, so that isn't refused: see `deviceRoute` in walk.ts.
 * "You cannot attach a Direct Connect gateway to a virtual private gateway when the Direct Connect gateway is already associated with a Transit Gateway" (same page). For a transit gateway: see `associateTransitGateway`.
 */
export function associateDxGateway(t: AwsTopology, id: string, gatewayId: string, allowedPrefixes: string[]): Result {
  const g = t.dxGateways.find((x) => x.id === id);
  if (!g) return noDxGateway(id);
  if (gatewayId.startsWith("tgw-")) return associateTransitGateway(t, g, gatewayId, allowedPrefixes);
  const vpnGatewayId = gatewayId;
  const vgw = t.vpnGateways.find((x) => x.id === vpnGatewayId);
  if (!vgw) return bad(`The virtual private gateway '${vpnGatewayId}' does not exist.`);
  if (!vgw.vpcId) return bad(`${vpnGatewayId} isn't attached to a VPC. Attach it first.`);
  const hub = dxAssociationsOf(t, id)[0] ?? vifsOfDxGateway(t, id).find((v) => v.type === "transit");
  if (hub) return bad(`${labelOf(g)} ${"transitGatewayId" in hub ? `is associated with the transit gateway ${hub.transitGatewayId}` : `has a transit virtual interface, ${labelOf(hub)}`}. It can't have virtual private gateways too: use another Direct Connect gateway for those.`);
  const other = dxGatewayOfVpnGateway(t, vpnGatewayId);
  if (other) return bad(`${vpnGatewayId} is already associated with ${labelOf(other)}. A virtual private gateway can have one Direct Connect gateway.`);
  const blocksOf = (gatewayId: string) => t.vpcs.find((v) => v.id === t.vpnGateways.find((x) => x.id === gatewayId)?.vpcId)?.cidrs ?? [];
  const clash = g.associations.find((a) => blocksOf(a.vpnGatewayId).some((x) => blocksOf(vpnGatewayId).some((y) => cidrsOverlap(x, y))));
  if (clash) return bad(`The VPC of ${vpnGatewayId} overlaps with the VPC of ${clash.vpnGatewayId}, which is associated with ${labelOf(g)} too.`);
  if (g.associations.length >= QUOTAS.vpnGatewaysPerDxGateway) return bad(`A Direct Connect gateway has at most ${QUOTAS.vpnGatewaysPerDxGateway} virtual private gateways.`);
  const problem = prefixesProblem(allowedPrefixes);
  return problem ? { error: problem } : { topology: { ...t, dxGateways: replace(t.dxGateways, id, { associations: [...g.associations, { vpnGatewayId, allowedPrefixes: canonical(allowedPrefixes) }] }) } };
}

/** "Allowed prefix overlaps are not allowed when multiple Transit Gateways are associated with a Direct Connect gateway": 0.0.0.0/0 for one leaves nothing for another (allowed-to-prefixes.html). And at most 200 "prefixes per AWS Transit Gateway from AWS to on-premise on a transit virtual interface" (limits.html). */
function transitPrefixesProblem(t: AwsTopology, dxGatewayId: string, tgwId: string, prefixes: string[]): AwsError | null {
  const problem = prefixesProblem(prefixes, true);
  if (problem) return problem;
  const wanted = canonical(prefixes);
  if (wanted.length > QUOTAS.allowedPrefixesPerTransitGateway) return bad(`A transit gateway can have at most ${QUOTAS.allowedPrefixesPerTransitGateway} allowed prefixes. Use a wider block for several VPCs.`).error;
  for (const a of dxAssociationsOf(t, dxGatewayId)) {
    const clash = a.transitGatewayId !== tgwId && wanted.find((p) => a.allowedPrefixes.some((q) => cidrsOverlap(p, q)));
    if (clash) return bad(`${clash} overlaps with an allowed prefix of ${a.transitGatewayId}, which is associated with the same Direct Connect gateway.`).error;
  }
  return null;
}

/**
 * With a transit gateway, which then has an attachment for it: "An association between the Direct Connect gateway and the transit gateway" (https://docs.aws.amazon.com/vpc/latest/tgw/tgw-dcg-attachments.html).
 * - Not when it's "already associated with a virtual private gateway or is attached to a private virtual interface" (direct-connect-transit-gateways.html).
 * - The two ASNs "must be different. For example, if you use the default ASN 64512 for both [...], the association request fails" (create-transit-vif-for-gateway.html).
 */
function associateTransitGateway(t: AwsTopology, g: DxGateway, tgwId: string, allowedPrefixes: string[]): Result {
  const tgw = t.transitGateways.find((x) => x.id === tgwId);
  if (!tgw) return bad(`The transit gateway '${tgwId}' does not exist.`);
  const vif = vifsOfDxGateway(t, g.id).find((v) => v.type !== "transit");
  if (g.associations.length || vif) return bad(`${labelOf(g)} ${vif ? `has a private virtual interface, ${labelOf(vif)}` : `is associated with the virtual private gateway ${g.associations[0].vpnGatewayId}`}. It can't have transit gateways too: use another Direct Connect gateway for those.`);
  if (dxAttachmentBetween(t, g.id, tgwId)) return bad(`${tgwId} is already associated with ${labelOf(g)}.`);
  if (g.amazonSideAsn === TGW_ASN) return bad(`${labelOf(g)} and ${tgwId} both have the ASN ${TGW_ASN}. They need different ones. PacketWalk's transit gateways always have this one, and a Direct Connect gateway keeps the one it was created with: create another with its own ASN, such as 64513.`);
  if (dxAssociationsOf(t, g.id).length >= QUOTAS.transitGatewaysPerDxGateway) return bad(`A Direct Connect gateway has at most ${QUOTAS.transitGatewaysPerDxGateway} transit gateways.`);
  if (t.transitGatewayDxAttachments.filter((a) => a.transitGatewayId === tgwId).length >= QUOTAS.dxGatewaysPerTransitGateway) return bad(`A transit gateway has at most ${QUOTAS.dxGatewaysPerTransitGateway} Direct Connect gateways.`);
  const problem = transitPrefixesProblem(t, g.id, tgwId, allowedPrefixes);
  return problem ? { error: problem } : withDxAttachment(t, tgw, g.id, canonical(allowedPrefixes));
}

/** "Add or remove prefixes from the association": https://docs.aws.amazon.com/directconnect/latest/APIReference/API_UpdateDirectConnectGatewayAssociation.html */
export function setAllowedPrefixes(t: AwsTopology, id: string, gatewayId: string, allowedPrefixes: string[]): Result {
  const g = t.dxGateways.find((x) => x.id === id);
  if (!g) return noDxGateway(id);
  const hub = dxAttachmentBetween(t, id, gatewayId);
  if (hub) {
    const wrong = transitPrefixesProblem(t, id, gatewayId, allowedPrefixes);
    return wrong ? { error: wrong } : { topology: { ...t, transitGatewayDxAttachments: replace(t.transitGatewayDxAttachments, hub.id, { allowedPrefixes: canonical(allowedPrefixes) }) } };
  }
  const vpnGatewayId = gatewayId;
  if (!g.associations.some((a) => a.vpnGatewayId === vpnGatewayId)) return bad(`${vpnGatewayId} isn't associated with ${id}.`);
  const problem = prefixesProblem(allowedPrefixes);
  return problem ? { error: problem } : { topology: { ...t, dxGateways: replace(t.dxGateways, id, { associations: g.associations.map((a) => (a.vpnGatewayId === vpnGatewayId ? { ...a, allowedPrefixes: canonical(allowedPrefixes) } : a)) }) } };
}

/** A transit gateway's attachment goes with it. Static routes to that stay, as blackholes: see `tgwRoutesOf`. */
export function disassociateDxGateway(t: AwsTopology, id: string, vpnGatewayId: string): Result {
  const g = t.dxGateways.find((x) => x.id === id);
  if (!g) return noDxGateway(id);
  const hub = dxAttachmentBetween(t, id, vpnGatewayId);
  if (hub) return { topology: withoutTgwAttachment(t, hub.id) };
  return g.associations.some((a) => a.vpnGatewayId === vpnGatewayId) ? { topology: withoutAssociation(t, vpnGatewayId) } : bad(`${vpnGatewayId} isn't associated with ${id}.`);
}

/** Also when the gateway leaves its VPC: "Detaching a virtual private gateway from a VPC also disassociates the virtual private gateway from a Direct Connect gateway" (virtualgateways.html). */
export const withoutAssociation = (t: AwsTopology, vpnGatewayId: string): AwsTopology => ({ ...t, dxGateways: t.dxGateways.map((g) => (g.associations.some((a) => a.vpnGatewayId === vpnGatewayId) ? { ...g, associations: g.associations.filter((a) => a.vpnGatewayId !== vpnGatewayId) } : g)) });

// ---- Routes

/** What the site's router advertises to AWS over a virtual interface: in PacketWalk every block of its network. */
export const siteCidrsOf = (t: AwsTopology, v: VirtualInterface): Cidr[] => t.customerGateways.find((g) => g.id === v.customerGatewayId)?.site.cidrs ?? [];

/** One of the two gateways: the one it leads to. */
export interface AdvertisedRoute { destination: Cidr; vpnGatewayId?: string; transitGatewayId?: string; /** The allowed prefixes keep it from being advertised. */ filtered: boolean }
/**
 * What AWS advertises to the site's router. Through a Direct Connect gateway the allowed prefixes are a filter: "When the allowed prefixes list is set to 10.0.0.0/15, you do receive 10.0.0.0/16", and with 10.0.0.0/24 or 22.0.0.0/24 "you do not receive any route". What's advertised is
 * always the VPC's own block, never the prefix in the list (allowed-to-prefixes.html). Straight to a virtual private gateway there's no filter: https://aws.amazon.com/premiumsupport/knowledge-center/direct-connect-vpc-bgp/
 * With transit gateways the prefixes in the list are advertised themselves, whatever the VPCs have: with VPC 10.0.0.0/16 and 10.0.0.0/24, 22.0.0.0/24 or 10.0.0.0/8 in the list, that's what the router receives (same page, "Transit Gateway associations").
 */
export function advertisedOver(t: AwsTopology, v: VirtualInterface): AdvertisedRoute[] {
  if (v.type === "transit") return dxAssociationsOf(t, v.dxGatewayId).flatMap((a) => a.allowedPrefixes.map((destination) => ({ destination, transitGatewayId: a.transitGatewayId, filtered: false })));
  const allowed = (id: string) => t.dxGateways.find((g) => g.id === v.dxGatewayId)?.associations.find((a) => a.vpnGatewayId === id)?.allowedPrefixes;
  return gatewaysOfVif(t, v).flatMap((g) => (t.vpcs.find((x) => x.id === g.vpcId)?.cidrs ?? []).map((destination) => ({ destination, vpnGatewayId: g.id, filtered: !!v.dxGatewayId && !allowed(g.id)?.some((p) => cidrCovers(p, destination)) })));
}

/**
 * The VPC an address belongs to when a Direct Connect gateway can send traffic for the site straight back to it. "An exception to this rule, implemented in November 2021, is when a supernet is advertised across two or more VPCs, which have their attached virtual private gateways (VGWs) associated to the same Direct Connect
 * gateway and on the same virtual interface. In this case, VPCs can communicate with each other via the Direct Connect endpoint", and with transit gateways it "does not prevent traffic from being sent from one gateway association back to the gateway association itself (for example when you have an on-premises supernet
 * route that contains the prefixes from the gateway association)": https://docs.aws.amazon.com/directconnect/latest/UserGuide/direct-connect-gateways-intro.html. The page virtualgateways.html still says that VPCs can't communicate this way, so the walk says "not simulated".
 * Not when the site advertises something more specific than the VPC's block: the longest prefix wins (routing-and-bgp.html).
 */
export function vpcAcross(t: AwsTopology, v: VirtualInterface, ip: string): { vpcId: string; advertised: Cidr } | undefined {
  if (!v.dxGatewayId) return undefined;
  const longest = (list: Cidr[]) => list.filter((c) => cidrContains(c, ip)).sort((a, b) => parseCidr(b).prefix - parseCidr(a).prefix)[0];
  const advertised = longest(siteCidrsOf(t, v));
  if (!advertised) return undefined;
  const vpc = t.vpcs.filter((x) => vpcsBehindLink(t, v).includes(x.id)).find((x) => { const block = longest(x.cidrs); return block && cidrCovers(advertised, block); });
  return vpc && { vpcId: vpc.id, advertised };
}

/** What AWS allows, but may surprise. For the page of a Direct Connect gateway: see `vpcAcross`. The advice is from the same page. */
export function dxGatewayWarnings(t: AwsTopology, g: DxGateway): string[] {
  return vifsOfDxGateway(t, g.id).flatMap((v) => siteCidrsOf(t, v).flatMap((advertised) => {
    const inside = t.vpcs.filter((x) => vpcsBehindLink(t, v).includes(x.id) && x.cidrs.some((c) => cidrCovers(advertised, c)));
    if (inside.length < 2) return [];
    return [`The network on premises advertises ${advertised} on ${labelOf(v)}, which includes the blocks of ${inside.map(labelOf).join(" and ")}. On AWS these VPCs can then reach each other through this Direct Connect gateway, which PacketWalk doesn't simulate. To keep them apart, advertise more specific blocks that don't overlap with them, ${v.type === "transit" ? "or add blackhole routes to the transit gateway route tables" : "or use a Direct Connect gateway for each VPC"}.`];
  }));
}

/** For `validate`: what the actions above would never have made. */
export function directConnectProblems(t: AwsTopology): (AwsError | null)[] {
  return [
    ...t.dxConnections.map((c, i) => createDxConnection({ ...t, dxConnections: t.dxConnections.slice(0, i) }, c).error ?? null),
    ...t.dxGateways.map((g, i) => createDxGateway({ ...t, dxGateways: t.dxGateways.slice(0, i) }, g).error
      ?? g.associations.map((a, k) => {
        const e = associateDxGateway({ ...t, dxGateways: [...t.dxGateways.slice(0, i), { ...g, associations: g.associations.slice(0, k) }] }, g.id, a.vpnGatewayId, a.allowedPrefixes).error;
        // Two VPCs can come to overlap later, by a block added to one of them.
        return e && !e.message.includes(" overlaps with the VPC of ") ? e : null;
      }).find((e) => e) ?? null),
    ...t.virtualInterfaces.map((v, i) => createVif({ ...t, virtualInterfaces: t.virtualInterfaces.slice(0, i) }, v, v.type === "transit").error ?? null),
    ...t.transitGatewayDxAttachments.map((a, i) => associateDxGateway({ ...t, transitGatewayDxAttachments: t.transitGatewayDxAttachments.slice(0, i) }, a.dxGatewayId, a.transitGatewayId, a.allowedPrefixes).error ?? null),
  ];
}

/** The customer gateway whose simulated network is at the other end. */
export const siteOf = (t: AwsTopology, x: SiteLink): CustomerGateway | undefined => (isVif(x) ? t.customerGateways.find((g) => g.id === x.customerGatewayId) : customerGatewayOf(t, x));
