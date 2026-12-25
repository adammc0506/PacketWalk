// Interface endpoints (AWS PrivateLink): a network interface with a private address in each subnet you pick, which leads to an AWS service.
// Pages without a full address are in https://docs.aws.amazon.com/vpc/latest/privatelink/ (create-interface-endpoint.html, interface-endpoints.html, privatelink-access-aws-services.html, vpc-endpoints-s3.html).
import { nextFreeIp } from "../shared/ip";
import { nameTag, noEndpoint, noSubnet, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { dnsNamesOn } from "./dns";
import { refuse, type AwsError, type Result } from "./errors";
import { groupsProblem, privateIpProblem, usedIps } from "./instances";
import { INTERFACE_SERVICES, serviceOf } from "./services";
import { gatewayEndpoints, interfaceEndpoints, labelOf, newId, REGION, type AwsTopology, type EndpointPolicy, type InterfaceEndpoint, type InterfaceService, type Subnet } from "./topology";
import { policyProblem, tidyPolicy } from "./vpcEndpoints";

export const endpointSubnets = (t: AwsTopology, e: InterfaceEndpoint): Subnet[] => e.interfaces.flatMap((n) => t.subnets.find((s) => s.id === n.subnetId) ?? []);
const byId = (t: AwsTopology, id: string) => interfaceEndpoints(t).find((e) => e.id === id);

/**
 * "You must specify this property for an interface endpoint": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-vpcendpoint.html (SubnetIds).
 * "You can select one subnet per Availability Zone. You can't select multiple subnets from the same Availability Zone" (create-interface-endpoint.html).
 */
function subnetsProblem(t: AwsTopology, vpcId: string, subnetIds: string[]): AwsError | null {
  if (!subnetIds.length) return refuse("MissingParameter", "An interface endpoint needs at least one subnet.").error;
  const zones = new Map<string, string>();
  for (const id of subnetIds) {
    const s = t.subnets.find((x) => x.id === id);
    if (!s) return noSubnet(id).error;
    if (s.vpcId !== vpcId) return refuse("InvalidParameterValue", `${id} isn't in ${vpcId}.`).error;
    if (zones.has(s.az)) return refuse("InvalidParameterValue", `${zones.get(s.az)} and ${id} are both in ${s.az}. An interface endpoint has one subnet per Availability Zone.`).error;
    zones.set(s.az, id);
  }
  return null;
}

/** "We select IP addresses from the subnet IP address ranges" (create-interface-endpoint.html): here the lowest free one. Interfaces that are there already stay: their addresses "will not change during the lifetime" of the endpoint. */
function interfacesIn(t: AwsTopology, subnetIds: string[], old: InterfaceEndpoint["interfaces"] = []): { interfaces: InterfaceEndpoint["interfaces"] } | { error: AwsError } {
  const interfaces: InterfaceEndpoint["interfaces"] = [];
  for (const subnetId of subnetIds) {
    const kept = old.find((n) => n.subnetId === subnetId);
    const privateIp = kept?.privateIp ?? nextFreeIp(t.subnets.find((s) => s.id === subnetId)!.cidr, usedIps(t, subnetId));
    if (!privateIp) return refuse("InsufficientFreeAddressesInSubnet", `${subnetId} has no free address for the endpoint's network interface.`);
    interfaces.push(kept ?? { subnetId, id: newId("eni"), privateIp });
  }
  return { interfaces };
}

/**
 * What private DNS names need. AWS makes "a hidden, AWS-managed private hosted zone" for them (privatelink-access-aws-services.html), so:
 * - "To use private DNS, you must enable DNS hostnames and DNS resolution for your VPC" (create-interface-endpoint.html).
 * - One such zone per name and VPC: https://repost.aws/knowledge-center/vpc-interface-endpoint-domain-conflict, for another endpoint and for a private hosted zone of your own.
 * - "Only for inbound" is there "only for services that support both gateway and interface endpoints" (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DnsOptionsSpecification.html), and AWS checks
 *   "that you have a gateway endpoint present in the VPC". The message is on https://docs.aws.amazon.com/AmazonS3/latest/userguide/privatelink-interface-endpoints.html
 * The pages have no error codes for these. `loaded`: for `validate`, where DNS attributes may have been switched off since.
 */
function privateDnsProblem(t: AwsTopology, e: InterfaceEndpoint, loaded = false): AwsError | null {
  if (!e.privateDns) return null;
  const bad = (message: string) => refuse("InvalidParameter", message).error;
  const vpc = t.vpcs.find((v) => v.id === e.vpcId)!;
  const { host, label } = serviceOf(e.service);
  if (!loaded && !dnsNamesOn(vpc)) return bad(`Private DNS names need both DNS resolution (enableDnsSupport) and DNS hostnames (enableDnsHostnames) on in ${labelOf(vpc)}. Turn them on under Edit VPC settings, or leave private DNS names off.`);
  const other = interfaceEndpoints(t).find((x) => x.id !== e.id && x.vpcId === e.vpcId && x.service === e.service && x.privateDns);
  const zone = t.hostedZones.find((z) => z.name === host && z.vpcIds.includes(e.vpcId));
  if (other || zone) return bad(`private-dns-enabled cannot be set because there is already a conflicting DNS domain for ${host} in the VPC ${e.vpcId}: ${other ? `the private DNS names of ${labelOf(other)}` : "a private hosted zone"}.`);
  if (e.privateDns === "inbound-only") {
    if (e.service !== "s3") return bad(`Private DNS only for inbound endpoints isn't available for ${label}, which has no gateway endpoints.`);
    if (!gatewayEndpoints(t).some((g) => g.vpcId === e.vpcId && g.service === e.service)) return bad(`To set PrivateDnsOnlyForInboundResolverEndpoint to true, the VPC ${e.vpcId} must have a gateway endpoint for the service.`);
  }
  return null;
}

export interface InterfaceEndpointInput {
  name?: string; vpcId: string; service: InterfaceService; subnetIds: string[];
  /** None: "we use the default security group for the VPC" (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpcEndpoint.html). */
  securityGroupIds?: string[];
  privateDns?: InterfaceEndpoint["privateDns"];
  policy?: EndpointPolicy;
}

/** "Interface and Gateway Load Balancer endpoints per VPC": 50 by default (vpc-limits-endpoints.html). The message is on https://repost.aws/knowledge-center/vpc-interface-endpoint-creation-errors */
export function createInterfaceEndpoint(t: AwsTopology, input: InterfaceEndpointInput): Result {
  const { vpcId, service } = input;
  if (!t.vpcs.some((v) => v.id === vpcId)) return noVpc(vpcId);
  if (!INTERFACE_SERVICES.includes(service)) return refuse("InvalidServiceName", `The Vpc Endpoint Service '${service}' does not exist`);
  if (interfaceEndpoints(t).filter((e) => e.vpcId === vpcId).length >= QUOTAS.interfaceEndpointsPerVpc) return refuse("VpcEndpointLimitExceeded", `Limit of VPC endpoints per VPC exceeded. The default quota is ${QUOTAS.interfaceEndpointsPerVpc} interface endpoints.`);
  const subnetIds = [...new Set(input.subnetIds)];
  const fallback = t.securityGroups.find((g) => g.vpcId === vpcId && g.name === "default");
  const securityGroupIds = input.securityGroupIds?.length ? [...new Set(input.securityGroupIds)] : fallback ? [fallback.id] : [];
  const policy = tidyPolicy(input.policy);
  const problem = tagProblem(nameTag(input.name)) ?? subnetsProblem(t, vpcId, subnetIds) ?? groupsProblem(t, vpcId, securityGroupIds) ?? policyProblem(service, policy);
  if (problem) return { error: problem };
  const made = interfacesIn(t, subnetIds);
  if ("error" in made) return made;
  const e: InterfaceEndpoint = { id: newId("vpce"), tags: nameTag(input.name), type: "interface", vpcId, service, routeTableIds: [], interfaces: made.interfaces, securityGroupIds, ...(input.privateDns ? { privateDns: input.privateDns } : {}), ...(policy ? { policy } : {}) };
  const dns = privateDnsProblem(t, e);
  return dns ? { error: dns } : { topology: { ...t, vpcEndpoints: [...t.vpcEndpoints, e] }, id: e.id };
}

const change = (t: AwsTopology, id: string, to: Partial<InterfaceEndpoint>): Result => ({ topology: { ...t, vpcEndpoints: replace(t.vpcEndpoints, id, to) } });

/** "Manage subnets": "If you add a subnet, we create an endpoint network interface in the subnet [...] If you remove a subnet, we delete its endpoint network interface" (interface-endpoints.html). */
export function setEndpointSubnets(t: AwsTopology, id: string, subnetIds: string[]): Result {
  const e = byId(t, id);
  if (!e) return noEndpoint(id);
  const ids = [...new Set(subnetIds)];
  const problem = subnetsProblem(t, e.vpcId, ids);
  if (problem) return { error: problem };
  const made = interfacesIn(t, ids, e.interfaces);
  return "error" in made ? made : change(t, id, made);
}

/** "Manage security groups" (interface-endpoints.html). */
export function setEndpointSecurityGroups(t: AwsTopology, id: string, groupIds: string[]): Result {
  const e = byId(t, id);
  if (!e) return noEndpoint(id);
  const securityGroupIds = [...new Set(groupIds)];
  const problem = groupsProblem(t, e.vpcId, securityGroupIds);
  return problem ? { error: problem } : change(t, id, { securityGroupIds });
}

/** "Modify private DNS name" (interface-endpoints.html). AWS says it "might take a few minutes"; here it works at once. */
export function setEndpointPrivateDns(t: AwsTopology, id: string, privateDns: InterfaceEndpoint["privateDns"]): Result {
  const e = byId(t, id);
  if (!e) return noEndpoint(id);
  const problem = privateDnsProblem(t, { ...e, privateDns });
  return problem ? { error: problem } : change(t, id, { privateDns });
}

// -- Names

/** After the endpoint's id its DNS names have a part of AWS's own choosing. Here it's made from the id, so it needs no place in a save. */
const label = (e: InterfaceEndpoint) => `${e.id}-${e.id.slice(-8)}`;
const under = (e: InterfaceEndpoint) => `${e.service}.${REGION.code}.vpce.amazonaws.com`;

/**
 * "endpoint_id.service_id.region.vpce.amazonaws.com" for the Region and "endpoint_id-az_name.service_id.region.vpce.amazonaws.com" for each zone (privatelink-access-aws-services.html).
 * For S3 they start with `*.`: "replace * with" `bucket` for buckets (https://docs.aws.amazon.com/AmazonS3/latest/userguide/privatelink-interface-endpoints.html). `accesspoint` and `control` aren't simulated.
 */
export function endpointDnsNames(t: AwsTopology, e: InterfaceEndpoint): { regional: string; zonal: { az: string; name: string }[] } {
  const start = e.service === "s3" ? "*." : "";
  return { regional: `${start}${label(e)}.${under(e)}`, zonal: endpointSubnets(t, e).map(({ az }) => ({ az, name: `${start}${label(e)}-${az}.${under(e)}` })) };
}

/** The endpoint one of those names is for, with the addresses it gives, and for S3 the bucket in it: `my-bucket.bucket.vpce-...` */
export function endpointNamed(t: AwsTopology, name: string): { endpoint: InterfaceEndpoint; addresses: string[]; bucket?: string; prefix?: string } | undefined {
  for (const endpoint of interfaceEndpoints(t)) {
    const { regional, zonal } = endpointDnsNames(t, endpoint);
    for (const { name: full, az } of [{ name: regional, az: undefined }, ...zonal]) {
      const own = full.replace(/^\*\./, "");
      const prefix = name === own ? "" : endpoint.service === "s3" && name.endsWith(`.${own}`) ? name.slice(0, -own.length - 1) : undefined;
      if (prefix === undefined) continue;
      if (prefix && prefix !== "bucket" && !prefix.endsWith(".bucket")) return undefined;
      const addresses = endpoint.interfaces.filter((n) => !az || t.subnets.find((s) => s.id === n.subnetId)?.az === az).map((n) => n.privateIp);
      return { endpoint, addresses, ...(prefix ? { prefix } : {}), ...(prefix.endsWith(".bucket") ? { bucket: prefix.slice(0, -".bucket".length) } : {}) };
    }
  }
  return undefined;
}

/** For `validate`: what the actions above would never have made. */
export const interfaceEndpointProblems = (t: AwsTopology): (AwsError | null)[] => interfaceEndpoints(t).flatMap((e, i) => {
  if (!t.vpcs.some((v) => v.id === e.vpcId)) return [noVpc(e.vpcId).error];
  const others = t.vpcEndpoints.filter((x) => x.type !== "interface" || interfaceEndpoints(t).indexOf(x) < i);
  const before = { ...t, vpcEndpoints: others };
  return [
    subnetsProblem(t, e.vpcId, e.interfaces.map((n) => n.subnetId)), groupsProblem(t, e.vpcId, e.securityGroupIds), policyProblem(e.service, e.policy), tagProblem(e.tags), privateDnsProblem(before, e, true),
    ...e.interfaces.map((n) => { const s = t.subnets.find((x) => x.id === n.subnetId); return s ? privateIpProblem(n.privateIp, s, usedIps(before, s.id)) : null; }),
  ];
});
