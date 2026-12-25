// DNS in a VPC: its two DNS attributes, DHCP option sets, instances' DNS names, and what the Amazon DNS server answers.
import { dnsServerIp } from "./cidr";
import { nameTag, noDhcpOptions, noVpc, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { inDomain, lookInZone, vpcsOfZone, zoneForName, zonesOfVpc } from "./hostedZones";
import { publicIpOf, subnetOf } from "./instances";
import { activePeering } from "./peering";
import { interfaceEndpoints, labelOf, nameOf, newId, REGION, type AwsTopology, type DhcpOptions, type Instance, type Vpc, type VpcPeeringConnection } from "./topology";
import { endpointDnsNames, endpointNamed } from "./interfaceEndpoints";
import { serviceNamed, serviceOf } from "./services";
import { shareTransitGateway } from "./transitGateways";
import { walk, type AwsTrace, type AwsWalkRequest } from "./walk";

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
  const works = p.status === "active" && [p.requesterVpcId, p.accepterVpcId].every((id) => { const v = t.vpcs.find((x) => x.id === id); return !!v && dnsNamesOn(v); });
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
 * `missing`: no address, because there's no such name, or (`noData`) a name without an address record. `unknown`: PacketWalk can't tell.
 * `addresses` is there when a record has several, `cnames` when CNAME records led on: each name, and the one it's an alias of. `note` is worth telling although the answer is fine.
 */
export type DnsAnswer = { address: string; addresses?: string[]; cnames?: [string, string][]; note?: string } | { missing: string; noData?: true } | { unknown: string };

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
function privateAnswer(t: AwsTopology, name: string, asker: Vpc, path: string[]): DnsAnswer | undefined {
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
  const next = answer(t, to, asker, [...path, name]);
  const lead = `${name} is a CNAME record for ${to}. `;
  return "address" in next ? { ...next, cnames: [[name, to], ...(next.cnames ?? [])] } : "missing" in next ? { ...next, missing: lead + next.missing } : { unknown: lead + next.unknown };
}

/** Several addresses always come in the same order here. For the endpoint's names AWS picks "a healthy endpoint network interface, using the round robin algorithm" (privatelink-access-aws-services.html). */
const addressAnswer = (addresses: string[]): DnsAnswer => ({ address: addresses[0], ...(addresses.length > 1 ? { addresses } : {}) });

/**
 * A service's public name in a VPC with an interface endpoint that has private DNS names on. AWS keeps "a hidden, AWS-managed private hosted zone" for it, which works like any other: it needs both DNS attributes
 * (https://docs.aws.amazon.com/vpc/latest/privatelink/privatelink-access-aws-services.html), a more specific zone goes first, and it "only works within the VPC with the interface endpoint"
 * (https://docs.aws.amazon.com/whitepapers/latest/building-scalable-secure-multi-vpc-network-infrastructure/centralized-access-to-vpc-private-endpoints.html).
 * With it on, "requests from [...] your VPC use the interface endpoint to access Amazon S3" (vpc-endpoints-s3.html), so a bucket's name leads there too. "Only for inbound" leaves the VPC's own queries as they were.
 */
function managedAnswer(t: AwsTopology, name: string, asker: Vpc): DnsAnswer | undefined {
  const service = serviceNamed(name)?.service;
  if (!service || !dnsNamesOn(asker)) return undefined;
  const e = interfaceEndpoints(t).find((x) => x.vpcId === asker.id && x.service === service.key && x.privateDns === "all");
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

/** What a full name (lower case, no final dot) gives. `asker` is the VPC whose Amazon DNS server is asked, or undefined for a DNS server outside AWS. */
function answer(t: AwsTopology, name: string, asker: Vpc | undefined, path: string[] = []): DnsAnswer {
  const own = asker && (managedAnswer(t, name, asker) ?? privateAnswer(t, name, asker, path));
  if (own) return own;
  const note = unusedZone(t, name, asker) ?? unusedEndpoint(t, name, asker);
  const found = regularAnswer(t, name, asker);
  return !note ? found : "address" in found ? { ...found, note } : "unknown" in found ? { unknown: `${note} ${found.unknown}` } : found;
}

/** Without private hosted zones: instances' names, and public DNS. */
function regularAnswer(t: AwsTopology, name: string, asker: Vpc | undefined): DnsAnswer {
  if (Object.hasOwn(INTERNET_HOSTS, name)) return { address: INTERNET_HOSTS[name] };
  // A gateway endpoint changes nothing here: through one, instances "access the service using its public endpoint", and only the route differs.
  // https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html ("Security")
  // An interface endpoint's own names "are public", and "DNS requests from outside the VPC still return the private IP addresses": privatelink-access-aws-services.html, same guide.
  const endpoint = endpointNamed(t, name);
  if (endpoint) return addressAnswer(endpoint.addresses);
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
    // "for communication between instances in the same VPC or in connected VPCs" (AmazonDNS-concepts.html).
    const reachable = t.instances.some((i) => {
      const home = i.networkInterface.privateIp === ip ? vpcOfInstance(t, i) : undefined;
      return !!home && (home.id === asker.id || !!activePeering(t, asker.id, home.id) || shareTransitGateway(t, asker.id, home.id));
    });
    return reachable ? { address: ip } : { unknown: `No instance in this VPC or one connected to it has the address ${ip}, and AWS's documentation doesn't say what the name gives then.` };
  }
  return { unknown: `The only names simulated on the internet are ${Object.keys(INTERNET_HOSTS).join(" and ")}. Use an address for anything else.` };
}

/** A name as typed: one without dots is completed with the domains from DHCP first, and a final dot stops that. */
function ask(t: AwsTopology, asked: string, domains: string[], asker: Vpc | undefined): { name: string; answer: DnsAnswer } {
  const typed = asked.toLowerCase();
  const name = typed.replace(/\.$/, "");
  const short = !typed.includes(".");
  const tried = [...(short ? domains.map((d) => `${name}.${d}`) : []), name].map((n) => ({ name: n, answer: answer(t, n, asker) }));
  const found = tried.find((x) => "address" in x.answer);
  if (found) return found;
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
  /** Asking a server other than Amazon's is ordinary traffic, which rules and routes can stop. */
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
    if (trace.delivered) return { server: at, name: asked, answer: { unknown: `${at} answers, but what a DNS server on an instance says isn't simulated.` }, ...test };
    return { server: at, ...ask(t, asked, domains, amazon ? vpc : undefined), ...test };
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
