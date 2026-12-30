// Which API actions an edit takes, and on which resources, so that a policy can allow or deny it. The two networks are compared, before and after: every page's edits are covered that way, also ones that take several calls.
// The actions, the resource types each is checked on, and the ARN formats are in the Service Authorization Reference, one page per service:
//   EC2 https://docs.aws.amazon.com/IAM/latest/UserGuide/list_amazonec2.html
//   and under https://docs.aws.amazon.com/service-authorization/latest/reference/: list_elasticloadbalancingv2.html, list_wafv2.html, list_network-firewall.html, list_route53resolver.html, list_amazonroute53.html, list_directconnect.html, list_cloudfront.html, list_s3.html, list_iam.html, list_awsorganizations.html, list_awsresourceaccessmanager.html
// A resource type marked with * there is always checked; of the others, only what the request names.
import { ACCOUNT_ID, currentAccountId, inAccount, ownerOf, wholeOf } from "./accounts";
import { REGION, type AwsTopology, type DxGateway, type FirewallRuleGroup, type Listener, type LoadBalancer, type Organization, type Resource, type Tag } from "./topology";

export { ACCOUNT_ID };
const US_EAST_1 = "us-east-1";

export interface ActionTarget { /** It's another account's, so its number is right already. */ abroad?: true; arn: string; tags?: Tag[]; requestTags?: Tag[] }
/** `resources` is empty for an action that isn't about one resource. */
export interface RequiredAction { action: string; resources: ActionTarget[]; region: string; createAction?: string; /** For iam:PassRole. */ passedToService?: string }

const arn = (service: string, rest: string, region: string = REGION.code) => `arn:aws:${service}:${region}:${ACCOUNT_ID}:${rest}`;
const ec2Arn = (type: string, id: string) => arn("ec2", `${type}/${id}`);
export const userArn = (name: string, account = ACCOUNT_ID): string => inAccount(arn("iam", `user/${name}`, ""), account);
export const roleArn = (name: string, account = ACCOUNT_ID): string => inAccount(arn("iam", `role/${name}`, ""), account);
export const policyArn = (name: string, account = ACCOUNT_ID): string => inAccount(arn("iam", `policy/${name}`, ""), account);
const wafArn = (kind: "webacl" | "ipset", r: { id: string; name: string; scope?: string }, id = r.id) => (r.scope === "cloudfront" ? arn("wafv2", `global/${kind}/${r.name}/${id}`, US_EAST_1) : arn("wafv2", `regional/${kind}/${r.name}/${id}`));
const balancerPart = (l: LoadBalancer, id = l.id) => `${l.type === "network" ? "net" : "app"}/${l.name}/${id}`;
const balancerArn = (l: LoadBalancer, id = l.id) => arn("elasticloadbalancing", `loadbalancer/${balancerPart(l, id)}`);
const listenerArn = (l: LoadBalancer, x: Listener) => arn("elasticloadbalancing", `listener/${balancerPart(l)}/${x.id}`);
export const ruleArn = (l: LoadBalancer, x: Listener, rule: string) => arn("elasticloadbalancing", `listener-rule/${balancerPart(l)}/${x.id}/${rule}`);
/** arn:${Partition}:cloudformation:${Region}:${Account}:stack/${StackName}/${Id}: https://docs.aws.amazon.com/service-authorization/latest/reference/list_cloudformation.html */
const stackArn = (name: string, id: string) => arn("cloudformation", `stack/${name}/${id}`);
/** arn:${Partition}:codecommit:${Region}:${Account}:${RepositoryName}, and the same for a pipeline, with /${StageName} and /${ActionName} behind it: list_codecommit.html and list_codepipeline.html, same reference. Their edits are checked in codeCommit.ts and codePipeline.ts. */
export const repositoryArn = (name: string, account = ACCOUNT_ID) => inAccount(arn("codecommit", name), account);
export const pipelineArn = (path: string, account = ACCOUNT_ID) => inAccount(arn("codepipeline", path), account);
const groupArn = (g: FirewallRuleGroup) => arn("network-firewall", `${g.type === "STATELESS" ? "stateless" : "stateful"}-rulegroup/${g.name}`);

type Lists = { [K in keyof AwsTopology as AwsTopology[K] extends Resource[] ? K : never]: AwsTopology[K] };
interface Kind { arn: (r: never) => string; add: string; remove: string }
const ec2 = (type: string): Kind => ({ arn: (r: Resource) => ec2Arn(type, r.id), add: "ec2:CreateTags", remove: "ec2:DeleteTags" });
const other = <T extends Resource>(service: string, make: (r: T) => string, add = "TagResource", remove = "UntagResource"): Kind => ({ arn: make as (r: never) => string, add: `${service}:${add}`, remove: `${service}:${remove}` });

/** Every kind of resource: its ARN, and the actions that change its tags. */
const KINDS: Record<keyof Lists, Kind> = {
  vpcs: ec2("vpc"), subnets: ec2("subnet"), routeTables: ec2("route-table"), securityGroups: ec2("security-group"), networkAcls: ec2("network-acl"), prefixLists: ec2("prefix-list"), dhcpOptions: ec2("dhcp-options"),
  internetGateways: ec2("internet-gateway"), natGateways: ec2("natgateway"), peeringConnections: ec2("vpc-peering-connection"), transitGateways: ec2("transit-gateway"), transitGatewayAttachments: ec2("transit-gateway-attachment"),
  transitGatewayVpnAttachments: ec2("transit-gateway-attachment"), transitGatewayDxAttachments: ec2("transit-gateway-attachment"), transitGatewayRouteTables: ec2("transit-gateway-route-table"), resourceShares: other("ram", (r) => arn("ram", `resource-share/${r.id}`)), customerGateways: ec2("customer-gateway"),
  vpnGateways: ec2("vpn-gateway"), vpnConnections: ec2("vpn-connection"), instances: ec2("instance"), elasticIps: ec2("elastic-ip"), vpcEndpoints: ec2("vpc-endpoint"),
  dxConnections: other("directconnect", (r) => arn("directconnect", `dxcon/${r.id}`)), virtualInterfaces: other("directconnect", (r) => arn("directconnect", `dxvif/${r.id}`)), dxGateways: other("directconnect", (r) => arn("directconnect", `dx-gateway/${r.id}`, "")),
  hostedZones: other("route53", (r) => `arn:aws:route53:::hostedzone/${r.id}`, "ChangeTagsForResource", "ChangeTagsForResource"),
  resolverEndpoints: other("route53resolver", (r) => arn("route53resolver", `resolver-endpoint/${r.id}`)), resolverRules: other("route53resolver", (r) => arn("route53resolver", `resolver-rule/${r.id}`)),
  buckets: other("s3", (r) => `arn:aws:s3:::${r.id}`, "PutBucketTagging", "PutBucketTagging"),
  loadBalancers: other("elasticloadbalancing", balancerArn, "AddTags", "RemoveTags"), targetGroups: other("elasticloadbalancing", (g: AwsTopology["targetGroups"][number]) => arn("elasticloadbalancing", `targetgroup/${g.name}/${g.id}`), "AddTags", "RemoveTags"),
  webAcls: other("wafv2", (r: AwsTopology["webAcls"][number]) => wafArn("webacl", r)), ipSets: other("wafv2", (r: AwsTopology["ipSets"][number]) => wafArn("ipset", r)),
  distributions: other("cloudfront", (r) => arn("cloudfront", `distribution/${r.id}`, "")),
  networkFirewalls: other("network-firewall", (r: AwsTopology["networkFirewalls"][number]) => arn("network-firewall", `firewall/${r.name}`)), firewallPolicies: other("network-firewall", (r: AwsTopology["firewallPolicies"][number]) => arn("network-firewall", `firewall-policy/${r.name}`)),
  firewallRuleGroups: other("network-firewall", groupArn),
  iamUsers: other("iam", (r: AwsTopology["iamUsers"][number]) => userArn(r.name), "TagUser", "UntagUser"), iamPolicies: other("iam", (r: AwsTopology["iamPolicies"][number]) => policyArn(r.name), "TagPolicy", "UntagPolicy"),
  iamRoles: other("iam", (r: AwsTopology["iamRoles"][number]) => roleArn(r.name), "TagRole", "UntagRole"),
  stacks: other("cloudformation", (r: AwsTopology["stacks"][number]) => stackArn(r.name, r.id)),
  repositories: other("codecommit", (r: AwsTopology["repositories"][number]) => repositoryArn(r.name)), pipelines: other("codepipeline", (r: AwsTopology["pipelines"][number]) => pipelineArn(r.name)),
};

/**
 * The Region a request goes to. IAM's "single endpoint" is in us-east-1, so its "calls are always made to the us-east-1 Region" (aws:RequestedRegion in reference_policies_condition-keys.html).
 * The page says "some global services, such as IAM": counted the same here are CloudFront, Route 53 and Organizations, and AWS WAF for CloudFront.
 */
export const regionOf = (action: string, resource?: string): string => (/^(iam|cloudfront|route53|organizations):/.test(action) || resource?.startsWith(`arn:aws:wafv2:${US_EAST_1}:`) ? US_EAST_1 : REGION.code);

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const without = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined): T[] => (a ?? []).filter((x) => !b?.includes(x));
function compare<T extends { id: string }>(a: T[], b: T[]) {
  const before = new Map(a.map((x) => [x.id, x])), after = new Map(b.map((x) => [x.id, x]));
  return { added: b.filter((x) => !before.has(x.id)), removed: a.filter((x) => !after.has(x.id)), changed: b.flatMap((now) => { const was = before.get(now.id); return was && was !== now && !same(was, now) ? [{ was, now }] : []; }) };
}

/**
 * The actions between two networks. `apiAction` settles what the change can't tell: rejecting or deleting a peering connection.
 * What only PacketWalk has (what an instance listens on, a site on premises and its devices) isn't an action of AWS and needs nothing.
 */
export function requiredActions(before: AwsTopology, after: AwsTopology, apiAction?: string): RequiredAction[] {
  const out: RequiredAction[] = [], account = currentAccountId(before);
  const everything = new Map<string, { r: Resource; kind: Kind }>();
  // Tags as they were: that's what a condition sees when the tags themselves are changed.
  for (const t of [after, before]) for (const key of Object.keys(KINDS) as (keyof Lists)[]) for (const r of t[key]) everything.set(r.id, { r, kind: KINDS[key] });
  const need = (action: string, ...resources: ActionTarget[]) => { out.push({ action, resources, region: regionOf(action, resources[0]?.arn) }); };
  /** Something that exists, with its tags. */
  const it = (id: string): ActionTarget => { const x = everything.get(id); if (x) return { arn: (x.kind.arn as (r: Resource) => string)(x.r), tags: x.r.tags };
    // A transit gateway that's shared with this account. The policies in the consuming account "must grant Allow access to [...] the ARN of a resource in the sharing account" (https://docs.aws.amazon.com/ram/latest/userguide/getting-started-terms-and-concepts.html), and its owner's tags aren't visible here (see `sharedTransitGateways`).
    const far = wholeOf(before).transitGateways.find((g) => g.id === id);
    return far ? { arn: inAccount(ec2Arn("transit-gateway", id), ownerOf(far)), tags: [], abroad: true } : { arn: "*" };
  };
  const all = (ids: (string | undefined)[]) => [...new Set(ids)].filter((id): id is string => !!id).map(it);
  /** Something that's being made. AWS hasn't given it an id yet, so its ARN ends in a star. The request's tags count as its own too: aws:ResourceTag is there "in requests that create a resource with an attached tag". */
  const fresh = (type: string, r: Resource): ActionTarget => ({ arn: ec2Arn(type, "*"), tags: r.tags, requestTags: r.tags });
  /** "If tags are specified in the resource-creating action, Amazon performs additional authorization on the ec2:CreateTags action": https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/supported-iam-actions-tagging.html */
  const make = (name: string, type: string, r: Resource, ...others: ActionTarget[]) => {
    need(`ec2:${name}`, fresh(type, r), ...others);
    if (r.tags.length) out.push({ action: "ec2:CreateTags", resources: [fresh(type, r)], region: REGION.code, createAction: name });
  };
  const list = <K extends keyof Lists>(key: K) => compare(before[key] as (Lists[K][number] & Resource)[], after[key] as (Lists[K][number] & Resource)[]);
  const ids = (t: AwsTopology) => new Set((Object.keys(KINDS) as (keyof Lists)[]).flatMap((k) => (t[k] as Resource[]).map((r) => r.id)));
  const had = ids(before), has = ids(after);
  /** It went in this edit. Something can also name what went long ago, such as a blackhole route. */
  const gone = (id: string | undefined) => !!id && had.has(id) && !has.has(id);
  const isNew = (id: string) => !had.has(id);

  // ---- VPCs. What a new VPC comes with isn't made separately, and it goes with the VPC. What else is in a VPC that's deleted, the console deletes with calls of their own.
  const vpcs = list("vpcs");
  const parts = new Set([...vpcs.added, ...vpcs.removed].flatMap((v) => [v.mainRouteTableId, v.defaultNetworkAclId]));
  const own = (r: { id: string; vpcId: string; name?: string }) => parts.has(r.id) || (r.name === "default" && [...vpcs.added, ...vpcs.removed].some((v) => v.id === r.vpcId));
  for (const v of vpcs.added) make("CreateVpc", "vpc", v);
  for (const v of vpcs.removed) need("ec2:DeleteVpc", it(v.id));
  for (const { was, now } of vpcs.changed) {
    for (const _ of without(now.cidrs, was.cidrs)) need("ec2:AssociateVpcCidrBlock", it(now.id));
    for (const _ of without(was.cidrs, now.cidrs)) need("ec2:DisassociateVpcCidrBlock", it(now.id));
    // "You can also use this operation to change which table is the main route table in the VPC": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ReplaceRouteTableAssociation.html
    if (was.mainRouteTableId !== now.mainRouteTableId) need("ec2:ReplaceRouteTableAssociation", it(now.mainRouteTableId));
    if ((was.enableDnsSupport ?? true) !== (now.enableDnsSupport ?? true) || !!was.enableDnsHostnames !== !!now.enableDnsHostnames) need("ec2:ModifyVpcAttribute", it(now.id));
    // Without a set the API's word is "default"; AWS's default set of the Region has an id PacketWalk doesn't simulate.
    if (was.dhcpOptionsId !== now.dhcpOptionsId) need("ec2:AssociateDhcpOptions", now.dhcpOptionsId && now.dhcpOptionsId !== "none" ? it(now.dhcpOptionsId) : { arn: ec2Arn("dhcp-options", now.dhcpOptionsId ? "default" : "*") }, it(now.id));
  }
  const subnets = list("subnets");
  for (const s of subnets.added) make("CreateSubnet", "subnet", s, it(s.vpcId));
  for (const s of subnets.removed) need("ec2:DeleteSubnet", it(s.id));
  /** An association with a route table that comes, goes or changes. */
  const association = (id: string, was: string | undefined, now: string | undefined) => {
    if (was === now) return;
    need(!was ? "ec2:AssociateRouteTable" : !now ? "ec2:DisassociateRouteTable" : "ec2:ReplaceRouteTableAssociation", it((now ?? was)!), it(id));
  };
  for (const { was, now } of subnets.changed) {
    association(now.id, was.routeTableId, now.routeTableId);
    if (was.networkAclId !== now.networkAclId) need("ec2:ReplaceNetworkAclAssociation", it(now.networkAclId ?? after.vpcs.find((v) => v.id === now.vpcId)?.defaultNetworkAclId ?? ""), it(now.id));
    if (!!was.mapPublicIpOnLaunch !== !!now.mapPublicIpOnLaunch) need("ec2:ModifySubnetAttribute", it(now.id));
  }

  // ---- Gateways of a VPC
  const igws = list("internetGateways"), vgws = list("vpnGateways");
  for (const [kinds, make1, type, name] of [[igws, "CreateInternetGateway", "internet-gateway", "InternetGateway"], [vgws, "CreateVpnGateway", "vpn-gateway", "VpnGateway"]] as const) {
    for (const g of kinds.added) make(make1, type, g);
    for (const g of kinds.removed) { if (g.vpcId) need(`ec2:Detach${name}`, it(g.id), it(g.vpcId)); need(`ec2:Delete${name}`, it(g.id)); }
    for (const { was, now } of kinds.changed) if (was.vpcId !== now.vpcId) {
      if (was.vpcId) need(`ec2:Detach${name}`, it(now.id), it(was.vpcId));
      if (now.vpcId) need(`ec2:Attach${name}`, it(now.id), it(now.vpcId));
    }
  }
  // Detaching ends the edge association by itself.
  for (const { was, now } of igws.changed) if (was.vpcId === now.vpcId) association(now.id, was.routeTableId, now.routeTableId);
  /** Route propagation and Direct Connect associations end by themselves when the gateway leaves its VPC. */
  const left = new Set([...vgws.removed.map((g) => g.id), ...vgws.changed.filter(({ was, now }) => was.vpcId && was.vpcId !== now.vpcId).map(({ now }) => now.id)]);

  const tables = list("routeTables");
  for (const r of tables.added) if (!own(r)) make("CreateRouteTable", "route-table", r, it(r.vpcId));
  for (const r of tables.removed) if (!own(r)) need("ec2:DeleteRouteTable", it(r.id));
  for (const { was, now } of tables.changed) {
    for (const r of now.routes) { const old = was.routes.find((x) => x.destination === r.destination); if (!old) need("ec2:CreateRoute", it(now.id)); else if (!same(old.target, r.target)) need("ec2:ReplaceRoute", it(now.id)); }
    for (const r of was.routes) if (!now.routes.some((x) => x.destination === r.destination)) need("ec2:DeleteRoute", it(now.id));
    for (const g of without(now.propagatingVgwIds, was.propagatingVgwIds)) need("ec2:EnableVgwRoutePropagation", it(now.id), it(g));
    for (const g of without(was.propagatingVgwIds, now.propagatingVgwIds)) if (!left.has(g)) need("ec2:DisableVgwRoutePropagation", it(now.id), it(g));
  }

  const groups = list("securityGroups");
  for (const g of groups.added) if (!own(g)) make("CreateSecurityGroup", "security-group", g, it(g.vpcId));
  for (const g of groups.removed) if (!own(g)) need("ec2:DeleteSecurityGroup", it(g.id));
  for (const { was, now } of groups.changed) for (const [side, end] of [["inbound", "Ingress"], ["outbound", "Egress"]] as const) {
    const rules = compare(was[side], now[side]);
    for (const _ of rules.added) need(`ec2:AuthorizeSecurityGroup${end}`, it(now.id));
    for (const _ of rules.removed) need(`ec2:RevokeSecurityGroup${end}`, it(now.id));
    for (const { now: rule } of rules.changed) need("ec2:ModifySecurityGroupRules", it(now.id), { arn: ec2Arn("security-group-rule", rule.id) });
  }
  const acls = list("networkAcls");
  for (const a of acls.added) if (!own(a)) make("CreateNetworkAcl", "network-acl", a, it(a.vpcId));
  for (const a of acls.removed) if (!own(a)) need("ec2:DeleteNetworkAcl", it(a.id));
  for (const { was, now } of acls.changed) for (const side of ["inbound", "outbound"] as const) {
    const numbered = (list: typeof now.inbound) => list.map((e) => ({ ...e, id: String(e.number) }));
    const entries = compare(numbered(was[side]), numbered(now[side]));
    for (const _ of entries.removed) need("ec2:DeleteNetworkAclEntry", it(now.id));
    for (const _ of entries.added) need("ec2:CreateNetworkAclEntry", it(now.id));
    for (const _ of entries.changed) need("ec2:ReplaceNetworkAclEntry", it(now.id));
  }
  const lists = list("prefixLists");
  for (const p of lists.added) make("CreateManagedPrefixList", "prefix-list", p);
  for (const p of lists.removed) need("ec2:DeleteManagedPrefixList", it(p.id));
  for (const { was, now } of lists.changed) if (was.maxEntries !== now.maxEntries || !same(was.entries, now.entries)) need("ec2:ModifyManagedPrefixList", it(now.id));
  const options = list("dhcpOptions");
  for (const d of options.added) make("CreateDhcpOptions", "dhcp-options", d);
  for (const d of options.removed) need("ec2:DeleteDhcpOptions", it(d.id));

  const nats = list("natGateways");
  for (const n of nats.added) make("CreateNatGateway", "natgateway", n, ...(n.availabilityMode === "zonal" ? all([n.subnetId, ...after.elasticIps.filter((e) => e.natGatewayId === n.id).map((e) => e.id)]) : all([n.vpcId])));
  for (const n of nats.removed) need("ec2:DeleteNatGateway", it(n.id));

  const peerings = list("peeringConnections");
  // Both VPCs are in this account. The request is made from the requester's, and accepted in the accepter's.
  for (const p of peerings.added) make("CreateVpcPeeringConnection", "vpc-peering-connection", p, it(p.requesterVpcId));
  // A failed one can't be deleted: AWS removes it by itself.
  for (const p of peerings.removed) if (p.status !== "failed") need(apiAction ?? "ec2:DeleteVpcPeeringConnection", it(p.id));
  for (const { was, now } of peerings.changed) {
    if (was.status !== now.status && now.status === "active") need("ec2:AcceptVpcPeeringConnection", it(now.id), it(now.accepterVpcId));
    if (!!was.requesterDnsResolution !== !!now.requesterDnsResolution || !!was.accepterDnsResolution !== !!now.accepterDnsResolution) need("ec2:ModifyVpcPeeringConnectionOptions", it(now.id));
  }

  // ---- Transit gateways. The default route table comes and goes with its gateway, and default association and propagation with the attachment.
  const attachments = list("transitGatewayAttachments");
  /** Accepting one applies the transit gateway's defaults, as making one does. */
  const accepted = new Set(attachments.changed.filter(({ was, now }) => was.status && !now.status).map(({ now }) => now.id));
  for (const id of accepted) need("ec2:AcceptTransitGatewayVpcAttachment", it(id));
  const hubs = list("transitGateways"), hubTables = list("transitGatewayRouteTables");
  for (const g of hubs.added) make("CreateTransitGateway", "transit-gateway", g);
  for (const g of hubs.removed) need("ec2:DeleteTransitGateway", it(g.id));
  for (const { was, now } of hubs.changed) if (!same({ ...was, tags: 0 }, { ...now, tags: 0 })) need("ec2:ModifyTransitGateway", it(now.id));
  for (const r of hubTables.added) if (!hubs.added.some((g) => g.id === r.transitGatewayId)) make("CreateTransitGatewayRouteTable", "transit-gateway-route-table", r, it(r.transitGatewayId));
  for (const r of hubTables.removed) if (!hubs.removed.some((g) => g.id === r.transitGatewayId)) need("ec2:DeleteTransitGatewayRouteTable", it(r.id));
  for (const { was, now } of hubTables.changed) {
    for (const a of without(now.propagatingIds, was.propagatingIds)) if (!isNew(a) && !accepted.has(a)) need("ec2:EnableTransitGatewayRouteTablePropagation", it(now.id), it(a));
    for (const a of without(was.propagatingIds, now.propagatingIds)) if (!gone(a)) need("ec2:DisableTransitGatewayRouteTablePropagation", it(now.id), it(a));
    for (const r of now.routes) {
      const old = was.routes.find((x) => x.destination === r.destination);
      if (!old) need("ec2:CreateTransitGatewayRoute", it(now.id), ...all([r.attachmentId]));
      else if (old.attachmentId !== r.attachmentId && !gone(old.attachmentId)) need("ec2:ReplaceTransitGatewayRoute", it(now.id), ...all([r.attachmentId]));
    }
    for (const r of was.routes) if (!now.routes.some((x) => x.destination === r.destination) && !gone(r.attachmentId)) need("ec2:DeleteTransitGatewayRoute", it(now.id));
  }
  for (const a of attachments.added) make("CreateTransitGatewayVpcAttachment", "transit-gateway-attachment", a, ...all([a.transitGatewayId, a.vpcId, ...a.interfaces.map((n) => n.subnetId)]));
  for (const a of attachments.removed) need(apiAction ?? "ec2:DeleteTransitGatewayVpcAttachment", it(a.id));
  for (const { was, now } of attachments.changed) if (was.applianceMode !== now.applianceMode || !same(was.interfaces, now.interfaces)) need("ec2:ModifyTransitGatewayVpcAttachment", it(now.id), ...all(without(now.interfaces.map((n) => n.subnetId), was.interfaces.map((n) => n.subnetId))));
  for (const { was, now } of [...attachments.changed, ...list("transitGatewayVpnAttachments").changed, ...list("transitGatewayDxAttachments").changed]) if (was.routeTableId !== now.routeTableId && !accepted.has(now.id)) {
    if (was.routeTableId) need("ec2:DisassociateTransitGatewayRouteTable", it(now.id), it(was.routeTableId));
    if (now.routeTableId) need("ec2:AssociateTransitGatewayRouteTable", it(now.id), it(now.routeTableId));
  }

  // ---- VPN and Direct Connect
  const customers = list("customerGateways");
  for (const g of customers.added) make("CreateCustomerGateway", "customer-gateway", g);
  for (const g of customers.removed) need("ec2:DeleteCustomerGateway", it(g.id));
  const vpns = list("vpnConnections");
  for (const c of vpns.added) make("CreateVpnConnection", "vpn-connection", c, ...all([c.customerGatewayId, c.vpnGatewayId, c.transitGatewayId]));
  for (const c of vpns.removed) need("ec2:DeleteVpnConnection", it(c.id));
  // The API adds static routes to a connection that exists, one at a time.
  for (const c of vpns.added) for (const _ of c.staticRoutes) need("ec2:CreateVpnConnectionRoute", { arn: ec2Arn("vpn-connection", "*"), tags: c.tags });
  for (const { was, now } of vpns.changed) {
    if (was.customerGatewayId !== now.customerGatewayId || was.vpnGatewayId !== now.vpnGatewayId || was.transitGatewayId !== now.transitGatewayId) need("ec2:ModifyVpnConnection", it(now.id));
    for (const _ of without(now.staticRoutes, was.staticRoutes)) need("ec2:CreateVpnConnectionRoute", it(now.id));
    for (const _ of without(was.staticRoutes, now.staticRoutes)) need("ec2:DeleteVpnConnectionRoute", it(now.id));
  }
  const lines = list("dxConnections"), vifs = list("virtualInterfaces"), dxGateways = list("dxGateways"), dxHubs = list("transitGatewayDxAttachments");
  for (const _ of lines.added) need("directconnect:CreateConnection");
  for (const c of lines.removed) need("directconnect:DeleteConnection", it(c.id));
  for (const v of vifs.added) need(`directconnect:Create${v.type === "transit" ? "Transit" : "Private"}VirtualInterface`, it(v.connectionId));
  for (const v of vifs.removed) need("directconnect:DeleteVirtualInterface", it(v.id));
  for (const _ of dxGateways.added) need("directconnect:CreateDirectConnectGateway");
  for (const g of dxGateways.removed) need("directconnect:DeleteDirectConnectGateway", it(g.id));
  for (const { was, now } of dxGateways.changed) {
    const byGateway = (g: DxGateway) => g.associations.map((a) => ({ ...a, id: a.vpnGatewayId }));
    const associations = compare(byGateway(was), byGateway(now));
    for (const _ of associations.added) need("directconnect:CreateDirectConnectGatewayAssociation", it(now.id));
    for (const a of associations.removed) if (!left.has(a.id)) need("directconnect:DeleteDirectConnectGatewayAssociation", it(now.id));
    for (const _ of associations.changed) need("directconnect:UpdateDirectConnectGatewayAssociation");
  }
  for (const a of dxHubs.added) need("directconnect:CreateDirectConnectGatewayAssociation", it(a.dxGatewayId));
  for (const a of dxHubs.removed) need("directconnect:DeleteDirectConnectGatewayAssociation", it(a.dxGatewayId));
  for (const { was, now } of dxHubs.changed) if (!same(was.allowedPrefixes, now.allowedPrefixes)) need("directconnect:UpdateDirectConnectGatewayAssociation");

  // ---- Instances and addresses
  const instances = list("instances");
  // PacketWalk has no images or volumes: the first stands for whichever one was picked.
  for (const i of instances.added) make("RunInstances", "instance", i, { arn: `arn:aws:ec2:${REGION.code}::image/ami-0123456789abcdef0` }, { arn: ec2Arn("network-interface", "*") }, { arn: ec2Arn("volume", "*") }, ...all([i.subnetId, ...i.networkInterface.securityGroupIds]));
  for (const i of instances.removed) need("ec2:TerminateInstances", it(i.id));
  for (const { was, now } of instances.changed) {
    if (was.state !== now.state) need(now.state === "running" ? "ec2:StartInstances" : "ec2:StopInstances", it(now.id));
    if (!same(was.networkInterface.securityGroupIds, now.networkInterface.securityGroupIds)) need("ec2:ModifyNetworkInterfaceAttribute", { arn: ec2Arn("network-interface", now.networkInterface.id) }, ...all(now.networkInterface.securityGroupIds));
  }
  const addresses = list("elasticIps");
  for (const e of addresses.added) make("AllocateAddress", "elastic-ip", e);
  for (const e of addresses.removed) need("ec2:ReleaseAddress", it(e.id));
  // Terminating an instance takes its address off by itself.
  for (const { was, now } of addresses.changed) if (was.instanceId !== now.instanceId) { if (now.instanceId) need("ec2:AssociateAddress", it(now.id), it(now.instanceId)); else if (!gone(was.instanceId)) need("ec2:DisassociateAddress", it(now.id)); }

  const endpoints = list("vpcEndpoints");
  const usedBy = (e: AwsTopology["vpcEndpoints"][number]) => [...e.routeTableIds, ...(e.type === "interface" ? [...e.interfaces.map((n) => n.subnetId), ...e.securityGroupIds] : [])];
  for (const e of endpoints.added) make("CreateVpcEndpoint", "vpc-endpoint", e, ...all([e.vpcId, ...usedBy(e)]));
  for (const e of endpoints.removed) need("ec2:DeleteVpcEndpoints", it(e.id));
  for (const { was, now } of endpoints.changed) if (!same({ ...was, tags: 0 }, { ...now, tags: 0 })) need("ec2:ModifyVpcEndpoint", it(now.id), ...all([...without(usedBy(now), usedBy(was)), ...without(usedBy(was), usedBy(now))]));

  // ---- S3 and Route 53
  const buckets = list("buckets");
  for (const b of buckets.added) need("s3:CreateBucket", it(b.id));
  for (const b of buckets.removed) need("s3:DeleteBucket", it(b.id));
  for (const { was, now } of buckets.changed) {
    for (const o of without(now.objects, was.objects)) need("s3:PutObject", { arn: `arn:aws:s3:::${now.id}/${o}` });
    for (const o of without(was.objects, now.objects)) need("s3:DeleteObject", { arn: `arn:aws:s3:::${now.id}/${o}` });
    if (!same(was.readableBy ?? [], now.readableBy ?? [])) need(now.readableBy?.length ? "s3:PutBucketPolicy" : "s3:DeleteBucketPolicy", it(now.id));
  }
  const zones = list("hostedZones");
  for (const _ of zones.added) need("route53:CreateHostedZone");
  for (const z of zones.removed) need("route53:DeleteHostedZone", it(z.id));
  for (const { was, now } of zones.changed) {
    for (const _ of without(now.vpcIds, was.vpcIds)) need("route53:AssociateVPCWithHostedZone", it(now.id));
    for (const _ of without(was.vpcIds, now.vpcIds)) need("route53:DisassociateVPCFromHostedZone", it(now.id));
    if (!same(was.records, now.records)) need("route53:ChangeResourceRecordSets", it(now.id));
  }
  const resolvers = list("resolverEndpoints"), forwards = list("resolverRules");
  for (const _ of resolvers.added) need("route53resolver:CreateResolverEndpoint", { arn: arn("route53resolver", "resolver-endpoint/*") });
  for (const e of resolvers.removed) need("route53resolver:DeleteResolverEndpoint", it(e.id));
  for (const { was, now } of resolvers.changed) {
    if (was.name !== now.name) need("route53resolver:UpdateResolverEndpoint", it(now.id));
    const addresses = compare(was.interfaces, now.interfaces);
    for (const _ of addresses.added) need("route53resolver:AssociateResolverEndpointIpAddress", it(now.id));
    for (const _ of addresses.removed) need("route53resolver:DisassociateResolverEndpointIpAddress", it(now.id));
  }
  for (const _ of forwards.added) need("route53resolver:CreateResolverRule", { arn: arn("route53resolver", "resolver-rule/*") });
  for (const r of forwards.removed) need("route53resolver:DeleteResolverRule", it(r.id));
  for (const { was, now } of forwards.changed) {
    if (!same([was.name, was.resolverEndpointId, was.targets], [now.name, now.resolverEndpointId, now.targets])) need("route53resolver:UpdateResolverRule", it(now.id));
    for (const _ of without(now.vpcIds, was.vpcIds)) need("route53resolver:AssociateResolverRule", it(now.id));
    for (const _ of without(was.vpcIds, now.vpcIds)) need("route53resolver:DisassociateResolverRule", it(now.id));
  }

  // ---- AWS WAF, before what a new web ACL is associated with
  const acls2 = list("webAcls"), sets = list("ipSets");
  const setsOf = (a: AwsTopology["webAcls"][number]) => a.rules.flatMap((r) => (r.type === "own" ? r.statements.flatMap((s) => (s.type === "ip-set" ? [s.ipSetId] : [])) : []));
  for (const a of acls2.added) need("wafv2:CreateWebACL", { arn: wafArn("webacl", a, "*") }, ...all(setsOf(a)));
  for (const a of acls2.removed) need("wafv2:DeleteWebACL", it(a.id));
  for (const { was, now } of acls2.changed) if (!same({ ...was, tags: 0 }, { ...now, tags: 0 })) need("wafv2:UpdateWebACL", it(now.id), ...all(setsOf(now)));
  for (const s of sets.added) need("wafv2:CreateIPSet", { arn: wafArn("ipset", s, "*") });
  for (const s of sets.removed) need("wafv2:DeleteIPSet", it(s.id));
  for (const { was, now } of sets.changed) if (!same(was.addresses, now.addresses)) need("wafv2:UpdateIPSet", it(now.id));

  // ---- Elastic Load Balancing
  const targets = list("targetGroups"), balancers = list("loadBalancers");
  for (const g of targets.added) need("elasticloadbalancing:CreateTargetGroup", { arn: arn("elasticloadbalancing", `targetgroup/${g.name}/*`) });
  for (const g of targets.removed) need("elasticloadbalancing:DeleteTargetGroup", it(g.id));
  for (const { was, now } of targets.changed) {
    if (!same(was.healthCheck, now.healthCheck)) need("elasticloadbalancing:ModifyTargetGroup", it(now.id));
    if (was.crossZone !== now.crossZone || was.preserveClientIp !== now.preserveClientIp) need("elasticloadbalancing:ModifyTargetGroupAttributes", it(now.id));
    const keys = (g: typeof now) => g.targets.map((x) => `${x.id}:${x.port}`);
    if (without(keys(now), keys(was)).length) need("elasticloadbalancing:RegisterTargets", it(now.id));
    if (without(keys(was), keys(now)).length) need("elasticloadbalancing:DeregisterTargets", it(now.id));
  }
  for (const l of balancers.added) { need("elasticloadbalancing:CreateLoadBalancer", { arn: balancerArn(l, "*") }); for (const _ of l.listeners) need("elasticloadbalancing:CreateListener", { arn: balancerArn(l, "*") }); }
  for (const l of balancers.removed) need("elasticloadbalancing:DeleteLoadBalancer", it(l.id));
  for (const { was, now } of balancers.changed) {
    if (!same(was.interfaces.map((n) => n.subnetId), now.interfaces.map((n) => n.subnetId))) need("elasticloadbalancing:SetSubnets", it(now.id));
    if (!same(was.securityGroupIds, now.securityGroupIds)) need("elasticloadbalancing:SetSecurityGroups", it(now.id));
    if (!!was.crossZone !== !!now.crossZone) need("elasticloadbalancing:ModifyLoadBalancerAttributes", it(now.id));
    // Both ways round: "How AWS WAF works with IAM", https://docs.aws.amazon.com/waf/latest/developerguide/security_iam_service-with-iam.html, with its first ("old") permission setting, whose action the load balancing page lists.
    if (was.webAclId !== now.webAclId) { if (now.webAclId) need("wafv2:AssociateWebACL", it(now.webAclId)); need("elasticloadbalancing:SetWebACL", it(now.id)); }
    const listeners = compare(was.listeners, now.listeners);
    for (const _ of listeners.added) need("elasticloadbalancing:CreateListener", it(now.id));
    for (const x of listeners.removed) need("elasticloadbalancing:DeleteListener", { arn: listenerArn(now, x) });
    for (const { was: x, now: y } of listeners.changed) {
      if (!same(x.defaultAction, y.defaultAction)) need("elasticloadbalancing:ModifyListener", { arn: listenerArn(now, y) });
      const rules = compare(x.rules, y.rules);
      for (const _ of rules.added) need("elasticloadbalancing:CreateRule", { arn: listenerArn(now, y) });
      for (const r of rules.removed) need("elasticloadbalancing:DeleteRule", { arn: ruleArn(now, y, r.id) });
      for (const { was: a, now: b } of rules.changed) {
        if (!same({ ...a, priority: 0 }, { ...b, priority: 0 })) need("elasticloadbalancing:ModifyRule", { arn: ruleArn(now, y, b.id) });
        // Priorities have an action of their own: https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_SetRulePriorities.html
        if (a.priority !== b.priority) need("elasticloadbalancing:SetRulePriorities", { arn: ruleArn(now, y, b.id) });
      }
    }
  }

  // ---- CloudFront and Network Firewall
  const sites = list("distributions");
  for (const _ of sites.added) need("cloudfront:CreateDistribution");
  for (const d of sites.removed) need("cloudfront:DeleteDistribution", it(d.id));
  // Its web ACL too: the page about AWS WAF says to use UpdateDistribution for that.
  for (const { was, now } of sites.changed) if (!same({ ...was, tags: 0 }, { ...now, tags: 0 })) need("cloudfront:UpdateDistribution", it(now.id));

  const firewalls = list("networkFirewalls"), policies = list("firewallPolicies"), ruleGroups = list("firewallRuleGroups");
  const groupsOf = (p: AwsTopology["firewallPolicies"][number]) => [...p.statelessGroups, ...p.statefulGroups].map((g) => g.id);
  for (const f of firewalls.added) need("network-firewall:CreateFirewall", it(f.id), it(f.policyId));
  for (const f of firewalls.removed) need("network-firewall:DeleteFirewall", it(f.id));
  for (const { was, now } of firewalls.changed) {
    if (was.policyId !== now.policyId) need("network-firewall:AssociateFirewallPolicy", it(now.id), it(now.policyId));
    const zones = compare(was.interfaces, now.interfaces);
    if (zones.added.length) need("network-firewall:AssociateSubnets", it(now.id));
    if (zones.removed.length) need("network-firewall:DisassociateSubnets", it(now.id));
    if (was.deleteProtection !== now.deleteProtection) need("network-firewall:UpdateFirewallDeleteProtection", it(now.id));
    if (was.subnetChangeProtection !== now.subnetChangeProtection) need("network-firewall:UpdateSubnetChangeProtection", it(now.id));
    if (was.policyChangeProtection !== now.policyChangeProtection) need("network-firewall:UpdateFirewallPolicyChangeProtection", it(now.id));
  }
  for (const p of policies.added) need("network-firewall:CreateFirewallPolicy", it(p.id), ...all(groupsOf(p)));
  for (const p of policies.removed) need("network-firewall:DeleteFirewallPolicy", it(p.id));
  for (const { was, now } of policies.changed) if (!same({ ...was, tags: 0 }, { ...now, tags: 0 })) need("network-firewall:UpdateFirewallPolicy", it(now.id), ...all(groupsOf(now)));
  for (const g of ruleGroups.added) need("network-firewall:CreateRuleGroup", it(g.id));
  for (const g of ruleGroups.removed) need("network-firewall:DeleteRuleGroup", it(g.id));
  for (const { was, now } of ruleGroups.changed) if (!same({ ...was, tags: 0 }, { ...now, tags: 0 })) need("network-firewall:UpdateRuleGroup", it(now.id));

  // ---- IAM. The console detaches a user's policies as it deletes the user (https://docs.aws.amazon.com/IAM/latest/UserGuide/id_users_remove.html), and a policy's other versions have to go before the policy (https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeletePolicy.html).
  const users = list("iamUsers"), ownPolicies = list("iamPolicies");
  for (const u of users.added) { need("iam:CreateUser", it(u.id)); for (const _ of u.policyArns) need("iam:AttachUserPolicy", it(u.id)); }
  for (const u of users.removed) { for (const _ of u.policyArns) need("iam:DetachUserPolicy", it(u.id)); need("iam:DeleteUser", it(u.id)); }
  for (const { was, now } of users.changed) {
    for (const _ of without(now.policyArns, was.policyArns)) need("iam:AttachUserPolicy", it(now.id));
    for (const _ of without(was.policyArns, now.policyArns)) need("iam:DetachUserPolicy", it(now.id));
  }
  // Roles go the same way: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_manage_delete.html. Switching to one isn't an edit: `assumeRole` checks sts:AssumeRole itself.
  const roles = list("iamRoles");
  // What AWS Organizations makes in a new account isn't the caller's to make.
  for (const r of roles.added) if (!r.ownerId || r.ownerId === account) { need("iam:CreateRole", it(r.id)); for (const _ of r.policyArns) need("iam:AttachRolePolicy", it(r.id)); }
  for (const r of roles.removed) { for (const _ of r.policyArns) need("iam:DetachRolePolicy", it(r.id)); need("iam:DeleteRole", it(r.id)); }
  for (const { was, now } of roles.changed) {
    if (was.trustPolicy !== now.trustPolicy) need("iam:UpdateAssumeRolePolicy", it(now.id));
    for (const _ of without(now.policyArns, was.policyArns)) need("iam:AttachRolePolicy", it(now.id));
    for (const _ of without(was.policyArns, now.policyArns)) need("iam:DetachRolePolicy", it(now.id));
  }
  for (const p of ownPolicies.added) need("iam:CreatePolicy", it(p.id));
  for (const p of ownPolicies.removed) { if (p.versions.length > 1) need("iam:DeletePolicyVersion", it(p.id)); need("iam:DeletePolicy", it(p.id)); }
  for (const { was, now } of ownPolicies.changed) {
    const versions = (p: typeof now) => p.versions.map((v) => v.id);
    if (without(versions(was), versions(now)).length) need("iam:DeletePolicyVersion", it(now.id));
    if (without(versions(now), versions(was)).length) need("iam:CreatePolicyVersion", it(now.id));
    else if (was.defaultVersion !== now.defaultVersion) need("iam:SetDefaultPolicyVersion", it(now.id));
  }

  // ---- CloudFormation, which makes the other calls with the caller's credentials. A deleted stack stays in the list.
  const stacks = list("stacks");
  for (const s of stacks.added) need("cloudformation:CreateStack", { arn: stackArn(s.name, "*") });
  for (const { was, now } of stacks.changed) {
    if (was.events.length !== now.events.length) need("cloudformation:DeleteStack", it(now.id));
    if (was.terminationProtection !== now.terminationProtection) need("cloudformation:UpdateTerminationProtection", it(now.id));
  }

  // ---- Resource shares. One that goes takes its associations along, and so does a transit gateway that's deleted.
  const shares = list("resourceShares");
  for (const s of shares.added) need("ram:CreateResourceShare", { arn: arn("ram", "resource-share/*"), tags: s.tags, requestTags: s.tags });
  for (const s of shares.removed) need("ram:DeleteResourceShare", it(s.id));
  for (const { was, now } of shares.changed) {
    const both = (s: typeof now) => [...s.transitGatewayIds, ...s.principals];
    if (was.name !== now.name) need("ram:UpdateResourceShare", it(now.id));
    if (without(both(now), both(was)).length) need("ram:AssociateResourceShare", it(now.id));
    if (without(both(was), both(now)).some((x) => !gone(x))) need("ram:DisassociateResourceShare", it(now.id));
  }

  // ---- Tags, of anything that was there already
  for (const key of Object.keys(KINDS) as (keyof Lists)[]) for (const { was, now } of compare(before[key] as Resource[], after[key] as Resource[]).changed) {
    const changed = now.tags.filter((g) => !was.tags.some((x) => x.key === g.key && x.value === g.value)), removed = was.tags.filter((g) => !now.tags.some((x) => x.key === g.key));
    if (changed.length) need(KINDS[key].add, { ...it(now.id), requestTags: changed });
    if (removed.length && !(changed.length && KINDS[key].add === KINDS[key].remove)) need(KINDS[key].remove, it(now.id));
  }
  organizationActions(before.organization, after.organization, need);
  // Everything above writes the first account's number.
  const here = (x: ActionTarget): ActionTarget => (x.abroad ? x : { ...x, arn: inAccount(x.arn, account) });
  return account === ACCOUNT_ID ? out : out.map((a) => ({ ...a, resources: a.resources.map(here) }));
}

/** AWS Organizations. Its management account is the first account, so that's the number in every ARN. */
function organizationActions(was: Organization | undefined, now: Organization | undefined, need: (action: string, ...resources: ActionTarget[]) => void) {
  if (was === now) return;
  // It comes with its root, and with FullAWSAccess attached.
  if (!was) return need("organizations:CreateOrganization");
  if (!now) return need("organizations:DeleteOrganization");
  // The permissions it takes: https://docs.aws.amazon.com/ram/latest/userguide/getting-started-sharing.html. The one for its service-linked role isn't checked, as nowhere here.
  if (!was.ramSharing && now.ramSharing) { need("ram:EnableSharingWithAwsOrganization"); need("organizations:EnableAWSServiceAccess"); }
  const target = (id: string): ActionTarget => ({ arn: organizationArn(now, id) });
  const units = compare(was.units, now.units), accounts = compare(was.accounts, now.accounts), policies = compare(was.policies, now.policies);
  for (const u of units.added) need("organizations:CreateOrganizationalUnit", target(u.parentId));
  for (const u of units.removed) need("organizations:DeleteOrganizationalUnit", target(u.id));
  for (const _ of accounts.added) need("organizations:CreateAccount");
  for (const { was: a, now: b } of accounts.changed) {
    if (a.parentId !== b.parentId) need("organizations:MoveAccount", target(b.id), target(a.parentId), target(b.parentId));
    if (!a.closed && b.closed) need("organizations:CloseAccount", target(b.id));
  }
  if (was.scpsEnabled !== now.scpsEnabled) return need(`organizations:${now.scpsEnabled ? "Enable" : "Disable"}PolicyType`, target(now.rootId));
  for (const _ of policies.added) need("organizations:CreatePolicy", target("p-*"));
  for (const p of policies.removed) need("organizations:DeletePolicy", target(p.id));
  for (const { now: p } of policies.changed) need("organizations:UpdatePolicy", target(p.id));
  // What's new comes with FullAWSAccess, and what goes takes its attachments along.
  const stays = (id: string) => ![...units.added, ...units.removed, ...accounts.added, ...accounts.removed].some((x) => x.id === id);
  const keyed = (o: Organization) => o.attachments.map((a) => ({ ...a, id: `${a.policyId} ${a.targetId}` }));
  const attachments = compare(keyed(was), keyed(now));
  for (const a of attachments.added) if (stays(a.targetId)) need("organizations:AttachPolicy", target(a.policyId), target(a.targetId));
  for (const a of attachments.removed) if (stays(a.targetId)) need("organizations:DetachPolicy", target(a.policyId), target(a.targetId));
}

/** The ARN of a root, OU, account or policy of the organization, by its id: list_awsorganizations.html. */
export function organizationArn(o: Pick<Organization, "id">, id: string): string {
  if (id === "p-FullAWSAccess") return `arn:aws:organizations::aws:policy/service_control_policy/${id}`;
  return arn("organizations", id.startsWith("p-") ? `policy/${o.id}/service_control_policy/${id}` : `${id.startsWith("r-") ? "root" : id.startsWith("ou-") ? "ou" : "account"}/${o.id}/${id}`, "");
}

/** What each ARN is here, with the first account's number: the way back for a template that names something by its ARN. */
export function idsByArn(t: AwsTopology): Map<string, string> {
  const all = (Object.keys(KINDS) as (keyof Lists)[]).flatMap((k) => (t[k] as Resource[]).map((r): [string, string] => [(KINDS[k].arn as (r: Resource) => string)(r), r.id]));
  const o = t.organization;
  return new Map([...all, ...t.loadBalancers.flatMap((l) => l.listeners.map((x): [string, string] => [listenerArn(l, x), x.id])), ...(o ? [o.id, ...o.units.map((u) => u.id)].map((id): [string, string] => [organizationArn(o, id), id]) : [])]);
}

/** The tags of the resource with this ARN, if it's here. */
export function tagsOfArn(t: AwsTopology, wanted: string): Tag[] | undefined {
  for (const key of Object.keys(KINDS) as (keyof Lists)[]) for (const r of t[key] as Resource[]) if (inAccount((KINDS[key].arn as (r: Resource) => string)(r), ownerOf(r)) === wanted) return r.tags;
  return undefined;
}
