// VPC peering connections: requested by one VPC's owner, accepted by the other's, and used only once route tables on both sides lead to them.
// Rules: https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html, unless another page is named.
import { cidrsOverlap, type Cidr } from "../shared/ip";
import { currentAccountId, ownerOf, wholeOf } from "./accounts";
import { dnsNamesOn } from "./dns";
import { nameTag, noPeering, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { labelOf, newId, type AwsTopology, type RouteTable, type Vpc, type VpcPeeringConnection } from "./topology";

/** The peering connections a VPC is one end of, whatever their status. */
export const peeringsOf = (t: AwsTopology, vpcId: string): VpcPeeringConnection[] => t.peeringConnections.filter((p) => p.requesterVpcId === vpcId || p.accepterVpcId === vpcId);

/** The VPC at the other end. */
export const otherVpcId = (p: VpcPeeringConnection, vpcId: string): string => (p.requesterVpcId === vpcId ? p.accepterVpcId : p.requesterVpcId);

/** A VPC of this account, or of another one. */
const anyVpc = (t: AwsTopology, id: string): Vpc | undefined => t.vpcs.find((v) => v.id === id) ?? wholeOf(t).vpcs.find((v) => v.id === id);

export const accepterOwner = (p: VpcPeeringConnection): string => p.accepterOwnerId ?? ownerOf(p);
export const betweenAccounts = (p: VpcPeeringConnection): boolean => accepterOwner(p) !== ownerOf(p);

export interface PeeringEnd { vpcId: string; ownerId: string; /** It's in the account that's looking. */ mine: boolean; /** Not there for another account's VPC while the connection isn't active. */ cidrs?: Cidr[] }
/**
 * What an account sees of one end. Of another account's VPC that's its ID, its owner and, once the connection is active, its blocks: "CIDR block information is only returned when describing an active VPC peering connection"
 * (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_VpcPeeringConnection.html).
 */
export function peeringEnd(t: AwsTopology, p: VpcPeeringConnection, vpcId: string): PeeringEnd {
  const ownerId = vpcId === p.requesterVpcId ? ownerOf(p) : accepterOwner(p), mine = ownerId === currentAccountId(t);
  const cidrs = mine || p.status === "active" ? anyVpc(t, vpcId)?.cidrs : undefined;
  return { vpcId, ownerId, mine, ...(cidrs ? { cidrs } : {}) };
}

/** The connection that carries traffic between two VPCs, if there is one. */
export const activePeering = (t: AwsTopology, a: string, b: string): VpcPeeringConnection | undefined =>
  peeringsOf(t, a).find((p) => p.status === "active" && otherVpcId(p, a) === b);

/** Route tables, on either side, with a route to it. */
export const tablesWithPeering = (t: AwsTopology, id: string): RouteTable[] => t.routeTables.filter((r) => r.routes.some((x) => x.target.type === "vpc-peering-connection" && x.target.id === id));

/** "if any of the CIDR blocks overlap, even if you intend to use only the non-overlapping CIDR blocks". The first pair that does. */
export function overlapBetween(a: Vpc, b: Vpc): [string, string] | undefined {
  for (const x of a.cidrs) for (const y of b.cidrs) if (cidrsOverlap(x, y)) return [x, y];
  return undefined;
}

/**
 * Request a connection. With overlapping blocks AWS doesn't refuse the request: "the VPC peering connection has a status of `failed`"
 * (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpcPeeringConnection.html). The page has nothing about a VPC and itself: refused here.
 * "The accepter VPC can belong to another AWS account" (same page): `peerOwnerId`, by default your own. Its blocks aren't looked at any differently. The pages don't say what AWS answers for an account or VPC that isn't there: refused here.
 * The quota of 50 active connections per VPC can't be reached with ten accounts of five VPCs.
 */
export function createPeeringConnection(t: AwsTopology, input: { name?: string; vpcId: string; peerVpcId: string; peerOwnerId?: string }): Result {
  const requester = t.vpcs.find((v) => v.id === input.vpcId);
  if (!requester) return noVpc(input.vpcId);
  const account = currentAccountId(t), peerOwnerId = input.peerOwnerId?.trim() || account, abroad = peerOwnerId !== account;
  if (!/^\d{12}$/.test(peerOwnerId)) return refuse("InvalidParameterValue", `'${peerOwnerId}' isn't an AWS account ID. It has 12 digits.`);
  if (abroad && !t.organization?.accounts.some((a) => a.id === peerOwnerId && !a.closed)) return refuse("InvalidParameterValue", `PacketWalk has no account ${peerOwnerId}. It knows the accounts of your organization.`);
  const accepter = (abroad ? wholeOf(t) : t).vpcs.find((v) => v.id === input.peerVpcId.trim() && (!abroad || ownerOf(v) === peerOwnerId));
  if (!accepter) return abroad ? refuse("InvalidVpcID.NotFound", `The vpc ID '${input.peerVpcId.trim()}' does not exist in the account ${peerOwnerId}.`) : noVpc(input.peerVpcId);
  if (requester.id === accepter.id) return refuse("InvalidParameterValue", `${requester.id} can't be peered with itself. Choose two different VPCs.`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  // "You cannot have more than one VPC peering connection between two VPCs at the same time."
  const there = peeringsOf(t, requester.id).find((p) => p.status !== "failed" && otherVpcId(p, requester.id) === accepter.id);
  if (there) return refuse("VpcPeeringConnectionAlreadyExists", `A VPC peering connection between the VPCs already exists: ${labelOf(there)}, which is ${there.status}.`);
  if (t.peeringConnections.filter((p) => p.status === "pending-acceptance" && ownerOf(p) === account).length >= QUOTAS.outstandingPeeringRequests) return refuse("OutstandingVpcPeeringConnectionLimitExceeded", `You've reached the limit on the number of VPC peering connection requests that you can create: ${QUOTAS.outstandingPeeringRequests} are waiting to be accepted.`);
  const p: VpcPeeringConnection = { id: newId("pcx"), tags: nameTag(input.name), requesterVpcId: requester.id, accepterVpcId: accepter.id, ...(abroad ? { accepterOwnerId: peerOwnerId } : {}), status: overlapBetween(requester, accepter) ? "failed" : "pending-acceptance" };
  return { topology: { ...t, peeringConnections: [...t.peeringConnections, p] }, id: p.id };
}

/** Only a request that is waiting can be accepted or rejected: https://docs.aws.amazon.com/vpc/latest/peering/accept-vpc-peering-connection.html */
function waiting(t: AwsTopology, id: string, what: string): AwsError | null {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id).error;
  return p.status === "pending-acceptance" ? null : { code: "InvalidStateTransition", message: `${id} is ${p.status}. Only a request that is pending-acceptance can be ${what}.` };
}

/** "the owner of the accepter VPC can accept or reject the request" (vpc-peering-basics.html), and "You can't accept a VPC peering connection request that you sent to another AWS account" (accept-vpc-peering-connection.html). */
function forAccepter(t: AwsTopology, id: string, what: string): AwsError | null {
  const p = t.peeringConnections.find((x) => x.id === id), problem = waiting(t, id, what);
  if (problem || !p || accepterOwner(p) === currentAccountId(t)) return problem;
  return { code: "OperationNotPermitted", message: `You sent ${id} to the account ${accepterOwner(p)}. Only the owner of the accepter VPC can have it ${what}.` };
}

/** Accepted requests are `provisioning` for a moment on AWS, then `active`. */
export function acceptPeeringConnection(t: AwsTopology, id: string): Result {
  const problem = forAccepter(t, id, "accepted");
  return problem ? { error: problem } : { topology: { ...t, peeringConnections: replace(t.peeringConnections, id, { status: "active" }) } };
}

const without = (t: AwsTopology, id: string) => ({ topology: { ...t, peeringConnections: t.peeringConnections.filter((p) => p.id !== id) } });

/** AWS shows a rejected, deleted or failed connection for two hours more, and to the other account for up to two days. PacketWalk removes the first two at once. */
export function rejectPeeringConnection(t: AwsTopology, id: string): Result {
  const problem = forAccepter(t, id, "rejected");
  return problem ? { error: problem } : { ...without(t, id), apiAction: "ec2:RejectVpcPeeringConnection" };
}

/** Either owner once it's active. While it's pending, "The owner of the requester VPC can delete" it, and the accepter's owner rejects it instead. "You cannot delete a VPC peering connection that's in the `failed` or `rejected` state": API_DeleteVpcPeeringConnection.html, same reference. */
export function deletePeeringConnection(t: AwsTopology, id: string): Result {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id);
  if (p.status === "failed") return refuse("InvalidStateTransition", `${id} is failed. A failed connection can't be accepted, rejected or deleted. AWS removes it after 2 hours.`);
  if (p.status === "pending-acceptance" && ownerOf(p) !== currentAccountId(t)) return refuse("OperationNotPermitted", `${id} is pending-acceptance, and only the owner of the requester VPC, in the account ${ownerOf(p)}, can delete it. Reject it instead.`);
  return without(t, id);
}

/**
 * "You cannot delete a VPC for which you have a `pending-acceptance` request from a VPC in another account. You must first reject the VPC peering connection request":
 * https://docs.aws.amazon.com/vpc/latest/peering/delete-vpc-peering-connection.html
 */
export const requestFromAbroad = (t: AwsTopology, vpcId: string): VpcPeeringConnection | undefined => t.peeringConnections.find((p) => p.status === "pending-acceptance" && p.accepterVpcId === vpcId && betweenAccounts(p));

/** Not an AWS action: skips the two hours a failed connection "remains visible to the requester". */
export function skipFailedPeering(t: AwsTopology, id: string): Result {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id);
  return p.status === "failed" ? without(t, id) : refuse("InvalidStateTransition", `${id} is ${p.status}, not failed.`);
}

/**
 * "Edit DNS settings". Each side decides about its own instances: with `requester` on, their public DNS names give private addresses when asked from the accepter VPC
 * (`AllowDnsResolutionFromRemoteVpc`: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_PeeringConnectionOptionsRequest.html, and the console's own labels on
 * https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-dns.html). That page also: "Both VPCs must be enabled for DNS hostnames and DNS resolution", and the connection
 * "must be in the `active` state". The code InvalidVpcPeeringConnectionState.DnsHostnamesDisabled is on errors-overview.html.
 * "The owner of the requester VPC must modify the requester VPC peering options, and the owner of the accepter VPC must modify the accepter VPC peering options" (vpc-peering-dns.html).
 */
export function setPeeringDnsResolution(t: AwsTopology, id: string, on: { requester: boolean; accepter: boolean }): Result {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id);
  if (p.status !== "active") return refuse("InvalidStateTransition", `${id} is ${p.status}. DNS resolution can only be changed while the connection is active.`);
  const account = currentAccountId(t);
  if ((on.requester !== !!p.requesterDnsResolution && ownerOf(p) !== account) || (on.accepter !== !!p.accepterDnsResolution && accepterOwner(p) !== account)) return refuse("OperationNotPermitted", "The VPCs are in different accounts. Each owner can only change the DNS resolution of their own side.");
  const off = [p.requesterVpcId, p.accepterVpcId].filter((v) => { const vpc = anyVpc(t, v); return !vpc || !dnsNamesOn(vpc); });
  if (((on.requester && !p.requesterDnsResolution) || (on.accepter && !p.accepterDnsResolution)) && off.length) return refuse("InvalidVpcPeeringConnectionState.DnsHostnamesDisabled", `To enable DNS hostname resolution for the VPC peering connection, DNS hostnames and DNS resolution must be enabled for both VPCs. Not so in ${off.join(" and ")}.`);
  return { topology: { ...t, peeringConnections: replace(t.peeringConnections, id, { requesterDnsResolution: on.requester, accepterDnsResolution: on.accepter }) } };
}

/**
 * Adding a CIDR block to a VPC that has peering connections: https://docs.aws.amazon.com/vpc/latest/userguide/vpc-cidr-blocks.html
 * `fails` are requests that stop being acceptable, because "a secondary CIDR block overlaps with a CIDR block of the requester VPC".
 */
export function newCidrAndPeerings(t: AwsTopology, vpcId: string, cidr: string): { error: AwsError } | { error?: undefined; fails: string[] } {
  const fails: string[] = [];
  for (const p of peeringsOf(t, vpcId)) {
    if (p.status === "failed") continue;
    const overlap = anyVpc(t, otherVpcId(p, vpcId))?.cidrs.find((c) => cidrsOverlap(c, cidr));
    if (p.status === "active") {
      if (overlap) return refuse("InvalidParameterValue", `The CIDR '${cidr}' overlaps ${overlap} of ${otherVpcId(p, vpcId)}, which ${vpcId} is peered with (${p.id}).`);
    } else if (p.requesterVpcId === vpcId) {
      return refuse("OperationNotPermitted", `${vpcId} has requested ${p.id}, which is pending-acceptance. Until it's accepted, or the request is deleted, no CIDR block can be added to the requester VPC.`);
    } else if (overlap) fails.push(p.id);
  }
  return { fails };
}

/** For `validate`: what the actions above would never have made. */
export function peeringProblems(t: AwsTopology): (AwsError | null)[] {
  return t.peeringConnections.map((p, i): AwsError | null => {
    const [a, b] = [p.requesterVpcId, p.accepterVpcId].map((id) => anyVpc(t, id));
    // One between two accounts is looked at in the requester's. A failed one can outlive the other account's VPC.
    if (betweenAccounts(p) && ((a && !t.vpcs.includes(a)) || (a && p.status === "failed"))) return null;
    if (!a || !b) return noVpc(a ? p.accepterVpcId : p.requesterVpcId).error;
    if (betweenAccounts(p) && (ownerOf(a) !== ownerOf(p) || ownerOf(b) !== accepterOwner(p))) return { code: "InvalidParameterValue", message: `${p.id} names other accounts than those of its VPCs.` };
    if (a.id === b.id) return { code: "InvalidParameterValue", message: `${p.id} peers ${a.id} with itself.` };
    if (p.status === "failed") return null;
    const overlap = overlapBetween(a, b);
    if (overlap) return { code: "InvalidParameterValue", message: `${p.id} is ${p.status}, but ${overlap[0]} and ${overlap[1]} overlap.` };
    const twin = t.peeringConnections.slice(0, i).some((x) => x.status !== "failed" && (x.requesterVpcId === a.id || x.accepterVpcId === a.id) && otherVpcId(x, a.id) === b.id);
    return twin ? { code: "VpcPeeringConnectionAlreadyExists", message: `${a.id} and ${b.id} have more than one VPC peering connection.` } : null;
  });
}
