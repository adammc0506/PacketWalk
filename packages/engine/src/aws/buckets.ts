// Amazon S3 general purpose buckets, as far as the network needs them: a name to reach, and who may. They hold no objects here.
import { nameTag, tagProblem } from "./common";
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
 * all users of the system", https://docs.aws.amazon.com/AmazonS3/latest/API/API_CreateBucket.html), which PacketWalk can't know.
 */
function bucketProblem(b: Bucket, others: Bucket[]): AwsError | null {
  const name = bucketNameProblem(b.id);
  if (name) return { code: "InvalidBucketName", message: `The specified bucket is not valid. ${name}` };
  if (others.some((x) => x.id === b.id)) return { code: "BucketAlreadyOwnedByYou", message: "The bucket that you tried to create already exists, and you own it." };
  return others.length >= MAX_BUCKETS ? { code: "TooManyBuckets", message: "You have attempted to create more buckets than are allowed for an account." } : null;
}

export function createBucket(t: AwsTopology, input: { name: string; tag?: string }): Result {
  const bucket: Bucket = { id: input.name.trim(), tags: nameTag(input.tag) };
  const problem = bucketProblem(bucket, t.buckets) ?? tagProblem(bucket.tags);
  if (problem) return { error: problem };
  return { topology: { ...t, buckets: [...t.buckets, bucket] }, id: bucket.id };
}

/** Only an empty bucket can be deleted (https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-s3-bucket.html), and these always are. Endpoint policies that name it stay as they are. */
export function deleteBucket(t: AwsTopology, name: string): Result {
  if (!t.buckets.some((b) => b.id === name)) return refuse("NoSuchBucket", "The specified bucket does not exist.");
  return { topology: { ...t, buckets: t.buckets.filter((b) => b.id !== name) } };
}

export const bucketProblems = (t: AwsTopology): (AwsError | null)[] => t.buckets.flatMap((b, i) => [bucketProblem(b, t.buckets.slice(0, i)), tagProblem(b.tags)]);
