// CloudFront distributions: making and changing them, their origins and cache behaviors. What one does with a request is in edge.ts.
// Pages without a full address are in https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/, and those that start with API_ in https://docs.aws.amazon.com/cloudfront/latest/APIReference/
// Codes are the API's own (API_CreateDistribution.html, "Errors"), mostly with our own wording: where none fits it's InvalidArgument.
import { ownerOf } from "./accounts";
import { nameTag, noDistribution, QUOTAS, replace, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { HEADER_NAME, isNetwork, loadBalancerDnsName } from "./loadBalancers";
import { serviceNamed, serviceOf } from "./services";
import { setBucketReader } from "./buckets";
import type { AwsTopology, Bucket, CacheBehavior, CustomHeader, Distribution, DistributionOrigin, LoadBalancer } from "./topology";

const invalid = (message: string): AwsError => refuse("InvalidArgument", message).error;
const random = (length: number, from: string) => Array.from({ length }, () => from[Math.floor(Math.random() * from.length)]).join("");

/** The name the console gives an origin that's a bucket: "amzn-s3-demo-bucket.s3.us-west-2.amazonaws.com" (DownloadDistValuesOrigin.html, "Origin domain"). */
export const bucketDomain = (bucket: string): string => `${bucket}.${serviceOf("s3").host}`;
/** The load balancer an origin leads to, unless it's gone. "The domain name is not case-sensitive" (same place). */
export const originBalancer = (t: AwsTopology, o: DistributionOrigin): LoadBalancer | undefined => (o.type === "load-balancer" ? t.loadBalancers.find((l) => loadBalancerDnsName(l).toLowerCase() === o.domainName.toLowerCase()) : undefined);
/** The bucket's name in an origin's domain. */
export const originBucketName = (o: DistributionOrigin): string => serviceNamed(o.domainName.toLowerCase())?.bucket ?? "";
export const originBucket = (t: AwsTopology, o: DistributionOrigin): Bucket | undefined => (o.type === "bucket" ? t.buckets.find((b) => b.id === originBucketName(o)) : undefined);
export const distributionArn = (d: Pick<Distribution, "id" | "ownerId">): string => `arn:aws:cloudfront::${ownerOf(d)}:distribution/${d.id}`;

/** Origins that a new or changed one can be: Application Load Balancers and buckets. */
export const loadBalancerOrigin = (l: LoadBalancer, more: { id?: string; path?: string; protocol?: "http-only" | "https-only" | "match-viewer"; httpPort?: number; httpsPort?: number; customHeaders?: CustomHeader[] } = {}): DistributionOrigin =>
  // "HTTP port [...] The default value is port 80", "HTTPS port [...] The default value is port 443" (same page). The console picks HTTPS only for a load balancer (template-preconfigured-origin-settings.html). Here it's HTTP only, because the listeners here have no HTTPS.
  ({ type: "load-balancer", id: loadBalancerDnsName(l), domainName: loadBalancerDnsName(l), protocol: "http-only", httpPort: 80, httpsPort: 443, ...more });
export const bucketOrigin = (bucket: string, more: { id?: string; path?: string; accessControl?: boolean } = {}): DistributionOrigin => ({ type: "bucket", id: bucketDomain(bucket), domainName: bucketDomain(bucket), accessControl: true, ...more });

/** "Valid values include ports 80, 443, and 1024 to 65535" (same page). */
const portAllowed = (p: number) => Number.isInteger(p) && (p === 80 || p === 443 || (p >= 1024 && p <= 65535));

/** "You can't configure CloudFront to add any of the following headers to requests that it sends to your origin", in lower case, with the two groups in `headersProblem` (add-origin-custom-headers.html). */
const NOT_CUSTOM = ["cache-control", "connection", "content-length", "cookie", "host", "if-match", "if-modified-since", "if-none-match", "if-range", "if-unmodified-since", "max-forwards", "pragma", "proxy-authenticate", "proxy-authorization", "proxy-connection", "range", "request-range", "te", "trailer", "transfer-encoding", "upgrade", "via", "x-real-ip"];

/** Up to 30 custom headers, names of 256 characters and values of 1,783, and 10,240 for all of them together (cloudfront-limits.html). Whether those are for one origin isn't said there: here they are. Nor is what a name that's there twice does: here it's refused. */
function headersProblem(headers: CustomHeader[]): AwsError | null {
  if (headers.length > QUOTAS.customHeadersPerOrigin) return refuse("TooManyOriginCustomHeaders", `Your request contains too many origin custom headers. The quota is ${QUOTAS.customHeadersPerOrigin}.`).error;
  for (const [n, h] of headers.entries()) {
    const name = h.name.toLowerCase();
    if (!HEADER_NAME.test(h.name) || name.length > 256) return invalid(`'${h.name}' isn't the name of an HTTP header. Use letters, digits and hyphens, up to 256 characters.`);
    if (NOT_CUSTOM.includes(name) || name.startsWith("x-amz-") || name.startsWith("x-edge-")) return invalid(`CloudFront can't add the header ${h.name} to origin requests.`);
    if (!h.value) return invalid(`Give the header ${h.name} a value.`);
    if (h.value.length > 1783 || !/^[\x20-\x7e]+$/.test(h.value)) return invalid(`The value of ${h.name} can have up to 1,783 characters, without line ends or other control characters.`);
    if (headers.slice(0, n).some((x) => x.name.toLowerCase() === name)) return invalid(`The header ${h.name} is there twice.`);
  }
  return headers.reduce((n, h) => n + h.name.length + h.value.length, 0) > 10_240 ? invalid("All custom headers together, names and values, can have up to 10,240 characters.") : null;
}

/** `fresh`: it's being added or changed now, so what it names has to be there. */
function originProblem(t: AwsTopology, o: DistributionOrigin, fresh: boolean): AwsError | null {
  if (!o.id.trim()) return invalid("An origin needs a name.");
  // "enter the directory path, beginning with a slash (/) [...] Do not add a slash (/) at the end of the path" (same page).
  if (o.path !== undefined && !/^\/.*[^/]$/.test(o.path)) return refuse("InvalidRelativePath", "An origin path begins with a slash (/) and doesn't end with one, such as /production.").error;
  if (o.type === "bucket") {
    if (!originBucketName(o)) return refuse("InvalidOrigin", "The Amazon S3 origin server specified does not refer to a valid Amazon S3 bucket.").error;
    return fresh && !originBucket(t, o) ? refuse("InvalidOrigin", `The Amazon S3 origin server specified does not refer to a valid Amazon S3 bucket: there's no bucket called ${originBucketName(o)}.`).error : null;
  }
  if (![o.httpPort, o.httpsPort].every(portAllowed)) return invalid("The port of an origin is 80, 443, or 1024 to 65535.");
  const headers = headersProblem(o.customHeaders ?? []);
  if (headers || !fresh) return headers;
  const l = originBalancer(t, o);
  return !l ? invalid(`${o.domainName || "The origin"} isn't one of your load balancers. Other origins than load balancers and buckets aren't simulated.`) : isNetwork(l) ? invalid(`${l.name} is a Network Load Balancer. CloudFront can use those too, but PacketWalk only simulates Application Load Balancers as origins.`) : null;
}

/**
 * "The maximum length of a path pattern is 255 characters", of "A-Z, a-z [...] 0-9 [...] _ - . * $ / ~ " ' @ : +" and "&", with `*` for 0 or more characters and `?` for exactly one (DownloadDistValuesCacheBehavior.html).
 */
function patternProblem(pattern: string): AwsError | null {
  if (!pattern || pattern.length > 255) return invalid("A path pattern has 1 to 255 characters.");
  if (!/^[A-Za-z0-9_\-.*$/~"'@:+&?]+$/.test(pattern)) return invalid(`'${pattern}': a path pattern can have letters, digits, _ - . * ? $ / ~ " ' @ : + and &.`);
  // "The path pattern for the default cache behavior is `*` and cannot be changed" (API_CacheBehavior.html).
  return pattern === "*" || pattern === "/*" ? invalid("The path pattern * belongs to the default behavior. Change that one instead.") : null;
}

function behaviorProblem(d: Pick<Distribution, "origins">, b: CacheBehavior): AwsError | null {
  const origin = d.origins.find((o) => o.id === b.originId);
  if (!origin) return refuse("NoSuchOrigin", `No origin exists with the specified Origin Id: '${b.originId}'.`).error;
  // "The host header was forwarded with the REST API endpoint" is one of the causes of a 403 from Amazon S3 (http-403-permission-denied.html), and the other policy adds nothing that these buckets look at.
  return origin.type === "bucket" && b.originRequestPolicy ? invalid("PacketWalk simulates origin request policies only for load balancers. Amazon S3 needs none.") : null;
}

function distributionProblem(d: Distribution): AwsError | null {
  // "The comment cannot be longer than 128 characters" (API_DistributionConfig.html).
  if ((d.comment?.length ?? 0) > 128) return invalid("The description can't be longer than 128 characters.");
  const root = d.defaultRootObject;
  // "Your string can't begin with a forward slash" (same page). It can be a path too, but what a path does is described in a way that PacketWalk can't settle (DefaultRootObject.html, about "install/index.html").
  if (root !== undefined && !/^[^/\s]+$/.test(root)) return refuse("InvalidDefaultRootObject", root.startsWith("/") ? "The default root object can't begin with a slash. Give only its name, such as index.html." : "Give the name of one file as the default root object, such as index.html. A path isn't simulated.").error;
  if (!d.origins.length) return invalid("A distribution needs at least one origin.");
  if (d.origins.length > QUOTAS.originsPerDistribution) return refuse("TooManyOrigins", `You cannot create more origins for the distribution. The quota is ${QUOTAS.originsPerDistribution}.`).error;
  const twice = d.origins.find((o, i) => d.origins.slice(0, i).some((x) => x.id === o.id));
  if (twice) return invalid(`The distribution already has an origin called ${twice.id}. Each needs its own name.`);
  // Neither the quota page nor the API says whether the default one counts. Here it doesn't.
  if (d.behaviors.length > QUOTAS.behaviorsPerDistribution) return refuse("TooManyCacheBehaviors", `You cannot create more cache behaviors for the distribution. The quota is ${QUOTAS.behaviorsPerDistribution}.`).error;
  return [d.defaultBehavior, ...d.behaviors].map((b) => behaviorProblem(d, b)).find((p) => p) ?? d.behaviors.map((b) => patternProblem(b.pathPattern)).find((p) => p) ?? null;
}

const byId = (t: AwsTopology, id: string) => t.distributions.find((d) => d.id === id);
function change(t: AwsTopology, id: string, make: (d: Distribution) => Distribution | AwsError): Result {
  const d = byId(t, id);
  if (!d) return noDistribution(id);
  const next = make(d);
  if ("code" in next) return { error: next };
  const problem = distributionProblem(next);
  return problem ? { error: problem } : { topology: { ...t, distributions: t.distributions.map((x) => (x.id === id ? next : x)) } };
}
/** Drops empty texts, which mean "none". */
function tidyOrigin(o: DistributionOrigin): DistributionOrigin {
  const { path, ...rest } = o;
  const p = path?.trim();
  const tidy = { ...rest, id: o.id.trim(), ...(p ? { path: p } : {}) } as DistributionOrigin;
  if (tidy.type !== "load-balancer") return tidy;
  const { customHeaders = [], ...others } = tidy;
  const headers = customHeaders.map((h) => ({ name: h.name.trim(), value: h.value.trim() })).filter((h) => h.name || h.value);
  return { ...others, ...(headers.length ? { customHeaders: headers } : {}) };
}
function tidyBehavior<B extends CacheBehavior>(b: B): B { const { originRequestPolicy, ...rest } = b; return { ...rest, ...(originRequestPolicy ? { originRequestPolicy } : {}) } as B; }
function withSettings(d: Distribution, s: { comment?: string; defaultRootObject?: string }): Distribution {
  const { comment: _c, defaultRootObject: _r, ...rest } = d;
  const comment = s.comment?.trim(), root = s.defaultRootObject?.trim();
  return { ...rest, ...(comment ? { comment } : {}), ...(root ? { defaultRootObject: root } : {}) };
}

export interface NewDistribution {
  /** The `Name` tag. */
  name?: string;
  comment?: string;
  defaultRootObject?: string;
  origin: DistributionOrigin;
  behavior?: Partial<Omit<CacheBehavior, "originId">>;
  /** For a bucket with origin access control: also add the statement to its bucket policy. "CloudFront attempts to add the S3 bucket policy" in the console (template-preconfigured-origin-settings.html). */
  updateBucketPolicy?: boolean;
}

/**
 * A distribution with one origin, for every path. The id and the domain name look like "E1U5RQF7T870K0" and "d111111abcdef8.cloudfront.net" (API_CreateDistribution.html). It works at once: AWS takes a while to deploy it.
 * What the settings are when left out: the ones the console starts with for these origins (template-preconfigured-origin-settings.html, which lists them for multi-tenant distributions). For a bucket that's redirect to HTTPS, GET and HEAD, and no origin request policy; for a load balancer redirect to HTTPS, all methods and AllViewer.
 */
export function createDistribution(t: AwsTopology, input: NewDistribution): Result {
  if (t.distributions.length >= QUOTAS.distributionsPerAccount) return refuse("TooManyDistributions", `Processing your request would cause you to exceed the maximum number of distributions allowed, ${QUOTAS.distributionsPerAccount} by default.`);
  const origin = tidyOrigin(input.origin);
  const defaults: CacheBehavior = { originId: origin.id, viewerProtocol: "redirect-to-https", ...(origin.type === "bucket" ? { methods: "read" } : { methods: "all", originRequestPolicy: "AllViewer" }) };
  const d = withSettings({
    id: `E${random(13, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}`, tags: nameTag(input.name), domainName: `d${random(13, "abcdefghijklmnopqrstuvwxyz0123456789")}.cloudfront.net`,
    enabled: true, origins: [origin], defaultBehavior: tidyBehavior({ ...defaults, ...input.behavior }), behaviors: [],
  }, input);
  const problem = originProblem(t, origin, true) ?? distributionProblem(d) ?? tagProblem(d.tags);
  if (problem) return { error: problem };
  const topology: AwsTopology = { ...t, distributions: [...t.distributions, d] };
  if (!input.updateBucketPolicy || origin.type !== "bucket" || !origin.accessControl) return { topology, id: d.id };
  const allowed = setBucketReader(topology, originBucketName(origin), d.id, true);
  return allowed.error ? allowed : { topology: allowed.topology, id: d.id };
}

export const updateDistribution = (t: AwsTopology, id: string, to: { comment?: string; defaultRootObject?: string }): Result => change(t, id, (d) => withSettings(d, to));
export const setDistributionEnabled = (t: AwsTopology, id: string, enabled: boolean): Result => change(t, id, (d) => ({ ...d, enabled }));

/**
 * The web ACL of a distribution, or none. It's a setting of the distribution, `WebACLId`, not an association made by AWS WAF: "For Amazon CloudFront, call UpdateDistribution for the distribution and provide the Amazon Resource Name (ARN) of the web ACL"
 * (https://docs.aws.amazon.com/waf/latest/APIReference/API_AssociateWebACL.html). So another one takes the place of the one before. The ARN in the text of InvalidWebACLId is one in us-east-1, with `global`
 * (API_UpdateDistribution.html), so a regional one gets that error here. "Maximum number of associations per web ACL: 100" (cloudfront-limits.html); the API has no code of its own for that.
 */
export function setDistributionWebAcl(t: AwsTopology, id: string, webAclId?: string): Result {
  const problem = webAclId === undefined ? null : webAclProblem(t, webAclId);
  if (problem) return { error: problem };
  if (webAclId && t.distributions.filter((d) => d.id !== id && d.webAclId === webAclId).length >= QUOTAS.distributionsPerWebAcl) return { error: invalid(`A web ACL can protect up to ${QUOTAS.distributionsPerWebAcl} distributions by default.`) };
  return change(t, id, ({ webAclId: _was, ...d }) => ({ ...d, ...(webAclId ? { webAclId } : {}) }));
}
function webAclProblem(t: AwsTopology, id: string): AwsError | null {
  const a = t.webAcls.find((x) => x.id === id);
  if (a?.scope === "cloudfront") return null;
  return refuse("InvalidWebACLId", `A web ACL ID specified is not valid: ${a ? `${a.name} is a regional web ACL. A distribution needs one for CloudFront, which is in us-east-1` : `there's no web ACL ${id}`}.`).error;
}

/** "Before you can delete a distribution, you must disable it" (API_DeleteDistribution.html). Bucket policies that name it stay as they are. */
export function deleteDistribution(t: AwsTopology, id: string): Result {
  const d = byId(t, id);
  if (!d) return noDistribution(id);
  if (d.enabled) return refuse("DistributionNotDisabled", "The specified CloudFront distribution is not disabled. You must disable the distribution before you can delete it.");
  return { topology: { ...t, distributions: t.distributions.filter((x) => x.id !== id) } };
}

/** Add an origin, or change the one called `id`, whose name stays. */
export function saveOrigin(t: AwsTopology, distributionId: string, origin: DistributionOrigin, id?: string): Result {
  const o = tidyOrigin(id === undefined ? origin : { ...origin, id });
  return change(t, distributionId, (d) => {
    if (id !== undefined && !d.origins.some((x) => x.id === id)) return refuse("NoSuchOrigin", `No origin exists with the specified Origin Id: '${id}'.`).error;
    return originProblem(t, o, true) ?? { ...d, origins: id === undefined ? [...d.origins, o] : d.origins.map((x) => (x.id === id ? o : x)) };
  });
}
/** The behaviors that use an origin: path patterns, with `*` for the default one. */
export const behaviorsOfOrigin = (d: Distribution, originId: string): string[] => [...d.behaviors, { ...d.defaultBehavior, pathPattern: "*" }].filter((b) => b.originId === originId).map((b) => b.pathPattern);
export const deleteOrigin = (t: AwsTopology, distributionId: string, originId: string): Result => change(t, distributionId, (d) => {
  if (!d.origins.some((o) => o.id === originId)) return refuse("NoSuchOrigin", `No origin exists with the specified Origin Id: '${originId}'.`).error;
  const users = behaviorsOfOrigin(d, originId);
  return users.length ? invalid(`The origin ${originId} is used by the behavior${users.length > 1 ? "s" : ""} ${users.join(", ")}. Point ${users.length > 1 ? "them" : "it"} at another origin first.`) : { ...d, origins: d.origins.filter((o) => o.id !== originId) };
});

export const setDefaultBehavior = (t: AwsTopology, id: string, behavior: CacheBehavior): Result => change(t, id, (d) => ({ ...d, defaultBehavior: tidyBehavior(behavior) }));
const noBehavior = (n: number): AwsError => invalid(`The distribution has no behavior number ${n + 1}.`);
/** Add a behavior after the others and before the default one, or change number `at`, from 0. */
export const saveBehavior = (t: AwsTopology, id: string, behavior: CacheBehavior & { pathPattern: string }, at?: number): Result => change(t, id, (d) => {
  const b = { ...tidyBehavior(behavior), pathPattern: behavior.pathPattern.trim() };
  if (at !== undefined && !d.behaviors[at]) return noBehavior(at);
  return { ...d, behaviors: at === undefined ? [...d.behaviors, b] : d.behaviors.map((x, n) => (n === at ? b : x)) };
});
export const deleteBehavior = (t: AwsTopology, id: string, at: number): Result => change(t, id, (d) => (d.behaviors[at] ? { ...d, behaviors: d.behaviors.filter((_, n) => n !== at) } : noBehavior(at)));
/** One place earlier (-1) or later (1). At the end of the list nothing changes. */
export const moveBehavior = (t: AwsTopology, id: string, at: number, by: -1 | 1): Result => change(t, id, (d) => {
  if (!d.behaviors[at]) return noBehavior(at);
  const to = at + by;
  if (!d.behaviors[to]) return d;
  const behaviors = [...d.behaviors];
  [behaviors[at], behaviors[to]] = [behaviors[to], behaviors[at]];
  return { ...d, behaviors };
});

/** The policy that lets distributions read a bucket's objects, or undefined without one: the example on private-content-restricting-access-to-s3.html. `arnOf` lets a template name them its own way. */
export function bucketPolicyFor(b: Pick<Bucket, "id" | "readableBy">, arnOf = (id: string) => distributionArn({ id })) {
  const arns = (b.readableBy ?? []).map(arnOf);
  if (!arns.length) return undefined;
  return { Version: "2012-10-17", Statement: arns.map((arn, n) => ({
    Sid: `AllowCloudFrontServicePrincipalReadOnly${n ? n + 1 : ""}`, Effect: "Allow", Principal: { Service: "cloudfront.amazonaws.com" }, Action: "s3:GetObject", Resource: `arn:aws:s3:::${b.id}/*`, Condition: { StringEquals: { "AWS:SourceArn": arn } },
  })) };
}

/** What works against a distribution, although AWS allows it. */
export function distributionWarnings(t: AwsTopology, d: Distribution): string[] {
  return [
    ...d.origins.flatMap((o) => {
      if (o.type === "bucket") {
        const b = originBucket(t, o);
        if (!b) return [`The bucket of the origin ${o.id} doesn't exist any more.`];
        return o.accessControl && !b.readableBy?.includes(d.id) ? [`The bucket policy of ${b.id} doesn't let this distribution read objects, so visitors get 403. Allow it on the bucket's Permissions tab.`] : [];
      }
      const l = originBalancer(t, o);
      if (!l) return [`The load balancer of the origin ${o.id} doesn't exist any more.`];
      // "you can't use private servers, including internal Classic Load Balancers, as origin servers" (http-504-gateway-timeout.html). What does work is a VPC origin (private-content-vpc-origins.html), which isn't simulated.
      return l.scheme === "internal" ? [`${l.name} is an internal load balancer. CloudFront comes from the internet and can't reach it. (On AWS a VPC origin can; that isn't simulated.)`] : [];
    }),
    // "If you have two origins and only the default cache behavior, [...] the other origin is never used" (API_CacheBehavior.html).
    ...d.origins.filter((o) => !behaviorsOfOrigin(d, o.id).length).map((o) => `No behavior uses the origin ${o.id}, so it never gets a request.`),
  ];
}

/** For `validate`. What an origin or a bucket policy names may have been deleted since. */
export const distributionProblems = (t: AwsTopology): (AwsError | null)[] => t.distributions.flatMap((d) => [distributionProblem(d), ...d.origins.map((o) => originProblem(t, o, false)), d.webAclId === undefined ? null : webAclProblem(t, d.webAclId)]);
