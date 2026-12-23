import { describe, expect, it } from "vitest";
import {
  defaultDirectory, deployTemplate, exportedRoleAssignments, INTERNET_SOURCE, parseBicep, parseQuickBuild, parseTerraform, toBicep, toQuickBuild, toTerraform,
  validate, walk, wafRuleGroup, wafRuleGroupOverrides, type Topology, type WafPolicy,
} from "../src/index";
import { agwNet } from "./fixtures";

/** agwNet on WAF_v2 with a global policy (everything the export writes) and a per-site policy on a second listener. */
function wafAgw(): Topology {
  const t = agwNet();
  const gw = t.appGateways![0];
  gw.sku = "WAF_v2";
  gw.wafPolicyId = "waf-shop";
  gw.listeners.push({ name: "admin-8080", frontend: "Public", protocol: "Http", port: 8080, hostNames: ["admin.contoso.com"], wafPolicyId: "waf-admin" });
  gw.rules.push({ name: "rule-admin", priority: 50, listener: "admin-8080", backendPool: gw.backendPools[0].name, backendSettings: gw.backendSettings[0].name });
  t.wafPolicies = [
    {
      id: "waf-shop", name: "waf-shop", mode: "Prevention", ruleSet: "DRS 2.2", disabledRules: ["942100", "941100", "942200"],
      exclusions: [{ variable: "RequestArgNames", operator: "Equals", selector: "search" }, { variable: "RequestCookieNames", operator: "StartsWith", selector: "sess" }],
      customRules: [
        { name: "BlockBadNet", priority: 10, action: "Block", conditions: [{ variable: "RemoteAddr", operator: "IPMatch", values: ["198.51.100.0/24"] }] },
        { name: "OnlyGetPost", priority: 20, action: "Block", enabled: false, conditions: [
          { variable: "RequestMethod", operator: "Equal", negate: true, values: ["GET", "POST"] },
          { variable: "RequestHeaders", selector: "User-Agent", operator: "Contains", values: ["curl"], transforms: ["Lowercase", "Trim"] },
        ] },
      ],
    },
    { id: "waf-admin", name: "waf-admin", state: "Disabled", mode: "Detection", ruleSet: "CRS 3.2", disabledRules: ["913100"], customRules: [] },
  ];
  return t;
}

/** Policies without ids, for comparing imports. */
const policies = (t: Topology) => (t.wafPolicies ?? []).map((p): Omit<WafPolicy, "id"> & { id?: string } => ({ ...p, id: undefined, ...(p.disabledRules ? { disabledRules: [...p.disabledRules].sort() } : {}) }));
const associations = (t: Topology) => (t.appGateways ?? []).map((g) => ({
  sku: g.sku, gw: t.wafPolicies?.find((p) => p.id === g.wafPolicyId)?.name,
  listeners: g.listeners.map((l) => `${l.name}:${t.wafPolicies?.find((p) => p.id === l.wafPolicyId)?.name ?? "-"}`),
}));
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const sqli = (t: Topology) => walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: t.appGateways![0].publicIp!, protocol: "Tcp", port: 80, http: { method: "GET", uri: "/?id=1'%20union%20select%201", headers: { host: "shop.example" } } }).gateway?.status;

describe("WAF policy names", () => {
  it("maps rule ids to ruleGroupOverrides group names per rule set", () => {
    expect(wafRuleGroup("DRS 2.2", "942100")).toBe("SQLI");
    expect(wafRuleGroup("DRS 2.1", "930110")).toBe("LFI");
    expect(wafRuleGroup("DRS 2.2", "990320")).toBe("MS-ThreatIntel-XSS");
    expect(wafRuleGroup("DRS 2.1", "990320")).toBeUndefined();
    expect(wafRuleGroup("DRS 2.2", "200002")).toBe("General");
    expect(wafRuleGroup("CRS 3.2", "942100")).toBe("REQUEST-942-APPLICATION-ATTACK-SQLI");
    expect(wafRuleGroup("CRS 3.2", "913100")).toBe("REQUEST-913-SCANNER-DETECTION");
    expect(wafRuleGroup("DRS 2.2", "913100")).toBeUndefined();
    expect(wafRuleGroupOverrides(wafAgw().wafPolicies![0])).toEqual([{ group: "SQLI", ruleIds: ["942100", "942200"] }, { group: "XSS", ruleIds: ["941100"] }]);
  });

  it("warns about a disabled rule outside the rule set's groups", () => {
    const t = wafAgw();
    t.wafPolicies![0].disabledRules = ["913100"];
    expect(validate(t).some((i) => i.severity === "warning" && /913100 isn't in any DRS 2\.2 rule group/.test(i.message))).toBe(true);
  });
});

describe("WAF policy export", () => {
  it("writes Bicep: the policy resource and firewallPolicy on the gateway and listener", () => {
    const b = toBicep(wafAgw());
    expect(b).not.toMatch(/aren't exported yet/);
    expect(b).toMatch(/resource waf_shop 'Microsoft\.Network\/ApplicationGatewayWebApplicationFirewallPolicies@2024-05-01' = \{/);
    expect(b).toMatch(/policySettings: \{ state: 'Enabled', mode: 'Prevention', requestBodyCheck: true \}/);
    expect(b).toMatch(/ruleSetType: 'Microsoft_DefaultRuleSet'\n\s+ruleSetVersion: '2\.2'/);
    expect(b).toMatch(/\{ ruleGroupName: 'SQLI', rules: \[ \{ ruleId: '942100', state: 'Disabled' \}, \{ ruleId: '942200', state: 'Disabled' \} \] \}/);
    expect(b).toMatch(/\{ matchVariable: 'RequestCookieNames', selectorMatchOperator: 'StartsWith', selector: 'sess' \}/);
    expect(b).toMatch(/name: 'OnlyGetPost'\n\s+priority: 20\n\s+ruleType: 'MatchRule'\n\s+action: 'Block'\n\s+state: 'Disabled'/);
    expect(b).toMatch(/matchVariables: \[ \{ variableName: 'RequestHeaders', selector: 'User-Agent' \} \]\n\s+operator: 'Contains'\n\s+negationConditon: false\n\s+matchValues: \[ 'curl' \]\n\s+transforms: \[ 'Lowercase', 'Trim' \]/);
    expect(b).toMatch(/ruleSetType: 'OWASP'\n\s+ruleSetVersion: '3\.2'\n\s+ruleGroupOverrides: \[\n\s+\{ ruleGroupName: 'REQUEST-913-SCANNER-DETECTION'/);
    expect(b).toMatch(/sku: \{ name: 'WAF_v2', tier: 'WAF_v2', capacity: 2 \}\n\s+firewallPolicy: \{ id: waf_shop\.id \}/);
    expect(b).toMatch(/hostNames: \[ 'admin\.contoso\.com' \]\n\s+firewallPolicy: \{ id: waf_admin\.id \}/);
  });

  it("writes Terraform: azurerm_web_application_firewall_policy and firewall_policy_id", () => {
    const tf = toTerraform(wafAgw());
    expect(tf).toMatch(/resource "azurerm_web_application_firewall_policy" "waf_shop" \{/);
    expect(tf).toMatch(/policy_settings \{\n\s+enabled\s+= true\n\s+mode\s+= "Prevention"/);
    expect(tf).toMatch(/managed_rule_set \{\n\s+type\s+= "Microsoft_DefaultRuleSet"\n\s+version = "2\.2"\n\s+rule_group_override \{\n\s+rule_group_name = "SQLI"\n\s+rule \{\n\s+id\s+= "942100"\n\s+enabled = false/);
    expect(tf).toMatch(/exclusion \{\n\s+match_variable\s+= "RequestArgNames"\n\s+selector\s+= "search"\n\s+selector_match_operator = "Equals"/);
    expect(tf).toMatch(/custom_rules \{\n\s+name\s+= "OnlyGetPost"\n\s+priority\s+= 20\n\s+rule_type = "MatchRule"\n\s+action\s+= "Block"\n\s+enabled\s+= false/);
    expect(tf).toMatch(/negation_condition = true/);
    expect(tf).toMatch(/firewall_policy_id\s+= azurerm_web_application_firewall_policy\.waf_shop\.id/);
    expect(tf).toMatch(/host_names\s+= \["admin\.contoso\.com"\]\n\s+firewall_policy_id\s+= azurerm_web_application_firewall_policy\.waf_admin\.id/);
  });

  it("exports role assignments on a WAF policy", () => {
    const t = wafAgw();
    const d = defaultDirectory();
    d.roleAssignments.push({ id: "ra-waf", principalId: d.users[1].id, roleDefinitionId: "4d97b98b-1d4f-4787-a291-c67834d212e7", scope: "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-packetwalk/providers/Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies/waf-shop" });
    t.directory = d;
    const { assignments, skipped } = exportedRoleAssignments(t);
    expect(skipped.filter((s) => /waf/i.test(s))).toEqual([]);
    expect(assignments.some((a) => a.scope.level === "Resource" && a.scope.kind === "wafpolicies")).toBe(true);
    expect(toBicep(t)).toMatch(/scope: waf_shop/);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_web_application_firewall_policy\.waf_shop\.id/);
  });
});

describe("WAF policy import", () => {
  it("round-trips Bicep and Terraform", () => {
    const t = wafAgw();
    for (const r of [parseBicep(toBicep(t)), parseTerraform(toTerraform(t))]) {
      expect(r.errors).toEqual([]);
      expect(policies(r.topology)).toEqual(policies(t));
      expect(associations(r.topology)).toEqual(associations(t));
      expect(errors(r.topology)).toEqual([]);
      expect(sqli(r.topology)).toBe(403);
    }
  });

  it("reads hand-written Bicep with Learn's defaults and refuses what isn't simulated", () => {
    const vnet = toBicep({ ...agwNet(), appGateways: [] });
    const policy = (custom: string, extra = "") => `${vnet}
resource wafp 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies@2024-05-01' = {
  name: 'wafp'
  location: location
  properties: {
    managedRules: {
      managedRuleSets: [
        { ruleSetType: 'OWASP', ruleSetVersion: '3.2', ruleGroupOverrides: [ { ruleGroupName: 'REQUEST-942-APPLICATION-ATTACK-SQLI', rules: [ { ruleId: '942100' }, { ruleId: '942200', state: 'Enabled', action: 'Log' } ] } ] }
        { ruleSetType: 'Microsoft_BotManagerRuleSet', ruleSetVersion: '1.1' }
      ]
      exclusions: [ { matchVariable: 'RequestArgValues', selectorMatchOperator: 'Equals', selector: 'q' } ]${extra}
    }
    customRules: [ ${custom} ]
  }
}
`;
    const ok = parseBicep(policy("{ name: 'r1', priority: 5, ruleType: 'MatchRule', action: 'Allow', matchConditions: [ { matchVariables: [ { variableName: 'RemoteAddr' } ], operator: 'IPMatch', negationCondition: false, matchValues: [ '10.0.0.0/8' ] } ] }"));
    expect(ok.errors).toEqual([]);
    expect(ok.topology.wafPolicies).toEqual([{ id: "bi-waf-wafp", name: "wafp", mode: "Detection", ruleSet: "CRS 3.2", disabledRules: ["942100"], customRules: [{ name: "r1", priority: 5, action: "Allow", conditions: [{ variable: "RemoteAddr", operator: "IPMatch", values: ["10.0.0.0/8"] }] }] }]);
    expect(ok.notes.join("\n")).toMatch(/Microsoft_BotManagerRuleSet 1\.1 isn't simulated/);
    expect(ok.notes.join("\n")).toMatch(/RequestArgValues exclusions aren't simulated/);
    expect(ok.notes.join("\n")).toMatch(/942200's Log action override isn't simulated/);
    const captcha = parseBicep(policy("{ name: 'r1', priority: 5, ruleType: 'MatchRule', action: 'CAPTCHA', matchConditions: [] }"));
    expect(captcha.errors.map((e) => e.message).join("\n")).toMatch(/CAPTCHA isn't simulated \(Allow, Block, Log\)/);
    const rate = parseBicep(policy("{ name: 'r1', priority: 5, ruleType: 'RateLimitRule', action: 'Block', matchConditions: [] }"));
    expect(rate.errors[0].message).toMatch(/RateLimitRule rules aren't simulated yet/);
    expect(rate.errors[0].line).toBeGreaterThan(1);
  });

  it("uses the azurerm defaults for a minimal Terraform policy", () => {
    const tf = toTerraform(agwNet()) + `
resource "azurerm_web_application_firewall_policy" "p" {
  name                = "wafp"
  resource_group_name = azurerm_resource_group.lab.name
  location            = "uksouth"
  managed_rules {
    managed_rule_set {
      version = "3.2"
      rule_group_override {
        rule_group_name = "REQUEST-913-SCANNER-DETECTION"
        rule {
          id = "913100"
        }
      }
    }
  }
}
`;
    const r = parseTerraform(tf);
    expect(r.errors).toEqual([]);
    expect(r.topology.wafPolicies).toEqual([{ id: "tf-waf-wafp", name: "wafp", mode: "Prevention", ruleSet: "CRS 3.2", disabledRules: ["913100"], customRules: [] }]);
  });
});

describe("WAF policies in quick-build", () => {
  it("builds a policy from a waf statement and attaches it with agw ... waf", () => {
    const r = parseQuickBuild(`vnet hub 10.0.0.0/16
subnet hub/snet-agw 10.0.0.0/24
subnet hub/snet-web 10.0.1.0/24
vm hub/snet-web web01 listen tcp/80
waf waf-shop prevention disable 942100 exclude arg:search,cookie:session blockip 198.51.100.0/24
agw agw-web hub/snet-agw waf waf-shop backends web01 listen http/80`);
    expect(r.errors).toEqual([]);
    expect(r.topology.wafPolicies).toEqual([{ id: "qb-waf-waf-shop", name: "waf-shop", mode: "Prevention", ruleSet: "DRS 2.2", disabledRules: ["942100"],
      exclusions: [{ variable: "RequestArgNames", operator: "Equals", selector: "search" }, { variable: "RequestCookieNames", operator: "Equals", selector: "session" }],
      customRules: [{ name: "BlockIp", priority: 10, action: "Block", conditions: [{ variable: "RemoteAddr", operator: "IPMatch", values: ["198.51.100.0/24"] }] }] }]);
    expect(r.topology.appGateways![0]).toMatchObject({ sku: "WAF_v2", wafPolicyId: "qb-waf-waf-shop" });
    expect(errors(r.topology)).toEqual([]);
    const text = toQuickBuild(r.topology);
    expect(text).toMatch(/^waf waf-shop prevention disable 942100 exclude arg:search,cookie:session blockip 198\.51\.100\.0\/24$/m);
    expect(text).toMatch(/^agw agw-web hub\/snet-agw public 203\.0\.113\.60 waf waf-shop backends web01 listen http\/80$/m);
    expect(policies(parseQuickBuild(text).topology)).toEqual(policies(r.topology));
  });

  it("explains a bad waf statement and lists policies it can't write", () => {
    const r = parseQuickBuild("waf w1 ruleset crs9\nwaf w2 exclude body:x\nvnet hub 10.0.0.0/16\nsubnet hub/snet-agw 10.0.0.0/24\nagw a hub/snet-agw waf nope listen http/80");
    expect(r.errors.map((e) => `${e.line}: ${e.message}`)).toEqual([
      `1: "ruleset" should be drs2.2, drs2.1 or crs3.2.`,
      `2: "exclude" should be arg:<name>, header:<name> or cookie:<name>, e.g. exclude arg:search.`,
      `5: No WAF policy called "nope" (define it with a waf statement).`,
    ]);
    const text = toQuickBuild(wafAgw());
    expect(text).toMatch(/WAF policy "waf-shop" \(custom rules other than one BlockIp rule/);
    expect(text).toMatch(/^waf waf-admin detection ruleset crs3\.2 off disable 913100$/m);
    expect(text).toMatch(/application gateway "agw-web" .*per-site WAF policies/);
  });
});

describe("Deploying WAF policies", () => {
  it("redeploying the exported Bicep changes nothing; a mode change is a Modify", () => {
    const t = wafAgw();
    const b = toBicep(t);
    const same = deployTemplate(t, parseBicep(b).topology);
    expect(same.errors).toEqual([]);
    expect(same.after).toBe(t);
    const changed = deployTemplate(t, parseBicep(b.replace("mode: 'Detection'", "mode: 'Prevention'")).topology);
    expect(changed.errors).toEqual([]);
    const mod = changed.changes.filter((c) => c.change === "Modify");
    expect(mod.map((c) => c.name)).toEqual(["waf-admin"]);
    expect(mod[0].props).toEqual([{ path: "properties.policySettings.mode", kind: "modify", before: "Detection", after: "Prevention" }]);
    expect(changed.after.wafPolicies!.find((p) => p.name === "waf-admin")!.mode).toBe("Prevention");
  });

  it("a template gateway without the policy drops the association (no more keep-current shim)", () => {
    const t = wafAgw();
    const plain = agwNet();
    const r = deployTemplate(t, plain);
    expect(r.errors).toEqual([]);
    expect(r.after.appGateways![0].sku ?? "Standard_v2").toBe("Standard_v2");
    expect(r.after.appGateways![0].wafPolicyId).toBeUndefined();
    expect(r.after.wafPolicies!.map((p) => p.name)).toEqual(["waf-shop", "waf-admin"]);
    const complete = deployTemplate(t, plain, { mode: "Complete" });
    expect(complete.errors).toEqual([]);
    expect(complete.after.wafPolicies ?? []).toEqual([]);
  });
});
