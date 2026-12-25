// What CloudFront does with a viewer's request: which behavior it matches, what goes on to the origin, and what comes back. Nothing is cached here, so every request goes to the origin.
// Pages without a full address are in https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/
import { decode, splitUri, type WebRequest } from "../shared/http";
import { originBalancer, originBucket, originBucketName } from "./cloudfront";
import { answerRequest, requestToLoadBalancer, statusLine, wildcardMatches, type LoadBalancerAnswer } from "./loadBalancing";
import { CLOUDFRONT } from "./services";
import type { AwsTopology, CacheBehavior, Distribution, DistributionOrigin } from "./topology";
import { browserRequest, inspectRequest, type WafVerdict } from "./wafInspection";
import { INTERNET, INTERNET_CLIENT_IP, walk, type AwsTrace, type AwsWalkRequest } from "./walk";

export interface EdgeRequest {
  scheme: "http" | "https";
  /** Path and query. */
  uri: string;
  /** The requests before this one, for a load balancer's round robin. */
  turn?: number;
  /** Method, headers and body. Absent: a GET by a browser. */
  details?: Partial<WebRequest>;
  /** The viewer's address. */
  clientIp?: string;
}

export interface EdgeAnswer {
  distribution: Distribution;
  /** The behavior's path pattern, or "*" for the default one. Absent when it didn't get that far. */
  pathPattern?: string;
  origin?: DistributionOrigin;
  /** Absent when AWS's documentation doesn't say what the viewer gets. */
  status?: number;
  body: string;
  /** Who decided on the status: CloudFront itself, or the origin. */
  from: "CloudFront" | "origin";
  /** Where a redirect leads. */
  location?: string;
  /** What happened, in a sentence or two. */
  why: string;
  /** The request as the origin got it. */
  sent?: { scheme: "http" | "https"; host: string; uri: string };
  /** What AWS WAF made of the request at the edge, when the distribution has a web ACL. The load balancer's own is in `backend.answer`. */
  waf?: WafVerdict;
  /** The connection to a load balancer, and what that did. */
  backend?: { request: AwsWalkRequest; trace: AwsTrace; answer?: LoadBalancerAnswer };
}

/** "CloudFront normalizes URI paths consistent with RFC 3986 and then matches the path [...] After the cache behavior is matched, CloudFront sends the raw URI path to the origin", with "multiple slashes (`//`) or periods (`..`)" as what's removed (DownloadDistValuesCacheBehavior.html). */
export function normalisePath(path: string): string {
  const out: string[] = [];
  const parts = path.split("/").slice(1);
  parts.forEach((p, n) => {
    const last = n === parts.length - 1;
    if (p === "..") out.pop();
    else if (p && p !== ".") { out.push(p); return; }
    if (last && out[out.length - 1] !== "") out.push("");
  });
  return `/${out.join("/")}`;
}

/**
 * The first behavior whose pattern matches, by the order of the list, or else the default one. "CloudFront behavior is the same with or without the leading /", patterns "are case-sensitive", and "CloudFront does not consider query strings or cookies when evaluating the path pattern" (same page).
 */
export function matchBehavior(d: Distribution, uri: string): CacheBehavior & { pathPattern: string } {
  const path = normalisePath(splitUri(uri.split("#")[0]).path);
  return d.behaviors.find((b) => wildcardMatches(b.pathPattern.startsWith("/") ? b.pathPattern : `/${b.pathPattern}`, path, false)) ?? { ...d.defaultBehavior, pathPattern: "*" };
}

const METHODS: Record<CacheBehavior["methods"], string[]> = { read: ["GET", "HEAD"], "read-options": ["GET", "HEAD", "OPTIONS"], all: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"] };
/** For lists and exports. */
export const allowedMethods = (b: CacheBehavior): string[] => METHODS[b.methods];

/**
 * What CloudFront answers. AWS WAF comes first: it "sits between the client and CloudFront" (http-403-permission-denied.html), and "when AWS WAF blocks a web request [...], it returns HTTP status code 403 (Forbidden) to CloudFront, and CloudFront returns that status code to the
 * viewer" (https://docs.aws.amazon.com/waf/latest/developerguide/cloudfront-waf-use-cases.html). No page says outright that it also comes before the redirect to HTTPS; the distribution's page says that here it does. The order of its own checks isn't documented: here the protocol, the method, then a body on a GET.
 */
export function answerAtEdge(t: AwsTopology, distribution: Distribution, r: EdgeRequest): EdgeAnswer {
  const d = distribution;
  // "Whenever a distribution is disabled, CloudFront doesn't accept any end-user requests that use the domain name associated with that distribution" (DownloadDistValuesGeneral.html), which doesn't say what they look like then.
  if (!d.enabled) return { distribution, body: "", from: "CloudFront", why: "The distribution is disabled, so CloudFront doesn't accept requests for it. AWS's documentation doesn't say what a visitor sees." };
  const viewer = browserRequest(d.domainName, r.uri, { ...r.details, uri: r.uri, headers: { ...r.details?.headers, host: d.domainName } });
  const webAcl = t.webAcls.find((a) => a.id === d.webAclId);
  const waf = webAcl && inspectRequest(t, webAcl, viewer, r.clientIp ?? INTERNET_CLIENT_IP);
  if (waf?.action === "block") return { distribution, status: 403, body: statusLine(403), from: "CloudFront", why: `${waf.why} It's stopped at the edge, and the origin never sees it.`, waf };
  const b = matchBehavior(d, r.uri);
  const by = b.pathPattern === "*" ? "The default behavior" : `The behavior ${b.pathPattern}`;
  const own = (status: number | undefined, why: string, more: Partial<EdgeAnswer> = {}): EdgeAnswer => ({ distribution, pathPattern: b.pathPattern, status, body: status === undefined ? "" : statusLine(status), from: "CloudFront", why: `${waf ? `${waf.why} ` : ""}${why}`, ...(waf ? { waf } : {}), ...more });
  if (r.scheme === "http" && b.viewerProtocol !== "allow-all") {
    // Redirect: 301 for GET and HEAD, 307 for the others. HTTPS only: "CloudFront returns HTTP status code 403 (Forbidden) and does not return the object" (using-https-viewers-to-cloudfront.html).
    if (b.viewerProtocol === "https-only") return own(403, `${by} takes only HTTPS, and this was HTTP. The origin never sees it.`);
    const location = `https://${d.domainName}${r.uri}`;
    return own(["GET", "HEAD"].includes(viewer.method) ? 301 : 307, `${by} redirects HTTP to HTTPS, so the visitor is sent to ${location}. The origin never sees this request.`, { location });
  }
  // "CloudFront returns a 403 (Invalid method) error if you're trying to use an HTTP method that you haven't specified in the CloudFront distribution" (http-403-invalid-method.html).
  if (!METHODS[b.methods].includes(viewer.method)) return own(403, `${by} allows only ${METHODS[b.methods].join(", ")}, not ${viewer.method}. The origin never sees it.`);
  // RequestAndResponseBehaviorCustomOrigin.html, and the same on RequestAndResponseBehaviorS3Origin.html.
  if (viewer.method === "GET" && viewer.body) return own(403, "A GET request with a body gets 403 from CloudFront.");

  let { uri } = viewer;
  let root = "";
  if (d.defaultRootObject && splitUri(uri).path === "/") {
    // "An end-user request that calls the root of your distribution returns the default root object", and one for a subdirectory doesn't (DefaultRootObject.html).
    uri = `/${d.defaultRootObject}${uri.slice(1)}`;
    if (matchBehavior(d, uri).pathPattern !== b.pathPattern) return own(undefined, `Not simulated: / matches ${b.pathPattern === "*" ? "the default behavior" : b.pathPattern}, and the default root object /${d.defaultRootObject} matches ${matchBehavior(d, uri).pathPattern === "*" ? "the default behavior" : matchBehavior(d, uri).pathPattern}. AWS's documentation doesn't say which one counts.`);
    root = ` For / it asks for the default root object, ${d.defaultRootObject}.`;
  }
  const origin = d.origins.find((o) => o.id === b.originId)!;
  const { path, query } = splitUri(uri);
  // Without an origin request policy "URL query strings, HTTP headers, and cookies" aren't included, only the path, the body, and headers such as Host and User-Agent (controlling-origin-requests.html). Both managed policies here send all query strings
  // (using-managed-origin-request-policies.html). The cache policy these behaviors are exported with, CachingDisabled, adds none.
  const target = `${origin.path ?? ""}${path}${query && b.originRequestPolicy ? `?${query}` : ""}`;
  const lead = `${by} sends it to ${origin.id}.${root}`;
  return origin.type === "bucket" ? fromBucket(t, origin, target, viewer.method, own, lead) : fromLoadBalancer(t, origin, b, target, viewer, r, own, lead);
}

type Own = (status: number | undefined, why: string, more?: Partial<EdgeAnswer>) => EdgeAnswer;

/**
 * From a bucket, which blocks public access here: that's its default. So it takes a signed request (origin access control), and a bucket policy that lets the distribution read. That policy allows `s3:GetObject` only
 * (private-content-restricting-access-to-s3.html), and "if you don't have the s3:ListBucket permission, Amazon S3 returns an HTTP status code 403 Access Denied error" for an object that doesn't exist: https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html
 * "The S3 bucket origin returns errors to CloudFront and CloudFront passes those errors on to viewers" (first page).
 */
function fromBucket(t: AwsTopology, o: Extract<DistributionOrigin, { type: "bucket" }>, uri: string, method: string, own: Own, lead: string): EdgeAnswer {
  const name = originBucketName(o);
  const bucket = originBucket(t, o);
  const d = own(undefined, "").distribution;
  // CloudFront always uses HTTPS towards the bucket "only when you choose to always sign requests" (same page), which is what `accessControl` stands for.
  const more: Partial<EdgeAnswer> = { origin: o, from: "origin", ...(o.accessControl ? { sent: { scheme: "https" as const, host: o.domainName, uri } } : {}) };
  // Amazon S3's codes: https://docs.aws.amazon.com/AmazonS3/latest/API/API_Error.html
  const denied = (why: string) => own(403, `${lead} Amazon S3 answers Access Denied: ${why}`, more);
  if (!bucket) return own(404, `${lead} Amazon S3 answers that the bucket ${name} does not exist.`, more);
  if (!o.accessControl) return denied("the bucket isn't public, and without origin access control CloudFront doesn't sign its requests. Turn it on for the origin.");
  if (!bucket.readableBy?.includes(d.id)) return denied(`the bucket policy of ${name} doesn't let this distribution read objects. Allow it on the bucket's Permissions tab.`);
  if (method === "OPTIONS") return own(undefined, `${lead} Not simulated: OPTIONS requests to Amazon S3.`, more);
  if (method !== "GET" && method !== "HEAD") return denied("the bucket policy only allows reading.");
  const key = decode(uri.replace(/\+/g, "%2B")).slice(1);
  if (!key) return denied("this asks for the list of the bucket's objects, which the bucket policy doesn't allow. Set a default root object, such as index.html.");
  if (!bucket.objects?.includes(key)) return denied(`there's no object ${key} in ${name}. It doesn't say 404, because the bucket policy doesn't allow listing the bucket. Names are case-sensitive.`);
  return own(200, `${lead} Amazon S3 returns the object ${key}. CloudFront signed the request, and the bucket policy lets this distribution read.`, { ...more, body: method === "HEAD" ? "" : `The object ${key} (simulated)` });
}

/** From a load balancer, over the internet: "Your origin domain must have a publicly resolvable DNS name that routes requests from clients to targets over the internet" (DownloadDistValuesOrigin.html). */
function fromLoadBalancer(t: AwsTopology, o: Extract<DistributionOrigin, { type: "load-balancer" }>, b: CacheBehavior, uri: string, viewer: WebRequest, r: EdgeRequest, own: Own, lead: string): EdgeAnswer {
  // HTTP only, HTTPS only, or "using the protocol in the viewer request" (RequestAndResponseBehaviorCustomOrigin.html, "Protocols").
  const scheme = o.protocol === "match-viewer" ? r.scheme : o.protocol === "https-only" ? "https" : "http";
  const port = scheme === "https" ? o.httpsPort : o.httpPort;
  // "CloudFront sets the value to the domain name of the origin" (same page), unless the policy sends "all headers in the viewer request" (using-managed-origin-request-policies.html).
  const all = !!b.originRequestPolicy;
  const host = b.originRequestPolicy === "AllViewer" ? viewer.headers.host : o.domainName;
  const more: Partial<EdgeAnswer> = { origin: o, sent: { scheme, host, uri } };
  const l = originBalancer(t, o);
  // "CloudFront can't resolve the domain name to get the IP address, which results in an HTTP 502 error (NonS3OriginDnsError)" (http-502-bad-gateway.html).
  if (!l) return own(502, `${lead} That load balancer was deleted, so its name leads nowhere (NonS3OriginDnsError).`, more);
  const clientIp = r.clientIp ?? INTERNET_CLIENT_IP;
  // "If the header names and values that you specify are not already present in the viewer request, CloudFront adds them to the origin request. If a header is present, CloudFront overwrites the header value" (add-origin-custom-headers.html). So a visitor can't choose the value.
  const added = Object.fromEntries((o.customHeaders ?? []).map((h) => [h.name.toLowerCase(), h.value]));
  const { host: _host, "x-forwarded-for": before, ...theirs } = viewer.headers;
  const headers = {
    ...(all ? theirs : {}),
    // "CloudFront replaces the value of this header field with Amazon CloudFront" (RequestAndResponseBehaviorCustomOrigin.html), unless the policy sends the viewer's.
    "user-agent": (all && theirs["user-agent"]) || "Amazon CloudFront",
    // It "gets the IP address of the viewer from the TCP connection, appends it to the end of the X-Forwarded-For header, and forwards the request to the origin" (same page).
    "x-forwarded-for": before ? `${before}, ${clientIp}` : clientIp,
    ...added,
  };
  const { request, trace, answer } = requestToLoadBalancer(t, l, { source: INTERNET, sourceIp: CLOUDFRONT.originFacingIp, port, host, uri, turn: r.turn, details: { method: viewer.method, headers, ...(viewer.body ? { body: viewer.body } : {}) } });
  const seen = { ...more, backend: { request, trace, ...(answer ? { answer } : {}) } };
  // The listeners here take HTTP only, so a TLS handshake with one fails: "the SSL/TLS handshake fails, and CloudFront returns an HTTP status code 502 (Bad Gateway)" (http-502-bad-gateway.html, about certificates).
  if (answer && scheme === "https") return own(502, `${lead} CloudFront speaks HTTPS to port ${port}, but the listener there takes HTTP, so the TLS handshake fails. Set the origin's protocol to HTTP only.`, { ...more, backend: { request, trace } });
  // "CloudFront returns the 4xx or 5xx status code to the viewer" (HTTPStatusCodes.html).
  if (answer) return own(answer.status, `${lead} ${answer.why}`, { ...seen, from: "origin", body: viewer.method === "HEAD" ? "" : answer.body });
  // "If your origin is rejecting traffic on these ports for any reason, or if your backend server isn't responding on the ports, CloudFront will fail to connect", a cause of 502 (http-502-bad-gateway.html). While "CloudFront will return an HTTP 504 status code if
  // traffic is blocked to the origin by a firewall or security group, or if the origin isn't accessible on the internet" (http-504-gateway-timeout.html).
  const failed = [...trace.steps].reverse().find((s) => s.verdict === "fail");
  if (failed?.kind === "load-balancer") return own(502, `${lead} CloudFront can't connect to port ${port}: ${trace.summary}${scheme === "https" ? " HTTPS listeners aren't simulated, so set the origin's protocol to HTTP only." : ""}`, seen);
  const inside = l.scheme === "internal" ? ` ${l.name} is an internal load balancer, and CloudFront can't reach a private network.` : "";
  return own(504, `${lead} CloudFront gets no connection, by default after 3 attempts of 10 seconds each.${inside || ` ${trace.summary}`}`, seen);
}

/**
 * Whether a load balancer behind CloudFront tells requests with the origin's custom headers from others: what it answers to a request for / with them and without them. That's the check on restrict-access-to-load-balancer.html: "sending a request to your CloudFront distribution and one to
 * your Application Load Balancer". Security groups don't count here. Undefined without a load balancer or an HTTP listener on the origin's port.
 */
export function headerCheck(t: AwsTopology, o: DistributionOrigin): { given: LoadBalancerAnswer; missing: LoadBalancerAnswer } | undefined {
  const l = originBalancer(t, o);
  if (!l || o.type !== "load-balancer") return undefined;
  const ask = (headers: Record<string, string>) => answerRequest(t, l.interfaces[0].id, o.httpPort, { host: o.domainName, uri: "/", details: { headers } });
  const given = ask(Object.fromEntries((o.customHeaders ?? []).map((h) => [h.name.toLowerCase(), h.value]))), missing = ask({});
  return given && missing && { given, missing };
}

/** A distribution by its domain name. */
export const distributionNamed = (t: AwsTopology, host: string): Distribution | undefined => t.distributions.find((d) => d.domainName === host.toLowerCase());

/** A request to a distribution, from an instance or from `INTERNET`. From an instance it needs a way out first: `way` is that connection. */
export function requestToDistribution(t: AwsTopology, d: Distribution, { source, ...r }: { source: string } & EdgeRequest): { way?: { request: AwsWalkRequest; trace: AwsTrace }; answer?: EdgeAnswer } {
  if (source === INTERNET) return { answer: answerAtEdge(t, d, r) };
  const request: AwsWalkRequest = { source, destinationIp: CLOUDFRONT.viewerIp, protocol: "tcp", port: r.scheme === "https" ? 443 : 80 };
  const trace = walk(t, request);
  return { way: { request, trace }, ...(trace.ok ? { answer: answerAtEdge(t, d, { ...r, clientIp: trace.egressIp }) } : {}) };
}
