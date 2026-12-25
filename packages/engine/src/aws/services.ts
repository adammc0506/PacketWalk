// The AWS services that endpoints lead to, as instances see them: a public name and public addresses, and for the two with gateway endpoints a prefix list that AWS manages.
import { cidrContains, type Cidr } from "../shared/ip";
import { REGION, type AwsTopology, type EndpointService, type GatewayService, type InterfaceService, type PrefixList } from "./topology";

export interface AwsService {
  key: EndpointService;
  label: string;
  /** For an endpoint: https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html and vpc-endpoints-ddb.html */
  serviceName: string;
  /** The Region's public name: https://docs.aws.amazon.com/general/latest/gr/s3.html and ddb.html, which both list "HTTP and HTTPS". */
  host: string;
  /** What the name gives. */
  address: string;
  /** Its simulated public addresses. */
  range: Cidr;
}
/** Amazon S3 and Amazon DynamoDB: "Gateway endpoints" are for these two only (gateway-endpoints.html, same guide). */
export interface GatewayAwsService extends AwsService { key: GatewayService; list: PrefixList }

/** From a block reserved for documentation (RFC 5737), away from the other simulated internet hosts: AWS's real ranges differ, and change. */
const RANGES: Record<EndpointService, Cidr> = { s3: "198.51.100.64/27", dynamodb: "198.51.100.96/27", sqs: "198.51.100.128/27" };
const LABELS: Record<EndpointService, string> = { s3: "Amazon S3", dynamodb: "Amazon DynamoDB", sqs: "Amazon SQS" };

const base = <K extends EndpointService>(key: K, address: string) => ({ key, label: LABELS[key], serviceName: `com.amazonaws.${REGION.code}.${key}`, host: `${key}.${REGION.code}.amazonaws.com`, address, range: RANGES[key] });
/**
 * "You cannot create, modify, share, or delete an AWS-managed prefix list". For quotas each counts as its weight, 1 for both of these:
 * https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html
 * The ids are simulated. The list has one range here; the real ones have more.
 */
const make = (key: GatewayService, address: string, id: string): GatewayAwsService => {
  const service = base(key, address);
  return { ...service, list: { id, tags: [], name: service.serviceName, maxEntries: 1, entries: [{ cidr: service.range }], version: 1 } };
};
/** The ones with gateway endpoints. */
export const AWS_SERVICES: GatewayAwsService[] = [make("s3", "198.51.100.65", "pl-00000053"), make("dynamodb", "198.51.100.97", "pl-000000db")];
/** Amazon SQS, by "HTTP and HTTPS" too: https://docs.aws.amazon.com/general/latest/gr/sqs-service.html. It has interface endpoints only. */
const SQS: AwsService = base("sqs", "198.51.100.129");
const ALL_SERVICES: AwsService[] = [...AWS_SERVICES, SQS];
/** The ones with interface endpoints here: https://docs.aws.amazon.com/vpc/latest/privatelink/aws-services-privatelink-support.html, which has many more. */
export const INTERFACE_SERVICES: InterfaceService[] = ["s3", "sqs"];
export const SERVICE_PORTS = [80, 443];

export function serviceOf(key: GatewayService): GatewayAwsService;
export function serviceOf(key: EndpointService): AwsService;
export function serviceOf(key: EndpointService): AwsService { return ALL_SERVICES.find((s) => s.key === key)!; }
/** The service with a public address, if it's one of these. */
export const serviceAt = (ip: string): AwsService | undefined => ALL_SERVICES.find((s) => cidrContains(s.range, ip));

/**
 * The address CloudFront's names give viewers, and where its requests to origins come from. Both simulated, from the same documentation block as above: AWS publishes the real ones, and they change
 * (https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/LocationsOfEdgeServers.html).
 */
export const CLOUDFRONT = { viewerIp: "198.51.100.161", originFacingIp: "198.51.100.193", originFacingRange: "198.51.100.192/27" } as const;
/**
 * "The CloudFront managed prefix list contains the IP address ranges of all of the CloudFront globally distributed origin-facing servers" (same page). Its weight is 55, "leaving room for only 5 additional rules in a security group"
 * (working-with-aws-managed-prefix-lists.html, as above).
 */
export const CLOUDFRONT_LIST: PrefixList = { id: "pl-000000cf", tags: [], name: "com.amazonaws.global.cloudfront.origin-facing", maxEntries: 55, entries: [{ cidr: CLOUDFRONT.originFacingRange }], version: 1 };

export const AWS_PREFIX_LISTS: PrefixList[] = [...AWS_SERVICES.map((s) => s.list), CLOUDFRONT_LIST];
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
  const service = ALL_SERVICES.find((s) => s.host === name);
  if (service) return { service };
  const s3 = serviceOf("s3");
  const bucket = name.endsWith(`.${s3.host}`) ? name.slice(0, -s3.host.length - 1) : "";
  return BUCKET.test(bucket) ? { service: s3, bucket } : undefined;
}
