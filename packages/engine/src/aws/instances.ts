// EC2 instances, each with its primary network interface, and the public addresses AWS assigns to them.
import { cidrContains, intToIp, ipToInt, nextFreeIp, parseCidr, type Cidr } from "../shared/ip";
import { reservedAddresses, usableAddresses } from "./cidr";
import { nameTag, noGroup, noInstance, noSubnet, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { domainNameProblem, inDomain, tidyName } from "./hostedZones";
import { interfaceEndpoints, newId, type AwsTopology, type Instance, type ListeningPort, type NetworkInterface, type OperatingSystem, type Subnet } from "./topology";

export const OPERATING_SYSTEMS: OperatingSystem[] = ["Amazon Linux", "Ubuntu", "Windows"];

export const subnetOf = (t: AwsTopology, i: Instance): Subnet | undefined => t.subnets.find((s) => s.id === i.subnetId);
export const instancesInVpc = (t: AwsTopology, vpcId: string): Instance[] => t.instances.filter((i) => subnetOf(t, i)?.vpcId === vpcId);

/** An instance's public address: its Elastic IP address, or else the one AWS assigned. It's the internet gateway that knows it, not the instance: https://docs.aws.amazon.com/vpc/latest/userguide/VPC_Internet_Gateway.html */
export const publicIpOf = (t: AwsTopology, i: Instance): string | undefined => t.elasticIps.find((e) => e.instanceId === i.id)?.publicIp ?? i.networkInterface.autoPublicIp;

/**
 * Private addresses in use in a subnet. A stopped instance keeps its own: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-instance-addressing.html
 * A zonal NAT gateway has one too: https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateNatGateway.html
 * So does a transit gateway in each subnet of an attachment: https://docs.aws.amazon.com/vpc/latest/tgw/how-transit-gateways-work.html
 * And an interface endpoint in each of its subnets: https://docs.aws.amazon.com/vpc/latest/privatelink/privatelink-access-aws-services.html ("Subnets and Availability Zones")
 * And a Resolver endpoint for each of its IP addresses: https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-forwarding-inbound-queries-values.html
 * And a load balancer in each of its subnets, "to establish connections with the targets": https://docs.aws.amazon.com/elasticloadbalancing/latest/application/application-load-balancers.html
 * And a firewall in each of its subnets, for its endpoint: "Each subnet must have at least one IP address available" (https://docs.aws.amazon.com/network-firewall/latest/developerguide/vpc-config-subnets.html).
 */
export const usedIps = (t: AwsTopology, subnetId: string): string[] => [
  ...t.instances.filter((i) => i.subnetId === subnetId).map((i) => i.networkInterface.privateIp),
  ...t.natGateways.flatMap((n) => (n.availabilityMode === "zonal" && n.subnetId === subnetId ? [n.privateIp] : [])),
  ...t.transitGatewayAttachments.flatMap((a) => a.interfaces.flatMap((n) => (n.subnetId === subnetId ? [n.privateIp] : []))),
  ...interfaceEndpoints(t).flatMap((e) => e.interfaces.flatMap((n) => (n.subnetId === subnetId ? [n.privateIp] : []))),
  ...[...t.resolverEndpoints, ...t.loadBalancers, ...t.networkFirewalls].flatMap((e) => e.interfaces.flatMap((n) => (n.subnetId === subnetId ? [n.privateIp] : []))),
];

/** The console's "Available IPv4 addresses". */
export const availableAddresses = (t: AwsTopology, s: Subnet): number => usableAddresses(s.cidr) - usedIps(t, s.id).length;

/** Blocks reserved for documentation (RFC 5737), so a simulated public address is nobody's real one. */
export const PUBLIC_POOL: Cidr[] = ["203.0.113.0/24", "192.0.2.0/24"];

/** A free simulated public address, never `not` (the one just released). */
export function freePublicIp(network: AwsTopology, not?: string): string | undefined {
  // Public addresses are unique across accounts. What this edit has already taken is only in `network`.
  const t = network.whole ? everywhere(network) : network;
  const taken = new Set([not, ...t.elasticIps.map((e) => e.publicIp), ...t.instances.map((i) => i.networkInterface.autoPublicIp), ...t.natGateways.flatMap((n) => (n.availabilityMode === "regional" ? Object.values(n.zoneIps) : [])), ...t.loadBalancers.flatMap((l) => l.interfaces.map((n) => n.publicIp)), ...t.vpnConnections.flatMap((c) => c.tunnels.map((n) => n.outsideIp))]);
  for (const block of PUBLIC_POOL) {
    const { network, size } = parseCidr(block);
    for (let n = 1; n < size - 1; n++) { const ip = intToIp(network + n); if (!taken.has(ip)) return ip; }
  }
  return undefined;
}

const everywhere = ({ whole: w, ...t }: AwsTopology): AwsTopology => ({ ...t, elasticIps: [...t.elasticIps, ...w!.elasticIps], instances: [...t.instances, ...w!.instances], natGateways: [...t.natGateways, ...w!.natGateways], loadBalancers: [...t.loadBalancers, ...w!.loadBalancers], vpnConnections: [...t.vpnConnections, ...w!.vpnConnections] });

/** Take the auto-assigned address away. "You cannot reuse it": https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-instance-addressing.html */
export function releasePublicIp({ autoPublicIp, ...eni }: NetworkInterface): NetworkInterface {
  return autoPublicIp ? { ...eni, lastPublicIp: autoPublicIp } : eni;
}

/**
 * The interface with a new auto-assigned address, if it should have one: the instance runs, is set to get one, and has no Elastic IP address.
 * Same page as above, and https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/how-ec2-instance-stop-start-works.html ("if the instance is configured to receive a public IPv4 address").
 */
export function withPublicIp(t: AwsTopology, i: Instance): Instance {
  const eni = i.networkInterface;
  if (i.state !== "running" || !eni.autoAssignPublicIp || eni.autoPublicIp || t.elasticIps.some((e) => e.instanceId === i.id)) return i;
  const ip = freePublicIp(t, eni.lastPublicIp);
  return ip ? { ...i, networkInterface: { ...eni, autoPublicIp: ip } } : i;
}

/** "80, 443, 53/udp" as ports, or undefined when something in it isn't one. PacketWalk's own notation. */
export function parseListening(text: string): ListeningPort[] | undefined {
  const ports: ListeningPort[] = [];
  for (const word of text.toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d{1,5})(?:\/(tcp|udp))?$/.exec(word);
    const port = Number(m?.[1]);
    if (!m || port < 1 || port > 65535) return undefined;
    const protocol = (m[2] ?? "tcp") as ListeningPort["protocol"];
    if (!ports.some((p) => p.port === port && p.protocol === protocol)) ports.push({ protocol, port });
  }
  return ports;
}
export const listeningText = (ports: ListeningPort[]): string => ports.map((p) => (p.protocol === "tcp" ? String(p.port) : `${p.port}/udp`)).join(", ");

/**
 * For an instance or an interface endpoint: one to five groups, all in its VPC. "You must specify at least one group":
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyNetworkInterfaceAttribute.html
 * Five: https://docs.aws.amazon.com/vpc/latest/userguide/amazon-vpc-limits.html. A group in another VPC is InvalidGroup.NotFound on errors-overview.html.
 */
export function groupsProblem(t: AwsTopology, vpcId: string, ids: string[]): AwsError | null {
  if (!ids.length) return { code: "InvalidParameterValue", message: "You must specify at least one security group, even if it's just the VPC's default one." };
  if (ids.length > QUOTAS.securityGroupsPerInterface) return { code: "SecurityGroupsPerInterfaceLimitExceeded", message: `The maximum number of security groups per interface has been reached (${QUOTAS.securityGroupsPerInterface} by default).` };
  for (const id of ids) {
    const group = t.securityGroups.find((g) => g.id === id);
    if (!group) return noGroup(id).error;
    if (group.vpcId !== vpcId) return { code: "InvalidGroup.NotFound", message: `You have specified two resources that belong to different networks: ${id} isn't in ${vpcId}.` };
  }
  return null;
}

/** An address picked by hand must come "from the IPv4 address range of the subnet": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RunInstances.html */
export function privateIpProblem(ip: string, subnet: Subnet, used: string[]): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  try { if (!/^\d+(\.\d+){3}$/.test(ip)) throw 0; ipToInt(ip); } catch { return bad(`Value (${ip}) for parameter privateIpAddress is invalid. This is not a valid IPv4 address.`); }
  if (!cidrContains(subnet.cidr, ip)) return bad(`Address ${ip} does not fall within the subnet's address range (${subnet.cidr}).`);
  const reserved = reservedAddresses(subnet.cidr).find((r) => r.ip === ip);
  if (reserved) return bad(`Address ${ip} is in the subnet's reserved address range: ${reserved.why}.`);
  return used.includes(ip) ? { code: "InvalidIPAddress.InUse", message: `Address ${ip} is in use.` } : null;
}

export interface LaunchInput {
  name?: string;
  subnetId: string;
  os?: OperatingSystem;
  /** None: the VPC's default group. */
  securityGroupIds?: string[];
  privateIp?: string;
  /** "Auto-assign public IP". Left out: the subnet's setting. */
  associatePublicIp?: boolean;
  listening?: ListeningPort[];
}

/**
 * Launch one instance. Without a private address "we choose one from the IPv4 range of your subnet" (PacketWalk: the lowest free one), and without a
 * group "we use the default security group for the VPC": https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RunInstances.html
 * The launch setting for a public address "overrides the subnet's": https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/using-instance-addressing.html
 */
export function runInstance(t: AwsTopology, input: LaunchInput): Result {
  const subnet = t.subnets.find((s) => s.id === input.subnetId);
  if (!subnet) return noSubnet(input.subnetId);
  const fallback = t.securityGroups.find((g) => g.vpcId === subnet.vpcId && g.name === "default");
  const securityGroupIds = input.securityGroupIds?.length ? [...new Set(input.securityGroupIds)] : fallback ? [fallback.id] : [];
  const used = usedIps(t, subnet.id);
  const asked = input.privateIp?.trim();
  const problem = tagProblem(nameTag(input.name)) ?? groupsProblem(t, subnet.vpcId, securityGroupIds) ?? (asked ? privateIpProblem(asked, subnet, used) : null);
  if (problem) return { error: problem };
  const privateIp = asked || nextFreeIp(subnet.cidr, used);
  if (!privateIp) return refuse("InsufficientFreeAddressesInSubnet", `There are not enough free addresses in subnet '${subnet.id}' to satisfy the requested number of instances. Stopped instances keep theirs.`);
  const instance = withPublicIp(t, {
    id: newId("i"), tags: nameTag(input.name), subnetId: subnet.id, state: "running", os: input.os ?? "Amazon Linux", listening: input.listening ?? [],
    networkInterface: { id: newId("eni"), privateIp, securityGroupIds, autoAssignPublicIp: input.associatePublicIp ?? !!subnet.mapPublicIpOnLaunch },
  });
  return { topology: { ...t, instances: [...t.instances, instance] }, id: instance.id };
}

/**
 * Stopping releases the auto-assigned public address. The private address and an Elastic IP address stay:
 * https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html ("Differences between instance states").
 * Stopping a stopped instance changes nothing.
 */
export function stopInstance(t: AwsTopology, id: string): Result {
  const i = t.instances.find((x) => x.id === id);
  if (!i) return noInstance(id);
  return { topology: { ...t, instances: replace(t.instances, id, { state: "stopped", networkInterface: releasePublicIp(i.networkInterface) }) } };
}

/** Starting brings a new public address, if the instance is set to get one. Same page as `stopInstance`. */
export function startInstance(t: AwsTopology, id: string): Result {
  const i = t.instances.find((x) => x.id === id);
  if (!i) return noInstance(id);
  return { topology: { ...t, instances: replace(t.instances, id, withPublicIp(t, { ...i, state: "running" })) } };
}

/**
 * Terminating frees the private address and disassociates an Elastic IP address, which stays in the account: same page as `stopInstance`.
 * AWS keeps showing a terminated instance for a short while; here it's gone at once.
 */
export function terminateInstance(t: AwsTopology, id: string): Result {
  if (!t.instances.some((i) => i.id === id)) return noInstance(id);
  return { topology: {
    ...t, instances: t.instances.filter((i) => i.id !== id),
    elasticIps: t.elasticIps.map((e) => { if (e.instanceId !== id) return e; const { instanceId: _was, ...rest } = e; return rest; }),
  } };
}

/** The new groups replace the old ones, running or stopped: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/changing-security-group.html */
export function setInstanceSecurityGroups(t: AwsTopology, id: string, groupIds: string[]): Result {
  const i = t.instances.find((x) => x.id === id);
  if (!i) return noInstance(id);
  const securityGroupIds = [...new Set(groupIds)];
  const problem = groupsProblem(t, subnetOf(t, i)?.vpcId ?? "", securityGroupIds);
  if (problem) return { error: problem };
  return { topology: { ...t, instances: replace(t.instances, id, { networkInterface: { ...i.networkInterface, securityGroupIds } }) } };
}

/** What runs on the instance. Not an AWS setting. */
export function setListening(t: AwsTopology, id: string, listening: ListeningPort[]): Result {
  if (!t.instances.some((i) => i.id === id)) return noInstance(id);
  return { topology: { ...t, instances: replace(t.instances, id, { listening }) } };
}

/**
 * DNS software on the instance, or none. Not an AWS setting either: it stands for a DNS server on your own network, or one you run yourself. Names are in full. It then listens on port 53, over UDP and TCP.
 */
export function setDnsServer(t: AwsTopology, id: string, input: { domain: string; records: { name: string; address: string }[] } | undefined): Result {
  const i = t.instances.find((x) => x.id === id);
  if (!i) return noInstance(id);
  if (!input) { const { dnsServer: _was, ...rest } = i; return { topology: { ...t, instances: t.instances.map((x) => (x.id === id ? rest : x)) } }; }
  const dnsServer = { domain: tidyName(input.domain), records: input.records.map((r) => ({ name: tidyName(r.name), address: r.address.trim() })) };
  const problem = dnsServerProblem(dnsServer);
  if (problem) return { error: problem };
  const listening = [...i.listening, ...(["udp", "tcp"] as const).filter((p) => !i.listening.some((l) => l.protocol === p && l.port === 53)).map((protocol) => ({ protocol, port: 53 }))];
  return { topology: { ...t, instances: replace(t.instances, id, { dnsServer, listening }) } };
}
function dnsServerProblem({ domain, records }: NonNullable<Instance["dnsServer"]>): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  const wrong = domainNameProblem(domain);
  if (wrong) return bad(wrong);
  for (const [n, r] of records.entries()) {
    const problem = domainNameProblem(r.name);
    if (problem) return bad(problem);
    if (!inDomain(r.name, domain)) return bad(`${r.name} isn't in ${domain}, the domain this DNS server answers for.`);
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(r.address) || r.address.split(".").some((o) => Number(o) > 255)) return bad(`'${r.address}' isn't an IPv4 address.`);
    if (records.findIndex((x) => x.name === r.name) !== n) return bad(`${r.name} is there twice.`);
  }
  return null;
}

/**
 * What the web server on the instance answers with, for paths where that isn't 200. Not an AWS setting: it stands for the application. `*` at the end of a path stands for anything.
 */
export function setWebPaths(t: AwsTopology, id: string, webPaths: { path: string; status: number }[]): Result {
  if (!t.instances.some((i) => i.id === id)) return noInstance(id);
  const problem = webPathsProblem(webPaths);
  return problem ? { error: problem } : { topology: { ...t, instances: t.instances.map((i) => { if (i.id !== id) return i; const { webPaths: _was, ...rest } = i; return webPaths.length ? { ...rest, webPaths } : rest; }) } };
}
function webPathsProblem(list: { path: string; status: number }[]): AwsError | null {
  const bad = (message: string): AwsError => ({ code: "InvalidParameterValue", message });
  for (const [n, { path, status }] of list.entries()) {
    if (!/^\/[^\s?#*]*\*?$/.test(path)) return bad(`'${path}' isn't a path. Start it with a /, without spaces or a query. A * can only be its last character.`);
    if (!Number.isInteger(status) || status < 200 || status > 599) return bad(`'${path}' needs an HTTP status from 200 to 599.`);
    if (list.findIndex((x) => x.path === path) !== n) return bad(`${path} is there twice.`);
  }
  return null;
}
/** The exact path first, then the longest one that ends in `*`. The query doesn't count. */
export function webStatus(i: Instance, uri: string): number {
  const path = uri.split(/[?#]/)[0];
  const list = i.webPaths ?? [];
  return (list.find((x) => x.path === path) ?? list.filter((x) => x.path.endsWith("*") && path.startsWith(x.path.slice(0, -1))).sort((a, b) => b.path.length - a.path.length)[0])?.status ?? 200;
}

/** For `validate`: what launching would have refused. */
export function instanceProblems(t: AwsTopology): (AwsError | null)[] {
  return t.instances.flatMap((i, n) => {
    const subnet = subnetOf(t, i);
    if (!subnet) return [noSubnet(i.subnetId).error];
    const { privateIp, securityGroupIds } = i.networkInterface;
    return [i.webPaths ? webPathsProblem(i.webPaths) : null, i.dnsServer ? dnsServerProblem(i.dnsServer) : null, groupsProblem(t, subnet.vpcId, securityGroupIds), privateIpProblem(privateIp, subnet, usedIps({ ...t, instances: t.instances.slice(0, n), natGateways: [], transitGatewayAttachments: [], vpcEndpoints: [], resolverEndpoints: [], loadBalancers: [] }, subnet.id))];
  });
}
