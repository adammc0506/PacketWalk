// A Terraform configuration for the hashicorp/aws provider back into a network. As with CloudFormation, every resource is made with the action that makes it in the console, so what AWS refuses there is refused here, with the line it's on.
// Argument names, defaults and attributes come from each resource's page under https://registry.terraform.io/providers/hashicorp/aws/latest/docs/resources/ (the ones named at the top of terraform.ts), and "page" below is that page.
// Where a resource is the same thing as a CloudFormation type, it goes through that type's handler, with `Arguments` turning the names around. Reading the language is in terraformConfig.ts.
import { ACCOUNT_ID } from "./accounts";
import { addRoute, distribution, handlersFor, listenerAction, LOAD_BALANCER_ZONES, made, notListening, notSimulated, originAccessControl, systemOf, virtualInterface, vpcEndpoint, waf } from "./cloudformationImport";
import { distributionArn } from "./cloudfront";
import { deployer, finished, randomPart, Refused, Stack, Waiting, type Deployment, type DeployItem, type ImportIssue, type ImportResult, type Json, type Made } from "./deployment";
import { associateDxGateway } from "./directConnect";
import { NO_DHCP_OPTIONS, privateDnsName, publicDnsName } from "./dns";
import { associateAddress } from "./elasticIps";
import { associateVpcWithZone, createHostedZone, saveRecord } from "./hostedZones";
import { attachUserPolicy } from "./iam";
import { organizationArn, ruleArn } from "./iamActions";
import { attachRolePolicy } from "./iamRoles";
import { publicIpOf, runInstance, stopInstance } from "./instances";
import { associateGatewayRouteTable, attachInternetGateway, createInternetGateway } from "./internetGateways";
import { createLoadBalancer, createTargetGroup, loadBalancerArn, loadBalancerDnsName, networkHealthCheck, registerTargets, saveListenerRule, setLoadBalancerCrossZone, setTargetGroupAttributes, targetGroupArn } from "./loadBalancers";
import { addNetworkAclEntry, associateNetworkAcl, createNetworkAcl } from "./networkAcls";
import { attachScp, createOrganization, createScp } from "./organizations";
import { acceptPeeringConnection, createPeeringConnection, setPeeringDnsResolution } from "./peering";
import { pipelineFrom, repositoryFrom } from "./pipelineTemplates";
import { LeftOut, nodeSource, Properties, TemplateError, type Source } from "./properties";
import { createResourceShare, enableOrganizationSharing, updateResourceShare, type ResourceShareInput } from "./resourceShares";
import { addSecurityGroupRule, createSecurityGroup, type SecurityGroupRuleInput } from "./securityGroups";
import { AWS_PREFIX_LISTS } from "./services";
import { evaluator, neededBy, readConfiguration, Unknown, waitsOf, type ResourceBlock, type ResourceInstance, type Value } from "./terraformConfig";
import { AVAILABILITY_ZONES, REGION, type Direction, type HealthCheck, type Resource, type Tag } from "./topology";
import { createVpcAttachment, disassociateTgwRouteTable, setTgwPropagation } from "./transitGateways";
import { associateRouteTable, createRouteTable, setMainRouteTable, setTags } from "./vpc";
import { setEndpointRouteTables } from "./vpcEndpoints";
import { attachVpnGateway, setVgwRoutePropagation } from "./vpn";
import { CLOUDFRONT_WAF_REGION } from "./waf";
import type { YamlNode } from "../shared/yaml";

/** `VpcId` is `vpc_id`, `HTTPPort` is `http_port`. */
const snake = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toLowerCase();

/** The arguments of a resource or a block, asked for by their CloudFormation names. `spelling` has the ones that aren't simply written differently: by name, or by path where a name means two things. */
class Arguments extends Properties {
  constructor(source: Source, line: number, private spelling: Record<string, string> = {}, private standardTags: Tag[] = [], path = "", private from = "") { super(source, line, path); this.what = "argument"; }
  private spelled(key: string): string { return key.split(".").map((k) => this.spelling[this.from ? `${this.from}.${k}` : k] ?? this.spelling[k] ?? snake(k)).join("."); }
  called(key: string): string { return this.spelled(key); }
  protected name(key: string): string { return super.name(this.spelled(key)); }
  raw(key: string, count = true): YamlNode | undefined { return super.raw(this.spelled(key), count); }
  lineOf(key: string): number { return super.lineOf(this.spelled(key)); }
  protected make(n: YamlNode, path: string): Properties { return new Arguments(nodeSource(n, (x) => x, path), n.line, this.spelling, [], path, this.from ? `${this.from}.${this.asked}` : this.asked); }
  private asked = "";
  /** A block that can be there once is a list with one element. */
  inside(key: string): Properties | undefined {
    this.asked = key;
    const v = this.raw(key);
    if (v?.kind === "seq") {
      if (v.items.length > 1) throw new TemplateError(`There can be one ${this.name(key)} block.`, v.items[1].line);
      return v.items[0] && this.part(v.items[0], this.name(key));
    }
    return super.inside(key);
  }
  each = (key: string): Properties[] => { this.asked = key; return this.list(key).map((v) => this.part(v, this.name(key))); };
  keys(): string[] { const back = Object.fromEntries(Object.entries(this.spelling).map(([k, v]) => [v, k.split(".").pop()!])); return super.keys().map((k) => back[k] ?? k.replace(/(^|_)([a-z0-9])/g, (_, _1, c: string) => c.toUpperCase())); }
  /** "tags with matching keys will overwrite those defined at the provider-level". */
  tags(key: string): Tag[] {
    const v = this.raw(key);
    if (v && v.kind !== "map") throw new TemplateError(`${this.name(key)} is a map, such as { Name = "web" }.`, v.line);
    const own = v?.kind === "map" ? v.entries.map((e): Tag => { if (e.value.kind !== "scalar") throw new TemplateError(`The tag ${e.key} has to be a text.`, v.line); return { key: e.key, value: e.value.value }; }) : [];
    return [...this.standardTags.filter((t) => !own.some((o) => o.key === t.key)), ...own];
  }
  /** Laid out to be read, if there's room: the shortest limit on a policy's length is 2,048 characters, and some count the spaces. */
  json(key: string): string { const given = super.json(key); try { const open = JSON.stringify(JSON.parse(given), null, 2); return open.length <= 2048 ? open : given; } catch { return given; } }
  namedSet(key: string, name: string): string[] | undefined { return this.each(key).find((x) => x.text("Key") === name)?.inside("IpSet")?.texts("Definition"); }
}

interface Item extends DeployItem { instance: ResourceInstance; type: string; name: string }
type Handler = (s: Stack, p: Arguments, r: Item) => Made;
interface Kind { make: Handler; spelling?: Record<string, string> }

const as = (service: string, type: string, spelling: Record<string, string> = {}, more: (s: Stack, m: Made, p: Arguments) => Made["attributes"] = () => ({})): Kind => ({ spelling, make: (s, p, r) => { const m = handlersFor(service)![type](s, p, { id: r.id, type: r.type, line: r.line, dependsOn: [], node: { kind: "map", line: r.line, col: 1, entries: [] }, comment: "" }); return { ...m, attributes: { ...m.attributes, ...more(s, m, p) } }; } });
const own = (make: Handler, spelling: Record<string, string> = {}): Kind => ({ make, spelling });
/** Its ARN is its id too. */
const arnIsId = (_: Stack, m: Made) => ({ id: () => m.ref, arn: () => m.ref });
const ec2Arn = (kind: string) => (_: Stack, m: Made) => ({ arn: () => `arn:aws:ec2:${REGION.code}:${ACCOUNT_ID}:${kind}/${m.id}` });
const OWNED = { owner_id: () => ACCOUNT_ID };
/** The two that nearly every EC2 resource has. */
const arnAndOwner = (kind: string) => (s: Stack, m: Made) => ({ ...ec2Arn(kind)(s, m), ...OWNED });
const PEER = "one of cidr_blocks, prefix_list_ids, security_groups and self";

/** "-1" and "all" are every protocol, and then "from_port and to_port" don't count (security_group and vpc_security_group_ingress_rule pages). AWS has ports for TCP and UDP, and types for ICMP; for other protocols it ignores them. */
function trafficOf(p: Arguments, protocolKey: string): Pick<SecurityGroupRuleInput, "protocol" | "from" | "to"> {
  const given = p.need(protocolKey).toLowerCase(), protocol = given === "all" ? "-1" : given, [from, to] = [p.number("FromPort"), p.number("ToPort")];
  return ["tcp", "udp", "icmp", "6", "17", "1"].includes(protocol) ? { protocol, from, to } : { protocol };
}
/** The rules of one block: it can name several sources, and each is a rule of its own. */
function rulesOf(s: Stack, p: Arguments, groupId: string, legacy = false): SecurityGroupRuleInput[] {
  const traffic = trafficOf(p, "Protocol"), description = p.text("Description"), lists = [...p.texts("CidrBlocks").map((cidr) => ({ cidr })), ...p.texts("PrefixListIds").map((prefixListId) => ({ prefixListId }))];
  const groups = [...(legacy ? [p.text("SourceSecurityGroupId") ?? []].flat() : p.texts("SecurityGroups")), ...(p.flag("Self") ? [groupId] : [])], peers = [...lists, ...groups.map((id) => ({ groupId: id }))];
  if (p.texts("Ipv6CidrBlocks").length) { s.notes.add("IPv6 isn't simulated, so rules for IPv6 addresses are left out."); if (!peers.length && legacy) throw notSimulated("a rule for IPv6 only", p.line); }
  // "If nothing is specified, traffic will be blocked".
  else if (!peers.length && legacy) throw new TemplateError(`A rule needs a source or destination: ${PEER.replace("security_groups", "source_security_group_id")}.`, p.line);
  return peers.map((peer) => ({ ...traffic, description, peer }));
}
const addRules = (s: Stack, p: Arguments, id: string) => { for (const [key, direction] of [["Ingress", "inbound"], ["Egress", "outbound"]] as const) for (const x of p.each(key)) for (const rule of rulesOf(s, x as Arguments, id)) s.act((t) => addSecurityGroupRule(t, id, direction, rule)); };

const securityGroupRule = (direction: Direction): Kind => own((s, p) => {
  const keys = { CidrIpv4: "cidr", PrefixListId: "prefixListId", ReferencedSecurityGroupId: "groupId" } as const, given = (Object.keys(keys) as (keyof typeof keys)[]).filter((k) => p.has(k));
  if (!given.length) throw notSimulated("a rule without cidr_ipv4, prefix_list_id or referenced_security_group_id", p.line);
  if (given.length > 1) throw new TemplateError(`A rule names one source or destination, not ${given.map((k) => p.called(k)).join(" and ")}.`, p.line);
  const traffic = trafficOf(p, "IpProtocol"), all = p.text("IpProtocol") === "-1";
  // "Note that if ip_protocol is set to -1 [...] from_port and to_port values should not be defined", and "required unless ip_protocol is set to -1 or icmpv6".
  if (all && (p.has("FromPort") || p.has("ToPort"))) s.notes.add("A rule with ip_protocol \"-1\" is for all ports. The provider's documentation says to leave from_port and to_port out then.");
  if (!all && (!p.has("FromPort") || !p.has("ToPort"))) throw p.missing(p.has("FromPort") ? "ToPort" : "FromPort");
  const id = s.act((t) => addSecurityGroupRule(t, p.need("SecurityGroupId"), direction, { ...traffic, description: p.text("Description"), peer: { [keys[given[0]]]: p.need(given[0]) } as unknown as SecurityGroupRuleInput["peer"] }));
  return made(id, { ...ec2Arn("security-group-rule")(s, made(id)), security_group_rule_id: () => id });
});

/** A rule in a network ACL, in a block or on its own: the two spell it differently, and only in a block icmp_type and icmp_code have a default, 0. "If using the -1 'all' protocol, you must specify a from and to port of 0." */
function entryIn(s: Stack, p: Arguments, acl: string, direction: Direction, standardIcmp?: number): number {
  const given = p.need("Protocol").toLowerCase(), protocol = given === "all" ? "-1" : given, icmp = ["icmp", "1"].includes(protocol), ports = ["tcp", "udp", "6", "17"].includes(protocol), number = p.needNumber("RuleNumber"), action = p.choice("RuleAction", ["allow", "deny"]);
  if (!action) throw p.missing("RuleAction");
  if (!p.has("CidrBlock")) throw notSimulated("a rule without cidr_block (IPv6)", p.line);
  const [from, to, type, code] = ["FromPort", "ToPort", "IcmpType", "IcmpCode"].map((k) => p.number(k));
  s.act((t) => addNetworkAclEntry(t, acl, direction, { number, protocol, from: icmp ? type ?? standardIcmp : ports ? from : undefined, to: icmp ? code ?? standardIcmp : ports ? to : undefined, cidr: p.need("CidrBlock"), action }));
  return number;
}
const ACL_SPELLING = { RuleNumber: "rule_no", RuleAction: "action" };
function aclParts(s: Stack, p: Arguments, id: string): void {
  for (const [key, direction] of [["Ingress", "inbound"], ["Egress", "outbound"]] as const) for (const x of p.each(key)) entryIn(s, x as Arguments, id, direction, 0);
  for (const subnet of p.texts("SubnetIds")) s.act((t) => associateNetworkAcl(t, subnet, id));
}

/** Routes in the table itself, and the gateways that propagate to it. */
function routesIn(s: Stack, p: Arguments, table: string): void {
  // A route to "local" is there already.
  for (const x of p.each("Route")) if (x.text("GatewayId") !== "local") addRoute(s, table, x);
  for (const gateway of p.texts("PropagatingVgws")) s.act((t) => setVgwRoutePropagation(t, table, gateway, true));
}
const ROUTE_SPELLING = { "Route.DestinationCidrBlock": "cidr_block" };

const vpcOf = (s: Stack, id: string) => s.t.vpcs.find((v) => v.id === id)!;
const shareOf = (s: Stack, arn: string): ResourceShareInput & { id: string } => { const id = s.id(arn), x = s.t.resourceShares.find((r) => r.id === id); if (!x) throw new Refused(`UnknownResourceException: The resource share ${arn} couldn't be found.`); return x; };

const forElb = { Name: "name", TargetGroupArn: "target_group_arn", FixedResponseConfig: "fixed_response", ForwardConfig: "forward", TargetGroups: "target_group", DefaultActions: "default_action", Actions: "action" };
/** Inside a forward block a target group's ARN is just `arn`. */
const elbSpelling = { ...forElb, "DefaultActions.ForwardConfig.TargetGroups.TargetGroupArn": "arn", "Actions.ForwardConfig.TargetGroups.TargetGroupArn": "arn" };

/** By the last part of a type's name. */
const KINDS: Record<string, Kind> = {
  vpc: as("EC2", "VPC", {}, (s, m) => { const main = vpcOf(s, m.id!).mainRouteTableId; return { ...ec2Arn("vpc")(s, m), ...OWNED, dhcp_options_id: () => { const d = vpcOf(s, m.id!).dhcpOptionsId; return d === NO_DHCP_OPTIONS ? "default" : d; }, default_route_table_id: () => main, main_route_table_id: () => vpcOf(s, m.id!).mainRouteTableId, default_network_acl_id: () => vpcOf(s, m.id!).defaultNetworkAclId, default_security_group_id: m.attributes!.DefaultSecurityGroup }; }),
  vpc_ipv4_cidr_block_association: as("EC2", "VPCCidrBlock"),
  subnet: as("EC2", "Subnet", {}, arnAndOwner("subnet")),
  internet_gateway: own((s, p) => {
    const id = s.act((t) => createInternetGateway(t)), vpc = p.text("VpcId");
    if (vpc) s.act((t) => attachInternetGateway(t, id, vpc));
    s.tag(id, p);
    return made(id, arnAndOwner("internet-gateway")(s, made(id)));
  }),
  internet_gateway_attachment: as("EC2", "VPCGatewayAttachment"),
  route_table: own((s, p) => {
    const vpc = p.need("VpcId"), id = s.act((t) => createRouteTable(t, { vpcId: vpc }));
    routesIn(s, p, id); s.tag(id, p);
    return made(id, arnAndOwner("route-table")(s, made(id)));
  }, ROUTE_SPELLING),
  // "When the provider first adopts a default route table, it immediately removes all defined routes. It then proceeds to create any routes specified in the configuration."
  default_route_table: own((s, p) => {
    const id = p.need("DefaultRouteTableId");
    s.change("routeTables", id, (r) => ({ ...r, routes: [] }));
    routesIn(s, p, id); s.tag(id, p);
    return made(id, { ...arnAndOwner("route-table")(s, made(id)), vpc_id: () => s.t.routeTables.find((r) => r.id === id)?.vpcId });
  }, ROUTE_SPELLING),
  route: as("EC2", "Route"),
  // "Please note that one of either subnet_id or gateway_id is required."
  route_table_association: own((s, p) => {
    const table = p.need("RouteTableId"), subnet = p.text("SubnetId"), gateway = p.text("GatewayId");
    if (!subnet === !gateway) throw new TemplateError("Give either subnet_id or gateway_id.", p.line);
    if (gateway && !gateway.startsWith("igw-")) throw notSimulated("a gateway route table for a virtual private gateway", p.lineOf("GatewayId"));
    s.act((t) => (gateway ? associateGatewayRouteTable(t, gateway, table) : associateRouteTable(t, subnet!, table)));
    return { ref: `rtbassoc|${subnet ?? gateway}` };
  }),
  main_route_table_association: own((s, p) => {
    const vpc = p.need("VpcId"), table = p.need("RouteTableId"), was = s.t.vpcs.find((v) => v.id === vpc)?.mainRouteTableId;
    s.act((t) => setMainRouteTable(t, table));
    return { ref: `rtbassoc|${vpc}`, attributes: { original_route_table_id: () => was } };
  }),
  // "By default, AWS creates an ALLOW ALL egress rule when creating a new Security Group inside of a VPC. [...] this provider will remove this default rule".
  security_group: own((s, p, r) => {
    const vpc = p.text("VpcId");
    if (!vpc) throw new TemplateError("The argument vpc_id is missing. Without it AWS takes the default VPC, and PacketWalk has none.", p.line);
    // "Defaults to Managed by Terraform. Cannot be """.
    const id = s.act((t) => createSecurityGroup(t, { vpcId: vpc, name: s.named(p, "Name", r), description: p.text("Description") ?? "Managed by Terraform" }));
    s.change("securityGroups", id, (g) => ({ ...g, outbound: [] }));
    addRules(s, p, id); s.tag(id, p);
    return made(id, { ...ec2Arn("security-group")(s, made(id)), owner_id: () => ACCOUNT_ID, name: () => s.t.securityGroups.find((g) => g.id === id)?.name });
  }),
  // "it immediately removes all ingress and egress rules in the Security Group. It then creates any rules specified in the configuration."
  default_security_group: own((s, p) => {
    const vpc = p.need("VpcId"), id = s.t.securityGroups.find((g) => g.vpcId === vpc && g.name === "default")?.id;
    if (!id) throw new Refused(`InvalidVpcID.NotFound: The vpc ID '${vpc}' does not exist`);
    s.change("securityGroups", id, (g) => ({ ...g, inbound: [], outbound: [] }));
    addRules(s, p, id); s.tag(id, p);
    return made(id, { ...arnAndOwner("security-group")(s, made(id)), name: () => "default", description: () => s.t.securityGroups.find((g) => g.id === id)?.description });
  }),
  vpc_security_group_ingress_rule: securityGroupRule("inbound"),
  vpc_security_group_egress_rule: securityGroupRule("outbound"),
  security_group_rule: own((s, p) => {
    const type = p.need("Type"), group = p.need("SecurityGroupId");
    if (type !== "ingress" && type !== "egress") throw new TemplateError(`type has to be ingress or egress, not '${type}'.`, p.lineOf("Type"));
    p.needNumber("FromPort"); p.needNumber("ToPort");
    let id = "";
    const rules = rulesOf(s, p, group, true);
    for (const rule of rules) id = s.act((t) => addSecurityGroupRule(t, group, type === "ingress" ? "inbound" : "outbound", rule));
    // "If the aws_security_group_rule resource has a single source or destination then this is the AWS Security Group Rule resource ID. Otherwise it is empty."
    return { ref: id, attributes: { security_group_rule_id: () => (rules.length === 1 ? id : "") } };
  }),
  network_acl: own((s, p) => { const vpc = p.need("VpcId"), id = s.act((t) => createNetworkAcl(t, { vpcId: vpc })); aclParts(s, p, id); s.tag(id, p); return made(id, arnAndOwner("network-acl")(s, made(id))); }, ACL_SPELLING),
  // "it immediately removes all rules in the ACL. It then proceeds to create any rules specified in the configuration."
  default_network_acl: own((s, p) => {
    const id = p.need("DefaultNetworkAclId");
    s.change("networkAcls", id, (a) => ({ ...a, inbound: [], outbound: [] }));
    aclParts(s, p, id); s.tag(id, p);
    return made(id, { ...arnAndOwner("network-acl")(s, made(id)), vpc_id: () => s.t.networkAcls.find((a) => a.id === id)?.vpcId });
  }, ACL_SPELLING),
  network_acl_rule: own((s, p) => { const acl = p.need("NetworkAclId"), egress = p.flag("Egress") ?? false; return { ref: `${acl}|${entryIn(s, p, acl, egress ? "outbound" : "inbound")}|${egress}` }; }),
  network_acl_association: as("EC2", "SubnetNetworkAclAssociation"),
  ec2_managed_prefix_list: as("EC2", "PrefixList", { PrefixListName: "name", Entries: "entry" }, (s, m) => ({ version: () => String(s.t.prefixLists.find((x) => x.id === m.id)!.version) })),
  vpc_dhcp_options: as("EC2", "DHCPOptions", {}, arnAndOwner("dhcp-options")),
  vpc_dhcp_options_association: as("EC2", "VPCDHCPOptionsAssociation"),
  vpc_peering_connection: own((s, p) => {
    const owner = p.text("PeerOwnerId"), region = p.text("PeerRegion"), accept = p.flag("AutoAccept") ?? false;
    if (owner && owner !== ACCOUNT_ID) throw notSimulated("a VPC in another account", p.lineOf("PeerOwnerId"));
    if (region && region !== REGION.code) throw notSimulated(`a VPC in ${region}`, p.lineOf("PeerRegion"));
    const id = s.act((t) => createPeeringConnection(t, { vpcId: p.need("VpcId"), peerVpcId: p.need("PeerVpcId") }));
    if (accept) s.act((t) => acceptPeeringConnection(t, id));
    // An accepter of its own may still do it.
    else s.last.push(() => { if (s.t.peeringConnections.find((x) => x.id === id)?.status === "pending-acceptance") s.notes.add("A peering connection without auto_accept waits to be accepted. Set it to true, or accept it on its page."); });
    peeringOptions(s, p, id); s.tag(id, p);
    return made(id, { accept_status: () => s.t.peeringConnections.find((x) => x.id === id)?.status });
  }),
  // Also for a connection inside one account. "Whether or not to accept the peering request. Defaults to false."
  vpc_peering_connection_accepter: own((s, p) => {
    const id = p.need("VpcPeeringConnectionId"), now = s.t.peeringConnections.find((x) => x.id === id);
    if (!now) throw new Refused(`InvalidVpcPeeringConnectionID.NotFound: The vpcPeeringConnection ID '${id}' does not exist`);
    if (p.flag("AutoAccept") && now.status !== "active") s.act((t) => acceptPeeringConnection(t, id));
    peeringOptions(s, p, id);
    if (p.has("Tags")) s.tag(id, p);
    // Seen from the accepter: its own VPC is `vpc_id`, and the peer is the requester.
    return { ref: id, attributes: { accept_status: () => s.t.peeringConnections.find((x) => x.id === id)?.status, vpc_id: () => now.accepterVpcId, peer_vpc_id: () => now.requesterVpcId, peer_owner_id: () => ACCOUNT_ID } };
  }),
  vpc_peering_connection_options: own((s, p) => { const id = p.need("VpcPeeringConnectionId"); peeringOptions(s, p, id); return { ref: id }; }),
  customer_gateway: as("EC2", "CustomerGateway", {}, ec2Arn("customer-gateway")),
  vpn_gateway: own((s, p, r) => { const m = KINDS_BASE.vpn_gateway.make(s, p, r), vpc = p.text("VpcId"); if (vpc) s.act((t) => attachVpnGateway(t, m.id!, vpc)); return m; }),
  vpn_gateway_attachment: as("EC2", "VPCGatewayAttachment"),
  vpn_connection: as("EC2", "VPNConnection", {}, (s, m) => ({ ...ec2Arn("vpn-connection")(s, m), ...Object.fromEntries([0, 1].map((n) => [`tunnel${n + 1}_address`, () => s.t.vpnConnections.find((c) => c.id === m.id)?.tunnels[n].outsideIp])), transit_gateway_attachment_id: () => s.t.transitGatewayVpnAttachments.find((a) => a.vpnConnectionId === m.id)?.id })),
  vpn_connection_route: as("EC2", "VPNConnectionRoute"),
  vpn_gateway_route_propagation: as("EC2", "VPNGatewayRoutePropagation", { RouteTableIds: "route_table_id" }),
  ec2_tag: own((s, p) => {
    const id = s.id(p.need("ResourceId")), key = p.need("Key"), value = p.text("Value") ?? "";
    const x = Object.values(s.t).flatMap((list) => (Array.isArray(list) ? (list as Resource[]) : [])).find((r) => r.id === id);
    if (!x) throw new Refused(`InvalidID: The ID '${id}' is not valid`);
    s.act((t) => setTags(t, id, [...x.tags.filter((g) => g.key !== key), { key, value }]));
    return { ref: `${id},${key}` };
  }),
  ec2_transit_gateway: as("EC2", "TransitGateway", {}, (s, m) => { const g = () => s.t.transitGateways.find((x) => x.id === m.id)!; return { ...ec2Arn("transit-gateway")(s, m), association_default_route_table_id: () => g().associationDefaultRouteTableId, propagation_default_route_table_id: () => g().propagationDefaultRouteTableId, owner_id: () => ACCOUNT_ID }; }),
  ec2_transit_gateway_vpc_attachment: own((s, p) => {
    const id = s.act((t) => createVpcAttachment(t, { transitGatewayId: p.need("TransitGatewayId"), vpcId: p.need("VpcId"), subnetIds: p.texts("SubnetIds"), applianceMode: p.choice("ApplianceModeSupport", ["enable", "disable"]) === "enable" }));
    // Both have the default true: the attachment gets the gateway's default tables, if it has them.
    const table = s.t.transitGatewayAttachments.find((a) => a.id === id)?.routeTableId;
    if (p.flag("TransitGatewayDefaultRouteTableAssociation") === false && table) s.act((t) => disassociateTgwRouteTable(t, table, id));
    if (p.flag("TransitGatewayDefaultRouteTablePropagation") === false) for (const r of s.t.transitGatewayRouteTables.filter((x) => x.propagatingIds.includes(id))) s.act((t) => setTgwPropagation(t, r.id, id, false));
    s.tag(id, p);
    return made(id, { ...ec2Arn("transit-gateway-attachment")(s, made(id)), vpc_owner_id: () => ACCOUNT_ID });
  }),
  ec2_transit_gateway_route_table: as("EC2", "TransitGatewayRouteTable", {}, ec2Arn("transit-gateway-route-table")),
  ec2_transit_gateway_route_table_association: as("EC2", "TransitGatewayRouteTableAssociation"),
  ec2_transit_gateway_route_table_propagation: as("EC2", "TransitGatewayRouteTablePropagation", {}, (_, m, p) => { const id = `${m.ref}_${p.need("TransitGatewayAttachmentId")}`; return { id: () => id }; }),
  ec2_transit_gateway_route: as("EC2", "TransitGatewayRoute"),
  instance: own((s, p, r) => {
    for (const key of ["NetworkInterface", "PrimaryNetworkInterface", "SecondaryNetworkInterface"]) if (p.has(key)) throw notSimulated("a network interface made apart", p.lineOf(key));
    // "If you are creating Instances in a VPC, use vpc_security_group_ids instead."
    if (p.has("SecurityGroups")) throw notSimulated("security_groups, which is for a default VPC. Use vpc_security_group_ids", p.lineOf("SecurityGroups"));
    const subnet = p.text("SubnetId");
    if (!subnet) throw new TemplateError("The argument subnet_id is missing. Without it AWS takes the default VPC, and PacketWalk has none.", p.line);
    p.text("InstanceType");
    const os = systemOf(s, p, r), id = s.act((t) => runInstance(t, { subnetId: subnet, os, securityGroupIds: p.texts("SecurityGroupIds"), privateIp: p.text("PrivateIp"), associatePublicIp: p.flag("AssociatePublicIpAddress") }));
    s.tag(id, p); notListening(s);
    const i = () => s.t.instances.find((x) => x.id === id)!;
    return made(id, { ...ec2Arn("instance")(s, made(id)), private_ip: () => i().networkInterface.privateIp, public_ip: () => publicIpOf(s.t, i()), private_dns: () => privateDnsName(i()), public_dns: () => publicDnsName(s.t, i()), primary_network_interface_id: () => i().networkInterface.id, availability_zone: () => s.t.subnets.find((x) => x.id === subnet)?.az });
  }, { ImageId: "ami", SecurityGroupIds: "vpc_security_group_ids" }),
  // Last, because a target has to be running when it's registered.
  ec2_instance_state: own((s, p) => { const id = p.need("InstanceId"), state = p.choice("State", ["running", "stopped"]); if (state === "stopped") s.last.push(() => s.act((t) => stopInstance(t, id))); return { ref: id }; }),
  eip: as("EC2", "EIP", { InstanceId: "instance" }, (s, m) => ({ id: () => m.id })),
  eip_association: own((s, p) => { const id = p.need("AllocationId"); if (p.has("NetworkInterfaceId")) throw notSimulated("an address for a network interface. Use instance_id", p.lineOf("NetworkInterfaceId")); s.act((t) => associateAddress(t, id, p.need("InstanceId"))); return { ref: `eipassoc|${id}` }; }),
  nat_gateway: as("EC2", "NatGateway", { PrivateIpAddress: "private_ip" }, (s, m) => { const n = () => s.t.natGateways.find((x) => x.id === m.id)!; return { public_ip: () => s.t.elasticIps.find((e) => e.natGatewayId === m.id)?.publicIp, private_ip: () => { const x = n(); return x.availabilityMode === "zonal" ? x.privateIp : undefined; }, network_interface_id: m.attributes!.EniId }; }),

  vpc_endpoint: own((s, p) => {
    // "Defaults to false. This argument can be specified only if private_dns_enabled is true."
    const inbound = p.inside("DnsOptions")?.flag("PrivateDnsOnlyForInboundResolverEndpoint") ?? false;
    const m = vpcEndpoint(s, p, inbound ? "OnlyInboundResolver" : "AllResolvers");
    // "Prefix list ID of the exposed AWS service. Applicable for endpoints of type Gateway."
    const e = s.t.vpcEndpoints.find((x) => x.id === m.id)!, service = p.need("ServiceName");
    return { ...m, attributes: { ...m.attributes, ...arnAndOwner("vpc-endpoint")(s, m), prefix_list_id: () => (e.type === "gateway" ? AWS_PREFIX_LISTS.find((x) => x.name === service)?.id : undefined) } };
  }, { PolicyDocument: "policy" }),
  vpc_endpoint_route_table_association: own((s, p) => {
    const id = p.need("VpcEndpointId"), table = p.need("RouteTableId"), e = s.t.vpcEndpoints.find((x) => x.id === id);
    s.act((t) => setEndpointRouteTables(t, id, [...(e?.type === "gateway" ? e.routeTableIds : []), table]));
    return { ref: `${id}|${table}` };
  }),

  route53_zone: own((s, p) => {
    const [first, ...more] = p.each("Vpc").map((v) => { v.choice("VpcRegion", [REGION.code]); return v.need("VpcId"); });
    if (!first) throw notSimulated("a public hosted zone, which is one without a vpc block", p.line);
    const id = s.act((t) => createHostedZone(t, { name: p.need("Name"), vpcId: first, comment: p.text("Comment") ?? "Managed by Terraform" }));
    for (const vpc of more) s.act((t) => associateVpcWithZone(t, id, vpc));
    s.tag(id, p);
    return made(id, { arn: () => `arn:aws:route53:::hostedzone/${id}`, zone_id: () => id, name: () => s.t.hostedZones.find((z) => z.id === id)?.name });
  }),
  route53_zone_association: own((s, p) => { const [zone, vpc] = [p.need("ZoneId"), p.need("VpcId")]; p.choice("VpcRegion", [REGION.code]); s.act((t) => associateVpcWithZone(t, zone, vpc)); return { ref: `${zone}:${vpc}` }; }),
  route53_record: own((s, p) => {
    const zone = p.need("ZoneId"), type = p.choice("Type", ["A", "CNAME"]), odd = ["Alias", "SetIdentifier", ...["Cidr", "Failover", "Geolocation", "Geoproximity", "Latency", "MultivalueAnswer", "Weighted"].map((x) => `${x}RoutingPolicy`)].find((k) => p.has(k));
    if (odd) throw notSimulated(`${p.called(odd)}. PacketWalk has A and CNAME records with simple routing`, p.lineOf(odd));
    if (!type) throw p.missing("Type");
    // fqdn: "built using the zone domain and name". A name that has the zone's already stays as it is.
    const given = (p.text("Name") ?? "").replace(/\.$/, "").toLowerCase(), domain = s.t.hostedZones.find((z) => z.id === zone)?.name ?? "", name = !given ? domain : given === domain || given.endsWith(`.${domain}`) ? given : `${given}.${domain}`;
    s.act((t) => saveRecord(t, zone, { name, type, ttl: p.needNumber("Ttl"), values: p.texts("Records") }));
    return { ref: `${zone}_${name}_${type}`, attributes: { fqdn: () => name } };
  }),
  route53_resolver_endpoint: as("Route53Resolver", "ResolverEndpoint", { IpAddresses: "ip_address" }),
  route53_resolver_rule: as("Route53Resolver", "ResolverRule", { TargetIps: "target_ip" }),
  route53_resolver_rule_association: as("Route53Resolver", "ResolverRuleAssociation"),

  lb_target_group: own((s, p, r) => {
    const targetType = p.choice("TargetType", ["instance", "ip"]), protocol = p.choice("Protocol", ["HTTP", "TCP", "UDP", "TCP_UDP"]), h = p.inside("HealthCheck");
    if (!protocol) throw p.missing("Protocol");
    p.choice("ProtocolVersion", ["HTTP1"]);
    // Without a health_check block AWS's own defaults apply. In one, the provider has its own: 3 checks each way, every 30 seconds, over HTTP. The others are AWS's.
    let healthCheck: Partial<HealthCheck> = protocol === "HTTP" ? {} : networkHealthCheck();
    if (h) {
      const known = <T extends object>(x: T): Partial<T> => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as Partial<T>;
      const over = h.choice("Protocol", ["HTTP", "TCP"]) ?? "HTTP", port = h.text("Port"), given = known({ path: h.text("Path") || undefined, matcher: h.text("Matcher") || undefined, timeout: h.number("Timeout"), port: port === undefined || port === "traffic-port" ? undefined : h.number("Port") });
      if (h.flag("Enabled") === false) throw notSimulated("a target group without health checks", h.lineOf("Enabled"));
      healthCheck = { ...(protocol !== "HTTP" ? networkHealthCheck(over) : over === "TCP" ? { protocol: over } : {}), healthyThreshold: h.number("HealthyThreshold") ?? 3, unhealthyThreshold: h.number("UnhealthyThreshold") ?? 3, interval: h.number("Interval") ?? 30, ...given };
    }
    const id = s.act((t) => createTargetGroup(t, { name: s.named(p, "Name", r, 32), vpcId: p.need("VpcId"), targetType, protocol, port: p.needNumber("Port"), healthCheck }));
    const zones = p.choice("LoadBalancingCrossZoneEnabled", ["true", "false", "use_load_balancer_configuration"]), client = p.flag("PreserveClientIp");
    s.act((t) => setTargetGroupAttributes(t, id, { crossZone: zones === undefined || zones === "use_load_balancer_configuration" ? undefined : zones === "true", preserveClientIp: client }));
    s.tag(id, p);
    const g = () => s.t.targetGroups.find((x) => x.id === id)!, arn = targetGroupArn(g());
    s.byArn.set(arn, id);
    return { ref: arn, id, attributes: { ...arnIsId(s, { ref: arn }), name: () => g().name, arn_suffix: () => arn.split(":").pop() } };
  }),
  lb_target_group_attachment: own((s, p) => {
    const group = s.id(p.need("TargetGroupArn")), target = p.need("TargetId"), port = p.number("Port");
    p.text("AvailabilityZone");
    s.act((t) => registerTargets(t, group, [{ id: target, port }]));
    return { ref: `${group}-${target}` };
  }),
  lb: own((s, p, r) => {
    const type = p.choice("LoadBalancerType", ["application", "network"]) ?? "application", mappings = p.each("SubnetMapping"), subnetIds = mappings.length ? mappings.map((m) => m.need("SubnetId")) : p.texts("Subnets");
    p.choice("IpAddressType", ["ipv4"]);
    if (!subnetIds.length) throw new TemplateError("Give the load balancer subnets or subnet_mapping blocks.", p.line);
    const vpcId = s.t.subnets.find((x) => x.id === subnetIds[0])?.vpcId ?? "", by = (key: string) => Object.fromEntries(mappings.flatMap((m) => { const v = m.text(key); return v ? [[m.need("SubnetId"), v]] : []; }));
    // Without any, a Network Load Balancer has none, and never will: they "cannot be added if none are currently present".
    const id = s.act((t) => createLoadBalancer(t, { type, name: s.named(p, "Name", r, 32), vpcId, subnetIds, scheme: p.flag("Internal") ? "internal" : "internet-facing", allocationIds: by("AllocationId"), privateIps: by("PrivateIpv4Address"), securityGroupIds: p.has("SecurityGroups") || type === "network" ? p.texts("SecurityGroups") : undefined }));
    // "For application load balancer this feature is always enabled (true) and cannot be disabled."
    if (p.flag("EnableCrossZoneLoadBalancing") && type === "network") s.act((t) => setLoadBalancerCrossZone(t, id, true));
    s.tag(id, p);
    const l = () => s.t.loadBalancers.find((x) => x.id === id)!, arn = loadBalancerArn(l());
    s.byArn.set(arn, id);
    return { ref: arn, id, attributes: { ...arnIsId(s, { ref: arn }), dns_name: () => loadBalancerDnsName(l()), zone_id: () => LOAD_BALANCER_ZONES[type], name: () => l().name, arn_suffix: () => arn.split(":loadbalancer/")[1], vpc_id: () => vpcId, security_groups: () => l().securityGroupIds } };
  }),
  lb_listener: as("ElasticLoadBalancingV2", "Listener", elbSpelling, arnIsId),
  lb_listener_rule: own((s, p) => {
    const listener = s.id(p.need("ListenerArn")), balancer = s.t.loadBalancers.find((l) => l.listeners.some((x) => x.id === listener));
    const hosts: string[] = [], paths: string[] = [], headers: { name: string; values: string[] }[] = [];
    for (const c of p.each("Condition")) {
      const strange = c.keys().find((k) => !["HostHeader", "PathPattern", "HttpHeader"].includes(k) && c.has(k));
      if (strange) throw notSimulated(`the condition ${c.called(strange)}. PacketWalk has host_header, path_pattern and http_header`, c.line);
      hosts.push(...(c.inside("HostHeader")?.texts("Values") ?? []));
      paths.push(...(c.inside("PathPattern")?.texts("Values") ?? []));
      const h = c.inside("HttpHeader");
      if (h) headers.push({ name: h.need("HttpHeaderName"), values: h.texts("Values") });
    }
    // "Leaving it unset will automatically set the rule with next available priority after currently existing highest rule."
    const priority = p.number("Priority") ?? Math.max(0, ...(balancer?.listeners.find((x) => x.id === listener)?.rules.map((x) => x.priority) ?? [])) + 1;
    const id = s.act((t) => saveListenerRule(t, balancer?.id ?? "", listener, { priority, hosts, paths, headers, action: listenerAction(s, p.each("Actions"), p.lineOf("Actions")) }));
    // "id - The ARN of the rule (matches arn)".
    const l = s.t.loadBalancers.find((x) => x.id === balancer!.id)!, arn = ruleArn(l, l.listeners.find((x) => x.id === listener)!, id);
    s.byArn.set(arn, id);
    return { ref: arn, id, attributes: arnIsId(s, { ref: arn }) };
  }, elbSpelling),

  wafv2_ip_set: inWaf("IPSet", {}),
  wafv2_web_acl: inWaf("WebACL", { IPSetReferenceStatement: "ip_set_reference_statement", Rules: "rule", Statements: "statement", TextTransformations: "text_transformation", RuleActionOverrides: "rule_action_override" }),
  wafv2_web_acl_association: as("WAFv2", "WebACLAssociation"),

  // The resource's id is what `terraform import` takes: the repository's name (codecommit_repository page). A pipeline is imported by its name too (codepipeline page).
  codecommit_repository: own((s, p) => { const m = repositoryFrom(s, p, "Description"); return { ...m, attributes: { ...m.attributes, id: m.attributes!.Name, repository_name: m.attributes!.Name } }; }),
  codepipeline: own((s, p, r) => { const m = pipelineFrom(s, p, r, true); return { ...m, attributes: { ...m.attributes, id: () => m.ref, name: () => m.ref } }; }, { Stages: "stage", Actions: "action", Triggers: "trigger" }),

  s3_bucket: as("S3", "Bucket", { BucketName: "bucket" }, (s, m) => ({ bucket: () => m.id, bucket_region: () => REGION.code, bucket_domain_name: m.attributes!.DomainName, bucket_regional_domain_name: m.attributes!.RegionalDomainName })),
  s3_bucket_policy: as("S3", "BucketPolicy", { PolicyDocument: "policy" }),
  cloudfront_origin_access_control: own((s, p) => originAccessControl(s, p)),
  cloudfront_distribution: own((s, p, r) => {
    const m = distribution(s, p, p, r, ["CachedMethods"]), geo = p.inside("Restrictions")?.inside("GeoRestriction")?.text("RestrictionType"), standard = p.inside("ViewerCertificate")?.flag("CloudfrontDefaultCertificate");
    if (geo !== "none") s.notes.add(`${r.id} (line ${r.line}): restrictions by country aren't simulated.`);
    if (!standard) s.notes.add(`${r.id} (line ${r.line}): certificates and domain names of your own aren't simulated. The distribution has its cloudfront.net name.`);
    return { ...m, attributes: { ...m.attributes, arn: () => distributionArn(s.t.distributions.find((d) => d.id === m.id)!) } };
  }, { Origins: "origin", "Origins.Id": "origin_id", OriginCustomHeaders: "custom_header", HeaderName: "name", HeaderValue: "value", CacheBehaviors: "ordered_cache_behavior" }),

  networkfirewall_rule_group: as("NetworkFirewall", "RuleGroup", { RuleGroupName: "name", StatelessRules: "stateless_rule", Sources: "source", Destinations: "destination", SourcePorts: "source_port", DestinationPorts: "destination_port", StatefulRules: "stateful_rule", RuleOptions: "rule_option" }, arnIsId),
  networkfirewall_firewall_policy: as("NetworkFirewall", "FirewallPolicy", { FirewallPolicyName: "name", StatelessRuleGroupReferences: "stateless_rule_group_reference", StatefulRuleGroupReferences: "stateful_rule_group_reference" }, arnIsId),
  // `firewall_status` has `sync_states`, with an `availability_zone` and an `attachment` with the `endpoint_id` in it.
  networkfirewall_firewall: as("NetworkFirewall", "Firewall", { FirewallName: "name", SubnetMappings: "subnet_mapping" }, (s, m) => ({ ...arnIsId(s, m), firewall_status: () => [{ sync_states: s.t.networkFirewalls.find((f) => f.id === m.id)!.interfaces.map((n) => ({ availability_zone: s.t.subnets.find((x) => x.id === n.subnetId)!.az, attachment: [{ endpoint_id: n.endpointId, subnet_id: n.subnetId }] })) }] })),

  dx_connection: as("DirectConnect", "Connection", { ConnectionName: "name" }, (_, m) => ({ arn: () => m.ref, owner_account_id: () => ACCOUNT_ID })),
  dx_gateway: as("DirectConnect", "DirectConnectGateway", { DirectConnectGatewayName: "name" }, (_, m) => ({ arn: () => m.ref, owner_account_id: () => ACCOUNT_ID })),
  dx_gateway_association: own((s, p) => {
    if (p.has("ProposalId")) throw notSimulated("an association with another account", p.lineOf("ProposalId"));
    const gateway = s.id(p.need("DxGatewayId")), other = p.need("AssociatedGatewayId"), vpc = s.t.vpnGateways.find((g) => g.id === other)?.vpcId;
    // "Defaults to the CIDR block of the VPC associated with the Virtual Gateway."
    const attachment = s.act((t) => associateDxGateway(t, gateway, other, p.has("AllowedPrefixes") || !vpc ? p.texts("AllowedPrefixes") : vpcOf(s, vpc).cidrs));
    return { ref: `${gateway}|${other}`, id: attachment || undefined, attributes: { id: () => `${gateway}|${other}`, transit_gateway_attachment_id: () => attachment || undefined } };
  }),
  dx_private_virtual_interface: interfaceOf(false),
  dx_transit_virtual_interface: interfaceOf(true),

  iam_policy: own((s, p, r) => { const m = KINDS_BASE.iam_policy.make(s, p, r); s.tag(m.id!, p); return m; }, { ManagedPolicyName: "name", PolicyDocument: "policy" }),
  iam_user: as("IAM", "User", { UserName: "name" }, (_, m) => ({ id: () => m.ref, unique_id: () => m.id })),
  iam_role: as("IAM", "Role", { RoleName: "name", AssumeRolePolicyDocument: "assume_role_policy" }, (_, m) => ({ id: () => m.ref, name: () => m.ref, unique_id: () => m.id })),
  iam_user_policy_attachment: own((s, p) => { const name = p.need("User"), arn = p.need("PolicyArn"); s.act((t) => attachUserPolicy(t, t.iamUsers.find((u) => u.name === name)?.id ?? name, arn)); return { ref: `${name}/${arn}` }; }),
  iam_role_policy_attachment: own((s, p) => { const name = p.need("Role"), arn = p.need("PolicyArn"); s.act((t) => attachRolePolicy(t, t.iamRoles.find((u) => u.name === name)?.id ?? name, arn)); return { ref: `${name}/${arn}` }; }),

  organizations_organization: own((s, p) => {
    p.choice("FeatureSet", ["ALL"]);
    const id = s.act(createOrganization), o = s.t.organization!, types = p.texts("EnabledPolicyTypes"), others = types.filter((x) => x !== "SERVICE_CONTROL_POLICY");
    if (others.length) s.notes.add(`Not simulated, so left out: the policy types ${others.join(", ")}.`);
    // See `createOrganization`: they're "automatically enabled in the root".
    if (!types.includes("SERVICE_CONTROL_POLICY")) s.notes.add("Service control policies are on, although enabled_policy_types doesn't have them: a new organization starts that way.");
    s.byArn.set(organizationArn(o, o.id), o.id);
    return made(id, { arn: () => organizationArn(o, o.id), master_account_id: () => ACCOUNT_ID, master_account_arn: () => organizationArn(o, ACCOUNT_ID), master_account_email: () => o.accounts.find((a) => a.id === ACCOUNT_ID)!.email, master_account_name: () => o.accounts.find((a) => a.id === ACCOUNT_ID)!.name, roots: () => [{ id: o.rootId, name: "Root" }] });
  }),
  organizations_organizational_unit: as("Organizations", "OrganizationalUnit"),
  organizations_account: as("Organizations", "Account", { AccountName: "name", ParentIds: "parent_id" }),
  organizations_policy: own((s, p) => {
    if ((p.text("Type") ?? "SERVICE_CONTROL_POLICY") !== "SERVICE_CONTROL_POLICY") throw notSimulated(`a policy of the type ${p.text("Type")}. PacketWalk has service control policies`, p.lineOf("Type"));
    const id = s.act((t) => createScp(t, { name: p.need("Name"), description: p.text("Description"), document: p.json("Content") }));
    return made(id, { arn: () => organizationArn(s.t.organization!, id) });
  }),
  organizations_policy_attachment: own((s, p) => { const [policy, target] = [p.need("PolicyId"), p.need("TargetId")]; s.act((t) => attachScp(t, policy, target)); return { ref: `${target}:${policy}` }; }),

  ram_sharing_with_organization: own((s) => { s.act(enableOrganizationSharing); return { ref: ACCOUNT_ID }; }),
  ram_resource_share: own((s, p) => {
    // "Defaults to false" here, unlike CloudFormation's.
    if (p.flag("AllowExternalPrincipals")) throw notSimulated("sharing outside the organization. Set allow_external_principals to false", p.lineOf("AllowExternalPrincipals"));
    const id = s.act((t) => createResourceShare(t, { name: p.need("Name"), transitGatewayIds: [], principals: [] })), arn = `arn:aws:ram:${REGION.code}:${ACCOUNT_ID}:resource-share/${id}`;
    s.tag(id, p); s.byArn.set(arn, id);
    return made(id, arnIsId(s, { ref: arn }), arn);
  }),
  ram_resource_association: own((s, p) => {
    const share = shareOf(s, p.need("ResourceShareArn")), arn = p.need("ResourceArn"), gateway = /:transit-gateway\/(tgw-[0-9a-f]+)$/.exec(arn)?.[1];
    if (!gateway) throw notSimulated("sharing something else than a transit gateway", p.lineOf("ResourceArn"));
    s.act((t) => updateResourceShare(t, share.id, { ...share, transitGatewayIds: [...share.transitGatewayIds, gateway] }));
    return { ref: `${share.id},${arn}` };
  }),
  ram_principal_association: own((s, p) => {
    const share = shareOf(s, p.need("ResourceShareArn")), principal = s.id(p.need("Principal"));
    s.act((t) => updateResourceShare(t, share.id, { ...share, principals: [...share.principals, principal] }));
    return { ref: `${share.id},${principal}` };
  }),
};
/** The same thing by an older name (lb page: "aws_alb is known as aws_lb. The functionality is identical"). */
for (const x of ["", "_listener", "_listener_rule", "_target_group", "_target_group_attachment"]) KINDS[`alb${x}`] = KINDS[`lb${x}`];
/** For handlers above that only add something. */
const KINDS_BASE = { vpn_gateway: as("EC2", "VPNGateway", {}, ec2Arn("vpn-gateway")), iam_policy: as("IAM", "ManagedPolicy", {}, arnIsId) };

/** "allow_remote_vpc_dns_resolution", for the side of each block (vpc_peering_connection_options page). */
function peeringOptions(s: Stack, p: Arguments, id: string): void {
  const now = s.t.peeringConnections.find((x) => x.id === id), [requester, accepter] = ["Requester", "Accepter"].map((k) => p.inside(k)?.flag("AllowRemoteVpcDnsResolution"));
  if (requester === undefined && accepter === undefined) return;
  if (!now) throw new Refused(`InvalidVpcPeeringConnectionID.NotFound: The vpcPeeringConnection ID '${id}' does not exist`);
  s.act((t) => setPeeringDnsResolution(t, id, { requester: requester ?? !!now.requesterDnsResolution, accepter: accepter ?? !!now.accepterDnsResolution }));
}
/** "To work with CloudFront, you must also specify the Region US East (N. Virginia)": with `region`, or a provider for it. */
function inWaf(type: "IPSet" | "WebACL", spelling: Record<string, string>): Kind {
  return own((s, p, r) => waf(p.text("Region") === CLOUDFRONT_WAF_REGION)[type](s, p, { id: r.id, type: r.type, line: r.line, dependsOn: [], node: { kind: "map", line: r.line, col: 1, entries: [] }, comment: "" }), spelling);
}
function interfaceOf(transit: boolean): Kind {
  return own((s, p) => {
    p.choice("AddressFamily", ["ipv4"]);
    const bgpAsn = p.number("BgpAsn") ?? p.number("BgpAsnLong");
    if (bgpAsn === undefined) throw p.missing("BgpAsn");
    const m = virtualInterface(s, p, transit, { bgpAsn, amazonAddress: p.text("AmazonAddress"), customerAddress: p.text("CustomerAddress") });
    // "id - The ID of the virtual interface", and "arn - The ARN of the virtual interface".
    return { ...m, attributes: { ...m.attributes, id: () => m.id, arn: () => m.ref } };
  }, { VirtualInterfaceName: "name", DirectConnectGatewayId: "dx_gateway_id", VirtualGatewayId: "vpn_gateway_id" });
}

/** What a CloudFormation type has under a name that the provider doesn't: "This object has no argument, nested block, or exported attribute" by that name. Compared with the provider's schema (6.25.0). */
const NOT_EXPORTED: Record<string, string[]> = {
  aws_vpc: ["vpc_id", "default_network_acl", "default_security_group"], aws_subnet: ["subnet_id"], aws_route: ["cidr_block"], aws_nat_gateway: ["nat_gateway_id", "eni_id"], aws_ec2_managed_prefix_list: ["prefix_list_id"], aws_vpc_dhcp_options: ["dhcp_options_id"],
  aws_customer_gateway: ["customer_gateway_id"], aws_vpn_gateway: ["vpn_gateway_id"], aws_vpn_connection: ["vpn_connection_id"], aws_ec2_transit_gateway_route_table: ["transit_gateway_route_table_id"], aws_lb_listener: ["listener_arn"], aws_alb_listener: ["listener_arn"],
  aws_wafv2_web_acl: ["label_namespace"], aws_s3_bucket: ["domain_name", "regional_domain_name", "dual_stack_domain_name"], aws_route53_resolver_endpoint: ["resolver_endpoint_id", "ip_address_count"], aws_route53_resolver_rule: ["resolver_rule_id"], aws_route53_resolver_rule_association: ["resolver_rule_association_id"],
  aws_dx_connection: ["connection_id", "connection_arn"], aws_dx_gateway: ["direct_connect_gateway_id", "direct_connect_gateway_arn"], aws_dx_private_virtual_interface: ["virtual_interface_id", "virtual_interface_arn"], aws_dx_transit_virtual_interface: ["virtual_interface_id", "virtual_interface_arn"],
  aws_networkfirewall_rule_group: ["rule_group_arn", "rule_group_id"], aws_networkfirewall_firewall_policy: ["firewall_policy_arn", "firewall_policy_id"], aws_networkfirewall_firewall: ["firewall_arn", "firewall_id", "endpoint_ids"],
  aws_iam_policy: ["policy_arn"], aws_iam_role: ["role_id"], aws_organizations_account: ["account_id"], aws_codecommit_repository: ["name"],
};

const PROVIDER = "aws_";
const kindOf = (type: string): Kind | undefined => (type.startsWith(PROVIDER) ? KINDS[type.slice(PROVIDER.length)] : undefined);
/** For the page: which resources can be brought in. */
export const IMPORTED_RESOURCES: string[] = Object.keys(KINDS).map((k) => `${PROVIDER}${k}`).sort();

/** What data sources find. Each has a page under https://registry.terraform.io/providers/hashicorp/aws/latest/docs/data-sources/. */
const DATA: Record<string, (p: Arguments) => Record<string, Json>> = {
  aws_caller_identity: () => ({ account_id: ACCOUNT_ID, id: ACCOUNT_ID }),
  aws_region: () => ({ region: REGION.code, name: REGION.code, id: REGION.code }),
  aws_partition: () => ({ partition: "aws", dns_suffix: "amazonaws.com", reverse_dns_prefix: "com.amazonaws", id: "aws" }),
  aws_availability_zones: () => ({ names: AVAILABILITY_ZONES }),
  aws_ec2_managed_prefix_list: listNamed, aws_prefix_list: listNamed,
};
function listNamed(p: Arguments): Record<string, Json> {
  const name = p.text("Name"), list = AWS_PREFIX_LISTS.find((x) => x.name === name);
  if (!list) throw notSimulated(`the prefix list ${name ?? "without a name"}`, p.line);
  return { id: list.id, name: list.name };
}
const toValue = (x: Json): Value => (Array.isArray(x) ? x.map(toValue) : x && typeof x === "object" ? new Map(Object.entries(x).map(([k, v]) => [k, toValue(v)])) : x);

/** Arguments that ask for an address of their own. */
const ASKS = ["private_ip", "private_ipv4_address", "ip"];
const asksAddress = (b: ResourceBlock["body"]): boolean => b.attributes.some((a) => ASKS.includes(a.name)) || b.blocks.some((x) => asksAddress(x.body));

/**
 * A network from a Terraform configuration in one file. The topology is only complete when there are no errors.
 * It's what `terraform apply` would make in an empty account: VPCs come with their defaults, public addresses and ids are new, and whatever a configuration doesn't have is noted.
 */
export function parseTerraform(source: string): ImportResult {
  // "If omitted, the provider will assign a random, unique name", and name_prefix "creates a unique name beginning with the specified prefix" (on every page with a name).
  const s = new Stack("a configuration", (p, key, _, most = 60) => p.text(key) ?? `${(p.text("NamePrefix") ?? "terraform-").slice(0, most - 12)}${randomPart()}`), errors: ImportIssue[] = [];
  const issue = (line: number, message: string) => { if (!errors.some((e) => e.line === line && e.message === message)) errors.push({ line, message }); };
  try { deploy(s, source, issue); } catch (e) { if (e instanceof TemplateError || e instanceof LeftOut) issue(e.line, e.message); else if (e instanceof Unknown) issue(1, "Something here depends on what's only known once it's made."); else throw e; }
  return finished(s, errors);
}

function deploy(s: Stack, source: string, issue: (line: number, message: string) => void): void {
  const c = readConfiguration(source), items = new Map<string, Item>();
  const world = evaluator(c, {
    attribute(id, name) {
      const m = settle(id), found = NOT_EXPORTED[items.get(id)!.type]?.includes(name) ? undefined : m.attributes && Object.entries(m.attributes).find(([k]) => k === name || snake(k) === name)?.[1](), v = found ?? (name === "id" ? m.id ?? m.ref : undefined);
      return v === undefined ? undefined : toValue(v);
    },
    data(d, read) {
      const find = DATA[d.type];
      if (!find) throw new LeftOut(`the data source ${d.address}, which looks something up in a real account`, d.line);
      return toValue(find(new Arguments(read, d.line))) as Map<string, Value>;
    },
  });

  // Providers: the one without an alias, and others for resources that name them.
  const regions = new Map<string, string>();
  let standardTags: Tag[] = [];
  for (const b of c.providers.filter((x) => x.labels[0] === "aws")) {
    const p = new Arguments(world.source(b.body, { names: new Map(), planning: false }), b.line), alias = p.text("Alias"), region = p.text("Region");
    regions.set(alias ? `aws.${alias}` : "aws", region ?? REGION.code);
    if (alias) continue;
    if (region && region !== REGION.code) throw new TemplateError(`PacketWalk simulates ${REGION.code} (London). Change the provider's region from ${region} to that, and Availability Zones with it.`, p.lineOf("Region"));
    standardTags = p.inside("DefaultTags")?.tags("Tags") ?? [];
  }
  const regionOf = (b: ResourceBlock): string => {
    const v = b.body.attributes.find((a) => a.name === "provider")?.value, name = v?.k === "attr" && v.of.k === "name" ? `${v.of.name}.${v.name}` : "aws", region = regions.get(name);
    if (v && name !== "aws" && region === undefined) throw new TemplateError(`The provider ${name} isn't in this configuration.`, v.line);
    return region ?? REGION.code;
  };

  // Which instances there are. What can't be read is told here, once.
  for (const b of c.resources.values()) {
    const label = `${b.address} (line ${b.line})`, plain = { block: b, scope: { names: new Map<string, Value>(), planning: false } };
    const base = { type: b.type, name: b.name, line: b.line, needs: [] as string[], waits: [] as string[], picksAddress: asksAddress(b.body), label };
    if (!kindOf(b.type)) { items.set(b.address, { ...base, id: b.address, instance: { id: b.address, ...plain } }); continue; }
    try { for (const i of world.expand(b)) items.set(i.id, { ...base, id: i.id, label: `${i.id} (line ${b.line})`, instance: i }); } catch (e) {
      if (e instanceof LeftOut) s.notes.add(`Left out: ${label}. Not here: ${e.message}.`);
      else if (e instanceof TemplateError) issue(e.line, `${b.address}: ${e.message}`);
      else if (!(e instanceof Waiting)) throw e;
    }
  }
  const instancesOf = new Map<string, string[]>();
  for (const i of items.values()) instancesOf.set(i.instance.block.address, [...(instancesOf.get(i.instance.block.address) ?? []), i.id]);
  for (const b of c.resources.values()) {
    const all = (addresses: string[]) => addresses.flatMap((a) => (a === b.address ? [] : instancesOf.get(a) ?? []));
    let waits: string[] = [];
    try { waits = all(waitsOf(c, b)); } catch (e) { if (e instanceof TemplateError) issue(e.line, e.message); else throw e; }
    const needs = kindOf(b.type) ? all(neededBy(c, b)) : [];
    for (const id of instancesOf.get(b.address) ?? []) Object.assign(items.get(id)!, { needs, waits: kindOf(b.type) ? waits : [] });
  }

  const plan: Deployment<Item> = {
    items: [...items.values()],
    // "The depends_on meta-argument specifies an upstream resource that the resource depends on": https://developer.hashicorp.com/terraform/language/block/resource
    advice: "it to depends_on",
    skipped: (r) => `${r.id} isn't made.`,
    make(r) {
      const kind = kindOf(r.type), block = r.instance.block;
      if (!kind) throw new LeftOut(`the resource type ${r.type}`, r.line);
      const own = world.source(block.body, r.instance.scope, true), byProvider = regionOf(block);
      // "Region where this resource will be managed. Defaults to the Region set in the provider configuration" (on every page).
      const given: Source = own.keys().includes("region") || byProvider === REGION.code ? own : { keys: () => [...own.keys(), "region"], line: (k) => own.line(k), value: (k) => (k === "region" ? { kind: "scalar", line: r.line, col: 1, value: byProvider, quoted: true } : own.value(k)) };
      const p = new Arguments(given, r.line, kind.spelling, standardTags), region = p.text("Region");
      if (region && region !== REGION.code && !(region === CLOUDFRONT_WAF_REGION && /^aws_wafv2_(ip_set|web_acl)$/.test(r.type))) throw new LeftOut(`the Region ${region}: PacketWalk simulates ${REGION.code}`, p.lineOf("Region"));
      const done = kind.make(s, p, r);
      return { made: done, unread: p.unread() };
    },
  };
  const { settle, run } = deployer(s, issue, () => plan);
  run();
  c.notes.forEach((n) => s.notes.add(n));
}
