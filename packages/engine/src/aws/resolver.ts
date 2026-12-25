// Route 53 VPC Resolver: inbound and outbound endpoints, forward and system rules, and the VPCs that use the rules. What a query gets with them is in dns.ts.
// Pages without a full address are in https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/ (guide) or https://docs.aws.amazon.com/Route53/latest/APIReference/ (API_...).
import { nextFreeIp } from "../shared/ip";
import { replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { domainNameProblem, inDomain, tidyName } from "./hostedZones";
import { groupsProblem, privateIpProblem, usedIps } from "./instances";
import { labelOf, newId, type AwsTopology, type ResolverEndpoint, type ResolverRule, type Tag, type Vpc } from "./topology";

/** "Quotas on Route 53 VPC Resolver endpoints": guide, DNSLimitations.html. The first is for inbound and outbound ones together. */
export const RESOLVER_QUOTAS = { endpointsPerRegion: 4, addressesPerEndpoint: 6, addressesPerRule: 6, rulesPerRegion: 1000, associationsPerRegion: 2000 } as const;
/** "Array Members: Maximum number of 200 items": API_route53resolver_CreateResolverEndpoint.html and _CreateResolverRule.html. Their other limits are taken to be those of EC2's tags. */
export const resolverTagProblem = (tags: Tag[]): AwsError | null => tagProblem(tags, 200);

/** Codes: "Errors" on API_route53resolver_CreateResolverEndpoint.html, _CreateResolverRule.html and _AssociateResolverRule.html. The pages don't give the messages, nor which code each mistake has. */
const bad = (message: string): AwsError => ({ code: "InvalidParameterException", message });
const missing = (what: string, id: string) => refuse("ResourceNotFoundException", `The ${what} '${id}' doesn't exist.`);
const noEndpoint = (id: string) => missing("Resolver endpoint", id);
const noRule = (id: string) => missing("Resolver rule", id);
const limit = (message: string) => refuse("LimitExceededException", message);
/** The same check as EC2's, with this API's code. */
const asParameter = (e: AwsError | null): AwsError | null => e && bad(e.message);

/** "The name can be up to 64 characters long and can contain letters (a-z, A-Z), numbers (0-9), hyphens (-), underscores (_), and spaces. The name cannot consist of only numbers": API_route53resolver_CreateResolverRule.html */
function nameProblem(name: string | undefined): AwsError | null {
  if (name === undefined) return null;
  if (name.length > 64) return bad("The name can have at most 64 characters.");
  return /^[A-Za-z0-9_ -]+$/.test(name) && !/^\d+$/.test(name) ? null : bad(`The name '${name}' isn't allowed. Use letters, numbers, hyphens, underscores and spaces, and not only numbers.`);
}
const tidyLabel = (s?: string) => s?.trim() || undefined;

// -- Endpoints

/** One address of an endpoint: a subnet, and an address in it or none to let VPC Resolver "choose an IP address for you from among the available IP addresses in the specified subnet" (guide, resolver-forwarding-inbound-queries-values.html). */
export interface ResolverAddress { subnetId: string; ip?: string }

/** "Even though the minimum is 1, Route 53 requires that you create at least two" (API_route53resolver_CreateResolverEndpoint.html), all in one VPC. Two zones are a recommendation, not a rule: see `oneZone`. */
function addressesProblem(t: AwsTopology, vpcId: string, addresses: ResolverAddress[]): AwsError | null {
  if (addresses.length < 2) return bad("A Resolver endpoint needs at least two IP addresses, for redundancy.");
  if (addresses.length > RESOLVER_QUOTAS.addressesPerEndpoint) return limit(`A Resolver endpoint can have ${RESOLVER_QUOTAS.addressesPerEndpoint} IP addresses by default, not ${addresses.length}.`).error;
  for (const { subnetId } of addresses) {
    const s = t.subnets.find((x) => x.id === subnetId);
    if (!s) return missing("subnet", subnetId).error;
    if (s.vpcId !== vpcId) return bad(`${subnetId} isn't in ${vpcId}. All addresses of an endpoint are in one VPC.`);
  }
  return null;
}

/** "For each combination of Availability Zone, Subnet, and IP address that you specify, VPC Resolver creates an Amazon VPC elastic network interface" (guide, resolver-forwarding-inbound-queries-values.html). Left to choose, PacketWalk takes the lowest free address. */
function interfacesFor(t: AwsTopology, addresses: ResolverAddress[], kept: ResolverEndpoint["interfaces"]): { interfaces: ResolverEndpoint["interfaces"] } | { error: AwsError } {
  const interfaces = [...kept];
  // The addresses picked by hand first, so an automatic one doesn't take theirs.
  for (const { subnetId, ip } of [...addresses].sort((a, b) => Number(!!b.ip?.trim()) - Number(!!a.ip?.trim()))) {
    const subnet = t.subnets.find((s) => s.id === subnetId)!;
    const used = [...usedIps(t, subnetId), ...interfaces.filter((n) => n.subnetId === subnetId).map((n) => n.privateIp)];
    const asked = ip?.trim();
    const problem = asked ? asParameter(privateIpProblem(asked, subnet, used)) : null;
    if (problem) return { error: problem };
    const privateIp = asked || nextFreeIp(subnet.cidr, used);
    if (!privateIp) return { error: bad(`${labelOf(subnet)} has no free IP address.`) };
    interfaces.push({ subnetId, id: newId("eni"), privateIp });
  }
  return { interfaces };
}

export interface ResolverEndpointInput { direction: ResolverEndpoint["direction"]; name?: string; vpcId: string; securityGroupIds: string[]; addresses: ResolverAddress[] }

/** Guide, resolver-forwarding-inbound-queries-values.html and resolver-forwarding-outbound-queries-endpoint-values.html. Security groups are required, and there's no default for them. IPv4 and Do53 (plain DNS) only. */
export function createResolverEndpoint(t: AwsTopology, input: ResolverEndpointInput): Result {
  const { vpcId, direction, addresses } = input;
  if (!t.vpcs.some((v) => v.id === vpcId)) return missing("VPC", vpcId);
  if (t.resolverEndpoints.length >= RESOLVER_QUOTAS.endpointsPerRegion) return limit(`The account has reached the default quota of ${RESOLVER_QUOTAS.endpointsPerRegion} Resolver endpoints per Region.`);
  const name = tidyLabel(input.name);
  const securityGroupIds = [...new Set(input.securityGroupIds)];
  const problem = nameProblem(name) ?? asParameter(groupsProblem(t, vpcId, securityGroupIds)) ?? addressesProblem(t, vpcId, addresses);
  if (problem) return { error: problem };
  const made = interfacesFor(t, addresses, []);
  if ("error" in made) return made;
  const e: ResolverEndpoint = { id: newId(direction === "INBOUND" ? "rslvr-in" : "rslvr-out"), tags: [], ...(name ? { name } : {}), direction, vpcId, securityGroupIds, interfaces: made.interfaces };
  return { topology: { ...t, resolverEndpoints: [...t.resolverEndpoints, e] }, id: e.id };
}

/**
 * New name, addresses to add (AssociateResolverEndpointIpAddress) and network interfaces to take away (DisassociateResolverEndpointIpAddress). The others keep theirs: "These IP addresses will not change
 * through the course of an endpoint's life." The API takes one address per request; here they come together, so the endpoint never has fewer than two in between. The security groups can't change:
 * "You can't change this value after you create the endpoint" (guide, resolver-forwarding-inbound-queries-values.html).
 */
export function updateResolverEndpoint(t: AwsTopology, id: string, change: { name?: string; add?: ResolverAddress[]; removeInterfaceIds?: string[] }): Result {
  const e = t.resolverEndpoints.find((x) => x.id === id);
  if (!e) return noEndpoint(id);
  const name = change.name === undefined ? e.name : tidyLabel(change.name);
  const kept = e.interfaces.filter((n) => !change.removeInterfaceIds?.includes(n.id));
  const add = change.add ?? [];
  const problem = nameProblem(name) ?? addressesProblem(t, e.vpcId, [...kept, ...add]);
  if (problem) return { error: problem };
  const made = interfacesFor(t, add, kept);
  return "error" in made ? made : { topology: { ...t, resolverEndpoints: replace(t.resolverEndpoints, id, { name, interfaces: made.interfaces }) } };
}

export const rulesThrough = (t: AwsTopology, endpointId: string): ResolverRule[] => t.resolverRules.filter((r) => r.resolverEndpointId === endpointId);

/**
 * "Before you can delete an endpoint, you must first delete any rules that are associated to a VPC" (guide, resolver-forwarding-outbound-queries-managing.html). Rules without a VPC stay, and then name an endpoint that's gone.
 * An inbound endpoint has nothing that stops it: resolver-forwarding-inbound-queries-managing.html
 */
export function deleteResolverEndpoint(t: AwsTopology, id: string): Result {
  if (!t.resolverEndpoints.some((e) => e.id === id)) return noEndpoint(id);
  const users = rulesThrough(t, id).filter((r) => r.vpcIds.length);
  if (users.length) return refuse("InvalidRequestException", `The endpoint is used by ${users.map(labelOf).join(", ")}, which ${users.length > 1 ? "are" : "is"} associated with a VPC. Disassociate and delete ${users.length > 1 ? "those rules" : "that rule"} first.`);
  return { topology: { ...t, resolverEndpoints: t.resolverEndpoints.filter((e) => e.id !== id) } };
}

/** "We recommend that you specify IP addresses in at least two Availability Zones" (guide, resolver-forwarding-inbound-queries-values.html). True when they're all in one. */
export const oneZone = (t: AwsTopology, e: ResolverEndpoint): boolean => new Set(e.interfaces.map((n) => t.subnets.find((s) => s.id === n.subnetId)?.az)).size < 2;
/** Resolver endpoints whose network interfaces use the group. */
export const resolversInGroup = (t: AwsTopology, groupId: string): ResolverEndpoint[] => t.resolverEndpoints.filter((e) => e.securityGroupIds.includes(groupId));
export const resolversInSubnet = (t: AwsTopology, subnetId: string): ResolverEndpoint[] => t.resolverEndpoints.filter((e) => e.interfaces.some((n) => n.subnetId === subnetId));

// -- Rules

/** Where a rule sends queries. Without a port it's 53, as in the example on API_route53resolver_CreateResolverRule.html. */
export interface ResolverTarget { ip: string; port?: number }
export interface ResolverRuleInput { name?: string; domain: string; type: ResolverRule["type"]; resolverEndpointId?: string; targets?: ResolverTarget[] }

/** A rule's domain: "a specific domain (example.com), a top-level domain (com), or a dot (.) to forward all DNS queries" (guide, resolver-forwarding-outbound-queries-rule-values.html). It covers every name below it, so a wildcard is refused here; the page doesn't mention them. */
const tidyDomain = (s: string) => (s.trim() === "." ? "." : tidyName(s));
function domainProblem(domain: string): AwsError | null {
  if (domain === ".") return null;
  const wrong = domainNameProblem(domain);
  if (wrong) return bad(wrong);
  return domain.includes("*") ? bad(`${domain}: leave the * out. A rule covers its domain and every name below it.`) : null;
}

/** Forward rules have an outbound endpoint and target addresses; "Target IP addresses is available only when the value of Rule type is Forward" (same page). Up to 6 of them: DNSLimitations.html. An address given twice is kept once. */
function forwardProblem(t: AwsTopology, r: Pick<ResolverRule, "type" | "resolverEndpointId" | "targets">, loaded = false): AwsError | null {
  if (r.type === "SYSTEM") return r.targets.length || r.resolverEndpointId ? bad("A system rule has no outbound endpoint and no target IP addresses: VPC Resolver answers itself.") : null;
  const e = t.resolverEndpoints.find((x) => x.id === r.resolverEndpointId);
  if (!r.resolverEndpointId) return bad("A forward rule needs an outbound endpoint.");
  if (!e && !loaded) return noEndpoint(r.resolverEndpointId).error;
  if (e && e.direction !== "OUTBOUND") return bad(`${labelOf(e)} is an inbound endpoint. A rule forwards queries through an outbound one.`);
  if (!r.targets.length) return bad("A forward rule needs at least one target IP address.");
  if (r.targets.length > RESOLVER_QUOTAS.addressesPerRule) return limit(`A rule can have ${RESOLVER_QUOTAS.addressesPerRule} target IP addresses, not ${r.targets.length}.`).error;
  for (const { ip, port } of r.targets) {
    if (!/^(\d{1,3})(\.\d{1,3}){3}$/.test(ip) || ip.split(".").some((o) => Number(o) > 255)) return bad(`The target '${ip}' isn't an IPv4 address.`);
    // "Minimum: 0, Maximum: 65535" for the port (aws-properties-route53resolver-resolverrule-targetaddress.html, CloudFormation). Nothing can listen on port 0.
    if (!Number.isInteger(port) || port < 1 || port > 65535) return bad(`The port for ${ip} has to be a whole number from 1 to 65535.`);
  }
  return null;
}
const tidyTargets = (list: ResolverTarget[] = []) => list.map(({ ip, port }) => ({ ip: ip.trim(), port: port ?? 53 })).filter((x, n, all) => all.findIndex((y) => y.ip === x.ip && y.port === x.port) === n);

/** API_route53resolver_CreateResolverRule.html. Of its types, delegation rules aren't simulated, and "only Resolver can create rules that have a value of RECURSIVE". */
export function createResolverRule(t: AwsTopology, input: ResolverRuleInput): Result {
  const name = tidyLabel(input.name);
  const rule: ResolverRule = { id: newId("rslvr-rr"), tags: [], ...(name ? { name } : {}), domain: tidyDomain(input.domain), type: input.type, ...(input.resolverEndpointId ? { resolverEndpointId: input.resolverEndpointId } : {}), targets: tidyTargets(input.targets), vpcIds: [] };
  if (t.resolverRules.length >= RESOLVER_QUOTAS.rulesPerRegion) return limit(`The account has reached the default quota of ${RESOLVER_QUOTAS.rulesPerRegion} Resolver rules per Region.`);
  const problem = nameProblem(name) ?? domainProblem(rule.domain) ?? forwardProblem(t, rule);
  return problem ? { error: problem } : { topology: { ...t, resolverRules: [...t.resolverRules, rule] }, id: rule.id };
}

/** The name, outbound endpoint and targets are all that can change: the `Config` of API_route53resolver_UpdateResolverRule.html has nothing else. For another domain or type, make another rule. */
export function updateResolverRule(t: AwsTopology, id: string, change: Pick<ResolverRuleInput, "name" | "resolverEndpointId" | "targets">): Result {
  const r = t.resolverRules.find((x) => x.id === id);
  if (!r) return noRule(id);
  const next = { name: change.name === undefined ? r.name : tidyLabel(change.name), resolverEndpointId: change.resolverEndpointId ?? r.resolverEndpointId, targets: change.targets ? tidyTargets(change.targets) : r.targets };
  const problem = nameProblem(next.name) ?? forwardProblem(t, { ...r, ...next });
  return problem ? { error: problem } : { topology: { ...t, resolverRules: replace(t.resolverRules, id, next) } };
}

/** "Before you can delete a Resolver rule, you must disassociate it from all the VPCs that you associated the Resolver rule with", with ResourceInUseException in its errors: https://docs.aws.amazon.com/AWSJavaSDK/latest/javadoc/com/amazonaws/services/route53resolver/AmazonRoute53Resolver.html (deleteResolverRule) */
export function deleteResolverRule(t: AwsTopology, id: string): Result {
  const r = t.resolverRules.find((x) => x.id === id);
  if (!r) return noRule(id);
  if (r.vpcIds.length) return refuse("ResourceInUseException", `The rule ${labelOf(r)} is associated with ${r.vpcIds.join(", ")}. Disassociate it first.`);
  return { topology: { ...t, resolverRules: t.resolverRules.filter((x) => x.id !== id) } };
}

/**
 * "The rules will only work after they are associated with a VPC" (guide, resolver-rules-managing.html). The outbound endpoint may be in another VPC of the Region, without any connection between the two:
 * queries "pass through to the owner VPC and then forward out" (https://docs.aws.amazon.com/pdfs/whitepapers/latest/hybrid-cloud-dns-options-for-vpc/hybrid-cloud-dns-options-for-vpc.pdf).
 * Two rules for the same domain in one VPC: the API pages don't say whether that's refused, so it isn't here; `rulesFor` says what's known.
 */
export function associateResolverRule(t: AwsTopology, id: string, vpcId: string): Result {
  const r = t.resolverRules.find((x) => x.id === id);
  if (!r) return noRule(id);
  if (!t.vpcs.some((v) => v.id === vpcId)) return missing("VPC", vpcId);
  if (r.vpcIds.includes(vpcId)) return refuse("ResourceExistsException", `The rule ${labelOf(r)} is already associated with ${vpcId}.`);
  if (r.type === "FORWARD" && !t.resolverEndpoints.some((e) => e.id === r.resolverEndpointId)) return refuse("ResourceUnavailableException", `The outbound endpoint of ${labelOf(r)}, ${r.resolverEndpointId}, was deleted. Choose another one for the rule first.`);
  if (t.resolverRules.reduce((n, x) => n + x.vpcIds.length, 0) >= RESOLVER_QUOTAS.associationsPerRegion) return limit(`The account has reached the default quota of ${RESOLVER_QUOTAS.associationsPerRegion} associations between rules and VPCs.`);
  return { topology: { ...t, resolverRules: replace(t.resolverRules, id, { vpcIds: [...r.vpcIds, vpcId] }) } };
}

export function disassociateResolverRule(t: AwsTopology, id: string, vpcId: string): Result {
  const r = t.resolverRules.find((x) => x.id === id);
  if (!r) return noRule(id);
  if (!r.vpcIds.includes(vpcId)) return refuse("ResourceNotFoundException", `The rule ${labelOf(r)} isn't associated with ${vpcId}.`);
  return { topology: { ...t, resolverRules: replace(t.resolverRules, id, { vpcIds: r.vpcIds.filter((x) => x !== vpcId) }) } };
}

export const rulesOfVpc = (t: AwsTopology, vpcId: string): ResolverRule[] => t.resolverRules.filter((r) => r.vpcIds.includes(vpcId));
/** The rule's VPCs, without those that were deleted. delete-vpc.html doesn't mention rules: like a hosted zone, a rule here keeps the association with a VPC that's gone. */
export const vpcsOfRule = (t: AwsTopology, r: ResolverRule): Vpc[] => r.vpcIds.flatMap((id) => t.vpcs.find((v) => v.id === id) ?? []);

/** How much of a name a domain fixes. The dot, which covers everything, fixes nothing. */
export const specificity = (domain: string): number => (domain === "." ? 0 : domain.length);
/** "The domain names match exactly", or "the domain name in the query is a subdomain of the domain name in the rule": guide, resolver-overview-forward-vpc-to-network-domain-name-matches.html */
export const ruleCovers = (r: ResolverRule, name: string): boolean => r.domain === "." || inDomain(name, r.domain);
/**
 * The rule for a name: "the rule that contains the most specific domain name" (same page). More than one when rules share that domain. All it takes to know about those: "When you apply more than one rule, the
 * domain might not work" (https://repost.aws/knowledge-center/route-53-resolver-rules-vpc, from AWS's knowledge center).
 */
export function rulesFor(rules: ResolverRule[], name: string): ResolverRule[] {
  const covering = rules.filter((r) => ruleCovers(r, name));
  const best = Math.max(-1, ...covering.map((r) => specificity(r.domain)));
  return covering.filter((r) => specificity(r.domain) === best);
}

/** For `validate`: what the actions above would never have made. A VPC deleted since keeps its association, and a rule without VPCs may name an endpoint that's gone. */
export function resolverProblems(t: AwsTopology): (AwsError | null)[] {
  return [
    ...t.resolverEndpoints.flatMap((e, i) => {
      if (!t.vpcs.some((v) => v.id === e.vpcId)) return [missing("VPC", e.vpcId).error];
      const before = { ...t, resolverEndpoints: t.resolverEndpoints.slice(0, i) };
      return [
        nameProblem(e.name), resolverTagProblem(e.tags), asParameter(groupsProblem(t, e.vpcId, e.securityGroupIds)), addressesProblem(t, e.vpcId, e.interfaces),
        ...e.interfaces.map((n, k) => { const s = t.subnets.find((x) => x.id === n.subnetId); return s ? asParameter(privateIpProblem(n.privateIp, s, [...usedIps(before, s.id), ...e.interfaces.slice(0, k).map((x) => x.privateIp)])) : null; }),
      ];
    }),
    ...t.resolverRules.flatMap((r) => [nameProblem(r.name), resolverTagProblem(r.tags), domainProblem(r.domain), forwardProblem(t, r, !r.vpcIds.length)]),
  ];
}
