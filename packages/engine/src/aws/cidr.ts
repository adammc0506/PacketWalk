// Which address blocks a VPC and its subnets can have.
import { cidrsOverlap, intToIp, parseCidr, type Cidr } from "../shared/ip";
import type { AwsError } from "./errors";
import type { RouteTable, Subnet, Vpc } from "./topology";

const err = (code: string, message: string): AwsError => ({ code, message });

/**
 * The block in canonical form, or null if it isn't an IPv4 CIDR block. AWS changes 100.68.0.18/18 to 100.68.0.0/18 rather than refuse it:
 * https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateVpc.html and API_CreateSubnet.html
 */
export function canonicalCidr(text: string): Cidr | null {
  const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/.exec(text.trim());
  if (!m) return null;
  try {
    const c = parseCidr(`${m[1]}/${m[2]}`);
    return `${intToIp(c.network)}/${c.prefix}`;
  } catch {
    return null;
  }
}

/** `outer` covers all of `inner` (or is the same block). */
export function cidrCovers(outer: Cidr, inner: Cidr): boolean {
  const o = parseCidr(outer);
  const i = parseCidr(inner);
  return i.network >= o.network && i.network + i.size <= o.network + o.size;
}

const notCidr = (text: string) => err("InvalidParameterValue", `Value (${text.trim()}) for parameter cidrBlock is invalid. This is not a valid IPv4 CIDR block, such as 10.0.0.0/16.`);
const sizeOk = (cidr: Cidr) => { const { prefix } = parseCidr(cidr); return prefix >= 16 && prefix <= 28; };

// Every list and rule from here to vpcCidrProblem: https://docs.aws.amazon.com/vpc/latest/userguide/vpc-cidr-blocks.html
/** "You can't specify the following CIDR blocks for your VPCs". */
const NEVER: [Cidr, string][] = [["0.0.0.0/8", "0.0.0.0/8"], ["127.0.0.0/8", "loopback"], ["169.254.0.0/16", "link-local"], ["224.0.0.0/4", "multicast"]];
export const RFC1918: Cidr[] = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
const BENCHMARK = "198.19.0.0/16";

/**
 * "IPv4 CIDR block association restrictions": the range that stops `cidr` joining a VPC that has `existing`, or null.
 * The table is applied to each block the VPC has. So after a 100.64.0.0/10 or public block is added, no RFC 1918 block can follow,
 * which is what its last row says ("you have to add that CIDR first").
 */
function restrictedBy(existing: Cidr, cidr: Cidr): Cidr | null {
  const home = RFC1918.find((r) => cidrCovers(r, existing));
  const restricted = home
    ? [...RFC1918.filter((r) => r !== home), BENCHMARK,
      ...(cidrCovers("10.0.0.0/15", existing) ? ["10.0.0.0/16"] : []),
      ...(home === "172.16.0.0/12" ? ["172.31.0.0/16"] : [])]
    : cidrCovers(BENCHMARK, existing) ? RFC1918 : [...RFC1918, BENCHMARK];
  return restricted.find((r) => cidrCovers(r, cidr)) ?? null;
}

/** Why AWS refuses `text` as a CIDR block for a VPC that already has `existing` blocks (none when the VPC is being created). */
export function vpcCidrProblem(text: string, existing: Cidr[] = [], tables: RouteTable[] = []): AwsError | null {
  const cidr = canonicalCidr(text);
  if (!cidr) return notCidr(text);
  if (!sizeOk(cidr)) return err("InvalidVpcRange", `The CIDR '${cidr}' is invalid. The block range must be between a /28 netmask and /16 netmask.`);
  const never = NEVER.find(([r]) => cidrsOverlap(r, cidr));
  if (never) return err("InvalidParameterValue", `The CIDR '${cidr}' can't be used for a VPC: ${never[0]}${never[1] === never[0] ? "" : ` (${never[1]})`} is reserved.`);
  const overlap = existing.find((e) => cidrsOverlap(e, cidr));
  if (overlap) return err("InvalidParameterValue", `The CIDR '${cidr}' overlaps ${overlap}, which is already associated with the VPC.`);
  for (const e of existing) {
    const range = restrictedBy(e, cidr);
    if (range) return err("InvalidParameterValue", `The CIDR '${cidr}' is restricted: a VPC that has ${e} can't add a block from ${range}.`);
  }
  // "The CIDR block must not be the same or larger than a destination CIDR range in a route in any of the VPC route tables."
  for (const rt of tables) for (const r of rt.routes) {
    if (cidrCovers(cidr, r.destination)) return err("InvalidParameterValue", `The CIDR '${cidr}' is the same as or larger than ${r.destination}, the destination of a route in ${rt.id}.`);
  }
  return null;
}

/**
 * Why AWS refuses `text` as a new subnet's CIDR block. /28 to /16, no overlap between subnets:
 * https://docs.aws.amazon.com/vpc/latest/userguide/subnet-sizing.html
 * "from the range of your VPC": https://docs.aws.amazon.com/vpc/latest/userguide/create-subnets.html
 */
export function subnetCidrProblem(text: string, vpc: Vpc, siblings: Subnet[]): AwsError | null {
  const cidr = canonicalCidr(text);
  if (!cidr) return notCidr(text);
  if (!sizeOk(cidr)) return err("InvalidSubnet.Range", `The CIDR '${cidr}' is invalid. The allowed block size is between a /28 netmask and /16 netmask.`);
  if (!vpc.cidrs.some((c) => cidrCovers(c, cidr))) return err("InvalidSubnet.Range", `The CIDR '${cidr}' is invalid: it isn't inside a CIDR block of the VPC (${vpc.cidrs.join(", ")}).`);
  const clash = siblings.find((s) => cidrsOverlap(s.cidr, cidr));
  if (clash) return err("InvalidSubnet.Conflict", `The CIDR '${cidr}' conflicts with another subnet: ${clash.id} has ${clash.cidr}.`);
  return null;
}

/**
 * The five addresses nobody can use in a subnet: the first four and the last.
 * https://docs.aws.amazon.com/vpc/latest/userguide/subnet-sizing.html
 */
export function reservedAddresses(subnet: Cidr): { ip: string; why: string }[] {
  const s = parseCidr(subnet);
  return [
    { ip: intToIp(s.network), why: "Network address" },
    { ip: intToIp(s.network + 1), why: "VPC router" },
    { ip: intToIp(s.network + 2), why: "Reserved by AWS (base of the range plus two)" },
    { ip: intToIp(s.network + 3), why: "Reserved by AWS for future use" },
    { ip: intToIp(s.network + s.size - 1), why: "Broadcast address (broadcast isn't supported in a VPC)" },
  ];
}

/** Addresses resources can use in an empty subnet. */
export const usableAddresses = (subnet: Cidr): number => parseCidr(subnet).size - 5;

/** The Amazon DNS server's address: the base of the VPC's primary CIDR block plus two. Same page as `reservedAddresses`. */
export const dnsServerIp = (vpc: Vpc): string => intToIp(parseCidr(vpc.cidrs[0]).network + 2);
