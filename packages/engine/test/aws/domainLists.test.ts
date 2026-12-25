import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

const ALL = "0.0.0.0/0";
const ANY = { source: "ANY", sourcePort: "ANY", direction: "FORWARD", destination: "ANY", destinationPort: "ANY" } as const;
type List = Partial<aws.DomainList>;

/** `app` reaches the internet through a firewall endpoint and a NAT gateway, and `db` in another subnet of the VPC through the endpoint as well. */
function build(order: aws.FirewallRuleOrder = "DEFAULT_ACTION_ORDER", statefulDefaultAction?: aws.FirewallPolicy["statefulDefaultAction"]) {
  const n = { t: aws.emptyTopology(), go: (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(n.t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); n.t = r.topology; return r.id ?? ""; } };
  const vpc = n.go((t) => aws.createVpc(t, { name: "app", cidr: "10.0.0.0/16" }));
  const place = (name: string, cidr: string) => { const id = n.go((t) => aws.createSubnet(t, { vpcId: vpc, name, cidr, az: "eu-west-2a" })); const table = n.go((t) => aws.createRouteTable(t, { vpcId: vpc, name })); n.go((t) => aws.associateRouteTable(t, id, table)); return { id, table }; };
  const fw = place("firewall", "10.0.0.0/28"), work = place("work", "10.0.1.0/24"), pub = place("public", "10.0.2.0/24"), data = place("data", "10.0.3.0/24");
  const igw = n.go((t) => aws.createInternetGateway(t, { name: "igw" }));
  n.go((t) => aws.attachInternetGateway(t, igw, vpc));
  const eip = n.go((t) => aws.allocateAddress(t));
  const nat = n.go((t) => aws.createNatGateway(t, { name: "nat", subnetId: pub.id, allocationId: eip }));
  n.go((t) => aws.addSecurityGroupRule(t, n.t.securityGroups[0].id, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
  const app = n.go((t) => aws.runInstance(t, { name: "app", subnetId: work.id, privateIp: "10.0.1.10" }));
  n.go((t) => aws.runInstance(t, { name: "db", subnetId: data.id, privateIp: "10.0.3.10", listening: [{ protocol: "tcp", port: 80 }] }));
  const policy = n.go((t) => aws.createFirewallPolicy(t, { name: "policy", ruleOrder: order, statelessDefaultAction: "forward", ...(statefulDefaultAction ? { statefulDefaultAction } : {}) }));
  n.go((t) => aws.createFirewall(t, { name: "inspect", vpcId: vpc, subnetIds: [fw.id], policyId: policy }));
  const vpcEndpointId = n.t.networkFirewalls[0].interfaces[0].endpointId;
  const route = (table: string, destination: string, to: aws.TargetInput) => n.go((t) => aws.createRoute(t, table, { destination, ...to }));
  route(pub.table, ALL, { gatewayId: igw });
  route(work.table, ALL, { vpcEndpointId });
  route(fw.table, ALL, { natGatewayId: nat });
  route(pub.table, "10.0.1.0/24", { vpcEndpointId });
  route(work.table, "10.0.3.0/24", { vpcEndpointId });
  route(data.table, "10.0.1.0/24", { vpcEndpointId });
  const list = (more: List = {}, capacity = 100) => {
    const id = n.go((t) => aws.createFirewallRuleGroup(t, { name: `domains-${n.t.firewallRuleGroups.length}`, type: "STATEFUL", ruleOrder: order, capacity, domainList: { action: "ALLOWLIST", protocols: ["HTTP_HOST", "TLS_SNI"], domains: ["example.com"], ...more } }));
    n.go((t) => aws.addRuleGroupToPolicy(t, policy, id));
    return id;
  };
  const rule = (action: aws.StatefulAction, more: Partial<aws.StatefulRule> = {}) => {
    const id = n.go((t) => aws.createFirewallRuleGroup(t, { name: `rules-${n.t.firewallRuleGroups.length}`, type: "STATEFUL", ruleOrder: order, capacity: 100 }));
    n.go((t) => aws.saveStatefulRule(t, id, { ...ANY, action, protocol: "TCP", ...more }));
    n.go((t) => aws.addRuleGroupToPolicy(t, policy, id));
  };
  const run = (line: string) => aws.runAwsCommand(n.t, app, line);
  /** "ok", "timeout" or "refused". */
  const curl = (line: string) => { const { trace } = run(`curl ${line}`).test!; return trace.ok ? "ok" : trace.symptom; };
  return Object.assign(n, { vpc, app, policy, list, rule, run, curl });
}
const refusal = (r: aws.Result) => (r.error ? r.error.message : "done");

describe("domain names", () => {
  it("match as the guide's examples do, in any case and without the port", () => {
    expect(["abc.example.com", "example.com", "x.abc.example.com"].map((h) => aws.domainMatches("abc.example.com", h))).toEqual([true, false, false]);
    expect(["example.com", "abc.example.com", "www.example.com", "badexample.com", "example.com.evil.net"].map((h) => aws.domainMatches(".example.com", h))).toEqual([true, true, true, false, false]);
    expect(aws.domainMatches("example.com", "EXAMPLE.com:8080")).toBe(true);
  });

  it("become the rules that the guide lists", () => {
    const rules = (ruleOrder: aws.FirewallRuleOrder, domainList: aws.DomainList) => aws.domainRules({ ruleOrder, domainList }).map((r) => `${r.action} ${r.type} ${r.domain ?? "rest"}`);
    const allow: aws.DomainList = { action: "ALLOWLIST", protocols: ["HTTP_HOST"], domains: [".amazon.com", "example.com"] };
    expect(rules("DEFAULT_ACTION_ORDER", allow)).toEqual(["PASS HTTP_HOST .amazon.com", "PASS HTTP_HOST example.com", "DROP HTTP_HOST rest"]);
    expect(rules("STRICT_ORDER", allow)).toEqual(["PASS HTTP_HOST .amazon.com", "PASS HTTP_HOST example.com"]);
    expect(rules("DEFAULT_ACTION_ORDER", { action: "DENYLIST", protocols: ["TLS_SNI", "HTTP_HOST"], domains: ["evil.com"] })).toEqual(["DROP TLS_SNI evil.com", "DROP HTTP_HOST evil.com"]);
  });
});

describe("curl through a domain list", () => {
  it("Allow in action order: what's on it passes, other web requests don't", () => {
    const n = build();
    expect(n.curl("http://checkip.amazonaws.com")).toBe("ok");
    n.list();
    expect(aws.validate(n.t)).toEqual([]);
    expect(["http://example.com", "https://example.com", "http://checkip.amazonaws.com", "https://checkip.amazonaws.com"].map(n.curl)).toEqual(["ok", "ok", "timeout", "timeout"]);
    const { lines, test } = n.run("curl -v https://checkip.amazonaws.com");
    expect(test!.trace).toMatchObject({ ok: false, opened: true });
    expect(lines.join("\n")).toMatch(/\* Connected to.*\n.*curl hangs here/);
    expect(test!.trace.summary).toBe("The connection opens, but a domain list of the firewall inspect blocks the request for checkip.amazonaws.com.");
  });

  it("only for the protocols it's for, and what isn't a web request passes", () => {
    const n = build();
    n.list({ protocols: ["TLS_SNI"] });
    expect(["http://checkip.amazonaws.com", "https://checkip.amazonaws.com"].map(n.curl)).toEqual(["ok", "timeout"]);
    expect(n.run("nc -zv checkip.amazonaws.com 443").test!.trace.ok).toBe(true);
    expect(n.run("ping checkip.amazonaws.com").test!.trace.ok).toBe(true);
  });

  it("Allow in strict order drops nothing itself: Drop established does", () => {
    const loose = build("STRICT_ORDER"), tight = build("STRICT_ORDER", "drop_established"), early = build("STRICT_ORDER", "drop_strict");
    for (const n of [loose, tight, early]) n.list();
    expect(["http://example.com", "http://checkip.amazonaws.com"].map(loose.curl)).toEqual(["ok", "ok"]);
    expect(["http://example.com", "https://example.com", "http://checkip.amazonaws.com"].map(tight.curl)).toEqual(["ok", "ok", "timeout"]);
    // Drop all drops the packet that would open the connection.
    expect(early.curl("http://example.com")).toBe("timeout");
    expect(early.run("curl http://example.com").test!.trace.opened).toBeUndefined();
  });

  it("Deny drops what's on it, Reject resets it, Alert does nothing", () => {
    const n = build();
    const id = n.list({ action: "DENYLIST" });
    expect(["http://example.com", "https://example.com", "https://checkip.amazonaws.com"].map(n.curl)).toEqual(["timeout", "timeout", "ok"]);
    const set = (action: aws.DomainList["action"]) => n.go((t) => aws.setDomainList(t, id, { action, protocols: ["HTTP_HOST", "TLS_SNI"], domains: [".example.com"] }));
    set("REJECTLIST");
    expect(n.run("curl http://example.com").lines).toContain("curl: (56) Recv failure: Connection reset by peer");
    expect(n.run("curl https://example.com").lines).toContain("curl: (35) Recv failure: Connection reset by peer");
    set("ALERTLIST");
    expect(n.curl("http://example.com")).toBe("ok");
  });

  it("in action order an Allow list's drop comes before a Reject list", () => {
    const n = build();
    n.list({ action: "REJECTLIST", domains: ["checkip.amazonaws.com"] });
    expect(n.curl("http://checkip.amazonaws.com")).toBe("refused");
    n.list();
    expect(n.curl("http://checkip.amazonaws.com")).toBe("timeout");
  });

  it("in strict order the first list that has the name decides", () => {
    const n = build("STRICT_ORDER", "drop_established");
    n.list({ action: "REJECTLIST" });
    n.list({ domains: [".com"] });
    expect(["http://example.com", "http://checkip.amazonaws.com"].map(n.curl)).toEqual(["refused", "ok"]);
  });

  it("believes the name the client gives, and doesn't look at addresses", () => {
    const n = build();
    n.list();
    const check = aws.INTERNET_HOSTS["checkip.amazonaws.com"];
    expect(n.curl(`http://${check}`)).toBe("timeout");
    expect(n.curl(`-H "Host: example.com" http://${check}`)).toBe("ok");
    // The Host header is inside TLS, so there it's the server name that counts. An address isn't one.
    expect(n.curl(`-H "Host: example.com" https://${check}`)).toBe("timeout");
    expect(n.curl(`--resolve example.com:443:${check} https://example.com`)).toBe("ok");
    const deny = build();
    deny.list({ action: "DENYLIST" });
    expect(deny.curl(`https://${aws.INTERNET_HOSTS["example.com"]}`)).toBe("ok");
  });

  it("a stateful rule for TCP comes first, also in strict order", () => {
    const n = build("STRICT_ORDER");
    n.list({ action: "DENYLIST" });
    expect(n.curl("http://example.com")).toBe("timeout");
    n.rule("PASS", { destinationPort: "80" });
    expect(["http://example.com", "https://example.com"].map(n.curl)).toEqual(["ok", "timeout"]);
    expect(n.run("curl http://example.com").test!.trace.steps.find((s) => s.kind === "network-firewall")!.detail).toMatch(/domain list "domains-0" never gets to look/);
  });

  it("stateless Pass keeps it from the domain list", () => {
    const n = build();
    n.list({ action: "DENYLIST" });
    n.go((t) => aws.updateFirewallPolicy(t, n.policy, { statelessDefaultAction: "pass" }));
    expect(n.curl("http://example.com")).toBe("ok");
  });
});

describe("HOME_NET", () => {
  it("is the firewall's own VPC, so traffic inside it isn't looked at", () => {
    const n = build();
    n.list();
    expect(n.curl("http://10.0.3.10")).toBe("ok");
    // With only the client's subnet as HOME_NET, the other subnet is outside.
    n.go((t) => aws.updateFirewallPolicy(t, n.policy, { homeNet: ["10.0.1.0/24"] }));
    expect(n.curl("http://10.0.3.10")).toBe("timeout");
    n.go((t) => aws.updateFirewallPolicy(t, n.policy, { homeNet: null }));
    expect(n.t.firewallPolicies[0]).not.toHaveProperty("homeNet");
  });

  it("without the client in it, the list doesn't count", () => {
    const n = build();
    const id = n.list();
    n.go((t) => aws.updateFirewallPolicy(t, n.policy, { homeNet: ["10.9.0.0/16"] }));
    expect(n.curl("http://checkip.amazonaws.com")).toBe("ok");
    // The rule group's own one goes first.
    n.go((t) => aws.setDomainList(t, id, { action: "ALLOWLIST", protocols: ["HTTP_HOST"], domains: ["example.com"], homeNet: ["10.0.0.0/16"] }));
    expect(n.curl("http://checkip.amazonaws.com")).toBe("timeout");
  });

  it("EXTERNAL_NET is what's outside the policy's, whatever the rule group's own is", () => {
    const p = (homeNet?: string[]) => ({ homeNet }) as aws.FirewallPolicy;
    const l = (homeNet?: string[]) => ({ homeNet }) as aws.DomainList;
    const to = (policy?: string[], list?: string[], src = "10.0.0.1", dst = "11.0.0.1", vpc = ["192.0.2.0/24"]) => aws.homeToExternal(p(policy), l(list), vpc, src, dst);
    expect(to(["11.0.0.0/8"], ["10.0.0.0/8"])).toBe(false);
    expect(to(["11.0.0.0/8"], ["10.0.0.0/8"], "10.0.0.1", "10.5.0.1")).toBe(true);
    expect(to(undefined, ["10.0.0.0/8"], "10.0.0.1", "10.5.0.1")).toBe(true);
    // The guide speaks of the VPC's CIDR range. Whether a secondary one counts is left open.
    expect(to(undefined, undefined, "10.1.0.1", "8.8.8.8", ["10.0.0.0/16", "10.1.0.0/16"])).toBeUndefined();
    expect(to(undefined, undefined, "10.0.0.1", "8.8.8.8", ["10.0.0.0/16", "10.1.0.0/16"])).toBe(true);
  });
});

describe("Reachability Analyzer", () => {
  it("leaves domain lists out, and says so", () => {
    const n = build();
    n.list();
    const a = aws.analyzeReachability(n.t, { source: n.app, destination: n.t.instances[1].id, protocol: "tcp", port: 80 });
    expect(a.status).toBe("reachable");
    expect(a.notes.join()).toContain("doesn't support those");
  });
});

describe("making and changing", () => {
  const make = (t: aws.AwsTopology, more: List = {}, capacity = 100) => aws.createFirewallRuleGroup(t, { name: "x", type: "STATEFUL", ruleOrder: "DEFAULT_ACTION_ORDER", capacity, domainList: { action: "ALLOWLIST", protocols: ["HTTP_HOST"], domains: ["example.com"], ...more } });
  it("checks names, protocols, HOME_NET and capacity", () => {
    const t = aws.emptyTopology();
    expect(refusal(make(t))).toBe("done");
    expect(refusal(make(t, { domains: [] }))).toMatch(/at least one domain/);
    expect(refusal(make(t, { protocols: [] }))).toMatch(/at least one protocol/);
    for (const bad of ["*.example.com", "http://example.com", "a..b", "example.com/x", "10.0.0.1"]) expect(refusal(make(t, { domains: [bad] })), bad).toMatch(/isn't a domain name/);
    expect(refusal(make(t, { homeNet: ["ten"] }))).toMatch(/isn't an IPv4 CIDR block/);
    // Two names, and the rule that drops the rest.
    expect(refusal(make(t, { domains: ["a.com", "b.com"] }, 2))).toMatch(/capacity of 3/);
    const made = make(t, { domains: [" Example.com ", "example.com"] });
    expect("topology" in made && made.topology!.firewallRuleGroups[0]).toMatchObject({ domainList: { domains: ["example.com"] }, rules: [] });
  });

  it("a domain list has no other rules, and other groups have no domain list", () => {
    const n = build(), id = n.list();
    expect(aws.saveStatefulRule(n.t, id, { ...ANY, action: "PASS", protocol: "TCP" }).error).toBeTruthy();
    n.rule("PASS");
    expect(aws.setDomainList(n.t, n.t.firewallRuleGroups[1].id, { action: "DENYLIST", protocols: ["TLS_SNI"], domains: ["a.com"] }).error).toBeTruthy();
    expect(refusal(aws.updateFirewallPolicy(n.t, n.policy, { homeNet: [] }))).toMatch(/at least one CIDR/);
  });
});

describe("export", () => {
  const net = () => { const n = build("STRICT_ORDER", "drop_established"); n.list({ domains: [".example.com"], homeNet: ["10.0.0.0/16", "10.1.0.0/16"] }); n.go((t) => aws.updateFirewallPolicy(t, n.policy, { homeNet: ["10.0.0.0/8"] })); return n.t; };
  it("to CloudFormation", () => {
    const text = aws.toCloudFormation(net());
    survives(net());
    const { Resources: r } = yamlToJs(parseYaml(text)) as { Resources: Record<string, { Type: string; Properties: any }> };
    const of = (type: string) => Object.values(r).find((x) => x.Type === `AWS::NetworkFirewall::${type}`)!.Properties;
    expect(of("RuleGroup").RuleGroup).toEqual({ RuleVariables: { IPSets: { HOME_NET: { Definition: ["10.0.0.0/16", "10.1.0.0/16"] } } }, RulesSource: { RulesSourceList: { GeneratedRulesType: "ALLOWLIST", TargetTypes: ["HTTP_HOST", "TLS_SNI"], Targets: [".example.com"] } }, StatefulRuleOptions: { RuleOrder: "STRICT_ORDER" } });
    expect(of("FirewallPolicy").FirewallPolicy.PolicyVariables).toEqual({ RuleVariables: { HOME_NET: { Definition: ["10.0.0.0/8"] } } });
    expect(text).not.toContain("has no rules");
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/domains.yaml`, text);
  });
  it("to Terraform", () => {
    const text = aws.toTerraform(net());
    expect(parseHcl(text).blocks.some((b) => b.labels[0] === "aws_networkfirewall_rule_group")).toBe(true);
    for (const x of ["rules_source_list {", 'generated_rules_type = "ALLOWLIST"', 'targets              = [".example.com"]', "rule_variables {", "policy_variables {", 'definition = ["10.0.0.0/8"]']) expect(text).toContain(x);
    if (process.env.EXPORT_DIR) writeFileSync(`${process.env.EXPORT_DIR}/domains.tf`, text);
  });
});
