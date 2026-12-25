// Amazon S3 general purpose buckets, as far as the network needs them: a name to reach, and who may. Their objects are only names here.
import { wholeOf } from "./accounts";
import { nameTag, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import type { AwsTopology, Bucket } from "./topology";

/** "By default, you can create up to 10,000 general purpose buckets per AWS account": https://docs.aws.amazon.com/AmazonS3/latest/userguide/BucketRestrictions.html */
const MAX_BUCKETS = 10_000;

/** https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html. Why a name can't be a bucket's, or null. */
export function bucketNameProblem(name: string): string | null {
  if (name.length < 3 || name.length > 63) return "A bucket name is 3 to 63 characters long.";
  if (!/^[a-z0-9.-]+$/.test(name)) return "A bucket name has only lowercase letters, numbers, periods and hyphens.";
  if (!/^[a-z0-9].*[a-z0-9]$/.test(name)) return "A bucket name begins and ends with a letter or number.";
  if (name.includes("..")) return "A bucket name can't have two periods next to each other.";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return "A bucket name can't look like an IP address.";
  const start = ["xn--", "sthree-", "amzn-s3-demo-"].find((p) => name.startsWith(p));
  if (start) return `A bucket name can't start with ${start}.`;
  const end = ["-s3alias", "--ol-s3", ".mrap", "--x-s3", "--table-s3"].find((s) => name.endsWith(s));
  if (end) return `A bucket name can't end with ${end}.`;
  return name.endsWith("-an") ? "Names that end with -an are for buckets in an account regional namespace, which isn't simulated." : null;
}

/**
 * Error codes: https://docs.aws.amazon.com/AmazonS3/latest/developerguide/ErrorResponses.html. A name can also be taken by another account ("The bucket namespace is shared by
 * all users of the system", https://docs.aws.amazon.com/AmazonS3/latest/API/API_CreateBucket.html), which PacketWalk knows only of the organization's own accounts.
 */
function bucketProblem(b: Bucket, others: Bucket[]): AwsError | null {
  const name = bucketNameProblem(b.id);
  if (name) return { code: "InvalidBucketName", message: `The specified bucket is not valid. ${name}` };
  if (others.some((x) => x.id === b.id)) return { code: "BucketAlreadyOwnedByYou", message: "The bucket that you tried to create already exists, and you own it." };
  return others.length >= MAX_BUCKETS ? { code: "TooManyBuckets", message: "You have attempted to create more buckets than are allowed for an account." } : null;
}

const noBucket = () => refuse("NoSuchBucket", "The specified bucket does not exist.");

export function createBucket(t: AwsTopology, input: { name: string; tag?: string }): Result {
  const bucket: Bucket = { id: input.name.trim(), tags: nameTag(input.tag) };
  // "The requested bucket name is not available" (ErrorResponses.html).
  if (!t.buckets.some((b) => b.id === bucket.id) && wholeOf(t).buckets.some((b) => b.id === bucket.id)) return refuse("BucketAlreadyExists", "The requested bucket name is not available. The bucket namespace is shared by all users of the system. Specify a different name and try again.");
  const problem = bucketProblem(bucket, t.buckets) ?? tagProblem(bucket.tags);
  if (problem) return { error: problem };
  return { topology: { ...t, buckets: [...t.buckets, bucket] }, id: bucket.id };
}

/**
 * What's in the bucket. "The object key name consists of a sequence of Unicode characters encoded in UTF-8, with a maximum length of 1,024 bytes": https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-keys.html,
 * which also recommends "avoiding period-only path segments". Here they're refused, because CloudFront and browsers take them out of a path.
 */
export function setBucketObjects(t: AwsTopology, name: string, keys: string[]): Result {
  if (!t.buckets.some((b) => b.id === name)) return noBucket();
  const objects = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
  const problem = objectsProblem(objects);
  return problem ? { error: problem } : { topology: { ...t, buckets: replace(t.buckets, name, { objects }) } };
}
function objectsProblem(keys: string[]): AwsError | null {
  const long = keys.find((k) => new TextEncoder().encode(k).length > 1024);
  if (long) return { code: "KeyTooLongError", message: `The key ${long.slice(0, 40)}... is longer than 1,024 bytes.` };
  const dots = keys.find((k) => k.split("/").some((s) => s === "." || s === ".."));
  return dots ? { code: "InvalidArgument", message: `'${dots}': keys with a part that's only periods aren't simulated.` } : null;
}

/** Lets a distribution read the bucket's objects, or no longer: a statement of its bucket policy (`bucketPolicyFor` in cloudfront.ts). The API takes any id, and so does this. */
export function setBucketReader(t: AwsTopology, name: string, distributionId: string, allowed: boolean): Result {
  const bucket = t.buckets.find((b) => b.id === name);
  if (!bucket) return noBucket();
  const others = (bucket.readableBy ?? []).filter((id) => id !== distributionId);
  return { topology: { ...t, buckets: replace(t.buckets, name, { readableBy: allowed ? [...others, distributionId] : others }) } };
}

/** Only an empty bucket can be deleted (https://docs.aws.amazon.com/AmazonS3/latest/userguide/delete-bucket.html; the code is on https://docs.aws.amazon.com/AmazonS3/latest/API/API_Error.html). Endpoint policies that name it stay as they are, and so do CloudFront origins. */
export function deleteBucket(t: AwsTopology, name: string): Result {
  const bucket = t.buckets.find((b) => b.id === name);
  if (!bucket) return noBucket();
  if (bucket.objects?.length) return refuse("BucketNotEmpty", "The bucket you tried to delete is not empty. Remove its objects first.");
  return { topology: { ...t, buckets: t.buckets.filter((b) => b.id !== name) } };
}

export const bucketProblems = (t: AwsTopology): (AwsError | null)[] => t.buckets.flatMap((b, i) => [bucketProblem(b, t.buckets.slice(0, i)), tagProblem(b.tags), objectsProblem(b.objects ?? [])]);
