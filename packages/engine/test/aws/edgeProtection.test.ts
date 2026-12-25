import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";
const SECRET = { name: "X-Custom-Header", value: "random-value-1234567890" };
const DENIED: aws.ListenerAction = { type: "fixed-response", statusCode: "403", contentType: "text/plain", messageBody: "Access denied" };

/** A distribution ("shop") in front of an Application Load Balancer with one web server, and an instance ("client"). */
function build() {
  const b = { t: aws.emptyTopology(), go(f: (t: aws.AwsTopology) => aws.Result): string { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  const vpc = b.go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const subnets = ["a", "b"].map((z, n) => b.go((t) => aws.createSubnet(t, { vpcId: vpc, name: z, cidr: `10.0.${n}.0/24`, az: `eu-west-2${z}` })));
  const igw = b.go((t) => aws.createInternetGateway(t));
  b.go((t) => aws.attachInternetGateway(t, igw, vpc));
  b.go((t) => aws.createRoute(t, b.t.vpcs[0].mainRouteTableId, { destination: ALL, gatewayId: igw }));
  const web = b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "web" }));
  b.go((t) => aws.addSecurityGroupRule(t, web, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
  const run = (name: string) => b.go((t) => aws.runInstance(t, { name, subnetId: subnets[0], securityGroupIds: [web], associatePublicIp: true, listening: [{ protocol: "tcp", port: 80 }] }));
  const server = run("web-1"), client = run("client");
  const tg = b.go((t) => aws.createTargetGroup(t, { name: "web", vpcId: vpc, port: 80 }));
  b.go((t) => aws.registerTargets(t, tg, [{ id: server }]));
  const alb = b.go((t) => aws.createLoadBalancer(t, { name: "shop", scheme: "internet-facing", vpcId: vpc, subnetIds: subnets, securityGroupIds: [web], listener: { port: 80, targetGroupId: tg } }));
  const balancer = () => b.t.loadBalancers.find((l) => l.id === alb)!;
  const cdn = b.go((t) => aws.createDistribution(t, { name: "shop", origin: aws.loadBalancerOrigin(balancer(), { id: "app" }), behavior: { viewerProtocol: "redirect-to-https" } }));
  const edge = b.go((t) => aws.createWebAcl(t, { name: "edge", defaultAction: "allow", scope: "cloudfront" }));
  return Object.assign(b, { vpc, client, tg, alb, balancer, cdn, edge });
}
type Net = ReturnType<typeof build>;
const get = (n: Net) => n.t.distributions.find((d) => d.id === n.cdn)!;
const ask = (n: Net, uri = "/", more: Partial<aws.EdgeRequest> = {}) => aws.answerAtEdge(n.t, get(n), { scheme: "https", uri, ...more });
const straight = (n: Net, headers: Record<string, string> = {}) => aws.requestToLoadBalancer(n.t, n.balancer(), { source: aws.INTERNET, port: 80, host: "x.example.com", uri: "/", details: { headers } }).answer!;
const saveOrigin = (n: Net, customHeaders: aws.CustomHeader[], t = n.t) => aws.saveOrigin(t, n.cdn, aws.loadBalancerOrigin(n.balancer(), { customHeaders }), "app");
const rule = (n: Net, more: Partial<aws.ListenerRuleInput> = {}) => aws.saveListenerRule(n.t, n.alb, n.balancer().listeners[0].id, { priority: 1, hosts: [], paths: [], headers: [{ name: SECRET.name, values: [SECRET.value] }], action: { type: "forward", targetGroupId: n.tg }, ...more });
const block = (more: Partial<aws.WafOwnRule> = {}): aws.WafOwnRule => ({ type: "own", name: "block-admin", priority: 0, action: "block", statements: [{ type: "string", match: "STARTS_WITH", search: "/admin", component: { type: "uri-path" }, transformations: [] }], ...more });
/** restrict-access-to-load-balancer.html: the header, a rule that checks it, and 403 for everyone else. */
function locked(n = build()) {
  n.go(() => saveOrigin(n, [SECRET]));
  n.go(() => rule(n));
  n.go((t) => aws.setDefaultAction(t, n.alb, n.balancer().listeners[0].id, DENIED));
  return n;
}

describe("a web ACL for CloudFront", () => {
  it("blocks at the edge, before the redirect, the methods and the origin", () => {
    const n = build();
    n.go((t) => aws.saveWebAclRule(t, n.edge, block()));
    expect(ask(n, "/admin").status).toBe(200);
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn, n.edge));
    const a = ask(n, "/admin");
    expect(a).toMatchObject({ status: 403, from: "CloudFront", waf: { action: "block", by: { rule: "block-admin" } } });
    expect(a.backend).toBeUndefined();
    expect(a.sent).toBeUndefined();
    expect(ask(n, "/admin", { scheme: "http" }).status).toBe(403);
    expect(ask(n, "/", { scheme: "http" })).toMatchObject({ status: 301, waf: { action: "allow" } });
    expect(ask(n)).toMatchObject({ status: 200, from: "origin", waf: { action: "allow" } });
    expect(ask(n).backend!.answer!.waf).toBeUndefined();
    expect(aws.validate(n.t)).toEqual([]);
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn));
    expect(get(n)).not.toHaveProperty("webAclId");
    expect(ask(n, "/admin")).not.toHaveProperty("waf");
  });

  it("sees the viewer's address, while one on the load balancer sees CloudFront's", () => {
    const n = build();
    const viewer = "198.18.0.7";
    const edgeSet = n.go((t) => aws.createIpSet(t, { name: "bad", scope: "cloudfront", addresses: [`${viewer}/32`] }));
    const set = n.go((t) => aws.createIpSet(t, { name: "bad", addresses: [`${viewer}/32`] }));
    const regional = n.go((t) => aws.createWebAcl(t, { name: "edge", defaultAction: "allow", loadBalancerIds: [n.alb] }));
    n.go((t) => aws.saveWebAclRule(t, regional, block({ statements: [{ type: "ip-set", ipSetId: set }] })));
    expect(ask(n, "/", { clientIp: viewer })).toMatchObject({ status: 200, backend: { answer: { waf: { action: "allow" } } } });
    n.go((t) => aws.saveWebAclRule(t, n.edge, block({ statements: [{ type: "ip-set", ipSetId: edgeSet }] })));
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn, n.edge));
    expect(ask(n, "/", { clientIp: viewer }).status).toBe(403);
    expect(ask(n).status).toBe(200);
  });

  it("reads 16 KB of the body, a regional one 8 KB", () => {
    const n = build();
    const body = (kb: number) => ({ method: "POST", body: `${"a".repeat(kb * 1024)}NEEDLE` });
    const rule = block({ statements: [{ type: "string", match: "CONTAINS", search: "NEEDLE", component: { type: "body" }, transformations: [] }] });
    n.go((t) => aws.saveWebAclRule(t, n.edge, rule));
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn, n.edge));
    expect(ask(n, "/", { details: body(10) }).status).toBe(403);
    expect(ask(n, "/", { details: body(16) }).status).toBe(200);
    const regional = n.go((t) => aws.createWebAcl(t, { name: "lb", defaultAction: "allow", loadBalancerIds: [n.alb] }));
    n.go((t) => aws.saveWebAclRule(t, regional, rule));
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn));
    expect(ask(n, "/", { details: body(10) }).status).toBe(200);
    expect(ask(n, "/", { details: body(7) }).status).toBe(403);
  });

  it("can't be mixed up with a regional one", () => {
    const n = build();
    const regional = n.go((t) => aws.createWebAcl(t, { name: "lb", defaultAction: "allow" }));
    expect(n.t.webAcls.find((a) => a.id === regional)).not.toHaveProperty("scope");
    expect(code(aws.setDistributionWebAcl(n.t, n.cdn, regional))).toBe("InvalidWebACLId");
    expect(code(aws.setDistributionWebAcl(n.t, n.cdn, "nope"))).toBe("InvalidWebACLId");
    expect(code(aws.associateWebAcl(n.t, n.edge, n.alb))).toBe("WAFInvalidParameterException");
    const set = n.go((t) => aws.createIpSet(t, { name: "office", addresses: ["192.0.2.0/24"] }));
    const edgeSet = n.go((t) => aws.createIpSet(t, { name: "office", scope: "cloudfront", addresses: ["192.0.2.0/24"] }));
    const uses = (acl: string, ipSetId: string) => code(aws.saveWebAclRule(n.t, acl, block({ statements: [{ type: "ip-set", ipSetId }] })));
    expect([uses(n.edge, set), uses(regional, edgeSet)]).toEqual(["WAFInvalidParameterException", "WAFInvalidParameterException"]);
    expect([uses(n.edge, edgeSet), uses(regional, set)]).toEqual([undefined, undefined]);
    // Names are taken per scope, because the two are in different Regions.
    expect(code(aws.createWebAcl(n.t, { name: "edge", defaultAction: "allow" }))).toBeUndefined();
    expect(code(aws.createWebAcl(n.t, { name: "edge", defaultAction: "allow", scope: "cloudfront" }))).toBe("WAFDuplicateItemException");
    const wrong = { ...n.t, distributions: n.t.distributions.map((d) => ({ ...d, webAclId: regional })) };
    expect(aws.validate(wrong).map((p) => p.code)).toEqual(["InvalidWebACLId"]);
  });

  it("is replaced by another one, can be given on creation, and can't be deleted while it's in use", () => {
    const n = build();
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn, n.edge));
    expect(code(aws.deleteWebAcl(n.t, n.edge))).toBe("WAFAssociatedItemException");
    const other = n.go((t) => aws.createWebAcl(t, { name: "other", defaultAction: "block", scope: "cloudfront", distributionIds: [n.cdn] }));
    expect(aws.distributionsWithWebAcl(n.t, other).map((d) => d.id)).toEqual([n.cdn]);
    expect(code(aws.deleteWebAcl(n.t, n.edge))).toBeUndefined();
    expect(ask(n).waf!.by).toBeUndefined();
    expect(ask(n).status).toBe(403);
    n.go((t) => aws.setDistributionEnabled(t, n.cdn, false));
    n.go((t) => aws.deleteDistribution(t, n.cdn));
    expect(code(aws.deleteWebAcl(n.t, other))).toBeUndefined();
  });

  it("shows in the terminal", () => {
    const n = build();
    n.go((t) => aws.saveWebAclRule(t, n.edge, block()));
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn, n.edge));
    const lines = aws.runAwsCommand(n.t, n.client, `curl https://${get(n).domainName}/admin`).lines;
    expect(lines[0]).toBe("403 Forbidden");
    expect(lines.join(" ")).toContain("stopped at the edge");
  });
});

describe("custom headers", () => {
  it("keep everyone but CloudFront out, with a rule that checks one", () => {
    const n = build();
    expect(straight(n).status).toBe(200);
    locked(n);
    expect(ask(n)).toMatchObject({ status: 200, from: "origin" });
    expect(straight(n)).toMatchObject({ status: 403, body: "Access denied" });
    expect(straight(n, { "x-custom-header": "guess" }).status).toBe(403);
    // "The header name and the match evaluation are not case-sensitive".
    expect(straight(n, { "X-CUSTOM-header": SECRET.value.toUpperCase() }).status).toBe(200);
    const o = get(n).origins[0];
    const { given, missing } = aws.headerCheck(n.t, o)!;
    expect([given.status, missing.status]).toEqual([200, 403]);
    expect(aws.validate(n.t)).toEqual([]);
    const curl = (h: string) => aws.runAwsCommand(n.t, n.client, `curl ${h} http://${aws.loadBalancerDnsName(n.balancer())}/`).lines[0];
    expect(curl("")).toBe("Access denied");
    expect(curl(`-H "${SECRET.name}: ${SECRET.value}"`)).toContain("Hello from web-1");
  });

  it("take the place of the visitor's own header with that name", () => {
    const n = locked();
    expect(ask(n, "/", { details: { headers: { "x-custom-header": "forged" } } }).status).toBe(200);
  });

  it("can be checked by the load balancer's web ACL too", () => {
    const n = build();
    n.go(() => saveOrigin(n, [SECRET]));
    const acl = n.go((t) => aws.createWebAcl(t, { name: "lb", defaultAction: "block", loadBalancerIds: [n.alb] }));
    n.go((t) => aws.saveWebAclRule(t, acl, block({ name: "from-cloudfront", action: "allow", statements: [{ type: "string", match: "EXACTLY", search: SECRET.value, component: { type: "single-header", name: SECRET.name }, transformations: [] }] })));
    expect([ask(n).status, straight(n).status]).toEqual([200, 403]);
  });

  it("have names that CloudFront can add, and quotas", () => {
    const n = build();
    const tried = (...h: aws.CustomHeader[]) => code(saveOrigin(n, h));
    for (const name of ["Host", "cookie", "Via", "X-Real-Ip", "X-Amz-Test", "x-edge-a", "two words", "a:b", "a".repeat(257)]) expect(tried({ name, value: "1" }), name).toBe("InvalidArgument");
    expect(tried({ name: "a".repeat(256), value: "1" })).toBeUndefined();
    expect(tried({ name: "a", value: "b".repeat(1783) })).toBeUndefined();
    expect(tried({ name: "a", value: "b".repeat(1784) })).toBe("InvalidArgument");
    expect(tried({ name: "a", value: "" })).toBe("InvalidArgument");
    expect(tried(SECRET, { ...SECRET, name: "x-custom-HEADER" })).toBe("InvalidArgument");
    const many = (count: number, length = 1) => Array.from({ length: count }, (_, k) => ({ name: `h${String(k).padStart(3, "0")}`, value: "v".repeat(length) }));
    expect(tried(...many(30))).toBeUndefined();
    expect(tried(...many(31))).toBe("TooManyOriginCustomHeaders");
    expect(tried(...many(10, 1020))).toBeUndefined();
    expect(tried(...many(10, 1021))).toBe("InvalidArgument");
    n.go(() => saveOrigin(n, [{ name: " ", value: "" }]));
    expect(get(n).origins[0]).not.toHaveProperty("customHeaders");
  });
});

describe("HTTP header conditions", () => {
  it("are checked", () => {
    const n = build();
    const tried = (...headers: aws.HeaderCondition[]) => code(rule(n, { headers }));
    for (const name of ["", "Host", "User Agent", "a".repeat(41)]) expect(tried({ name, values: ["x"] }), name).toBe("ValidationError");
    expect(tried({ name: "a".repeat(40), values: ["x".repeat(128)] })).toBeUndefined();
    expect(tried({ name: "a", values: ["x".repeat(129)] })).toBe("ValidationError");
    expect(tried({ name: "a", values: [] })).toBe("ValidationError");
    expect(tried({ name: "a", values: ["1", "2", "3", "4"] })).toBe("ValidationError");
    expect(tried({ name: "a", values: ["1", "2", "3"] }, { name: "b", values: ["1", "2"] })).toBeUndefined();
    expect(tried({ name: "a", values: ["1", "2", "3"] }, { name: "b", values: ["1", "2", "3"] })).toBe("ValidationError");
    expect(tried({ name: "a", values: ["*******"] })).toBe("ValidationError");
    expect(tried()).toBe("ValidationError");
    n.go(() => rule(n, { headers: [], paths: ["/x"] }));
    expect(n.balancer().listeners[0].rules[0]).not.toHaveProperty("headers");
  });

  it("match one of their values, and all of them have to (the documented example)", () => {
    const n = build();
    const first = (headers: aws.HeaderCondition[], sent: Record<string, string>) => !!aws.matchListenerRule({ ...n.balancer().listeners[0], rules: [{ id: "a", priority: 1, hosts: [], paths: [], headers, action: DENIED }] }, "x.com", "/", sent);
    const agent = [{ name: "User-Agent", values: ["*Chrome*", "*Safari*"] }];
    expect(first(agent, { "user-agent": "Mozilla/5.0 safari/1" })).toBe(true);
    expect(first(agent, { "user-agent": "curl/8" })).toBe(false);
    expect(first(agent, {})).toBe(false);
    expect(first([...agent, { name: "X-A", values: ["?"] }], { "user-agent": "Chrome", "x-a": "1" })).toBe(true);
    expect(first([...agent, { name: "X-A", values: ["?"] }], { "user-agent": "Chrome", "x-a": "12" })).toBe(false);
  });
});

describe("export", () => {
  const all = () => {
    const n = locked();
    const set = n.go((t) => aws.createIpSet(t, { name: "bad", scope: "cloudfront", addresses: ["192.0.2.0/24"] }));
    n.go((t) => aws.createWebAcl(t, { name: "lb", defaultAction: "allow", loadBalancerIds: [n.alb] }));
    n.go((t) => aws.saveWebAclRule(t, n.edge, block({ statements: [{ type: "ip-set", ipSetId: set }] })));
    n.go((t) => aws.setDistributionWebAcl(t, n.cdn, n.edge));
    return n;
  };
  type Doc = { Parameters?: Record<string, unknown>; Resources: Record<string, { Type: string; Properties: any }>; Outputs?: Record<string, { Value: unknown }> };
  const read = (text: string) => yamlToJs(parseYaml(text)) as unknown as Doc;

  it("to two CloudFormation templates, because a stack is in one Region", () => {
    const { t } = all();
    const main = read(aws.toCloudFormation(t)), edge = read(aws.toCloudFormationEdge(t));
    survives(t);
    expect(Object.values(main.Resources).filter((r) => r.Type.startsWith("AWS::WAFv2::W")).map((r) => r.Properties.Scope ?? r.Type)).toEqual(["REGIONAL", "AWS::WAFv2::WebACLAssociation"]);
    const { DistributionConfig: c } = main.Resources.DistributionShop.Properties;
    expect(c.WebACLId).toEqual({ Ref: "WebAclEdgeArn" });
    expect(Object.keys(main.Parameters!)).toContain("WebAclEdgeArn");
    expect(c.Origins[0].OriginCustomHeaders).toEqual([{ HeaderName: SECRET.name, HeaderValue: SECRET.value }]);
    expect(Object.values(main.Resources).find((r) => r.Type.endsWith("ListenerRule"))!.Properties.Conditions).toEqual([{ Field: "http-header", HttpHeaderConfig: { HttpHeaderName: SECRET.name, Values: [SECRET.value] } }]);
    expect(Object.values(edge.Resources).map((r) => [r.Type, r.Properties.Scope])).toEqual([["AWS::WAFv2::IPSet", "CLOUDFRONT"], ["AWS::WAFv2::WebACL", "CLOUDFRONT"]]);
    expect(edge.Outputs!.WebAclEdgeArn.Value).toEqual({ "Fn::GetAtt": ["WebAclEdge", "Arn"] });
    expect(aws.toCloudFormation(t)).toContain("--parameter-overrides WebAclEdgeArn=");
    expect(aws.toCloudFormationEdge(aws.emptyTopology())).toBe("");
  });

  it("to Terraform, with a Region for what's in us-east-1", () => {
    const text = aws.toTerraform(all().t);
    expect(() => parseHcl(text)).not.toThrow();
    for (const s of [/region += "us-east-1"\n +scope += "CLOUDFRONT"/, /web_acl_id += aws_wafv2_web_acl\.edge\.arn/, /custom_header \{\n +name += "X-Custom-Header"/, /http_header \{\n +http_header_name += "X-Custom-Header"/, /scope += "REGIONAL"/]) expect(text).toMatch(s);
    expect(text.match(/us-east-1/g)).toHaveLength(2);
  });

  if (process.env.EXPORT_DIR) it("written for cfn-lint", () => {
    const { t } = all();
    writeFileSync(`${process.env.EXPORT_DIR}/edge-main.yaml`, aws.toCloudFormation(t));
    writeFileSync(`${process.env.EXPORT_DIR}/us-east-1.yaml`, aws.toCloudFormationEdge(t));
    writeFileSync(`${process.env.EXPORT_DIR}/edge.tf`, aws.toTerraform(t));
  });
});
