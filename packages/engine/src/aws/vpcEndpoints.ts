// Gateway endpoints, and what they share with interface endpoints (interfaceEndpoints.ts): policies and deleting. A gateway endpoint is a way from a VPC to Amazon S3 or DynamoDB without an internet gateway or a NAT device, as a route in the route tables you pick.
// https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html, with vpc-endpoints-s3.html and vpc-endpoints-ddb.html in the same guide
import { bucketNameProblem } from "./buckets";
import { nameTag, noEndpoint, noTable, noVpc, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { edgeGatewayOf, routesOf } from "./routes";
import { AWS_SERVICES, serviceOf } from "./services";
import { gatewayEndpoints, interfaceEndpoints, labelOf, newId, type AwsTopology, type EndpointPolicy, type EndpointService, type GatewayEndpoint, type GatewayService, type VpcEndpoint } from "./topology";

export const endpointsInVpc = (t: AwsTopology, vpcId: string): VpcEndpoint[] => t.vpcEndpoints.filter((e) => e.vpcId === vpcId);

type Shape = Pick<GatewayEndpoint, "vpcId" | "service" | "routeTableIds" | "policy">;

/** `others` are the endpoints there already, without this one. */
function tablesProblem(t: AwsTopology, e: Shape, others: VpcEndpoint[]): AwsError | null {
  for (const id of e.routeTableIds) {
    const rt = t.routeTables.find((r) => r.id === id);
    if (!rt) return noTable(id).error;
    if (rt.vpcId !== e.vpcId) return refuse("InvalidParameterValue", `Route table ${id} and the endpoint belong to different VPCs.`).error;
    // An endpoint route's destination is a prefix list, which a gateway route table can't have: https://docs.aws.amazon.com/vpc/latest/userguide/gateway-route-tables.html
    const edge = edgeGatewayOf(t, rt);
    if (edge) return refuse("InvalidParameterValue", `Route table ${id} is the gateway route table of ${labelOf(edge)}, which can't have an endpoint route.`).error;
    // "You can't have multiple endpoint routes to the same service (Amazon S3 or DynamoDB) in a single route table." One to each is fine, and so are several endpoints with tables of their own.
    const taken = others.find((o) => o.service === e.service && o.routeTableIds.includes(id));
    if (taken) return refuse("RouteAlreadyExists", `Route table ${id} already has a route to ${serviceOf(e.service).label}, through ${labelOf(taken)}. A route table can have one endpoint route for each service.`).error;
    // An endpoint route takes up as much room as its prefix list's weight: https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html
    const there = routesOf({ ...t, vpcEndpoints: others }, rt).length;
    if (there + serviceOf(e.service).list.maxEntries > QUOTAS.routesPerRouteTable) return refuse("RouteLimitExceeded", `${id} has reached the default quota of ${QUOTAS.routesPerRouteTable} routes.`).error;
  }
  return null;
}

export function policyProblem(service: EndpointService, policy: EndpointPolicy | undefined): AwsError | null {
  if (!policy) return null;
  const bad = (message: string) => refuse("InvalidPolicyDocument", message).error;
  if (service !== "s3") return bad("PacketWalk simulates custom endpoint policies for Amazon S3 only.");
  if (!policy.buckets.length) return bad("Name at least one bucket, or choose full access.");
  for (const b of policy.buckets) { const why = bucketNameProblem(b); if (why) return bad(`'${b}': ${why}`); }
  // "The size of an endpoint policy cannot exceed 20,480 characters, including white space": https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-access.html
  return JSON.stringify(policyDocument(policy), null, 2).length > 20_480 ? bad("The policy is longer than 20,480 characters.") : null;
}

export const tidyPolicy = (p: EndpointPolicy | undefined): EndpointPolicy | undefined => p && { effect: p.effect, buckets: [...new Set(p.buckets.map((b) => b.trim()).filter(Boolean))] };

/** "20 gateway endpoints per Region" by default (https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-limits-endpoints.html). Route tables aren't required: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpcEndpoint.html */
export function createVpcEndpoint(t: AwsTopology, input: { name?: string; vpcId: string; service: EndpointService; routeTableIds?: string[]; policy?: EndpointPolicy }): Result {
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return noVpc(input.vpcId);
  if (!AWS_SERVICES.some((s) => s.key === input.service)) return refuse("InvalidServiceName", `The Vpc Endpoint Service '${input.service}' does not exist`);
  if (gatewayEndpoints(t).length >= QUOTAS.gatewayEndpointsPerRegion) return refuse("VpcEndpointLimitExceeded", `The default quota of ${QUOTAS.gatewayEndpointsPerRegion} gateway endpoints per Region has been reached.`);
  const policy = tidyPolicy(input.policy);
  const e: GatewayEndpoint = { id: newId("vpce"), tags: nameTag(input.name), type: "gateway", vpcId: input.vpcId, service: input.service as GatewayService, routeTableIds: [...new Set(input.routeTableIds ?? [])], ...(policy ? { policy } : {}) };
  const problem = tagProblem(e.tags) ?? tablesProblem(t, e, t.vpcEndpoints) ?? policyProblem(e.service, policy);
  if (problem) return { error: problem };
  return { topology: { ...t, vpcEndpoints: [...t.vpcEndpoints, e] }, id: e.id };
}

/** "Manage route tables": the endpoint route comes and goes with the association. */
export function setEndpointRouteTables(t: AwsTopology, id: string, routeTableIds: string[]): Result {
  const e = t.vpcEndpoints.find((x) => x.id === id);
  if (!e) return noEndpoint(id);
  // "(Gateway endpoint) The IDs of the route tables": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVpcEndpoint.html
  if (e.type !== "gateway") return refuse("InvalidParameterValue", `${id} is an interface endpoint, which has no route tables.`);
  const ids = [...new Set(routeTableIds)];
  const problem = tablesProblem(t, { ...e, routeTableIds: ids }, t.vpcEndpoints.filter((x) => x.id !== id));
  return problem ? { error: problem } : { topology: { ...t, vpcEndpoints: replace(t.vpcEndpoints, id, { routeTableIds: ids }) } };
}

/** "Manage policy". Without a policy the endpoint gets the default one back, which allows full access. AWS says a change "can take a few minutes"; here it works at once. */
export function setEndpointPolicy(t: AwsTopology, id: string, policy: EndpointPolicy | undefined): Result {
  const e = t.vpcEndpoints.find((x) => x.id === id);
  if (!e) return noEndpoint(id);
  const tidy = tidyPolicy(policy);
  const problem = policyProblem(e.service, tidy);
  return problem ? { error: problem } : { topology: { ...t, vpcEndpoints: replace(t.vpcEndpoints, id, { policy: tidy }) } };
}

/**
 * "When you delete a gateway endpoint, we remove the endpoint route from the subnet route tables", and "deleting an interface endpoint also deletes its endpoint network interfaces"
 * (https://docs.aws.amazon.com/vpc/latest/userguide/delete-vpc-endpoint.html).
 * An interface endpoint with private DNS only for inbound endpoints needs the gateway endpoint: "If you want to delete your gateway endpoint you must first clear" that option
 * (https://docs.aws.amazon.com/AmazonS3/latest/userguide/privatelink-interface-endpoints.html). The page gives no error code for it.
 */
export function deleteVpcEndpoint(t: AwsTopology, id: string): Result {
  const e = t.vpcEndpoints.find((x) => x.id === id);
  if (!e) return noEndpoint(id);
  const needs = e.type === "gateway" && !gatewayEndpoints(t).some((x) => x.id !== id && x.vpcId === e.vpcId && x.service === e.service) ? interfaceEndpoints(t).find((x) => x.vpcId === e.vpcId && x.service === e.service && x.privateDns === "inbound-only") : undefined;
  if (needs) return refuse("DependencyViolation", `The interface endpoint ${labelOf(needs)} has private DNS only for inbound endpoints, which needs a gateway endpoint in the VPC. Change its private DNS names first.`);
  return { topology: { ...t, vpcEndpoints: t.vpcEndpoints.filter((e) => e.id !== id) } };
}

interface Statement { Effect: "Allow" | "Deny"; Principal: "*"; Action: string; Resource: string | string[] }
export interface PolicyDocument { Version?: string; Statement: Statement[] }
const FULL: Statement = { Effect: "Allow", Principal: "*", Action: "*", Resource: "*" };

/**
 * The policy as JSON. The default one is on https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-access.html, and one for a bucket names it twice, for the bucket itself and its objects:
 * vpc-endpoints-s3.html ("Restrict access to a specific bucket"). Without an Allow nothing gets through, so a policy that denies buckets allows the rest.
 */
export function policyDocument(policy: EndpointPolicy | undefined): PolicyDocument {
  if (!policy) return { Statement: [FULL] };
  const named: Statement = { Effect: policy.effect, Principal: "*", Action: "s3:*", Resource: policy.buckets.flatMap((b) => [`arn:aws:s3:::${b}`, `arn:aws:s3:::${b}/*`]) };
  return { Version: "2012-10-17", Statement: policy.effect === "Allow" ? [named] : [FULL, named] };
}

/** What the policy says about a bucket. "By default, all requests are implicitly denied", and "an explicit deny overrides an explicit allow": https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic_policy-eval-denyallow.html */
export const policyAllows = (policy: EndpointPolicy | undefined, bucket: string): boolean => !policy || policy.buckets.includes(bucket) === (policy.effect === "Allow");

/** For `validate`. */
export const vpcEndpointProblems = (t: AwsTopology): (AwsError | null)[] => gatewayEndpoints(t).flatMap((e, i) => [
  t.vpcs.some((v) => v.id === e.vpcId) ? null : noVpc(e.vpcId).error, tablesProblem(t, e, gatewayEndpoints(t).slice(0, i)), policyProblem(e.service, e.policy), tagProblem(e.tags),
]);
