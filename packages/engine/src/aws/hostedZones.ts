// Route 53 private hosted zones: their VPCs and records, and what a zone has for a name. Who asks which zone is in dns.ts.
// Pages without a full address are in https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/ (guide) or https://docs.aws.amazon.com/Route53/latest/APIReference/ (API_...).
import { replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { serviceOf } from "./services";
import { interfaceEndpoints, labelOf, nameOf, type AwsTopology, type DnsRecord, type HostedZone, type InterfaceEndpoint, type Tag, type Vpc } from "./topology";

/** Quotas: guide, DNSLimitations.html. The others there (300 VPCs per zone, 10,000 records per zone) are out of reach here. */
export const ROUTE53_QUOTAS = { hostedZones: 500, valuesPerRecord: 400 } as const;
/** "You can add a maximum of 10 tags to a health check or a hosted zone": API_ChangeTagsForResource.html */
const ZONE_TAGS = 10;
/** "Minimum value of 0. Maximum value of 2147483647": API_ResourceRecordSet.html */
const MAX_TTL = 2147483647;

/** "When you create a private hosted zone, the following name servers are used": guide, hosted-zones-private.html. Every zone has them in an NS record, and an SOA record beside it. Neither is stored. */
export const PRIVATE_ZONE_NAME_SERVERS = ["ns-0.awsdns-00.com", "ns-512.awsdns-00.net", "ns-1024.awsdns-00.org", "ns-1536.awsdns-00.co.uk"];

export const noHostedZone = (id: string) => refuse("NoSuchHostedZone", `No hosted zone found with ID: ${id}`);
const badBatch = (message: string): AwsError => ({ code: "InvalidChangeBatch", message });
const badVpc = (id: string) => refuse("InvalidVPCId", `The VPC ${id} doesn't exist.`);

/** "Route 53 stores alphabetic characters as lowercase letters" (guide, DomainNameFormat.html), and "treats www.example.com (without a trailing dot) and www.example.com. (with a trailing dot) as identical" (API_CreateHostedZone.html). */
export const tidyName = (s: string): string => s.trim().toLowerCase().replace(/\.$/, "");
/** The name is the domain itself or below it. */
export const inDomain = (name: string, domain: string): boolean => name === domain || name.endsWith(`.${domain}`);

/**
 * Printable ASCII without spaces, labels of up to 63 bytes, 255 in all with the dots: guide, DomainNameFormat.html.
 * Its escape codes (`\052`) aren't simulated, so a backslash is refused; other alphabets have to be written in Punycode, as the page says.
 */
export function domainNameProblem(name: string): string | undefined {
  if (!name) return "A domain name can't be empty.";
  if (name.length > 255) return `The domain name is ${name.length} characters long. It can have 255, including the dots.`;
  const labels = name.split(".");
  if (labels.some((l) => !l)) return `${name} has an empty part between dots.`;
  const long = labels.find((l) => l.length > 63);
  if (long) return `The part ${long.slice(0, 20)}... is longer than 63 characters.`;
  return /^[!-[\]-~]+$/.test(name) ? undefined : `${name} has a character that can't be in a domain name here. Write names in other alphabets in Punycode (xn--...).`;
}

/** "You can't create a hosted zone for a top-level domain (TLD) such as .com" (API_CreateHostedZone.html). PacketWalk has no list of them all: it knows the two-letter ones, which are countries', and the oldest others. */
const isTopLevel = (name: string) => /^([a-z]{2}|com|net|org|edu|gov|mil|int|arpa|info|biz)$/.test(name);

function zoneNameProblem(name: string): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidDomainName", message });
  const wrong = domainNameProblem(name);
  if (wrong) return bad(wrong);
  if (isTopLevel(name)) return bad(`You can't create a hosted zone for a top-level domain such as .${name}.`);
  // "You can't include an * in the leftmost label in a domain name. For example, *.example.com is not allowed": DomainNameFormat.html
  return name.split(".")[0].includes("*") ? bad(`${name} isn't allowed: the first part of a hosted zone's name can't have an *.`) : null;
}

/** Same page: "A maximum of 10 tags". Their other limits are taken to be those of EC2's tags. */
export const zoneTagProblem = (tags: Tag[]): AwsError | null => (tags.length > ZONE_TAGS ? { code: "InvalidInput", message: `A hosted zone can have at most ${ZONE_TAGS} tags.` } : tagProblem(tags));

export const zonesOfVpc = (t: AwsTopology, vpcId: string): HostedZone[] => t.hostedZones.filter((z) => z.vpcIds.includes(vpcId));

/** Zones in one VPC may overlap (example.com and accounting.example.com), but not share a name: API_CreateHostedZone.html, ConflictingDomainExists. */
const conflict = (t: AwsTopology, vpcId: string, name: string, but?: string) => zonesOfVpc(t, vpcId).find((z) => z.name === name && z.id !== but);
/** Private DNS names of an interface endpoint are a private hosted zone too, a hidden one that AWS manages, named after the service: see interfaceEndpoints.ts. */
const endpointConflict = (t: AwsTopology, vpcId: string, name: string) => interfaceEndpoints(t).find((e) => e.vpcId === vpcId && e.privateDns && serviceOf(e.service).host === name);
const CONFLICT = "A conflicting domain is already associated with the given VPC or Delegation Set.";
const CONFLICT_WITH = (e: InterfaceEndpoint) => `${CONFLICT} It belongs to the private DNS names of the interface endpoint ${labelOf(e)}.`;

/** An uppercase letter Z and more, such as Z23ABC4XYZL05B: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-route53-hostedzone.html */
const newZoneId = () => `Z0${Array.from({ length: 19 }, () => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 36)]).join("")}`;

/** Always a private one, so with a VPC. "You can specify only one Amazon VPC when you create a private hosted zone": the others follow with `associateVpcWithZone` (API_CreateHostedZone.html). */
export function createHostedZone(t: AwsTopology, input: { name: string; vpcId: string; comment?: string }): Result {
  const name = tidyName(input.name);
  const problem = zoneNameProblem(name);
  if (problem) return { error: problem };
  if (!t.vpcs.some((v) => v.id === input.vpcId)) return badVpc(input.vpcId);
  if (conflict(t, input.vpcId, name)) return refuse("ConflictingDomainExists", CONFLICT);
  const endpoint = endpointConflict(t, input.vpcId, name);
  if (endpoint) return refuse("ConflictingDomainExists", CONFLICT_WITH(endpoint));
  if (t.hostedZones.length >= ROUTE53_QUOTAS.hostedZones) return refuse("TooManyHostedZones", `The account has reached the default quota of ${ROUTE53_QUOTAS.hostedZones} hosted zones.`);
  const comment = input.comment?.trim();
  // API_HostedZoneConfig.html
  if (comment && comment.length > 256) return refuse("InvalidInput", "The comment can have at most 256 characters.");
  const zone: HostedZone = { id: newZoneId(), tags: [], name, ...(comment ? { comment } : {}), vpcIds: [input.vpcId], records: [] };
  return { topology: { ...t, hostedZones: [...t.hostedZones, zone] }, id: zone.id };
}

/** API_AssociateVPCWithHostedZone.html. It doesn't say what associating the same VPC again gives; here that's the same refusal. */
export function associateVpcWithZone(t: AwsTopology, zoneId: string, vpcId: string): Result {
  const zone = t.hostedZones.find((z) => z.id === zoneId);
  if (!zone) return noHostedZone(zoneId);
  if (!t.vpcs.some((v) => v.id === vpcId)) return badVpc(vpcId);
  if (conflict(t, vpcId, zone.name)) return refuse("ConflictingDomainExists", CONFLICT);
  const endpoint = endpointConflict(t, vpcId, zone.name);
  if (endpoint) return refuse("ConflictingDomainExists", CONFLICT_WITH(endpoint));
  return { topology: { ...t, hostedZones: replace(t.hostedZones, zoneId, { vpcIds: [...zone.vpcIds, vpcId] }) } };
}

/** "You can't disassociate the last VPC from a private hosted zone": API_DisassociateVPCFromHostedZone.html */
export function disassociateVpcFromZone(t: AwsTopology, zoneId: string, vpcId: string): Result {
  const zone = t.hostedZones.find((z) => z.id === zoneId);
  if (!zone) return noHostedZone(zoneId);
  if (!zone.vpcIds.includes(vpcId)) return refuse("VPCAssociationNotFound", `The VPC ${vpcId} and the hosted zone ${zoneId} aren't associated.`);
  if (zone.vpcIds.length === 1) return refuse("LastVPCAssociation", `${vpcId} is the last VPC associated with ${zone.name}. Associate another VPC first, or delete the hosted zone.`);
  return { topology: { ...t, hostedZones: replace(t.hostedZones, zoneId, { vpcIds: zone.vpcIds.filter((x) => x !== vpcId) }) } };
}

/** "You can delete a private hosted zone only if there are no records other than the default SOA and NS records": guide, hosted-zone-private-deleting.html */
export function deleteHostedZone(t: AwsTopology, id: string): Result {
  const zone = t.hostedZones.find((z) => z.id === id);
  if (!zone) return noHostedZone(id);
  if (zone.records.length) return refuse("HostedZoneNotEmpty", `The hosted zone contains records that aren't SOA or NS records. Delete ${zone.records.map((r) => `${r.name} (${r.type})`).join(", ")} first.`);
  return { topology: { ...t, hostedZones: t.hostedZones.filter((z) => z.id !== id) } };
}

const isIp = (s: string) => /^(\d{1,3})(\.\d{1,3}){3}$/.test(s) && s.split(".").every((o) => Number(o) <= 255);

/** A record against the zone's others. Codes: API_ChangeResourceRecordSets.html. */
function recordProblem(zone: HostedZone, others: DnsRecord[], r: DnsRecord): AwsError | null {
  const wrong = domainNameProblem(r.name);
  if (wrong) return badBatch(wrong);
  if (!inDomain(r.name, zone.name)) return badBatch(`${r.name} isn't in the zone ${zone.name}.`);
  // "The * must replace the entire label. For example, you can't specify *prod.example.com or prod*.example.com." Further on in a name it's an ordinary character: DomainNameFormat.html
  const [first] = r.name.split(".");
  if (first.includes("*") && first !== "*") return badBatch(`${r.name}: a wildcard has to replace the whole first part of the name, as in *.${zone.name}.`);
  if (!Number.isInteger(r.ttl) || r.ttl < 0 || r.ttl > MAX_TTL) return badBatch(`The TTL has to be a whole number of seconds from 0 to ${MAX_TTL}.`);
  if (!r.values.length) return badBatch(`${r.name} needs a value.`);
  if (r.type === "A") {
    const bad = r.values.find((v) => !isIp(v));
    if (bad !== undefined) return badBatch(`The value '${bad}' is not a valid IPv4 address.`);
    if (r.values.length > ROUTE53_QUOTAS.valuesPerRecord) return badBatch(`A record can have at most ${ROUTE53_QUOTAS.valuesPerRecord} values.`);
  } else {
    // "You cannot create a CNAME record for example.com" and, next to one, "any other records for that subdomain": guide, ResourceRecordTypes.html
    if (r.name === zone.name) return badBatch(`A CNAME record isn't permitted at the top of the zone, ${zone.name}. Give it a name below that.`);
    // "For all types except CNAME, you can enter more than one value": guide, resource-record-sets-values-basic.html
    if (r.values.length > 1) return badBatch("A CNAME record can have only one value.");
    const bad = domainNameProblem(r.values[0]);
    if (bad || isIp(r.values[0])) return badBatch(bad ?? `The value of a CNAME record is a domain name, not the address ${r.values[0]}. Use an A record for that.`);
  }
  const same = others.filter((x) => x.name === r.name);
  if (same.some((x) => x.type === r.type)) return badBatch(`Tried to create the record ${r.name}, type ${r.type}, but it already exists.`);
  if (same.length) return badBatch(`${r.name} already has a record of type ${same[0].type}. A CNAME record can't share its name with another record.`);
  return null;
}

/**
 * Create a record, or put it in the place of the one called `instead`. That's a delete and a create in one change batch: Route 53 "either makes all or none of the changes"
 * (API_ChangeResourceRecordSets.html). A value given twice is kept once. Changes work at once here.
 */
export function saveRecord(t: AwsTopology, zoneId: string, input: DnsRecord, instead?: { name: string; type: DnsRecord["type"] }): Result {
  const zone = t.hostedZones.find((z) => z.id === zoneId);
  if (!zone) return noHostedZone(zoneId);
  const tidyValue = input.type === "A" ? (v: string) => v.trim() : tidyName;
  const record: DnsRecord = { name: tidyName(input.name), type: input.type, ttl: input.ttl, values: [...new Set(input.values.map(tidyValue).filter(Boolean))] };
  const at = instead ? zone.records.findIndex((r) => r.name === instead.name && r.type === instead.type) : zone.records.length;
  if (at < 0) return refuse("InvalidChangeBatch", `Tried to change the record ${instead!.name}, type ${instead!.type}, but it was not found.`);
  const problem = recordProblem(zone, zone.records.filter((_, n) => n !== at), record);
  if (problem) return { error: problem };
  return { topology: { ...t, hostedZones: replace(t.hostedZones, zoneId, { records: [...zone.records.slice(0, at), record, ...zone.records.slice(at + 1)] }) } };
}

export function deleteRecord(t: AwsTopology, zoneId: string, name: string, type: DnsRecord["type"]): Result {
  const zone = t.hostedZones.find((z) => z.id === zoneId);
  if (!zone) return noHostedZone(zoneId);
  const records = zone.records.filter((r) => r.name !== name || r.type !== type);
  if (records.length === zone.records.length) return refuse("InvalidChangeBatch", `Tried to delete the record ${name}, type ${type}, but it was not found.`);
  return { topology: { ...t, hostedZones: replace(t.hostedZones, zoneId, { records }) } };
}

// -- Answers

/**
 * The zone that decides about a name: the one with the same name, or else its nearest parent. Only that one is looked at: "It doesn't check the example.com zone" for a name missing in
 * accounting.example.com. Guide, hosted-zone-private-considerations.html ("Private hosted zones that have overlapping namespaces").
 */
export const zoneForName = (zones: HostedZone[], name: string): HostedZone | undefined =>
  zones.filter((z) => inDomain(name, z.name)).sort((a, b) => b.name.length - a.name.length)[0];

/**
 * What a zone has for an address lookup (type A).
 * `no-data`: "the name exists but has no record of the requested type" (same page), such as the zone's own name, "which always exists because every zone has start of authority (SOA) and NS records" (hosted-zone-private-public-dns-fallback.html).
 * `unsettled`: a wildcard higher up covers the name, but a record at or below something in between exists. The DNS standard (RFC 4592) then leaves the wildcard out, while the guide says that it
 * covers "all the subdomains of that subdomain" and doesn't mention this case.
 */
export function lookInZone(zone: HostedZone, name: string): DnsRecord | "no-data" | "no-name" | "unsettled" {
  // "Specific domain names take precedence": guide, DomainNameFormat.html, for this and the wildcards.
  const exact = zone.records.find((r) => r.name === name);
  if (exact) return exact;
  if (name === zone.name) return "no-data";
  const labels = name.split(".");
  const above = labels.map((_, n) => labels.slice(n).join(".")).filter((d) => inDomain(d, zone.name));
  for (let n = 1; n < above.length; n++) {
    const wild = zone.records.find((r) => r.name === `*.${above[n]}`);
    if (wild) return zone.records.some((r) => above.slice(0, n).some((d) => inDomain(r.name, d))) ? "unsettled" : wild;
  }
  // "If you create a record named *.example.com and there's no example.com record, Route 53 responds to DNS queries for example.com with NXDOMAIN": so a name that only has names below it doesn't exist.
  return "no-name";
}

/** For `validate`. A VPC deleted since keeps its association (see `deleteVpc`), so an unknown VPC id isn't a problem here. */
export function hostedZoneProblems(t: AwsTopology): (AwsError | null)[] {
  return t.hostedZones.flatMap((z) => [
    zoneNameProblem(z.name), zoneTagProblem(z.tags),
    z.vpcIds.length ? null : { code: "InvalidInput", message: `The private hosted zone ${z.name} has no VPC.` },
    z.vpcIds.some((id) => conflict(t, id, z.name, z.id)) ? { code: "ConflictingDomainExists", message: CONFLICT } : null,
    ...z.records.map((r, n) => recordProblem(z, z.records.slice(0, n), r)),
  ]);
}

/** The zone's VPCs, without those that were deleted. */
export const vpcsOfZone = (t: AwsTopology, z: HostedZone): Vpc[] => z.vpcIds.flatMap((id) => t.vpcs.find((v) => v.id === id) ?? []);
/** Their names, or ids without one, for a table. */
export const vpcNames = (vpcs: Vpc[]): string => vpcs.map((v) => nameOf(v) || v.id).join(", ");
