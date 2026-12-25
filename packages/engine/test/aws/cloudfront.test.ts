import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { awsSearch } from "../../../../apps/web/src/aws/search";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";

/** An internet-facing Application Load Balancer ("shop") with one web server, an instance with a public address ("client"), a bucket with a picture, and a distribution whose default origin is the load balancer. */
function build(scheme: aws.LoadBalancer["scheme"] = "internet-facing") {
  const b = { t: aws.emptyTopology(), go(f: (t: aws.AwsTopology) => aws.Result): string { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  const vpc = b.go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const subnets = ["a", "b"].map((z, n) => b.go((t) => aws.createSubnet(t, { vpcId: vpc, name: z, cidr: `10.0.${n}.0/24`, az: `eu-west-2${z}` })));
  const igw = b.go((t) => aws.createInternetGateway(t));
  b.go((t) => aws.attachInternetGateway(t, igw, vpc));
  b.go((t) => aws.createRoute(t, b.t.vpcs[0].mainRouteTableId, { destination: ALL, gatewayId: igw }));
  const web = b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "web" }));
  b.go((t) => aws.addSecurityGroupRule(t, web, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: "10.0.0.0/16" } }));
  const front = b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "front", description: "front" }));
  const open = b.go((t) => aws.addSecurityGroupRule(t, front, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
  const run = (name: string) => b.go((t) => aws.runInstance(t, { name, subnetId: subnets[0], securityGroupIds: [web], associatePublicIp: true, listening: [{ protocol: "tcp", port: 80 }] }));
  const server = run("web-1"), client = run("client");
  const tg = b.go((t) => aws.createTargetGroup(t, { name: "web", vpcId: vpc, port: 80 }));
  b.go((t) => aws.registerTargets(t, tg, [{ id: server }]));
  const alb = b.go((t) => aws.createLoadBalancer(t, { name: "shop", scheme, vpcId: vpc, subnetIds: subnets, securityGroupIds: [front], listener: { port: 80, targetGroupId: tg } }));
  const balancer = () => b.t.loadBalancers.find((l) => l.id === alb)!;
  b.go((t) => aws.createBucket(t, { name: "shop-assets" }));
  b.go((t) => aws.setBucketObjects(t, "shop-assets", ["images/logo.png", "index.html"]));
  const cdn = b.go((t) => aws.createDistribution(t, { name: "shop", origin: aws.loadBalancerOrigin(balancer(), { id: "app" }), behavior: { viewerProtocol: "allow-all" } }));
  return Object.assign(b, { vpc, subnets, web, front, open, server, client, tg, alb, balancer, cdn });
}
type Net = ReturnType<typeof build>;
const get = (n: Net) => n.t.distributions.find((d) => d.id === n.cdn)!;
const ask = (n: Net, uri = "/", more: Partial<aws.EdgeRequest> = {}) => aws.answerAtEdge(n.t, get(n), { scheme: "https", uri, ...more });
const s3: aws.CacheBehavior = { originId: "files", viewerProtocol: "redirect-to-https", methods: "read" };
/** Pictures from the bucket, everything else from the load balancer. */
function withBucket(n: Net, accessControl = true, readable = true) {
  n.go((t) => aws.saveOrigin(t, n.cdn, aws.bucketOrigin("shop-assets", { id: "files", accessControl })));
  n.go((t) => aws.saveBehavior(t, n.cdn, { ...s3, pathPattern: "/images/*" }));
  if (readable) n.go((t) => aws.setBucketReader(t, "shop-assets", n.cdn, true));
  return n;
}

describe("cache behaviors", () => {
  const list = (...patterns: string[]) => ({ ...get(build()), behaviors: patterns.map((pathPattern) => ({ ...s3, pathPattern })) });
  const hit = (d: aws.Distribution, uri: string) => aws.matchBehavior(d, uri).pathPattern;

  it("are compared in the order of the list, and the first match counts (the documented example)", () => {
    const d = list("images/*.jpg", "images/*", "*.gif");
    expect(hit(d, "/images/sample.gif")).toBe("images/*");
    expect(hit(d, "/images/product1/a.jpg")).toBe("images/*.jpg");
    expect(hit(d, "/other/a.gif")).toBe("*.gif");
    expect(hit(d, "/index.html")).toBe("*");
    expect(hit(list("*.gif", "images/*"), "/images/sample.gif")).toBe("*.gif");
  });

  it("match with or without the leading slash, case-sensitively, and without the query string", () => {
    for (const p of ["/*product.jpg", "*product.jpg"]) expect(hit(list(p), "/a/product.jpg"), p).toBe(p);
    expect(hit(list("*.jpg"), "/LOGO.JPG")).toBe("*");
    expect(hit(list("*.jpg"), "/page?file=a.jpg")).toBe("*");
    expect(hit(list("a??.jpg"), "/ant.jpg")).toBe("a??.jpg");
    expect(hit(list("a??.jpg"), "/an.jpg")).toBe("*");
    expect(hit(list("*.doc*"), "/x.docx")).toBe("*.doc*");
  });

  it("match the normalised path (the documented example)", () => {
    const d = list("/a/b*", "/a*");
    expect(hit(d, "/a/b?c=1")).toBe("/a/b*");
    expect(hit(d, "/a/b/..?c=1")).toBe("/a*");
    expect(["/", "/a//b", "/a/./b/", "/../x", "/a/b/.."].map(aws.normalisePath)).toEqual(["/", "/a/b", "/a/b/", "/x", "/a/"]);
  });

  it("can be moved, changed and deleted, but the default one stays last", () => {
    const n = withBucket(build());
    n.go((t) => aws.saveBehavior(t, n.cdn, { ...s3, pathPattern: "*.png" }));
    n.go((t) => aws.moveBehavior(t, n.cdn, 1, -1));
    expect(get(n).behaviors.map((b) => b.pathPattern)).toEqual(["*.png", "/images/*"]);
    expect(ok(aws.moveBehavior(n.t, n.cdn, 0, -1)).distributions).toEqual(n.t.distributions);
    n.go((t) => aws.saveBehavior(t, n.cdn, { ...s3, pathPattern: "*.gif" }, 0));
    n.go((t) => aws.deleteBehavior(t, n.cdn, 1));
    expect(get(n).behaviors.map((b) => b.pathPattern)).toEqual(["*.gif"]);
    expect(code(aws.saveBehavior(n.t, n.cdn, { ...s3, pathPattern: "*" }))).toBe("InvalidArgument");
    expect(code(aws.saveBehavior(n.t, n.cdn, { ...s3, pathPattern: "/a b" }))).toBe("InvalidArgument");
    expect(code(aws.saveBehavior(n.t, n.cdn, { ...s3, pathPattern: `/${"a".repeat(255)}` }))).toBe("InvalidArgument");
    expect(code(aws.saveBehavior(n.t, n.cdn, { ...s3, originId: "nope", pathPattern: "/x" }))).toBe("NoSuchOrigin");
    expect(code(aws.deleteBehavior(n.t, n.cdn, 5))).toBe("InvalidArgument");
  });
});

describe("what CloudFront answers itself", () => {
  it("redirects HTTP, or refuses it", () => {
    const n = withBucket(build());
    const to = `https://${get(n).domainName}/images/logo.png`;
    expect(ask(n, "/images/logo.png", { scheme: "http" })).toMatchObject({ status: 301, location: to, from: "CloudFront" });
    n.go((t) => aws.setDefaultBehavior(t, n.cdn, { ...get(n).defaultBehavior, viewerProtocol: "redirect-to-https" }));
    expect(ask(n, "/", { scheme: "http", details: { method: "POST", body: "a=1" } }).status).toBe(307);
    n.go((t) => aws.setDefaultBehavior(t, n.cdn, { ...get(n).defaultBehavior, viewerProtocol: "https-only" }));
    const refused = ask(n, "/", { scheme: "http" });
    expect(refused).toMatchObject({ status: 403, from: "CloudFront" });
    expect(refused.backend).toBeUndefined();
    expect(ask(n).status).toBe(200);
  });

  it("refuses methods the behavior doesn't have, and a GET with a body", () => {
    const n = withBucket(build());
    expect(ask(n, "/images/logo.png", { details: { method: "DELETE" } })).toMatchObject({ status: 403, from: "CloudFront" });
    expect(ask(n, "/", { details: { method: "POST", body: "a=1" } })).toMatchObject({ status: 200, from: "origin" });
    expect(ask(n, "/", { details: { method: "GET", body: "a=1" } })).toMatchObject({ status: 403, from: "CloudFront" });
  });

  it("takes no requests while it's disabled, and only then can be deleted", () => {
    const n = build();
    expect(code(aws.deleteDistribution(n.t, n.cdn))).toBe("DistributionNotDisabled");
    n.go((t) => aws.setDistributionEnabled(t, n.cdn, false));
    expect(ask(n).status).toBeUndefined();
    n.go((t) => aws.deleteDistribution(t, n.cdn));
    expect(n.t.distributions).toEqual([]);
    expect(code(aws.deleteDistribution(n.t, n.cdn))).toBe("NoSuchDistribution");
  });
});

describe("a load balancer as the origin", () => {
  it("gets the request from CloudFront's addresses, over the internet", () => {
    const n = build();
    const a = ask(n, "/cart?item=1");
    expect(a).toMatchObject({ status: 200, from: "origin", pathPattern: "*", body: "Hello from web-1 (simulated web server)", sent: { scheme: "http", uri: "/cart?item=1", host: get(n).domainName } });
    expect(a.backend!.request).toMatchObject({ source: aws.INTERNET, sourceIp: aws.CLOUDFRONT.originFacingIp, port: 80 });
    expect(a.backend!.trace.steps[0].resource).toBe(`CloudFront ${aws.CLOUDFRONT.originFacingIp}`);
  });

  it("sees the viewer's host, query string and headers only as far as the origin request policy sends them", () => {
    const n = build();
    const use = (originRequestPolicy?: "AllViewer" | "AllViewerExceptHostHeader") => n.go((t) => aws.setDefaultBehavior(t, n.cdn, { ...get(n).defaultBehavior, originRequestPolicy }));
    const dns = aws.loadBalancerDnsName(n.balancer());
    use("AllViewerExceptHostHeader");
    expect(ask(n, "/a?b=1").sent).toEqual({ scheme: "http", host: dns, uri: "/a?b=1" });
    use(undefined);
    expect("originRequestPolicy" in get(n).defaultBehavior).toBe(false);
    expect(ask(n, "/a?b=1").sent).toEqual({ scheme: "http", host: dns, uri: "/a" });

    // A web ACL on the load balancer sees CloudFront as the client, and what CloudFront sent.
    const acl = n.go((t) => aws.createWebAcl(t, { name: "guard", defaultAction: "allow", loadBalancerIds: [n.alb] }));
    const look = (name: string, search: string) => n.go((t) => aws.saveWebAclRule(t, acl, { type: "own", name: "look", priority: 1, action: "block", statements: [{ type: "string", component: { type: "single-header", name }, match: "EXACTLY", search, transformations: [] }] }, n.t.webAcls[0].rules.length ? "look" : undefined));
    const agent = { details: { headers: { "user-agent": "curl/8.5.0" } } };
    look("user-agent", "Amazon CloudFront");
    expect(ask(n, "/", agent).status).toBe(403);
    use("AllViewer");
    expect(ask(n, "/", agent).status).toBe(200);
    look("x-forwarded-for", aws.INTERNET_CLIENT_IP);
    expect(ask(n, "/", agent).status).toBe(403);
    look("x-forwarded-for", `1.2.3.4, ${aws.INTERNET_CLIENT_IP}`);
    expect(ask(n, "/", { details: { headers: { "x-forwarded-for": "1.2.3.4" } } }).status).toBe(403);
    const set = n.go((t) => aws.createIpSet(t, { name: "edge", addresses: [aws.CLOUDFRONT.originFacingRange] }));
    n.go((t) => aws.saveWebAclRule(t, acl, { type: "own", name: "look", priority: 1, action: "block", statements: [{ type: "ip-set", ipSetId: set }] }, "look"));
    expect(ask(n).status).toBe(403);
  });

  it("puts the origin path in front, and passes on the origin's errors", () => {
    const n = build();
    n.go((t) => aws.setWebPaths(t, n.server, [{ path: "/v2/old", status: 404 }]));
    n.go((t) => aws.saveOrigin(t, n.cdn, aws.loadBalancerOrigin(n.balancer(), { path: "/v2" }), "app"));
    expect(ask(n, "/old")).toMatchObject({ status: 404, from: "origin", sent: { uri: "/v2/old" } });
    for (const path of ["v2", "/v2/", "/"]) expect(code(aws.saveOrigin(n.t, n.cdn, aws.loadBalancerOrigin(n.balancer(), { path }), "app")), path).toBe("InvalidRelativePath");
  });

  it("gives 504 when something blocks CloudFront or the load balancer is internal", () => {
    const n = build();
    n.go((t) => aws.deleteSecurityGroupRule(t, n.front, "inbound", n.open));
    expect(ask(n)).toMatchObject({ status: 504, from: "CloudFront" });
    const internal = build("internal");
    const a = ask(internal);
    expect(a).toMatchObject({ status: 504, from: "CloudFront" });
    expect(a.why).toContain("internal load balancer");
    expect(aws.distributionWarnings(internal.t, get(internal))[0]).toContain("internal load balancer");
  });

  it("gives 502 for a port nothing takes, HTTPS to an HTTP listener, and a deleted load balancer", () => {
    const n = build();
    const set = (more: Parameters<typeof aws.loadBalancerOrigin>[1]) => n.go((t) => aws.saveOrigin(t, n.cdn, aws.loadBalancerOrigin(n.balancer(), more), "app"));
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "tcp", from: 1, to: 65535, peer: { cidr: ALL } }));
    set({ httpPort: 8080 });
    expect(ask(n)).toMatchObject({ status: 502, from: "CloudFront" });
    set({ protocol: "https-only" });
    expect(ask(n).status).toBe(502);
    set({ protocol: "https-only", httpsPort: 80 });
    expect(ask(n).why).toContain("TLS handshake fails");
    set({ protocol: "match-viewer" });
    expect([ask(n, "/", { scheme: "http" }).status, ask(n).status]).toEqual([200, 502]);
    for (const httpPort of [81, 1023, 65536]) expect(code(aws.saveOrigin(n.t, n.cdn, aws.loadBalancerOrigin(n.balancer(), { httpPort }), "app")), String(httpPort)).toBe("InvalidArgument");
    n.go((t) => aws.deleteLoadBalancer(t, n.alb));
    expect(ask(n).why).toContain("NonS3OriginDnsError");
    expect(ask(n).status).toBe(502);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("can take requests from CloudFront only, by its managed prefix list", () => {
    const n = build();
    const direct = () => aws.requestToLoadBalancer(n.t, n.balancer(), { source: aws.INTERNET, port: 80, host: "shop", uri: "/" });
    expect(direct().answer!.status).toBe(200);
    n.go((t) => aws.deleteSecurityGroupRule(t, n.front, "inbound", n.open));
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { prefixListId: aws.CLOUDFRONT_LIST.id } }));
    expect(direct().answer).toBeUndefined();
    expect(direct().trace.steps.find((s) => s.verdict === "fail")!.kind).toBe("security-group");
    expect(ask(n).status).toBe(200);
    // Its weight of 55 leaves "room for only 5 additional rules in a security group", so it doesn't fit in twice.
    const add = (port: number) => aws.addSecurityGroupRule(n.t, n.front, "inbound", { protocol: "tcp", from: port, to: port, peer: { cidr: "192.0.2.1/32" } });
    expect(code(aws.addSecurityGroupRule(n.t, n.front, "inbound", { protocol: "tcp", from: 443, to: 443, peer: { prefixListId: aws.CLOUDFRONT_LIST.id } }))).toBe("RulesPerSecurityGroupLimitExceeded");
    for (const port of [1, 2, 3, 4, 5]) n.t = ok(add(port));
    expect(code(add(6))).toBe("RulesPerSecurityGroupLimitExceeded");
  });
});

describe("a bucket as the origin", () => {
  it("needs a signed request and a bucket policy", () => {
    expect(ask(withBucket(build()), "/images/logo.png")).toMatchObject({ status: 200, from: "origin", pathPattern: "/images/*" });
    const unsigned = ask(withBucket(build(), false), "/images/logo.png");
    expect(unsigned.status).toBe(403);
    expect(unsigned.why).toContain("origin access control");
    const n = withBucket(build(), true, false);
    expect(ask(n, "/images/logo.png").why).toContain("bucket policy");
    expect(aws.distributionWarnings(n.t, get(n)).join()).toContain("bucket policy");
  });

  it("says 403, not 404, for an object that isn't there, and 404 for a bucket that isn't", () => {
    const n = withBucket(build());
    expect(ask(n, "/images/Logo.png")).toMatchObject({ status: 403, from: "origin" });
    expect(code(aws.deleteBucket(n.t, "shop-assets"))).toBe("BucketNotEmpty");
    n.go((t) => aws.setBucketObjects(t, "shop-assets", []));
    n.go((t) => aws.deleteBucket(t, "shop-assets"));
    expect(ask(n, "/images/logo.png")).toMatchObject({ status: 404, from: "origin" });
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("returns the default root object for / only", () => {
    const n = build();
    const site = n.go((t) => aws.createDistribution(t, { origin: aws.bucketOrigin("shop-assets"), updateBucketPolicy: true }));
    const d = () => n.t.distributions.find((x) => x.id === site)!;
    const at = (uri: string) => aws.answerAtEdge(n.t, d(), { scheme: "https", uri });
    expect(d().defaultBehavior).toEqual({ originId: "shop-assets.s3.eu-west-2.amazonaws.com", viewerProtocol: "redirect-to-https", methods: "read" });
    expect(n.t.buckets[0].readableBy).toEqual([site]);
    expect(at("/").status).toBe(403);
    n.go((t) => aws.updateDistribution(t, site, { defaultRootObject: "index.html" }));
    expect(at("/")).toMatchObject({ status: 200, sent: { uri: "/index.html" } });
    expect(at("/images/").status).toBe(403);
    for (const root of ["/index.html", "a/index.html"]) expect(code(aws.updateDistribution(n.t, site, { defaultRootObject: root })), root).toBe("InvalidDefaultRootObject");
    // Which behavior counts when / and the root object match different ones isn't documented.
    n.go((t) => aws.saveBehavior(t, site, { ...d().defaultBehavior, pathPattern: "*.html" }));
    expect(at("/").status).toBeUndefined();
    expect(at("/index.html").status).toBe(200);
  });

  it("has keys within S3's limits, which aws s3 ls lists", () => {
    const n = build();
    expect(code(aws.setBucketObjects(n.t, "shop-assets", ["é".repeat(513)]))).toBe("KeyTooLongError");
    expect(code(aws.setBucketObjects(n.t, "shop-assets", ["a/../b"]))).toBe("InvalidArgument");
    expect(code(aws.setBucketObjects(n.t, "nope", []))).toBe("NoSuchBucket");
    const lines = aws.runAwsCommand(n.t, n.client, "aws s3 ls s3://shop-assets").lines;
    expect(lines[0]).toMatch(/^ +PRE images\/$/);
    expect(lines[1]).toMatch(/^ +index\.html$/);
  });
});

describe("making distributions", () => {
  it("refuses what the API refuses", () => {
    const n = withBucket(build());
    const origin = aws.loadBalancerOrigin(n.balancer());
    expect(code(aws.createDistribution(n.t, { origin: aws.bucketOrigin("not-there") }))).toBe("InvalidOrigin");
    expect(code(aws.createDistribution(n.t, { origin: { ...origin, domainName: "example.com" } }))).toBe("InvalidArgument");
    expect(code(aws.createDistribution(n.t, { origin, comment: "x".repeat(129) }))).toBe("InvalidArgument");
    expect(code(aws.saveOrigin(n.t, n.cdn, { ...origin, id: "app" }))).toBe("InvalidArgument");
    expect(code(aws.deleteOrigin(n.t, n.cdn, "files"))).toBe("InvalidArgument");
    expect(code(aws.setDefaultBehavior(n.t, n.cdn, { ...s3, originRequestPolicy: "AllViewer" }))).toBe("InvalidArgument");
    n.go((t) => aws.deleteBehavior(t, n.cdn, 0));
    expect(aws.distributionWarnings(n.t, get(n))).toEqual(["No behavior uses the origin files, so it never gets a request."]);
    n.go((t) => aws.deleteOrigin(t, n.cdn, "files"));
    expect(get(n).id).toMatch(/^E[A-Z0-9]{13}$/);
    expect(get(n).domainName).toMatch(/^d[a-z0-9]{13}\.cloudfront\.net$/);
    expect(aws.validate({ ...n.t, distributions: [{ ...get(n), origins: [] }] }).map((e) => e.code)).toEqual(["InvalidArgument"]);
  });

  it("can be tagged and searched", () => {
    const n = build();
    n.go((t) => aws.setTags(t, n.cdn, [{ key: "Name", value: "front door" }]));
    expect(awsSearch("front door", n.t).map((h) => h.type)).toEqual(["Distribution"]);
    expect(awsSearch(get(n).domainName, n.t)).toHaveLength(1);
  });

  it("old saves load without any", () => expect(aws.normaliseTopology({ vpcs: [] }).distributions).toEqual([]));
});

describe("from an instance", () => {
  it("the name resolves, and curl shows the answer or the redirect", () => {
    const n = withBucket(build());
    const run = (line: string) => aws.runAwsCommand(n.t, n.client, line);
    const name = get(n).domainName;
    expect(run(`nslookup ${name}`).lookup!.addresses).toEqual([aws.CLOUDFRONT.viewerIp]);
    expect(run(`curl https://${name}/`).lines[0]).toBe("Hello from web-1 (simulated web server)");
    const moved = run(`curl -v http://${name}/images/logo.png`).lines;
    expect(moved).toContain("< HTTP/1.1 301 Moved Permanently");
    expect(moved).toContain(`< Location: https://${name}/images/logo.png`);
    expect(run(`curl https://${name}/images/logo.png`).lines[0]).toBe("The object images/logo.png (simulated)");
    expect(run(`curl https://${name}:8443/`).lines[0]).toContain("port 80 for HTTP and 443 for HTTPS only");
    expect(run("curl --resolve other.example.com:443:198.51.100.161 https://other.example.com/").lines[0]).toContain("no distribution has the name");
    expect(aws.exampleCommands(n.t, n.t.instances.find((i) => i.id === n.client)!)).toContain(`curl -v https://${name}/`);
  });

  it("needs a way to the internet", () => {
    const n = build();
    n.go((t) => aws.deleteRoute(t, n.t.vpcs[0].mainRouteTableId, ALL));
    const r = aws.requestToDistribution(n.t, get(n), { source: n.client, scheme: "https", uri: "/" });
    expect(r.way!.trace.ok).toBe(false);
    expect(r.answer).toBeUndefined();
    expect(aws.requestToDistribution(build().t, get(n), { source: aws.INTERNET, scheme: "https", uri: "/" }).answer!.status).toBe(502);
  });
});

describe("export", () => {
  it("to CloudFormation", () => {
    const n = withBucket(build());
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "tcp", from: 443, to: 443, peer: { prefixListId: aws.CLOUDFRONT_LIST.id } }));
    n.go((t) => aws.updateDistribution(t, n.cdn, { defaultRootObject: "home", comment: "The shop" }));
    const text = aws.toCloudFormation(n.t);
    survives(n.t);
    const { Resources, Parameters } = yamlToJs(parseYaml(text)) as { Resources: Record<string, { Type: string; Properties: any }>; Parameters: Record<string, unknown> };
    const { DistributionConfig: c } = Resources.DistributionShop.Properties;
    expect(c).toMatchObject({ Comment: "The shop", DefaultRootObject: "home", DefaultCacheBehavior: { TargetOriginId: "app", ViewerProtocolPolicy: "allow-all", OriginRequestPolicyId: "216adef6-5c7f-47e4-b989-5492eafa07d3", CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" } });
    expect(c.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern)).toEqual(["/images/*"]);
    expect(c.Origins[0]).toMatchObject({ Id: "app", DomainName: { "Fn::GetAtt": ["LoadBalancerShop", "DNSName"] }, CustomOriginConfig: { OriginProtocolPolicy: "http-only" } });
    expect(c.Origins[1]).toMatchObject({ Id: "files", S3OriginConfig: { OriginAccessIdentity: "" }, OriginAccessControlId: { "Fn::GetAtt": ["DistributionShopAccessControl", "Id"] } });
    const policy = Object.values(Resources).find((r) => r.Type === "AWS::S3::BucketPolicy")!.Properties.PolicyDocument;
    expect(policy.Statement[0].Condition.StringEquals["AWS:SourceArn"]).toEqual({ "Fn::Sub": "arn:aws:cloudfront::${AWS::AccountId}:distribution/${DistributionShop}" });
    expect(Object.keys(Parameters)).toContain("CloudfrontPrefixListId");
    expect(text).toContain("Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing");
    expect(text).toContain("the 2 simulated objects of the bucket shop-assets");
  });

  it("to Terraform", () => {
    const n = withBucket(build());
    n.go((t) => aws.addSecurityGroupRule(t, n.front, "inbound", { protocol: "tcp", from: 443, to: 443, peer: { prefixListId: aws.CLOUDFRONT_LIST.id } }));
    const text = aws.toTerraform(n.t);
    expect(() => parseHcl(text)).not.toThrow();
    for (const s of ['resource "aws_cloudfront_distribution" "shop"', 'resource "aws_cloudfront_origin_access_control" "shop_2"', "ordered_cache_behavior {", "aws_lb.shop.dns_name", ".bucket_regional_domain_name", '"AWS:SourceArn": "${aws_cloudfront_distribution.shop.arn}"', "cloudfront_default_certificate = true", 'data "aws_ec2_managed_prefix_list" "cloudfront"']) expect(text).toContain(s);
  });

  it("keeps the name of an origin that's gone, and leaves deleted distributions out of a bucket policy", () => {
    const n = withBucket(build());
    const name = aws.loadBalancerDnsName(n.balancer());
    n.go((t) => aws.deleteLoadBalancer(t, n.alb));
    for (const text of [aws.toCloudFormation(n.t), aws.toTerraform(n.t)]) expect(text.split(name).length).toBe(3);
    n.go((t) => aws.setDistributionEnabled(t, n.cdn, false));
    n.go((t) => aws.deleteDistribution(t, n.cdn));
    for (const text of [aws.toCloudFormation(n.t), aws.toTerraform(n.t)]) { expect(text).toContain("1 distribution that was deleted"); expect(text).not.toMatch(/BucketPolicy|aws_s3_bucket_policy/); }
  });
});
