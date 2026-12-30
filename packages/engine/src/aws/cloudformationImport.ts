// A CloudFormation template (YAML) back into a network. Every resource is made with the action that makes it in the console, so what AWS refuses there is refused here, with the line it's on.
// Property names, what they default to, and what `Ref` and `Fn::GetAtt` give come from each type's page, the ones named at the top of cloudformation.ts: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-vpc.html and so on.
// A default isn't written here when the action has it already, with its page. Reading the template itself is in cfnTemplate.ts.
import { ACCOUNT_ID } from "./accounts";
import { createBucket, setBucketReader } from "./buckets";
import { evaluator, readTemplate, referencesIn, type Template, type TemplateParameter, type TemplateResource } from "./cfnTemplate";
import { bucketDomain, createDistribution, distributionArn, saveBehavior, saveOrigin, setDefaultBehavior, setDistributionEnabled, setDistributionWebAcl, bucketOrigin } from "./cloudfront";
import { newUuid } from "./common";
import { deployer, finished, randomPart, Refused, Stack, type Deployment, type Named, type ImportIssue, type ImportResult, type Made } from "./deployment";
import { associateDxGateway, createDxConnection, createDxGateway, createPrivateVif, createTransitVif } from "./directConnect";
import { associateDhcpOptions, createDhcpOptions, modifyVpcAttribute, NO_DHCP_OPTIONS, privateDnsName, publicDnsName } from "./dns";
import { allowedMethods } from "./edge";
import { allocateAddress, associateAddress } from "./elasticIps";
import { type Result } from "./errors";
import { CLOUDFRONT_POLICIES, EDGE_FILE, IMAGE_PARAMETERS, PROTOCOL_NUMBERS, STATELESS_ACTIONS } from "./exportCommon";
import { associateVpcWithZone, createHostedZone, saveRecord } from "./hostedZones";
import { arnOfIdentity, arnOfPolicy, createPolicy, createUser } from "./iam";
import { listOf, type IamDocument } from "./iamPolicies";
import { organizationArn, ruleArn } from "./iamActions";
import { createRole } from "./iamRoles";
import { pipelineFrom, repositoryFrom } from "./pipelineTemplates";
import { publicIpOf, runInstance, stopInstance } from "./instances";
import { createInterfaceEndpoint } from "./interfaceEndpoints";
import { associateGatewayRouteTable, attachInternetGateway, createInternetGateway } from "./internetGateways";
import { createListener, createLoadBalancer, createTargetGroup, loadBalancerArn, loadBalancerDnsName, networkHealthCheck, registerTargets, saveListenerRule, setLoadBalancerCrossZone, setTargetGroupAttributes, targetGroupArn } from "./loadBalancers";
import { createNatGateway } from "./natGateways";
import { addNetworkAclEntry, associateNetworkAcl, createNetworkAcl } from "./networkAcls";
import { addRuleGroupToPolicy, createFirewall, createFirewallPolicy, createFirewallRuleGroup, saveStatelessRule, updateFirewallPolicy } from "./networkFirewall";
import { attachScp, createAccount, createOrganization, createOrganizationalUnit, createScp, moveAccount } from "./organizations";
import { acceptPeeringConnection, createPeeringConnection, setPeeringDnsResolution } from "./peering";
import { createPrefixList } from "./prefixLists";
import { associateResolverRule, createResolverEndpoint, createResolverRule } from "./resolver";
import { entry, LeftOut, nodeSource, Properties, TemplateError } from "./properties";
import { createResourceShare, enableOrganizationSharing } from "./resourceShares";
import { createRoute, type TargetInput } from "./routeActions";
import { addSecurityGroupRule, createSecurityGroup, type SecurityGroupRuleInput } from "./securityGroups";
import { AWS_PREFIX_LISTS, AWS_SERVICES, INTERFACE_SERVICES, serviceOf } from "./services";
import type { YamlNode } from "../shared/yaml";
import { emptyTopology, newId, REGION, type AwsTopology, type CacheBehavior, type DistributionOrigin, type EndpointPolicy, type HealthCheck, type InterfaceService, type ListenerAction, type OperatingSystem, type Resource, type StatefulRule, type StatelessRule, type Tag, type WafAction, type WafComponent, type WafRule, type WafStatement } from "./topology";
import { associateTgwRouteTable, createTgwRoute, createTgwRouteTable, createTransitGateway, createVpcAttachment, setTgwPropagation } from "./transitGateways";
import { associateRouteTable, associateVpcCidr, createRouteTable, createSubnet, createVpc, setAutoAssignPublicIp, setTags, validate } from "./vpc";
import { createVpcEndpoint, policyDocument } from "./vpcEndpoints";
import { attachVpnGateway, createCustomerGateway, createVpnConnection, createVpnGateway, setVgwRoutePropagation, setVpnStaticRoutes } from "./vpn";
import { associateWebAcl, createIpSet, createWebAcl, managedRuleName, saveWebAclRule, webAclWcus, WAF_STRING_MATCHES, WAF_TRANSFORMATIONS } from "./waf";

/** "By default, CloudFormation generates a unique physical ID to name a resource. For example, [...] MyStack-MyBucket-abcdefghijk1": aws-properties-name.html. `most`: how long a name may be. */
export const generated = (r: Named, most = 60, stack = "packetwalk"): string => `${stack}-${r.id}`.slice(0, most - 13) + `-${randomPart()}`;

/** `r` has the comments above a resource, which only matter for a few types. */
export type Handler = (s: Stack, p: Properties, r: TemplateResource) => Made;
export const made = (id: string, attributes: Made["attributes"] = {}, ref = id): Made => ({ ref, id, attributes });
/** An association: what `Ref` gives is also its one attribute. */
const associated = (ref: string, attribute: string): Made => ({ ref, attributes: { [attribute]: () => ref } });
export const notSimulated = (what: string, line: number) => new LeftOut(what, line);

/** A route in a table, and where it goes to. */
export function addRoute(s: Stack, table: string, p: Properties): string {
  const destination = p.text("DestinationCidrBlock");
  if (!destination) throw notSimulated(`a route without ${p.called("DestinationCidrBlock")} (to a prefix list, or IPv6)`, p.line);
  const keys = { GatewayId: "gatewayId", NatGatewayId: "natGatewayId", VpcPeeringConnectionId: "vpcPeeringConnectionId", TransitGatewayId: "transitGatewayId", VpcEndpointId: "vpcEndpointId" } as const;
  const given = (Object.keys(keys) as (keyof typeof keys)[]).filter((k) => p.has(k));
  if (!given.length) throw notSimulated(`a route to ${p.keys().filter((k) => !["RouteTableId", "DestinationCidrBlock"].includes(k)).map((k) => p.called(k))[0] ?? "nothing"}`, p.line);
  // "You must also specify exactly one of the resources as the target" (-route.html).
  if (given.length > 1) throw new TemplateError(`A route has one target, not ${given.map((k) => p.called(k)).join(" and ")}.`, p.line);
  s.act((t) => createRoute(t, table, { destination, [keys[given[0]]]: p.need(given[0]) } as unknown as { destination: string } & TargetInput));
  return destination;
}

/**
 * What the type's page has as "Required: Yes". Not asked of something that's only made on the side, to compare it (`Stack.aside`): the stacks of an older save can be without it, and they have to stay usable.
 * The Terraform provider's schema requires the same arguments, except where a handler says so.
 */
const required = (s: Stack, p: Properties, ...keys: string[]): void => { const gone = s.aside ? undefined : keys.find((k) => !p.has(k)); if (gone) throw p.missing(gone); };
/** For what only CloudFormation asks, in a handler that Terraform's resources go through too. */
const isCloudFormation = (p: Properties): boolean => p.called("CidrBlock") === "CidrBlock";

const ec2: Record<string, Handler> = {
  VPC(s, p) {
    const id = s.act((t) => createVpc(t, { cidr: p.need("CidrBlock") }));
    p.choice("InstanceTenancy", ["default"]);
    const support = p.flag("EnableDnsSupport"), hostnames = p.flag("EnableDnsHostnames");
    if (support === false && hostnames) throw new Refused("InvalidParameterValue: You can only enable DNS hostnames if you've enabled DNS support.");
    if (support === false) s.act((t) => modifyVpcAttribute(t, id, "enableDnsSupport", false));
    if (hostnames) s.act((t) => modifyVpcAttribute(t, id, "enableDnsHostnames", true));
    s.tag(id, p);
    const vpc = () => s.t.vpcs.find((v) => v.id === id)!;
    return made(id, { VpcId: () => id, CidrBlock: () => vpc().cidrs[0], DefaultNetworkAcl: () => vpc().defaultNetworkAclId, DefaultSecurityGroup: () => s.t.securityGroups.find((g) => g.vpcId === id && g.name === "default")!.id });
  },
  VPCCidrBlock(s, p) {
    if (!p.has("CidrBlock")) throw notSimulated(`a block without ${p.called("CidrBlock")} (IPv6, or from IPAM)`, p.line);
    const vpc = p.need("VpcId"), cidr = p.need("CidrBlock");
    s.act((t) => associateVpcCidr(t, vpc, cidr));
    return { ref: `${vpc}|${cidr}` };
  },
  Subnet(s, p) {
    const id = s.act((t) => createSubnet(t, { vpcId: p.need("VpcId"), cidr: p.need("CidrBlock"), az: p.text("AvailabilityZone") }));
    if (p.flag("MapPublicIpOnLaunch")) s.act((t) => setAutoAssignPublicIp(t, id, true));
    s.tag(id, p);
    const subnet = () => s.t.subnets.find((x) => x.id === id)!;
    return made(id, { SubnetId: () => id, AvailabilityZone: () => subnet().az, CidrBlock: () => subnet().cidr, VpcId: () => subnet().vpcId });
  },
  InternetGateway(s, p) {
    const id = s.act((t) => createInternetGateway(t));
    s.tag(id, p);
    return made(id, { InternetGatewayId: () => id });
  },
  VPCGatewayAttachment(s, p) {
    const vpc = p.need("VpcId"), igw = p.text("InternetGatewayId"), vgw = p.text("VpnGatewayId");
    if (!igw && !vgw) throw new TemplateError(`Give an ${p.called("InternetGatewayId")} or a ${p.called("VpnGatewayId")}.`, p.line);
    if (igw) s.act((t) => attachInternetGateway(t, igw, vpc));
    if (vgw) s.act((t) => attachVpnGateway(t, vgw, vpc));
    return { ref: `${igw ? "IGW" : "VGW"}|${vpc}` };
  },
  RouteTable(s, p, r) {
    const vpc = p.need("VpcId");
    // PacketWalk's own export says above a table that it stands in for the main one, which a template can't change. Then it goes back to where it was.
    const main = /is a main route table\. A template can't change/.test(r.comment) ? s.t.vpcs.find((v) => v.id === vpc)?.mainRouteTableId : undefined;
    const id = main ?? s.act((t) => createRouteTable(t, { vpcId: vpc }));
    s.tag(id, p);
    return made(id, { RouteTableId: () => id });
  },
  Route(s, p) {
    const table = p.need("RouteTableId"), destination = addRoute(s, table, p);
    return { ref: `${table}|${destination}`, attributes: { CidrBlock: () => destination } };
  },
  SubnetRouteTableAssociation(s, p) {
    const subnet = p.need("SubnetId"), table = p.need("RouteTableId");
    // A subnet follows the main table by itself.
    if (!s.t.vpcs.some((v) => v.mainRouteTableId === table)) s.act((t) => associateRouteTable(t, subnet, table));
    return associated(`rtbassoc|${subnet}`, "Id");
  },
  GatewayRouteTableAssociation(s, p) {
    const gateway = p.need("GatewayId");
    if (!gateway.startsWith("igw-")) throw notSimulated("a gateway route table for a virtual private gateway", p.lineOf("GatewayId"));
    s.act((t) => associateGatewayRouteTable(t, gateway, p.need("RouteTableId")));
    return associated(`rtbassoc|${gateway}`, "AssociationId");
  },
  EIP(s, p) {
    p.choice("Domain", ["vpc"]);
    const id = s.act((t) => allocateAddress(t)), instance = p.text("InstanceId");
    if (instance) s.act((t) => associateAddress(t, id, instance));
    s.tag(id, p);
    const ip = () => s.t.elasticIps.find((e) => e.id === id)!.publicIp;
    return { ref: ip(), id, attributes: { AllocationId: () => id, PublicIp: ip } };
  },
  NatGateway(s, p) {
    const regional = p.choice("AvailabilityMode", ["zonal", "regional"]) === "regional";
    const id = s.act((t) => createNatGateway(t, regional ? { availabilityMode: "regional", vpcId: p.need("VpcId") }
      : { subnetId: p.need("SubnetId"), connectivityType: p.choice("ConnectivityType", ["public", "private"]), allocationId: p.text("AllocationId"), privateIp: p.text("PrivateIpAddress") }));
    if (!regional) p.text("VpcId");
    s.tag(id, p);
    return made(id, { NatGatewayId: () => id, EniId: () => { const n = s.t.natGateways.find((x) => x.id === id)!; return n.availabilityMode === "zonal" ? n.networkInterfaceId : undefined; } });
  },
  SecurityGroup(s, p, r) {
    const vpc = p.text("VpcId");
    // "If there's no specified VPC and no default VPC, security group creation fails" (-securitygroup.html).
    if (!vpc) throw new TemplateError("The property VpcId is missing. Without it AWS takes the default VPC, and PacketWalk has none.", p.line);
    // As with the main route table.
    const own = /^The default security group .* has changed rules\./m.test(r.comment) ? s.t.securityGroups.find((g) => g.vpcId === vpc && g.name === "default")?.id : undefined;
    const name = s.named(p, "GroupName", r), description = p.need("GroupDescription");
    const id = own ?? s.act((t) => createSecurityGroup(t, { vpcId: vpc, name, description }));
    if (own) s.change("securityGroups", own, (g) => ({ ...g, inbound: [], outbound: [] }));
    for (const x of p.each("SecurityGroupIngress")) s.act((t) => addSecurityGroupRule(t, id, "inbound", ruleOf(s, x)));
    // "if you do not add egress rules, we add egress rules that allow all outbound IPv4 and IPv6 traffic. Otherwise, we do not add them" (same page).
    const egress = p.each("SecurityGroupEgress").map((x) => ruleOf(s, x));
    if (egress.length || own) s.change("securityGroups", id, (g) => ({ ...g, outbound: [] }));
    // A rule to the localhost is that page's own way to have none.
    for (const x of egress) if (!("cidr" in x.peer && x.peer.cidr === "127.0.0.1/32" && x.protocol === "-1")) s.act((t) => addSecurityGroupRule(t, id, "outbound", x));
    s.tag(id, p);
    return made(id, { GroupId: () => id, VpcId: () => vpc });
  },
  SecurityGroupIngress: (s, p) => ({ ref: s.act((t) => addSecurityGroupRule(t, p.need("GroupId"), "inbound", ruleOf(s, p))) }),
  SecurityGroupEgress: (s, p) => ({ ref: s.act((t) => addSecurityGroupRule(t, p.need("GroupId"), "outbound", ruleOf(s, p))) }),
  NetworkAcl(s, p, r) {
    const vpc = p.need("VpcId");
    const own = /^The default network ACL .* has changed rules\./m.test(r.comment) ? s.t.vpcs.find((v) => v.id === vpc)?.defaultNetworkAclId : undefined;
    const id = own ?? s.act((t) => createNetworkAcl(t, { vpcId: vpc }));
    if (own) s.change("networkAcls", own, (a) => ({ ...a, inbound: [], outbound: [] }));
    s.tag(id, p);
    return made(id, { Id: () => id });
  },
  NetworkAclEntry(s, p) {
    const acl = p.need("NetworkAclId"), number = p.needNumber("RuleNumber"), egress = p.flag("Egress") ?? false;
    if (!p.has("CidrBlock")) throw notSimulated("a rule without CidrBlock (IPv6)", p.line);
    // "Required if specifying 6 (TCP) or 17 (UDP)", and Icmp for 1 (-networkaclentry.html). The action refuses it when it's missing.
    const ports = p.inside("PortRange"), icmp = p.inside("Icmp"), action = p.choice("RuleAction", ["allow", "deny"]);
    if (!action) throw p.missing("RuleAction");
    s.act((t) => addNetworkAclEntry(t, acl, egress ? "outbound" : "inbound", { number, protocol: p.need("Protocol"), from: icmp ? icmp.number("Type") : ports?.number("From"), to: icmp ? icmp.number("Code") : ports?.number("To"), cidr: p.need("CidrBlock"), action }));
    return associated(`${acl}|${number}|${egress}`, "Id");
  },
  SubnetNetworkAclAssociation(s, p) {
    const subnet = p.need("SubnetId");
    s.act((t) => associateNetworkAcl(t, subnet, p.need("NetworkAclId")));
    return associated(`aclassoc|${subnet}`, "AssociationId");
  },
  PrefixList(s, p) {
    required(s, p, "AddressFamily");
    p.choice("AddressFamily", ["IPv4"]);
    const id = s.act((t) => createPrefixList(t, { name: p.need("PrefixListName"), maxEntries: p.needNumber("MaxEntries"), entries: p.each("Entries").map((e) => ({ cidr: e.need("Cidr"), description: e.text("Description") })) }));
    s.tag(id, p);
    return made(id, { PrefixListId: () => id, OwnerId: () => ACCOUNT_ID, Arn: () => `arn:aws:ec2:${REGION.code}:${ACCOUNT_ID}:prefix-list/${id}` });
  },
  DHCPOptions(s, p) {
    const id = s.act((t) => createDhcpOptions(t, { domainName: p.text("DomainName"), domainNameServers: p.texts("DomainNameServers"), ntpServers: p.texts("NtpServers"), netbiosNameServers: p.texts("NetbiosNameServers"), netbiosNodeType: p.number("NetbiosNodeType") }));
    s.tag(id, p);
    return made(id, { DhcpOptionsId: () => id });
  },
  VPCDHCPOptionsAssociation(s, p) {
    const vpc = p.need("VpcId"), options = p.need("DhcpOptionsId");
    // "or `default` to associate no DHCP options with the VPC" (-vpcdhcpoptionsassociation.html).
    s.act((t) => associateDhcpOptions(t, vpc, options === "default" ? NO_DHCP_OPTIONS : options));
    return { ref: `dhcp|${vpc}` };
  },
  VPCPeeringConnection(s, p, r) {
    const owner = p.text("PeerOwnerId"), region = p.text("PeerRegion"), dns = { requester: p.inside("VpcPeeringConnectionOptions")?.flag("AllowDnsResolutionFromRemoteVpc"), accepter: p.inside("PeerVpcPeeringConnectionOptions")?.flag("AllowDnsResolutionFromRemoteVpc") };
    if (owner && owner !== s.account) throw notSimulated("a VPC in another account", p.lineOf("PeerOwnerId"));
    if (region && region !== REGION.code) throw notSimulated(`a VPC in ${region}`, p.lineOf("PeerRegion"));
    const id = s.act((t) => createPeeringConnection(t, { vpcId: p.need("VpcId"), peerVpcId: p.need("PeerVpcId") }));
    // "If the requester and acceptor VPCs are in the same account, the peering request is accepted without a peering role" (-vpcpeeringconnection.html). PacketWalk's export says so when it wasn't accepted here.
    if (!/is waiting to be accepted in PacketWalk\./.test(r.comment)) {
      s.act((t) => acceptPeeringConnection(t, id));
      if (dns.requester || dns.accepter) s.act((t) => setPeeringDnsResolution(t, id, { requester: !!dns.requester, accepter: !!dns.accepter }));
    }
    s.tag(id, p);
    return made(id, { Id: () => id });
  },
  CustomerGateway(s, p) {
    required(s, p, "Type");
    p.choice("Type", ["ipsec.1"]);
    // BgpAsn: "Valid values: 1 to 2,147,483,647", and "You must specify either BgpAsn or BgpAsnExtended [...]. If the ASN is larger than 2,147,483,647, you must use BgpAsnExtended", whose minimum is 2147483648:
    // https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-ec2-customergateway.html. Without either it's 65000, the default.
    if (!s.aside && isCloudFormation(p)) {
      const [asn, extended] = [p.number("BgpAsn"), p.number("BgpAsnExtended")], most = 2_147_483_647;
      if (asn !== undefined && extended !== undefined) throw new TemplateError("Give BgpAsn or BgpAsnExtended, not both.", p.lineOf("BgpAsnExtended"));
      if (asn !== undefined && asn > most) throw new TemplateError(`BgpAsn goes to ${most}. A larger number, such as ${asn}, goes in BgpAsnExtended.`, p.lineOf("BgpAsn"));
      if (extended !== undefined && extended <= most) throw new TemplateError(`BgpAsnExtended starts at ${most + 1}. A smaller number, such as ${extended}, goes in BgpAsn.`, p.lineOf("BgpAsnExtended"));
    }
    const id = s.act((t) => createCustomerGateway(t, { ipAddress: p.need("IpAddress"), bgpAsn: p.number("BgpAsnExtended") ?? p.number("BgpAsn"), deviceName: p.text("DeviceName") }));
    s.tag(id, p);
    s.notes.add(`The networks behind customer gateways are simulated, so ${s.where} doesn't have them. Add their address blocks and servers on each customer gateway's page.`);
    return made(id, { CustomerGatewayId: () => id });
  },
  VPNGateway(s, p) {
    // Terraform's aws_vpn_gateway has no such argument.
    if (isCloudFormation(p)) required(s, p, "Type");
    p.choice("Type", ["ipsec.1"]);
    const id = s.act((t) => createVpnGateway(t, { amazonSideAsn: p.number("AmazonSideAsn") }));
    s.tag(id, p);
    return made(id, { VPNGatewayId: () => id });
  },
  VPNConnection(s, p) {
    required(s, p, "Type");
    p.choice("Type", ["ipsec.1"]);
    const id = s.act((t) => createVpnConnection(t, { customerGatewayId: p.need("CustomerGatewayId"), vpnGatewayId: p.text("VpnGatewayId"), transitGatewayId: p.text("TransitGatewayId"), staticRoutesOnly: p.flag("StaticRoutesOnly") }));
    s.tag(id, p);
    s.notes.add(`The tunnels of VPN connections start down: the device on premises isn't in ${s.where}. Bring them up on each connection's page.`);
    return made(id, { VpnConnectionId: () => id });
  },
  VPNConnectionRoute(s, p) {
    const id = p.need("VpnConnectionId"), destination = p.need("DestinationCidrBlock");
    s.act((t) => setVpnStaticRoutes(t, id, [...(t.vpnConnections.find((c) => c.id === id)?.staticRoutes ?? []), destination]));
    return { ref: `${destination}|${id}` };
  },
  VPNGatewayRoutePropagation(s, p) {
    const gateway = p.need("VpnGatewayId");
    for (const table of p.texts("RouteTableIds")) s.act((t) => setVgwRoutePropagation(t, table, gateway, true));
    // "Ref returns the ID of the VPN gateway" (-vpngatewayroutepropagation.html).
    return associated(gateway, "Id");
  },
  TransitGateway(s, p) {
    const on = (key: string) => { const v = p.choice(key, ["enable", "disable"]); return v && v === "enable"; };
    const asn = p.number("AmazonSideAsn");
    if (asn !== undefined && asn !== 64512) throw notSimulated(`${p.called("AmazonSideAsn")} ${asn}: transit gateways here always have 64512, the default`, p.lineOf("AmazonSideAsn"));
    const id = s.act((t) => createTransitGateway(t, { description: p.text("Description"), defaultAssociation: on("DefaultRouteTableAssociation"), defaultPropagation: on("DefaultRouteTablePropagation"), vpnEcmp: on("VpnEcmpSupport"), autoAccept: on("AutoAcceptSharedAttachments") }));
    s.tag(id, p);
    return made(id, { Id: () => id });
  },
  TransitGatewayVpcAttachment(s, p) {
    const options = p.inside("Options");
    const id = s.act((t) => createVpcAttachment(t, { transitGatewayId: p.need("TransitGatewayId"), vpcId: p.need("VpcId"), subnetIds: p.texts("SubnetIds"), applianceMode: options?.choice("ApplianceModeSupport", ["enable", "disable"]) === "enable" }));
    s.tag(id, p);
    return made(id, { Id: () => id });
  },
  TransitGatewayRouteTable(s, p) {
    const id = s.act((t) => createTgwRouteTable(t, { transitGatewayId: p.need("TransitGatewayId") }));
    s.tag(id, p);
    return made(id, { TransitGatewayRouteTableId: () => id });
  },
  TransitGatewayRouteTableAssociation(s, p) {
    const [table, attachment] = [p.need("TransitGatewayRouteTableId"), p.need("TransitGatewayAttachmentId")];
    s.act((t) => associateTgwRouteTable(t, table, attachment));
    return { ref: `${table}_${attachment}` };
  },
  TransitGatewayRouteTablePropagation(s, p) {
    const [table, attachment] = [p.need("TransitGatewayRouteTableId"), p.need("TransitGatewayAttachmentId")];
    s.act((t) => setTgwPropagation(t, table, attachment, true));
    // "the ID of the transit gateway route table that is propagated" (-transitgatewayroutetablepropagation.html).
    return { ref: table };
  },
  TransitGatewayRoute(s, p) {
    const table = p.need("TransitGatewayRouteTableId"), destination = p.need("DestinationCidrBlock"), blackhole = p.flag("Blackhole"), attachmentId = p.text("TransitGatewayAttachmentId");
    if (!attachmentId === !blackhole) throw new TemplateError(`A route goes to an attachment, or it's a blackhole: give ${p.called("TransitGatewayAttachmentId")}, or ${p.called("Blackhole")} as true.`, p.line);
    s.act((t) => createTgwRoute(t, table, { destination, attachmentId }));
    return { ref: `${table}_${destination}` };
  },
  Instance(s, p, r) {
    const [first, ...more] = p.each("NetworkInterfaces");
    if (more.length || (first?.number("DeviceIndex") ?? 0) !== 0) throw notSimulated("an instance with more than its primary network interface", p.lineOf("NetworkInterfaces"));
    if (first?.has("NetworkInterfaceId")) throw notSimulated("a network interface made apart (NetworkInterfaceId)", first.line);
    if (!first && p.has("SecurityGroups")) throw notSimulated("SecurityGroups, which is for a default VPC. Use SecurityGroupIds", p.lineOf("SecurityGroups"));
    // "If you specify a network interface, you must specify any subnets as part of the network interface", and the same for the groups and the address (-instance.html).
    const apart = first && !s.aside ? ["SubnetId", "SecurityGroupIds", "PrivateIpAddress"].find((k) => p.has(k)) : undefined;
    if (apart) throw new TemplateError(`${apart} goes inside NetworkInterfaces when an instance has that property, not next to it.`, p.lineOf(apart));
    // "If you create a network interface when launching an instance, you must specify the device index": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-ec2-instance-networkinterface.html
    if (first) required(s, first, "DeviceIndex");
    // "An AMI ID is required to launch an instance and must be specified here or in a launch template" (-instance.html).
    if (!s.aside && !p.keys().some((k) => k === "ImageId" || k === "LaunchTemplate")) throw p.missing("ImageId");
    const at = first ?? p, subnet = at.text("SubnetId");
    if (!subnet) throw new TemplateError("The property SubnetId is missing. Without it AWS takes the default VPC, and PacketWalk has none.", at.line);
    p.text("InstanceType");
    const os = systemOf(s, p, r);
    const id = s.act((t) => runInstance(t, { subnetId: subnet, os, securityGroupIds: at.texts(first ? "GroupSet" : "SecurityGroupIds"), privateIp: at.text("PrivateIpAddress"), associatePublicIp: first?.flag("AssociatePublicIpAddress") }));
    s.tag(id, p);
    // Last, because a target has to be running when it's registered.
    if (/ is stopped in PacketWalk\./.test(r.comment)) s.last.push(() => s.act((t) => stopInstance(t, id)));
    notListening(s);
    const i = () => s.t.instances.find((x) => x.id === id)!;
    return made(id, { InstanceId: () => id, PrivateIp: () => i().networkInterface.privateIp, PublicIp: () => publicIpOf(s.t, i()), PrivateDnsName: () => privateDnsName(i()), PublicDnsName: () => publicDnsName(s.t, i()), VpcId: () => s.t.subnets.find((x) => x.id === subnet)!.vpcId });
  },
  VPCEndpoint(s, p) {
    // SubnetIds: "You can't specify this property for a gateway endpoint" (-vpcendpoint.html), which is the default type.
    if (!s.aside && p.has("SubnetIds") && (p.text("VpcEndpointType") ?? "Gateway") === "Gateway") throw new TemplateError("A gateway endpoint can't have SubnetIds: it goes in route tables. For an interface endpoint, set VpcEndpointType to Interface.", p.lineOf("SubnetIds"));
    return vpcEndpoint(s, p, p.inside("DnsOptions")?.choice("PrivateDnsOnlyForInboundResolverEndpoint", ["OnlyInboundResolver", "AllResolvers"]));
  },
};

export const notListening = (s: Stack) => { s.notes.add(`What listens on an instance isn't in ${s.where}, so nothing does yet. Set the listening ports on each instance's page. A DNS server or web server answers are gone too.`); };

/** `only`: who gets an endpoint's private DNS names, which matters for Amazon S3. */
export function vpcEndpoint(s: Stack, p: Properties, only: "OnlyInboundResolver" | "AllResolvers" | undefined): Made {
  // "Default: Gateway" (-vpcendpoint.html).
  const type = p.choice("VpcEndpointType", ["Gateway", "Interface"]) ?? "Gateway", name = p.need("ServiceName"), vpcId = p.need("VpcId");
  const key = type === "Gateway" ? AWS_SERVICES.find((x) => x.serviceName === name)?.key : INTERFACE_SERVICES.find((k) => serviceOf(k).serviceName === name);
  if (!key) throw notSimulated(`${type === "Gateway" ? "a gateway" : "an interface"} endpoint for ${name}`, p.lineOf("ServiceName"));
  const policy = p.has("PolicyDocument") ? endpointPolicy(p.json("PolicyDocument"), p.lineOf("PolicyDocument")) : undefined;
  if (type === "Gateway") {
    const id = s.act((t) => createVpcEndpoint(t, { vpcId, service: key, routeTableIds: p.texts("RouteTableIds"), policy }));
    s.tag(id, p);
    return made(id, { Id: () => id });
  }
  const dns = p.flag("PrivateDnsEnabled");
  // -vpcendpoint-dnsoptionsspecification.html has no default.
  if (dns && key === "s3" && !only) throw notSimulated("private DNS for Amazon S3 without DnsOptions.PrivateDnsOnlyForInboundResolverEndpoint: AWS's documentation doesn't say what applies then", p.lineOf("PrivateDnsEnabled"));
  const id = s.act((t) => createInterfaceEndpoint(t, { vpcId, service: key as InterfaceService, subnetIds: p.texts("SubnetIds"), securityGroupIds: p.texts("SecurityGroupIds"), privateDns: dns ? (only === "OnlyInboundResolver" ? "inbound-only" : "all") : undefined, policy }));
  s.tag(id, p);
  return made(id, { Id: () => id, NetworkInterfaceIds: () => { const e = s.t.vpcEndpoints.find((x) => x.id === id)!; return e.type === "interface" ? e.interfaces.map((n) => n.id) : []; } });
}

/** An embedded rule, or one of its own. The end that's named goes by the direction: Source... or Destination... */
function ruleOf(s: Stack, p: Properties): SecurityGroupRuleInput {
  const group = p.text("SourceSecurityGroupId") ?? p.text("DestinationSecurityGroupId"), list = p.text("SourcePrefixListId") ?? p.text("DestinationPrefixListId"), cidr = p.text("CidrIp"), owner = p.text("SourceSecurityGroupOwnerId");
  if (owner && owner !== s.account) throw notSimulated("a security group in another account", p.lineOf("SourceSecurityGroupOwnerId"));
  const given = [group, list, cidr].filter((x) => x !== undefined);
  if (!given.length) throw notSimulated("a rule without CidrIp, a security group's ID or a prefix list (IPv6, or a group by name)", p.line);
  if (given.length > 1) throw new TemplateError("A rule names one source or destination: a CIDR block, a prefix list or a security group.", p.line);
  return { protocol: p.need("IpProtocol"), from: p.number("FromPort"), to: p.number("ToPort"), description: p.text("Description"), peer: group !== undefined ? { groupId: group } : list !== undefined ? { prefixListId: list } : { cidr: cidr! } };
}

/** Which operating system an image is: PacketWalk's own images are known by their Systems Manager parameter. Of another one only its name can tell. */
export function systemOf(s: Stack, p: Properties, r: Named): OperatingSystem {
  let image: string | undefined;
  try { image = p.text("ImageId"); } catch (e) { if (!(e instanceof LeftOut)) throw e; }
  const systems = Object.keys(IMAGE_PARAMETERS) as OperatingSystem[], exact = systems.find((os) => image?.includes(IMAGE_PARAMETERS[os]));
  if (exact) return exact;
  const os: OperatingSystem = /ubuntu/i.test(image ?? "") ? "Ubuntu" : /windows/i.test(image ?? "") ? "Windows" : "Amazon Linux";
  s.notes.add(`${r.id} (line ${r.line}): PacketWalk doesn't know the image${image ? ` ${image}` : ""}, so the instance runs ${os}.`);
  return os;
}

/** Only the two policies PacketWalk has: these buckets, or all but these. The other way round from `policyDocument`. */
function endpointPolicy(json: string, line: number): EndpointPolicy | undefined {
  const no = () => notSimulated("this endpoint policy. PacketWalk has policies that allow or deny whole buckets", line);
  let doc: IamDocument;
  try { doc = JSON.parse(json) as IamDocument; } catch { throw new TemplateError("The policy document isn't valid JSON.", line); }
  const statements = listOf(doc.Statement), full = JSON.stringify(policyDocument(undefined).Statement[0]);
  const sorted = (x: object) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));
  const isFull = (x: object) => sorted(x) === sorted(JSON.parse(full) as object);
  if (statements.length === 1 && isFull(statements[0])) return undefined;
  const named = statements.filter((x) => !isFull(x));
  const [one] = named;
  if (named.length !== 1 || one.Effect !== (statements.length === 1 ? "Allow" : "Deny")) throw no();
  const buckets = [...new Set(listOf(one.Resource as string | string[]).map((x) => /^arn:aws:s3:::([^/*]+)(\/\*)?$/.exec(x)?.[1] ?? ""))], policy: EndpointPolicy = { effect: one.Effect, buckets };
  // Exactly what PacketWalk would write for it, whatever the order.
  const same = policyDocument(policy).Statement.find((x) => !isFull(x))!;
  if (sorted({ ...one, Resource: [...listOf(one.Resource as string | string[])].sort() }) !== sorted({ ...same, Resource: [...listOf(same.Resource)].sort() })) throw no();
  return policy;
}

/** "Route 53 Hosted Zone ID" of the load balancers in Europe (London), which is what an alias record names: https://docs.aws.amazon.com/general/latest/gr/elb.html */
export const LOAD_BALANCER_ZONES = { application: "ZHURV8PSTC4K8", network: "ZD4D7Y8KGAS4G" };

const ELB_ACTIONS = "actions that forward to one target group or give a fixed response";
export function listenerAction(s: Stack, all: Properties[], line: number): ListenerAction {
  const [a, ...more] = all;
  if (!a) throw new TemplateError("An action is missing.", line);
  const type = a.need("Type");
  if (more.length || !["forward", "fixed-response"].includes(type)) throw notSimulated(`${more.length ? "more than one action" : `the action ${type}`}. PacketWalk has ${ELB_ACTIONS}`, a.line);
  if (type === "forward") {
    const groups = a.inside("ForwardConfig")?.each("TargetGroups") ?? [], arn = a.text("TargetGroupArn") ?? groups[0]?.text("TargetGroupArn");
    if (groups.length > 1) throw notSimulated(`several target groups in one action. PacketWalk has ${ELB_ACTIONS}`, a.line);
    if (!arn) throw new TemplateError(`A forward action needs a ${a.called("TargetGroupArn")}.`, a.line);
    return { type: "forward", targetGroupId: s.id(arn) };
  }
  const c = a.inside("FixedResponseConfig");
  if (!c) throw new TemplateError(`A fixed-response action needs a ${a.called("FixedResponseConfig")}.`, a.line);
  // -listener-fixedresponseconfig.html: not required, and it has no default.
  const contentType = c.text("ContentType");
  if (!contentType) throw notSimulated(`a fixed response without ${c.called("ContentType")}: AWS's documentation doesn't say what it is then`, c.line);
  return { type: "fixed-response", statusCode: c.need("StatusCode"), contentType, messageBody: c.text("MessageBody") ?? "" };
}

const elb: Record<string, Handler> = {
  TargetGroup(s, p, r) {
    const targetType = p.choice("TargetType", ["instance", "ip"]), protocol = p.choice("Protocol", ["HTTP", "TCP", "UDP", "TCP_UDP"]);
    if (!protocol) throw p.missing("Protocol");
    p.choice("ProtocolVersion", ["HTTP1"]); p.flag("HealthCheckEnabled");
    const checks = p.choice("HealthCheckProtocol", ["HTTP", "TCP"]), port = p.text("HealthCheckPort");
    const set = <K extends keyof HealthCheck>(key: K, v: HealthCheck[K] | undefined) => (v === undefined ? {} : { [key]: v });
    const id = s.act((t) => createTargetGroup(t, {
      name: s.named(p, "Name", r, 32), vpcId: p.need("VpcId"), targetType, protocol, port: p.needNumber("Port"),
      healthCheck: {
        ...(protocol !== "HTTP" ? networkHealthCheck(checks) : checks === "TCP" ? { protocol: checks } : {}), ...set("path", p.text("HealthCheckPath")), ...set("port", port === undefined || port === "traffic-port" ? undefined : Number(port)), ...set("matcher", p.inside("Matcher")?.text("HttpCode")),
        ...set("interval", p.number("HealthCheckIntervalSeconds")), ...set("timeout", p.number("HealthCheckTimeoutSeconds")), ...set("healthyThreshold", p.number("HealthyThresholdCount")), ...set("unhealthyThreshold", p.number("UnhealthyThresholdCount")),
      },
    }));
    const attributes = attributesOf(s, p, "TargetGroupAttributes", r, ["load_balancing.cross_zone.enabled", "preserve_client_ip.enabled"]);
    const targets = p.each("Targets").map((x) => { x.text("AvailabilityZone"); return { id: x.need("Id"), port: x.number("Port") }; });
    if (targets.length) s.act((t) => registerTargets(t, id, targets));
    const zones = attributes["load_balancing.cross_zone.enabled"], client = attributes["preserve_client_ip.enabled"];
    // "The value is true, false or use_load_balancer_configuration. The default is use_load_balancer_configuration": https://docs.aws.amazon.com/AWSJavaSDK/latest/javadoc/com/amazonaws/services/elasticloadbalancingv2/model/TargetGroupAttribute.html
    s.act((t) => setTargetGroupAttributes(t, id, { crossZone: zones === undefined || zones === "use_load_balancer_configuration" ? undefined : zones === "true", preserveClientIp: client === undefined ? undefined : client === "true" }));
    s.tag(id, p);
    const g = () => s.t.targetGroups.find((x) => x.id === id)!, arn = targetGroupArn(g());
    s.byArn.set(arn, id);
    return made(id, { TargetGroupArn: () => arn, TargetGroupName: () => g().name, TargetGroupFullName: () => arn.split(":").pop() }, arn);
  },
  LoadBalancer(s, p, r) {
    const type = p.choice("Type", ["application", "network"]) ?? "application", mappings = p.each("SubnetMappings"), subnetIds = mappings.length ? mappings.map((m) => m.need("SubnetId")) : p.texts("Subnets");
    p.choice("IpAddressType", ["ipv4"]);
    if (!subnetIds.length) throw new TemplateError("Give the load balancer Subnets or SubnetMappings.", p.line);
    const vpcId = s.t.subnets.find((x) => x.id === subnetIds[0])?.vpcId ?? "", by = (key: string) => Object.fromEntries(mappings.flatMap((m) => { const v = m.text(key); return v ? [[m.need("SubnetId"), v]] : []; }));
    const id = s.act((t) => createLoadBalancer(t, {
      type, name: s.named(p, "Name", r, 32), vpcId, subnetIds, scheme: p.choice("Scheme", ["internet-facing", "internal"]), allocationIds: by("AllocationId"), privateIps: by("PrivateIPv4Address"),
      // Without any, a Network Load Balancer has none, and never will (see `LoadBalancer` in topology.ts).
      securityGroupIds: p.has("SecurityGroups") || type === "network" ? p.texts("SecurityGroups") : undefined,
    }));
    if (attributesOf(s, p, "LoadBalancerAttributes", r, ["load_balancing.cross_zone.enabled"])["load_balancing.cross_zone.enabled"] === "true") s.act((t) => setLoadBalancerCrossZone(t, id, true));
    s.tag(id, p);
    const l = () => s.t.loadBalancers.find((x) => x.id === id)!, arn = loadBalancerArn(l());
    s.byArn.set(arn, id);
    return made(id, { LoadBalancerArn: () => arn, CanonicalHostedZoneID: () => LOAD_BALANCER_ZONES[type], DNSName: () => loadBalancerDnsName(l()), LoadBalancerName: () => l().name, LoadBalancerFullName: () => arn.split(":loadbalancer/")[1], SecurityGroups: () => l().securityGroupIds }, arn);
  },
  Listener(s, p) {
    const balancer = s.id(p.need("LoadBalancerArn")), protocol = p.choice("Protocol", ["HTTP", "TCP", "UDP", "TCP_UDP"]), port = p.needNumber("Port");
    const id = s.act((t) => createListener(t, balancer, { port, protocol, action: listenerAction(s, p.each("DefaultActions"), p.lineOf("DefaultActions")) }));
    const arn = `${loadBalancerArn(s.t.loadBalancers.find((l) => l.id === balancer)!).replace(":loadbalancer/", ":listener/")}/${id}`;
    s.byArn.set(arn, id);
    return made(id, { ListenerArn: () => arn }, arn);
  },
  ListenerRule(s, p) {
    const listener = s.id(p.need("ListenerArn")), balancer = s.t.loadBalancers.find((l) => l.listeners.some((x) => x.id === listener))?.id ?? "";
    const hosts: string[] = [], paths: string[] = [], headers: { name: string; values: string[] }[] = [];
    for (const c of p.each("Conditions")) {
      const field = c.choice("Field", ["host-header", "path-pattern", "http-header"]);
      // Host and path conditions can have their values in `Values` too (-listenerrule-rulecondition.html).
      if (field === "http-header") { const h = c.inside("HttpHeaderConfig"); headers.push({ name: h?.need("HttpHeaderName") ?? "", values: h?.texts("Values") ?? [] }); }
      else (field === "host-header" ? hosts : paths).push(...(c.inside(field === "host-header" ? "HostHeaderConfig" : "PathPatternConfig")?.texts("Values") ?? c.texts("Values")));
    }
    const id = s.act((t) => saveListenerRule(t, balancer, listener, { priority: p.needNumber("Priority"), hosts, paths, headers, action: listenerAction(s, p.each("Actions"), p.lineOf("Actions")) }));
    // "Ref returns the Amazon Resource Name (ARN) of the listener rule", with IsDefault and RuleArn (-listenerrule.html). A template can't make the default rule.
    const l = s.t.loadBalancers.find((x) => x.id === balancer)!, arn = ruleArn(l, l.listeners.find((x) => x.id === listener)!, id);
    s.byArn.set(arn, id);
    return made(id, { RuleArn: () => arn, IsDefault: () => "false" }, arn);
  },
};
/** Attributes by key. The ones that aren't simulated are noted. */
function attributesOf(s: Stack, p: Properties, key: string, r: TemplateResource, known: string[]): Record<string, string> {
  const all = Object.fromEntries(p.each(key).map((x) => [x.need("Key"), x.text("Value") ?? ""]));
  const others = Object.keys(all).filter((k) => !known.includes(k));
  if (others.length) s.notes.add(`${r.id} (line ${r.line}): not simulated, so left out: ${others.join(", ")}.`);
  return all;
}

const only = (p: Properties, words: Record<string, WafAction>): WafAction => {
  const [key] = p.keys(), action = words[key];
  if (!action) throw notSimulated(`the action ${key ?? "without a name"} of AWS WAF. PacketWalk has ${Object.keys(words).join(", ")}`, p.line);
  p.inside(key);
  return action;
};
const WAF_WORDS: Record<string, WafAction> = { Allow: "allow", Block: "block", Count: "count" };

/** A statement, the other way round from `allOf` in cloudformation.ts. */
export function wafStatements(s: Stack, p: Properties, depth = 0): WafStatement[] {
  const [key] = p.keys(), x = key ? p.inside(key) : undefined;
  if (key === "AndStatement" && depth === 0 && x) return x.each("Statements").flatMap((one) => wafStatements(s, one, 1));
  if (key === "NotStatement" && x) { const inner = x.inside("Statement"), [one] = inner ? wafStatements(s, inner, 2) : []; if (one && !one.negated) return [{ ...one, negated: true }]; }
  if (key === "IPSetReferenceStatement" && x) return [{ type: "ip-set", ipSetId: s.id(x.need("Arn")) }];
  if (x && ["ByteMatchStatement", "SqliMatchStatement", "XssMatchStatement"].includes(key)) {
    const field = x.inside("FieldToMatch"), [part] = field?.keys() ?? [], kind = ({ UriPath: "uri-path", QueryString: "query-string", AllQueryArguments: "all-query-arguments", Method: "method", Body: "body", SingleHeader: "single-header", SingleQueryArgument: "single-query-argument" } as Record<string, WafComponent["type"]>)[part];
    if (!field || !kind) throw notSimulated(`the part of the request ${part ?? "that isn't given"}`, x.line);
    const named = field.inside(part), component = (kind === "single-header" || kind === "single-query-argument" ? { type: kind, name: named?.need("Name") ?? "" } : { type: kind }) as WafComponent;
    if (kind === "body") named?.choice("OversizeHandling", ["CONTINUE"]);
    const transformations = x.each("TextTransformations").map((n) => ({ at: n.needNumber("Priority"), type: n.choice("Type", ["NONE", ...WAF_TRANSFORMATIONS] as const)! })).sort((a, b) => a.at - b.at).flatMap((n) => (n.type === "NONE" ? [] : [n.type]));
    if (key === "ByteMatchStatement") return [{ type: "string", match: x.choice("PositionalConstraint", WAF_STRING_MATCHES)!, search: x.need("SearchString"), component, transformations }];
    // "Default: LOW" (-webacl-sqlimatchstatement.html).
    if (key === "SqliMatchStatement") x.choice("SensitivityLevel", ["LOW"]);
    return [{ type: key === "SqliMatchStatement" ? "sql-injection" : "cross-site-scripting", component, transformations }];
  }
  throw notSimulated(`the statement ${key ?? "that isn't given"} of AWS WAF${depth ? " inside another one" : ""}`, p.line);
}

/** `edge`: the template is for us-east-1. "For CLOUDFRONT, you must create your WAFv2 resources in the US East (N. Virginia) Region, us-east-1" (aws-resource-wafv2-webacl.html). */
const wafScope = (s: Stack, p: Properties, edge: boolean) => {
  const scope = p.choice("Scope", ["REGIONAL", "CLOUDFRONT"]);
  if (!scope) throw p.missing("Scope");
  if (s.live && scope === "CLOUDFRONT") throw notSimulated(`the scope CLOUDFRONT, whose stack has to be in us-east-1. Stacks here are in ${REGION.code}`, p.lineOf("Scope"));
  if ((scope === "CLOUDFRONT") !== edge) throw edge ? notSimulated("a regional resource in us-east-1", p.lineOf("Scope")) : new Refused(`WAFInvalidParameterException: The scope CLOUDFRONT is only for us-east-1, and ${s.where === "a template" ? `this template is for ${REGION.code}. Put it in a template of its own, in the box for us-east-1` : `this resource is in ${REGION.code}. Give it region = "us-east-1"`}.`);
  return edge ? "cloudfront" as const : "regional" as const;
};
const wafArn = (kind: string, scope: "regional" | "cloudfront", name: string, id: string) => `arn:aws:wafv2:${scope === "cloudfront" ? "us-east-1" : REGION.code}:${ACCOUNT_ID}:${scope === "cloudfront" ? "global" : "regional"}/${kind}/${name}/${id}`;

export const waf = (edge: boolean): Record<string, Handler> => ({
  IPSet(s, p, r) {
    const scope = wafScope(s, p, edge), name = s.named(p, "Name", r);
    // https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-wafv2-ipset.html. Addresses can be an empty list. In Terraform they can be left out.
    required(s, p, "IPAddressVersion", ...(isCloudFormation(p) ? ["Addresses"] : []));
    p.choice("IPAddressVersion", ["IPV4"]);
    const id = s.act((t) => createIpSet(t, { name, addresses: p.texts("Addresses"), scope })), arn = wafArn("ipset", scope, name, id);
    s.tag(id, p); s.byArn.set(arn, id);
    return made(id, { Arn: () => arn, Id: () => id }, `${name}|${id}|${edge ? "CLOUDFRONT" : "REGIONAL"}`);
  },
  WebACL(s, p, r) {
    const scope = wafScope(s, p, edge), name = s.named(p, "Name", r), standard = p.inside("DefaultAction");
    if (!standard) throw p.missing("DefaultAction");
    required(s, p, "VisibilityConfig");
    p.raw("VisibilityConfig");
    const defaultAction = only(standard, { Allow: "allow", Block: "block" }) as "allow" | "block";
    const id = s.act((t) => createWebAcl(t, { name, defaultAction, scope })), arn = wafArn("webacl", scope, name, id);
    for (const x of p.each("Rules")) {
      const base = { name: x.need("Name"), priority: x.needNumber("Priority") }, statement = x.inside("Statement");
      required(s, x, "VisibilityConfig");
      x.raw("VisibilityConfig");
      if (!statement) throw new TemplateError(`The rule ${base.name} has no ${x.called("Statement")}.`, x.line);
      const managed = statement.inside("ManagedRuleGroupStatement");
      // "If the rule statement references a rule group, you must set this override action setting and you must not set the rule's action setting", and the other way round for other rules:
      // https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-wafv2-webacl-rule.html
      if (!s.aside) {
        const [its, others] = managed ? ["OverrideAction", "Action"] : ["Action", "OverrideAction"];
        if (x.has(others)) throw new TemplateError(`The rule ${base.name} can't have ${x.called(others)}: ${managed ? "the rules in a rule group have their own actions" : `that's for rule groups. It needs ${x.called(its)}`}.`, x.lineOf(others));
        if (managed && !x.has(its)) throw new TemplateError(`The rule ${base.name} has no ${x.called(its)}. A rule group needs one: ${x.called("None")} keeps the actions of its rules, ${x.called("Count")} only counts.`, x.line);
      }
      let rule: WafRule;
      if (managed) {
        managed.choice("VendorName", ["AWS"]);
        const group = managed.choice("Name", ["AWSManagedRulesCommonRuleSet", "AWSManagedRulesSQLiRuleSet"])!, override = x.inside("OverrideAction");
        const ruleActions = Object.fromEntries(managed.each("RuleActionOverrides").map((o) => [o.need("Name"), only(o.inside("ActionToUse") ?? o, WAF_WORDS)]));
        if (override) { const [key] = override.keys(); override.inside(key); if (key !== "None" && key !== "Count") throw notSimulated(`${x.called("OverrideAction")} ${key}`, override.line); }
        rule = { type: "managed", ...base, name: base.name || managedRuleName(group), group, ...(override?.keys()[0] === "Count" ? { overrideToCount: true } : {}), ruleActions };
      } else {
        const action = x.inside("Action");
        if (!action) throw new TemplateError(`The rule ${base.name} has no ${x.called("Action")}.`, x.line);
        rule = { type: "own", ...base, statements: wafStatements(s, statement), action: only(action, WAF_WORDS) };
      }
      s.act((t) => saveWebAclRule(t, id, rule));
    }
    s.tag(id, p); s.byArn.set(arn, id);
    // "awswaf:<account ID>:webacl:<web ACL name>:" (aws-resource-wafv2-webacl.html).
    return made(id, { Arn: () => arn, Id: () => id, Capacity: () => String(webAclWcus(s.t.webAcls.find((x) => x.id === id)!)), LabelNamespace: () => `awswaf:${ACCOUNT_ID}:webacl:${name}:` }, `${name}|${id}|${edge ? "CLOUDFRONT" : "REGIONAL"}`);
  },
  WebACLAssociation(s, p) {
    const target = p.need("ResourceArn"), acl = p.need("WebACLArn"), balancer = s.id(target);
    if (!s.t.loadBalancers.some((l) => l.id === balancer)) throw notSimulated("a web ACL on something else than a load balancer", p.lineOf("ResourceArn"));
    s.act((t) => associateWebAcl(t, s.id(acl), balancer));
    // "containing the resource name, physical ID, and scope, formatted as follows: name|id|scope" (-webaclassociation.html), such as my-webacl-name|...|REGIONAL.
    const w = s.t.webAcls.find((x) => x.id === s.id(acl))!;
    return { ref: `${w.name}|${w.id}|REGIONAL` };
  },
});

const cloudfront: Record<string, Handler> = {
  OriginAccessControl(s, p) {
    const c = p.inside("OriginAccessControlConfig");
    if (!c) throw p.missing("OriginAccessControlConfig");
    return originAccessControl(s, c);
  },
  Distribution(s, p, r) {
    const c = p.inside("DistributionConfig");
    if (!c) throw p.missing("DistributionConfig");
    return distribution(s, p, c, r);
  },
};
export function originAccessControl(s: Stack, c: Properties): Made {
  // https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-properties-cloudfront-originaccesscontrol-originaccesscontrolconfig.html: all required but the description, and for the name "up to 64 characters".
  required(s, c, "OriginAccessControlOriginType", "SigningBehavior", "SigningProtocol");
  if (!s.aside && c.need("Name").length > 64) throw new TemplateError("The name of an origin access control can have 64 characters at most.", c.lineOf("Name"));
  c.need("Name"); c.text("Description"); c.choice("OriginAccessControlOriginType", ["s3"]); c.choice("SigningBehavior", ["always"]); c.choice("SigningProtocol", ["sigv4"]);
  const id = `E${newUuid().replace(/-/g, "").slice(0, 13).toUpperCase()}`;
  s.controls.add(id);
  return { ref: id, attributes: { Id: () => id } };
}
/** `c`: where the configuration is, apart from the tags. `plain`: what a behavior can have that makes no difference here. */
export function distribution(s: Stack, p: Properties, c: Properties, r: Named, plain: string[] = []): Made {
  const origins = c.each("Origins").map((o): DistributionOrigin => {
    const id = o.need("Id"), domain = o.need("DomainName"), path = o.text("OriginPath") || undefined, control = o.text("OriginAccessControlId"), custom = o.inside("CustomOriginConfig");
    const bucket = s.t.buckets.find((b) => [bucketDomain(b.id), `${b.id}.s3.amazonaws.com`].includes(domain.toLowerCase()));
    // AWS takes any other server too.
    if (custom ? !s.t.loadBalancers.some((l) => loadBalancerDnsName(l).toLowerCase() === domain.toLowerCase()) : !bucket) throw notSimulated(`the origin ${domain}, which isn't a load balancer or a bucket of this template`, o.line);
    if (!custom) {
      o.inside("S3OriginConfig")?.text("OriginAccessIdentity");
      return { ...bucketOrigin(bucket!.id, { id, accessControl: !!control && s.controls.has(control) }), ...(path ? { path } : {}) };
    }
    const protocol = custom.choice("OriginProtocolPolicy", ["http-only", "https-only", "match-viewer"]), headers = o.each("OriginCustomHeaders").map((h) => ({ name: h.need("HeaderName"), value: h.text("HeaderValue") ?? "" }));
    if (!protocol) throw new TemplateError(`The origin ${id} needs an ${custom.called("OriginProtocolPolicy")}.`, custom.line);
    custom.texts("OriginSSLProtocols");
    return { id, type: "load-balancer", domainName: domain, protocol, httpPort: custom.number("HTTPPort") ?? 80, httpsPort: custom.number("HTTPSPort") ?? 443, ...(path ? { path } : {}), ...(headers.length ? { customHeaders: headers } : {}) };
  });
  if (!origins.length) throw new TemplateError("A distribution needs an origin.", c.line);
  const standard = c.inside("DefaultCacheBehavior");
  if (!standard) throw new TemplateError(`A distribution needs a ${c.called("DefaultCacheBehavior")}.`, c.line);
  const behavior = (b: Properties): CacheBehavior => {
    plain.forEach((k) => b.raw(k));
    // The page has three choices, and no default.
    const allowed = b.texts("AllowedMethods").sort().join(), methods = (["read", "read-options", "all"] as const).find((m) => [...allowedMethods({ methods: m } as CacheBehavior)].sort().join() === allowed), viewerProtocol = b.choice("ViewerProtocolPolicy", ["allow-all", "redirect-to-https", "https-only"]);
    if (!methods) throw notSimulated(`${b.called("AllowedMethods")} ${allowed || "left out"}. Give GET and HEAD, those and OPTIONS, or all seven`, b.lineOf("AllowedMethods"));
    if (!viewerProtocol) throw new TemplateError(`A behavior needs a ${b.called("ViewerProtocolPolicy")}.`, b.line);
    if (b.text("CachePolicyId") !== CLOUDFRONT_POLICIES.CachingDisabled) s.notes.add(`${r.id} (line ${r.line}): caching isn't simulated, so every request goes to the origin.`);
    const wanted = b.text("OriginRequestPolicyId"), originRequestPolicy = (["AllViewer", "AllViewerExceptHostHeader"] as const).find((k) => CLOUDFRONT_POLICIES[k] === wanted);
    if (wanted && !originRequestPolicy) throw notSimulated(`the origin request policy ${wanted}`, b.lineOf("OriginRequestPolicyId"));
    return { originId: b.need("TargetOriginId"), viewerProtocol, methods, ...(originRequestPolicy ? { originRequestPolicy } : {}) };
  };
  const id = s.act((t) => createDistribution(t, { origin: origins[0], comment: c.text("Comment"), defaultRootObject: c.text("DefaultRootObject") }));
  for (const o of origins.slice(1)) s.act((t) => saveOrigin(t, id, o));
  s.act((t) => setDefaultBehavior(t, id, behavior(standard)));
  for (const b of c.each("CacheBehaviors")) s.act((t) => saveBehavior(t, id, { ...behavior(b), pathPattern: b.need("PathPattern") }));
  const enabled = c.flag("Enabled"), acl = c.text("WebACLId");
  if (enabled === undefined) throw c.missing("Enabled");
  s.act((t) => setDistributionEnabled(t, id, enabled));
  if (acl) s.act((t) => setDistributionWebAcl(t, id, s.id(acl)));
  s.tag(id, p);
  return made(id, { Id: () => id, DomainName: () => s.t.distributions.find((d) => d.id === id)!.domainName });
}

const s3: Record<string, Handler> = {
  Bucket(s, p, r) {
    // "must contain only lowercase letters, numbers, periods (.), and dashes (-)" (aws-resource-s3-bucket.html).
    const name = p.text("BucketName") ?? s.named(p, "BucketName", r).toLowerCase();
    s.act((t) => createBucket(t, { name }));
    s.tag(name, p);
    s.notes.add(`Buckets come without objects: those aren't in ${s.where}. Add them on each bucket's page.`);
    return made(name, { Arn: () => `arn:aws:s3:::${name}`, DomainName: () => `${name}.s3.amazonaws.com`, DualStackDomainName: () => `${name}.s3.dualstack.${REGION.code}.amazonaws.com`, RegionalDomainName: () => bucketDomain(name) });
  },
  BucketPolicy(s, p) {
    const bucket = p.need("Bucket"), line = p.lineOf("PolicyDocument");
    let doc: IamDocument;
    try { doc = JSON.parse(p.json("PolicyDocument")) as IamDocument; } catch (e) { if (e instanceof SyntaxError) throw new TemplateError("The policy document isn't valid JSON.", line); throw e; }
    const readers = listOf(doc.Statement).flatMap((x) => {
      const arns = x.Condition?.StringEquals?.["AWS:SourceArn"] ?? x.Condition?.StringEquals?.["aws:SourceArn"];
      const plain = x.Effect === "Allow" && listOf(x.Principal?.Service).join() === "cloudfront.amazonaws.com" && listOf(x.Action).join() === "s3:GetObject" && listOf(x.Resource as string | string[]).join() === `arn:aws:s3:::${bucket}/*` && Object.keys(x.Condition ?? {}).join() === "StringEquals";
      const ids = plain ? listOf(arns as string | string[]).map((a) => s.t.distributions.find((d) => distributionArn(d) === a)?.id) : [undefined];
      if (!ids.length || ids.some((x) => !x)) throw notSimulated("this bucket policy. PacketWalk has policies that let CloudFront distributions read a bucket", line);
      return ids as string[];
    });
    for (const id of readers) s.act((t) => setBucketReader(t, bucket, id, true));
    return { ref: bucket };
  },
};

const DNS = "A and CNAME records with simple routing";
const route53: Record<string, Handler> = {
  HostedZone(s, p) {
    const [first, ...more] = p.each("VPCs").map((v) => { v.choice("VPCRegion", [REGION.code]); return v.need("VPCId"); });
    if (!first) throw notSimulated("a public hosted zone, which is one without VPCs", p.line);
    const id = s.act((t) => createHostedZone(t, { name: p.need("Name"), vpcId: first, comment: p.inside("HostedZoneConfig")?.text("Comment") }));
    for (const vpc of more) s.act((t) => associateVpcWithZone(t, id, vpc));
    s.tag(id, p, "HostedZoneTags");
    return made(id, { Id: () => id });
  },
  RecordSet(s, p) {
    const type = p.choice("Type", ["A", "CNAME"]), name = p.need("Name"), zoneName = p.text("HostedZoneName"), zoneId = p.text("HostedZoneId");
    if (!type) throw p.missing("Type");
    const odd = ["AliasTarget", "SetIdentifier", "Weight", "Failover", "GeoLocation", "MultiValueAnswer"].find((k) => p.has(k));
    if (odd) throw notSimulated(`${odd}. PacketWalk has ${DNS}`, p.lineOf(odd));
    // -recordset.html: "Specify either HostedZoneName or HostedZoneId, but not both", "You must include a trailing dot", and a name that no zone has, or more than one, doesn't work.
    if (zoneId && zoneName) throw new TemplateError("A record has either a HostedZoneId or a HostedZoneName, not both.", p.lineOf("HostedZoneName"));
    if (zoneName && !zoneName.endsWith(".")) throw new TemplateError(`HostedZoneName needs a dot at its end: ${zoneName}.`, p.lineOf("HostedZoneName"));
    const named = zoneName ? s.t.hostedZones.filter((z) => `${z.name}.` === zoneName.toLowerCase()) : [];
    if (zoneName && named.length !== 1) throw new TemplateError(`${named.length ? "More than one" : "No"} hosted zone is called ${zoneName} ${named.length ? "Give the record a HostedZoneId." : "A zone of the same template needs its HostedZoneId here, or DependsOn."}`, p.lineOf("HostedZoneName"));
    const zone = zoneId ?? named[0]?.id;
    if (!zone) throw new TemplateError(`Give the record a ${p.called("HostedZoneId")}.`, p.line);
    s.act((t) => saveRecord(t, zone, { name, type, ttl: p.needNumber("TTL"), values: p.texts("ResourceRecords") }));
    return { ref: name };
  },
};
/** "arn:aws:route53resolver:us-east-1:123456789012:resolver-endpoint/..." (-resolverendpoint.html), and resolver-rule for a rule. */
const resolverArn = (kind: "endpoint" | "rule", id: string) => `arn:aws:route53resolver:${REGION.code}:${ACCOUNT_ID}:resolver-${kind}/${id}`;
const resolver: Record<string, Handler> = {
  ResolverEndpoint(s, p) {
    const direction = p.choice("Direction", ["INBOUND", "OUTBOUND"]), addresses = p.each("IpAddresses").map((x) => ({ subnetId: x.need("SubnetId"), ip: x.text("Ip") }));
    if (!direction) throw p.missing("Direction");
    const id = s.act((t) => createResolverEndpoint(t, { direction, name: p.text("Name"), vpcId: t.subnets.find((x) => x.id === addresses[0]?.subnetId)?.vpcId ?? "", securityGroupIds: p.texts("SecurityGroupIds"), addresses }));
    s.tag(id, p);
    return made(id, { ResolverEndpointId: () => id, Arn: () => resolverArn("endpoint", id), HostVPCId: () => s.t.resolverEndpoints.find((x) => x.id === id)!.vpcId, Direction: () => direction, IpAddressCount: () => String(addresses.length), Name: () => p.text("Name") });
  },
  ResolverRule(s, p) {
    const type = p.choice("RuleType", ["FORWARD", "SYSTEM"]);
    if (!type) throw p.missing("RuleType");
    const id = s.act((t) => createResolverRule(t, { type, domain: p.need("DomainName"), name: p.text("Name"), resolverEndpointId: p.text("ResolverEndpointId"), targets: p.each("TargetIps").map((x) => ({ ip: x.need("Ip"), port: x.number("Port") })) }));
    s.tag(id, p);
    return made(id, { ResolverRuleId: () => id, Arn: () => resolverArn("rule", id), Name: () => p.text("Name"), ResolverEndpointId: () => p.text("ResolverEndpointId"), DomainName: () => p.text("DomainName") });
  },
  ResolverRuleAssociation(s, p) {
    const rule = p.need("ResolverRuleId"), vpc = p.need("VPCId"), id = `rslvr-rrassoc|${rule}|${vpc}`;
    s.act((t) => associateResolverRule(t, rule, vpc));
    // "Ref returns the ResolverRuleAssociationId" (-resolverruleassociation.html). Its Name isn't simulated.
    return { ref: id, attributes: { ResolverRuleAssociationId: () => id, ResolverRuleId: () => rule, VPCId: () => vpc } };
  },
};

const directConnect: Record<string, Handler> = {
  Connection(s, p) {
    const bandwidth = p.choice("Bandwidth", ["1Gbps", "10Gbps", "100Gbps", "400Gbps"]);
    if (!bandwidth) throw p.missing("Bandwidth");
    const id = s.act((t) => createDxConnection(t, { name: p.need("ConnectionName"), location: p.need("Location"), bandwidth })), arn = `arn:aws:directconnect:${REGION.code}:${ACCOUNT_ID}:dxcon/${id}`;
    s.tag(id, p); s.byArn.set(arn, id);
    s.notes.add(`Direct Connect connections and virtual interfaces start down: the cross connect and the router on premises aren't in ${s.where}. Bring them up on their pages.`);
    return made(id, { ConnectionId: () => id, ConnectionArn: () => arn }, arn);
  },
  DirectConnectGateway(s, p) {
    const id = s.act((t) => createDxGateway(t, { name: p.need("DirectConnectGatewayName"), amazonSideAsn: p.number("AmazonSideAsn") })), arn = `arn:aws:directconnect::${ACCOUNT_ID}:dx-gateway/${id}`;
    s.tag(id, p); s.byArn.set(arn, id);
    return made(id, { DirectConnectGatewayId: () => id, DirectConnectGatewayArn: () => arn }, arn);
  },
  DirectConnectGatewayAssociation(s, p) {
    const gateway = s.id(p.need("DirectConnectGatewayId")), other = p.need("AssociatedGatewayId");
    const attachment = s.act((t) => associateDxGateway(t, gateway, other, p.texts("AllowedPrefixesToDirectConnectGateway")));
    return { ref: `${gateway}|${other}`, id: attachment || undefined, attributes: { AssociationId: () => `${gateway}|${other}` } };
  },
  PrivateVirtualInterface: (s, p) => virtualInterface(s, p, false, peerOf(p)),
  TransitVirtualInterface: (s, p) => virtualInterface(s, p, true, peerOf(p)),
};
interface BgpPeer { bgpAsn: number; amazonAddress?: string; customerAddress?: string }
function peerOf(p: Properties): BgpPeer {
  const [peer, ...more] = p.each("BgpPeers");
  if (!peer || more.length) throw notSimulated("a virtual interface without exactly one BGP peer", p.line);
  peer.choice("AddressFamily", ["ipv4"]);
  return { bgpAsn: peer.needNumber("Asn"), amazonAddress: peer.text("AmazonAddress"), customerAddress: peer.text("CustomerAddress") };
}
export function virtualInterface(s: Stack, p: Properties, transit: boolean, { bgpAsn, amazonAddress, customerAddress }: BgpPeer): Made {
  const gateway = p.text("DirectConnectGatewayId"), vgw = transit ? undefined : p.text("VirtualGatewayId");
  // Whose router it is isn't AWS's business, so a template doesn't say. The site with the same ASN is the likeliest.
  let site = s.t.customerGateways.find((g) => g.bgpAsn === bgpAsn) ?? s.t.customerGateways[0];
  if (!site) {
    s.act((t) => createCustomerGateway(t, { name: "on-premises", ipAddress: "203.0.113.250", bgpAsn }));
    site = s.t.customerGateways[s.t.customerGateways.length - 1];
    s.notes.add(`The router at the other end of the virtual interfaces belongs to a simulated network. ${s.where === "a template" ? "The template" : "The configuration"} has no customer gateway for that, so one called on-premises was added.`);
  }
  const input = { name: p.need("VirtualInterfaceName"), connectionId: s.id(p.need("ConnectionId")), vlan: p.needNumber("Vlan"), bgpAsn, customerGatewayId: site.id };
  const id = s.act((t) => (transit ? createTransitVif(t, { ...input, dxGatewayId: s.id(gateway ?? "") }) : createPrivateVif(t, { ...input, ...(gateway ? { dxGatewayId: s.id(gateway) } : {}), ...(vgw ? { vpnGatewayId: vgw } : {}) })));
  if (amazonAddress && customerAddress) s.change("virtualInterfaces", id, (v) => ({ ...v, amazonAddress, customerAddress }));
  s.tag(id, p);
  // "Ref returns the Amazon Resource Name (ARN) of the private virtual interface" (-privatevirtualinterface.html), and the same for a transit one.
  const arn = `arn:aws:directconnect:${REGION.code}:${ACCOUNT_ID}:dxvif/${id}`;
  s.byArn.set(arn, id);
  return made(id, { VirtualInterfaceId: () => id, VirtualInterfaceArn: () => arn }, arn);
}

const firewall: Record<string, Handler> = {
  RuleGroup(s, p) {
    const name = p.need("RuleGroupName"), type = p.choice("Type", ["STATELESS", "STATEFUL"]), capacity = p.needNumber("Capacity"), g = p.inside("RuleGroup"), from = g?.inside("RulesSource");
    if (!type) throw p.missing("Type");
    if (!g || !from) throw p.missing("RuleGroup.RulesSource");
    let id: string;
    const homeNet = g.inside("RuleVariables")?.namedSet("IPSets", "HOME_NET");
    if (type === "STATELESS") {
      id = s.act((t) => createFirewallRuleGroup(t, { name, type, capacity }));
      const protocols = Object.entries(PROTOCOL_NUMBERS) as [StatelessRule["protocols"][number], number][], actions = Object.entries(STATELESS_ACTIONS) as [StatelessRule["action"], string][];
      for (const x of from.inside("StatelessRulesAndCustomActions")?.each("StatelessRules") ?? []) {
        const d = x.inside("RuleDefinition"), m = d?.inside("MatchAttributes"), [doing, ...more] = d?.texts("Actions") ?? [], action = actions.find(([, a]) => a === doing)?.[0];
        if (!action || more.length) throw notSimulated(`the action ${[doing, ...more].join(", ")}`, x.line);
        const ports = (key: string) => m?.each(key).map((n) => { const [a, b] = [n.needNumber("FromPort"), n.needNumber("ToPort")]; return a === b ? String(a) : `${a}:${b}`; }) ?? [], blocks = (key: string) => m?.each(key).map((n) => n.need("AddressDefinition")) ?? [];
        const rule: StatelessRule = { priority: x.needNumber("Priority"), action, protocols: m?.texts("Protocols").map((n) => { const known = protocols.find(([, v]) => String(v) === n); if (!known) throw notSimulated(`the protocol ${n} in a stateless rule`, x.line); return known[0]; }) ?? [], sources: blocks("Sources"), destinations: blocks("Destinations"), sourcePorts: ports("SourcePorts"), destinationPorts: ports("DestinationPorts") };
        s.act((t) => saveStatelessRule(t, id, rule));
      }
    } else {
      // "DEFAULT_ACTION_ORDER is the default behavior" (aws-properties-networkfirewall-rulegroup-statefulruleoptions.html, and -firewallpolicy-statefulengineoptions.html for a policy).
      const ruleOrder = g.inside("StatefulRuleOptions")?.choice("RuleOrder", ["DEFAULT_ACTION_ORDER", "STRICT_ORDER"]) ?? "DEFAULT_ACTION_ORDER", list = from.inside("RulesSourceList");
      if (from.has("RulesString")) throw notSimulated(`rules in Suricata's own format (${from.called("RulesString")})`, from.line);
      const domainList = list && { action: list.choice("GeneratedRulesType", ["ALLOWLIST", "DENYLIST", "REJECTLIST", "ALERTLIST"])!, protocols: list.texts("TargetTypes") as ("HTTP_HOST" | "TLS_SNI")[], domains: list.texts("Targets"), ...(homeNet ? { homeNet } : {}) };
      id = s.act((t) => createFirewallRuleGroup(t, { name, type, capacity, ruleOrder, domainList }));
      const rules = from.each("StatefulRules").map((x): StatefulRule => {
        const h = x.inside("Header"), [option, ...more] = x.each("RuleOptions");
        if (!h) throw new TemplateError(`A stateful rule needs a ${x.called("Header")}.`, x.line);
        if (more.length || option?.text("Keyword") !== "sid") throw notSimulated("rule options other than sid", x.line);
        return { sid: Number(option.texts("Settings")[0]), action: x.choice("Action", ["PASS", "DROP", "REJECT", "ALERT"])!, protocol: h.choice("Protocol", ["IP", "TCP", "UDP", "ICMP"])!, source: h.need("Source"), sourcePort: h.need("SourcePort"), direction: h.choice("Direction", ["FORWARD", "ANY"])!, destination: h.need("Destination"), destinationPort: h.need("DestinationPort") };
      });
      // With the signature ids of the template. `validate` looks at the rules when everything is there.
      if (rules.length) s.change("firewallRuleGroups", id, (x) => ({ ...x, rules }));
    }
    s.tag(id, p);
    const arn = `arn:aws:network-firewall:${REGION.code}:${ACCOUNT_ID}:${type.toLowerCase()}-rulegroup/${name}`;
    s.byArn.set(arn, id);
    return made(id, { RuleGroupArn: () => arn, RuleGroupId: () => id }, arn);
  },
  FirewallPolicy(s, p) {
    const name = p.need("FirewallPolicyName"), f = p.inside("FirewallPolicy");
    if (!f) throw p.missing("FirewallPolicy");
    const [whole, parts] = ["StatelessDefaultActions", "StatelessFragmentDefaultActions"].map((k) => f.texts(k).join());
    const action = (Object.entries(STATELESS_ACTIONS) as [StatelessRule["action"], string][]).find(([, a]) => a === whole)?.[0];
    if (!action || whole !== parts) throw notSimulated("these stateless default actions. PacketWalk has one for whole packets and fragments alike: aws:pass, aws:drop or aws:forward_to_sfe", f.line);
    const ruleOrder = f.inside("StatefulEngineOptions")?.choice("RuleOrder", ["DEFAULT_ACTION_ORDER", "STRICT_ORDER"]) ?? "DEFAULT_ACTION_ORDER", stateful = f.texts("StatefulDefaultActions");
    if (stateful.length > 1 || (stateful[0] && !["aws:drop_strict", "aws:drop_established"].includes(stateful[0]))) throw notSimulated(`the stateful default action ${stateful.join(", ")}`, f.lineOf("StatefulDefaultActions"));
    const id = s.act((t) => createFirewallPolicy(t, { name, ruleOrder, statelessDefaultAction: action, statefulDefaultAction: stateful[0]?.slice(4) as "drop_strict" | "drop_established" | undefined }));
    const homeNet = f.inside("PolicyVariables")?.namedSet("RuleVariables", "HOME_NET");
    if (homeNet) s.act((t) => updateFirewallPolicy(t, id, { homeNet }));
    for (const key of ["StatelessRuleGroupReferences", "StatefulRuleGroupReferences"]) for (const x of f.each(key)) s.act((t) => addRuleGroupToPolicy(t, id, s.id(x.need("ResourceArn")), x.number("Priority")));
    s.tag(id, p);
    const arn = `arn:aws:network-firewall:${REGION.code}:${ACCOUNT_ID}:firewall-policy/${name}`;
    s.byArn.set(arn, id);
    return made(id, { FirewallPolicyArn: () => arn, FirewallPolicyId: () => id }, arn);
  },
  Firewall(s, p) {
    const name = p.need("FirewallName");
    const id = s.act((t) => createFirewall(t, { name, vpcId: p.need("VpcId"), policyId: s.id(p.need("FirewallPolicyArn")), subnetIds: p.each("SubnetMappings").map((m) => m.need("SubnetId")), deleteProtection: p.flag("DeleteProtection"), subnetChangeProtection: p.flag("SubnetChangeProtection"), policyChangeProtection: p.flag("FirewallPolicyChangeProtection") }));
    s.tag(id, p);
    const arn = `arn:aws:network-firewall:${REGION.code}:${ACCOUNT_ID}:firewall/${name}`;
    // For example "us-west-2c:vpce-111122223333" (aws-resource-networkfirewall-firewall.html).
    return made(id, { FirewallArn: () => arn, FirewallId: () => name, EndpointIds: () => s.t.networkFirewalls.find((f) => f.id === id)!.interfaces.map((n) => `${s.t.subnets.find((x) => x.id === n.subnetId)!.az}:${n.endpointId}`) }, arn);
  },
};

const iam: Record<string, Handler> = {
  ManagedPolicy(s, p, r) {
    p.choice("Path", ["/"]);
    const id = s.act((t) => createPolicy(t, { name: s.named(p, "ManagedPolicyName", r), description: p.text("Description"), document: p.json("PolicyDocument") })), arn = arnOfPolicy(s.t.iamPolicies.find((x) => x.id === id)!);
    return made(id, { PolicyArn: () => arn, PolicyId: () => id }, arn);
  },
  User(s, p, r) {
    p.choice("Path", ["/"]);
    const id = s.act((t) => createUser(t, { name: s.named(p, "UserName", r), policyArns: p.texts("ManagedPolicyArns") })), user = s.t.iamUsers.find((x) => x.id === id)!;
    s.tag(id, p);
    return made(id, { Arn: () => arnOfIdentity(user) }, user.name);
  },
  Role(s, p, r) {
    p.choice("Path", ["/"]);
    const id = s.act((t) => createRole(t, { name: s.named(p, "RoleName", r), description: p.text("Description"), trustPolicy: p.json("AssumeRolePolicyDocument"), policyArns: p.texts("ManagedPolicyArns") })), role = s.t.iamRoles.find((x) => x.id === id)!;
    s.tag(id, p);
    return made(id, { Arn: () => arnOfIdentity(role), RoleId: () => id }, role.name);
  },
};

const organizations: Record<string, Handler> = {
  Organization(s, p) {
    p.choice("FeatureSet", ["ALL"]);
    const id = s.act((t) => createOrganization(t)), o = s.t.organization!;
    s.byArn.set(organizationArn(o, o.id), o.id);
    // The page says that Ref "returns the AccountId. For example: 123456789012", which is what AWS::Organizations::Account has. We read that as a slip, and give the organization's ID.
    return made(id, { Id: () => id, RootId: () => o.rootId, ManagementAccountEmail: () => s.t.organization!.accounts.find((a) => a.id === ACCOUNT_ID)!.email, Arn: () => organizationArn(o, o.id), ManagementAccountId: () => ACCOUNT_ID, ManagementAccountArn: () => organizationArn(o, ACCOUNT_ID) });
  },
  OrganizationalUnit(s, p) {
    const id = s.act((t) => createOrganizationalUnit(t, { name: p.need("Name"), parentId: p.need("ParentId") })), arn = organizationArn(s.t.organization!, id);
    s.byArn.set(arn, id);
    return made(id, { Id: () => id, Arn: () => arn });
  },
  Account(s, p) {
    const id = s.act((t) => createAccount(t, { name: p.need("AccountName"), email: p.need("Email"), roleName: p.text("RoleName") })), [parent, ...more] = p.texts("ParentIds");
    if (more.length) throw new TemplateError("An account has one parent.", p.lineOf("ParentIds"));
    if (parent && parent !== s.t.organization!.rootId) s.act((t) => moveAccount(t, id, parent));
    return made(id, { AccountId: () => id, Arn: () => organizationArn(s.t.organization!, id), JoinedMethod: () => "CREATED" });
  },
  Policy(s, p) {
    if (p.need("Type") !== "SERVICE_CONTROL_POLICY") throw notSimulated(`a policy of the type ${p.text("Type")}. PacketWalk has service control policies`, p.lineOf("Type"));
    const id = s.act((t) => createScp(t, { name: p.need("Name"), description: p.text("Description"), document: p.json("Content") }));
    for (const target of p.texts("TargetIds")) s.act((t) => attachScp(t, id, target));
    return made(id, { Id: () => id, Arn: () => organizationArn(s.t.organization!, id), AwsManaged: () => "false" });
  },
};
const ram: Record<string, Handler> = {
  ResourceShare(s, p) {
    // "The default value is true" (aws-resource-ram-resourceshare.html).
    if (p.flag("AllowExternalPrincipals") !== false) throw notSimulated("sharing outside the organization. Set AllowExternalPrincipals to false", p.lineOf("AllowExternalPrincipals"));
    const gateways = p.texts("ResourceArns").map((arn) => /:transit-gateway\/(tgw-[0-9a-f]+)$/.exec(arn)?.[1]);
    if (gateways.some((g) => !g)) throw notSimulated("sharing something else than a transit gateway", p.lineOf("ResourceArns"));
    const id = s.act((t) => createResourceShare(t, { name: p.need("Name"), transitGatewayIds: gateways as string[], principals: p.texts("Principals").map(s.id) }));
    s.tag(id, p);
    return made(id, { Arn: () => `arn:aws:ram:${REGION.code}:${ACCOUNT_ID}:resource-share/${id}`, OwningAccountId: () => ACCOUNT_ID, FeatureSet: () => "STANDARD" });
  },
};

/** pipelineTemplates.ts, where Terraform's are as well. */
const codeCommit: Record<string, Handler> = { Repository: (s, p) => repositoryFrom(s, p, "RepositoryDescription") };
const codePipeline: Record<string, Handler> = { Pipeline: (s, p, r) => pipelineFrom(s, p, r, false) };

const SERVICES: Record<string, Record<string, Handler>> = { EC2: ec2, ElasticLoadBalancingV2: elb, CloudFront: cloudfront, S3: s3, Route53: route53, Route53Resolver: resolver, DirectConnect: directConnect, NetworkFirewall: firewall, IAM: iam, Organizations: organizations, RAM: ram, CodeCommit: codeCommit, CodePipeline: codePipeline };
export const handlersFor = (service: string): Record<string, Handler> => (service === "WAFv2" ? waf(false) : SERVICES[service]);
const handlersOf = (service: string, edge: boolean) => (service === "WAFv2" ? waf(edge) : edge ? undefined : SERVICES[service]);
/** For the page: which types can be brought in. */
export const IMPORTED_TYPES: string[] = Object.entries({ ...SERVICES, WAFv2: waf(false) }).flatMap(([service, types]) => Object.keys(types).map((x) => `AWS::${service}::${x}`));

/** Resources that ask for an address of their own go first, so that one AWS picks doesn't take it. */
const picksAddress = (r: TemplateResource): boolean => /PrivateIpAddress|PrivateIPv4Address|\bIp\b/.test(JSON.stringify(r.properties ?? ""));

/** For a stack: what `Ref` gives for its parameters and pseudo parameters, and what has to happen after each resource, such as the check that whoever makes the stack may make it. */
export interface StackSettings {
  parameters: Record<string, string>; pseudo: Record<string, string>; made(before: AwsTopology): void;
  /** For an update: what becomes of a resource that the stack has already. Undefined when it has to be made. */
  existing?(r: TemplateResource, handler: Handler, evaluate: (n: YamlNode) => YamlNode | undefined): { made: Made; unread: string[] } | undefined;
}

/** Make everything in a template, on top of what's in `s`. */
export function deploy(s: Stack, template: Template, edge: boolean, issue: (line: number, message: string, refused?: true) => void, stack?: StackSettings) {
  const items = template.resources.map((r) => ({ ...r, needs: referencesIn(r.properties), waits: r.dependsOn, picksAddress: picksAddress(r), label: `${r.id} (${r.type}, line ${r.line})` })), ids = new Set(items.map((r) => r.id));
  /** Parameters that PacketWalk's export has because a template can't know their values: known by what the export writes in their descriptions. */
  const given = (p: TemplateParameter): string | undefined => {
    if (stack) return stack.parameters[p.id];
    if (!template.ours) return undefined;
    const list = /^The ID of AWS's own prefix list (\S+)\. /.exec(p.description)?.[1], acl = /^The ARN of the web ACL (.+), from the outputs of the stack made with/.exec(p.description)?.[1];
    if (list) return AWS_PREFIX_LISTS.find((x) => x.name === list)?.id;
    if (acl) {
      const found = s.t.webAcls.find((a) => a.scope === "cloudfront" && a.name === acl);
      if (!found) throw new LeftOut(`the web ACL ${acl}, which is in the template for us-east-1. Paste that one too`, p.line);
      return found.id;
    }
    if (p.description.startsWith("yes, once sharing with AWS Organizations is enabled") && s.t.organization) { if (!s.t.organization.ramSharing) s.act(enableOrganizationSharing); return "yes"; }
    // The attachment that a VPN connection or a Direct Connect gateway's association makes by itself: here it's known at once.
    if (/^The ID of the transit gateway attachment of /.test(p.description)) {
      for (const r of template.resources) {
        if (r.type === "AWS::EC2::VPNConnection" && p.id === `${r.id}AttachmentId`) { const c = settle(r.id); return s.t.transitGatewayVpnAttachments.find((a) => a.vpnConnectionId === c.id)?.id; }
        if (r.type === "AWS::DirectConnect::DirectConnectGatewayAssociation" && p.id.replace(/AttachmentId$/, "") === referencesIn(entry(r.properties, "DirectConnectGatewayId")).concat(referencesIn(entry(r.properties, "AssociatedGatewayId"))).join("")) return settle(r.id).id;
      }
    }
    return undefined;
  };
  const { evaluate, condition } = evaluator(template, {
    given, isResource: (id) => ids.has(id), pseudo: stack?.pseudo,
    resource(id, attribute, line) {
      const m = settle(id);
      if (attribute === undefined) return s.here(m.ref);
      const v = m.attributes?.[attribute]?.() as string | string[] | undefined;
      if (v === undefined) throw new LeftOut(`the attribute ${attribute} of ${id}, which PacketWalk doesn't have`, line);
      return typeof v === "string" ? s.here(v) : v;
    },
  });
  // Of one that isn't made nothing is needed either.
  const wanted = (r: TemplateResource): boolean => { try { return r.condition === undefined || condition(r.condition, r.line); } catch { return true; } };
  const { settle, run } = deployer(s, issue, () => plan);
  const plan: Deployment<(typeof items)[number]> = {
    items: items.map((r) => { const [, service, name] = r.type.split("::"), useful = () => wanted(r) && !!handlersOf(service, edge)?.[name]; return { ...r, get needs() { return useful() ? r.needs : []; }, get waits() { return useful() ? r.waits : []; } }; }),
    // "In some cases, you must explicitly declare dependencies": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/troubleshooting.html
    advice: "a DependsOn",
    skipped: (r) => `${r.id} is needed here, but its condition ${r.condition} is false, so it isn't made.`,
    make(r) {
      if (r.condition !== undefined && !condition(r.condition, r.line)) return undefined;
      const [, service, name] = r.type.split("::"), handler = handlersOf(service, edge)?.[name];
      if (!handler) throw new LeftOut(edge && SERVICES[service]?.[name] ? `${r.type} in us-east-1: PacketWalk simulates ${REGION.code}` : `the type ${r.type}`, r.line);
      const before = s.t, kept = stack?.existing?.(r, handler, evaluate);
      if (kept) { stack!.made(before); return kept; }
      const p = new Properties(nodeSource(r.properties, evaluate), r.line), done = handler(s, p, r);
      stack?.made(before);
      return { made: done, unread: p.unread() };
    },
  };
  const outcome = run(), { skipped } = outcome;
  if (skipped.length) s.notes.add(`Not made, because the condition is false: ${skipped.map((r) => r.id).join(", ")}.`);
  template.notes.forEach((n) => s.notes.add(n));
  return { ...outcome, evaluate, condition };
}

/**
 * A network from a CloudFormation template, and from the one for us-east-1 if there is one (see `toCloudFormationEdge`). The topology is only complete when there are no errors.
 * It's what a stack would make in an empty account: VPCs come with their defaults, public addresses and ids are new, and whatever a template doesn't have is noted.
 */
export function parseCloudFormation(source: string, edgeSource = ""): ImportResult {
  const s = new Stack("a template", (p, key, r, most) => p.text(key) ?? generated(r, most)), errors: ImportIssue[] = [];
  const run = (from: string, edge: boolean) => {
    const issue = (line: number, message: string) => errors.push({ ...(edge ? { file: EDGE_FILE } : {}), line, message });
    try { deploy(s, readTemplate(from), edge, issue); } catch (e) { if (e instanceof TemplateError) issue(e.line, e.message); else throw e; }
  };
  if (edgeSource.trim()) run(edgeSource, true);
  run(source, false);
  return finished(s, errors);
}
