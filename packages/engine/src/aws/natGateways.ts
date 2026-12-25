// NAT gateways: a way out for private subnets, and no way in. Zonal ones sit in a subnet; regional ones belong to the whole VPC.
// Public ones reach the internet, and zonal ones can be private: those reach other VPCs through a transit gateway.
import { nextFreeIp } from "../shared/ip";
import { nameTag, noNatGateway, noSubnet, noVpc, QUOTAS, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { freePublicIp, instancesInVpc, privateIpProblem, subnetOf, usedIps } from "./instances";
import { gatewayOf } from "./internetGateways";
import { leadsToInternetGateway } from "./routes";
import { interfaceEndpoints, AVAILABILITY_ZONES, newId, type AwsTopology, type ElasticIp, type InternetGateway, type NatGateway, type RegionalNatGateway, type ZonalNatGateway } from "./topology";

export const natSubnetOf = (t: AwsTopology, nat: ZonalNatGateway) => t.subnets.find((s) => s.id === nat.subnetId);
export const natGatewaysInVpc = (t: AwsTopology, vpcId: string): NatGateway[] => t.natGateways.filter((n) => n.vpcId === vpcId);
export const natElasticIp = (t: AwsTopology, nat: NatGateway): ElasticIp | undefined => t.elasticIps.find((e) => e.natGatewayId === nat.id);

/** "Private – Instances in private subnets can connect to other VPCs or your on-premises network": https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html */
export const isPrivateNat = (n: NatGateway): boolean => n.availabilityMode === "zonal" && n.connectivityType === "private";

const zonal = (n: NatGateway): n is ZonalNatGateway => n.availabilityMode === "zonal";

/** `subnetId` and `allocationId` for a zonal one, `vpcId` for a regional one. */
export type NatGatewayInput =
  | { availabilityMode?: "zonal"; connectivityType?: "public" | "private"; name?: string; subnetId: string; allocationId?: string; privateIp?: string }
  | { availabilityMode: "regional"; name?: string; vpcId: string };

/**
 * "A NAT gateway must be created in a VPC with an internet gateway": https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-troubleshooting.html
 * AWS accepts the request and the gateway then becomes `failed`, with these codes and messages ("failureCode" and "failureMessage"):
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_NatGateway.html. PacketWalk refuses at once, with the same words.
 */
const gatewayProblem = (t: AwsTopology, vpcId: string): AwsError | null =>
  gatewayOf(t, vpcId) ? null : refuse("Gateway.NotAttached", `Network ${vpcId} has no Internet gateway attached`).error;

/**
 * "NAT gateways per Availability Zone": https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html. It counts the zone's gateways in every VPC.
 * That page has no line for regional ones. AWS's launch post does ("up to 5 RNATs in your VPC"):
 * https://aws.amazon.com/blogs/networking-and-content-delivery/introducing-amazon-vpc-regional-nat-gateway/
 */
function quotaProblem(t: AwsTopology, where: { az: string } | { vpcId: string }): AwsError | null {
  if ("az" in where) {
    const there = t.natGateways.filter((n) => zonal(n) && natSubnetOf(t, n)?.az === where.az).length;
    return there < QUOTAS.natGatewaysPerZone ? null : refuse("NatGatewayLimitExceeded", `${where.az} has reached the default quota of ${QUOTAS.natGatewaysPerZone} NAT gateways.`).error;
  }
  const there = natGatewaysInVpc(t, where.vpcId).filter((n) => !zonal(n)).length;
  return there < QUOTAS.regionalNatGatewaysPerVpc ? null : refuse("NatGatewayLimitExceeded", `${where.vpcId} has reached the quota of ${QUOTAS.regionalNatGatewaysPerVpc} regional NAT gateways.`).error;
}

/**
 * Zonal and public are the defaults. "Regional NAT gateways do not support private NAT" (nat-gateways-regional.html): https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateNatGateway.html
 * The subnet may be a private one. AWS doesn't refuse that, but the gateway then has no way out (see `natHasWayOut`).
 */
export function createNatGateway(t: AwsTopology, input: NatGatewayInput): Result {
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const id = newId("nat");
  if (input.availabilityMode === "regional") {
    if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
    const problem = quotaProblem(t, { vpcId: input.vpcId }) ?? gatewayProblem(t, input.vpcId);
    if (problem) return { error: problem };
    let nat: RegionalNatGateway = { id, tags: nameTag(input.name), vpcId: input.vpcId, availabilityMode: "regional", zoneIps: {} };
    for (const az of AVAILABILITY_ZONES) {
      const ip = freePublicIp({ ...t, natGateways: [...t.natGateways, nat] });
      if (!ip) return refuse("ResourceLimitExceeded", "PacketWalk has no simulated public addresses left.");
      nat = { ...nat, zoneIps: { ...nat.zoneIps, [az]: ip } };
    }
    return { topology: { ...t, natGateways: [...t.natGateways, nat] }, id };
  }
  const subnet = t.subnets.find((s) => s.id === input.subnetId);
  if (!subnet) return refuse("InvalidSubnetID.NotFound", `The specified subnet ${input.subnetId} does not exist or could not be found.`);
  // "If you create a public NAT gateway, you must specify an elastic IP address":
  // https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-natgateway.html
  // "You can't associate an Elastic IP address with a private NAT gateway" (vpc-nat-gateway.html), which needs no internet gateway either: that one would only drop its traffic.
  const isPrivate = input.connectivityType === "private";
  const allocationId = input.allocationId;
  if (isPrivate && allocationId) return refuse("InvalidParameterValue", "A private NAT gateway can't have an Elastic IP address.");
  if (!isPrivate && !allocationId) return refuse("MissingParameter", "A zonal public NAT gateway needs an Elastic IP address: the parameter AllocationId is missing.");
  const eip = t.elasticIps.find((e) => e.id === allocationId);
  if (!isPrivate && !eip) return refuse("InvalidAllocationID.NotFound", `Elastic IP address ${allocationId} could not be associated with this NAT gateway`);
  // "If the Elastic IP address is associated with another resource, you must first disassociate it" (API_CreateNatGateway.html).
  if (eip?.instanceId || eip?.natGatewayId || eip?.loadBalancerId) return refuse("Resource.AlreadyAssociated", `Elastic IP address ${allocationId} is already associated`);
  const used = usedIps(t, subnet.id);
  const asked = input.privateIp?.trim();
  const problem = quotaProblem(t, { az: subnet.az }) ?? (isPrivate ? null : gatewayProblem(t, subnet.vpcId)) ?? (asked ? privateIpProblem(asked, subnet, used) : null);
  if (problem) return { error: problem };
  const privateIp = asked || nextFreeIp(subnet.cidr, used);
  if (!privateIp) return refuse("InsufficientFreeAddressesInSubnet", "Subnet has insufficient free addresses to create this NAT gateway");
  const nat: ZonalNatGateway = { id, tags: nameTag(input.name), vpcId: subnet.vpcId, availabilityMode: "zonal", ...(isPrivate ? { connectivityType: "private" as const } : {}), subnetId: subnet.id, networkInterfaceId: newId("eni"), privateIp };
  return { topology: {
    ...t, natGateways: [...t.natGateways, nat],
    elasticIps: t.elasticIps.map((e) => (e.id === eip?.id ? { ...e, natGatewayId: id } : e)),
  }, id };
}

/**
 * "Deleting a NAT gateway disassociates its Elastic IP address, but does not release the address from your account", and its routes "remain in a
 * blackhole status until you delete or update the routes": https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-working-with.html
 * AWS lists a deleted one for about an hour more; here it's gone at once.
 */
export function deleteNatGateway(t: AwsTopology, id: string): Result {
  if (!t.natGateways.some((n) => n.id === id)) return refuse("NatGatewayNotFound", `The Nat Gateway ${id} was not found`);
  return { topology: {
    ...t, natGateways: t.natGateways.filter((n) => n.id !== id),
    elasticIps: t.elasticIps.map((e) => { if (e.natGatewayId !== id) return e; const { natGatewayId: _was, ...rest } = e; return rest; }),
  } };
}

/**
 * The zones a regional NAT gateway covers now, with the public address it uses in each. In automatic mode it "detects the presence of a network interface" in a
 * zone and expands there, and leaves zones that have none: https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html
 * AWS can take up to 60 minutes to expand; here it's immediate. The addresses are picked at creation, so a zone always gets the same one: AWS doesn't promise that.
 */
export function coveredZones(t: AwsTopology, nat: RegionalNatGateway): { az: string; publicIp: string }[] {
  const busy = new Set([
    ...instancesInVpc(t, nat.vpcId).map((i) => subnetOf(t, i)?.az),
    ...natGatewaysInVpc(t, nat.vpcId).filter(zonal).map((n) => natSubnetOf(t, n)?.az),
    ...t.transitGatewayAttachments.filter((a) => a.vpcId === nat.vpcId).flatMap((a) => a.interfaces.map((n) => t.subnets.find((s) => s.id === n.subnetId)?.az)),
    ...[...interfaceEndpoints(t), ...t.resolverEndpoints, ...t.loadBalancers, ...t.networkFirewalls].filter((e) => e.vpcId === nat.vpcId).flatMap((e) => e.interfaces.map((n) => t.subnets.find((s) => s.id === n.subnetId)?.az)),
  ]);
  return AVAILABILITY_ZONES.filter((az) => busy.has(az) && nat.zoneIps[az]).map((az) => ({ az, publicIp: nat.zoneIps[az] }));
}

/**
 * The internet gateway a NAT gateway's own traffic goes to, or undefined when it has no way out, as a private one never has.
 * Zonal: its subnet's route table must have the route ("in a public subnet"): https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html
 * Regional: it comes with a route table of its own, whose default route to the VPC's internet gateway AWS adds. The table: nat-gateways-regional.html; the
 * route: https://aws.amazon.com/blogs/networking-and-content-delivery/introducing-amazon-vpc-regional-nat-gateway/
 */
export function natWayOut(t: AwsTopology, nat: NatGateway): InternetGateway | undefined {
  if (isPrivateNat(nat)) return undefined;
  const subnet = zonal(nat) ? natSubnetOf(t, nat) : undefined;
  return !zonal(nat) || (subnet && leadsToInternetGateway(t, subnet)) ? gatewayOf(t, nat.vpcId) : undefined;
}

/** For `validate`: what creating them would have refused. */
export function natGatewayProblems(t: AwsTopology): (AwsError | null)[] {
  return t.natGateways.flatMap((n, i) => {
    const before = { ...t, natGateways: t.natGateways.slice(0, i) };
    if (!t.vpcs.some((v) => v.id === n.vpcId)) return [noVpc(n.vpcId).error];
    if (!zonal(n)) return [quotaProblem(before, { vpcId: n.vpcId }), gatewayProblem(t, n.vpcId)];
    const subnet = natSubnetOf(t, n);
    if (!subnet || subnet.vpcId !== n.vpcId) return [noSubnet(n.subnetId).error];
    const eips = t.elasticIps.filter((e) => e.natGatewayId === n.id).length;
    return [
      quotaProblem(before, { az: subnet.az }), isPrivateNat(n) ? null : gatewayProblem(t, n.vpcId), privateIpProblem(n.privateIp, subnet, usedIps({ ...before, transitGatewayAttachments: [], vpcEndpoints: [] }, subnet.id)),
      isPrivateNat(n) ? (eips ? refuse("InvalidParameterValue", `${n.id} is private, so it can't have an Elastic IP address.`).error : null) : eips === 1 ? null : refuse(eips ? "InvalidParameterValue" : "MissingParameter", `${n.id} needs one Elastic IP address, but has ${eips}.`).error,
    ];
  });
}

/** A route or an association names a NAT gateway that isn't there. */
export const natExists = (t: AwsTopology, id: string): AwsError | null => (t.natGateways.some((n) => n.id === id) ? null : noNatGateway(id).error);
