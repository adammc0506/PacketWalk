// VPC peering connections: requested by one VPC's owner, accepted by the other's, and used only once route tables on both sides lead to them.
// Rules: https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html, unless another page is named.
import { cidrsOverlap } from "../shared/ip";
import { dnsNamesOn } from "./dns";
import { nameTag, noPeering, noVpc, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { labelOf, newId, type AwsTopology, type RouteTable, type Vpc, type VpcPeeringConnection } from "./topology";

/** The peering connections a VPC is one end of, whatever their status. */
export const peeringsOf = (t: AwsTopology, vpcId: string): VpcPeeringConnection[] => t.peeringConnections.filter((p) => p.requesterVpcId === vpcId || p.accepterVpcId === vpcId);

/** The VPC at the other end. */
export const otherVpcId = (p: VpcPeeringConnection, vpcId: string): string => (p.requesterVpcId === vpcId ? p.accepterVpcId : p.requesterVpcId);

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
 * The quotas (50 active connections per VPC, 25 outstanding requests) can't be reached with five VPCs.
 */
export function createPeeringConnection(t: AwsTopology, input: { name?: string; vpcId: string; peerVpcId: string }): Result {
  const requester = t.vpcs.find((v) => v.id === input.vpcId);
  if (!requester) return noVpc(input.vpcId);
  const accepter = t.vpcs.find((v) => v.id === input.peerVpcId);
  if (!accepter) return noVpc(input.peerVpcId);
  if (requester.id === accepter.id) return refuse("InvalidParameterValue", `${requester.id} can't be peered with itself. Choose two different VPCs.`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  // "You cannot have more than one VPC peering connection between two VPCs at the same time."
  const there = peeringsOf(t, requester.id).find((p) => p.status !== "failed" && otherVpcId(p, requester.id) === accepter.id);
  if (there) return refuse("VpcPeeringConnectionAlreadyExists", `A VPC peering connection between the VPCs already exists: ${labelOf(there)}, which is ${there.status}.`);
  const p: VpcPeeringConnection = { id: newId("pcx"), tags: nameTag(input.name), requesterVpcId: requester.id, accepterVpcId: accepter.id, status: overlapBetween(requester, accepter) ? "failed" : "pending-acceptance" };
  return { topology: { ...t, peeringConnections: [...t.peeringConnections, p] }, id: p.id };
}

/** Only a request that is waiting can be accepted or rejected: https://docs.aws.amazon.com/vpc/latest/peering/accept-vpc-peering-connection.html */
function waiting(t: AwsTopology, id: string, what: string): AwsError | null {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id).error;
  return p.status === "pending-acceptance" ? null : { code: "InvalidStateTransition", message: `${id} is ${p.status}. Only a request that is pending-acceptance can be ${what}.` };
}

/** Accepted requests are `provisioning` for a moment on AWS, then `active`. */
export function acceptPeeringConnection(t: AwsTopology, id: string): Result {
  const problem = waiting(t, id, "accepted");
  return problem ? { error: problem } : { topology: { ...t, peeringConnections: replace(t.peeringConnections, id, { status: "active" }) } };
}

const without = (t: AwsTopology, id: string) => ({ topology: { ...t, peeringConnections: t.peeringConnections.filter((p) => p.id !== id) } });

/** AWS shows a rejected, deleted or failed connection for two hours more, in an account of its own. PacketWalk removes the first two at once. */
export function rejectPeeringConnection(t: AwsTopology, id: string): Result {
  const problem = waiting(t, id, "rejected");
  return problem ? { error: problem } : { ...without(t, id), apiAction: "ec2:RejectVpcPeeringConnection" };
}

/** Either owner, at any time, but "You cannot delete a VPC peering connection that's in the `failed` or `rejected` state": API_DeleteVpcPeeringConnection.html, same reference. */
export function deletePeeringConnection(t: AwsTopology, id: string): Result {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id);
  if (p.status === "failed") return refuse("InvalidStateTransition", `${id} is failed. A failed connection can't be accepted, rejected or deleted. AWS removes it after 2 hours.`);
  return without(t, id);
}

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
 */
export function setPeeringDnsResolution(t: AwsTopology, id: string, on: { requester: boolean; accepter: boolean }): Result {
  const p = t.peeringConnections.find((x) => x.id === id);
  if (!p) return noPeering(id);
  if (p.status !== "active") return refuse("InvalidStateTransition", `${id} is ${p.status}. DNS resolution can only be changed while the connection is active.`);
  const off = [p.requesterVpcId, p.accepterVpcId].filter((v) => { const vpc = t.vpcs.find((x) => x.id === v); return !vpc || !dnsNamesOn(vpc); });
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
    const overlap = t.vpcs.find((v) => v.id === otherVpcId(p, vpcId))?.cidrs.find((c) => cidrsOverlap(c, cidr));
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
    const [a, b] = [p.requesterVpcId, p.accepterVpcId].map((id) => t.vpcs.find((v) => v.id === id));
    if (!a || !b) return noVpc(a ? p.accepterVpcId : p.requesterVpcId).error;
    if (a.id === b.id) return { code: "InvalidParameterValue", message: `${p.id} peers ${a.id} with itself.` };
    if (p.status === "failed") return null;
    const overlap = overlapBetween(a, b);
    if (overlap) return { code: "InvalidParameterValue", message: `${p.id} is ${p.status}, but ${overlap[0]} and ${overlap[1]} overlap.` };
    const twin = t.peeringConnections.slice(0, i).some((x) => x.status !== "failed" && (x.requesterVpcId === a.id || x.accepterVpcId === a.id) && otherVpcId(x, a.id) === b.id);
    return twin ? { code: "VpcPeeringConnectionAlreadyExists", message: `${a.id} and ${b.id} have more than one VPC peering connection.` } : null;
  });
}
