import { describe, expect, it } from "vitest";
import { evaluateWaf, runCommand, toBicep, parseBicep, validate, wafTestMarks, type Topology } from "../src/index";
// The web app's real lab templates.
import { wafLab, wafTunedTemplate } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const ATTACK = `curl "http://10.80.0.10/product?id=1' or '1'='1"`;
const SEARCH = `curl "http://10.80.0.10/search?q=sql union select tutorial"`;
const run = (t: Topology, cmd: string) => runCommand(t, "vm-client01", cmd);
const marks = (t: Topology, cmd: string) => {
  const r = run(t, cmd);
  return wafTestMarks(r.trace?.gateway?.waf, r.trace?.gateway?.path, "vm-client01", "10.80.0.10");
};
const pol = (t: Topology) => t.wafPolicies![0];

describe("lab: the WAF lets SQL injection through", () => {
  it("starts in Detection mode: the injection is logged and still reaches a backend", () => {
    const t = wafLab();
    expect(errors(t)).toEqual([]);
    const r = run(t, ATTACK);
    expect(r.trace?.gateway?.status).toBe(200);
    expect(r.trace?.gateway?.waf?.detected).toBe(true);
    expect(r.lines.join("\n")).toContain("bookshop: served by");
    expect(marks(t, ATTACK)).toEqual(["waf-uri:detected:vm-client01:10.80.0.10/product", "waf-match:942100:ARGS:id:detected:vm-client01:10.80.0.10"]);
  });

  it("Prevention blocks the injection, and also the bookshop's own search (a false positive on ARGS:q)", () => {
    const t = wafLab();
    pol(t).mode = "Prevention";
    expect(run(t, ATTACK).trace?.gateway?.status).toBe(403);
    expect(marks(t, ATTACK)).toContain("waf-match:942100:ARGS:id:blocked:vm-client01:10.80.0.10");
    expect(run(t, SEARCH).trace?.gateway?.status).toBe(403);
    expect(marks(t, SEARCH)).toEqual(["waf-uri:blocked:vm-client01:10.80.0.10/search", "waf-match:942100:ARGS:q:blocked:vm-client01:10.80.0.10"]);
    expect(run(t, "curl http://10.80.0.10/").trace?.gateway?.status).toBe(200);
  });

  it("an exclusion for q fixes the search and keeps the injection blocked; 949110 can't be disabled", () => {
    const t = wafTunedTemplate();
    expect(errors(t)).toEqual([]);
    expect(run(t, SEARCH).trace?.gateway?.status).toBe(200);
    expect(marks(t, SEARCH)).toEqual(["waf-uri:passed:vm-client01:10.80.0.10/search"]);
    expect(run(t, ATTACK).trace?.gateway?.status).toBe(403);
    const bad = wafLab();
    pol(bad).disabledRules = ["949110"];
    expect(errors(bad).join("\n")).toMatch(/949110 is a mandatory rule/);
  });

  it("disabling 942100 also fixes the search but lets the injection through: why the lab wants an exclusion", () => {
    const t = wafLab();
    pol(t).mode = "Prevention";
    pol(t).disabledRules = ["942100"];
    const req = (uri: string) => ({ method: "GET", uri, headers: { host: "10.80.0.10" } });
    expect(evaluateWaf(pol(t), req("/search?q=sql%20union%20select%20tutorial"), "10.80.2.4").blocked).toBe(false);
    expect(evaluateWaf(pol(t), req("/product?id=1'%20or%20'1'='1"), "10.80.2.4").blocked).toBe(false);
  });

  it("the finished lab exports and imports with its policy", () => {
    const r = parseBicep(toBicep(wafTunedTemplate()));
    expect(r.errors).toEqual([]);
    expect(r.topology.wafPolicies![0]).toMatchObject({ mode: "Prevention", exclusions: [{ variable: "RequestArgNames", operator: "Equals", selector: "q" }] });
  });
});
