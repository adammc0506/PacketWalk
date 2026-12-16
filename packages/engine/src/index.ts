// PacketWalk engine — M0 starter.
// Pure functions only: no UI, no network calls. Every feature builds on these types.

export type Cidr = string; // e.g. "10.0.0.0/16"

/** Parse dotted IPv4 to a 32-bit unsigned number. */
export function ipToInt(ip: string): number {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

export interface ParsedCidr {
  network: number;
  prefix: number;
  size: number;
}

export function parseCidr(cidr: Cidr): ParsedCidr {
  const [ip, p] = cidr.split("/");
  const prefix = Number(p);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error(`Invalid prefix: ${cidr}`);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: (ipToInt(ip) & mask) >>> 0, prefix, size: 2 ** (32 - prefix) };
}

export function cidrContains(cidr: Cidr, ip: string): boolean {
  const c = parseCidr(cidr);
  const n = ipToInt(ip);
  return n >= c.network && n < c.network + c.size;
}

export function cidrsOverlap(a: Cidr, b: Cidr): boolean {
  const x = parseCidr(a);
  const y = parseCidr(b);
  return x.network < y.network + y.size && y.network < x.network + x.size;
}

/**
 * Azure reserves 5 addresses in every subnet: network address, .1 (gateway),
 * .2 and .3 (Azure DNS mapping) and the broadcast address.
 * Dynamic allocation hands out the lowest free address from .4 upwards.
 */
export function nextFreeIp(subnet: Cidr, used: string[]): string | null {
  const s = parseCidr(subnet);
  const taken = new Set(used.map(ipToInt));
  for (let n = s.network + 4; n < s.network + s.size - 1; n++) {
    if (!taken.has(n)) return intToIp(n);
  }
  return null;
}

/** Usable host addresses in an Azure subnet (total minus the 5 reserved). */
export function usableAddresses(subnet: Cidr): number {
  return Math.max(0, parseCidr(subnet).size - 5);
}
