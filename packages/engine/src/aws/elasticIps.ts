// Elastic IP addresses: public addresses the account keeps until it releases them.
import { nameTag, noAllocation, noInstance, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { freePublicIp, releasePublicIp, subnetOf, withPublicIp } from "./instances";
import { natExists } from "./natGateways";
import { newId, type AwsTopology, type ElasticIp } from "./topology";

/** Five per Region by default: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/elastic-ip-addresses-eip.html */
export function allocateAddress(t: AwsTopology, input: { name?: string } = {}): Result {
  if (t.elasticIps.length >= QUOTAS.elasticIpsPerRegion) return refuse("AddressLimitExceeded", `The maximum number of addresses has been reached (${QUOTAS.elasticIpsPerRegion} per Region by default).`);
  const tagError = tagProblem(nameTag(input.name));
  if (tagError) return { error: tagError };
  const publicIp = freePublicIp(t);
  if (!publicIp) return refuse("ResourceLimitExceeded", "PacketWalk has no simulated public addresses left.");
  const eip: ElasticIp = { id: newId("eipalloc"), tags: nameTag(input.name), publicIp };
  return { topology: { ...t, elasticIps: [...t.elasticIps, eip] }, id: eip.id };
}

const without = ({ instanceId: _was, ...rest }: ElasticIp): ElasticIp => rest;

/** Give an instance back its auto-assigned kind of address after it lost an Elastic one. */
const readdress = (t: AwsTopology, instanceId?: string): AwsTopology => ({ ...t, instances: t.instances.map((i) => (i.id === instanceId ? withPublicIp(t, i) : i)) });

/**
 * Associate with an instance's primary network interface. The address moves here if it was on another instance ("reassociation is automatic"), an Elastic
 * IP address the instance already had stays in the account, and its auto-assigned address is released for good:
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AssociateAddress.html and elastic-ip-addresses-eip.html (EC2 user guide).
 * "Ensure that an internet gateway is attached to the relevant VPC": Gateway.NotAttached on
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html
 * A NAT gateway's address can't be taken from it (see `disassociateAddress`), so it can't move here either.
 */
export function associateAddress(t: AwsTopology, id: string, instanceId: string): Result {
  const eip = t.elasticIps.find((e) => e.id === id);
  if (!eip) return noAllocation(id);
  const instance = t.instances.find((i) => i.id === instanceId);
  if (!instance) return noInstance(instanceId);
  if (eip.natGatewayId) return refuse("Resource.AlreadyAssociated", `${eip.publicIp} is in use by NAT gateway ${eip.natGatewayId}, which keeps it until it's deleted.`);
  if (eip.loadBalancerId) return refuse("Resource.AlreadyAssociated", `${eip.publicIp} is in use by a load balancer, ${eip.loadBalancerId}.`);
  // Repeating it is fine: "this is an idempotent operation".
  if (eip.instanceId === instanceId) return { topology: t };
  const vpcId = subnetOf(t, instance)?.vpcId;
  if (!t.internetGateways.some((g) => g.vpcId && g.vpcId === vpcId)) return refuse("Gateway.NotAttached", `${vpcId} has no internet gateway attached. Attach one before associating an Elastic IP address with ${instanceId}.`);
  const next: AwsTopology = {
    ...t,
    elasticIps: t.elasticIps.map((e) => (e.id === id ? { ...e, instanceId } : e.instanceId === instanceId ? without(e) : e)),
    instances: replace(t.instances, instanceId, { networkInterface: releasePublicIp(instance.networkInterface) }),
  };
  return { topology: readdress(next, eip.instanceId) };
}

/**
 * The instance gets a new auto-assigned address if it's set to have one ("if it had one"): https://docs.aws.amazon.com/vpc/latest/userguide/vpc-eip-overview.html
 * Doing it twice is fine: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DisassociateAddress.html
 * A NAT gateway keeps its address for life: "You cannot disassociate your primary EIP".
 * https://docs.aws.amazon.com/cli/latest/reference/ec2/disassociate-nat-gateway-address.html (no code given there; we use OperationNotPermitted)
 */
export function disassociateAddress(t: AwsTopology, id: string): Result {
  const eip = t.elasticIps.find((e) => e.id === id);
  if (!eip) return noAllocation(id);
  if (eip.natGatewayId) return refuse("OperationNotPermitted", `${eip.publicIp} is the primary address of NAT gateway ${eip.natGatewayId}, so it can't be disassociated. Delete the NAT gateway instead.`);
  // PacketWalk: how AWS answers for a Network Load Balancer's address isn't documented. It's the address of the node for as long as that's there.
  if (eip.loadBalancerId) return refuse("OperationNotPermitted", `${eip.publicIp} belongs to a node of the load balancer ${eip.loadBalancerId}. Delete the load balancer, or disable that Availability Zone.`);
  return { topology: readdress({ ...t, elasticIps: t.elasticIps.map((e) => (e.id === id ? without(e) : e)) }, eip.instanceId) };
}

/** "You must disassociate the Elastic IP address before you can release it": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReleaseAddress.html (nondefault VPC) */
export function releaseAddress(t: AwsTopology, id: string): Result {
  const eip = t.elasticIps.find((e) => e.id === id);
  // Releasing has a code of its own: InvalidAddressID.NotFound on errors-overview.html.
  if (!eip) return refuse("InvalidAddressID.NotFound", `The allocation ID '${id}' does not exist`);
  if (eip.instanceId) return refuse("InvalidIPAddress.InUse", `Address ${eip.publicIp} is in use by ${eip.instanceId}. Disassociate it first.`);
  if (eip.natGatewayId) return refuse("InvalidIPAddress.InUse", `Address ${eip.publicIp} is in use by ${eip.natGatewayId}. Delete that NAT gateway first.`);
  if (eip.loadBalancerId) return refuse("InvalidIPAddress.InUse", `Address ${eip.publicIp} is in use by the load balancer ${eip.loadBalancerId}. Delete that first, or disable the Availability Zone of its node.`);
  return { topology: { ...t, elasticIps: t.elasticIps.filter((e) => e.id !== id) } };
}

/** For `validate`: associations with instances or NAT gateways that don't exist or with both, and two addresses on one instance. */
export function elasticIpProblems(t: AwsTopology): (AwsError | null)[] {
  return t.elasticIps.map((e, n) => {
    if (e.loadBalancerId) return e.instanceId || e.natGatewayId || !t.loadBalancers.some((l) => l.id === e.loadBalancerId && l.type === "network" && l.interfaces.some((x) => x.publicIp === e.publicIp)) ? refuse("Resource.AlreadyAssociated", `${e.publicIp} isn't on a node of the load balancer ${e.loadBalancerId}, or not only there.`).error : null;
    if (e.natGatewayId) return e.instanceId ? refuse("Resource.AlreadyAssociated", `${e.publicIp} is on both ${e.instanceId} and ${e.natGatewayId}.`).error : natExists(t, e.natGatewayId);
    if (!e.instanceId) return null;
    if (!t.instances.some((i) => i.id === e.instanceId)) return noInstance(e.instanceId).error;
    return t.elasticIps.slice(0, n).some((x) => x.instanceId === e.instanceId) ? refuse("Resource.AlreadyAssociated", `${e.instanceId} already has an Elastic IP address.`).error : null;
  });
}
