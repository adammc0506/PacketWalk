// The network as a CloudFormation template (YAML). Property names, types and what's required come from each type's own page in the template reference:
// https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-vpc.html, and in the same place -vpccidrblock, -subnet, -routetable, -route,
// -internetgateway, -vpcgatewayattachment, -eip, -natgateway, -securitygroup, -securitygroupingress, -securitygroupegress, -networkacl, -networkaclentry,
// -subnetnetworkaclassociation, -subnetroutetableassociation, -gatewayroutetableassociation, -prefixlist, -dhcpoptions, -vpcdhcpoptionsassociation, -vpcpeeringconnection (with aws-properties-ec2-vpcpeeringconnection-vpcpeeringconnectionoptions.html), -transitgateway,
// -transitgatewayvpcattachment, -transitgatewayroutetable, -transitgatewayroutetableassociation, -transitgatewayroutetablepropagation, -transitgatewayroute and -instance.html.
// Outside EC2: aws-resource-route53-hostedzone.html (with aws-properties-route53-hostedzone-vpc.html and -hostedzonetag.html) and aws-resource-route53-recordset.html.
// Also aws-resource-ec2-vpcendpoint.html (with aws-properties-ec2-vpcendpoint-dnsoptionsspecification.html) and aws-resource-s3-bucket.html.
// And aws-resource-route53resolver-resolverendpoint.html, -resolverrule.html (with aws-properties-route53resolver-resolverrule-targetaddress.html) and -resolverruleassociation.html.
// And aws-resource-elasticloadbalancingv2-loadbalancer.html, -targetgroup.html (with aws-properties-elasticloadbalancingv2-targetgroup-targetdescription.html), -listener.html (with aws-properties-elasticloadbalancingv2-listener-action.html) and
// -listenerrule.html (with aws-properties-elasticloadbalancingv2-listenerrule-rulecondition.html).
// And aws-resource-wafv2-webacl.html (with aws-properties-wafv2-webacl-rule.html, -statement.html, -bytematchstatement.html, -sqlimatchstatement.html, -fieldtomatch.html, -managedrulegroupstatement.html and -visibilityconfig.html), -webaclassociation.html and -ipset.html.
// And aws-resource-cloudfront-distribution.html (with aws-properties-cloudfront-distribution-distributionconfig.html, -origin.html, -customoriginconfig.html, -s3originconfig.html and -cachebehavior.html), aws-resource-cloudfront-originaccesscontrol.html (with
// aws-properties-cloudfront-originaccesscontrol-originaccesscontrolconfig.html) and aws-resource-s3-bucketpolicy.html.
// And aws-resource-ec2-customergateway.html, -vpngateway.html, -vpnconnection.html, -vpnconnectionroute.html and -vpngatewayroutepropagation.html.
// And aws-resource-directconnect-connection.html, -directconnectgateway.html, -directconnectgatewayassociation.html, -privatevirtualinterface.html and -transitvirtualinterface.html, with aws-properties-directconnect-privatevirtualinterface-bgppeer.html.
// And aws-resource-networkfirewall-rulegroup.html, -firewallpolicy.html (with aws-properties-networkfirewall-firewallpolicy-firewallpolicy.html) and -firewall.html.
// And aws-resource-iam-managedpolicy.html, aws-resource-iam-user.html and aws-resource-iam-role.html. `Ref` gives a managed policy's ARN, and a user's or role's name.
// And aws-resource-codecommit-repository.html and aws-resource-codepipeline-pipeline.html: see pipelineTemplates.ts.
// Functions are written in full (`Ref:`, `Fn::GetAtt:`), not as `!Ref`, because our YAML reader has no tags.
import { cidrCovers } from "./cidr";
import { exportedPipelines, pipelineNotes, repositoryNotes, withArtifacts, writtenAction } from "./pipelineTemplates";
import { POLICY_VERSIONS_TEXT, POLICY_TAGS_TEXT, POLICY_IDS_TEXT, defaultDocument, policiesNameIds, mapTexts, exportedTrust, DX_ATTACHMENT_TEXT, DX_TEXT, SITE_TEXT, EMPTY_GROUP_TEXT, FIREWALL_TEXT, PROTOCOL_NUMBERS, STATELESS_ACTIONS, EDGE_FILE, EDGE_TEXT, OBJECTS_TEXT, readersOf, goneReaderText, GONE_ORIGIN_TEXT, DISTRIBUTION_TEXT, CLOUDFRONT_POLICIES, balancerText, subnetMappings, vpcOfAddress, exportedTargetGroups, exportedTargets, wafMetric, GONE_TARGETS_TEXT, LONE_GROUP_TEXT, targetZoneValue, BUCKET_TEXT, ENDPOINT_ADDRESS_TEXT, ENDPOINT_DNS_TEXT, endpointDns, exportedRules, LONE_RULE_TEXT, managedListsUsed, blackholeText, blocksBefore, commentText, dnsAttributes, exportedPeerings, gatewayForInstance, goneAttachmentText, HOSTNAMES_TEXT, IMAGE_PARAMETERS, INSTANCE_TYPE, LONE_ZONE_TEXT, isUntouchedDefaultAcl, isUntouchedDefaultGroup, liveRules, namesById, nameWords, peeringForRule, splitRoutes, staleCount, staleText, TGW_DEFAULTS_TEXT, uniqueNames, VPN_ATTACHMENT_TEXT } from "./exportCommon";
import { bucketPolicyFor, originBalancer, originBucket } from "./cloudfront";
import { allowedMethods } from "./edge";
import { peeringDns } from "./dns";
import { acceptsItself, attachedAbroad, attachedFromAbroad, attachedFromAbroadText, attachesAbroadText, exportedShares, goneText, inAccountName, principalText, ACCEPTER_DNS_TEXT, asksPeering, exportedOrganization, FAILED_PEERING_TEXT, foreignGroups, isAbroad, memberAccounts, memberRoleName, named, organizationNotes, otherAccount, otherVpc, scpTargets } from "./exportCommon";
import { ACCOUNT_ID, accountLabel, accountName, ownerOf } from "./accounts";
import { vpcsOfZone } from "./hostedZones";
import { vpcsOfRule } from "./resolver";
import { firewallEndpoint } from "./networkFirewall";
import { portBounds } from "./firewallInspection";
import { currentAccountId } from "./accounts";
import { arnOfIdentity, arnOfPolicy, isRole } from "./iam";
import { gatewayOf } from "./internetGateways";
import { networkAclFor } from "./networkAcls";
import { gatewayTableOf, isMain, routeTableFor } from "./routes";
import { isDefaultGroup } from "./securityGroups";
import { isAwsManagedList, serviceOf } from "./services";
import { policyDocument } from "./vpcEndpoints";
import { anyAttachment, attachmentBetween, everyAttachment, gatewayOwner } from "./transitGateways";
import { vpnAttachmentOf } from "./vpn";
import { CLOUDFRONT_WAF_REGION, scopeOf } from "./waf";
import { gatewayEndpoints, interfaceEndpoints, REGION, shownName, type AwsTopology, type CacheBehavior, type Direction, type Distribution, type DistributionOrigin, type ListenerAction, type LoadBalancer, type NetworkAcl, type NetworkAclEntry, type OperatingSystem, type Resource, type RulePeer, type SecurityGroup, type SecurityGroupRule, type Tag, type TargetGroup, type TrafficMatch, type WafAction, type WafScope, type WafStatement } from "./topology";

type Yaml = string | number | boolean | Yaml[] | { [key: string]: Yaml | undefined };

/** Plain only when no YAML reader could take it for something else; quoted (as in JSON) otherwise. */
const scalar = (v: string | number | boolean): string =>
  typeof v !== "string" ? String(v) : /^[A-Za-z][A-Za-z0-9:./_-]*[A-Za-z0-9]$/.test(v) && !/^(true|false|yes|no|on|off|null)$/i.test(v) ? v : JSON.stringify(v);

/** A list that has to be there although it's empty. Other empty lists are left out. */
const NO_ITEMS: Yaml[] = [];

function toYaml(value: Yaml, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) return value.flatMap((item) => {
    if (typeof item !== "object") return [`${pad}- ${scalar(item)}`];
    const [first, ...rest] = toYaml(item, indent + 2);
    return [`${pad}- ${first.trimStart()}`, ...rest];
  });
  if (typeof value !== "object") return [pad + scalar(value)];
  return Object.entries(value).flatMap(([name, v]) => {
    // A policy's condition can have a tag's key in it, which can be anything.
    const key = /^[A-Za-z0-9][A-Za-z0-9:./_-]*$/.test(name) ? name : JSON.stringify(name);
    if (v === NO_ITEMS) return [`${pad}${key}: []`];
    if (v === undefined || (Array.isArray(v) && !v.length)) return [];
    if (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) return [`${pad}${key}: {}`];
    return typeof v === "object" ? [`${pad}${key}:`, ...toYaml(v, indent + 2)] : [`${pad}${key}: ${scalar(v)}`];
  });
}

const ref = (id: string): Yaml => ({ Ref: id });
const getAtt = (id: string, attribute: string): Yaml => ({ "Fn::GetAtt": [id, attribute] });
const tagList = (tags: Tag[]): Yaml => tags.map((g) => ({ Key: g.key, Value: g.value }));

/** "These names must be alphanumeric (A-Za-z0-9) and unique within the template": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/resources-section-structure.html */
const logicalId = (wish: string): string => wish.replace(/[^A-Za-z0-9]+/g, " ").trim().split(" ").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");

/** "You must specify -1 or a protocol number" for a network ACL entry (-networkaclentry.html). */
const protocolNumber = (m: TrafficMatch): number => ({ tcp: 6, udp: 17, icmp: 1 }[m.protocol] ?? Number(m.protocol));

const portPair = (p: string) => { const [FromPort, ToPort] = portBounds(p); return { FromPort, ToPort }; };

const imageParameter = (os: OperatingSystem) => `${logicalId(os)}Image`;

/** Only what was changed from the default. Keys and values: https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_TargetGroupAttribute.html */
function groupAttributes(g: TargetGroup): Yaml {
  const list = [["load_balancing.cross_zone.enabled", g.crossZone], ["preserve_client_ip.enabled", g.preserveClientIp]] as const;
  return list.filter(([, on]) => on !== undefined).map(([Key, on]) => ({ Key, Value: String(on) }));
}

/** A rule's statement. Two or more go in an AndStatement, a negated one in a NotStatement. `None` is a transformation too: one is required (-bytematchstatement.html). */
function allOf(statements: WafStatement[], arnOf: (ipSetId: string) => Yaml): Yaml {
  const one = (s: WafStatement): Yaml => {
    if (s.type === "ip-set") return { IPSetReferenceStatement: { Arn: arnOf(s.ipSetId) } };
    const c = s.component;
    const field: Yaml = c.type === "single-header" ? { SingleHeader: { Name: c.name } } : c.type === "single-query-argument" ? { SingleQueryArgument: { Name: c.name } } : c.type === "body" ? { Body: { OversizeHandling: "CONTINUE" } }
      : { [{ "uri-path": "UriPath", "query-string": "QueryString", "all-query-arguments": "AllQueryArguments", method: "Method" }[c.type]]: {} };
    const inspect = { FieldToMatch: field, TextTransformations: (s.transformations.length ? s.transformations : ["NONE"]).map((Type, Priority) => ({ Priority, Type })) };
    return s.type === "string" ? { ByteMatchStatement: { ...inspect, PositionalConstraint: s.match, SearchString: s.search } } : s.type === "sql-injection" ? { SqliMatchStatement: { ...inspect, SensitivityLevel: "LOW" } } : { XssMatchStatement: inspect };
  };
  const all = statements.map((s) => (s.negated ? { NotStatement: { Statement: one(s) } } : one(s)));
  return all.length > 1 ? { AndStatement: { Statements: all } } : all[0];
}

type AddResource = (id: string, type: string, properties: { [key: string]: Yaml | undefined }) => void;
/** The IP sets and web ACLs of one scope. */
function wafResources(t: AwsTopology, scope: WafScope, resource: AddResource, webAcl: (r: Resource) => string, ipSet: (r: Resource) => string): void {
  const Scope = scope === "cloudfront" ? "CLOUDFRONT" : "REGIONAL";
  for (const x of t.ipSets) if (scopeOf(x) === scope) resource(ipSet(x), "AWS::WAFv2::IPSet", { Name: x.name, Scope, IPAddressVersion: "IPV4", Addresses: x.addresses.length ? x.addresses : NO_ITEMS, Tags: tagList(x.tags) });
  const doing = (a: WafAction): Yaml => ({ [{ allow: "Allow", block: "Block", count: "Count" }[a]]: {} });
  const visibility = (name: string): Yaml => ({ CloudWatchMetricsEnabled: true, MetricName: wafMetric(name), SampledRequestsEnabled: true });
  for (const a of t.webAcls) if (scopeOf(a) === scope) resource(webAcl(a), "AWS::WAFv2::WebACL", {
    Name: a.name, Scope, DefaultAction: doing(a.defaultAction), VisibilityConfig: visibility(a.name),
    Rules: a.rules.map((r) => ({
      Name: r.name, Priority: r.priority,
      ...(r.type === "own" ? { Action: doing(r.action), Statement: allOf(r.statements, (id) => getAtt(ipSet(t.ipSets.find((x) => x.id === id)!), "Arn")) }
        : { OverrideAction: r.overrideToCount ? { Count: {} } : { None: {} }, Statement: { ManagedRuleGroupStatement: { VendorName: "AWS", Name: r.group, RuleActionOverrides: Object.entries(r.ruleActions).map(([Name, to]) => ({ Name, ActionToUse: doing(to) })) } } }),
      VisibilityConfig: visibility(r.name),
    })), Tags: tagList(a.tags),
  });
}

/** The template for us-east-1, or an empty text when nothing has to be there. Its outputs are the ARNs that the other template asks for. */
export function toCloudFormationEdge(t: AwsTopology): string {
  const acls = t.webAcls.filter((a) => scopeOf(a) === "cloudfront");
  if (!acls.length && !t.ipSets.some((x) => scopeOf(x) === "cloudfront")) return "";
  const unique = uniqueNames(logicalId);
  const names = (kind: string) => namesById(unique, (r: Resource) => `${kind} ${nameWords(r)}`);
  const webAcl = names("WebAcl"), ipSet = names("IpSet");
  const lines: string[] = [];
  wafResources(t, "cloudfront", (id, Type, Properties) => lines.push(...toYaml({ [id]: { Type, Properties } }, 2)), webAcl, ipSet);
  const outputs = Object.fromEntries(acls.map((a) => [unique(`${webAcl(a)} Arn`), { Description: `The ARN of the web ACL ${a.name}, for the parameter of main.yaml`, Value: getAtt(webAcl(a), "Arn") }]));
  return [
    "# Generated by PacketWalk. Deploy with:",
    `#   aws cloudformation deploy --region ${CLOUDFRONT_WAF_REGION} --stack-name packetwalk-edge --template-file ${EDGE_FILE}`,
    'AWSTemplateFormatVersion: "2010-09-09"',
    "Description: Web ACLs for CloudFront built in PacketWalk",
    "Resources:", ...lines,
    ...(acls.length ? ["Outputs:", ...toYaml(outputs, 2)] : []),
    "",
  ].join("\n");
}

export function toCloudFormation(network: AwsTopology): string {
  const topology = withArtifacts(network);
  const t: AwsTopology = { ...topology, securityGroups: topology.securityGroups.map((g) => liveRules(topology, g)) };
  const unique = uniqueNames(logicalId);
  for (const os of Object.keys(IMAGE_PARAMETERS) as OperatingSystem[]) unique(imageParameter(os));
  unique("InstanceType");
  const listParameters = new Map(managedListsUsed(t).map((s) => [s.list.id, { name: unique(`${s.key} PrefixListId`), service: s }]));
  const names = (kind: string) => namesById(unique, (r: Resource) => `${kind} ${nameWords(r)}`);
  const [vpc, subnet, table, gateway, eip, nat, group, acl, list, instance, peering, tgw, tgwAttachment, tgwTable, dhcp, zone, endpoint, bucket, webAcl, ipSet, resolver, resolverRule, balancer, targetGroup, listener, distribution, ruleGroup, firewallPolicy, firewall, customerGateway, vpnGateway, vpnConnection, dxConnection, dxGateway, dxInterface] = ["Vpc", "Subnet", "RouteTable", "InternetGateway", "ElasticIp", "NatGateway", "SecurityGroup", "NetworkAcl", "PrefixList", "Instance", "Peering", "TransitGateway", "TgwAttachment", "TgwRouteTable", "DhcpOptions", "HostedZone", "Endpoint", "Bucket", "WebAcl", "IpSet", "ResolverEndpoint", "ResolverRule", "LoadBalancer", "TargetGroup", "Listener", "Distribution", "RuleGroup", "FirewallPolicy", "Firewall", "CustomerGateway", "VirtualPrivateGateway", "VpnConnection", "DxConnection", "DxGateway", "VirtualInterface"].map(names);

  /** The web ACLs that distributions have, by id: they're in the other template. */
  const aclParameters = new Map(t.webAcls.filter((a) => t.distributions.some((d) => d.webAclId === a.id)).map((a) => [a.id, { name: unique(`${webAcl(a)} Arn`), acl: a }]));

  /** The ids of transit gateway attachments that no resource returns, by attachment: see VPN_ATTACHMENT_TEXT and DX_ATTACHMENT_TEXT. And those of other accounts' VPCs. */
  const attachmentParameter = (a: Resource, of: string, r: Resource, what: string, type: string) => [a.id, { name: unique(`${of} AttachmentId`), condition: unique(`Has ${of} Attachment`), of, resource: r, what, type }] as const;
  const givenAttachments = new Map([
    ...t.transitGatewayVpnAttachments.map((a) => { const c = t.vpnConnections.find((x) => x.id === a.vpnConnectionId)!; return attachmentParameter(a, vpnConnection(c), c, "the VPN connection", "vpn"); }),
    // A Direct Connect gateway can have several transit gateways.
    ...t.transitGatewayDxAttachments.map((a) => { const g = t.dxGateways.find((x) => x.id === a.dxGatewayId)!; return attachmentParameter(a, `${dxGateway(g)} ${tgw(t.transitGateways.find((x) => x.id === a.transitGatewayId)!)}`, g, "the Direct Connect gateway", "direct-connect-gateway"); }),
    ...attachedFromAbroad(t).map((a) => { const r = inAccountName(t, "VPC of", ownerOf(a), a.id); return attachmentParameter(a, unique(`Vpc ${accountName(t, ownerOf(a))}`), r, "the VPC", "vpc"); }),
  ]);
  /** Transit gateways of other accounts, by id: a parameter. */
  const gatewaysAbroad = new Map([...new Set(attachedAbroad(t).map((a) => a.transitGatewayId))].map((id) => [id, unique("Shared TransitGatewayId")]));
  const tgwRef = (id: string): Yaml => ref(gatewaysAbroad.get(id) ?? tgw(t.transitGateways.find((g) => g.id === id)!));
  /** What routes to them wait for, by attachment, unless their owner accepts attachments automatically. */
  const acceptance = new Map(attachedAbroad(t).filter((a) => !acceptsItself(t, a.transitGatewayId)).map((a) => [a.id, { name: unique(`${tgwAttachment(a)} Accepted`), condition: unique(`${tgwAttachment(a)} Is Accepted`) }]));

  /**
   * Peering connections with another account, by id. The requester's template makes the connection, and accepts it with a role of the accepter's account. The accepter's has that role, and gets the connection's ID once it's there:
   * https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/peer-with-vpc-in-another-account.html
   */
  const abroad = new Map(exportedPeerings(t).filter(isAbroad).map((p) => { const name = peering(p), asks = asksPeering(t, p); return [p.id, { p, asks, account: unique(`${name} AccountId`), vpc: asks ? unique(`${name} PeerVpcId`) : "", role: unique(asks ? `${name} RoleArn` : `${name} Role`), connection: asks ? "" : unique(`${name} ConnectionId`), condition: asks ? "" : unique(`Has ${name}`) }] as const; }));
  const groupsAbroad = new Map(foreignGroups(t).map((f) => [f.key, { ...f, name: unique(`${group(f.group)} Id`), condition: unique(`Has ${group(f.group)}`), account: abroad.get(f.peering.id)!.account }]));
  const outputs: { [key: string]: Yaml } = {};

  const lines: string[] = [];
  const comment = (text: string) => lines.push(`  # ${text}`);
  const resource = (id: string, type: string, properties: { [key: string]: Yaml | undefined }, dependsOn?: string | string[], condition?: string, deletionPolicy?: string) =>
    lines.push(...toYaml({ [id]: { Type: type.includes("::") ? type : `AWS::EC2::${type}`, DeletionPolicy: deletionPolicy, Condition: condition, DependsOn: dependsOn, ...(Object.values(properties).some((p) => p !== undefined && !(Array.isArray(p) && !p.length)) ? { Properties: properties } : {}) } }, 2));
  const vpcRef = (vpcId: string) => ref(vpc(t.vpcs.find((v) => v.id === vpcId)!));

  // An unchanged default group or ACL is the one AWS makes with the VPC. A changed one is exported as a new resource, because a template can add
  // rules to the VPC's own default ones but can't take away the rules they start with. The main route table can't be reached at all: -vpc.html
  // lists only DefaultNetworkAcl and DefaultSecurityGroup among the VPC's return values.
  const groupRef = (id: string): Yaml => {
    const g = t.securityGroups.find((x) => x.id === id)!;
    return isUntouchedDefaultGroup(g) ? getAtt(vpc(t.vpcs.find((v) => v.id === g.vpcId)!), "DefaultSecurityGroup") : getAtt(group(g), "GroupId");
  };
  const attachments = new Map<string, string>();
  const attachmentOf = (vpcId: string) => { const igw = gatewayOf(t, vpcId); return igw && attachments.get(igw.id); };

  for (const p of t.prefixLists) resource(list(p), "PrefixList", {
    PrefixListName: p.name, AddressFamily: "IPv4", MaxEntries: p.maxEntries,
    Entries: p.entries.map((e) => ({ Cidr: e.cidr, Description: e.description })), Tags: tagList(p.tags),
  });

  const blocks = new Map<string, string>();
  for (const v of t.vpcs) {
    const dns = dnsAttributes(v);
    if (dns.dropped) comment(HOSTNAMES_TEXT(v));
    resource(vpc(v), "VPC", { CidrBlock: v.cidrs[0], EnableDnsSupport: dns.support, EnableDnsHostnames: dns.hostnames, Tags: tagList(v.tags) });
    for (const cidr of v.cidrs.slice(1)) {
      const id = unique(`${vpc(v)} Cidr ${cidr}`);
      blocks.set(`${v.id} ${cidr}`, id);
      resource(id, "VPCCidrBlock", { VpcId: ref(vpc(v)), CidrBlock: cidr });
    }
  }

  for (const d of t.dhcpOptions) resource(dhcp(d), "DHCPOptions", { DomainName: d.domainName, DomainNameServers: d.domainNameServers, NtpServers: d.ntpServers, NetbiosNameServers: d.netbiosNameServers, NetbiosNodeType: d.netbiosNodeType, Tags: tagList(d.tags) });
  for (const v of t.vpcs) if (v.dhcpOptionsId) {
    const set = t.dhcpOptions.find((d) => d.id === v.dhcpOptionsId);
    // "or `default` to associate no DHCP options with the VPC" (-vpcdhcpoptionsassociation.html).
    resource(unique(`${vpc(v)} DhcpOptions`), "VPCDHCPOptionsAssociation", { VpcId: ref(vpc(v)), DhcpOptionsId: set ? ref(dhcp(set)) : "default" });
  }

  for (const z of t.hostedZones) {
    const vpcs = vpcsOfZone(t, z);
    if (!vpcs.length) { comment(LONE_ZONE_TEXT(z)); continue; }
    resource(zone(z), "AWS::Route53::HostedZone", { Name: z.name, HostedZoneConfig: z.comment ? { Comment: z.comment } : undefined, VPCs: vpcs.map((v) => ({ VPCId: ref(vpc(v)), VPCRegion: REGION.code })), HostedZoneTags: tagList(z.tags) });
    for (const r of z.records) resource(unique(`${zone(z)} ${r.type} ${r.name.replace("*", "wildcard")}`), "AWS::Route53::RecordSet", { HostedZoneId: ref(zone(z)), Name: r.name, Type: r.type, TTL: String(r.ttl), ResourceRecords: r.values });
  }

  const dnsOption = (on: boolean | undefined) => (on ? { AllowDnsResolutionFromRemoteVpc: true } : undefined);
  for (const p of exportedPeerings(t)) {
    const far = abroad.get(p.id);
    if (far && !far.asks) {
      comment(`${commentText(p)}: the account ${otherAccount(t, p)} asks for this connection, so it's in that account's template, which accepts it with the role below. Deploy this one first, then that one, and then this one again with ${far.connection}.`);
      const own: Yaml = { "Fn::Sub": `arn:aws:ec2:\${AWS::Region}:\${AWS::AccountId}:vpc/\${${vpc(t.vpcs.find((v) => v.id === p.accepterVpcId)!)}}` };
      const accept = { Effect: "Allow", Action: "ec2:AcceptVpcPeeringConnection" };
      resource(far.role, "AWS::IAM::Role", {
        AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { AWS: ref(far.account) }, Action: "sts:AssumeRole" }] },
        Policies: [{ PolicyName: "accept-peering", PolicyDocument: { Version: "2012-10-17", Statement: [{ ...accept, Resource: own }, { ...accept, Resource: { "Fn::Sub": "arn:aws:ec2:${AWS::Region}:${AWS::AccountId}:vpc-peering-connection/*" }, Condition: { StringEquals: { "ec2:AccepterVpc": own } } }] } }],
      });
      outputs[unique(`${far.role} Arn`)] = { Description: `The role that accepts the connection, for the template of ${otherAccount(t, p)}`, Value: getAtt(far.role, "Arn") };
      outputs[unique(`${peering(p)} VpcId`)] = { Description: `The VPC to peer with, for the template of ${otherAccount(t, p)}`, Value: vpcRef(p.accepterVpcId) };
      if (p.accepterDnsResolution) comment(ACCEPTER_DNS_TEXT(p));
      continue;
    }
    // "If the requester and acceptor VPCs are in the same account, the peering request is accepted without a peering role" (-vpcpeeringconnection.html).
    if (p.status === "pending-acceptance") comment(`${commentText(p)} is waiting to be accepted in PacketWalk. CloudFormation accepts it as part of the deployment.`);
    const dns = peeringDns(t, p);
    resource(peering(p), "VPCPeeringConnection", { VpcId: vpcRef(p.requesterVpcId), PeerVpcId: far ? ref(far.vpc) : vpcRef(p.accepterVpcId), ...(far ? { PeerOwnerId: ref(far.account), PeerRoleArn: ref(far.role) } : {}), VpcPeeringConnectionOptions: dnsOption(dns.requester), PeerVpcPeeringConnectionOptions: far ? undefined : dnsOption(dns.accepter), Tags: tagList(p.tags) }, blocksBefore(t, p).map((b) => blocks.get(`${b.vpcId} ${b.cidr}`)!));
    if (far) outputs[unique(`${peering(p)} Id`)] = { Description: `The connection, for the template of ${otherAccount(t, p)}`, Value: ref(peering(p)) };
  }
  for (const p of t.peeringConnections) if (p.status === "failed") comment(FAILED_PEERING_TEXT(p));

  for (const g of t.internetGateways) {
    resource(gateway(g), "InternetGateway", { Tags: tagList(g.tags) });
    if (!g.vpcId) continue;
    attachments.set(g.id, unique(`${gateway(g)} Attachment`));
    resource(attachments.get(g.id)!, "VPCGatewayAttachment", { VpcId: vpcRef(g.vpcId), InternetGatewayId: ref(gateway(g)) });
  }

  // -- Site-to-Site VPN. "If the ASN is larger than 2,147,483,647, you must use BgpAsnExtended" (-customergateway.html).
  for (const g of t.customerGateways) {
    comment(SITE_TEXT(g));
    resource(customerGateway(g), "CustomerGateway", { Type: "ipsec.1", IpAddress: g.ipAddress, ...(g.bgpAsn > 2147483647 ? { BgpAsnExtended: g.bgpAsn } : { BgpAsn: g.bgpAsn }), DeviceName: g.deviceName, Tags: tagList(g.tags) });
  }
  for (const g of t.vpnGateways) {
    resource(vpnGateway(g), "VPNGateway", { Type: "ipsec.1", AmazonSideAsn: g.amazonSideAsn, Tags: tagList(g.tags) });
    if (!g.vpcId) continue;
    attachments.set(g.id, unique(`${vpnGateway(g)} Attachment`));
    resource(attachments.get(g.id)!, "VPCGatewayAttachment", { VpcId: vpcRef(g.vpcId), VpnGatewayId: ref(vpnGateway(g)) });
  }
  for (const c of t.vpnConnections) {
    const given = givenAttachments.get(vpnAttachmentOf(t, c)?.id ?? "");
    if (given) comment(VPN_ATTACHMENT_TEXT(c, given.name));
    resource(vpnConnection(c), "VPNConnection", { Type: "ipsec.1", CustomerGatewayId: ref(customerGateway(t.customerGateways.find((g) => g.id === c.customerGatewayId)!)), ...(c.transitGatewayId ? { TransitGatewayId: ref(tgw(t.transitGateways.find((g) => g.id === c.transitGatewayId)!)) } : { VpnGatewayId: ref(vpnGateway(t.vpnGateways.find((g) => g.id === c.vpnGatewayId)!)) }), StaticRoutesOnly: c.staticRoutesOnly, Tags: tagList(c.tags) });
    for (const r of c.staticRoutes) resource(unique(`${vpnConnection(c)} Route ${r === "0.0.0.0/0" ? "Default" : r}`), "VPNConnectionRoute", { VpnConnectionId: ref(vpnConnection(c)), DestinationCidrBlock: r });
  }

  // -- Direct Connect. Ref gives an ARN for all three, so the ids are taken with Fn::GetAtt. ASNs are strings here.
  /** The associations of a virtual private gateway: "Do not enable route propagation until after you've associated a virtual gateway with a Direct Connect gateway" (https://docs.aws.amazon.com/directconnect/latest/UserGuide/virtualgateways.html). */
  const dxAssociations = new Map<string, string>();
  for (const c of t.dxConnections) {
    comment(DX_TEXT(c));
    resource(dxConnection(c), "AWS::DirectConnect::Connection", { ConnectionName: c.name, Location: c.location, Bandwidth: c.bandwidth, Tags: tagList(c.tags) });
  }
  for (const g of t.dxGateways) {
    resource(dxGateway(g), "AWS::DirectConnect::DirectConnectGateway", { DirectConnectGatewayName: g.name, AmazonSideAsn: String(g.amazonSideAsn), Tags: tagList(g.tags) });
    for (const a of g.associations) {
      const vgw = vpnGateway(t.vpnGateways.find((x) => x.id === a.vpnGatewayId)!);
      dxAssociations.set(a.vpnGatewayId, unique(`${dxGateway(g)} ${vgw} Association`));
      resource(dxAssociations.get(a.vpnGatewayId)!, "AWS::DirectConnect::DirectConnectGatewayAssociation", { DirectConnectGatewayId: getAtt(dxGateway(g), "DirectConnectGatewayId"), AssociatedGatewayId: ref(vgw), AllowedPrefixesToDirectConnectGateway: a.allowedPrefixes }, attachments.get(a.vpnGatewayId));
    }
    for (const a of t.transitGatewayDxAttachments.filter((x) => x.dxGatewayId === g.id)) {
      const hub = tgw(t.transitGateways.find((x) => x.id === a.transitGatewayId)!);
      comment(DX_ATTACHMENT_TEXT(g, givenAttachments.get(a.id)!.name));
      resource(unique(`${dxGateway(g)} ${hub} Association`), "AWS::DirectConnect::DirectConnectGatewayAssociation", { DirectConnectGatewayId: getAtt(dxGateway(g), "DirectConnectGatewayId"), AssociatedGatewayId: ref(hub), AllowedPrefixesToDirectConnectGateway: a.allowedPrefixes });
    }
  }
  for (const v of t.virtualInterfaces) {
    resource(dxInterface(v), `AWS::DirectConnect::${v.type === "transit" ? "Transit" : "Private"}VirtualInterface`, {
      VirtualInterfaceName: v.name, ConnectionId: getAtt(dxConnection(t.dxConnections.find((c) => c.id === v.connectionId)!), "ConnectionId"), Vlan: v.vlan,
      ...(v.dxGatewayId ? { DirectConnectGatewayId: getAtt(dxGateway(t.dxGateways.find((g) => g.id === v.dxGatewayId)!), "DirectConnectGatewayId") } : { VirtualGatewayId: ref(vpnGateway(t.vpnGateways.find((g) => g.id === v.vpnGatewayId)!)) }),
      BgpPeers: [{ AddressFamily: "ipv4", Asn: String(v.bgpAsn), AmazonAddress: v.amazonAddress, CustomerAddress: v.customerAddress }], Tags: tagList(v.tags),
    });
  }

  for (const s of t.subnets) {
    // Nothing in the subnet's properties says it needs the secondary block first.
    const block = t.vpcs.find((v) => v.id === s.vpcId)!.cidrs.slice(1).find((c) => cidrCovers(c, s.cidr));
    resource(subnet(s), "Subnet", { VpcId: vpcRef(s.vpcId), AvailabilityZone: s.az, CidrBlock: s.cidr, MapPublicIpOnLaunch: !!s.mapPublicIpOnLaunch, Tags: tagList(s.tags) }, block && blocks.get(`${s.vpcId} ${block}`));
  }

  // -- Transit gateways
  // A template can't refer to the default route table AWS makes: -transitgateway.html lists only the gateway's own id among the return values. So the defaults are off, and every table,
  // association and propagation is written out.
  for (const g of t.transitGateways) {
    if (g.associationDefaultRouteTableId || g.propagationDefaultRouteTableId) comment(TGW_DEFAULTS_TEXT(g));
    resource(tgw(g), "TransitGateway", { Description: g.description, DefaultRouteTableAssociation: "disable", DefaultRouteTablePropagation: "disable", VpnEcmpSupport: g.vpnEcmp === false ? "disable" : undefined, AutoAcceptSharedAttachments: g.autoAccept ? "enable" : undefined, Tags: tagList(g.tags) });
  }
  for (const a of attachedAbroad(t)) {
    comment(attachesAbroadText(t, a, gatewaysAbroad.get(a.transitGatewayId)!, acceptance.get(a.id)?.name));
    outputs[unique(`${tgwAttachment(a)} Id`)] = { Description: `The attachment, for the template of ${accountLabel(t, gatewayOwner(a))}`, Value: ref(tgwAttachment(a)) };
  }
  for (const a of attachedFromAbroad(t)) comment(`${attachedFromAbroadText(t, a, givenAttachments.get(a.id)!.name)}${acceptsItself(t, a.transitGatewayId) ? "" : " This template doesn't accept it: do that first, on the Transit gateway attachments page of the console."}`);
  for (const a of t.transitGatewayAttachments) if (!givenAttachments.has(a.id)) resource(tgwAttachment(a), "TransitGatewayVpcAttachment", {
    TransitGatewayId: tgwRef(a.transitGatewayId), VpcId: vpcRef(a.vpcId), SubnetIds: a.interfaces.map((n) => ref(subnet(t.subnets.find((s) => s.id === n.subnetId)!))),
    Options: { ApplianceModeSupport: a.applianceMode ? "enable" : "disable" }, Tags: tagList(a.tags),
  });
  const attachmentRef = (a: Resource): Yaml => ref(givenAttachments.get(a.id)?.name ?? tgwAttachment(a));
  const condition = (a: Resource | undefined) => a && givenAttachments.get(a.id)?.condition;
  const attachmentName = (a: Resource) => { const given = givenAttachments.get(a.id); return given ? `${given.of} Attachment` : tgwAttachment(a); };
  for (const r of t.transitGatewayRouteTables) {
    resource(tgwTable(r), "TransitGatewayRouteTable", { TransitGatewayId: ref(tgw(t.transitGateways.find((g) => g.id === r.transitGatewayId)!)), Tags: tagList(r.tags) });
    const both = (a: Resource) => ({ TransitGatewayAttachmentId: attachmentRef(a), TransitGatewayRouteTableId: ref(tgwTable(r)) });
    for (const a of everyAttachment(t)) {
      if (a.routeTableId === r.id) resource(unique(`${attachmentName(a)} Association`), "TransitGatewayRouteTableAssociation", both(a), undefined, condition(a));
      if (r.propagatingIds.includes(a.id)) resource(unique(`${tgwTable(r)} From ${attachmentName(a)}`), "TransitGatewayRouteTablePropagation", both(a), undefined, condition(a));
    }
    for (const x of r.routes) {
      const a = anyAttachment(t, x.attachmentId);
      if (x.attachmentId && !a) comment(goneAttachmentText(r, x.destination));
      resource(unique(`${tgwTable(r)} Route ${x.destination === "0.0.0.0/0" ? "Default" : x.destination}`), "TransitGatewayRoute", { TransitGatewayRouteTableId: ref(tgwTable(r)), DestinationCidrBlock: x.destination, ...(a ? { TransitGatewayAttachmentId: attachmentRef(a) } : { Blackhole: true }) }, undefined, condition(a));
    }
  }

  // -- Security groups
  const ports = (m: TrafficMatch) => (m.from === undefined ? {} : { FromPort: m.from, ToPort: m.to });
  const peerOf = (peer: RulePeer, end: "Source" | "Destination") => ("cidr" in peer ? { CidrIp: peer.cidr } : "groupId" in peer ? (peer.ownerId ? { SourceSecurityGroupId: ref(groupsAbroad.get(peer.groupId)!.name), SourceSecurityGroupOwnerId: ref(groupsAbroad.get(peer.groupId)!.account) } : { [`${end}SecurityGroupId`]: groupRef(peer.groupId) }) : { [`${end}PrefixListId`]: ref(isAwsManagedList(peer.prefixListId) ? listParameters.get(peer.prefixListId)!.name : list(t.prefixLists.find((p) => p.id === peer.prefixListId)!)) });
  const rule = (r: SecurityGroupRule, direction: Direction) => ({ IpProtocol: r.protocol, ...ports(r), ...peerOf(r.peer, direction === "inbound" ? "Source" : "Destination"), Description: r.description });
  const peeringName = (g: SecurityGroup, r: SecurityGroupRule) => { const p = peeringForRule(t, g, r); return p && !abroad.get(p.id)?.connection ? peering(p) : undefined; };
  const namesGroup = (r: SecurityGroupRule) => "groupId" in r.peer;
  const exported = t.securityGroups.filter((g) => !isUntouchedDefaultGroup(g));
  const groupName = (g: SecurityGroup): string => {
    if (!isDefaultGroup(g)) return g.name;
    // "default" is reserved, so its replacement needs another name, one that's free in the VPC.
    const taken = t.securityGroups.filter((x) => x.vpcId === g.vpcId).map((x) => x.name.toLowerCase());
    let name = "packetwalk-default";
    for (let n = 2; taken.includes(name); n++) name = `packetwalk-default-${n}`;
    return name;
  };
  for (const g of topology.securityGroups) { const n = staleCount(topology, g); if (n) comment(staleText(g, n)); }
  for (const g of exported) {
    if (isDefaultGroup(g)) comment(`The default security group ${commentText(g)} has changed rules. A template can't remove the ones AWS starts it with, so this group takes its place.`);
    const outbound: Yaml[] = g.outbound.filter((r) => !namesGroup(r)).map((r) => rule(r, "outbound"));
    // Without an embedded egress rule EC2 adds one that allows everything. The page's own way to avoid that is a rule to the localhost (-securitygroup.html).
    if (!outbound.length) {
      comment(`${group(g)}: a rule to 127.0.0.1/32 allows nothing useful. Without an egress rule here, AWS would add one that allows all outbound traffic.`);
      outbound.push({ IpProtocol: "-1", CidrIp: "127.0.0.1/32" });
    }
    resource(group(g), "SecurityGroup", {
      GroupName: groupName(g), GroupDescription: g.description, VpcId: vpcRef(g.vpcId),
      SecurityGroupIngress: g.inbound.filter((r) => !namesGroup(r)).map((r) => rule(r, "inbound")), SecurityGroupEgress: outbound, Tags: tagList(g.tags),
    });
  }
  // Rules that name a group are resources of their own: two groups naming each other in embedded rules is "a circular dependency, which CloudFormation doesn't allow" (-securitygroup.html).
  for (const g of exported) for (const direction of ["inbound", "outbound"] as const) for (const r of g[direction].filter(namesGroup)) {
    const kind = direction === "inbound" ? "Ingress" : "Egress", far = "groupId" in r.peer && r.peer.ownerId ? groupsAbroad.get(r.peer.groupId) : undefined;
    // "you must specify SourceSecurityGroupOwnerId" for a group of another account (-securitygroupingress.html). The page of -securitygroupegress has no property like it.
    if (far && direction === "outbound") { comment(`Left out: the outbound rule of ${commentText(g)} to the group ${commentText(far.group)} in ${otherAccount(t, far.peering)}. CloudFormation has no property for that group's account. Add the rule yourself.`); continue; }
    resource(unique(`${group(g)} ${kind}`), `SecurityGroup${kind}`, { GroupId: groupRef(g.id), ...rule(r, direction) }, peeringName(g, r), far?.condition);
  }

  // -- Network ACLs
  const changed = (a: NetworkAcl) => !(t.vpcs.some((v) => v.defaultNetworkAclId === a.id) && isUntouchedDefaultAcl(a));
  const entry = (a: NetworkAcl, e: NetworkAclEntry, egress: boolean) => resource(unique(`${acl(a)} ${egress ? "Out" : "In"} ${e.number}`), "NetworkAclEntry", {
    NetworkAclId: ref(acl(a)), RuleNumber: e.number, Egress: egress, Protocol: protocolNumber(e), RuleAction: e.action, CidrBlock: e.cidr,
    PortRange: e.protocol === "tcp" || e.protocol === "udp" ? { From: e.from!, To: e.to! } : undefined,
    Icmp: e.protocol === "icmp" ? { Type: e.from!, Code: e.to! } : undefined,
  });
  for (const a of t.networkAcls) {
    const isDefault = t.vpcs.some((v) => v.defaultNetworkAclId === a.id);
    if (!changed(a)) { if (a.tags.length) comment(`The tags of the default network ACL ${commentText(a)} are left out: a template can't tag it.`); continue; }
    if (isDefault) comment(`The default network ACL ${commentText(a)} has changed rules. A template can't remove the ones AWS starts it with, so this one takes its place.`);
    resource(acl(a), "NetworkAcl", { VpcId: vpcRef(a.vpcId), Tags: tagList(a.tags) });
    for (const e of a.inbound) entry(a, e, false);
    for (const e of a.outbound) entry(a, e, true);
  }
  for (const s of t.subnets) {
    const a = networkAclFor(t, s);
    if (a && changed(a)) resource(unique(`${subnet(s)} Acl`), "SubnetNetworkAclAssociation", { SubnetId: ref(subnet(s)), NetworkAclId: ref(acl(a)) });
  }

  // -- Instances, addresses and NAT gateways
  // These "depend on a VPC-gateway attachment when they have an associated public IP address": instances and Elastic IP addresses, and also routes to the
  // internet gateway. https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-dependson.html
  for (const i of t.instances) {
    const igw = gatewayForInstance(t, i);
    const eni = i.networkInterface;
    if (i.state === "stopped") comment(`${commentText(i)} is stopped in PacketWalk. A template can only launch it running.`);
    resource(instance(i), "Instance", {
      ImageId: ref(imageParameter(i.os)), InstanceType: ref("InstanceType"),
      // The subnet, groups and addresses belong to the interface when there is one (-instance.html).
      NetworkInterfaces: [{ DeviceIndex: "0", SubnetId: ref(subnet(t.subnets.find((s) => s.id === i.subnetId)!)), PrivateIpAddress: eni.privateIp, AssociatePublicIpAddress: eni.autoAssignPublicIp, GroupSet: eni.securityGroupIds.map(groupRef) }],
      Tags: tagList(i.tags),
    }, igw && attachments.get(igw.id));
  }
  for (const e of t.elasticIps) {
    const i = t.instances.find((x) => x.id === e.instanceId);
    const vpcId = vpcOfAddress(t, e);
    resource(eip(e), "EIP", { Domain: "vpc", InstanceId: i && ref(instance(i)), Tags: tagList(e.tags) }, vpcId && attachmentOf(vpcId));
  }
  for (const n of t.natGateways) {
    if (n.availabilityMode === "regional") {
      // AWS picks its addresses when AvailabilityZoneAddresses is left out (-natgateway.html). It has no Elastic IP address here to wait for the gateway, so it waits itself.
      resource(nat(n), "NatGateway", { AvailabilityMode: "regional", VpcId: vpcRef(n.vpcId), Tags: tagList(n.tags) }, attachmentOf(n.vpcId));
      continue;
    }
    const address = t.elasticIps.find((e) => e.natGatewayId === n.id);
    resource(nat(n), "NatGateway", {
      SubnetId: ref(subnet(t.subnets.find((s) => s.id === n.subnetId)!)), ConnectivityType: n.connectivityType, AllocationId: address && getAtt(eip(address), "AllocationId"), PrivateIpAddress: n.privateIp, Tags: tagList(n.tags),
    });
  }

  // -- Network Firewall
  for (const g of t.firewallRuleGroups) if (!g.rules.length && !(g.type === "STATEFUL" && g.domainList)) comment(EMPTY_GROUP_TEXT(g));
  for (const g of t.firewallRuleGroups) resource(ruleGroup(g), "AWS::NetworkFirewall::RuleGroup", {
    RuleGroupName: g.name, Type: g.type, Capacity: g.capacity,
    RuleGroup: g.type === "STATELESS" ? { RulesSource: { StatelessRulesAndCustomActions: { StatelessRules: g.rules.length ? g.rules.map((r) => ({
      Priority: r.priority, RuleDefinition: { Actions: [STATELESS_ACTIONS[r.action]], MatchAttributes: {
        Protocols: r.protocols.map((x) => PROTOCOL_NUMBERS[x]), Sources: r.sources.map((AddressDefinition) => ({ AddressDefinition })), Destinations: r.destinations.map((AddressDefinition) => ({ AddressDefinition })),
        SourcePorts: r.sourcePorts.map(portPair), DestinationPorts: r.destinationPorts.map(portPair),
      } },
    })) : NO_ITEMS } } }
      // -rulegroup-rulessourcelist.html and -rulegroup-rulevariables.html
      : g.domainList ? { RuleVariables: g.domainList.homeNet && { IPSets: { HOME_NET: { Definition: g.domainList.homeNet } } }, RulesSource: { RulesSourceList: { GeneratedRulesType: g.domainList.action, TargetTypes: g.domainList.protocols, Targets: g.domainList.domains } }, StatefulRuleOptions: { RuleOrder: g.ruleOrder } }
      : { RulesSource: { StatefulRules: g.rules.length ? g.rules.map((r) => ({
        Action: r.action, Header: { Protocol: r.protocol, Source: r.source, SourcePort: r.sourcePort, Direction: r.direction, Destination: r.destination, DestinationPort: r.destinationPort }, RuleOptions: [{ Keyword: "sid", Settings: [String(r.sid)] }],
      })) : NO_ITEMS }, StatefulRuleOptions: { RuleOrder: g.ruleOrder } },
    Tags: tagList(g.tags),
  });
  const groupArn = (id: string) => getAtt(ruleGroup(t.firewallRuleGroups.find((g) => g.id === id)!), "RuleGroupArn");
  for (const p of t.firewallPolicies) resource(firewallPolicy(p), "AWS::NetworkFirewall::FirewallPolicy", { FirewallPolicyName: p.name, FirewallPolicy: {
    PolicyVariables: p.homeNet && { RuleVariables: { HOME_NET: { Definition: p.homeNet } } },
    StatelessDefaultActions: [STATELESS_ACTIONS[p.statelessDefaultAction]], StatelessFragmentDefaultActions: [STATELESS_ACTIONS[p.statelessDefaultAction]],
    StatelessRuleGroupReferences: p.statelessGroups.map((x) => ({ ResourceArn: groupArn(x.id), Priority: x.priority })),
    StatefulEngineOptions: { RuleOrder: p.ruleOrder }, StatefulDefaultActions: p.statefulDefaultAction ? [`aws:${p.statefulDefaultAction}`] : undefined,
    StatefulRuleGroupReferences: p.statefulGroups.map((x) => ({ ResourceArn: groupArn(x.id), Priority: p.ruleOrder === "STRICT_ORDER" ? x.priority : undefined })),
  }, Tags: tagList(p.tags) });
  if (t.networkFirewalls.length) comment(FIREWALL_TEXT);
  for (const f of t.networkFirewalls) resource(firewall(f), "AWS::NetworkFirewall::Firewall", {
    FirewallName: f.name, FirewallPolicyArn: getAtt(firewallPolicy(t.firewallPolicies.find((p) => p.id === f.policyId)!), "FirewallPolicyArn"), VpcId: vpcRef(f.vpcId),
    SubnetMappings: f.interfaces.map((n) => ({ SubnetId: ref(subnet(t.subnets.find((s) => s.id === n.subnetId)!)) })),
    DeleteProtection: f.deleteProtection, SubnetChangeProtection: f.subnetChangeProtection, FirewallPolicyChangeProtection: f.policyChangeProtection, Tags: tagList(f.tags),
  });
  /**
   * EndpointIds is a list such as ["us-west-2c:vpce-111122223333", "us-west-2a:vpce-987654321098"], "not listed in any particular order" (-firewall.html). So: join it, take what comes after the zone's name, and of that what comes before the next comma.
   * Which functions can hold which: intrinsic-function-reference-split.html and -select.html in the template reference.
   */
  const endpointRef = (endpointId: string): Yaml => {
    const at = firewallEndpoint(t, endpointId)!;
    return { "Fn::Select": [0, { "Fn::Split": [",", { "Fn::Select": [1, { "Fn::Split": [`${at.subnet.az}:`, { "Fn::Join": [",", getAtt(firewall(at.firewall), "EndpointIds")] }] }] }] }] };
  };

  // -- Route tables
  const exportedTables = t.routeTables.filter((rt) => !isMain(t, rt) || rt.routes.length || rt.tags.length || rt.propagatingVgwIds?.length || t.vpcEndpoints.some((e) => e.routeTableIds.includes(rt.id)));
  for (const rt of exportedTables) {
    if (isMain(t, rt)) comment(`${commentText(rt)} is a main route table. A template can't change the one AWS makes, so this is an extra table, associated with each subnet that followed the main one.`);
    resource(table(rt), "RouteTable", { VpcId: vpcRef(rt.vpcId), Tags: tagList(rt.tags) });
    const { active, blackhole } = splitRoutes(t, rt);
    for (const r of active) {
      if (r.target.type === "local" || r.target.type === "vpc-endpoint") continue;
      const { type, id } = r.target;
      const target = type === "vpn-gateway" ? { GatewayId: ref(vpnGateway(t.vpnGateways.find((g) => g.id === id)!)) } : type === "internet-gateway" ? { GatewayId: ref(gateway(t.internetGateways.find((g) => g.id === id)!)) } : type === "vpc-peering-connection" ? { VpcPeeringConnectionId: ref(abroad.get(id)?.connection || peering(t.peeringConnections.find((p) => p.id === id)!)) } : type === "firewall-endpoint" ? { VpcEndpointId: endpointRef(id) } : type === "transit-gateway" ? { TransitGatewayId: tgwRef(id) } : { NatGatewayId: ref(nat(t.natGateways.find((n) => n.id === id)!)) };
      // "You must declare a dependency on the transit gateway attachment" (-route.html).
      const waitsFor = type === "internet-gateway" || type === "vpn-gateway" ? attachments.get(id) : type === "transit-gateway" ? tgwAttachment(attachmentBetween(t, id, rt.vpcId)!) : undefined;
      resource(unique(`${table(rt)} Route ${r.destination === "0.0.0.0/0" ? "Default" : r.destination}`), "Route", { RouteTableId: ref(table(rt)), DestinationCidrBlock: r.destination, ...target }, waitsFor, abroad.get(id)?.condition || (type === "transit-gateway" ? acceptance.get(attachmentBetween(t, id, rt.vpcId)!.id)?.condition : undefined));
    }
    for (const r of blackhole) comment(blackholeText(t, r));
  }
  // "You must explicitly declare a dependency on the VPN gateway attachment" (-vpngatewayroutepropagation.html).
  for (const g of t.vpnGateways) {
    const into = exportedTables.filter((rt) => rt.propagatingVgwIds?.includes(g.id));
    if (into.length) resource(unique(`${vpnGateway(g)} Propagation`), "VPNGatewayRoutePropagation", { VpnGatewayId: ref(vpnGateway(g)), RouteTableIds: into.map((rt) => ref(table(rt))) }, dxAssociations.has(g.id) ? [attachments.get(g.id)!, dxAssociations.get(g.id)!] : attachments.get(g.id));
  }
  for (const s of t.subnets) {
    const used = routeTableFor(t, s)?.table;
    if (used && exportedTables.includes(used)) resource(unique(`${subnet(s)} RouteTable`), "SubnetRouteTableAssociation", { SubnetId: ref(subnet(s)), RouteTableId: ref(table(used)) });
  }
  // Only a gateway "attached to your VPC" can have one (API_AssociateRouteTable.html), so it waits for the attachment.
  for (const g of t.internetGateways) {
    const used = gatewayTableOf(t, g);
    if (used) resource(unique(`${gateway(g)} RouteTable`), "GatewayRouteTableAssociation", { GatewayId: ref(gateway(g)), RouteTableId: ref(table(used)) }, attachments.get(g.id));
  }

  // -- Endpoints and buckets. AWS adds the endpoint's routes itself.
  for (const e of gatewayEndpoints(t)) resource(endpoint(e), "VPCEndpoint", {
    VpcEndpointType: "Gateway", VpcId: vpcRef(e.vpcId), ServiceName: serviceOf(e.service).serviceName, RouteTableIds: e.routeTableIds.map((id) => ref(table(t.routeTables.find((r) => r.id === id)!))),
    PolicyDocument: e.policy && (policyDocument(e.policy) as unknown as Yaml), Tags: tagList(e.tags),
  });
  if (interfaceEndpoints(t).length) comment(ENDPOINT_ADDRESS_TEXT);
  for (const e of interfaceEndpoints(t)) {
    const dns = endpointDns(t, e);
    if (dns.dropped) comment(ENDPOINT_DNS_TEXT(e));
    resource(endpoint(e), "VPCEndpoint", {
      VpcEndpointType: "Interface", VpcId: vpcRef(e.vpcId), ServiceName: serviceOf(e.service).serviceName, SubnetIds: e.interfaces.map((n) => ref(subnet(t.subnets.find((s) => s.id === n.subnetId)!))), SecurityGroupIds: e.securityGroupIds.map(groupRef),
      PrivateDnsEnabled: dns.enabled, DnsOptions: dns.onlyInbound === undefined ? undefined : { PrivateDnsOnlyForInboundResolverEndpoint: dns.onlyInbound ? "OnlyInboundResolver" : "AllResolvers" }, PolicyDocument: e.policy && (policyDocument(e.policy) as unknown as Yaml), Tags: tagList(e.tags),
      // AWS checks that the gateway endpoint is there first (privatelink-interface-endpoints.html, S3 user guide).
    }, dns.onlyInbound ? gatewayEndpoints(t).filter((g) => g.vpcId === e.vpcId && g.service === e.service).map((g) => endpoint(g)) : undefined);
  }
  for (const e of t.resolverEndpoints) resource(resolver(e), "AWS::Route53Resolver::ResolverEndpoint", {
    Direction: e.direction, Name: e.name, SecurityGroupIds: e.securityGroupIds.map(groupRef), IpAddresses: e.interfaces.map((n) => ({ SubnetId: ref(subnet(t.subnets.find((s) => s.id === n.subnetId)!)), Ip: n.privateIp })), Tags: tagList(e.tags),
  });
  const rules = exportedRules(t);
  for (const r of t.resolverRules) if (!rules.includes(r)) comment(LONE_RULE_TEXT(r));
  for (const r of rules) {
    const from = t.resolverEndpoints.find((e) => e.id === r.resolverEndpointId);
    resource(resolverRule(r), "AWS::Route53Resolver::ResolverRule", { RuleType: r.type, DomainName: r.domain, Name: r.name, ResolverEndpointId: from && getAtt(resolver(from), "ResolverEndpointId"), TargetIps: r.targets.map((x) => ({ Ip: x.ip, Port: String(x.port) })), Tags: tagList(r.tags) });
    // The attribute ResolverRuleId "isn't applicable" to a system rule (-resolverrule.html), which leaves `Ref`.
    for (const v of vpcsOfRule(t, r)) resource(unique(`${resolverRule(r)} ${vpc(v)}`), "AWS::Route53Resolver::ResolverRuleAssociation", { ResolverRuleId: r.type === "SYSTEM" ? ref(resolverRule(r)) : getAtt(resolverRule(r), "ResolverRuleId"), VPCId: ref(vpc(v)) });
  }
  // -- Load balancing
  for (const g of t.targetGroups) if (!exportedTargetGroups(t).includes(g)) comment(LONE_GROUP_TEXT(g));
  for (const g of exportedTargetGroups(t)) {
    const targets = exportedTargets(t, g), h = g.healthCheck;
    if (targets.length < g.targets.length) comment(GONE_TARGETS_TEXT(g, g.targets.length - targets.length));
    resource(targetGroup(g), "AWS::ElasticLoadBalancingV2::TargetGroup", {
      Name: g.name, VpcId: vpcRef(g.vpcId), TargetType: g.targetType, Protocol: g.protocol, Port: g.port,
      HealthCheckProtocol: h.protocol ?? "HTTP", HealthCheckPath: h.protocol === "TCP" ? undefined : h.path, HealthCheckPort: h.port === undefined ? "traffic-port" : String(h.port), HealthCheckIntervalSeconds: h.interval, HealthCheckTimeoutSeconds: h.timeout, HealthyThresholdCount: h.healthyThreshold, UnhealthyThresholdCount: h.unhealthyThreshold, Matcher: h.protocol === "TCP" ? undefined : { HttpCode: h.matcher },
      TargetGroupAttributes: groupAttributes(g),
      Targets: targets.map((x) => ({ Id: g.targetType === "ip" ? x.id : ref(instance(t.instances.find((i) => i.id === x.id)!)), Port: x.port, AvailabilityZone: targetZoneValue(t, g, x) })), Tags: tagList(g.tags),
    });
  }
  const addresses = (l: LoadBalancer) => { const list = subnetMappings(t, l); const at = (id: string) => ref(subnet(t.subnets.find((s) => s.id === id)!)); return list ? { SubnetMappings: list.map((m) => ({ SubnetId: at(m.subnetId), AllocationId: m.elasticIp && getAtt(eip(m.elasticIp), "AllocationId"), PrivateIPv4Address: m.privateIp })) } : { Subnets: l.interfaces.map((n) => at(n.subnetId)) }; };
  const action = (a: ListenerAction): Yaml => (a.type === "forward" ? { Type: "forward", TargetGroupArn: ref(targetGroup(t.targetGroups.find((g) => g.id === a.targetGroupId)!)) } : { Type: "fixed-response", FixedResponseConfig: { StatusCode: a.statusCode, ContentType: a.contentType, MessageBody: a.messageBody || undefined } });
  if (t.loadBalancers.length) comment(balancerText(t));
  for (const l of t.loadBalancers) {
    // "Elastic Load Balancing load balancers" wait for the gateway attachment too (aws-attribute-dependson.html, as above).
    resource(balancer(l), "AWS::ElasticLoadBalancingV2::LoadBalancer", { Name: l.name, Type: l.type, Scheme: l.scheme, ...addresses(l), SecurityGroups: l.securityGroupIds.length ? l.securityGroupIds.map(groupRef) : undefined, LoadBalancerAttributes: l.crossZone ? [{ Key: "load_balancing.cross_zone.enabled", Value: "true" }] : undefined, Tags: tagList(l.tags) }, l.scheme === "internet-facing" ? attachmentOf(l.vpcId) : undefined);
    for (const x of l.listeners) {
      const at = listener({ id: x.id, tags: [{ key: "Name", value: `${l.name} ${x.port}` }] });
      resource(at, "AWS::ElasticLoadBalancingV2::Listener", { LoadBalancerArn: ref(balancer(l)), Port: x.port, Protocol: x.protocol, DefaultActions: [action(x.defaultAction)] });
      for (const r of x.rules) resource(unique(`${at} Rule ${r.priority}`), "AWS::ElasticLoadBalancingV2::ListenerRule", {
        ListenerArn: ref(at), Priority: r.priority, Actions: [action(r.action)],
        Conditions: [...(r.hosts.length ? [{ Field: "host-header", HostHeaderConfig: { Values: r.hosts } }] : []), ...(r.paths.length ? [{ Field: "path-pattern", PathPatternConfig: { Values: r.paths } }] : []), ...(r.headers ?? []).map((h) => ({ Field: "http-header", HttpHeaderConfig: { HttpHeaderName: h.name, Values: h.values } }))],
      });
    }
  }
  // -- AWS WAF
  wafResources(t, "regional", resource, webAcl, ipSet);
  for (const l of t.loadBalancers) {
    const a = t.webAcls.find((x) => x.id === l.webAclId);
    // `Ref` gives a load balancer's ARN (aws-resource-elasticloadbalancingv2-loadbalancer.html).
    if (a) resource(unique(`${balancer(l)} WebAcl`), "AWS::WAFv2::WebACLAssociation", { ResourceArn: ref(balancer(l)), WebACLArn: getAtt(webAcl(a), "Arn") });
  }
  if (t.buckets.length) comment(BUCKET_TEXT);
  for (const b of t.buckets) resource(bucket(b), "AWS::S3::Bucket", { BucketName: b.id, Tags: tagList(b.tags) });
  for (const b of t.buckets) if (b.objects?.length) comment(OBJECTS_TEXT(b, b.objects.length));

  // -- CloudFront. It belongs to no Region, so a stack in any Region can make it.
  if (t.distributions.length) comment(DISTRIBUTION_TEXT);
  if ([...t.webAcls, ...t.ipSets].some((x) => scopeOf(x) === "cloudfront")) comment(EDGE_TEXT(aclParameters.size));
  const controls = new Map<string, string>();
  for (const d of t.distributions) for (const o of d.origins) if (o.type === "bucket" && o.accessControl) {
    const id = unique(`${distribution(d)} AccessControl`);
    controls.set(`${d.id} ${o.id}`, id);
    // The name has to be unique in the account, hence the distribution's id.
    resource(id, "AWS::CloudFront::OriginAccessControl", { OriginAccessControlConfig: { Name: `packetwalk-${d.id}-${controls.size}`, OriginAccessControlOriginType: "s3", SigningBehavior: "always", SigningProtocol: "sigv4" } });
  }
  const origin = (d: Distribution, o: DistributionOrigin): Yaml => {
    const l = originBalancer(t, o), b = originBucket(t, o);
    const control = controls.get(`${d.id} ${o.id}`);
    if (!l && !b) comment(GONE_ORIGIN_TEXT(d, o.domainName));
    return { Id: o.id, DomainName: l ? getAtt(balancer(l), "DNSName") : b ? getAtt(bucket(b), "RegionalDomainName") : o.domainName, OriginPath: o.path, OriginCustomHeaders: o.type === "load-balancer" ? o.customHeaders?.map((h) => ({ HeaderName: h.name, HeaderValue: h.value })) : undefined, OriginAccessControlId: control && getAtt(control, "Id"),
      ...(o.type === "bucket" ? { S3OriginConfig: { OriginAccessIdentity: "" } } : { CustomOriginConfig: { OriginProtocolPolicy: o.protocol, HTTPPort: o.httpPort, HTTPSPort: o.httpsPort, OriginSSLProtocols: ["TLSv1.2"] } }) };
  };
  const behavior = (b: CacheBehavior) => ({ TargetOriginId: b.originId, ViewerProtocolPolicy: b.viewerProtocol, AllowedMethods: allowedMethods(b), CachePolicyId: CLOUDFRONT_POLICIES.CachingDisabled, OriginRequestPolicyId: b.originRequestPolicy && CLOUDFRONT_POLICIES[b.originRequestPolicy] });
  for (const d of t.distributions) resource(distribution(d), "AWS::CloudFront::Distribution", {
    DistributionConfig: { Enabled: d.enabled, Comment: d.comment, DefaultRootObject: d.defaultRootObject, Origins: d.origins.map((o) => origin(d, o)), DefaultCacheBehavior: behavior(d.defaultBehavior), CacheBehaviors: d.behaviors.map((b) => ({ PathPattern: b.pathPattern, ...behavior(b) })), WebACLId: d.webAclId && ref(aclParameters.get(d.webAclId)!.name) }, Tags: tagList(d.tags),
  });
  for (const b of t.buckets) {
    const readers = readersOf(t, b), gone = (b.readableBy?.length ?? 0) - readers.length;
    if (gone) comment(goneReaderText(b, gone));
    const policy = bucketPolicyFor({ id: b.id, readableBy: readers }, (id) => `arn:aws:cloudfront::\${AWS::AccountId}:distribution/\${${distribution(t.distributions.find((d) => d.id === id)!)}}`);
    if (policy) resource(unique(`${bucket(b)} Policy`), "AWS::S3::BucketPolicy", { Bucket: ref(bucket(b)), PolicyDocument: { ...policy, Statement: policy.Statement.map((s) => ({ ...s, Condition: { StringEquals: { "AWS:SourceArn": { "Fn::Sub": s.Condition.StringEquals["AWS:SourceArn"] } } } })) } });
  }

  // -- IAM. The account number in an ARN becomes that of the account it's deployed in. "${!Literal}" is written for a "${Literal}" of the policy's own: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/intrinsic-function-reference-sub.html
  const organization = exportedOrganization(t), members = organization ? memberAccounts(organization) : [];
  const [unit, account, scp] = ["Ou", "Account", "Scp"].map(names);
  const numbers: [id: string, logicalId: string][] = [[currentAccountId(t), "AWS::AccountId"], ...members.map((a): [string, string] => [a.id, account(named(a))])];
  const own = (document: unknown) => mapTexts(document, (s) => (numbers.some(([id]) => s.includes(id)) ? { "Fn::Sub": numbers.reduce((text, [id, name]) => text.replaceAll(id, `\${${name}}`), s.replaceAll("${", "${!")) } : s)) as Yaml;
  let organizationRoot = "";
  if (organization) {
    // The organization has `RootId`, and Ref gives the ID of an OU, account or policy: the pages of AWS::Organizations::Organization, ::OrganizationalUnit, ::Account and ::Policy under https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/
    const root = organizationRoot = unique("Organization");
    const target = (id: string): Yaml => { const u = organization.units.find((x) => x.id === id), a = organization.accounts.find((x) => x.id === id); return u ? ref(unit(named(u))) : !a ? getAtt(root, "RootId") : a.id === ACCOUNT_ID ? ref("AWS::AccountId") : ref(account(named(a))); };
    organizationNotes(organization).forEach(comment);
    // An OU that still has accounts in it can't be deleted, and accounts are retained by default ("The default DeletionPolicy for resource AWS::Organizations::Account is Retain").
    resource(root, "AWS::Organizations::Organization", { FeatureSet: "ALL" }, undefined, undefined, "Retain");
    for (const u of organization.units) resource(unit(named(u)), "AWS::Organizations::OrganizationalUnit", { Name: u.name, ParentId: target(u.parentId) }, undefined, undefined, "Retain");
    // "If you include multiple accounts in a single template, you must use the DependsOn attribute on each account resource type so that the accounts are created sequentially."
    members.forEach((a, i) => resource(account(named(a)), "AWS::Organizations::Account", { AccountName: a.name, Email: a.email, ParentIds: [target(a.parentId)], RoleName: memberRoleName(t, a) }, i ? account(named(members[i - 1])) : undefined, undefined, "Retain"));
    for (const p of organization.policies) resource(scp(named(p)), "AWS::Organizations::Policy", { Name: p.name, Description: p.description, Type: "SERVICE_CONTROL_POLICY", Content: own(JSON.parse(p.document)), TargetIds: scpTargets(organization, p.id).map(target) }, root);
  }
  // -- Resource shares. A template can't enable sharing with the organization ("You must enable sharing with AWS Organizations by using the AWS RAM console or the enable-sharing-with-aws-organization AWS CLI command": getting-started-sharing.html), so they wait for a word that it's done.
  const shareName = names("ResourceShare"), shares = exportedShares(t), sharing = shares.length ? { name: unique("OrganizationSharingEnabled"), condition: unique("Has Organization Sharing") } : undefined;
  const sharedWith = new Map(organization ? [] : shares.flatMap((s) => s.principals).map((p) => [p.id, { p, name: "" }]));
  for (const x of sharedWith.values()) x.name = unique(`Share With ${x.p.name}`);
  if (sharing) comment(`Resource shares: enable sharing with AWS Organizations first, in the management account (aws ram enable-sharing-with-aws-organization). Then deploy with ${sharing.name}=yes.`);
  for (const id of new Set(shares.flatMap((s) => s.share.transitGatewayIds))) { const g = tgw(t.transitGateways.find((x) => x.id === id)!); outputs[unique(`${g} Id`)] = { Description: "The transit gateway, for the templates of the accounts it's shared with", Value: ref(g) }; }
  for (const { share, principals, gone } of shares) {
    if (gone.length) comment(goneText(share, gone));
    resource(shareName(share), "AWS::RAM::ResourceShare", {
      Name: share.name, AllowExternalPrincipals: false, ResourceArns: share.transitGatewayIds.map((id) => ({ "Fn::Sub": `arn:aws:ec2:\${AWS::Region}:\${AWS::AccountId}:transit-gateway/\${${tgw(t.transitGateways.find((g) => g.id === id)!)}}` })),
      Principals: principals.map((p): Yaml => (sharedWith.has(p.id) ? ref(sharedWith.get(p.id)!.name) : p.kind === "account" ? ref(account(named(p))) : getAtt(p.kind === "ou" ? unit(named(p)) : organizationRoot, "Arn"))), Tags: tagList(share.tags),
    }, undefined, sharing!.condition);
  }
  const [iamPolicy, iamUser, iamRole] = ["Policy", "User", "Role"].map(names);
  if (policiesNameIds(t)) comment(POLICY_IDS_TEXT);
  for (const p of t.iamPolicies) {
    if (p.versions.length > 1) comment(POLICY_VERSIONS_TEXT(p));
    if (p.tags.length) comment(POLICY_TAGS_TEXT(p));
    resource(iamPolicy(p), "AWS::IAM::ManagedPolicy", { ManagedPolicyName: p.name, Description: p.description, PolicyDocument: own(defaultDocument(p)) });
  }
  const attached = (arns: string[]) => arns.map((arn) => { const p = t.iamPolicies.find((x) => arnOfPolicy(x) === arn); return p ? ref(iamPolicy(p)) : arn; });
  for (const u of t.iamUsers) resource(iamUser(u), "AWS::IAM::User", { UserName: u.name, ManagedPolicyArns: attached(u.policyArns), Tags: tagList(u.tags) });
  for (const r of t.iamRoles) {
    const { document, notes } = exportedTrust(t, r, (x) => getAtt(isRole(x) ? iamRole(x) : iamUser(x), "Arn"));
    notes.forEach(comment);
    resource(iamRole(r), "AWS::IAM::Role", { RoleName: r.name, Description: r.description, AssumeRolePolicyDocument: own(document), ManagedPolicyArns: attached(r.policyArns), Tags: tagList(r.tags) });
  }

  // -- CodeCommit and CodePipeline. A repository's `Name` is an attribute (its page), because `Ref` gives its ID.
  const [repository, pipeline] = ["Repository", "Pipeline"].map(names);
  for (const r of t.repositories) {
    repositoryNotes(r).forEach(comment);
    resource(repository(r), "AWS::CodeCommit::Repository", { RepositoryName: r.name, RepositoryDescription: r.description, Tags: tagList(r.tags) });
  }
  pipelineNotes(t).forEach(comment);
  const roleRef = (arn: string): Yaml => getAtt(iamRole(t.iamRoles.find((r) => arnOfIdentity(r) === arn)!), "Arn");
  const configured = (key: string, value: string): Yaml => { const r = key === "RepositoryName" && t.repositories.find((x) => x.name === value); return r ? getAtt(repository(r), "Name") : key === "RoleArn" ? roleRef(value) : value; };
  for (const p of exportedPipelines(t)) resource(pipeline(p), "AWS::CodePipeline::Pipeline", {
    Name: p.name, RoleArn: roleRef(p.roleArn), ArtifactStore: { Type: "S3", Location: t.buckets.some((b) => b.id === p.artifactBucket) ? ref(bucket(t.buckets.find((b) => b.id === p.artifactBucket)!)) : p.artifactBucket! },
    Stages: p.stages.map((s) => ({ Name: s.name, Actions: s.actions.map(writtenAction).map((a) => ({
      Name: a.name, ActionTypeId: { Category: a.category, Owner: "AWS", Provider: a.provider, Version: "1" }, RunOrder: a.runOrder, Configuration: a.configuration.length ? Object.fromEntries(a.configuration.map(([k, v]) => [k, configured(k, v)])) : undefined,
      InputArtifacts: a.inputs.length ? a.inputs.map((x) => ({ Name: x })) : undefined, OutputArtifacts: a.outputs.length ? a.outputs.map((x) => ({ Name: x })) : undefined,
    })) })), Tags: tagList(p.tags),
  });

  const parameters: { [key: string]: Yaml } = {};
  if (t.instances.length) {
    parameters.InstanceType = { Type: "String", Default: INSTANCE_TYPE };
    // The newest image's id, looked up at deployment: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/systems-manager-parameter-types.html
    for (const os of Object.keys(IMAGE_PARAMETERS) as OperatingSystem[]) if (t.instances.some((i) => i.os === os)) parameters[imageParameter(os)] = { Type: "AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>", Default: IMAGE_PARAMETERS[os] };
  }
  for (const { name, service } of listParameters.values()) parameters[name] = { Type: "String", Description: `The ID of AWS's own prefix list ${service.serviceName}. To find it: aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=${service.serviceName}` };
  for (const { name, acl: a } of aclParameters.values()) parameters[name] = { Type: "String", Description: `The ARN of the web ACL ${a.name}, from the outputs of the stack made with ${EDGE_FILE}` };
  // Empty the first time: "Has..." below leaves out what needs it.
  for (const { name, resource: r, what, type } of givenAttachments.values()) parameters[name] = { Type: "String", Default: "", Description: `The ID of the transit gateway attachment of ${shownName(r) || what}, once it's there. To find it: aws ec2 describe-transit-gateway-attachments --filters Name=resource-type,Values=${type}` };
  for (const { p, asks, account: number, vpc: far, role, connection } of abroad.values()) {
    const who = otherAccount(t, p);
    parameters[number] = { Type: "String", AllowedPattern: "[0-9]{12}", Description: `The number of the account that is ${who} in PacketWalk` };
    if (asks) {
      parameters[far] = { Type: "String", Description: `The ID of the VPC to peer with, from the outputs of the stack in that account (${otherVpc(p, asks)} in PacketWalk)` };
      parameters[role] = { Type: "String", Description: "The ARN of the role that accepts the connection, from the same outputs" };
    } else parameters[connection] = { Type: "String", Default: "", Description: "The ID of the peering connection, once it's there, from the outputs of the stack in that account" };
  }
  for (const f of groupsAbroad.values()) parameters[f.name] = { Type: "String", Default: "", Description: `The ID of the security group ${shownName(f.group)} in ${otherAccount(t, f.peering)}, once it and the peering connection are there` };
  for (const [id, name] of gatewaysAbroad) parameters[name] = { Type: "String", Description: `The ID of the transit gateway that the other account shares (${id} in PacketWalk)` };
  for (const { name } of acceptance.values()) parameters[name] = { Type: "String", Default: "", Description: "yes, once the owner of the transit gateway has accepted the attachment" };
  if (sharing) parameters[sharing.name] = { Type: "String", Default: "", Description: "yes, once sharing with AWS Organizations is enabled in AWS RAM" };
  for (const { p, name } of sharedWith.values()) parameters[name] = { Type: "String", Description: principalText(p) };
  const conditions: { [key: string]: Yaml } = Object.fromEntries([...givenAttachments.values(), ...acceptance.values(), ...(sharing ? [sharing] : []), ...[...abroad.values()].filter((x) => x.connection).map((x) => ({ name: x.connection, condition: x.condition })), ...groupsAbroad.values()].map(({ name, condition: has }) => [has, { "Fn::Not": [{ "Fn::Equals": [ref(name), ""] }] }]));
  const given = [...[...gatewaysAbroad.values()].map((name) => `${name}=<tgw-...>`), ...[...sharedWith.values()].map(({ p, name }) => `${name}=<${p.kind === "account" ? "account number" : "arn:aws:organizations::..."}>`), ...[...listParameters.values()].map((p) => `${p.name}=<pl-...>`), ...[...aclParameters.values()].map((p) => `${p.name}=<arn:aws:wafv2:...>`), ...[...abroad.values()].flatMap((x) => [`${x.account}=<account number>`, ...(x.asks ? [`${x.vpc}=<vpc-...>`, `${x.role}=<arn:aws:iam::...>`] : [])])];
  const hasResources = lines.some((l) => !l.startsWith("  #"));
  return [
    "# Generated by PacketWalk. Deploy with:",
    `#   aws cloudformation deploy --region ${REGION.code} --stack-name packetwalk --template-file main.yaml${given.length ? ` --parameter-overrides ${given.join(" ")}` : ""}${t.iamPolicies.length + t.iamUsers.length + t.iamRoles.length ? " --capabilities CAPABILITY_NAMED_IAM" : [...abroad.values()].some((x) => !x.asks) ? " --capabilities CAPABILITY_IAM" : ""}`,
    // "If you have IAM resources with custom names, you must specify CAPABILITY_NAMED_IAM": https://docs.aws.amazon.com/cli/latest/reference/cloudformation/deploy.html
    // The only valid value: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/format-version-structure.html
    'AWSTemplateFormatVersion: "2010-09-09"',
    "Description: A network built in PacketWalk",
    ...(Object.keys(parameters).length ? ["Parameters:", ...toYaml(parameters, 2)] : []),
    ...(Object.keys(conditions).length ? ["Conditions:", ...toYaml(conditions, 2)] : []),
    ...(hasResources ? ["Resources:", ...lines] : ["Resources: {}"]),
    ...(Object.keys(outputs).length ? ["Outputs:", ...toYaml(outputs, 2)] : []),
    "",
  ].join("\n");
}
