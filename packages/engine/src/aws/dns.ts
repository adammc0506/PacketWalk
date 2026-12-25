// DNS in a VPC: its two DNS attributes, DHCP option sets, instances' DNS names, and what the Amazon DNS server answers.
import { cidrContains } from "../shared/ip";
import { dnsServerIp, RFC1918 } from "./cidr";
import { nameTag, noDhcpOptions, noVpc, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { inDomain, lookInZone, vpcsOfZone, zoneForName, zonesOfVpc } from "./hostedZones";
import { publicIpOf, subnetOf } from "./instances";
import { wholeOf } from "./accounts";
import { activePeering } from "./peering";
import { interfaceEndpoints, labelOf, nameOf, newId, REGION, type AwsTopology, type DhcpOptions, type Instance, type LoadBalancer, type ResolverRule, type Vpc, type VpcPeeringConnection } from "./topology";
import { endpointDnsNames, endpointNamed } from "./interfaceEndpoints";
import { isNetwork, loadBalancerDnsName, loadBalancerSubnets } from "./loadBalancers";
import { nodesInDns } from "./loadBalancing";
import { CLOUDFRONT, serviceNamed, serviceOf } from "./services";
import { shareTransitGateway } from "./transitGateways";
import { rulesFor, rulesOfVpc, specificity } from "./resolver";
import { INTERNET, walk, type AwsTrace, type AwsWalkRequest } from "./walk";

/** "curl https://checkip.amazonaws.com" prints your public address: https://docs.aws.amazon.com/cli/latest/userguide/cli-services-ec2-sg.html */
export const CHECK_IP = "checkip.amazonaws.com";
/** The internet names PacketWalk knows. Their addresses are simulated ones, from a block reserved for documentation (RFC 5737). */
export const INTERNET_HOSTS: Record<string, string> = { [CHECK_IP]: "198.51.100.20", "example.com": "198.51.100.21" };

// -- The VPC's DNS attributes: https://docs.aws.amazon.com/vpc/latest/userguide/AmazonDNS-concepts.html ("DNS attributes for your VPC")

/** Both attributes are on. Only then do instances get public DNS names, and can the Amazon DNS server resolve private ones (same page, "Rules and considerations"). */
export const dnsNamesOn = (v: Vpc): boolean => v.enableDnsSupport !== false && !!v.enableDnsHostnames;

/**
 * "You can only enable DNS hostnames if you've enabled DNS support": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVpcAttribute.html
 * The page doesn't say what happens to DNS hostnames when DNS support is switched off afterwards. Here they stay on, without effect.
 */
export function modifyVpcAttribute(t: AwsTopology, vpcId: string, attribute: "enableDnsSupport" | "enableDnsHostnames", value: boolean): Result {
  const vpc = t.vpcs.find((v) => v.id === vpcId);
  if (!vpc) return noVpc(vpcId);
  if (attribute === "enableDnsHostnames" && value && vpc.enableDnsSupport === false) return refuse("InvalidParameterValue", `DNS hostnames can't be enabled for ${vpcId} while its DNS resolution (enableDnsSupport) is disabled. Enable that first.`);
  return { topology: { ...t, vpcs: replace(t.vpcs, vpcId, { [attribute]: value }) } };
}

/** The console's "Edit VPC settings". The API takes each attribute in a request of its own; if one is refused, nothing changes here. */
export function editVpcSettings(t: AwsTopology, vpcId: string, to: { dnsSupport: boolean; dnsHostnames: boolean; dhcpOptionsId?: string }): Result {
  const vpc = t.vpcs.find((v) => v.id === vpcId);
  if (!vpc) return noVpc(vpcId);
  let next = t;
  for (const [attribute, value] of [["enableDnsSupport", to.dnsSupport], ["enableDnsHostnames", to.dnsHostnames]] as const) {
    if (value === (vpc[attribute] ?? attribute === "enableDnsSupport")) continue;
    const r = modifyVpcAttribute(next, vpcId, attribute, value);
    if (r.error) return r;
    next = r.topology;
  }
  return to.dhcpOptionsId === vpc.dhcpOptionsId ? { topology: next } : associateDhcpOptions(next, vpcId, to.dhcpOptionsId);
}

// -- DHCP option sets: https://docs.aws.amazon.com/vpc/latest/userguide/DHCPOptionSet.html, unless another page is named

export const AMAZON_PROVIDED_DNS = "AmazonProvidedDNS";
/** For `associateDhcpOptions`: no option set at all. (The API's word for it is, confusingly, `default`.) */
export const NO_DHCP_OPTIONS = "none";
/** The Amazon DNS server's other address: https://docs.aws.amazon.com/vpc/latest/userguide/AmazonDNS-concepts.html */
const LINK_LOCAL_DNS = "169.254.169.253";
/** "If you're using AmazonProvidedDNS in another Region, specify region.compute.internal": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateDhcpOptions.html. Also the end of private DNS names. */
export const INTERNAL_DOMAIN = `${REGION.code}.compute.internal`;
export const NETBIOS_NODE_TYPES = [1, 2, 4, 8];

type DhcpSettings = Omit<DhcpOptions, "id" | "tags">;
const isIp = (s: string) => /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split(".").every((o) => Number(o) <= 255);

/**
 * Up to four addresses in each list, and node types 1, 2, 4 and 8 (also on API_CreateDhcpOptions.html). `AmazonProvidedDNS` can stand among up to three addresses.
 * What has to be there: "You must specify at least one of the following properties: DomainNameServers, NetbiosNameServers, NtpServers. If you specify NetbiosNameServers, you
 * must specify NetbiosNodeType": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-ec2-dhcpoptions.html. The other pages don't mention that.
 */
function dhcpProblem(d: DhcpSettings): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  const lists: [string, string[]][] = [["domain-name-servers", d.domainNameServers], ["ntp-servers", d.ntpServers], ["netbios-name-servers", d.netbiosNameServers]];
  if (lists.every(([, list]) => !list.length)) return { code: "MissingParameter", message: "Specify at least one of domain name servers, NTP servers and NetBIOS name servers." };
  for (const [key, list] of lists) {
    if (list.length > 4) return bad(`${key} can have up to four servers, not ${list.length}.`);
    const wrong = list.find((s) => !isIp(s) && !(key === "domain-name-servers" && s === AMAZON_PROVIDED_DNS));
    if (wrong !== undefined) return bad(`Value (${wrong}) for ${key} is invalid. Use IPv4 addresses${key === "domain-name-servers" ? `, or ${AMAZON_PROVIDED_DNS}` : ""}.`);
  }
  if (d.netbiosNodeType !== undefined && !NETBIOS_NODE_TYPES.includes(d.netbiosNodeType)) return bad(`Value (${d.netbiosNodeType}) for netbios-node-type is invalid. It's 1, 2, 4 or 8.`);
  if (d.netbiosNameServers.length && d.netbiosNodeType === undefined) return { code: "MissingParameter", message: "NetBIOS name servers need a NetBIOS node type. AWS recommends 2." };
  if (d.domainName !== undefined && !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*( [a-z0-9_-]+(\.[a-z0-9_-]+)*)*$/i.test(d.domainName)) return bad(`Value (${d.domainName}) for domain-name is invalid. Use a name such as example.com.`);
  return null;
}

/** "You can create as many additional DHCP option sets as you want", and "you can't modify it" afterwards. */
export function createDhcpOptions(t: AwsTopology, input: Partial<DhcpSettings> & { name?: string }): Result {
  const tidy = (list: string[] = []) => list.map((s) => s.trim()).filter(Boolean);
  const domainName = input.domainName?.trim().replace(/\s+/g, " ");
  const settings: DhcpSettings = {
    domainNameServers: tidy(input.domainNameServers), ntpServers: tidy(input.ntpServers), netbiosNameServers: tidy(input.netbiosNameServers),
    ...(domainName ? { domainName } : {}), ...(input.netbiosNodeType !== undefined ? { netbiosNodeType: input.netbiosNodeType } : {}),
  };
  const problem = tagProblem(nameTag(input.name)) ?? dhcpProblem(settings);
  if (problem) return { error: problem };
  const set: DhcpOptions = { id: newId("dopt"), tags: nameTag(input.name), ...settings };
  return { topology: { ...t, dhcpOptions: [...t.dhcpOptions, set] }, id: set.id };
}

export const vpcsWithDhcpOptions = (t: AwsTopology, id: string): Vpc[] => t.vpcs.filter((v) => v.dhcpOptionsId === id);

/**
 * One set per VPC, and one set for as many VPCs as you like. Without an id the VPC goes back to the Region's default set. Instances "automatically pick up the changes within a few hours",
 * when they renew their lease; here they do so at once.
 */
export function associateDhcpOptions(t: AwsTopology, vpcId: string, id: string | undefined): Result {
  if (!t.vpcs.some((v) => v.id === vpcId)) return noVpc(vpcId);
  if (id && id !== NO_DHCP_OPTIONS && !t.dhcpOptions.some((d) => d.id === id)) return noDhcpOptions(id);
  return { topology: { ...t, vpcs: replace(t.vpcs, vpcId, { dhcpOptionsId: id }) } };
}

/** "You can't delete a DHCP option set if it's in use." */
export function deleteDhcpOptions(t: AwsTopology, id: string): Result {
  if (!t.dhcpOptions.some((d) => d.id === id)) return noDhcpOptions(id);
  const users = vpcsWithDhcpOptions(t, id);
  if (users.length) return refuse("DependencyViolation", `The dhcpOptions '${id}' has dependencies and cannot be deleted. Choose another DHCP option set, or none, for ${users.map(labelOf).join(", ")} first.`);
  return { topology: { ...t, dhcpOptions: t.dhcpOptions.filter((d) => d.id !== id) } };
}

/**
 * What the VPC's instances get from DHCP: DNS servers by address, and the domains that complete a name without dots ("used to complete unqualified DNS hostnames").
 * Without an option set, "for EC2 instances built on the Nitro System, AWS configures 169.254.169.253 as the default domain name server", and ones built on Xen have none:
 * https://docs.aws.amazon.com/vpc/latest/userguide/DHCPOptionSetConcepts.html. PacketWalk has no instance types, and takes them for Nitro ones, as t3.micro in the exports is.
 * (DHCPOptionSet.html says, without that detail, that having no set "disables domain name resolution".)
 * Several domain names separated by spaces: "some Linux operating systems accept" them, Windows "treat[s] the value as a single domain".
 */
export function dnsSettings(t: AwsTopology, vpc: Vpc, os: Instance["os"] = "Amazon Linux"): { servers: string[]; domains: string[] } {
  if (vpc.dhcpOptionsId === NO_DHCP_OPTIONS) return { servers: [LINK_LOCAL_DNS], domains: [] };
  const set = t.dhcpOptions.find((d) => d.id === vpc.dhcpOptionsId);
  if (!set) return { servers: [dnsServerIp(vpc)], domains: [INTERNAL_DOMAIN] };
  const domain = set.domainName?.toLowerCase();
  return { servers: set.domainNameServers.map((s) => (s === AMAZON_PROVIDED_DNS ? dnsServerIp(vpc) : s)), domains: !domain ? [] : os === "Windows" ? [domain] : domain.split(" ") };
}

// -- Instances' names

const dashed = (ip: string) => ip.replace(/\./g, "-");
const vpcOfInstance = (t: AwsTopology, i: Instance) => t.vpcs.find((v) => v.id === subnetOf(t, i)?.vpcId);

/** The IP name, which exists "for the life of the EC2 instance": https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/hostname-types.html. Resource names (i-0123...) aren't simulated. */
export const privateDnsName = (i: Instance): string => `ip-${dashed(i.networkInterface.privateIp)}.${INTERNAL_DOMAIN}`;

/** Only when the instance has a public address, and both DNS attributes of its VPC are on (AmazonDNS-concepts.html). The format is on hostname-types.html ("IPv4 - IP based name"). */
export function publicDnsName(t: AwsTopology, i: Instance): string | undefined {
  const vpc = vpcOfInstance(t, i);
  const ip = publicIpOf(t, i);
  return vpc && ip && dnsNamesOn(vpc) ? `ec2-${dashed(ip)}.${REGION.code}.compute.amazonaws.com` : undefined;
}

/** Each side's DNS resolution over a peering connection, as far as it works: the connection is active, and both VPCs have both DNS attributes on (vpc-peering-dns.html). */
export function peeringDns(t: AwsTopology, p: VpcPeeringConnection): { requester: boolean; accepter: boolean } {
  const works = p.status === "active" && [p.requesterVpcId, p.accepterVpcId].every((id) => { const v = t.vpcs.find((x) => x.id === id) ?? wholeOf(t).vpcs.find((x) => x.id === id); return !!v && dnsNamesOn(v); });
  return { requester: works && !!p.requesterDnsResolution, accepter: works && !!p.accepterDnsResolution };
}

/**
 * Whether a public name of an instance in `home` gives its private address to someone in `asker`: "inside the network of the instance" (AmazonDNS-concepts.html), over a peering connection
 * when `home`'s side allows it, and through a transit gateway, whose DNS support does the same (https://docs.aws.amazon.com/vpc/latest/tgw/create-tgw.html). That's on by default for gateways
 * (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_TransitGatewayRequestOptions.html) and attachments (API_CreateTransitGatewayVpcAttachmentRequestOptions.html), and PacketWalk can't switch it off.
 */
function seesPrivate(t: AwsTopology, asker: Vpc, home: Vpc): boolean {
  if (asker.id === home.id) return true;
  const p = activePeering(t, asker.id, home.id);
  const dns = p && peeringDns(t, p);
  return !!dns && (p.requesterVpcId === home.id ? dns.requester : dns.accepter) || shareTransitGateway(t, asker.id, home.id);
}

// -- Answers

/**
 * `failed`: the server gives up (SERVFAIL), because a forwarded query gets no answer.
 * `missing`: no address, because there's no such name, or (`noData`) a name without an address record. `unknown`: PacketWalk can't tell.
 * `addresses` is there when a record has several, `cnames` when CNAME records led on: each name, and the one it's an alias of. `note` is worth telling although the answer is fine.
 */
export type DnsAnswer = (
  { address: string; addresses?: string[]; cnames?: [string, string][]; note?: string } | { missing: string; noData?: true } | { unknown: string } | { failed: string }
) & {
  /** The query a Resolver rule forwarded, as the outbound endpoint sent it. */
  forwarded?: { request: AwsWalkRequest; trace: AwsTrace };
};

/** How a question got to a VPC's Resolver. `inbound`: through an inbound endpoint. `seen`: the VPCs whose rules forwarded it already. */
interface Via { inbound?: boolean; seen: string[] }

const PRIVATE_NAME = new RegExp(`^ip-(\\d{1,3}-\\d{1,3}-\\d{1,3}-\\d{1,3})\\.${INTERNAL_DOMAIN.replace(/\./g, "\\.")}$`);
const RESOURCE_NAME = new RegExp(`^i-[0-9a-f]+\\.${INTERNAL_DOMAIN.replace(/\./g, "\\.")}$`);
const PUBLIC_NAME = new RegExp(`^ec2-(\\d{1,3}-\\d{1,3}-\\d{1,3}-\\d{1,3})\\.${REGION.code}\\.compute\\.amazonaws\\.com$`);
const undash = (s: string) => s.replace(/-/g, ".");

/**
 * With DNS hostnames on, the Amazon DNS server has rules of its own for these domains, beside one for each private hosted zone of the VPC:
 * https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-overview-forward-vpc-to-network-autodefined-rules.html
 * Of the rules that match a name, "the rule that contains the most specific domain name" counts: resolver-overview-forward-vpc-to-network-domain-name-matches.html, in the same guide.
 */
const AMAZON_DOMAINS = [INTERNAL_DOMAIN, `${REGION.code}.compute.amazonaws.com`];

/**
 * What the VPC's private hosted zones say about a name, or undefined when none is about it: then it's "resolved as a regular DNS query". `path` holds the CNAME records followed so far.
 * https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zone-private-considerations.html, also for both DNS attributes being needed.
 */
function privateAnswer(t: AwsTopology, name: string, asker: Vpc, path: string[], via: Via): DnsAnswer | undefined {
  const zone = dnsNamesOn(asker) ? zoneForName(zonesOfVpc(t, asker.id), name) : undefined;
  const amazon = AMAZON_DOMAINS.find((d) => inDomain(name, d));
  if (!zone || (amazon && amazon.length > zone.name.length)) return undefined;
  if (amazon === zone.name) return { unknown: `AWS's documentation doesn't say whether the private hosted zone ${zone.name} or Amazon's own names in that domain come first.` };
  const found = lookInZone(zone, name);
  // "VPC Resolver returns NXDOMAIN (non-existent domain) to the client and doesn't retry the query against public DNS." The option that changes that, public DNS fallback, is off by default and isn't simulated.
  if (found === "no-name") return { missing: `The private hosted zone ${zone.name} has no record for ${name}. It answers for the whole domain in this VPC, so public DNS isn't asked.` };
  if (found === "no-data") return { missing: `${name} is the private hosted zone itself, which has no A record of its own: only NS and SOA records.`, noData: true };
  if (found === "unsettled") return { unknown: `A wildcard record of the private hosted zone ${zone.name} covers ${name}, but the zone also has a record at or below a name in between. AWS's documentation doesn't say what happens then.` };
  if (found.type === "A") return { address: found.values[0], ...(found.values.length > 1 ? { addresses: found.values } : {}) };
  // The server follows the alias like any other question, also into another zone (hosted-zone-private-public-dns-fallback.html, "Considerations") or to public DNS.
  const [to] = found.values;
  if (to === name || path.includes(to)) return { unknown: `The CNAME records lead round in a circle: ${[...path, name, to].join(", ")}. AWS's documentation doesn't say what comes back then.` };
  const next = answer(t, to, asker, [...path, name], via);
  const lead = `${name} is a CNAME record for ${to}. `;
  return "address" in next ? { ...next, cnames: [[name, to], ...(next.cnames ?? [])] } : "missing" in next ? { ...next, missing: lead + next.missing } : "failed" in next ? { ...next, failed: lead + next.failed } : { unknown: lead + next.unknown };
}

/** Several addresses always come in the same order here. For the endpoint's names AWS picks "a healthy endpoint network interface, using the round robin algorithm" (privatelink-access-aws-services.html). */
const addressAnswer = (addresses: string[]): DnsAnswer => ({ address: addresses[0], ...(addresses.length > 1 ? { addresses } : {}) });

/**
 * A service's public name in a VPC with an interface endpoint that has private DNS names on. AWS keeps "a hidden, AWS-managed private hosted zone" for it, which works like any other: it needs both DNS attributes
 * (https://docs.aws.amazon.com/vpc/latest/privatelink/privatelink-access-aws-services.html), a more specific zone goes first, and it "only works within the VPC with the interface endpoint"
 * (https://docs.aws.amazon.com/whitepapers/latest/building-scalable-secure-multi-vpc-network-infrastructure/centralized-access-to-vpc-private-endpoints.html).
 * With it on, "requests from [...] your VPC use the interface endpoint to access Amazon S3" (vpc-endpoints-s3.html), so a bucket's name leads there too. "Only for inbound" leaves the VPC's own queries as they were,
 * and has "requests from your on-premises network use the interface endpoint" (same page): those come in through an inbound Resolver endpoint.
 */
function managedAnswer(t: AwsTopology, name: string, asker: Vpc, via: Via): DnsAnswer | undefined {
  const service = serviceNamed(name)?.service;
  if (!service || !dnsNamesOn(asker)) return undefined;
  const e = interfaceEndpoints(t).find((x) => x.vpcId === asker.id && x.service === service.key && (x.privateDns === "all" || !!via.inbound && x.privateDns === "inbound-only"));
  const zone = zoneForName(zonesOfVpc(t, asker.id), name);
  return e && !(zone && zone.name.length >= service.host.length) ? addressAnswer(e.interfaces.map((n) => n.privateIp)) : undefined;
}

/** Why a service's public name gives its public address although there's an interface endpoint for it, here or in a connected VPC. */
function unusedEndpoint(t: AwsTopology, name: string, asker: Vpc | undefined): string | undefined {
  const service = serviceNamed(name)?.service;
  if (!service || !asker) return undefined;
  const all = interfaceEndpoints(t).filter((e) => e.service === service.key);
  const own = all.filter((e) => e.vpcId === asker.id).sort((a, b) => Number(!!b.privateDns) - Number(!!a.privateDns))[0];
  if (own?.privateDns === "inbound-only") return `This is the public address. ${labelOf(own)} has private DNS only for inbound endpoints, so the VPC's own traffic keeps using the gateway endpoint.`;
  if (own?.privateDns) return `This is the public address. The private DNS names of ${labelOf(own)} aren't used, because ${labelOf(asker)} needs both DNS resolution (enableDnsSupport) and DNS hostnames (enableDnsHostnames) on for that. Turn them on under Edit VPC settings.`;
  if (own) return `This is the public address, because private DNS names are off for the interface endpoint ${labelOf(own)}. Turn them on, or use the endpoint's own DNS name: ${endpointDnsNames(t, own).regional}.`;
  const far = all.find((e) => activePeering(t, asker.id, e.vpcId) || shareTransitGateway(t, asker.id, e.vpcId));
  return far && `This is the public address. Private DNS names of an interface endpoint only work in its own VPC. To use ${labelOf(far)} from here, ask for its own DNS name, ${endpointDnsNames(t, far).regional}, or make a private hosted zone ${serviceOf(far.service).host} with its addresses.`;
}

/** Why a private hosted zone that has the name wasn't used, if there's one. */
function unusedZone(t: AwsTopology, name: string, asker: Vpc | undefined): string | undefined {
  const own = asker && zoneForName(zonesOfVpc(t, asker.id), name);
  if (own) return dnsNamesOn(asker) ? undefined : `The private hosted zone ${own.name} isn't used, because ${labelOf(asker)} needs both DNS resolution (enableDnsSupport) and DNS hostnames (enableDnsHostnames) on for that. Turn them on under Edit VPC settings.`;
  const other = zoneForName(t.hostedZones, name);
  if (!other) return undefined;
  if (!asker) return `A DNS server outside AWS doesn't see the private hosted zone ${other.name}. Only the Amazon DNS server of an associated VPC does.`;
  return `The private hosted zone ${other.name} isn't associated with ${labelOf(asker)}${vpcsOfZone(t, other).length ? `, only with ${vpcsOfZone(t, other).map(labelOf).join(", ")}` : ""}.`;
}

/** More domains the Resolver has rules of its own for (autodefined-rules.html, as at `AMAZON_DOMAINS`). Those for looking up names by address aren't here, because that isn't simulated. */
const LOCAL_DOMAINS = [...AMAZON_DOMAINS, "localhost", "localdomain"];

/**
 * What a name gives when one of the VPC's Resolver rules forwards it, or undefined when none does. Pages: https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/
 * - "Resolver checks for domain names in rules" first (resolver-overview-forward-vpc-to-network-where-to-forward-queries.html), and the most specific rule counts, a private hosted zone's and Amazon's own among them (resolver-overview-forward-vpc-to-network-autodefined-rules.html).
 * - For the same domain name "the VPC Resolver rule takes precedence" over a private hosted zone (hosted-zone-private-considerations.html), and "if you want to override an autodefined rule, you can create a conditional forwarding rule for the same domain name".
 * - With a system rule "VPC Resolver resolves DNS queries for specified subdomains that would otherwise be resolved by DNS resolvers on your network" (resolver-overview-forward-vpc-to-network-using-rules.html): here as if there were no rules.
 * - "VPC Resolver doesn't automatically forward DNS queries for some amazonaws.com subdomains even if you create a forwarding rule for amazonaws.com" (same page). Which ones: it refers to the list of autodefined
 *   rules, where that's the Region's compute.amazonaws.com. Being more specific, it goes first like any other.
 */
function forwardAnswer(t: AwsTopology, name: string, asker: Vpc, path: string[], via: Via): DnsAnswer | undefined {
  const rules = rulesFor(rulesOfVpc(t, asker.id), name);
  const [rule] = rules;
  if (!rules.some((r) => r.type === "FORWARD")) return undefined;
  const service = serviceNamed(name)?.service;
  const managed = interfaceEndpoints(t).some((e) => e.vpcId === asker.id && e.service === service?.key && (e.privateDns === "all" || !!via.inbound && e.privateDns === "inbound-only"));
  const local = !dnsNamesOn(asker) ? [] : [...zonesOfVpc(t, asker.id).map((z) => z.name), ...LOCAL_DOMAINS, ...(service && managed ? [service.host] : [])].filter((d) => inDomain(name, d));
  if (local.some((d) => d.length > specificity(rule.domain))) return undefined;
  if (rules.length > 1) return { unknown: `${rules.map(labelOf).join(" and ")} are both for ${rule.domain} in ${labelOf(asker)}. AWS only says that with more than one rule "the domain might not work". Keep one of them.` };
  if (path.length) return { unknown: `${labelOf(rule)} is about ${name}, but AWS's documentation doesn't say whether a name that a CNAME record leads to is looked up with Resolver rules too.` };
  // "It can cause a loop where the query is continually passed between the inbound and outbound endpoints" (best-practices-resolver-endpoints.html). The answer is SERVFAIL then: https://repost.aws/knowledge-center/route53-dns-servfail-response
  if (via.seen.includes(asker.id)) return { failed: `The query goes round in a loop: ${labelOf(rule)} in ${labelOf(asker)} forwards it, and it comes back in through an inbound endpoint of the same VPC. Don't associate the rule with the inbound endpoint's own VPC.` };
  return forward(t, rule, name, { seen: [...via.seen, asker.id] });
}

/**
 * Through the rule's outbound endpoint, also when that's in another VPC (see `associateResolverRule`), to its targets. "VPC Resolver doesn't choose IP addresses based on the order that the IP addresses are listed in"
 * (resolver-forwarding-outbound-queries-endpoint-values.html), and the guide doesn't say how it picks a target. So every way is tried here: one that works is enough, and those that don't are mentioned.
 */
function forward(t: AwsTopology, rule: ResolverRule, name: string, via: Via): DnsAnswer {
  const endpoint = t.resolverEndpoints.find((e) => e.id === rule.resolverEndpointId);
  // "If you delete an outbound endpoint, VPC Resolver stops forwarding DNS queries [...] for rules that specify the deleted outbound endpoint" (resolver-forwarding-outbound-queries-managing.html).
  if (!endpoint) return { unknown: `The outbound endpoint of ${labelOf(rule)} was deleted, so the rule forwards nothing. AWS's documentation doesn't say what a query for ${rule.domain} gives then.` };
  const ways = rule.targets.flatMap(({ ip, port }) => endpoint.interfaces.map((n) => {
    const request: AwsWalkRequest = { source: n.id, destinationIp: ip, protocol: "udp", port };
    return { ip, from: n.privateIp, request, trace: walk(t, request) };
  }));
  const how = `${labelOf(rule)} forwards ${rule.domain === "." ? "every name" : rule.domain} through ${labelOf(endpoint)}`;
  const working = ways.filter((w) => w.trace.ok);
  const first = working[0] ?? ways[0];
  const forwarded = { request: first.request, trace: first.trace };
  if (!working.length) return { failed: `${how} to ${rule.targets.map((x) => x.ip).join(", ")}, but no answer comes back. ${first.trace.summary}`, forwarded };
  const answers = [...new Map(working.map((w) => [w.ip, w])).values()].map((w) => ({ ip: w.ip, answer: serverAnswer(t, w.ip, w.trace, name, via) }));
  const { answer: found, ip } = answers[0];
  const broken = ways.find((w) => !w.trace.ok);
  const warn = [
    broken ? `AWS can use any of the endpoint's addresses, and ${broken.from} gets no answer from ${broken.ip}: ${broken.trace.summary}` : "",
    answers.some((a) => JSON.stringify(a.answer) !== JSON.stringify(found)) ? "The rule's targets don't all say the same, and AWS may ask any of them." : "",
  ].filter(Boolean).join(" ");
  const note = `${how} to ${ip}.${warn && ` ${warn}`}`;
  // Only the first of several forwards is shown on the map.
  return "address" in found ? { ...found, note: found.note ? `${note} ${found.note}` : note, forwarded } : "missing" in found ? { ...found, missing: `${note} ${found.missing}`, forwarded } : "failed" in found ? { failed: `${note} ${found.failed}`, forwarded } : { unknown: `${note} ${found.unknown}`, forwarded };
}

/** What the DNS server at the end of a trace says about a full name: an inbound endpoint, an instance's DNS software, or a server on the internet. */
function serverAnswer(t: AwsTopology, ip: string, trace: AwsTrace, name: string, via: Via = { seen: [] }): DnsAnswer {
  const inbound = t.resolverEndpoints.find((e) => e.id === trace.resolver);
  const vpc = inbound && t.vpcs.find((v) => v.id === inbound.vpcId);
  if (vpc) {
    if (vpc.enableDnsSupport === false) return { unknown: `DNS resolution (enableDnsSupport) is off in ${labelOf(vpc)}, the VPC of the inbound endpoint. AWS's documentation doesn't say what the endpoint answers then.` };
    // "Creating an inbound endpoint doesn't change the behavior of VPC Resolver, it just provides a path": resolver-overview-forward-network-to-vpc.html. So its VPC's rules and private hosted zones count.
    return answer(t, name, vpc, [], { ...via, inbound: true });
  }
  if (trace.delivered) {
    const at = t.instances.find((i) => i.id === trace.delivered!.instanceId)!;
    if (!at.dnsServer) return { unknown: `${ip} answers, but what a DNS server on an instance says isn't simulated until you give it a domain, under DNS server on the instance's Details tab.` };
    const { domain, records } = at.dnsServer;
    const record = records.find((r) => r.name === name);
    if (record) return { address: record.address };
    return inDomain(name, domain) ? { missing: `${labelOf(at)} answers for ${domain}, and has no record for ${name}.` } : { unknown: `${labelOf(at)} is a DNS server for ${domain}. What it says about other names isn't simulated.` };
  }
  return trace.path.includes(INTERNET) && !trace.service ? answer(t, name, undefined) : { unknown: `${ip} isn't a DNS server that PacketWalk simulates.` };
}

/** Why a DNS server's domain can't be looked up: no rule forwards it, or not in this VPC. */
function unusedRule(t: AwsTopology, name: string, asker: Vpc | undefined): string | undefined {
  const server = t.instances.find((i) => i.dnsServer && inDomain(name, i.dnsServer.domain));
  if (!server) return undefined;
  const rule = asker && rulesFor(t.resolverRules.filter((r) => r.type === "FORWARD" && r.domain !== "."), name)[0];
  return `Only the DNS server on ${labelOf(server)} knows ${server.dnsServer!.domain}. ${!asker ? "Public DNS doesn't." : rule && !rule.vpcIds.includes(asker.id) ? `The Resolver rule ${labelOf(rule)} forwards ${rule.domain}, but isn't associated with ${labelOf(asker)}.` : `No Resolver rule forwards the name from ${labelOf(asker)}.`}`;
}

/** What a full name (lower case, no final dot) gives. `asker` is the VPC whose Amazon DNS server is asked, or undefined for a DNS server outside AWS. */
function answer(t: AwsTopology, name: string, asker: Vpc | undefined, path: string[] = [], via: Via = { seen: [] }): DnsAnswer {
  const own = asker && (forwardAnswer(t, name, asker, path, via) ?? managedAnswer(t, name, asker, via) ?? privateAnswer(t, name, asker, path, via));
  if (own) return own;
  const note = unusedZone(t, name, asker) ?? unusedEndpoint(t, name, asker);
  const found = regularAnswer(t, name, asker);
  return !note ? found : "address" in found ? { ...found, note } : "unknown" in found ? { unknown: `${note} ${found.unknown}` } : found;
}

/** The nodes with a healthy target, or only that in `zone`: see `nodesInDns`. */
function balancerAnswer(t: AwsTopology, l: LoadBalancer, zone?: string): DnsAnswer {
  const azOf = (n: LoadBalancer["interfaces"][number]) => t.subnets.find((s) => s.id === n.subnetId)?.az;
  const nodes = nodesInDns(t, l);
  const asked = nodes.filter((n) => !zone || azOf(n) === zone);
  if (!asked.length) return { missing: `The node of ${l.name} in ${zone} isn't in DNS: it has no healthy target there.` };
  const found = addressAnswer(asked.map((n) => n.publicIp ?? n.privateIp));
  const left = zone ? [] : l.interfaces.filter((n) => !nodes.includes(n)).map(azOf);
  return left.length && "address" in found ? { ...found, note: `${l.name} also has a node in ${left.join(" and ")}, left out because it has no healthy target there.` } : found;
}

/** Without private hosted zones: instances' names, and public DNS. */
function regularAnswer(t: AwsTopology, name: string, asker: Vpc | undefined): DnsAnswer {
  if (Object.hasOwn(INTERNET_HOSTS, name)) return { address: INTERNET_HOSTS[name] };
  // A gateway endpoint changes nothing here: through one, instances "access the service using its public endpoint", and only the route differs.
  // https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html ("Security")
  // An interface endpoint's own names "are public", and "DNS requests from outside the VPC still return the private IP addresses": privatelink-access-aws-services.html, same guide.
  const endpoint = endpointNamed(t, name);
  if (endpoint) return addressAnswer(endpoint.addresses);
  // Also for an internal load balancer: its name "is publicly resolvable to the private IP addresses of the nodes" (https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/how-elastic-load-balancing-works.html).
  // With an internet-facing one, a VPC's own instances get the public addresses too.
  const balancer = t.loadBalancers.find((l) => loadBalancerDnsName(l).toLowerCase() === name);
  if (balancer) return balancerAnswer(t, balancer);
  // "You can use DNS names with the following syntax to determine the IP addresses of the Network Load Balancer nodes: `az`.`name`-`id`.elb.`region`.amazonaws.com" (network-load-balancers.html, its guide).
  const zonal = t.loadBalancers.find((l) => isNetwork(l) && name.endsWith(`.${loadBalancerDnsName(l).toLowerCase()}`));
  const zone = zonal && name.slice(0, -loadBalancerDnsName(zonal).length - 1);
  if (zonal && loadBalancerSubnets(t, zonal).some((s) => s.az === zone)) return balancerAnswer(t, zonal, zone);
  // On AWS a distribution's name gives several addresses, of the edge location that suits the viewer. Whether a disabled one's still does isn't documented: here it does.
  if (t.distributions.some((d) => d.domainName === name)) return { address: CLOUDFRONT.viewerIp };
  const named = serviceNamed(name);
  if (named) return { address: named.service.address };
  const publicIp = PUBLIC_NAME.exec(name)?.[1];
  if (publicIp) {
    const i = t.instances.find((x) => publicIpOf(t, x) === undash(publicIp));
    const home = i && vpcOfInstance(t, i);
    if (!i || !home) return { unknown: `No instance has the public address ${undash(publicIp)}, and AWS's documentation doesn't say what its name gives then.` };
    if (!publicDnsName(t, i)) return { missing: `${labelOf(i)} has no public DNS name: its VPC ${labelOf(home)} needs both DNS resolution and DNS hostnames enabled.` };
    return { address: asker && seesPrivate(t, asker, home) ? i.networkInterface.privateIp : publicIpOf(t, i)! };
  }
  const privateIp = PRIVATE_NAME.exec(name)?.[1];
  if (privateIp || RESOURCE_NAME.test(name)) {
    if (!asker) return { missing: "A DNS server outside AWS knows no private names." };
    // "If at least one of the attributes is set to false [...] The Route 53 Resolver cannot resolve Amazon-provided private DNS hostnames" (AmazonDNS-concepts.html).
    if (!dnsNamesOn(asker)) return { missing: `The Amazon DNS server answers for instances' private names only when the VPC has DNS hostnames (enableDnsHostnames) on. They're off in a new VPC. Turn them on under Edit VPC settings of ${labelOf(asker)}, or use the private address.` };
    if (!privateIp) return { unknown: "Resource names, which have the instance's ID, aren't simulated. Use the private IP DNS name on the instance's page." };
    const ip = undash(privateIp);
    // "for communication between instances in the same VPC or in connected VPCs" (AmazonDNS-concepts.html). Over peering there's an exception: "If the IPv4 CIDR block of a VPC in a VPC peering connection falls
    // outside of the private IPv4 address ranges specified by RFC 1918, private DNS hostnames for that VPC cannot be resolved to private IP addresses", unless DNS resolution is enabled for the connection:
    // https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html ("Connections"). A VPC's block is wholly inside one of those ranges or outside them, so the address tells.
    const homes = t.instances.flatMap((i) => (i.networkInterface.privateIp === ip ? vpcOfInstance(t, i) ?? [] : []));
    if (homes.some((home) => seesPrivate(t, asker, home))) return { address: ip };
    const peer = homes.find((home) => activePeering(t, asker.id, home.id));
    if (peer && RFC1918.some((c) => cidrContains(c, ip))) return { address: ip };
    return peer ? { missing: `${ip} is in ${labelOf(peer)}, outside the private ranges of RFC 1918 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16). Private DNS names of such a peer VPC only resolve with DNS resolution enabled for its side of the VPC peering connection. Turn it on under DNS on the connection's page.` } : { unknown: `No instance in this VPC or one connected to it has the address ${ip}, and AWS's documentation doesn't say what the name gives then.` };
  }
  const unused = unusedRule(t, name, asker);
  if (unused) return { missing: unused };
  return { unknown: `The only names simulated on the internet are ${Object.keys(INTERNET_HOSTS).join(" and ")}. Use an address for anything else.` };
}

/** A name as typed: one without dots is completed with the domains from DHCP first, and a final dot stops that. */
function ask(t: AwsTopology, asked: string, domains: string[], lookUp: (name: string) => DnsAnswer): { name: string; answer: DnsAnswer } {
  const typed = asked.toLowerCase();
  const name = typed.replace(/\.$/, "");
  const short = !typed.includes(".");
  const tried = [...(short ? domains.map((d) => `${name}.${d}`) : []), name].map((n) => ({ name: n, answer: lookUp(n) }));
  const found = tried.find((x) => "address" in x.answer);
  if (found) return found;
  const failed = tried.find((x) => "failed" in x.answer);
  if (failed) return failed;
  // Tags have no meaning to EC2 itself: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/Using_Tags.html
  if (t.instances.some((i) => nameOf(i).toLowerCase() === name)) return { name, answer: { missing: `${asked} is an instance's Name tag. AWS doesn't make a DNS name of it, so use the instance's address.` } };
  const missing = tried.find((x) => "missing" in x.answer);
  if (missing) return { name, answer: missing.answer };
  if (short && /^ip(-\d{1,3}){4}$/.test(name) && !domains.includes(INTERNAL_DOMAIN)) {
    return { name, answer: { missing: `The VPC's DHCP option set ${domains.length ? `completes this name with ${domains.join(" or ")}` : "has no domain name to complete this name with"}. Ask for ${name}.${INTERNAL_DOMAIN}.` } };
  }
  return { name, answer: tried[0].answer };
}

export interface DnsQuery {
  /** The server that answered, or the last one tried. Absent when the instance has none. */
  server?: string;
  /** The name that was answered, completed if need be. */
  name: string;
  /** Absent when no server answered: `failure` says why. */
  answer?: DnsAnswer;
  failure?: string;
  /** Asking a server other than Amazon's is ordinary traffic, which rules and routes can stop. So is what a Resolver rule forwards. */
  test?: { request: AwsWalkRequest; trace: AwsTrace };
}

/**
 * Ask for a name as an instance would: of `server`, or of the ones it got from DHCP, in their order, until one answers.
 * No rule or route can stop the VPC's own ("You cannot filter traffic to or from the Amazon DNS server using network ACLs or security groups"), only DNS resolution being off: AmazonDNS-concepts.html
 */
export function queryDns(t: AwsTopology, i: Instance, asked: string, server?: string): DnsQuery {
  const vpc = vpcOfInstance(t, i);
  const { servers, domains } = vpc ? dnsSettings(t, vpc, i.os) : { servers: [], domains: [] };
  let last: DnsQuery = { name: asked, failure: "The VPC's DHCP option set names no domain name servers, so its instances can't resolve any name." };
  for (const at of server ? [server] : servers) {
    const request: AwsWalkRequest = { source: i.id, destinationIp: at, protocol: "udp", port: 53 };
    const trace = walk(t, request);
    const amazon = !!vpc && (at === dnsServerIp(vpc) || at === LINK_LOCAL_DNS);
    const test = amazon ? {} : { test: { request, trace } };
    if (!trace.ok) { last = { server: at, name: asked, failure: trace.summary, ...test }; continue; }
    const reply = ask(t, asked, domains, (name) => (amazon ? answer(t, name, vpc) : serverAnswer(t, at, trace, name)));
    // The VPC's own server is no connection to test, but a query that it forwarded is one.
    return { server: at, ...reply, ...test, ...(amazon && reply.answer.forwarded ? { test: reply.answer.forwarded } : {}) };
  }
  return last;
}

/** For `validate`: what the actions above would never have made. */
export function dnsProblems(t: AwsTopology): (AwsError | null)[] {
  return [
    ...t.dhcpOptions.map(dhcpProblem),
    ...t.vpcs.map((v) => associateDhcpOptions(t, v.id, v.dhcpOptionsId).error ?? null),
    ...t.peeringConnections.map((p): AwsError | null => (p.status !== "active" && (p.requesterDnsResolution || p.accepterDnsResolution) ? { code: "InvalidStateTransition", message: `${p.id} has DNS resolution on, but is ${p.status}.` } : null)),
  ];
}
