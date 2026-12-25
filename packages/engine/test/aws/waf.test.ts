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
/** Our YAML reader gives numbers and booleans as text. */
const asRead = (v: unknown): unknown => (Array.isArray(v) ? v.map(asRead) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asRead(x)])) : String(v));
const INVALID = "WAFInvalidParameterException";

/** An Application Load Balancer ("shop") with one web server, an instance "client" with a public address of its own, and a web ACL ("guard") that's associated. */
function build() {
  const b = { t: aws.emptyTopology(), go(f: (t: aws.AwsTopology) => aws.Result): string { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  const vpc = b.go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const subnets = ["a", "b"].map((z, n) => b.go((t) => aws.createSubnet(t, { vpcId: vpc, name: z, cidr: `10.0.${n}.0/24`, az: `eu-west-2${z}` })));
  const igw = b.go((t) => aws.createInternetGateway(t));
  b.go((t) => aws.attachInternetGateway(t, igw, vpc));
  b.go((t) => aws.createRoute(t, b.t.vpcs[0].mainRouteTableId, { destination: ALL, gatewayId: igw }));
  const group = b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "web", description: "web" }));
  b.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
  const run = (name: string) => b.go((t) => aws.runInstance(t, { name, subnetId: subnets[0], securityGroupIds: [group], associatePublicIp: true, listening: [{ protocol: "tcp", port: 80 }] }));
  const web = run("web"), client = run("client");
  const tg = b.go((t) => aws.createTargetGroup(t, { name: "web", vpcId: vpc, port: 80 }));
  b.go((t) => aws.registerTargets(t, tg, [{ id: web }]));
  const alb = b.go((t) => aws.createLoadBalancer(t, { name: "shop", vpcId: vpc, subnetIds: subnets, securityGroupIds: [group], listener: { port: 80, targetGroupId: tg } }));
  const acl = b.go((t) => aws.createWebAcl(t, { name: "guard", defaultAction: "allow", loadBalancerIds: [alb] }));
  return Object.assign(b, { vpc, subnets, group, web, client, tg, alb, acl });
}
type Net = ReturnType<typeof build>;
const rule = (n: Net, r: aws.WafRule, name?: string) => n.go((t) => aws.saveWebAclRule(t, n.acl, r, name));
const own = (name: string, priority: number, action: aws.WafAction, ...statements: aws.WafStatement[]): aws.WafRule => ({ type: "own", name, priority, action, statements });
const string = (component: aws.WafComponent, match: aws.WafStringMatch, search: string, more: { transformations?: aws.WafTransformation[]; negated?: boolean } = {}): aws.WafStatement => ({ type: "string", component, match, search, transformations: [], ...more });
const path = (search: string, match: aws.WafStringMatch = "STARTS_WITH") => string({ type: "uri-path" }, match, search);
/** A browser on the internet. */
const ask = (n: Net, uri = "/", details?: aws.BalancerRequest["details"]) => {
  const l = n.t.loadBalancers.find((x) => x.id === n.alb)!;
  return aws.requestToLoadBalancer(n.t, l, { source: aws.INTERNET, port: 80, host: "shop.example.com", uri, details }).answer!;
};
const get = (n: Net) => n.t.webAcls.find((a) => a.id === n.acl)!;
const CRS = "AWSManagedRulesCommonRuleSet", SQLI = "AWSManagedRulesSQLiRuleSet";
const ATTACK = "/search?q=%27%20OR%20%271%27=%271";

describe("the order of a web ACL's rules", () => {
  it("without a rule, the default action decides", () => {
    const n = build();
    expect(ask(n)).toMatchObject({ status: 200, from: "target", waf: { action: "allow", counted: [] } });
    n.go((t) => aws.setWebAclDefaultAction(t, n.acl, "block"));
    const a = ask(n);
    expect(a).toMatchObject({ status: 403, from: "load balancer", body: "403 Forbidden", waf: { action: "block" } });
    expect(a.waf!.by).toBeUndefined();
    expect(a.backend).toBeUndefined();
    expect(a.why).toContain("the default action is Block");
  });

  it("goes from the lowest priority up, and Allow and Block both end it", () => {
    const n = build();
    rule(n, own("block-admin", 10, "block", path("/admin")));
    expect(ask(n, "/admin")).toMatchObject({ status: 403, waf: { by: { rule: "block-admin" } } });
    rule(n, own("allow-all", 5, "allow", path("/")));
    expect(ask(n, "/admin")).toMatchObject({ status: 200, waf: { by: { rule: "allow-all" } } });
    rule(n, own("allow-all", 11, "allow", path("/")), "allow-all");
    expect(get(n).rules.map((r) => r.name)).toEqual(["block-admin", "allow-all"]);
    expect(ask(n, "/admin").status).toBe(403);
  });

  it("Count notes the match and goes on, down to the default action", () => {
    const n = build();
    rule(n, own("count-admin", 1, "count", path("/admin")));
    expect(ask(n, "/admin")).toMatchObject({ status: 200, waf: { action: "allow", counted: [{ rule: "count-admin" }] } });
    rule(n, own("block-admin", 2, "block", path("/admin")));
    const a = ask(n, "/admin");
    expect(a).toMatchObject({ status: 403, waf: { by: { rule: "block-admin" }, counted: [{ rule: "count-admin" }] } });
    expect(a.why).toContain("Counted on the way: count-admin");
  });

  it("a request that isn't inspected keeps the answer it had", () => {
    const n = build();
    n.go((t) => aws.disassociateWebAcl(t, n.alb));
    const a = ask(n, ATTACK);
    expect(a.status).toBe(200);
    expect(a).not.toHaveProperty("waf");
    expect(n.t.loadBalancers[0]).not.toHaveProperty("webAclId");
  });

  it("goes before the listener's rules, also for a fixed response", () => {
    const n = build();
    const l = n.t.loadBalancers[0];
    n.go((t) => aws.saveListenerRule(t, l.id, l.listeners[0].id, { priority: 1, hosts: [], paths: ["/old"], action: { type: "fixed-response", statusCode: "410", contentType: "text/plain", messageBody: "" } }));
    expect(ask(n, "/old").status).toBe(410);
    rule(n, own("block-old", 1, "block", path("/old")));
    expect(ask(n, "/old").status).toBe(403);
  });
});

describe("statements", () => {
  const matches = (s: aws.WafStatement, uri: string, details: Partial<Parameters<typeof aws.browserRequest>[2]> = {}) => aws.statementMatches(aws.emptyTopology(), s, aws.browserRequest("shop.example.com", uri, details), "198.51.100.10");

  it("an IP set matches the client's own address, also after an edit of the set", () => {
    const n = build();
    const set = n.go((t) => aws.createIpSet(t, { name: "office", addresses: ["198.51.100.0/24"] }));
    rule(n, own("block-office", 1, "block", { type: "ip-set", ipSetId: set }));
    expect(ask(n).status).toBe(403);
    // The instance comes from its own public address.
    const curl = () => aws.runAwsCommand(n.t, n.client, `curl http://${aws.loadBalancerDnsName(n.t.loadBalancers[0])}/`).http!.status;
    expect(curl()).toBe(200);
    const publicIp = aws.publicIpOf(n.t, n.t.instances.find((i) => i.id === n.client)!)!;
    n.go((t) => aws.setIpSetAddresses(t, set, [`${publicIp}/32`]));
    expect([curl(), ask(n).status]).toEqual([403, 200]);
    n.go((t) => aws.setIpSetAddresses(t, set, []));
    expect([curl(), ask(n).status]).toEqual([200, 200]);
  });

  it("the five kinds of string match, all case-sensitive", () => {
    const at = (match: aws.WafStringMatch, search: string, uri: string) => matches(path(search, match), uri);
    expect([at("EXACTLY", "/a", "/a"), at("EXACTLY", "/a", "/ab"), at("EXACTLY", "/a", "/A")]).toEqual([true, false, false]);
    expect([at("STARTS_WITH", "/a", "/ab"), at("ENDS_WITH", "b", "/ab"), at("CONTAINS", "ab", "/xaby")]).toEqual([true, true, true]);
    // The documentation's own examples: `;BadBot`, `BadBot;` and `-BadBot;`.
    const agent = (v: string) => matches(string({ type: "single-header", name: "User-Agent" }, "CONTAINS_WORD", "BadBot"), "/", { headers: { "user-agent": v } });
    expect(["BadBot", ";BadBot", "BadBot;", "-BadBot;", "BadBots", "_BadBot"].map(agent)).toEqual([true, true, true, true, false, false]);
  });

  it("a text transformation changes the text before the match, not the string to match", () => {
    const lower = (search: string) => string({ type: "uri-path" }, "STARTS_WITH", search, { transformations: ["LOWERCASE"] });
    expect([matches(lower("/admin"), "/ADMIN"), matches(lower("/ADMIN"), "/ADMIN")]).toEqual([true, false]);
    // As received, without one: https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-fields-list.html
    expect([matches(path("/admin"), "/%61dmin"), matches(string({ type: "uri-path" }, "STARTS_WITH", "/admin", { transformations: ["URL_DECODE"] }), "/%61dmin")]).toEqual([false, true]);
    // In the order given: %41 is an A only once it's decoded.
    const both = (...transformations: aws.WafTransformation[]) => matches(string({ type: "uri-path" }, "EXACTLY", "/a", { transformations }), "/%41");
    expect([both("URL_DECODE", "LOWERCASE"), both("LOWERCASE", "URL_DECODE")]).toEqual([true, false]);
    expect(matches(string({ type: "body" }, "EXACTLY", "a b", { transformations: ["COMPRESS_WHITE_SPACE"] }), "/", { body: "a\t\n  b" })).toBe(true);
  });

  it("each part of the request, and no match when the part isn't there", () => {
    const has = (component: aws.WafComponent, search: string, uri: string, details = {}) => matches(string(component, "EXACTLY", search), uri, details);
    expect([has({ type: "uri-path" }, "/a", "/a?b=c"), has({ type: "query-string" }, "b=c", "/a?b=c"), has({ type: "method" }, "POST", "/", { method: "POST" })]).toEqual([true, true, true]);
    // Not case-sensitive, and any of the values will do.
    expect(has({ type: "single-query-argument", name: "UserName" }, "bob", "/?username=ann&USERNAME=bob")).toBe(true);
    expect(has({ type: "all-query-arguments" }, "c", "/?a=b&x=c")).toBe(true);
    expect(has({ type: "single-header", name: " X-Key " }, "1", "/", { headers: { "x-key": "1" } })).toBe(true);
    for (const component of [{ type: "query-string" }, { type: "body" }, { type: "all-query-arguments" }, { type: "single-header", name: "x-key" }, { type: "single-query-argument", name: "q" }] as aws.WafComponent[]) {
      const s = string(component, "CONTAINS", "a");
      expect(matches(s, "/"), component.type).toBe(false);
      expect(matches({ ...s, negated: true }, "/"), `not ${component.type}`).toBe(true);
    }
  });

  it("the body is inspected up to 8 KB", () => {
    const s = string({ type: "body" }, "ENDS_WITH", "x");
    expect(matches(s, "/", { body: `${"a".repeat(8191)}x` })).toBe(true);
    expect(matches(s, "/", { body: `${"a".repeat(8192)}x` })).toBe(false);
  });

  it("several statements all have to match, and a negated one mustn't", () => {
    const n = build();
    const set = n.go((t) => aws.createIpSet(t, { name: "office", addresses: ["203.0.113.0/24"] }));
    rule(n, own("admin-from-office", 1, "block", path("/admin"), { type: "ip-set", ipSetId: set, negated: true }));
    expect([ask(n, "/admin").status, ask(n, "/").status]).toEqual([403, 200]);
    n.go((t) => aws.setIpSetAddresses(t, set, ["198.51.100.10/32"]));
    expect(ask(n, "/admin").status).toBe(200);
  });

  it("SQL injection and cross-site scripting need URL decoding when the request is encoded", () => {
    const s = (type: "sql-injection" | "cross-site-scripting", transformations: aws.WafTransformation[]): aws.WafStatement => ({ type, component: { type: "all-query-arguments" }, transformations });
    expect([matches(s("sql-injection", []), ATTACK), matches(s("sql-injection", ["URL_DECODE"]), ATTACK)]).toEqual([false, true]);
    expect([matches(s("cross-site-scripting", ["URL_DECODE"]), "/?q=%3Cscript%3Ealert(1)"), matches(s("cross-site-scripting", ["URL_DECODE"]), "/?q=shoes")]).toEqual([true, false]);
  });
});

describe("managed rule groups", () => {
  const withGroups = (more: Partial<aws.WafManagedRule> = {}) => { const n = build(); rule(n, aws.newManagedRule(CRS, 1)); rule(n, aws.newManagedRule(SQLI, 2, more)); return n; };

  it("block the documented examples, and let ordinary requests through", () => {
    const n = withGroups();
    const by = (uri: string, details?: aws.BalancerRequest["details"]) => ask(n, uri, details).waf!.by?.inGroup;
    expect(by("/shoes?size=42&colour=light+blue")).toBeUndefined();
    expect(by("/", { headers: { "user-agent": "" } })).toBe("NoUserAgent_HEADER");
    expect(by("/", { headers: { "user-agent": "nessus" } })).toBe("UserAgent_BadBots_HEADER");
    expect(by("/?file=../../etc/passwd")).toBe("GenericLFI_QUERYARGUMENTS");
    expect(by("/logs/app.log")).toBe("RestrictedExtensions_URIPATH");
    expect(by("/?next=http://192.0.2.1/x")).toBe("GenericRFI_QUERYARGUMENTS");
    expect(by('/?q=<script>alert("hello")</script>')).toBe("CrossSiteScripting_QUERYARGUMENTS");
    expect(by(ATTACK)).toBe("SQLi_QUERYARGUMENTS");
    expect(by("/login", { method: "POST", body: "user=%27+OR+1%3D1" })).toBe("SQLi_BODY");
  });

  it("size limits are the documented ones: over 2,048, 8,192 and 1,024 bytes", () => {
    const n = withGroups();
    const status = (uri: string, body?: string) => ask(n, uri, body ? { method: "POST", body } : undefined).status;
    expect([status(`/?${"a".repeat(2048)}`), status(`/?${"a".repeat(2049)}`)]).toEqual([200, 403]);
    expect([status(`/${"a".repeat(1023)}`), status(`/${"a".repeat(1024)}`)]).toEqual([200, 403]);
    expect([status("/", "a".repeat(8192)), status("/", "a".repeat(8193))]).toEqual([200, 403]);
  });

  it("a rule's action can be overridden to Count, which leaves the others alone", () => {
    const n = withGroups({ ruleActions: { SQLi_QUERYARGUMENTS: "count" } });
    expect(ask(n, ATTACK)).toMatchObject({ status: 200, waf: { counted: [{ rule: `AWS-${SQLI}`, inGroup: "SQLi_QUERYARGUMENTS" }] } });
    expect(ask(n, ATTACK, { headers: { cookie: "id=' OR '1'='1" } })).toMatchObject({ status: 403, waf: { by: { inGroup: "SQLi_COOKIE" } } });
  });

  it("the whole group overridden to Count stops at its first match, and the web ACL goes on", () => {
    const n = withGroups({ overrideToCount: true });
    rule(n, own("block-search", 3, "block", path("/search")));
    const a = ask(n, ATTACK, { headers: { cookie: "id=' OR '1'='1" } });
    expect(a).toMatchObject({ status: 403, waf: { by: { rule: "block-search" } } });
    expect(a.waf!.counted).toEqual([{ rule: `AWS-${SQLI}`, inGroup: "SQLi_QUERYARGUMENTS" }]);
  });

  it("every simulated rule belongs to one group", () => {
    const names = Object.values(aws.MANAGED_RULE_GROUPS).flatMap((g) => g.rules.map((r) => r.name));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("curl", () => {
  it("shows the 403 and says which rule it was, with its headers and body inspected", () => {
    const n = build();
    rule(n, aws.newManagedRule(CRS, 1));
    const url = `http://${aws.loadBalancerDnsName(n.t.loadBalancers[0])}`;
    const run = (line: string) => aws.runAwsCommand(n.t, n.client, line);
    const bad = run(`curl -v -A nmap ${url}/`);
    expect(bad.http).toEqual({ loadBalancerId: n.alb, status: 403 });
    expect(bad.lines.join("\n")).toMatch(/< HTTP\/1\.1 403 Forbidden[\s\S]*UserAgent_BadBots_HEADER/);
    expect(run(`curl -A "" ${url}/`).lines.join("\n")).toContain("NoUserAgent_HEADER");
    expect(run(`curl -d "q=<script>alert(1)</script>" ${url}/`).http!.status).toBe(403);
    expect(run(`curl ${url}/`).lines.join("\n")).toMatch(/Hello from web[\s\S]*the default action is Allow/);
  });
});

describe("capacity", () => {
  it("counts the documented WCUs", () => {
    const w = (s: aws.WafStatement) => aws.statementWcus(s);
    expect([w({ type: "ip-set", ipSetId: "x" }), w(path("/a")), w(path("/a", "EXACTLY")), w(path("/a", "CONTAINS")), w(path("a", "CONTAINS_WORD"))]).toEqual([1, 2, 2, 10, 10]);
    expect(w({ type: "sql-injection", component: { type: "all-query-arguments" }, transformations: ["URL_DECODE"] })).toBe(40);
    expect(w({ type: "cross-site-scripting", component: { type: "body" }, transformations: ["URL_DECODE", "LOWERCASE"] })).toBe(60);
    expect([aws.ruleWcus(aws.newManagedRule(CRS, 1)), aws.ruleWcus(aws.newManagedRule(SQLI, 1))]).toEqual([700, 200]);
  });

  it("a web ACL holds 5,000", () => {
    const n = build();
    for (let k = 0; k < 7; k++) rule(n, aws.newManagedRule(CRS, k, { name: `crs-${k}` }));
    expect(aws.webAclWcus(get(n))).toBe(4900);
    expect(code(aws.saveWebAclRule(n.t, n.acl, aws.newManagedRule(CRS, 8)))).toBe("WAFLimitsExceededException");
    expect(aws.saveWebAclRule(n.t, n.acl, own("small", 8, "count", path("/a"))).error).toBeUndefined();
  });
});

describe("making, changing and deleting", () => {
  it("refuses names, addresses and rules AWS WAF doesn't take", () => {
    const n = build();
    const acl = (name: string) => code(aws.createWebAcl(n.t, { name, defaultAction: "allow" }));
    expect([acl(""), acl("two words"), acl("a".repeat(129)), acl("guard"), acl("Guard_2")]).toEqual([INVALID, INVALID, INVALID, "WAFDuplicateItemException", undefined]);
    const set = (...addresses: string[]) => code(aws.createIpSet(n.t, { name: "s", addresses }));
    expect([set(), set("192.0.2.44/32", "192.0.2.0/24"), set("192.0.2.44"), set("0.0.0.0/0"), set("300.0.0.0/8"), set("10.0.0.0/33"), set("2620:0:2d0:200::/64")]).toEqual([undefined, undefined, INVALID, INVALID, INVALID, INVALID, INVALID]);
    rule(n, own("one", 1, "block", path("/a")));
    const save = (r: aws.WafRule) => code(aws.saveWebAclRule(n.t, n.acl, r));
    expect(save(own("two", 1, "block", path("/a")))).toBe(INVALID);
    expect(save(own("one", 2, "block", path("/a")))).toBe(INVALID);
    expect(save(own("two", -1, "block", path("/a")))).toBe(INVALID);
    expect(save(own("two", 0, "block"))).toBe(INVALID);
    expect(save(own("two", 0, "block", path("")))).toBe(INVALID);
    expect(save(own("two", 0, "block", path("not a word", "CONTAINS_WORD")))).toBe(INVALID);
    expect([200, 201].map((k) => save(own("two", 0, "block", path("a".repeat(k)))))).toEqual([undefined, "WAFLimitsExceededException"]);
    expect([30, 31].map((k) => save(own("two", 0, "block", string({ type: "single-query-argument", name: "a".repeat(k) }, "EXACTLY", "x"))))).toEqual([undefined, INVALID]);
    expect(save(own("two", 0, "block", { type: "ip-set", ipSetId: "gone" }))).toBe("WAFNonexistentItemException");
    expect(save(aws.newManagedRule(CRS, 2, { ruleActions: { Nope: "count" } }))).toBe(INVALID);
  });

  it("a load balancer has one web ACL at most, and a web ACL can have several load balancers", () => {
    const n = build();
    const second = n.go((t) => aws.createWebAcl(t, { name: "second", defaultAction: "block" }));
    expect(aws.associateWebAcl(n.t, second, n.alb).error?.message).toContain("Disassociate");
    const other = n.go((t) => aws.createLoadBalancer(t, { name: "other", vpcId: n.vpc, subnetIds: n.subnets, securityGroupIds: [n.group] }));
    n.go((t) => aws.associateWebAcl(t, n.acl, other));
    expect(aws.balancersWithWebAcl(n.t, n.acl).map((l) => l.name)).toEqual(["shop", "other"]);
    const nlb = n.go((t) => aws.createLoadBalancer(t, { type: "network", name: "net", vpcId: n.vpc, subnetIds: n.subnets }));
    expect(code(aws.associateWebAcl(n.t, n.acl, nlb))).toBe(INVALID);
    expect(aws.validate(n.t)).toEqual([]);
    expect(aws.validate({ ...n.t, loadBalancers: n.t.loadBalancers.map((l) => ({ ...l, webAclId: "gone" })) }).map((e) => e.code)).toContain("WAFNonexistentItemException");
  });

  it("what's in use can't be deleted", () => {
    const n = build();
    const set = n.go((t) => aws.createIpSet(t, { name: "office", addresses: [] }));
    rule(n, own("one", 1, "block", { type: "ip-set", ipSetId: set }));
    expect([code(aws.deleteIpSet(n.t, set)), code(aws.deleteWebAcl(n.t, n.acl))]).toEqual(["WAFAssociatedItemException", "WAFAssociatedItemException"]);
    n.go((t) => aws.deleteWebAclRule(t, n.acl, "one"));
    n.go((t) => aws.deleteIpSet(t, set));
    // The association goes with the load balancer.
    n.go((t) => aws.deleteLoadBalancer(t, n.alb));
    n.go((t) => aws.deleteWebAcl(t, n.acl));
    expect([n.t.webAcls, n.t.ipSets]).toEqual([[], []]);
  });

  it("old saves get empty lists, tags can be set, and the search finds both", () => {
    const n = build();
    const { webAcls: _w, ipSets: _i, ...old } = n.t;
    expect(aws.normaliseTopology(old)).toMatchObject({ webAcls: [], ipSets: [] });
    n.go((t) => aws.createIpSet(t, { name: "office", addresses: ["192.0.2.0/24"] }));
    n.t = ok(aws.setTags(n.t, n.acl, [{ key: "Team", value: "web" }]));
    expect(get(n).tags).toEqual([{ key: "Team", value: "web" }]);
    expect(awsSearch("guard", n.t).map((h) => h.type)).toEqual(["Web ACL"]);
    expect(awsSearch("192.0.2", n.t).map((h) => h.type)).toEqual(["IP set"]);
  });
});

describe("export", () => {
  function net() {
    const n = build();
    const set = n.go((t) => aws.createIpSet(t, { name: "office", addresses: ["192.0.2.0/24"] }));
    n.go((t) => aws.createIpSet(t, { name: "nobody", addresses: [] }));
    rule(n, own("admin", 0, "block", { ...path("/admin"), negated: false }, { type: "ip-set", ipSetId: set, negated: true }));
    rule(n, own("Default_Action", 1, "count", { type: "sql-injection", component: { type: "single-header", name: "X-Query" }, transformations: ["URL_DECODE", "LOWERCASE"] }));
    rule(n, aws.newManagedRule(CRS, 2, { ruleActions: { SizeRestrictions_BODY: "count" } }));
    rule(n, aws.newManagedRule(SQLI, 3, { overrideToCount: true }));
    return n;
  }

  it("to CloudFormation", () => {
    const { Resources: r } = yamlToJs(parseYaml(aws.toCloudFormation(net().t))) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
    survives(net().t);
    const of = (type: string) => Object.values(r).filter((x) => x.Type === `AWS::WAFv2::${type}`).map((x) => x.Properties);
    expect(of("IPSet")).toEqual([{ Name: "office", Scope: "REGIONAL", IPAddressVersion: "IPV4", Addresses: ["192.0.2.0/24"] }, { Name: "nobody", Scope: "REGIONAL", IPAddressVersion: "IPV4", Addresses: [] }]);
    const seen = (MetricName: string) => ({ CloudWatchMetricsEnabled: true, MetricName, SampledRequestsEnabled: true });
    expect(of("WebACL")).toEqual(asRead([{ Name: "guard", Scope: "REGIONAL", DefaultAction: { Allow: {} }, VisibilityConfig: seen("guard"), Rules: [
      { Name: "admin", Priority: 0, Action: { Block: {} }, VisibilityConfig: seen("admin"), Statement: { AndStatement: { Statements: [
        { ByteMatchStatement: { FieldToMatch: { UriPath: {} }, TextTransformations: [{ Priority: 0, Type: "NONE" }], PositionalConstraint: "STARTS_WITH", SearchString: "/admin" } },
        { NotStatement: { Statement: { IPSetReferenceStatement: { Arn: { "Fn::GetAtt": ["IpSetOffice", "Arn"] } } } } },
      ] } } },
      { Name: "Default_Action", Priority: 1, Action: { Count: {} }, VisibilityConfig: seen("Default_Action-metric"), Statement: { SqliMatchStatement: { FieldToMatch: { SingleHeader: { Name: "X-Query" } }, TextTransformations: [{ Priority: 0, Type: "URL_DECODE" }, { Priority: 1, Type: "LOWERCASE" }], SensitivityLevel: "LOW" } } },
      { Name: `AWS-${CRS}`, Priority: 2, OverrideAction: { None: {} }, VisibilityConfig: seen(`AWS-${CRS}`), Statement: { ManagedRuleGroupStatement: { VendorName: "AWS", Name: CRS, RuleActionOverrides: [{ Name: "SizeRestrictions_BODY", ActionToUse: { Count: {} } }] } } },
      { Name: `AWS-${SQLI}`, Priority: 3, OverrideAction: { Count: {} }, VisibilityConfig: seen(`AWS-${SQLI}`), Statement: { ManagedRuleGroupStatement: { VendorName: "AWS", Name: SQLI } } },
    ] }]));
    expect(of("WebACLAssociation")).toEqual([{ ResourceArn: { Ref: "LoadBalancerShop" }, WebACLArn: { "Fn::GetAtt": ["WebAclGuard", "Arn"] } }]);
  });

  it("to Terraform", () => {
    const hcl = aws.toTerraform(net().t);
    const blocks = parseHcl(hcl).blocks.filter((b) => b.labels[0]?.startsWith("aws_wafv2"));
    expect(blocks.map((b) => b.labels.join("."))).toEqual(["aws_wafv2_ip_set.office", "aws_wafv2_ip_set.nobody", "aws_wafv2_web_acl.guard", "aws_wafv2_web_acl_association.shop"]);
    for (const text of ["addresses          = []", "allow {}", "not_statement {", "arn = aws_wafv2_ip_set.office.arn", "rule_action_override {", "resource_arn = aws_lb.shop.arn", 'name = "x-query"']) expect(hcl).toContain(text);
    expect(hcl.match(/visibility_config \{/g)).toHaveLength(5);
  });

  it("nothing about AWS WAF without a web ACL", () => {
    const n = build();
    n.go((t) => aws.disassociateWebAcl(t, n.alb));
    n.go((t) => aws.deleteWebAcl(t, n.acl));
    for (const text of [aws.toCloudFormation(n.t), aws.toTerraform(n.t)]) expect(text).not.toMatch(/waf/i);
  });
});
