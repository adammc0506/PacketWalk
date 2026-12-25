// What the CloudFormation and Terraform exports share: identifiers, images, and what differs from a network AWS has just made.
import { dnsNamesOn } from "./dns";
import { activePeering } from "./peering";
import { isDefaultGroup, isStaleRule } from "./securityGroups";
import { gatewayOf } from "./internetGateways";
import { newDefaultNetworkAcl } from "./defaults";
import { isNetwork, targetZone } from "./loadBalancers";
import { currentAccountId, wholeOf } from "./accounts";
import { arnOfIdentity } from "./iam";
import { trustStatements } from "./iamRoles";
import { listOf, type IamDocument, type IamStatement } from "./iamPolicies";
import { routeState } from "./routes";
import { AWS_SERVICES, CLOUDFRONT_LIST } from "./services";
import { labelOf, shownName, type AwsTopology, type CustomerGateway, type Bucket, type Distribution, type ElasticIp, type HostedZone, type IamPolicy, type IamRole, type IamUser, type Instance, type InterfaceEndpoint, type LoadBalancer, type NetworkAcl, type OperatingSystem, type PrefixList, type ResolverRule, type Resource, type Route, type RouteTable, type TargetGroup, type SecurityGroup, type SecurityGroupRule, type TrafficMatch, type TransitGateway, type TransitGatewayRouteTable, type Vpc, type VpcPeeringConnection } from "./topology";

/**
 * Systems Manager public parameters that always hold the newest image's id. PacketWalk's instances have no image, and an exported one needs one.
 * Amazon Linux and Windows: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/finding-an-ami-parameter-store.html
 * Ubuntu 24.04 ("noble"): https://ubuntu.com/tutorials/build-your-cloudformation-templates-with-the-latest-ubuntu-ami
 */
export const IMAGE_PARAMETERS: Record<OperatingSystem, string> = {
  "Amazon Linux": "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
  Ubuntu: "/aws/service/canonical/ubuntu/server/noble/stable/current/amd64/hvm/ebs-gp3/ami-id",
  Windows: "/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base",
};
/** A small x86 type, to suit the images above. PacketWalk has no instance types: it's only a default that the person deploying can change. */
export const INSTANCE_TYPE = "t3.micro";

/** Hands out names that are unique whatever their case. `spell` turns a wish into the format's own spelling. */
export function uniqueNames(spell: (wish: string) => string): (wish: string) => string {
  const taken = new Set<string>();
  return (wish) => {
    const base = spell(wish);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}${/\d$/.test(base) ? "x" : ""}${n}`;
    taken.add(name.toLowerCase());
    return name;
  };
}

/** One name per resource id, always the same one. */
export function namesById(unique: (wish: string) => string, wish: (r: Resource) => string): (r: Resource) => string {
  const names = new Map<string, string>();
  return (r) => {
    if (!names.has(r.id)) names.set(r.id, unique(wish(r)));
    return names.get(r.id)!;
  };
}

/** For a comment: on one line, whatever the name holds. */
export const commentText = (r: Resource): string => labelOf(r).replace(/\s+/g, " ");
export const nameWords = (r: Resource): string => shownName(r).slice(0, 60);

/** Routes that can be deployed, and blackhole ones, whose target isn't there to refer to. */
export function splitRoutes(t: AwsTopology, rt: RouteTable): { active: Route[]; blackhole: Route[] } {
  return { active: rt.routes.filter((r) => routeState(t, rt, r) === "active"), blackhole: rt.routes.filter((r) => routeState(t, rt, r) === "blackhole") };
}

/** Why a blackhole route is left out, for a comment. */
export function blackholeText(t: AwsTopology, { destination, target }: Route, where = ""): string {
  const pending = t.peeringConnections.some((p) => target.type !== "local" && p.id === target.id && p.status === "pending-acceptance");
  return `Left out: the blackhole route for ${destination}${where}. Its target, ${target.type === "local" ? "" : target.id}, ${pending ? "isn't accepted yet" : "is gone or detached"}.`;
}

export const SITE_TEXT = (g: CustomerGateway): string => `${commentText(g)}: the network behind it is simulated in PacketWalk, so it isn't exported. Configure your own device for the tunnels, with the configuration file AWS offers for the VPN connection.`;
/** "Billing automatically starts when the port is active or 90 days after the LOA has been issued, whichever comes first": https://docs.aws.amazon.com/directconnect/latest/UserGuide/dedicated_connection.html */
export const DX_TEXT = (c: Resource): string => `${commentText(c)}: this orders a real port. AWS bills it from when it's active, or 90 days after the LOA-CFA was issued. The cross connect and your router are up to you.`;
export const TGW_DEFAULTS_TEXT = (g: TransitGateway): string => `${commentText(g)}: AWS's automatic default route table is switched off, and its associations and propagations are written out below. New attachments won't get theirs by themselves.`;
/** The attachment of a VPN connection in a template. "The following are the available attributes": `VpnConnectionId` only (aws-resource-ec2-vpnconnection.html), so the attachment's own id has to be given. */
export const VPN_ATTACHMENT_TEXT = (c: Resource, parameter: string): string => `${commentText(c)} is attached to the transit gateway by itself, but a template can't refer to that attachment. Deploy once without ${parameter}, look the ID up, and deploy again with it: then come the association, propagations and routes that need it.`;
/** The same for a Direct Connect gateway's association with a transit gateway, which has `AssociationId` only (aws-resource-directconnect-directconnectgatewayassociation.html). */
export const DX_ATTACHMENT_TEXT = (g: Resource, parameter: string): string => `The association of ${commentText(g)} makes an attachment to the transit gateway, but a template can't refer to that. Deploy once without ${parameter}, look the ID up, and deploy again with it: then come the association with a route table, propagations and routes that need it.`;
export const goneAttachmentText = (r: TransitGatewayRouteTable, destination: string): string => `The attachment of the route to ${destination} in ${commentText(r)} is gone. It's written as the blackhole it has become.`;

/** Connections that can be deployed: a failed one can't. */
export const exportedPeerings = (t: AwsTopology): VpcPeeringConnection[] => t.peeringConnections.filter((p) => p.status !== "failed");

/** The secondary CIDR blocks of both VPCs. They go first: while a request is pending, "the owner of the requester VPC cannot add any CIDR block" (vpc-cidr-blocks.html, VPC user guide). */
export const blocksBefore = (t: AwsTopology, p: VpcPeeringConnection): { vpcId: string; cidr: string }[] =>
  [p.requesterVpcId, p.accepterVpcId].flatMap((vpcId) => t.vpcs.find((v) => v.id === vpcId)!.cidrs.slice(1).map((cidr) => ({ vpcId, cidr })));

/** The connection a rule needs, because it names a group in a peer VPC: "the VPC peering connection must be in the `active` state" (vpc-peering-security-groups.html). */
export function peeringForRule(t: AwsTopology, g: SecurityGroup, r: SecurityGroupRule): VpcPeeringConnection | undefined {
  const other = "groupId" in r.peer && r.peer.vpcId !== undefined && r.peer.vpcId !== g.vpcId ? r.peer.vpcId : undefined;
  return other === undefined ? undefined : activePeering(t, g.vpcId, other);
}

/** A group's rules without the stale ones, which name a group that isn't there or can't be reached. */
export const liveRules = (t: AwsTopology, g: SecurityGroup): SecurityGroup => ({ ...g, inbound: g.inbound.filter((r) => !isStaleRule(t, g, r)), outbound: g.outbound.filter((r) => !isStaleRule(t, g, r)) });
export const staleCount = (t: AwsTopology, g: SecurityGroup): number => [...g.inbound, ...g.outbound].filter((r) => isStaleRule(t, g, r)).length;
export const staleText = (g: SecurityGroup, n: number): string => `Left out: ${n} stale rule${n > 1 ? "s" : ""} of the security group ${commentText(g)}, naming a group in a VPC that isn't peered any more or a group that was deleted.`;

/**
 * What differs from a new VPC's DNS attributes. A template can't have DNS hostnames without DNS support ("You can only enable DNS hostnames if you've enabled DNS support": API_ModifyVpcAttribute.html),
 * though switching support off afterwards leaves a VPC so. With support off, hostnames do nothing: they're left out, with `HOSTNAMES_TEXT`.
 */
export const dnsAttributes = (v: Vpc) => ({ support: v.enableDnsSupport === false ? false : undefined, hostnames: dnsNamesOn(v) ? true : undefined, dropped: v.enableDnsSupport === false && !!v.enableDnsHostnames });
export const HOSTNAMES_TEXT = (v: Vpc): string => `${commentText(v)}: DNS hostnames are on in PacketWalk, but can't be deployed while DNS resolution is off.`;

/** A hosted zone needs a VPC to be private. "VPCs" left out would make a public zone (aws-resource-route53-hostedzone.html), so one whose VPCs are all gone isn't exported. */
export const LONE_ZONE_TEXT = (z: HostedZone): string => `Left out: the private hosted zone ${commentText(z)}. Its VPCs were deleted, and without one it would be public.`;

/** AWS-managed prefix lists that security group rules name. Their ids differ by Region, and PacketWalk's are simulated. */
export const managedListsUsed = (t: AwsTopology): { key: string; serviceName: string; list: PrefixList }[] => [...AWS_SERVICES, { key: "cloudfront", serviceName: CLOUDFRONT_LIST.name, list: CLOUDFRONT_LIST }].filter((s) => t.securityGroups.some((g) => [...g.inbound, ...g.outbound].some((r) => "prefixListId" in r.peer && r.peer.prefixListId === s.list.id)));
/** What an interface endpoint's private DNS becomes in a template: it can't be deployed while the VPC's DNS attributes are off (create-interface-endpoint.html). */
export function endpointDns(t: AwsTopology, e: InterfaceEndpoint): { enabled: boolean; onlyInbound?: boolean; dropped: boolean } {
  const works = dnsNamesOn(t.vpcs.find((v) => v.id === e.vpcId)!);
  const enabled = !!e.privateDns && works;
  return { enabled, ...(enabled && e.service === "s3" ? { onlyInbound: e.privateDns === "inbound-only" } : {}), dropped: !!e.privateDns && !works };
}
export const ENDPOINT_DNS_TEXT = (e: InterfaceEndpoint): string => `${commentText(e)}: private DNS names are on in PacketWalk, but can't be deployed while the VPC's DNS resolution or DNS hostnames are off.`;
export const ENDPOINT_ADDRESS_TEXT = "AWS picks the interface endpoints' private addresses, so they can differ from PacketWalk's.";
/** Rules that can be deployed: a forward rule needs its outbound endpoint. */
export const exportedRules = (t: AwsTopology): ResolverRule[] => t.resolverRules.filter((r) => r.type === "SYSTEM" || t.resolverEndpoints.some((e) => e.id === r.resolverEndpointId));
export const LONE_RULE_TEXT = (r: ResolverRule): string => `Left out: the Resolver rule ${commentText(r)}. Its outbound endpoint was deleted.`;
export const BALANCER_ADDRESS_TEXT = "AWS picks the load balancers' addresses and the number in their DNS names, so they can differ from PacketWalk's.";
export const NETWORK_BALANCER_TEXT = "AWS picks the last part of the load balancers' DNS names, and every address of theirs that isn't given here, so they can differ from PacketWalk's.";
/** What the comment above the load balancers says. */
export const balancerText = (t: AwsTopology): string => (t.loadBalancers.some(isNetwork) ? NETWORK_BALANCER_TEXT : BALANCER_ADDRESS_TEXT);
/**
 * The subnet mappings of a Network Load Balancer whose addresses can be given: the Elastic IP address of an internet-facing one, or the private address of an internal one
 * (https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-properties-elasticloadbalancingv2-loadbalancer-subnetmapping.html). Undefined when a plain list of subnets will do.
 */
export function subnetMappings(t: AwsTopology, l: LoadBalancer): { subnetId: string; elasticIp?: ElasticIp; privateIp?: string }[] | undefined {
  if (!isNetwork(l)) return undefined;
  const all = l.interfaces.map((n): { subnetId: string; elasticIp?: ElasticIp; privateIp?: string } => ({ subnetId: n.subnetId, ...(l.scheme === "internal" ? { privateIp: n.privateIp } : { elasticIp: t.elasticIps.find((e) => e.loadBalancerId === l.id && e.publicIp === n.publicIp) }) }));
  return l.scheme === "internal" || all.some((m) => m.elasticIp) ? all : undefined;
}
/** The VPC whose internet gateway an Elastic IP address waits for. */
export const vpcOfAddress = (t: AwsTopology, e: ElasticIp): string | undefined => {
  const i = t.instances.find((x) => x.id === e.instanceId);
  return i ? t.subnets.find((s) => s.id === i.subnetId)?.vpcId : (t.natGateways.find((n) => n.id === e.natGatewayId) ?? t.loadBalancers.find((l) => l.id === e.loadBalancerId))?.vpcId;
};
/** A target group needs a VPC, and an instance to register has to exist. */
export const exportedTargetGroups = (t: AwsTopology): TargetGroup[] => t.targetGroups.filter((g) => t.vpcs.some((v) => v.id === g.vpcId));
export const exportedTargets = (t: AwsTopology, g: TargetGroup) => g.targets.filter((x) => g.targetType === "ip" || t.instances.some((i) => i.id === x.id));
export const LONE_GROUP_TEXT = (g: TargetGroup): string => `Left out: the target group ${commentText(g)}. Its VPC was deleted.`;
export const GONE_TARGETS_TEXT = (g: TargetGroup, n: number): string => `Left out: ${n} target${n > 1 ? "s" : ""} of the target group ${commentText(g)}, whose instance was terminated.`;
/** "If the IP address is outside the VPC, this parameter is required": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-elasticloadbalancingv2-targetgroup-targetdescription.html (AvailabilityZone) */
export const targetZoneValue = (t: AwsTopology, g: TargetGroup, target: { id: string; port: number }): "all" | undefined => (g.targetType === "ip" && !targetZone(t, g, target) ? "all" : undefined);
/** Metric names "reserved for AWS WAF, for example `All` and `Default_Action`" can't be used: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-wafv2-webacl-visibilityconfig.html. Otherwise the metric has the name of its web ACL or rule. */
export const wafMetric = (name: string): string => (["all", "default_action"].includes(name.toLowerCase()) ? `${name}-metric` : name);
/** A stack is in one Region, and web ACLs and IP sets for CloudFront have to be in us-east-1 (see `scopeOf` in waf.ts), so CloudFormation needs a second template for them. */
export const EDGE_FILE = "us-east-1.yaml";
export const EDGE_TEXT = (n: number): string => `Web ACLs and IP sets for CloudFront have to be in us-east-1. They're in a template of their own, ${EDGE_FILE}. Deploy that one first${n ? ", and give the ARN in its outputs as a parameter here" : ""}.`;
/** Managed policies' ids: CachingDisabled on https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-cache-policies.html, the others on using-managed-origin-request-policies.html. */
export const CLOUDFRONT_POLICIES = { CachingDisabled: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", AllViewer: "216adef6-5c7f-47e4-b989-5492eafa07d3", AllViewerExceptHostHeader: "b689b0a8-53d0-40ab-baf2-68738e2966ac" } as const;
export const DISTRIBUTION_TEXT = "PacketWalk caches nothing, so every behavior has the managed cache policy CachingDisabled. AWS suggests CachingOptimized for buckets. AWS picks the domain names.";
/** Of an origin whose load balancer or bucket was deleted. */
export const GONE_ORIGIN_TEXT = (d: Distribution, domain: string): string => `${commentText(d)}: nothing here has the name ${domain} any more. It's written as it was.`;
export const OBJECTS_TEXT = (b: Bucket, n: number): string => `Left out: the ${n} simulated object${n > 1 ? "s" : ""} of the bucket ${b.id}. Upload the files yourself.`;
/** The distributions a bucket policy names that are still there. */
export const readersOf = (t: AwsTopology, b: Bucket): string[] => (b.readableBy ?? []).filter((id) => t.distributions.some((d) => d.id === id));
export const goneReaderText = (b: Bucket, n: number): string => `Left out of the bucket policy of ${b.id}: ${n} distribution${n > 1 ? "s" : ""} that ${n > 1 ? "were" : "was"} deleted.`;
export const BUCKET_TEXT = "No two AWS accounts can have a bucket with the same name, so change any name below that turns out to be taken.";

const traffic = ({ protocol, from, to }: TrafficMatch) => [protocol, from, to];

/** Still exactly what `newDefaultSecurityGroup` makes? Rule ids and descriptions don't count. */
export const isUntouchedDefaultGroup = (g: SecurityGroup): boolean => {
  const only = (rules: SecurityGroupRule[], peer: SecurityGroupRule["peer"]) => rules.length === 1 && rules[0].protocol === "-1" && JSON.stringify(rules[0].peer) === JSON.stringify(peer);
  return isDefaultGroup(g) && only(g.inbound, { groupId: g.id }) && only(g.outbound, { cidr: "0.0.0.0/0" });
};

/** Still exactly what `newDefaultNetworkAcl` makes? */
export const isUntouchedDefaultAcl = (acl: NetworkAcl): boolean => {
  const rules = (a: NetworkAcl) => JSON.stringify([a.inbound, a.outbound].map((list) => list.map((e) => [e.number, ...traffic(e), e.cidr, e.action])));
  return rules(acl) === rules(newDefaultNetworkAcl(acl.vpcId, acl.id));
};

/** The internet gateway an instance's public address needs, if the instance has or gets such an address. */
export const gatewayForInstance = (t: AwsTopology, i: Instance) => {
  const vpcId = t.subnets.find((s) => s.id === i.subnetId)?.vpcId;
  const wants = i.networkInterface.autoAssignPublicIp || t.elasticIps.some((e) => e.instanceId === i.id);
  return wants && vpcId ? gatewayOf(t, vpcId) : undefined;
};

export const EMPTY_GROUP_TEXT = (g: { name: string }): string => `${g.name} has no rules. AWS's documentation doesn't say whether an empty rule group can be deployed: give it a rule first.`;
export const FIREWALL_TEXT = "AWS picks the ids and addresses of the firewall endpoints. The routes to them below look up the endpoint of the right Availability Zone.";
/** A stateless action as the API writes it: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-networkfirewall-firewallpolicy-firewallpolicy.html */
export const STATELESS_ACTIONS = { pass: "aws:pass", drop: "aws:drop", forward: "aws:forward_to_sfe" } as const;
/** "The assigned internet protocol number (IANA)" (API_MatchAttributes.html). */
export const PROTOCOL_NUMBERS = { icmp: 1, tcp: 6, udp: 17 } as const;

// ---- IAM

export const POLICY_VERSIONS_TEXT = (p: IamPolicy): string => `${commentText(p)}: only the default version, v${p.defaultVersion}, is exported.`;
/** The properties of AWS::IAM::ManagedPolicy have no Tags: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-iam-managedpolicy.html */
export const POLICY_TAGS_TEXT = (p: IamPolicy): string => `Left out: the tags of the policy ${commentText(p)}. A template can't give a managed policy tags.`;
export const POLICY_IDS_TEXT = "Policies below name resources by the ids they have in PacketWalk. AWS gives new ones: change those after deploying.";
export const defaultDocument = (p: IamPolicy): IamDocument => JSON.parse(p.versions.find((v) => v.id === p.defaultVersion)!.document) as IamDocument;
/** Whether a policy names something of this network by its id. */
export const policiesNameIds = (t: AwsTopology): boolean => { const text = JSON.stringify([t.iamPolicies.map(defaultDocument), t.iamRoles.map((r) => trustStatements(r.trustPolicy))]); return /\b[a-z]+-[0-9a-f]{17}\b/.test(text); };
/** Every text in a policy, changed: the account number has to become the one that's deployed to. */
export const mapTexts = <T>(x: T, change: (s: string) => unknown): unknown => (typeof x === "string" ? change(x) : Array.isArray(x) ? x.map((v) => mapTexts(v, change)) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, mapTexts(v, change)])) : x);
export const inThisAccount = (t: AwsTopology, s: string): boolean => s.includes(currentAccountId(t));

/** Roles that trust each other, or themselves, can't be made in one go: each would have to be there first. The links that would close a circle, as "role role". */
function circularTrust(t: AwsTopology): Set<string> {
  const needs = new Map<string, string[]>(t.iamRoles.map((r) => [r.id, []])), circular = new Set<string>();
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => from === to || (!seen.has(from) && !!seen.add(from) && needs.get(from)!.some((x) => reaches(x, to, seen)));
  for (const r of t.iamRoles) for (const p of trustStatements(r.trustPolicy).flatMap((s) => listOf(s.Principal?.AWS))) if (needs.has(p)) {
    if (reaches(p, r.id)) circular.add(`${r.id} ${p}`); else needs.get(r.id)!.push(p);
  }
  return circular;
}

/**
 * A role's trust policy to deploy, with `refer` for the users and roles it names, and what was left out. A principal that was deleted can't be written: "Invalid principal in policy" (see `trustPolicyProblem`).
 * Without anyone left the role is still there, and nobody can assume it: a trust policy needs a statement, so one that denies the account says so.
 */
export function exportedTrust(t: AwsTopology, r: IamRole, refer: (x: IamUser | IamRole) => unknown): { document: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [], circular = circularTrust(t), all: (IamUser | IamRole)[] = [...t.iamUsers, ...t.iamRoles];
  const { Statement: _all, ...rest } = JSON.parse(r.trustPolicy) as IamDocument;
  const statements = trustStatements(r.trustPolicy).flatMap((s): unknown[] => {
    const { AWS, ...others } = s.Principal!;
    const kept = listOf(AWS).flatMap((p): unknown[] => {
      const x = all.find((y) => y.id === p);
      if (x && circular.has(`${r.id} ${p}`)) { notes.push(`Left out of the trust policy of ${commentText(r)}: the role ${x.name}. A role has to exist before it can be named, so add it after deploying.`); return []; }
      // Someone in another account, by ARN: this template doesn't make them.
      const elsewhere = x ? undefined : [...wholeOf(t).iamUsers, ...wholeOf(t).iamRoles].find((y) => y.id === p);
      if (elsewhere) return [arnOfIdentity(elsewhere)];
      if (!x && /^A[A-Z0-9]{20}$/.test(p)) { notes.push(`Left out of the trust policy of ${commentText(r)}: ${p}, which was deleted.`); return []; }
      return [x ? refer(x) : p];
    });
    const { Principal: _was, ...statement } = s;
    return kept.length || Object.keys(others).length ? [{ ...statement, Principal: { ...(kept.length ? { AWS: kept } : {}), ...others } }] : [];
  });
  const nobody: IamStatement = { Effect: "Deny", Principal: { AWS: `arn:aws:iam::${currentAccountId(t)}:root` }, Action: "sts:AssumeRole" };
  if (!statements.length) notes.push(`Nobody is left who can assume ${commentText(r)}, so its trust policy denies everyone.`);
  return { document: { ...rest, Statement: statements.length ? statements : [nobody] }, notes };
}
