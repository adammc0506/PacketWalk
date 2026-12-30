// The network as Terraform, for the hashicorp/aws provider. Argument names and rules come from each resource's page under
// https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/ (vpc, vpc_ipv4_cidr_block_association, subnet, internet_gateway, eip, nat_gateway,
// route_table, default_route_table, route, route_table_association, security_group, default_security_group, vpc_security_group_ingress_rule and _egress_rule, network_acl,
// default_network_acl, ec2_managed_prefix_list, vpc_dhcp_options, vpc_dhcp_options_association, vpc_peering_connection, ec2_transit_gateway, ec2_transit_gateway_vpc_attachment,
// ec2_transit_gateway_route_table, _route_table_association, _route_table_propagation and _route, route53_zone, route53_record, vpc_endpoint, route53_resolver_endpoint, route53_resolver_rule, route53_resolver_rule_association, lb, lb_target_group, lb_target_group_attachment, lb_listener, lb_listener_rule, wafv2_ip_set, wafv2_web_acl, wafv2_web_acl_association, s3_bucket, s3_bucket_policy, cloudfront_distribution, cloudfront_origin_access_control, networkfirewall_rule_group, networkfirewall_firewall_policy, networkfirewall_firewall, customer_gateway, vpn_gateway, vpn_connection, vpn_connection_route, vpn_gateway_route_propagation, dx_connection, dx_gateway, dx_gateway_association, dx_private_virtual_interface, instance and ec2_instance_state), and the data source ec2_managed_prefix_list.
// And ec2_transit_gateway_vpc_attachment_accepter, ram_resource_share, ram_resource_association, ram_principal_association and ram_sharing_with_organization, and vpc_peering_connection_accepter, organizations_organization, _organizational_unit, _account, _policy and _policy_attachment.
// And codecommit_repository and codepipeline: see pipelineTemplates.ts.
// And iam_policy, iam_user, iam_role, iam_user_policy_attachment and iam_role_policy_attachment, with the data source caller_identity.
import { cidrCovers } from "./cidr";
import { POLICY_VERSIONS_TEXT, POLICY_IDS_TEXT, defaultDocument, policiesNameIds, mapTexts, inThisAccount, exportedTrust, SITE_TEXT, DX_TEXT, EMPTY_GROUP_TEXT, FIREWALL_TEXT, PROTOCOL_NUMBERS, STATELESS_ACTIONS, OBJECTS_TEXT, readersOf, goneReaderText, GONE_ORIGIN_TEXT, DISTRIBUTION_TEXT, CLOUDFRONT_POLICIES, balancerText, subnetMappings, vpcOfAddress, exportedTargetGroups, exportedTargets, wafMetric, GONE_TARGETS_TEXT, LONE_GROUP_TEXT, targetZoneValue, BUCKET_TEXT, ENDPOINT_ADDRESS_TEXT, ENDPOINT_DNS_TEXT, endpointDns, exportedRules, LONE_RULE_TEXT, managedListsUsed, blackholeText, blocksBefore, commentText, dnsAttributes, exportedPeerings, gatewayForInstance, goneAttachmentText, HOSTNAMES_TEXT, IMAGE_PARAMETERS, INSTANCE_TYPE, LONE_ZONE_TEXT, isUntouchedDefaultAcl, isUntouchedDefaultGroup, liveRules, namesById, nameWords, peeringForRule, splitRoutes, staleCount, staleText, TGW_DEFAULTS_TEXT, uniqueNames } from "./exportCommon";
import { bucketPolicyFor, originBalancer, originBucket } from "./cloudfront";
import { allowedMethods } from "./edge";
import { peeringDns } from "./dns";
import { acceptsItself, attachedAbroad, attachedFromAbroad, attachedFromAbroadText, attachesAbroadText, exportedShares, goneText, inAccountName, principalText, asksPeering, exportedOrganization, FAILED_PEERING_TEXT, foreignGroups, isAbroad, memberAccounts, memberRoleName, named, organizationNotes, otherAccount, otherVpc, scpTargets } from "./exportCommon";
import { vpcsOfZone } from "./hostedZones";
import { vpcsOfRule } from "./resolver";
import { firewallEndpoint } from "./networkFirewall";
import { portBounds } from "./firewallInspection";
import { ACCOUNT_ID, accountLabel, currentAccountId, ownerOf } from "./accounts";
import { arnOfIdentity, arnOfPolicy, isRole } from "./iam";
import { exportedPipelines, pipelineNotes, repositoryNotes, withArtifacts, writtenAction } from "./pipelineTemplates";
import { gatewayOf } from "./internetGateways";
import { gatewayTableOf, isMain } from "./routes";
import { isDefaultGroup } from "./securityGroups";
import { isAwsManagedList, serviceOf } from "./services";
import { policyDocument } from "./vpcEndpoints";
import { anyAttachment, attachmentBetween, connectionOf, everyAttachment, isDxAttachment, isVpnAttachment } from "./transitGateways";
import { vpnAttachmentOf } from "./vpn";
import { CLOUDFRONT_WAF_REGION, scopeOf } from "./waf";
import { gatewayEndpoints, interfaceEndpoints, REGION, type AnyTgwAttachment, type AwsTopology, type CacheBehavior, type Direction, type ListenerAction, type NetworkAcl, type NetworkAclEntry, type Resource, type Route, type SecurityGroup, type SecurityGroupRule, type Tag, type WafAction, type WafScope, type WafStatement } from "./topology";

/** `${` and `%{` start a template in a quoted string; doubling the first character writes them as they are: https://developer.hashicorp.com/terraform/language/expressions/strings */
const str = (s: string): string => JSON.stringify(s).replace(/([$%])\{/g, "$1$1{");
const refs = (list: string[]): string => `[${list.join(", ")}]`;

/** An argument, a nested block, or a comment. An argument without a value is left out. */
type Item = [name: string, value: string | number | boolean | undefined] | { block: string; items: Item[] } | { comment: string };

/** Lines up the `=` signs of neighbouring arguments, as `terraform fmt` does. */
function hcl(items: Item[], indent: number): string[] {
  const pad = " ".repeat(indent);
  const shown = items.filter((i) => !Array.isArray(i) || (i[1] !== undefined && i[1] !== ""));
  const multiline = (i: Item) => !Array.isArray(i) || String(i[1]).includes("\n");
  return shown.flatMap((item, at) => {
    if ("comment" in item) return [`${pad}# ${item.comment}`];
    if ("block" in item && !item.items.length) return [`${pad}${item.block} {}`];
    if ("block" in item) return [...(at ? [""] : []), `${pad}${item.block} {`, ...hcl(item.items, indent + 2), `${pad}}`];
    let from = at, to = at;
    while (from > 0 && !multiline(item) && !multiline(shown[from - 1])) from--;
    while (to < shown.length - 1 && !multiline(item) && !multiline(shown[to + 1])) to++;
    const width = Math.max(...shown.slice(from, to + 1).map((i) => (i as [string, unknown])[0].length));
    return [`${pad}${item[0].padEnd(width)} = ${String(item[1]).replace(/\n/g, `\n${pad}`)}`];
  });
}

/** Keys are always quoted: a tag can be called anything, such as `for`. */
const tagsOf = (tags: Tag[]): Item => ["tags", tags.length ? `{\n${tags.map((g) => `  ${str(g.key)} = ${str(g.value)}`).join("\n")}\n}` : undefined];

/** Letters, digits, underscores and hyphens, not starting with a digit: https://developer.hashicorp.com/terraform/language/syntax/configuration */
const identifier = (wish: string): string => { const name = wish.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""); return /^[a-z]/.test(name) ? name : `r_${name}`; };

/** The same as `allOf` in cloudformation.ts, as nested blocks. */
function wafStatement(statements: WafStatement[], arnOf: (ipSetId: string) => string): Item {
  const statement = (block: string, items: Item[]): Item => ({ block: "statement", items: [{ block, items }] });
  const one = (s: WafStatement): Item => {
    if (s.type === "ip-set") return statement("ip_set_reference_statement", [["arn", arnOf(s.ipSetId)]]);
    const c = s.component;
    const field: Item = { block: { "uri-path": "uri_path", "query-string": "query_string", "all-query-arguments": "all_query_arguments", method: "method", body: "body", "single-header": "single_header", "single-query-argument": "single_query_argument" }[c.type],
      // The provider wants a header's name in lower case (wafv2_web_acl page).
      items: "name" in c ? [["name", str(c.name.toLowerCase())]] : c.type === "body" ? [["oversize_handling", str("CONTINUE")]] : [] };
    const inspect: Item[] = [{ block: "field_to_match", items: [field] }, ...(s.transformations.length ? s.transformations : ["NONE"]).map((type, priority): Item => ({ block: "text_transformation", items: [["priority", priority], ["type", str(type)]] }))];
    return s.type === "string" ? statement("byte_match_statement", [["positional_constraint", str(s.match)], ["search_string", str(s.search)], ...inspect]) : s.type === "sql-injection" ? statement("sqli_match_statement", [["sensitivity_level", str("LOW")], ...inspect]) : statement("xss_match_statement", inspect);
  };
  const all = statements.map((s) => (s.negated ? statement("not_statement", [one(s)]) : one(s)));
  return all.length > 1 ? statement("and_statement", all) : all[0];
}

export function toTerraform(network: AwsTopology): string {
  const topology = withArtifacts(network);
  const t: AwsTopology = { ...topology, securityGroups: topology.securityGroups.map((g) => liveRules(topology, g)) };
  // An identifier has to be unique for its resource type only.
  const names = (type: string, fallback: string) => { const name = namesById(uniqueNames(identifier), (r: Resource) => nameWords(r).replace(/[^A-Za-z0-9]+/g, " ").trim() || fallback); return (r: Resource) => `${type}.${name(r)}`; };
  const vpc = names("aws_vpc", "vpc"), subnet = names("aws_subnet", "subnet"), gateway = names("aws_internet_gateway", "igw"), eip = names("aws_eip", "eip"), nat = names("aws_nat_gateway", "nat"),
    list = names("aws_ec2_managed_prefix_list", "list"), dhcp = names("aws_vpc_dhcp_options", "dhcp"), zone = names("aws_route53_zone", "zone"), instance = names("aws_instance", "instance"), peering = names("aws_vpc_peering_connection", "peering"),
    tgw = names("aws_ec2_transit_gateway", "tgw"), tgwAttachment = names("aws_ec2_transit_gateway_vpc_attachment", "attachment"), tgwTable = names("aws_ec2_transit_gateway_route_table", "tgw_rtb"),
    table = names("aws_route_table", "rtb"), mainTable = names("aws_default_route_table", "main"), group = names("aws_security_group", "group"), defaultGroup = names("aws_default_security_group", "default"),
    endpoint = names("aws_vpc_endpoint", "endpoint"), bucket = names("aws_s3_bucket", "bucket"), resolver = names("aws_route53_resolver_endpoint", "resolver"), rule = names("aws_route53_resolver_rule", "rule"),
    balancer = names("aws_lb", "lb"), targetGroup = names("aws_lb_target_group", "targets"), listener = names("aws_lb_listener", "listener"), webAcl = names("aws_wafv2_web_acl", "web_acl"), ipSet = names("aws_wafv2_ip_set", "ip_set"), distribution = names("aws_cloudfront_distribution", "distribution"),
    ruleGroup = names("aws_networkfirewall_rule_group", "rule_group"), firewallPolicy = names("aws_networkfirewall_firewall_policy", "policy"), firewall = names("aws_networkfirewall_firewall", "firewall"),
    customerGateway = names("aws_customer_gateway", "cgw"), vpnGateway = names("aws_vpn_gateway", "vgw"), vpnConnection = names("aws_vpn_connection", "vpn"), dxConnection = names("aws_dx_connection", "connection"), dxGateway = names("aws_dx_gateway", "dx_gateway"), dxPrivate = names("aws_dx_private_virtual_interface", "vif"), dxTransit = names("aws_dx_transit_virtual_interface", "vif"),
    acl = names("aws_network_acl", "acl"), defaultAcl = names("aws_default_network_acl", "default");
  const vpcOf = (vpcId: string) => vpc(t.vpcs.find((v) => v.id === vpcId)!);

  const out: string[] = [];
  /** `address` is type.name, as other resources refer to it. */
  const resource = (address: string, items: Item[]) => { const [type, name] = address.split("."); out.push("", `resource "${type}" "${name}" {`, ...hcl(items, 2), "}"); };
  const comment = (text: string) => out.push("", `# ${text}`);
  const dependsOn = (address?: string | string[]): Item => { const all = [address ?? []].flat(); return ["depends_on", all.length ? refs([...new Set(all)]) : undefined]; };

  /** A peering connection with another account: what that one has is a variable. Its accepter "can use the aws_vpc_peering_connection_accepter resource to adopt its side of the connection into management" (vpc_peering_connection_accepter page). */
  const accepter = names("aws_vpc_peering_connection_accepter", "peering"), groupAbroad = names("group", "group");
  const variable = (name: string, description: string, optional = false) => out.push("", `variable "${name}" {`, ...hcl([["type", "string"], ["description", str(description)], ...(optional ? [["default", str("")] as Item] : [])], 2), "}");
  const abroad = new Map(exportedPeerings(t).filter(isAbroad).map((p) => { const asks = asksPeering(t, p), name = (asks ? peering(p) : accepter(p)).split(".")[1]; return [p.id, { p, asks, account: `${name}_account_id`, vpc: `${name}_vpc_id`, connection: `${name}_connection_id` }] as const; }));
  for (const { p, asks, account, vpc: far, connection } of abroad.values()) {
    variable(account, `The number of the account that is ${otherAccount(t, p)} in PacketWalk`);
    if (asks) variable(far, `The ID of the VPC to peer with in that account (${otherVpc(p, asks)} in PacketWalk)`);
    else variable(connection, "The ID of the peering connection, once that account has asked for it. Leave it empty the first time", true);
  }
  const groupsAbroad = new Map(foreignGroups(t).map((f) => [f.key, { ...f, name: `${groupAbroad(f.group).split(".")[1]}_group_id`, account: abroad.get(f.peering.id)!.account }]));
  for (const f of groupsAbroad.values()) variable(f.name, `The ID of the security group ${nameWords(f.group)} in ${otherAccount(t, f.peering)}, once it and the peering connection are there. Leave it empty until then`, true);
  // Transit gateways between accounts.
  const abroadNames = uniqueNames(identifier), tgwAccepter = names("aws_ec2_transit_gateway_vpc_attachment_accepter", "attachment");
  const gatewaysAbroad = new Map([...new Set(attachedAbroad(t).map((a) => a.transitGatewayId))].map((id) => [id, abroadNames("shared_transit_gateway_id")]));
  for (const [id, name] of gatewaysAbroad) variable(name, `The ID of the transit gateway that the other account shares (${id} in PacketWalk)`);
  const tgwId = (id: string): string => (gatewaysAbroad.has(id) ? `var.${gatewaysAbroad.get(id)}` : `${tgw(t.transitGateways.find((g) => g.id === id)!)}.id`);
  /** What routes to them wait for, by attachment, unless their owner accepts attachments automatically. */
  const acceptance = new Map(attachedAbroad(t).filter((a) => !acceptsItself(t, a.transitGatewayId)).map((a) => [a.id, abroadNames(`${tgwAttachment(a).split(".")[1]} accepted`)]));
  for (const name of acceptance.values()) variable(name, "yes, once the owner of the transit gateway has accepted the attachment. Leave it empty until then", true);
  /** Attachments of other accounts' VPCs, by id. Their owner "can use the aws_ec2_transit_gateway_vpc_attachment resource", and "the accepter can use the aws_ec2_transit_gateway_vpc_attachment_accepter resource to adopt its side of the connection into management" (the accepter's page). */
  const fromAbroad = new Map(attachedFromAbroad(t).map((a) => { const r = inAccountName(t, "vpc of", ownerOf(a), a.id); return [a.id, { a, given: abroadNames(`${nameWords(r)} attachment id`), address: acceptsItself(t, a.transitGatewayId) ? "" : tgwAccepter(r) }] as const; }));
  for (const { a, given } of fromAbroad.values()) variable(given, `The ID of the attachment of the VPC in ${accountLabel(t, ownerOf(a))}, once it's there. Leave it empty until then`, true);
  /** Something that can only be there once a variable has a value. */
  const once = (name: string): string => `var.${name} == "" ? 0 : 1`;
  const blockOnce = (block: string, name: string, items: Item[]): Item => ({ block: `dynamic "${block}"`, items: [["for_each", `var.${name} == "" ? [] : [1]`], { block: "content", items }] });

  for (const p of t.prefixLists) resource(list(p), [
    ["name", str(p.name)], ["address_family", str("IPv4")], ["max_entries", p.maxEntries], tagsOf(p.tags),
    ...p.entries.map((e): Item => ({ block: "entry", items: [["cidr", str(e.cidr)], ["description", e.description && str(e.description)]] })),
  ]);

  const partNames = { propagation: uniqueNames(identifier), route: uniqueNames(identifier) };
  const tgwPart = (kind: "propagation" | "route", wish: string) => `aws_ec2_transit_gateway_${kind === "route" ? "route" : "route_table_propagation"}.${partNames[kind](wish)}`;

  const blocks = new Map<string, string>();
  for (const v of t.vpcs) {
    const dns = dnsAttributes(v);
    if (dns.dropped) comment(HOSTNAMES_TEXT(v));
    resource(vpc(v), [["cidr_block", str(v.cidrs[0])], ["enable_dns_support", dns.support], ["enable_dns_hostnames", dns.hostnames], tagsOf(v.tags)]);
    v.cidrs.slice(1).forEach((cidr) => {
      const address = `aws_vpc_ipv4_cidr_block_association.${vpc(v).split(".")[1]}_${identifier(`cidr ${cidr}`)}`;
      blocks.set(`${v.id} ${cidr}`, address);
      resource(address, [["vpc_id", `${vpc(v)}.id`], ["cidr_block", str(cidr)]]);
    });
  }

  const texts = (list: string[]) => (list.length ? refs(list.map(str)) : undefined);
  for (const d of t.dhcpOptions) resource(dhcp(d), [
    ["domain_name", d.domainName && str(d.domainName)], ["domain_name_servers", texts(d.domainNameServers)], ["ntp_servers", texts(d.ntpServers)],
    ["netbios_name_servers", texts(d.netbiosNameServers)], ["netbios_node_type", d.netbiosNodeType && str(String(d.netbiosNodeType))], tagsOf(d.tags),
  ]);
  for (const v of t.vpcs) if (v.dhcpOptionsId) {
    const set = t.dhcpOptions.find((d) => d.id === v.dhcpOptionsId);
    // "or `default` to associate no DHCP options with the VPC": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AssociateDhcpOptions.html
    resource(`aws_vpc_dhcp_options_association.${vpc(v).split(".")[1]}`, [["vpc_id", `${vpc(v)}.id`], ["dhcp_options_id", set ? `${dhcp(set)}.id` : str("default")]]);
  }

  const recordName = uniqueNames(identifier);
  for (const z of t.hostedZones) {
    const vpcs = vpcsOfZone(t, z);
    if (!vpcs.length) { comment(LONE_ZONE_TEXT(z)); continue; }
    // Without a comment the provider writes one of its own.
    resource(zone(z), [["name", str(z.name)], ["comment", str(z.comment ?? "")], tagsOf(z.tags), ...vpcs.map((v): Item => ({ block: "vpc", items: [["vpc_id", `${vpc(v)}.id`]] }))]);
    for (const r of z.records) resource(`aws_route53_record.${recordName(`${zone(z).split(".")[1]} ${r.type} ${r.name.replace("*", "wildcard")}`)}`, [["zone_id", `${zone(z)}.zone_id`], ["name", str(r.name)], ["type", str(r.type)], ["ttl", r.ttl], ["records", refs(r.values.map(str))]]);
  }

  const dnsBlock = (block: string, on: boolean): Item[] => (on ? [{ block, items: [["allow_remote_vpc_dns_resolution", true]] }] : []);
  for (const p of exportedPeerings(t)) {
    const far = abroad.get(p.id), works = far && peeringDns(t, p);
    if (far && works) {
      // "Accept the peering (both VPCs need to be in the same AWS account and region)", so never here. The options of one side are set from its own account, and only on an active connection, which the requester's isn't yet.
      if (far.asks) {
        comment(`${commentText(p)}: the account ${otherAccount(t, p)} has to accept it, with the connection's ID and its own configuration.`);
        if (works.requester) comment(`Left out: DNS resolution of the requester's side of ${commentText(p)}. It can only be turned on once the connection is active, so do that afterwards.`);
        resource(peering(p), [["vpc_id", `${vpcOf(p.requesterVpcId)}.id`], ["peer_vpc_id", `var.${far.vpc}`], ["peer_owner_id", `var.${far.account}`], ["auto_accept", false], tagsOf(p.tags), dependsOn(blocksBefore(t, p).map((b) => blocks.get(`${b.vpcId} ${b.cidr}`)!))]);
      } else {
        comment(`${commentText(p)}: the account ${otherAccount(t, p)} asks for this connection. Apply this once without ${far.connection}, so that the VPC is there, and again with it.${p.status === "active" ? "" : " It isn't accepted yet in PacketWalk: set auto_accept to true to accept it."}`);
        resource(accepter(p), [["count", once(far.connection)], ["vpc_peering_connection_id", `var.${far.connection}`], ["auto_accept", p.status === "active"], tagsOf(p.tags), ...dnsBlock("accepter", works.accepter), dependsOn(blocksBefore(t, p).map((b) => blocks.get(`${b.vpcId} ${b.cidr}`)!))]);
      }
      continue;
    }
    // "auto_accept: Accept the peering (both VPCs need to be in the same AWS account and region)."
    if (p.status === "pending-acceptance") comment(`${commentText(p)} is waiting to be accepted in PacketWalk, and stays that way here. Set auto_accept to true to accept it.`);
    const dns = peeringDns(t, p);
    resource(peering(p), [["vpc_id", `${vpcOf(p.requesterVpcId)}.id`], ["peer_vpc_id", `${vpcOf(p.accepterVpcId)}.id`], ["auto_accept", p.status === "active"], tagsOf(p.tags), ...dnsBlock("requester", dns.requester), ...dnsBlock("accepter", dns.accepter), dependsOn(blocksBefore(t, p).map((b) => blocks.get(`${b.vpcId} ${b.cidr}`)!))]);
  }
  for (const p of t.peeringConnections) if (p.status === "failed") comment(FAILED_PEERING_TEXT(p));

  for (const g of t.internetGateways) resource(gateway(g), [["vpc_id", g.vpcId && `${vpcOf(g.vpcId)}.id`], tagsOf(g.tags)]);

  // -- Site-to-Site VPN. An ASN above 2147483647 has an argument of its own, as in the API (API_CreateCustomerGateway.html).
  for (const g of t.customerGateways) {
    comment(SITE_TEXT(g));
    resource(customerGateway(g), [["type", str("ipsec.1")], ["ip_address", str(g.ipAddress)], [g.bgpAsn > 2147483647 ? "bgp_asn_extended" : "bgp_asn", g.bgpAsn], ["device_name", g.deviceName && str(g.deviceName)], tagsOf(g.tags)]);
  }
  for (const g of t.vpnGateways) resource(vpnGateway(g), [["vpc_id", g.vpcId && `${vpcOf(g.vpcId)}.id`], ["amazon_side_asn", g.amazonSideAsn], tagsOf(g.tags)]);
  const vpnRoute = uniqueNames(identifier), vpnTag = uniqueNames(identifier);
  for (const c of t.vpnConnections) {
    resource(vpnConnection(c), [["type", str("ipsec.1")], ["customer_gateway_id", `${customerGateway(t.customerGateways.find((g) => g.id === c.customerGatewayId)!)}.id`], c.transitGatewayId ? ["transit_gateway_id", `${tgw(t.transitGateways.find((g) => g.id === c.transitGatewayId)!)}.id`] : ["vpn_gateway_id", `${vpnGateway(t.vpnGateways.find((g) => g.id === c.vpnGatewayId)!)}.id`], ["static_routes_only", c.staticRoutesOnly], tagsOf(c.tags)]);
    // The tags of the connection aren't those of its attachment: "When associated with an EC2 Transit Gateway [...], the attachment ID", with aws_ec2_tag for tagging it (aws_vpn_connection page).
    for (const g of vpnAttachmentOf(t, c)?.tags ?? []) resource(`aws_ec2_tag.${vpnTag(`${vpnConnection(c).split(".")[1]} attachment ${g.key}`)}`, [["resource_id", `${vpnConnection(c)}.transit_gateway_attachment_id`], ["key", str(g.key)], ["value", str(g.value)]]);
    for (const r of c.staticRoutes) resource(`aws_vpn_connection_route.${vpnRoute(`${vpnConnection(c).split(".")[1]} to ${r === "0.0.0.0/0" ? "default" : r}`)}`, [["vpn_connection_id", `${vpnConnection(c)}.id`], ["destination_cidr_block", str(r)]]);
  }

  // -- Direct Connect. The provider's pages: dx_connection, dx_gateway, dx_gateway_association, dx_private_virtual_interface and dx_transit_virtual_interface. bgp_asn goes up to 2147483646, and bgp_asn_long is a string.
  const dxAssociation = uniqueNames(identifier), dxAssociations = new Map<string, string>(), dxHubs = new Map<string, string>();
  for (const c of t.dxConnections) {
    comment(DX_TEXT(c));
    resource(dxConnection(c), [["name", str(c.name)], ["location", str(c.location)], ["bandwidth", str(c.bandwidth)], tagsOf(c.tags)]);
  }
  for (const g of t.dxGateways) {
    resource(dxGateway(g), [["name", str(g.name)], ["amazon_side_asn", str(String(g.amazonSideAsn))], tagsOf(g.tags)]);
    for (const a of g.associations) {
      const vgw = vpnGateway(t.vpnGateways.find((x) => x.id === a.vpnGatewayId)!), address = `aws_dx_gateway_association.${dxAssociation(`${dxGateway(g).split(".")[1]} ${vgw.split(".")[1]}`)}`;
      dxAssociations.set(a.vpnGatewayId, address);
      resource(address, [["dx_gateway_id", `${dxGateway(g)}.id`], ["associated_gateway_id", `${vgw}.id`], ["allowed_prefixes", refs(a.allowedPrefixes.map(str))]]);
    }
    // "The ID of the Transit Gateway Attachment when the type is `transitGateway`": transit_gateway_attachment_id, in version 6 of the provider (Pulumi's page for GatewayAssociation, made from its schema).
    for (const a of t.transitGatewayDxAttachments.filter((x) => x.dxGatewayId === g.id)) {
      const hub = tgw(t.transitGateways.find((x) => x.id === a.transitGatewayId)!), name = dxAssociation(`${dxGateway(g).split(".")[1]} ${hub.split(".")[1]}`), address = `aws_dx_gateway_association.${name}`;
      dxHubs.set(a.id, name);
      resource(address, [["dx_gateway_id", `${dxGateway(g)}.id`], ["associated_gateway_id", `${hub}.id`], ["allowed_prefixes", refs(a.allowedPrefixes.map(str))]]);
      for (const x of a.tags) resource(`aws_ec2_tag.${vpnTag(`${name} attachment ${x.key}`)}`, [["resource_id", `${address}.transit_gateway_attachment_id`], ["key", str(x.key)], ["value", str(x.value)]]);
    }
  }
  for (const v of t.virtualInterfaces) resource(v.type === "transit" ? dxTransit(v) : dxPrivate(v), [
    ["name", str(v.name)], ["connection_id", `${dxConnection(t.dxConnections.find((c) => c.id === v.connectionId)!)}.id`], ["vlan", v.vlan], ["address_family", str("ipv4")], v.bgpAsn > 2147483646 ? ["bgp_asn_long", str(String(v.bgpAsn))] : ["bgp_asn", v.bgpAsn],
    ["amazon_address", str(v.amazonAddress)], ["customer_address", str(v.customerAddress)],
    v.dxGatewayId ? ["dx_gateway_id", `${dxGateway(t.dxGateways.find((g) => g.id === v.dxGatewayId)!)}.id`] : ["vpn_gateway_id", `${vpnGateway(t.vpnGateways.find((g) => g.id === v.vpnGatewayId)!)}.id`], tagsOf(v.tags),
  ]);
  /** "Do not enable route propagation until after you've associated a virtual gateway with a Direct Connect gateway": https://docs.aws.amazon.com/directconnect/latest/UserGuide/virtualgateways.html */
  const needsAssociation = (gateways: string[]) => gateways.flatMap((id) => dxAssociations.get(id) ?? []);

  for (const s of t.subnets) {
    // Nothing in the subnet's arguments says it needs the secondary block first.
    const block = t.vpcs.find((v) => v.id === s.vpcId)!.cidrs.slice(1).find((c) => cidrCovers(c, s.cidr));
    resource(subnet(s), [["vpc_id", `${vpcOf(s.vpcId)}.id`], ["availability_zone", str(s.az)], ["cidr_block", str(s.cidr)], ["map_public_ip_on_launch", !!s.mapPublicIpOnLaunch], tagsOf(s.tags), dependsOn(block && blocks.get(`${s.vpcId} ${block}`))]);
  }

  // -- Transit gateways. As in the CloudFormation export, the defaults are off and everything they did is written out. The attachment page says not to manage the same association or
  // propagation in two places, so its two `transit_gateway_default_...` arguments are false.
  for (const g of t.transitGateways) {
    if (g.associationDefaultRouteTableId || g.propagationDefaultRouteTableId) comment(TGW_DEFAULTS_TEXT(g));
    resource(tgw(g), [["description", g.description && str(g.description)], ["default_route_table_association", str("disable")], ["default_route_table_propagation", str("disable")], ["vpn_ecmp_support", g.vpnEcmp === false ? str("disable") : undefined], ["auto_accept_shared_attachments", g.autoAccept ? str("enable") : undefined], tagsOf(g.tags)]);
  }
  for (const a of attachedAbroad(t)) comment(attachesAbroadText(t, a, gatewaysAbroad.get(a.transitGatewayId)!, acceptance.get(a.id)));
  for (const { a, given, address } of fromAbroad.values()) {
    comment(`${attachedFromAbroadText(t, a, given)}${address && a.status ? " Applying this accepts it." : ""}`);
    if (address) resource(address, [["count", once(given)], ["transit_gateway_attachment_id", `var.${given}`], ["transit_gateway_default_route_table_association", false], ["transit_gateway_default_route_table_propagation", false], tagsOf(a.tags)]);
  }
  for (const a of t.transitGatewayAttachments) if (!fromAbroad.has(a.id)) resource(tgwAttachment(a), [
    ["transit_gateway_id", tgwId(a.transitGatewayId)], ["vpc_id", `${vpcOf(a.vpcId)}.id`], ["subnet_ids", refs(a.interfaces.map((n) => `${subnet(t.subnets.find((s) => s.id === n.subnetId)!)}.id`))],
    ["appliance_mode_support", str(a.applianceMode ? "enable" : "disable")], // "This cannot be configured or perform drift detection with Resource Access Manager shared EC2 Transit Gateways" (the attachment's page).
    ...(gatewaysAbroad.has(a.transitGatewayId) ? [] : [["transit_gateway_default_route_table_association", false], ["transit_gateway_default_route_table_propagation", false]] as Item[]), tagsOf(a.tags),
  ]);
  // The names of VPC attachments first: they're unique already.
  const taken = uniqueNames(identifier), byAttachment = new Map<string, string>();
  const attachmentNames = (wish: string, id: string) => { if (!byAttachment.has(id)) byAttachment.set(id, taken(wish)); return byAttachment.get(id)!; };
  for (const a of t.transitGatewayAttachments) if (!fromAbroad.has(a.id)) attachmentNames(tgwAttachment(a).split(".")[1], a.id);
  const waitsFor = (a: AnyTgwAttachment | undefined): Item => { const far = a && fromAbroad.get(a.id); return ["count", far && once(far.given)]; };
  /** Its name, and an expression for its id. A VPN connection's comes with the connection. */
  const attachmentIn = (a: AnyTgwAttachment): { name: string; id: string } => {
    if (isDxAttachment(a)) return { name: attachmentNames(`dx ${dxHubs.get(a.id)}`, a.id), id: `aws_dx_gateway_association.${dxHubs.get(a.id)}.transit_gateway_attachment_id` };
    const far = fromAbroad.get(a.id);
    if (far) return { name: attachmentNames(nameWords(inAccountName(t, "vpc of", ownerOf(a), a.id)), a.id), id: far.address ? `${far.address}[0].id` : `var.${far.given}` };
    const address = isVpnAttachment(a) ? vpnConnection(connectionOf(t, a)!) : tgwAttachment(a);
    return isVpnAttachment(a) ? { name: attachmentNames(`vpn ${address.split(".")[1]}`, a.id), id: `${address}.transit_gateway_attachment_id` } : { name: attachmentNames(address.split(".")[1], a.id), id: `${address}.id` };
  };
  for (const r of t.transitGatewayRouteTables) {
    resource(tgwTable(r), [["transit_gateway_id", `${tgw(t.transitGateways.find((g) => g.id === r.transitGatewayId)!)}.id`], tagsOf(r.tags)]);
    const name = tgwTable(r).split(".")[1];
    for (const a of everyAttachment(t)) {
      const at = attachmentIn(a);
      const both: Item[] = [waitsFor(a), ["transit_gateway_attachment_id", at.id], ["transit_gateway_route_table_id", `${tgwTable(r)}.id`]];
      if (a.routeTableId === r.id) resource(`aws_ec2_transit_gateway_route_table_association.${at.name}`, both);
      if (r.propagatingIds.includes(a.id)) resource(tgwPart("propagation", `${name} from ${at.name}`), both);
    }
    for (const x of r.routes) {
      const a = anyAttachment(t, x.attachmentId);
      if (x.attachmentId && !a) comment(goneAttachmentText(r, x.destination));
      resource(tgwPart("route", `${name} to ${x.destination === "0.0.0.0/0" ? "default" : x.destination}`), [waitsFor(a), ["destination_cidr_block", str(x.destination)], ["blackhole", a ? undefined : true], ["transit_gateway_attachment_id", a && attachmentIn(a).id], ["transit_gateway_route_table_id", `${tgwTable(r)}.id`]]);
    }
  }

  // -- Security groups
  // Terraform adopts a VPC's default group, network ACL and main route table. The provider then removes the rules or routes they have, and adds the ones listed. An
  // unchanged one isn't adopted: its id comes from the VPC (aws_default_security_group, aws_default_network_acl and aws_default_route_table pages).
  const adopted = (g: SecurityGroup) => isDefaultGroup(g) && (!isUntouchedDefaultGroup(g) || g.tags.length > 0);
  const groupId = (id: string): string => {
    // "AccountId/sg-id", as on AWS: https://github.com/hashicorp/terraform-provider-aws/pull/45971. The resource's page doesn't say it.
    const far = groupsAbroad.get(id);
    if (far) return `"\${var.${far.account}}/\${var.${far.name}}"`;
    const g = t.securityGroups.find((x) => x.id === id)!;
    return !isDefaultGroup(g) ? `${group(g)}.id` : adopted(g) ? `${defaultGroup(g)}.id` : `${vpcOf(g.vpcId)}.default_security_group_id`;
  };
  for (const s of managedListsUsed(t)) out.push("", `data "aws_ec2_managed_prefix_list" "${s.key}" {`, ...hcl([["name", str(s.serviceName)]], 2), "}");
  const listId = (id: string) => isAwsManagedList(id) ? `data.aws_ec2_managed_prefix_list.${managedListsUsed(t).find((s) => s.list.id === id)!.key}.id` : `${list(t.prefixLists.find((p) => p.id === id)!)}.id`;
  // "All" needs ports of 0 in an inline rule, and none in a rule of its own.
  const farOf = (r: SecurityGroupRule) => ("groupId" in r.peer ? groupsAbroad.get(r.peer.groupId) : undefined);
  const inline = (g: SecurityGroup, r: SecurityGroupRule, direction: Direction): Item => { const block = direction === "inbound" ? "ingress" : "egress", far = farOf(r), items: Item[] = [
    ["protocol", str(r.protocol)], ["from_port", r.from ?? 0], ["to_port", r.to ?? 0],
    ...("cidr" in r.peer ? [["cidr_blocks", refs([str(r.peer.cidr)])] as Item] : "prefixListId" in r.peer ? [["prefix_list_ids", refs([listId(r.peer.prefixListId)])] as Item]
      : [(r.peer.groupId === g.id ? ["self", true] : ["security_groups", refs([groupId(r.peer.groupId)])]) as Item]),
    ["description", r.description && str(r.description)],
  ]; return far ? blockOnce(block, far.name, items) : { block, items }; };
  const needsPeering = (g: SecurityGroup, rules: SecurityGroupRule[]) => dependsOn(rules.flatMap((r) => { const p = peeringForRule(t, g, r); return p ? [abroad.get(p.id)?.asks === false ? accepter(p) : peering(p)] : []; }));
  for (const g of topology.securityGroups) { const n = staleCount(topology, g); if (n) comment(staleText(g, n)); }
  for (const g of t.securityGroups) {
    if (adopted(g)) resource(defaultGroup(g), [["vpc_id", `${vpcOf(g.vpcId)}.id`], tagsOf(g.tags), ...g.inbound.map((r) => inline(g, r, "inbound")), ...g.outbound.map((r) => inline(g, r, "outbound")), needsPeering(g, [...g.inbound, ...g.outbound])]);
    if (isDefaultGroup(g)) continue;
    // The provider removes AWS's allow-all outbound rule from a new group, so only the rules below exist.
    resource(group(g), [["name", str(g.name)], ["description", str(g.description)], ["vpc_id", `${vpcOf(g.vpcId)}.id`], tagsOf(g.tags)]);
    for (const direction of ["inbound", "outbound"] as const) g[direction].forEach((r, n) => {
      const kind = direction === "inbound" ? "ingress" : "egress";
      // "The from_port and to_port arguments are required unless ip_protocol is set to -1 or icmpv6." AWS ignores them for protocols without ports.
      const all = r.protocol === "-1";
      resource(`aws_vpc_security_group_${kind}_rule.${group(g).split(".")[1]}_${n + 1}`, [
        ["count", farOf(r) && once(farOf(r)!.name)], ["security_group_id", `${group(g)}.id`], ["ip_protocol", str(r.protocol)], ["from_port", all ? undefined : r.from ?? 0], ["to_port", all ? undefined : r.to ?? 0],
        ...("cidr" in r.peer ? [["cidr_ipv4", str(r.peer.cidr)] as Item] : "prefixListId" in r.peer ? [["prefix_list_id", listId(r.peer.prefixListId)] as Item] : [["referenced_security_group_id", groupId(r.peer.groupId)] as Item]),
        ["description", r.description && str(r.description)], needsPeering(g, [r]),
      ]);
    });
  }

  // -- Network ACLs. "If using the -1 'all' protocol, you must specify a from and to port of 0."
  const aclRule = (e: NetworkAclEntry, kind: string): Item => { const icmp = e.protocol === "icmp"; return { block: kind, items: [
    ["rule_no", e.number], ["action", str(e.action)], ["protocol", str(e.protocol)], ["cidr_block", str(e.cidr)], ["from_port", icmp ? 0 : e.from ?? 0], ["to_port", icmp ? 0 : e.to ?? 0],
    ["icmp_type", icmp ? e.from : undefined], ["icmp_code", icmp ? e.to : undefined],
  ] }; };
  const aclRules = (a: NetworkAcl): Item[] => [...a.inbound.map((e) => aclRule(e, "ingress")), ...a.outbound.map((e) => aclRule(e, "egress"))];
  for (const a of t.networkAcls) {
    const owner = t.vpcs.find((v) => v.defaultNetworkAclId === a.id);
    if (!owner) { const used = t.subnets.filter((s) => s.networkAclId === a.id); resource(acl(a), [["vpc_id", `${vpcOf(a.vpcId)}.id`], ["subnet_ids", used.length ? refs(used.map((s) => `${subnet(s)}.id`)) : undefined], tagsOf(a.tags), ...aclRules(a)]); continue; }
    if (isUntouchedDefaultAcl(a) && !a.tags.length) continue;
    // Subnets use it without being told to, which would show up as a change in every plan. This is the page's own way to prevent that.
    resource(defaultAcl(a), [["default_network_acl_id", `${vpc(owner)}.default_network_acl_id`], tagsOf(a.tags), ...aclRules(a), { block: "lifecycle", items: [["ignore_changes", "[subnet_ids]"]] }]);
  }

  // -- Instances, addresses and NAT gateways. The eip, nat_gateway and internet_gateway pages recommend an explicit dependency on the internet gateway.
  for (const i of t.instances) {
    const igw = gatewayForInstance(t, i);
    const eni = i.networkInterface;
    const home = t.subnets.find((s) => s.id === i.subnetId)!;
    resource(instance(i), [
      ["ami", str(`resolve:ssm:${IMAGE_PARAMETERS[i.os]}`)], ["instance_type", "var.instance_type"], ["subnet_id", `${subnet(home)}.id`], ["private_ip", str(eni.privateIp)],
      ["vpc_security_group_ids", refs(eni.securityGroupIds.map(groupId))],
      // Only when it overrides the subnet's own setting.
      ["associate_public_ip_address", eni.autoAssignPublicIp === !!home.mapPublicIpOnLaunch ? undefined : eni.autoAssignPublicIp],
      tagsOf(i.tags), dependsOn(igw && gateway(igw)),
    ]);
    if (i.state === "stopped") resource(`aws_ec2_instance_state.${instance(i).split(".")[1]}`, [["instance_id", `${instance(i)}.id`], ["state", str("stopped")]]);
  }
  for (const e of t.elasticIps) {
    const i = t.instances.find((x) => x.id === e.instanceId);
    const vpcId = vpcOfAddress(t, e);
    const igw = vpcId ? gatewayOf(t, vpcId) : undefined;
    resource(eip(e), [["domain", str("vpc")], ["instance", i && `${instance(i)}.id`], tagsOf(e.tags), dependsOn(igw && gateway(igw))]);
  }
  for (const n of t.natGateways) {
    const igw = gatewayOf(t, n.vpcId);
    const address = t.elasticIps.find((e) => e.natGatewayId === n.id);
    const where: Item[] = n.availabilityMode === "regional" ? [["availability_mode", str("regional")], ["vpc_id", `${vpcOf(n.vpcId)}.id`]]
      : [["subnet_id", `${subnet(t.subnets.find((s) => s.id === n.subnetId)!)}.id`], ["connectivity_type", n.connectivityType && str(n.connectivityType)], ["allocation_id", address && `${eip(address)}.id`], ["private_ip", str(n.privateIp)]];
    resource(nat(n), [...where, tagsOf(n.tags), dependsOn(igw && gateway(igw))]);
  }

  // -- Network Firewall
  const portBlock = (block: string, p: string): Item => { const [from, to] = portBounds(p); return { block, items: [["from_port", from], ["to_port", to]] }; };
  for (const g of t.firewallRuleGroups) if (!g.rules.length && !(g.type === "STATEFUL" && g.domainList)) comment(EMPTY_GROUP_TEXT(g));
  for (const g of t.firewallRuleGroups) resource(ruleGroup(g), [["name", str(g.name)], ["type", str(g.type)], ["capacity", g.capacity], tagsOf(g.tags), { block: "rule_group", items: [
    ...(g.type === "STATEFUL" && g.domainList?.homeNet ? [{ block: "rule_variables", items: [{ block: "ip_sets", items: [["key", str("HOME_NET")], { block: "ip_set", items: [["definition", refs(g.domainList.homeNet.map(str))]] }] }] } as Item] : []),
    { block: "rules_source", items: g.type === "STATELESS" ? [{ block: "stateless_rules_and_custom_actions", items: g.rules.map((r): Item => ({ block: "stateless_rule", items: [["priority", r.priority], { block: "rule_definition", items: [
      ["actions", refs([str(STATELESS_ACTIONS[r.action])])], { block: "match_attributes", items: [
        ["protocols", r.protocols.length ? refs(r.protocols.map((x) => String(PROTOCOL_NUMBERS[x]))) : undefined],
        ...r.sources.map((c): Item => ({ block: "source", items: [["address_definition", str(c)]] })), ...r.destinations.map((c): Item => ({ block: "destination", items: [["address_definition", str(c)]] })),
        ...r.sourcePorts.map((p) => portBlock("source_port", p)), ...r.destinationPorts.map((p) => portBlock("destination_port", p)),
      ] }] }] })) }]
      : g.domainList ? [{ block: "rules_source_list", items: [["generated_rules_type", str(g.domainList.action)], ["target_types", refs(g.domainList.protocols.map(str))], ["targets", refs(g.domainList.domains.map(str))]] }]
      : g.rules.map((r): Item => ({ block: "stateful_rule", items: [["action", str(r.action)], { block: "header", items: [
        ["protocol", str(r.protocol)], ["source", str(r.source)], ["source_port", str(r.sourcePort)], ["direction", str(r.direction)], ["destination", str(r.destination)], ["destination_port", str(r.destinationPort)],
      ] }, { block: "rule_option", items: [["keyword", str("sid")], ["settings", refs([str(String(r.sid))])]] }] })) },
    ...(g.type === "STATEFUL" ? [{ block: "stateful_rule_options", items: [["rule_order", str(g.ruleOrder)]] } as Item] : []),
  ] }]);
  const groupArn = (id: string) => `${ruleGroup(t.firewallRuleGroups.find((g) => g.id === id)!)}.arn`;
  for (const p of t.firewallPolicies) resource(firewallPolicy(p), [["name", str(p.name)], tagsOf(p.tags), { block: "firewall_policy", items: [
    ...(p.homeNet ? [{ block: "policy_variables", items: [{ block: "rule_variables", items: [["key", str("HOME_NET")], { block: "ip_set", items: [["definition", refs(p.homeNet.map(str))]] }] }] } as Item] : []),
    ["stateless_default_actions", refs([str(STATELESS_ACTIONS[p.statelessDefaultAction])])], ["stateless_fragment_default_actions", refs([str(STATELESS_ACTIONS[p.statelessDefaultAction])])],
    ["stateful_default_actions", p.statefulDefaultAction && refs([str(`aws:${p.statefulDefaultAction}`)])], { block: "stateful_engine_options", items: [["rule_order", str(p.ruleOrder)]] },
    ...p.statelessGroups.map((x): Item => ({ block: "stateless_rule_group_reference", items: [["priority", x.priority], ["resource_arn", groupArn(x.id)]] })),
    ...p.statefulGroups.map((x): Item => ({ block: "stateful_rule_group_reference", items: [["priority", p.ruleOrder === "STRICT_ORDER" ? x.priority : undefined], ["resource_arn", groupArn(x.id)]] })),
  ] }]);
  if (t.networkFirewalls.length) comment(FIREWALL_TEXT);
  for (const f of t.networkFirewalls) resource(firewall(f), [
    ["name", str(f.name)], ["firewall_policy_arn", `${firewallPolicy(t.firewallPolicies.find((p) => p.id === f.policyId)!)}.arn`], ["vpc_id", `${vpcOf(f.vpcId)}.id`],
    ["delete_protection", f.deleteProtection], ["subnet_change_protection", f.subnetChangeProtection], ["firewall_policy_change_protection", f.policyChangeProtection], tagsOf(f.tags),
    ...f.interfaces.map((n): Item => ({ block: "subnet_mapping", items: [["subnet_id", `${subnet(t.subnets.find((s) => s.id === n.subnetId)!)}.id`]] })),
  ]);
  /** `firewall_status` has a nested list `sync_states`, with an `availability_zone` and an `attachment` whose `endpoint_id` is for "the VPC route tables" (its page). */
  const endpointId = (id: string) => { const at = firewallEndpoint(t, id)!; return `one([for s in ${firewall(at.firewall)}.firewall_status[0].sync_states : s.attachment[0].endpoint_id if s.availability_zone == ${str(at.subnet.az)}])`; };

  // -- Route tables
  /** The connection a route leads to, when another account asked for it. */
  const acceptedAt = ({ target: x }: Route) => { const far = x.type === "local" ? undefined : abroad.get(x.id); return far && !far.asks ? far : undefined; };
  const target = (r: Route): Item => { const x = r.target; return x.type === "vpn-gateway" ? ["gateway_id", `${vpnGateway(t.vpnGateways.find((g) => g.id === x.id)!)}.id`] : x.type === "internet-gateway" ? ["gateway_id", `${gateway(t.internetGateways.find((g) => g.id === x.id)!)}.id`] : x.type === "vpc-peering-connection" ? ["vpc_peering_connection_id", acceptedAt(r) ? `var.${acceptedAt(r)!.connection}` : `${peering(t.peeringConnections.find((p) => p.id === x.id)!)}.id`] : x.type === "firewall-endpoint" ? ["vpc_endpoint_id", endpointId(x.id)] : x.type === "transit-gateway" ? ["transit_gateway_id", tgwId(x.id)] : ["nat_gateway_id", x.type === "local" || x.type === "vpc-endpoint" ? undefined : `${nat(t.natGateways.find((n) => n.id === x.id)!)}.id`]; };
  /** The variable that has to have a value before a route can be there. */
  const laterThan = (rt: { vpcId: string }, r: Route): string | undefined => acceptedAt(r)?.connection ?? (r.target.type === "transit-gateway" ? acceptance.get(attachmentBetween(t, r.target.id, rt.vpcId)!.id) : undefined);
  /** The provider's own example has none, but AWS refuses the route until the VPC is attached. */
  const needsAttachment = (rt: { vpcId: string }, list: Route[], also: string[] = []) => dependsOn([...also, ...list.flatMap((r) => (r.target.type === "transit-gateway" ? [tgwAttachment(attachmentBetween(t, r.target.id, rt.vpcId)!)] : acceptedAt(r) ? [accepter(acceptedAt(r)!.p)] : []))]);
  for (const rt of t.routeTables) {
    const { active, blackhole } = splitRoutes(t, rt);
    for (const r of blackhole) comment(blackholeText(t, r, ` in ${commentText(rt)}`));
    if (isMain(t, rt)) {
      // Its page has the routes inline, and says that adopting the table first removes the routes it has: so no separate aws_route resources for this one.
      // Route propagation is an argument here: its own resource "should not be used with a route table that has the `propagating_vgws` argument set" (vpn_gateway_route_propagation page).
      const from = rt.propagatingVgwIds ?? [];
      if (active.length || rt.tags.length || from.length) resource(mainTable(rt), [["default_route_table_id", `${vpcOf(rt.vpcId)}.default_route_table_id`], ["propagating_vgws", from.length ? refs(from.map((id) => `${vpnGateway(t.vpnGateways.find((g) => g.id === id)!)}.id`)) : undefined], tagsOf(rt.tags), ...active.map((r): Item => { const items: Item[] = [["cidr_block", str(r.destination)], target(r)], later = laterThan(rt, r); return later ? blockOnce("route", later, items) : { block: "route", items }; }), needsAttachment(rt, active, needsAssociation(from))]);
    } else {
      resource(table(rt), [["vpc_id", `${vpcOf(rt.vpcId)}.id`], tagsOf(rt.tags)]);
      for (const id of rt.propagatingVgwIds ?? []) { const g = vpnGateway(t.vpnGateways.find((x) => x.id === id)!); resource(`aws_vpn_gateway_route_propagation.${table(rt).split(".")[1]}`, [["vpn_gateway_id", `${g}.id`], ["route_table_id", `${table(rt)}.id`], dependsOn(needsAssociation([id]))]); }
      for (const r of active) resource(`aws_route.${table(rt).split(".")[1]}_${r.destination === "0.0.0.0/0" ? "default" : identifier(`to ${r.destination}`)}`, [["count", laterThan(rt, r) && once(laterThan(rt, r)!)], ["route_table_id", `${table(rt)}.id`], ["destination_cidr_block", str(r.destination)], target(r), needsAttachment(rt, [r])]);
    }
  }
  for (const s of t.subnets) {
    const rt = t.routeTables.find((r) => r.id === s.routeTableId);
    if (!rt) continue;
    const id = !isMain(t, rt) ? `${table(rt)}.id` : `${vpcOf(rt.vpcId)}.default_route_table_id`;
    resource(`aws_route_table_association.${subnet(s).split(".")[1]}`, [["subnet_id", `${subnet(s)}.id`], ["route_table_id", id]]);
  }
  // An edge association is the same resource, with `gateway_id` instead of `subnet_id`. The gateway's own `vpc_id` attaches it first.
  for (const g of t.internetGateways) {
    const rt = gatewayTableOf(t, g);
    if (rt) resource(`aws_route_table_association.${gateway(g).split(".")[1]}`, [["gateway_id", `${gateway(g)}.id`], ["route_table_id", `${table(rt)}.id`]]);
  }

  // -- Endpoints and buckets. AWS adds the endpoint's routes itself.
  for (const e of gatewayEndpoints(t)) {
    const tables = e.routeTableIds.map((id) => { const rt = t.routeTables.find((r) => r.id === id)!; 
      if (!isMain(t, rt)) return `${table(rt)}.id`;
      // Adopting the main table removes the routes it has, so the endpoint waits for that.
      return splitRoutes(t, rt).active.length || rt.tags.length ? `${mainTable(rt)}.id` : `${vpcOf(rt.vpcId)}.default_route_table_id`;
    });
    resource(endpoint(e), [["vpc_id", `${vpcOf(e.vpcId)}.id`], ["service_name", str(serviceOf(e.service).serviceName)], ["vpc_endpoint_type", str("Gateway")], ["route_table_ids", tables.length ? refs(tables) : undefined], ["policy", e.policy && `jsonencode(${JSON.stringify(policyDocument(e.policy), null, 2)})`], tagsOf(e.tags)]);
  }
  if (interfaceEndpoints(t).length) comment(ENDPOINT_ADDRESS_TEXT);
  for (const e of interfaceEndpoints(t)) {
    const dns = endpointDns(t, e);
    if (dns.dropped) comment(ENDPOINT_DNS_TEXT(e));
    resource(endpoint(e), [
      ["vpc_id", `${vpcOf(e.vpcId)}.id`], ["service_name", str(serviceOf(e.service).serviceName)], ["vpc_endpoint_type", str("Interface")], ["subnet_ids", refs(e.interfaces.map((n) => `${subnet(t.subnets.find((s) => s.id === n.subnetId)!)}.id`))],
      ["security_group_ids", refs(e.securityGroupIds.map(groupId))], ["private_dns_enabled", dns.enabled], ["policy", e.policy && `jsonencode(${JSON.stringify(policyDocument(e.policy), null, 2)})`], tagsOf(e.tags),
      ...(dns.onlyInbound === undefined ? [] : [{ block: "dns_options", items: [["private_dns_only_for_inbound_resolver_endpoint", dns.onlyInbound]] } as Item]),
      // "A gateway endpoint for the same service must be created before" one with private DNS only for inbound endpoints (vpc_endpoint page).
      dependsOn(dns.onlyInbound ? gatewayEndpoints(t).filter((g) => g.vpcId === e.vpcId && g.service === e.service).map((g) => endpoint(g)) : undefined),
    ]);
  }
  for (const e of t.resolverEndpoints) resource(resolver(e), [
    ["name", e.name && str(e.name)], ["direction", str(e.direction)], ["security_group_ids", refs(e.securityGroupIds.map(groupId))], tagsOf(e.tags),
    ...e.interfaces.map((n): Item => ({ block: "ip_address", items: [["subnet_id", `${subnet(t.subnets.find((s) => s.id === n.subnetId)!)}.id`], ["ip", str(n.privateIp)]] })),
  ]);
  const rules = exportedRules(t);
  for (const r of t.resolverRules) if (!rules.includes(r)) comment(LONE_RULE_TEXT(r));
  for (const r of rules) {
    const from = t.resolverEndpoints.find((e) => e.id === r.resolverEndpointId);
    resource(rule(r), [
      ["domain_name", str(r.domain)], ["name", r.name && str(r.name)], ["rule_type", str(r.type)], ["resolver_endpoint_id", from && `${resolver(from)}.id`], tagsOf(r.tags),
      ...r.targets.map((x): Item => ({ block: "target_ip", items: [["ip", str(x.ip)], ["port", x.port]] })),
    ]);
    for (const v of vpcsOfRule(t, r)) resource(`aws_route53_resolver_rule_association.${rule(r).split(".")[1]}_${vpc(v).split(".")[1]}`, [["resolver_rule_id", `${rule(r)}.id`], ["vpc_id", `${vpc(v)}.id`]]);
  }
  // -- Load balancing
  for (const g of t.targetGroups) if (!exportedTargetGroups(t).includes(g)) comment(LONE_GROUP_TEXT(g));
  const attachmentName = uniqueNames(identifier), ruleName = uniqueNames(identifier);
  for (const g of exportedTargetGroups(t)) {
    const targets = exportedTargets(t, g), h = g.healthCheck;
    if (targets.length < g.targets.length) comment(GONE_TARGETS_TEXT(g, g.targets.length - targets.length));
    resource(targetGroup(g), [
      ["name", str(g.name)], ["vpc_id", `${vpcOf(g.vpcId)}.id`], ["target_type", str(g.targetType)], ["protocol", str(g.protocol)], ["port", g.port],
      // Both are strings in the provider.
      ["load_balancing_cross_zone_enabled", g.crossZone === undefined ? undefined : str(String(g.crossZone))], ["preserve_client_ip", g.preserveClientIp === undefined ? undefined : str(String(g.preserveClientIp))], tagsOf(g.tags),
      { block: "health_check", items: [["protocol", str(h.protocol ?? "HTTP")], ["path", h.protocol === "TCP" ? undefined : str(h.path)], ["port", str(h.port === undefined ? "traffic-port" : String(h.port))], ["matcher", h.protocol === "TCP" ? undefined : str(h.matcher)], ["interval", h.interval], ["timeout", h.timeout], ["healthy_threshold", h.healthyThreshold], ["unhealthy_threshold", h.unhealthyThreshold]] },
    ]);
    for (const x of targets) {
      const i = t.instances.find((y) => y.id === x.id);
      resource(`aws_lb_target_group_attachment.${attachmentName(`${g.name} ${i ? instance(i).split(".")[1] : x.id} ${x.port}`)}`, [["target_group_arn", `${targetGroup(g)}.arn`], ["target_id", i ? `${instance(i)}.id` : str(x.id)], ["port", x.port], ["availability_zone", targetZoneValue(t, g, x) && str("all")]]);
    }
  }
  const action = (a: ListenerAction): Item[] => (a.type === "forward" ? [["type", str("forward")], ["target_group_arn", `${targetGroup(t.targetGroups.find((g) => g.id === a.targetGroupId)!)}.arn`]]
    : [["type", str("fixed-response")], { block: "fixed_response", items: [["content_type", str(a.contentType)], ["message_body", a.messageBody && str(a.messageBody)], ["status_code", str(a.statusCode)]] }]);
  if (t.loadBalancers.length) comment(balancerText(t));
  for (const l of t.loadBalancers) {
    const igw = l.scheme === "internet-facing" ? gatewayOf(t, l.vpcId) : undefined;
    const at = (id: string) => `${subnet(t.subnets.find((s) => s.id === id)!)}.id`;
    const mapped = subnetMappings(t, l);
    resource(balancer(l), [["name", str(l.name)], ["load_balancer_type", str(l.type)], ["internal", l.scheme === "internal"], ["subnets", mapped ? undefined : refs(l.interfaces.map((n) => at(n.subnetId)))], ["security_groups", l.securityGroupIds.length ? refs(l.securityGroupIds.map(groupId)) : undefined], ["enable_cross_zone_load_balancing", l.crossZone],
      ...(mapped ?? []).map((m): Item => ({ block: "subnet_mapping", items: [["subnet_id", at(m.subnetId)], ["allocation_id", m.elasticIp && `${eip(m.elasticIp)}.id`], ["private_ipv4_address", m.privateIp && str(m.privateIp)]] })), tagsOf(l.tags), dependsOn(igw && gateway(igw))]);
    for (const x of l.listeners) {
      const at = listener({ id: x.id, tags: [{ key: "Name", value: `${l.name} ${x.port}` }] });
      resource(at, [["load_balancer_arn", `${balancer(l)}.arn`], ["port", x.port], ["protocol", str(x.protocol)], { block: "default_action", items: action(x.defaultAction) }]);
      for (const r of x.rules) resource(`aws_lb_listener_rule.${ruleName(`${l.name} ${x.port} rule ${r.priority}`)}`, [
        ["listener_arn", `${at}.arn`], ["priority", r.priority], { block: "action", items: action(r.action) },
        ...(r.hosts.length ? [{ block: "condition", items: [{ block: "host_header", items: [["values", refs(r.hosts.map(str))]] }] } as Item] : []),
        ...(r.paths.length ? [{ block: "condition", items: [{ block: "path_pattern", items: [["values", refs(r.paths.map(str))]] }] } as Item] : []),
        ...(r.headers ?? []).map((h): Item => ({ block: "condition", items: [{ block: "http_header", items: [["http_header_name", str(h.name)], ["values", refs(h.values.map(str))]] }] })),
      ]);
    }
  }
  // -- AWS WAF
  // Web ACLs and IP sets for CloudFront have to be in us-east-1 (see `scopeOf`). Since its version 6 the provider takes a Region per resource.
  const inScope = (x: { scope?: WafScope }): Item[] => (scopeOf(x) === "cloudfront" ? [["region", str(CLOUDFRONT_WAF_REGION)], ["scope", str("CLOUDFRONT")]] : [["scope", str("REGIONAL")]]);
  for (const x of t.ipSets) resource(ipSet(x), [["name", str(x.name)], ...inScope(x), ["ip_address_version", str("IPV4")], ["addresses", refs(x.addresses.map(str))], tagsOf(x.tags)]);
  const doing = (block: string, to: WafAction | "none"): Item => ({ block, items: [{ block: to, items: [] }] });
  const visibility = (name: string): Item => ({ block: "visibility_config", items: [["cloudwatch_metrics_enabled", true], ["metric_name", str(wafMetric(name))], ["sampled_requests_enabled", true]] });
  for (const a of t.webAcls) resource(webAcl(a), [
    ["name", str(a.name)], ...inScope(a), tagsOf(a.tags), doing("default_action", a.defaultAction),
    ...a.rules.map((r): Item => ({ block: "rule", items: [
      ["name", str(r.name)], ["priority", r.priority],
      ...(r.type === "own" ? [doing("action", r.action), wafStatement(r.statements, (id) => `${ipSet(t.ipSets.find((x) => x.id === id)!)}.arn`)]
        : [doing("override_action", r.overrideToCount ? "count" : "none"), { block: "statement", items: [{ block: "managed_rule_group_statement", items: [["vendor_name", str("AWS")], ["name", str(r.group)], ...Object.entries(r.ruleActions).map(([name, to]): Item => ({ block: "rule_action_override", items: [["name", str(name)], doing("action_to_use", to)] }))] }] } as Item]),
      visibility(r.name),
    ] })),
    visibility(a.name),
  ]);
  for (const l of t.loadBalancers) {
    const a = t.webAcls.find((x) => x.id === l.webAclId);
    if (a) resource(`aws_wafv2_web_acl_association.${balancer(l).split(".")[1]}`, [["resource_arn", `${balancer(l)}.arn`], ["web_acl_arn", `${webAcl(a)}.arn`]]);
  }
  if (t.buckets.length) comment(BUCKET_TEXT);
  for (const b of t.buckets) resource(bucket(b), [["bucket", str(b.id)], tagsOf(b.tags)]);
  for (const b of t.buckets) if (b.objects?.length) comment(OBJECTS_TEXT(b, b.objects.length));

  // -- CloudFront
  if (t.distributions.length) comment(DISTRIBUTION_TEXT);
  const behavior = (b: CacheBehavior): Item[] => [
    ["target_origin_id", str(b.originId)], ["viewer_protocol_policy", str(b.viewerProtocol)], ["allowed_methods", refs(allowedMethods(b).map(str))], ["cached_methods", refs(["GET", "HEAD"].map(str))],
    ["cache_policy_id", str(CLOUDFRONT_POLICIES.CachingDisabled)], ["origin_request_policy_id", b.originRequestPolicy && str(CLOUDFRONT_POLICIES[b.originRequestPolicy])],
  ];
  for (const d of t.distributions) {
    const name = distribution(d).split(".")[1];
    const edgeAcl = t.webAcls.find((a) => a.id === d.webAclId);
    const origins = d.origins.map((o, n): Item => {
      const l = originBalancer(t, o), b = originBucket(t, o);
      const control = o.type === "bucket" && o.accessControl ? `aws_cloudfront_origin_access_control.${name}_${n + 1}` : undefined;
      if (!l && !b) comment(GONE_ORIGIN_TEXT(d, o.domainName));
      if (control) resource(control, [["name", str(`packetwalk-${d.id}-${n + 1}`)], ["origin_access_control_origin_type", str("s3")], ["signing_behavior", str("always")], ["signing_protocol", str("sigv4")]]);
      return { block: "origin", items: [
        ["origin_id", str(o.id)], ["domain_name", l ? `${balancer(l)}.dns_name` : b ? `${bucket(b)}.bucket_regional_domain_name` : str(o.domainName)], ["origin_path", o.path && str(o.path)], ["origin_access_control_id", control && `${control}.id`],
        ...(o.type === "bucket" ? [] : (o.customHeaders ?? []).map((h): Item => ({ block: "custom_header", items: [["name", str(h.name)], ["value", str(h.value)]] }))),
        ...(o.type === "bucket" ? [] : [{ block: "custom_origin_config", items: [["origin_protocol_policy", str(o.protocol)], ["http_port", o.httpPort], ["https_port", o.httpsPort], ["origin_ssl_protocols", refs([str("TLSv1.2")])]] } as Item]),
      ] };
    });
    resource(distribution(d), [
      ["enabled", d.enabled], ["comment", d.comment && str(d.comment)], ["default_root_object", d.defaultRootObject && str(d.defaultRootObject)], ["web_acl_id", edgeAcl && `${webAcl(edgeAcl)}.arn`], tagsOf(d.tags), ...origins,
      { block: "default_cache_behavior", items: behavior(d.defaultBehavior) }, ...d.behaviors.map((b): Item => ({ block: "ordered_cache_behavior", items: [["path_pattern", str(b.pathPattern)], ...behavior(b)] })),
      // The provider requires both. They say what's the case without them.
      { block: "restrictions", items: [{ block: "geo_restriction", items: [["restriction_type", str("none")]] }] }, { block: "viewer_certificate", items: [["cloudfront_default_certificate", true]] },
    ]);
  }
  for (const b of t.buckets) {
    const readers = readersOf(t, b), gone = (b.readableBy?.length ?? 0) - readers.length;
    if (gone) comment(goneReaderText(b, gone));
    const policy = bucketPolicyFor({ id: b.id, readableBy: readers }, (id) => `\${${distribution(t.distributions.find((d) => d.id === id)!)}.arn}`);
    if (policy) resource(`aws_s3_bucket_policy.${bucket(b).split(".")[1]}`, [["bucket", `${bucket(b)}.id`], ["policy", `jsonencode(${JSON.stringify(policy, null, 2)})`]]);
  }

  // -- IAM. The account number in an ARN becomes that of the account it's deployed in.
  const iamPolicy = names("aws_iam_policy", "policy"), iamUser = names("aws_iam_user", "user"), iamRole = names("aws_iam_role", "role");
  const organization = exportedOrganization(t), members = organization ? memberAccounts(organization) : [];
  const unit = names("aws_organizations_organizational_unit", "ou"), accountOf = names("aws_organizations_account", "account"), scp = names("aws_organizations_policy", "scp");
  /** Member accounts by number, so that a policy that names one gets the number of the account that's made. */
  const member = new Map(members.map((a) => [a.id, accountOf(named(a))])), memberNumbers = new RegExp(member.size ? [...member.keys()].join("|") : "$^", "g");
  const REFERENCE = "\u0000";
  /** A policy as an argument. A text that starts with REFERENCE is an expression, not a text. */
  const json = (document: unknown): string => {
    const text = JSON.stringify(document, null, 2).replace(/"(?:[^"\\]|\\.)*"/g, (x) => { const s = JSON.parse(x) as string; return s.startsWith(REFERENCE) ? s.slice(1) : str(s).replaceAll(currentAccountId(t), "${data.aws_caller_identity.current.account_id}").replace(memberNumbers, (id) => `\${${member.get(id)}.id}`); });
    return `jsonencode(${text})`;
  };
  const documents: unknown[] = [t.iamPolicies.map(defaultDocument), t.iamRoles.map((r) => exportedTrust(t, r, () => "").document), organization?.policies.map((p) => JSON.parse(p.document))];
  let account = false;
  mapTexts(documents, (s) => { account ||= inThisAccount(t, s); });
  if (account) out.push("", 'data "aws_caller_identity" "current" {}');
  if (organization) {
    const org = "aws_organizations_organization.organization", attachment = uniqueNames(identifier);
    const target = (id: string): string => { const u = organization.units.find((x) => x.id === id); return u ? `${unit(named(u))}.id` : id === ACCOUNT_ID ? `${org}.master_account_id` : member.has(id) ? `${member.get(id)}.id` : `${org}.roots[0].id`; };
    organizationNotes(organization).forEach(comment);
    resource(org, [["feature_set", str("ALL")], ["enabled_policy_types", organization.scpsEnabled ? refs([str("SERVICE_CONTROL_POLICY")]) : undefined]]);
    for (const u of organization.units) resource(unit(named(u)), [["name", str(u.name)], ["parent_id", target(u.parentId)]]);
    for (const a of members) { const role = memberRoleName(t, a); resource(accountOf(named(a)), [["name", str(a.name)], ["email", str(a.email)], ["parent_id", target(a.parentId)], ["role_name", role && str(role)]]); }
    for (const p of organization.policies) {
      resource(scp(named(p)), [["name", str(p.name)], ["description", p.description && str(p.description)], ["type", str("SERVICE_CONTROL_POLICY")], ["content", json(JSON.parse(p.document))], dependsOn(org)]);
      for (const id of scpTargets(organization, p.id)) resource(`aws_organizations_policy_attachment.${attachment(`${p.name} ${named({ id, name: organization.units.find((x) => x.id === id)?.name ?? organization.accounts.find((x) => x.id === id)?.name ?? "root" }).tags[0].value}`)}`, [["policy_id", `${scp(named(p))}.id`], ["target_id", target(id)]]);
    }
  }
  // -- Resource shares. "Use this resource to manage resource sharing within your organization, not the aws_organizations_organization resource with ram.amazonaws.com configured" (ram_sharing_with_organization page).
  const share = names("aws_ram_resource_share", "share"), shares = exportedShares(t), inShare = uniqueNames(identifier), sharedTo = uniqueNames(identifier), sharing = organization?.ramSharing ? "aws_ram_sharing_with_organization.sharing" : undefined;
  const sharedWith = new Map(organization ? [] : shares.flatMap((s) => s.principals).map((p) => [p.id, { p, name: "" }]));
  for (const x of sharedWith.values()) { x.name = abroadNames(`share with ${x.p.name}`); variable(x.name, principalText(x.p)); }
  if (sharing) resource(sharing, [dependsOn("aws_organizations_organization.organization")]);
  else if (shares.length) comment("Resource shares: sharing with AWS Organizations has to be enabled first, in the management account.");
  for (const { share: s, principals, gone } of shares) {
    const address = share(s), name = address.split(".")[1];
    if (gone.length) comment(goneText(s, gone));
    resource(address, [["name", str(s.name)], ["allow_external_principals", false], tagsOf(s.tags)]);
    for (const id of s.transitGatewayIds) { const g = tgw(t.transitGateways.find((x) => x.id === id)!); resource(`aws_ram_resource_association.${inShare(`${name} ${g.split(".")[1]}`)}`, [["resource_arn", `${g}.arn`], ["resource_share_arn", `${address}.arn`]]); }
    for (const p of principals) resource(`aws_ram_principal_association.${sharedTo(`${name} ${p.name}`)}`, [
      ["principal", sharedWith.has(p.id) ? `var.${sharedWith.get(p.id)!.name}` : p.kind === "account" ? (p.id === ACCOUNT_ID ? "aws_organizations_organization.organization.master_account_id" : `${member.get(p.id)}.id`) : p.kind === "ou" ? `${unit(named(p))}.arn` : "aws_organizations_organization.organization.arn"],
      ["resource_share_arn", `${address}.arn`], dependsOn(sharing),
    ]);
  }
  if (policiesNameIds(t)) comment(POLICY_IDS_TEXT);
  for (const p of t.iamPolicies) {
    if (p.versions.length > 1) comment(POLICY_VERSIONS_TEXT(p));
    resource(iamPolicy(p), [["name", str(p.name)], ["description", p.description && str(p.description)], ["policy", json(defaultDocument(p))], tagsOf(p.tags)]);
  }
  const policyAttachment = { user: uniqueNames(identifier), role: uniqueNames(identifier) };
  const attachedTo = new Map<string, string[]>();
  const attach = (kind: "user" | "role", address: string, arns: string[]) => arns.forEach((arn) => {
    const p = t.iamPolicies.find((x) => arnOfPolicy(x) === arn), attachment = `aws_iam_${kind}_policy_attachment.${policyAttachment[kind](`${address.split(".")[1]} ${arn.split("/").pop()}`)}`;
    attachedTo.set(address, [...(attachedTo.get(address) ?? []), attachment]);
    resource(attachment, [[kind, `${address}.name`], ["policy_arn", p ? `${iamPolicy(p)}.arn` : str(arn)]]);
  });
  for (const u of t.iamUsers) { resource(iamUser(u), [["name", str(u.name)], tagsOf(u.tags)]); attach("user", iamUser(u), u.policyArns); }
  for (const r of t.iamRoles) {
    const { document, notes } = exportedTrust(t, r, (x) => `${REFERENCE}${isRole(x) ? iamRole(x) : iamUser(x)}.arn`);
    notes.forEach(comment);
    resource(iamRole(r), [["name", str(r.name)], ["description", r.description && str(r.description)], ["assume_role_policy", json(document)], tagsOf(r.tags)]);
    attach("role", iamRole(r), r.policyArns);
  }
  // -- CodeCommit and CodePipeline: codecommit_repository and codepipeline pages. A pipeline runs at once, so it waits for its role's policies.
  const repository = names("aws_codecommit_repository", "repository"), pipeline = names("aws_codepipeline", "pipeline");
  for (const r of t.repositories) {
    repositoryNotes(r).forEach(comment);
    resource(repository(r), [["repository_name", str(r.name)], ["description", r.description && str(r.description)], tagsOf(r.tags)]);
  }
  pipelineNotes(t).forEach(comment);
  const roleOf = (arn: string): string => iamRole(t.iamRoles.find((r) => arnOfIdentity(r) === arn)!);
  const configured = (key: string, value: string): string => { const r = key === "RepositoryName" && t.repositories.find((x) => x.name === value); return r ? `${repository(r)}.repository_name` : key === "RoleArn" ? `${roleOf(value)}.arn` : str(value); };
  for (const p of exportedPipelines(t)) {
    const store = t.buckets.find((b) => b.id === p.artifactBucket), roles = [p.roleArn, ...p.stages.flatMap((s) => s.actions.flatMap((a) => (a.kind === "change-set" ? [a.roleArn] : [])))].map(roleOf);
    resource(pipeline(p), [
      ["name", str(p.name)], ["role_arn", `${roleOf(p.roleArn)}.arn`], tagsOf(p.tags),
      { block: "artifact_store", items: [["type", str("S3")], ["location", store ? `${bucket(store)}.bucket` : str(p.artifactBucket!)]] },
      ...p.stages.map((s): Item => ({ block: "stage", items: [["name", str(s.name)], ...s.actions.map(writtenAction).map((a): Item => ({ block: "action", items: [
        ["name", str(a.name)], ["category", str(a.category)], ["owner", str("AWS")], ["provider", str(a.provider)], ["version", str("1")], ["run_order", a.runOrder],
        ["input_artifacts", a.inputs.length ? refs(a.inputs.map(str)) : undefined], ["output_artifacts", a.outputs.length ? refs(a.outputs.map(str)) : undefined],
        ["configuration", a.configuration.length ? `{\n${a.configuration.map(([k, v]) => `  ${k.padEnd(Math.max(...a.configuration.map(([x]) => x.length)))} = ${configured(k, v)}`).join("\n")}\n}` : undefined],
      ] }))] })),
      dependsOn(roles.flatMap((r) => attachedTo.get(r) ?? [])),
    ]);
  }

  return [
    "# Generated by PacketWalk. Deploy with:",
    "#   terraform init",
    "#   terraform apply",
    "",
    "terraform {",
    "  required_providers {",
    "    aws = {",
    '      source  = "hashicorp/aws"',
    // The version whose arguments this file was checked against. Older ones lack regional NAT gateways.
    '      version = "~> 6.25"',
    "    }",
    "  }",
    "}",
    "",
    'provider "aws" {',
    `  region = ${str(REGION.code)}`,
    "}",
    ...(t.instances.length ? ["", 'variable "instance_type" {', "  type    = string", `  default = ${str(INSTANCE_TYPE)}`, "}"] : []),
    ...out,
    "",
  ].join("\n");
}
