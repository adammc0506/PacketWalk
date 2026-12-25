// The two AWS services that have gateway endpoints, as instances see them: a public name, public addresses, and a prefix list that AWS manages.
import { cidrContains, type Cidr } from "../shared/ip";
import { REGION, type AwsTopology, type EndpointService, type PrefixList } from "./topology";

export interface AwsService {
  key: EndpointService;
  label: string;
  /** For an endpoint: https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html and vpc-endpoints-ddb.html */
  serviceName: string;
  /** The Region's public name: https://docs.aws.amazon.com/general/latest/gr/s3.html and ddb.html, which both list "HTTP and HTTPS". */
  host: string;
  /** What the name gives. */
  address: string;
  list: PrefixList;
}

/** From a block reserved for documentation (RFC 5737), away from the other simulated internet hosts: AWS's real ranges differ, and change. */
const RANGES: Record<EndpointService, Cidr> = { s3: "198.51.100.64/27", dynamodb: "198.51.100.96/27" };
const LABELS: Record<EndpointService, string> = { s3: "Amazon S3", dynamodb: "Amazon DynamoDB" };

/**
 * "You cannot create, modify, share, or delete an AWS-managed prefix list". For quotas each counts as its weight, 1 for both of these:
 * https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html
 * The ids are simulated. The list has one range here; the real ones have more.
 */
const make = (key: EndpointService, address: string, id: string): AwsService => {
  const serviceName = `com.amazonaws.${REGION.code}.${key}`;
  return { key, label: LABELS[key], serviceName, host: `${key}.${REGION.code}.amazonaws.com`, address, list: { id, tags: [], name: serviceName, maxEntries: 1, entries: [{ cidr: RANGES[key] }], version: 1 } };
};
export const AWS_SERVICES: AwsService[] = [make("s3", "198.51.100.65", "pl-00000053"), make("dynamodb", "198.51.100.97", "pl-000000db")];
export const SERVICE_PORTS = [80, 443];

export const serviceOf = (key: EndpointService): AwsService => AWS_SERVICES.find((s) => s.key === key)!;
/** The service with a public address, if it's one of these. */
export const serviceAt = (ip: string): AwsService | undefined => AWS_SERVICES.find((s) => s.list.entries.some((e) => cidrContains(e.cidr, ip)));

export const AWS_PREFIX_LISTS: PrefixList[] = AWS_SERVICES.map((s) => s.list);
export const isAwsManagedList = (id: string): boolean => AWS_PREFIX_LISTS.some((p) => p.id === id);
/** A customer-managed list or one of AWS's own. */
export const findPrefixList = (t: AwsTopology, id: string): PrefixList | undefined => t.prefixLists.find((p) => p.id === id) ?? AWS_PREFIX_LISTS.find((p) => p.id === id);

/** What a bucket's name in an address can look like. Whether a bucket may have that name: buckets.ts. */
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/**
 * The service a name belongs to, and the bucket in it: "https://bucket-name.s3.region-code.amazonaws.com/key-name" (virtual-hosted style):
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html
 * A name for a bucket that doesn't exist gives an address too: S3 itself answers that there's no such bucket.
 */
export function serviceNamed(name: string): { service: AwsService; bucket?: string } | undefined {
  const service = AWS_SERVICES.find((s) => s.host === name);
  if (service) return { service };
  const s3 = serviceOf("s3");
  const bucket = name.endsWith(`.${s3.host}`) ? name.slice(0, -s3.host.length - 1) : "";
  return BUCKET.test(bucket) ? { service: s3, bucket } : undefined;
}
