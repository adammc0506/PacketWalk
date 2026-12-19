import { describe, expect, it } from "vitest";
import { defaultRequest, effectiveWafPolicy, evaluateWaf, INTERNET_SOURCE, parseCurl, requiredActions, runCommand, toBicep, validate, walk, type HttpRequest, type Topology, type WafPolicy } from "../src/index";
import { agwNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);

function wafNet(mode: WafPolicy["mode"] = "Prevention"): Topology {
  const t = agwNet();
  t.wafPolicies = [{ id: "waf-web", name: "waf-web", mode, ruleSet: "DRS 2.2", customRules: [] }];
  t.appGateways![0].sku = "WAF_v2";
  t.appGateways![0].wafPolicyId = "waf-web";
  return t;
}
const req = (uri: string, extra: Partial<HttpRequest> = {}): HttpRequest => ({ ...defaultRequest("shop.example"), uri, ...extra });
const curl = (t: Topology, cmd: string) => runCommand(t, "client01", cmd);
const pol = (t: Topology) => t.wafPolicies![0];

describe("Application Gateway WAF", () => {
  it("validates a WAF_v2 gateway with a policy", () => {
    expect(errors(wafNet())).toEqual([]);
  });

  it("refuses a policy on a Standard_v2 gateway, and warns about WAF_v2 without one", () => {
    const t = wafNet();
    t.appGateways![0].sku = "Standard_v2";
    expect(errors(t).join()).toMatch(/only supported for the Application Gateway WAF_v2 SKU/);
    const u = wafNet();
    delete u.appGateways![0].wafPolicyId;
    expect(warnings(u).join()).toMatch(/without a WAF policy/);
    expect(warnings(u).join()).toMatch(/isn't associated/);
  });

  it("blocks SQL injection with 403 in Prevention mode and never reaches a backend", () => {
    const t = wafNet();
    const r = curl(t, `curl "http://10.70.0.10/products?id=1' or 1=1--"`);
    expect(r.lines[0]).toMatch(/403 Forbidden/);
    expect(r.trace?.gateway?.status).toBe(403);
    expect(r.trace?.delivered).toBeUndefined();
    const w = r.trace!.gateway!.waf!;
    expect(w.blocked).toBe(true);
    expect(w.log.map((e) => `${e.ruleId}:${e.action}`)).toEqual(["942100:Blocked", "949110:Blocked"]);
    expect(r.lines.join("\n")).toMatch(/Inbound Anomaly Score Exceeded \(Total Score: 5\)/);
  });

  it("only logs in Detection mode, and the request reaches the backend", () => {
    const t = wafNet("Detection");
    const r = curl(t, `curl "http://10.70.0.10/?q=<script>alert(1)</script>"`);
    expect(r.trace?.gateway?.status).toBe(200);
    expect(r.trace?.gateway?.waf?.detected).toBe(true);
    expect(r.trace?.gateway?.waf?.log[0]).toMatchObject({ ruleId: "941100", action: "Detected" });
    expect(r.lines.join("\n")).toMatch(/Detection mode/);
  });

  it("lets ordinary requests through and inspects plain requests from nc too", () => {
    const t = wafNet();
    expect(curl(t, "curl http://10.70.0.10/products?id=42").trace?.gateway?.status).toBe(200);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.60", protocol: "Tcp", port: 80 }).gateway?.status).toBe(200);
  });

  it("catches path traversal, command injection and (CRS 3.2 only) scanner user agents", () => {
    const p = pol(wafNet());
    expect(evaluateWaf(p, req("/static/..%2f..%2fetc/passwd"), "1.2.3.4").log[0].ruleId).toBe("930100");
    expect(evaluateWaf(p, req("/?file=../../etc/passwd"), "1.2.3.4").log[0].ruleId).toBe("930110");
    expect(evaluateWaf(p, req("/?host=8.8.8.8;cat /etc/passwd"), "1.2.3.4").log[0].ruleId).toBe("932100");
    const ua = req("/", { headers: { host: "x", "user-agent": "sqlmap/1.7" } });
    expect(evaluateWaf(p, ua, "1.2.3.4").blocked).toBe(false);
    expect(evaluateWaf({ ...p, ruleSet: "CRS 3.2" }, ua, "1.2.3.4").log[0].ruleId).toBe("913100");
  });

  it("inspects form posts and cookies", () => {
    const t = wafNet();
    expect(curl(t, `curl -d "user=admin' --" http://10.70.0.10/login`).trace?.gateway?.status).toBe(403);
    expect(curl(t, `curl -b "session=' or 'a'='a" http://10.70.0.10/`).trace?.gateway?.status).toBe(403);
  });

  it("fixes a false positive with an exclusion or a disabled rule, but not by disabling 949110", () => {
    const p = pol(wafNet());
    const r = req("/search?comment=it's%20me'%20--");
    expect(evaluateWaf(p, r, "1.2.3.4").blocked).toBe(true);
    expect(evaluateWaf({ ...p, exclusions: [{ variable: "RequestArgNames", operator: "Equals", selector: "comment" }] }, r, "1.2.3.4").blocked).toBe(false);
    expect(evaluateWaf({ ...p, disabledRules: ["942100"] }, r, "1.2.3.4").blocked).toBe(false);
    const t = wafNet();
    pol(t).disabledRules = ["949110"];
    expect(errors(t).join()).toMatch(/mandatory rule and can't be disabled/);
  });

  it("runs custom rules first: Allow skips managed rules, Block stops, Log continues", () => {
    const p = pol(wafNet());
    const attack = req("/?id=1 union select password from users");
    const allowOffice: WafPolicy = { ...p, customRules: [{ name: "AllowOffice", priority: 10, action: "Allow", conditions: [{ variable: "RemoteAddr", operator: "IPMatch", values: ["198.51.100.0/24"] }] }] };
    expect(evaluateWaf(allowOffice, attack, "198.51.100.10").blocked).toBe(false);
    expect(evaluateWaf(allowOffice, attack, "192.0.2.1").blocked).toBe(true);
    const blockAdmin: WafPolicy = { ...p, customRules: [
      { name: "LogAll", priority: 1, action: "Log", conditions: [{ variable: "RequestMethod", operator: "Equal", values: ["GET"] }] },
      { name: "BlockAdmin", priority: 5, action: "Block", conditions: [{ variable: "RequestUri", operator: "BeginsWith", values: ["/admin"], transforms: ["Lowercase"] }, { variable: "RemoteAddr", operator: "IPMatch", negate: true, values: ["10.70.2.0/24"] }] },
    ] };
    const v = evaluateWaf(blockAdmin, req("/ADMIN/users"), "203.0.113.9");
    expect(v.blocked).toBe(true);
    expect(v.log.map((e) => `${e.ruleId}:${e.action}`)).toEqual(["LogAll:Log", "BlockAdmin:Blocked"]);
    expect(evaluateWaf(blockAdmin, req("/admin"), "10.70.2.4").blocked).toBe(false);
    expect(evaluateWaf({ ...blockAdmin, mode: "Detection" }, req("/admin"), "1.1.1.1")).toMatchObject({ blocked: false, detected: true });
    expect(evaluateWaf({ ...blockAdmin, state: "Disabled" }, req("/admin"), "1.1.1.1").log).toEqual([]);
  });

  it("matches headers by selector with transforms", () => {
    const p: WafPolicy = { ...pol(wafNet()), customRules: [{ name: "NoBots", priority: 2, action: "Block", conditions: [{ variable: "RequestHeaders", selector: "User-Agent", operator: "Contains", values: ["badbot"], transforms: ["Lowercase"] }] }] };
    expect(evaluateWaf(p, req("/", { headers: { host: "x", "user-agent": "BadBot/2" } }), "1.1.1.1").blocked).toBe(true);
    expect(evaluateWaf(p, req("/"), "1.1.1.1").blocked).toBe(false);
  });

  it("validates custom rules", () => {
    const t = wafNet();
    pol(t).customRules = [
      { name: "A", priority: 0, action: "Block", conditions: [] },
      { name: "B", priority: 5, action: "Block", conditions: [{ variable: "RequestUri", operator: "IPMatch", values: ["nope"] }] },
      { name: "C", priority: 5, action: "Block", conditions: [{ variable: "RequestUri", operator: "Regex", values: ["("] }] },
    ];
    const e = errors(t).join("\n");
    expect(e).toMatch(/priority must be a whole number from 1 to 100/);
    expect(e).toMatch(/at least one match condition/);
    expect(e).toMatch(/use it with RemoteAddr/);
    expect(e).toMatch(/already has priority 5/);
    expect(e).toMatch(/valid regular expression/);
  });

  it("uses a listener's per-site policy instead of the gateway's", () => {
    const t = wafNet();
    t.wafPolicies!.push({ id: "waf-detect", name: "waf-detect", mode: "Detection", ruleSet: "DRS 2.2", customRules: [] });
    t.appGateways![0].listeners[1].wafPolicyId = "waf-detect";
    const gw = t.appGateways![0];
    expect(effectiveWafPolicy(t, gw, gw.listeners[1])).toMatchObject({ scope: "PerSite", policy: { name: "waf-detect" } });
    expect(effectiveWafPolicy(t, gw, gw.listeners[0])).toMatchObject({ scope: "Global" });
    expect(curl(t, `curl "http://10.70.0.10/?id=1' or 1=1"`).trace?.gateway?.status).toBe(200);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.60", protocol: "Tcp", port: 80, http: req("/?id=1' or 1=1") }).gateway?.status).toBe(403);
  });

  it("needs the policy's join action to associate it", () => {
    const before = agwNet();
    before.wafPolicies = [{ id: "waf-web", name: "waf-web", mode: "Prevention", ruleSet: "DRS 2.2", customRules: [] }];
    const after = wafNet();
    expect(requiredActions(before, after).map((a) => a.action)).toContain("Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies/join/action");
  });

  it("parses curl options into an HTTP request", () => {
    const c = parseCurl(["-X", "put", "-H", "X-Test: 1", "-A", "me", "http://h:8080/a b?x=1"]);
    expect(c).toMatchObject({ host: "h", port: 8080, request: { method: "PUT", uri: "/a%20b?x=1", headers: { "x-test": "1", "user-agent": "me" } } });
  });

  it("exports the WAF_v2 tier and says the policies aren't exported yet", () => {
    const b = toBicep(wafNet());
    expect(b).toMatch(/sku: \{ name: 'WAF_v2', tier: 'WAF_v2'/);
    expect(b).toMatch(/WAF policies aren't exported yet \(waf-web\)/);
  });
});
