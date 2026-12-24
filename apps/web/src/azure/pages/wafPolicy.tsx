import {
  defaultRequest, evaluateWaf, managedRulesFor, MANAGED_RULES, SEVERITY_SCORE, WAF_ANOMALY_THRESHOLD, WAF_DEFAULT_RULE_SET, WAF_MANDATORY_RULE, WAF_MAX_PRIORITY, WAF_RULE_SETS, wafAssociations,
  type WafCustomRule, type WafExclusion, type WafMatchCondition, type WafMatchVariable, type WafOperator, type WafPolicy, type WafRuleSet, type WafTransform,
} from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel, useRegionAndTag } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "settings", label: "Policy settings", group: "Settings" },
  { key: "managed", label: "Managed rules", group: "Settings" },
  { key: "custom", label: "Custom rules", group: "Settings" },
  { key: "associations", label: "Associations", group: "Settings" },
  { key: "test", label: "Test a request", group: "Help" },
];

const VARIABLES: WafMatchVariable[] = ["RemoteAddr", "RequestMethod", "QueryString", "PostArgs", "RequestUri", "RequestHeaders", "RequestBody", "RequestCookies"];
const OPERATORS: WafOperator[] = ["IPMatch", "Equal", "Any", "Contains", "BeginsWith", "EndsWith", "Regex", "LessThan", "GreaterThan", "LessThanOrEqual", "GreaterThanOrEqual"];
const TRANSFORMS: WafTransform[] = ["Lowercase", "Uppercase", "Trim", "UrlDecode", "UrlEncode", "RemoveNulls", "HtmlEntityDecode"];
const NEEDS_SELECTOR: WafMatchVariable[] = ["RequestHeaders", "RequestCookies", "PostArgs"];

const condText = (c: WafMatchCondition) => `${c.variable}${c.selector ? `[${c.selector}]` : ""} ${c.negate ? "not " : ""}${c.operator}${c.operator === "Any" ? "" : ` ${c.values.join(" or ")}`}${c.transforms?.length ? ` (${c.transforms.join(", ")})` : ""}`;

export function WafPolicyPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const p = (t.wafPolicies ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  if (!p) return <NotFound>WAF policy not found.</NotFound>;
  const edit = (fn: (x: WafPolicy) => void) => {
    const errs = tryUpdate((d) => fn(d.wafPolicies!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const assoc = wafAssociations(t, id);
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;
  const disabled = new Set(p.disabledRules ?? []);

  return (
    <Blade crumbs={[{ label: "WAF policies", to: href("wafpolicies") }, { label: p.name }]} title={p.name} type="Web Application Firewall policy (Application Gateway)" icon="i-waf" menu={MENU} active={tab} base={["wafpolicies", id]}
      commands={<DeleteCmd what={p.name} back={href("wafpolicies")}
        blocker={() => assoc.length ? `${p.name} is associated with ${assoc.map((a) => a.listener ? `${a.gw.name} listener ${a.listener.name}` : a.gw.name).join(", ")}. Remove the associations first.` : null}
        onDelete={() => update((d) => { d.wafPolicies = (d.wafPolicies ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Policy state", (p.state ?? "Enabled")],
            ["Policy mode", <strong>{p.mode}</strong>],
            ["Managed rule set", p.ruleSet],
            ["Disabled managed rules", (p.disabledRules ?? []).join(", ") || "None"],
            ["Exclusions", (p.exclusions ?? []).length],
            ["Custom rules", p.customRules.length],
            ["Associated with", assoc.length ? assoc.map((a) => <span key={`${a.gw.id}${a.listener?.name ?? ""}`}><a href={href("appgateways", a.gw.id, "waf")}>{a.gw.name}</a>{a.listener ? ` (listener ${a.listener.name})` : ""} </span>) : "Nothing yet"],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">A WAF policy inspects HTTP requests at an application gateway (WAF V2 tier) before they're routed. Custom rules run first, by priority; then the managed rules add up an anomaly score (Critical {SEVERITY_SCORE.Critical}, Error {SEVERITY_SCORE.Error}, Warning {SEVERITY_SCORE.Warning}, Notice {SEVERITY_SCORE.Notice}). At {WAF_ANOMALY_THRESHOLD} or more, Prevention mode answers 403 Forbidden; Detection mode only logs it and lets the request through.</p>
          <p className="hint">Try it in a VM's terminal: <span className="mono">curl "http://&lt;gateway&gt;/products?id=1' or 1=1--"</span>, or use <a href={href("wafpolicies", id, "test")}>Test a request</a>.</p>
        </>
      )}
      {tab === "settings" && (
        <>
          {banner}
          <div className="panel">
            <h3>Policy settings</h3>
            <div className="form-grid">
              <label>Policy state<select value={p.state ?? "Enabled"} onChange={(e) => edit((x) => { x.state = e.target.value === "Enabled" ? undefined : "Disabled"; })}><option>Enabled</option><option>Disabled</option></select></label>
              <label>Policy mode<select value={p.mode} onChange={(e) => edit((x) => { x.mode = e.target.value as WafPolicy["mode"]; })}><option>Detection</option><option>Prevention</option></select></label>
            </div>
            <p className="hint">Detection logs what would be blocked and lets everything through: a safe way to tune a new policy. Prevention blocks with 403 Forbidden. New policies start in Detection mode.</p>
          </div>
        </>
      )}
      {tab === "managed" && (
        <>
          {banner}
          <div className="panel">
            <div className="form-grid">
              <label>Rule set<select value={p.ruleSet} onChange={(e) => edit((x) => { x.ruleSet = e.target.value as WafRuleSet; })}>{WAF_RULE_SETS.map((s) => <option key={s}>{s}</option>)}</select></label>
            </div>
            <p className="hint">{WAF_DEFAULT_RULE_SET} is the recommended rule set for new policies. CRS 3.2 is the legacy OWASP set (it still has the scanner-detection group).</p>
          </div>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Rule id</th><th>Group</th><th>Description</th><th>Severity</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {managedRulesFor(p.ruleSet).map((r) => (
                <tr key={r.id}><td className="mono">{r.id}</td><td>{r.group}</td><td>{r.description}</td><td>{r.severity} ({SEVERITY_SCORE[r.severity]})</td><td>{disabled.has(r.id) ? "Disabled" : "Enabled"}</td>
                  <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { const s = new Set(x.disabledRules ?? []); if (s.has(r.id)) s.delete(r.id); else s.add(r.id); x.disabledRules = s.size ? [...s] : undefined; })}>{disabled.has(r.id) ? "Enable" : "Disable"}</button></td></tr>
              ))}
              <tr><td className="mono">{WAF_MANDATORY_RULE}</td><td>BLOCKING-EVALUATION</td><td>Inbound Anomaly Score Exceeded (mandatory rule)</td><td>—</td><td>Enabled</td><td className="hint">Can't be disabled</td></tr>
            </tbody>
          </table></div>
          {(p.disabledRules ?? []).filter((id) => !managedRulesFor(p.ruleSet).some((r) => r.id === id)).length > 0 && <p className="hint">Also disabled: {(p.disabledRules ?? []).filter((id) => !managedRulesFor(p.ruleSet).some((r) => r.id === id)).join(", ")} (not simulated, or not in {p.ruleSet}). <button type="button" className="link" onClick={() => edit((x) => { x.disabledRules = (x.disabledRules ?? []).filter((id) => managedRulesFor(p.ruleSet).some((r) => r.id === id)); if (!x.disabledRules.length) x.disabledRules = undefined; })}>Clear them</button></p>}
          <p className="hint">The real rule sets have hundreds of rules; PacketWalk simulates the {MANAGED_RULES.length} classics above with simplified patterns. To fix a false positive, disable the rule that matched or add an exclusion; rule {WAF_MANDATORY_RULE} only adds up the score.</p>
          <h3 className="section-title">Exclusions</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Match variable</th><th>Operator</th><th>Selector</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{(p.exclusions ?? []).map((e, i) => (
              <tr key={i}><td>{e.variable}</td><td>{e.operator}</td><td className="mono">{e.selector || "—"}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.exclusions = (x.exclusions ?? []).filter((_, j) => j !== i); if (!x.exclusions.length) x.exclusions = undefined; })}>Remove</button></td></tr>
            ))}</tbody>
          </table></div>
          <ExclusionForm onAdd={(e) => edit((x) => { (x.exclusions ??= []).push(e); })} />
        </>
      )}
      {tab === "custom" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setAdding(true); setErrors([]); }}>+ Add custom rule</Cmd></div>
          {banner}
          {adding && <CustomRuleForm policy={p} onCancel={() => setAdding(false)} onSave={(r) => { if (!edit((x) => { x.customRules.push(r); }).length) setAdding(false); }} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Priority</th><th>Name</th><th>Conditions (all must match)</th><th>Action</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{[...p.customRules].sort((a, b) => a.priority - b.priority).map((r) => (
              <tr key={r.name}><td>{r.priority}</td><td>{r.name}</td><td className="mono">{r.conditions.map(condText).join(" AND ")}</td><td>{r.action}</td><td>{r.enabled === false ? "Disabled" : "Enabled"}</td>
                <td className="row-actions">
                  <button type="button" className="link" onClick={() => edit((x) => { const y = x.customRules.find((z) => z.name === r.name)!; y.enabled = y.enabled === false ? undefined : false; })}>{r.enabled === false ? "Enable" : "Disable"}</button>{" "}
                  <button type="button" className="link" onClick={() => edit((x) => { x.customRules = x.customRules.filter((z) => z.name !== r.name); })}>Delete</button>
                </td></tr>
            ))}</tbody>
          </table></div>
          {!p.customRules.length && <Empty>No custom rules.</Empty>}
          <p className="hint">Custom rules run before the managed rules, lowest priority number first (1 to {WAF_MAX_PRIORITY}). Allow lets the request through and skips every other rule, Block stops it (only logged in Detection mode), Log writes to the log and carries on.</p>
        </>
      )}
      {tab === "associations" && <Associations policy={p} />}
      {tab === "test" && <TestRequest policy={p} />}
    </Blade>
  );
}

function Associations({ policy }: { policy: WafPolicy }) {
  const { topology: t } = useStore();
  const assoc = wafAssociations(t, policy.id);
  return (
    <>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Application gateway</th><th>Scope</th><th>Tier</th></tr></thead>
        <tbody>{assoc.map((a) => <tr key={`${a.gw.id}${a.listener?.name ?? ""}`}><td><a href={href("appgateways", a.gw.id, "waf")}>{a.gw.name}</a></td><td>{a.listener ? `Listener ${a.listener.name} (per-site)` : "Gateway (global)"}</td><td>{a.gw.sku === "WAF_v2" ? "WAF V2" : "Standard V2"}</td></tr>)}</tbody>
      </table></div>
      {!assoc.length && <Empty>Not associated: the policy has no effect until a WAF V2 application gateway (or one of its listeners) uses it.</Empty>}
      <p className="hint">Associate a policy on the application gateway's <strong>Web application firewall</strong> page. A listener's own (per-site) policy overrides the gateway's (global) one for that listener only.</p>
    </>
  );
}

function TestRequest({ policy }: { policy: WafPolicy }) {
  const [method, setMethod] = useState("GET");
  const [uri, setUri] = useState("/products?id=1' or 1=1--");
  const [ua, setUa] = useState("curl/8.5.0");
  const [body, setBody] = useState("");
  const [ip, setIp] = useState("198.51.100.10");
  const req = { ...defaultRequest("www.example.lab", uri.replace(/ /g, "%20")), method, headers: { host: "www.example.lab", "user-agent": ua, accept: "*/*", ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(body ? { body } : {}) };
  const v = evaluateWaf(policy, req, ip.trim());
  return (
    <>
      <div className="panel">
        <h3>Request</h3>
        <div className="form-grid">
          <label>Method<select value={method} onChange={(e) => setMethod(e.target.value)}>{["GET", "POST", "PUT", "DELETE", "HEAD"].map((m) => <option key={m}>{m}</option>)}</select></label>
          <label>Path and query<input className="mono" value={uri} onChange={(e) => setUri(e.target.value)} /></label>
          <label>User-Agent<input className="mono" value={ua} onChange={(e) => setUa(e.target.value)} /></label>
          <label>Body (form fields, a=1&amp;b=2)<input className="mono" value={body} onChange={(e) => setBody(e.target.value)} /></label>
          <label>Client IP (RemoteAddr)<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} /></label>
        </div>
      </div>
      <div className={`banner ${v.blocked ? "bad" : v.detected ? "warn" : "ok"}`} role="status">
        <strong>{v.blocked ? "403 Forbidden" : v.detected ? "Passed (detected only)" : "Passed"}</strong> {v.summary}
      </div>
      {v.log.length > 0 && <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Rule</th><th>Action</th><th>Message</th><th>Details</th></tr></thead>
        <tbody>{v.log.map((e, i) => <tr key={i}><td className="mono">{e.ruleId}</td><td>{e.action}</td><td>{e.message}</td><td className="mono">{e.data ?? ""}</td></tr>)}</tbody>
      </table></div>}
      <p className="hint">This checks the policy on its own. Real requests also need a listener on a WAF V2 gateway that uses this policy; send one with curl from a VM's terminal.</p>
    </>
  );
}

function ExclusionForm({ onAdd }: { onAdd: (e: WafExclusion) => void }) {
  const [e, setE] = useState<WafExclusion>({ variable: "RequestArgNames", operator: "Equals", selector: "" });
  return (
    <form className="actions" onSubmit={(ev) => { ev.preventDefault(); onAdd({ ...e, selector: e.selector.trim() }); setE({ ...e, selector: "" }); }}>
      <select aria-label="Match variable" value={e.variable} onChange={(x) => setE({ ...e, variable: x.target.value as WafExclusion["variable"] })}>{["RequestArgNames", "RequestHeaderNames", "RequestCookieNames"].map((v) => <option key={v}>{v}</option>)}</select>
      <select aria-label="Operator" value={e.operator} onChange={(x) => setE({ ...e, operator: x.target.value as WafExclusion["operator"] })}>{["Equals", "StartsWith", "EndsWith", "Contains", "EqualsAny"].map((v) => <option key={v}>{v}</option>)}</select>
      <input className="mono" aria-label="Selector" placeholder="e.g. comment" value={e.selector} onChange={(x) => setE({ ...e, selector: x.target.value })} />
      <button className="cmd" type="submit">Add exclusion</button>
    </form>
  );
}

const blankCondition = (): WafMatchCondition => ({ variable: "RemoteAddr", operator: "IPMatch", values: [""] });

function CustomRuleForm({ policy, onSave, onCancel }: { policy: WafPolicy; onSave: (r: WafCustomRule) => void; onCancel: () => void }) {
  const top = Math.max(0, ...policy.customRules.map((r) => r.priority));
  const [r, setR] = useState<WafCustomRule>({ name: `rule${policy.customRules.length + 1}`, priority: Math.min(WAF_MAX_PRIORITY, top + 10 || 10), action: "Block", conditions: [blankCondition()] });
  const setC = (i: number, c: WafMatchCondition) => setR({ ...r, conditions: r.conditions.map((x, j) => (j === i ? c : x)) });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ ...r, conditions: r.conditions.map((c) => ({ ...c, selector: c.selector?.trim() || undefined, values: c.operator === "Any" ? [] : c.values.map((v) => v.trim()).filter(Boolean), transforms: c.transforms?.length ? c.transforms : undefined, negate: c.negate || undefined })) }); }}>
      <h3>Add custom rule</h3>
      <div className="form-grid">
        <label>Name<input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} required /></label>
        <label>Priority (1-{WAF_MAX_PRIORITY})<input type="number" value={r.priority} onChange={(e) => setR({ ...r, priority: Number(e.target.value) })} required /></label>
        <label>Then<select value={r.action} onChange={(e) => setR({ ...r, action: e.target.value as WafCustomRule["action"] })}><option value="Allow">Allow traffic</option><option value="Block">Deny traffic</option><option value="Log">Log traffic only</option></select></label>
      </div>
      {r.conditions.map((c, i) => (
        <fieldset className="waf-cond" key={i}>
          <legend>{i ? "And if" : "If"}</legend>
          <div className="form-grid">
            <label>Match variable<select value={c.variable} onChange={(e) => { const variable = e.target.value as WafMatchVariable; setC(i, { ...c, variable, operator: variable === "RemoteAddr" ? "IPMatch" : c.operator === "IPMatch" ? "Contains" : c.operator }); }}>{VARIABLES.map((v) => <option key={v}>{v}</option>)}</select></label>
            {NEEDS_SELECTOR.includes(c.variable) && <label>Selector (name)<input className="mono" value={c.selector ?? ""} onChange={(e) => setC(i, { ...c, selector: e.target.value })} placeholder={c.variable === "RequestHeaders" ? "User-Agent" : "name"} /></label>}
            <label>Operation<select value={c.negate ? "not" : "is"} onChange={(e) => setC(i, { ...c, negate: e.target.value === "not" })}><option value="is">Is</option><option value="not">Is not</option></select></label>
            <label>Operator<select value={c.operator} onChange={(e) => setC(i, { ...c, operator: e.target.value as WafOperator })}>{OPERATORS.filter((o) => (c.variable === "RemoteAddr") === (o === "IPMatch") || (c.variable === "RemoteAddr" && o === "Any")).map((o) => <option key={o}>{o}</option>)}</select></label>
            {c.operator !== "Any" && <label>Match values (comma separated, OR'ed)<input className="mono" value={c.values.join(", ")} onChange={(e) => setC(i, { ...c, values: e.target.value.split(",").map((v) => v.trimStart()) })} placeholder={c.operator === "IPMatch" ? "203.0.113.0/24, 198.51.100.7" : "value"} required /></label>}
            {c.variable !== "RemoteAddr" && <label>Transformations<select multiple value={c.transforms ?? []} onChange={(e) => setC(i, { ...c, transforms: [...e.target.selectedOptions].map((o) => o.value as WafTransform) })}>{TRANSFORMS.map((x) => <option key={x}>{x}</option>)}</select></label>}
          </div>
          {r.conditions.length > 1 && <button type="button" className="link" onClick={() => setR({ ...r, conditions: r.conditions.filter((_, j) => j !== i) })}>Remove condition</button>}
        </fieldset>
      ))}
      <div className="actions">
        <button type="button" className="cmd" onClick={() => setR({ ...r, conditions: [...r.conditions, blankCondition()] })}>+ Add condition</button>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

export function CreateWafPolicy({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState(`waf-policy-${(t.wafPolicies?.length ?? 0) + 1}`);
  const [mode, setMode] = useState<WafPolicy["mode"]>("Detection");
  const [ruleSet, setRuleSet] = useState<WafRuleSet>(WAF_DEFAULT_RULE_SET);
  const gws = (t.appGateways ?? []).filter((g) => g.sku === "WAF_v2");
  const [gwId, setGwId] = useState("");
  const rt = useRegionAndTag();
  return (
    <CreatePanel title="Create WAF policy (Application Gateway)" onClose={onClose} apply={() => tryUpdate((d) => {
      const id = newId("waf");
      (d.wafPolicies ??= []).push({ id, name: name.trim(), ...rt.meta, mode, ruleSet, customRules: [] });
      if (gwId) d.appGateways!.find((g) => g.id === gwId)!.wafPolicyId = id;
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Policy mode<select value={mode} onChange={(e) => setMode(e.target.value as WafPolicy["mode"])}><option>Detection</option><option>Prevention</option></select></label>
      <label>Managed rule set<select value={ruleSet} onChange={(e) => setRuleSet(e.target.value as WafRuleSet)}>{WAF_RULE_SETS.map((s) => <option key={s}>{s}</option>)}</select></label>
      <label>Associate with application gateway<select value={gwId} onChange={(e) => setGwId(e.target.value)}><option value="">Not now</option>{gws.map((g) => <option key={g.id} value={g.id}>{g.name}{g.wafPolicyId ? " (replaces its policy)" : ""}</option>)}</select></label>
      <p className="hint">Only WAF V2 gateways can use a WAF policy{gws.length ? "" : "; there are none yet (change a gateway's tier on its Web application firewall page)"}.</p>
      {rt.fields}
    </CreatePanel>
  );
}
