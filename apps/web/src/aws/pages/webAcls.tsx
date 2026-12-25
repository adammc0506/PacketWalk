// AWS WAF: web ACLs and their rules, and IP sets. Names and steps follow https://docs.aws.amazon.com/waf/latest/developerguide/web-acl-creating.html (the standard console), web-acl-associating-aws-resource.html, web-acl-rule-group-override-options.html and waf-ip-set-managing.html.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

const ACTION: Record<aws.WafAction, string> = { allow: "Allow", block: "Block", count: "Count" };
const COMPONENT: Record<aws.WafComponent["type"], string> = { "uri-path": "URI path", "query-string": "Query string", "all-query-arguments": "All query parameters", "single-query-argument": "Single query parameter", "single-header": "Single header", method: "HTTP method", body: "Body" };
const MATCH: Record<aws.WafStringMatch, string> = { EXACTLY: "Exactly matches string", STARTS_WITH: "Starts with string", ENDS_WITH: "Ends with string", CONTAINS: "Contains string", CONTAINS_WORD: "Contains word" };
const TRANSFORMATION: Record<aws.WafTransformation, string> = { URL_DECODE: "URL decode", COMPRESS_WHITE_SPACE: "Compress white space", LOWERCASE: "Lowercase" };
const balancers = (t: aws.AwsTopology) => t.loadBalancers.filter((l) => !aws.isNetwork(l));
const SCOPE: Record<aws.WafScope, string> = { regional: `Regional (${aws.REGION.code})`, cloudfront: `Global (CloudFront), in ${aws.CLOUDFRONT_WAF_REGION}` };
/** Under these words web-acl-creating.html has the two kinds. */
const ScopeSelect = ({ value, onChange }: { value: aws.WafScope; onChange: (s: aws.WafScope) => void }) => <label>Resource type<select value={value} onChange={(e) => onChange(e.target.value as aws.WafScope)}><option value="regional">Regional resources ({aws.REGION.code})</option><option value="cloudfront">Amazon CloudFront distributions</option></select></label>;
/** The names of what has a web ACL. */
const usersOf = (t: aws.AwsTopology, id: string) => [...aws.balancersWithWebAcl(t, id).map((l) => l.name), ...aws.distributionsWithWebAcl(t, id).map(aws.labelOf)];

// -- Web ACLs

export function WebAclsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Web ACLs" }]} title="Web ACLs" type="AWS WAF: rules for the HTTP requests a load balancer or a CloudFront distribution gets. The newer console calls them protection packs" icon="i-waf"
      commands={<Cmd onClick={() => setCreating(true)}>Create web ACL</Cmd>}>
      <Equivalent cloud="aws" page="webacls" />
      {creating && <CreateWebAcl onClose={() => setCreating(false)} />}
      {t.webAcls.length === 0 ? <Empty>No web ACLs yet. Create one, associate it with an Application Load Balancer or a CloudFront distribution, and give it rules.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Scope</th><th>Default action</th><th>Rules</th><th>Capacity (WCUs)</th><th>Associated resources</th></tr></thead>
            <tbody>{t.webAcls.map((a) => <tr key={a.id}><td><a href={awsHref("webacls", a.id)}>{a.name}</a></td><td>{SCOPE[aws.scopeOf(a)]}</td><td>{ACTION[a.defaultAction]}</td><td>{a.rules.length}</td><td>{aws.webAclWcus(a)}</td><td>{usersOf(t, a.id).join(", ") || "None"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">A security group looks at addresses and ports. A web ACL looks inside the request: its path, headers, query and body. A regional one protects Application Load Balancers. One for <a href={awsHref("distributions")}>CloudFront</a> is global, is kept in us-east-1 wherever your load balancers are, and stops requests at the edge.</p>
    </BladeLayout>
  );
}

function CreateWebAcl({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [defaultAction, setDefault] = useState<aws.WebAcl["defaultAction"]>("allow");
  const [ids, setIds] = useState<string[]>([]);
  const [scope, setScope] = useState<aws.WafScope>("regional");
  const edge = scope === "cloudfront";
  const free = edge ? t.distributions.filter((d) => !d.webAclId).map((d) => ({ id: d.id, name: aws.labelOf(d) })) : balancers(t).filter((l) => !l.webAclId);
  const submit = () => { const id = run((d) => aws.createWebAcl(d, { name, defaultAction, scope, ...(edge ? { distributionIds: ids } : { loadBalancerIds: ids }) })); if (id) window.location.hash = awsHref("webacls", String(id), "rules"); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create web ACL</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="shop-web-acl" /></label>
        <ScopeSelect value={scope} onChange={(s) => { setScope(s); setIds([]); }} />
        <label>Default action<select value={defaultAction} onChange={(e) => setDefault(e.target.value as typeof defaultAction)}><option value="allow">Allow</option><option value="block">Block</option></select></label>
      </div>
      {free.length > 0 && (
        <fieldset className="aws-groups"><legend>Associate with {edge ? "distributions" : "load balancers"} (optional)</legend>
          {free.map((l) => <label key={l.id}><input type="checkbox" className="aws-check" checked={ids.includes(l.id)} onChange={(e) => setIds(e.target.checked ? [...ids, l.id] : ids.filter((x) => x !== l.id))} /> {l.name}</label>)}
        </fieldset>
      )}
      <p className="hint">The name and the resource type can't be changed later. The default action is for requests that no rule allows or blocks: Allow for a site that's open to most people, Block for one that isn't.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create web ACL</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "rules", label: "Rules" }, { key: "resources", label: "Associated AWS resources" }];

export function WebAclPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const a = t.webAcls.find((x) => x.id === id);
  if (!a) return <AwsNotFound what="web ACL" page="webacls" list="Web ACLs" />;
  const used = aws.balancersWithWebAcl(t, id), distributions = aws.distributionsWithWebAcl(t, id);
  const edge = aws.scopeOf(a) === "cloudfront";
  return (
    <AwsBlade page="webacls" list="Web ACLs" resource={a} type="Web ACL" icon="i-waf" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete web ACL" back={awsHref("webacls")} run={run} action={(d) => aws.deleteWebAcl(d, id)} confirmText={`Delete ${a.name} and its rules?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && !used.length && !distributions.length && <div className="banner warn">No {edge ? "distribution" : "load balancer"} has this web ACL, so it inspects nothing. <a href={awsHref("webacls", id, "resources")}>Associate one</a></div>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Name", a.name], ["ID", <span className="mono">{a.id}</span>], ["Scope", SCOPE[aws.scopeOf(a)]],
            ["Default action", ACTION[a.defaultAction]],
            ["Rules", <a href={awsHref("webacls", id, "rules")}>{a.rules.length}</a>],
            ["Capacity", `${aws.webAclWcus(a)} of ${aws.QUOTAS.wcusPerWebAcl} WCUs`],
            ["Associated resources", <a href={awsHref("webacls", id, "resources")}>{usersOf(t, id).join(", ") || "None"}</a>],
          ]} />
          <form className="panel" onSubmit={(e) => e.preventDefault()}>
            <label className="aws-pick">Default action<select value={a.defaultAction} onChange={(e) => { const to = e.target.value as aws.WebAcl["defaultAction"]; run((d) => aws.setWebAclDefaultAction(d, id, to)); }}><option value="allow">Allow</option><option value="block">Block</option></select></label>
            <p className="hint">For requests that no rule allows or blocks. A blocked request gets 403 Forbidden from {edge ? "CloudFront and never reaches an origin" : "the load balancer and never reaches a target"}. Custom responses aren't simulated.</p>
          </form>
          <p className="hint">Capacity units (WCUs) stand for the work a rule takes. This is the sum of the rules; AWS can come out lower when rules share a text transformation. {used[0] && <>To see it work, send a request on the <a href={awsHref("loadbalancers", used[0].id, "test")}>Test tab of {used[0].name}</a>, or use <code>curl</code> in an instance's terminal.</>}{distributions[0] && <>To see it work, send a request on the <a href={awsHref("distributions", distributions[0].id, "test")}>Test tab of {aws.labelOf(distributions[0])}</a>, or use <code>curl</code> in an instance's terminal.</>}</p>
        </>
      )}
      {tab === "rules" && <Rules webAcl={a} />}
      {tab === "resources" && (edge ? <Distributions webAcl={a} /> : <Resources webAcl={a} />)}
    </AwsBlade>
  );
}

function Resources({ webAcl: a }: { webAcl: aws.WebAcl }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const used = aws.balancersWithWebAcl(t, a.id), others = balancers(t).filter((l) => l.webAclId !== a.id);
  const [picked, setPicked] = useState("");
  const id = others.some((l) => l.id === picked) ? picked : others[0]?.id ?? "";
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      {used.length === 0 ? <Empty>No associated resources.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Load balancer</th><th>DNS name</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{used.map((l) => <tr key={l.id}><td><ResourceLink page="loadbalancers" of={l} /></td><td className="mono">{aws.loadBalancerDnsName(l)}</td><td><button type="button" className="link" aria-label={`Disassociate ${l.name}`} onClick={() => run((d) => aws.disassociateWebAcl(d, l.id))}>Disassociate</button></td></tr>)}</tbody>
        </table></div>
      )}
      {others.length > 0 ? (
        <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.associateWebAcl(d, a.id, id)); }}>
          <h2>Add AWS resources</h2>
          <label className="aws-pick">Application Load Balancer<select value={id} onChange={(e) => setPicked(e.target.value)}>{others.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
          <div className="actions"><button className="cmd primary" type="submit">Associate</button></div>
        </form>
      ) : <p>{balancers(t).length ? "Every Application Load Balancer here has it." : <>There's no Application Load Balancer yet. <a href={awsHref("loadbalancers")}>Create one</a></>}</p>}
      <p className="hint">A web ACL can protect several load balancers, but each load balancer has at most one web ACL. A Network Load Balancer can't have any: it passes connections on without looking at the requests in them. API Gateway, Cognito and the other services AWS WAF protects aren't simulated.</p>
    </>
  );
}

function Distributions({ webAcl: a }: { webAcl: aws.WebAcl }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const used = aws.distributionsWithWebAcl(t, a.id), others = t.distributions.filter((d) => d.webAclId !== a.id);
  const [picked, setPicked] = useState("");
  const chosen = others.find((d) => d.id === picked) ?? others[0];
  const before = t.webAcls.find((x) => x.id === chosen?.webAclId);
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      {used.length === 0 ? <Empty>No associated resources.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Distribution</th><th>Domain name</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{used.map((d) => <tr key={d.id}><td><ResourceLink page="distributions" of={d} /></td><td className="mono">{d.domainName}</td><td><button type="button" className="link" aria-label={`Disassociate ${aws.labelOf(d)}`} onClick={() => run((x) => aws.setDistributionWebAcl(x, d.id))}>Disassociate</button></td></tr>)}</tbody>
        </table></div>
      )}
      {chosen ? (
        <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((x) => aws.setDistributionWebAcl(x, chosen.id, a.id)); }}>
          <h2>Add AWS resources</h2>
          <label className="aws-pick">Distribution<select value={chosen.id} onChange={(e) => setPicked(e.target.value)}>{others.map((d) => <option key={d.id} value={d.id}>{aws.labelOf(d)}</option>)}</select></label>
          {before && <p className="hint">This takes the place of its web ACL {before.name}.</p>}
          <div className="actions"><button className="cmd primary" type="submit">Associate</button></div>
        </form>
      ) : <p>{t.distributions.length ? "Every distribution here has it." : <>There's no distribution yet. <a href={awsHref("distributions")}>Create one</a></>}</p>}
      <p className="hint">A web ACL can protect several distributions, but each distribution has at most one. A web ACL for CloudFront can't protect a load balancer. The load balancer behind the distribution can have a regional one of its own, which then sees CloudFront's address as the client.</p>
    </>
  );
}

// -- Rules

function statementText(t: aws.AwsTopology, s: aws.WafStatement): string {
  const not = s.negated ? "NOT: " : "";
  if (s.type === "ip-set") return `${not}originates from an IP address in ${t.ipSets.find((x) => x.id === s.ipSetId)?.name ?? s.ipSetId}`;
  const part = `${COMPONENT[s.component.type]}${"name" in s.component ? ` ${s.component.name}` : ""}`;
  const after = s.transformations.length ? `, after ${s.transformations.map((x) => TRANSFORMATION[x].replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())).join(" then ")}` : "";
  return `${not}${part} ${s.type === "string" ? `${MATCH[s.match].toLowerCase()} "${s.search}"` : s.type === "sql-injection" ? "contains SQL injection attacks" : "contains XSS injection attacks"}${after}`;
}

function Rules({ webAcl: a }: { webAcl: aws.WebAcl }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  /** The name of the rule being edited, or a kind of rule being added. */
  const [editing, setEditing] = useState<{ name: string } | { add: aws.WafRule["type"] }>();
  const rule = editing && "name" in editing ? a.rules.find((r) => r.name === editing.name) : undefined;
  const kind = rule?.type ?? (editing && "add" in editing ? editing.add : undefined);
  const close = () => setEditing(undefined);
  const next = a.rules.length ? Math.max(...a.rules.map((r) => r.priority)) + 1 : 0;
  return (
    <>
      <Refusal error={error} onDismiss={clear} />
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Priority</th><th>Name</th><th>If a request</th><th>Action</th><th>WCUs</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {a.rules.map((r) => (
            <tr key={r.name}>
              <td>{r.priority}</td><td>{r.name}</td>
              <td>{r.type === "own" ? r.statements.map((s) => statementText(t, s)).join(", AND ") : `matches the managed rule group ${aws.MANAGED_RULE_GROUPS[r.group].label}`}</td>
              <td>{r.type === "own" ? ACTION[r.action] : r.overrideToCount ? "Override to Count" : `Use rule actions${Object.keys(r.ruleActions).length ? `, ${Object.keys(r.ruleActions).length} overridden` : ""}`}</td>
              <td>{aws.ruleWcus(r)}</td>
              <td className="rule-actions"><button type="button" className="link" aria-label={`Edit rule ${r.name}`} onClick={() => setEditing({ name: r.name })}>Edit</button><button type="button" className="link" aria-label={`Delete rule ${r.name}`} onClick={() => { close(); run((d) => aws.deleteWebAclRule(d, a.id, r.name)); }}>Delete</button></td>
            </tr>
          ))}
          <tr><td>Last</td><td>Default action</td><td>isn't allowed or blocked by a rule</td><td>{ACTION[a.defaultAction]}</td><td>–</td><td /></tr>
        </tbody>
      </table></div>
      <div className="actions"><button type="button" className="cmd" onClick={() => setEditing({ add: "managed" })}>Add managed rule group</button><button type="button" className="cmd" onClick={() => setEditing({ add: "own" })}>Add my own rule</button></div>
      {kind === "managed" && <ManagedForm key={rule?.name ?? "new"} webAcl={a} rule={rule as aws.WafManagedRule | undefined} next={next} onClose={close} />}
      {kind === "own" && <OwnForm key={rule?.name ?? "new"} webAcl={a} rule={rule as aws.WafOwnRule | undefined} next={next} onClose={close} />}
      <p className="hint">The lowest priority goes first. Allow and Block end it there, Count only notes the match and goes on. An Allow rule in front therefore skips every rule after it, managed ones too. Here the web ACL also comes before the load balancer's fixed responses; AWS's documentation doesn't say which goes first there. Not simulated: rate-based rules, regex, size, country and label matches, OR, CAPTCHA and Challenge, and rule groups of your own.</p>
    </>
  );
}

const numberOf = (s: string) => (s.trim() === "" ? NaN : Number(s));

function ManagedForm({ webAcl: a, rule, next, onClose }: { webAcl: aws.WebAcl; rule?: aws.WafManagedRule; next: number; onClose: () => void }) {
  const { error, run } = useAction();
  const [group, setGroup] = useState<aws.ManagedRuleGroupName>(rule?.group ?? (a.rules.some((r) => r.type === "managed" && r.group === "AWSManagedRulesCommonRuleSet") ? "AWSManagedRulesSQLiRuleSet" : "AWSManagedRulesCommonRuleSet"));
  const [priority, setPriority] = useState(String(rule?.priority ?? next));
  const [overrideToCount, setOverride] = useState(!!rule?.overrideToCount);
  const [actions, setActions] = useState(rule?.ruleActions ?? {});
  const save = () => run((d) => aws.saveWebAclRule(d, a.id, { type: "managed", name: rule?.name ?? aws.managedRuleName(group), priority: numberOf(priority), group, ...(overrideToCount ? { overrideToCount } : {}), ruleActions: actions }, rule?.name));
  const set = (name: string, to: string) => { const { [name]: _was, ...rest } = actions; setActions(to ? { ...rest, [name]: to as aws.WafAction } : rest); };
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h2>{rule ? rule.name : "Add managed rule group"}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Managed rule group<select value={group} disabled={!!rule} onChange={(e) => { setGroup(e.target.value as typeof group); setActions({}); }}>{Object.entries(aws.MANAGED_RULE_GROUPS).map(([k, g]) => <option key={k} value={k}>{g.label} ({g.wcus} WCUs)</option>)}</select></label>
        <label>Priority<input className="mono" value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
      </div>
      <h3>Rule actions</h3>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Rule</th><th>Matches</th><th>Action</th></tr></thead>
        <tbody>{aws.MANAGED_RULE_GROUPS[group].rules.map((r) => <tr key={r.name}><td className="mono">{r.name}</td><td>{r.about}</td><td><select aria-label={`Action of ${r.name}`} value={actions[r.name] ?? ""} onChange={(e) => set(r.name, e.target.value)}><option value="">Block (the rule's own)</option>{aws.WAF_ACTIONS.map((x) => <option key={x} value={x}>Override to {ACTION[x]}</option>)}</select></td></tr>)}</tbody>
      </table></div>
      <p className="hint">These are some of the rules in AWS's group {group}. AWS doesn't publish its patterns, so PacketWalk's catch only the classic examples. To test a group before it blocks anyone, or to get past a false positive, override rules to Count.</p>
      <label><input type="checkbox" className="aws-check" checked={overrideToCount} onChange={(e) => setOverride(e.target.checked)} /> Override the rule group's result to Count</label>
      <p className="hint">This changes only what the group returns. It still stops at its first match, so AWS advises against it for testing: use the rule actions above.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

/** All fields of every kind of statement, so that switching between kinds keeps what was typed. */
interface Draft { type: aws.WafStatement["type"]; negated: boolean; ipSetId: string; component: aws.WafComponent["type"]; name: string; match: aws.WafStringMatch; search: string; transformations: aws.WafTransformation[] }
const newDraft = (): Draft => ({ type: "string", negated: false, ipSetId: "", component: "uri-path", name: "", match: "STARTS_WITH", search: "", transformations: [] });
const draftOf = (s: aws.WafStatement): Draft => ({ ...newDraft(), ...s, negated: !!s.negated, ...("component" in s ? { component: s.component.type, name: "name" in s.component ? s.component.name : "" } : { component: "uri-path" as const }) });
function statementOf(d: Draft): aws.WafStatement {
  const not = d.negated ? { negated: true } : {};
  if (d.type === "ip-set") return { type: "ip-set", ipSetId: d.ipSetId, ...not };
  const inspect = { component: d.component === "single-header" || d.component === "single-query-argument" ? { type: d.component, name: d.name } : { type: d.component }, transformations: d.transformations };
  return d.type === "string" ? { type: "string", match: d.match, search: d.search, ...inspect, ...not } : { type: d.type, ...inspect, ...not };
}

function OwnForm({ webAcl: a, rule, next, onClose }: { webAcl: aws.WebAcl; rule?: aws.WafOwnRule; next: number; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const scope = aws.scopeOf(a);
  const sets = t.ipSets.filter((x) => aws.scopeOf(x) === scope);
  const [name, setName] = useState(rule?.name ?? "");
  const [priority, setPriority] = useState(String(rule?.priority ?? next));
  const [action, setAction] = useState<aws.WafAction>(rule?.action ?? "block");
  const [drafts, setDrafts] = useState(() => rule?.statements.map(draftOf) ?? [newDraft()]);
  const set = (i: number, to: Partial<Draft>) => setDrafts(drafts.map((d, k) => (k === i ? { ...d, ...to } : d)));
  /** An IP set that's shown as picked has to be picked. */
  const filled = drafts.map((d) => (d.type === "ip-set" && !d.ipSetId ? { ...d, ipSetId: sets[0]?.id ?? "" } : d));
  const save = () => run((d) => aws.saveWebAclRule(d, a.id, { type: "own", name, priority: numberOf(priority), action, statements: filled.map(statementOf) }, rule?.name));
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h2>{rule ? rule.name : "Add my own rule"}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Rule name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="block-admin" /></label>
        <label>Priority<input className="mono" value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
        <label>Action<select value={action} onChange={(e) => setAction(e.target.value as aws.WafAction)}>{aws.WAF_ACTIONS.map((x) => <option key={x} value={x}>{ACTION[x]}</option>)}</select></label>
      </div>
      {filled.map((d, i) => (
        <fieldset className="aws-groups waf-statement" key={i}>
          <legend>Statement {i + 1}{i > 0 && " (AND)"}</legend>
          <div className="form-grid">
            <label>Inspect<select value={d.type} onChange={(e) => set(i, { type: e.target.value as Draft["type"] })}><option value="string">A part of the request, for a string</option><option value="sql-injection">A part of the request, for SQL injection</option><option value="cross-site-scripting">A part of the request, for cross-site scripting</option><option value="ip-set">The client's address, in an IP set</option></select></label>
            {d.type === "ip-set" ? <label>IP set<select value={d.ipSetId} onChange={(e) => set(i, { ipSetId: e.target.value })}>{!sets.length && <option value="">No IP sets for this scope yet</option>}{sets.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label> : (
              <>
                <label>Request component<select value={d.component} onChange={(e) => set(i, { component: e.target.value as Draft["component"] })}>{aws.WAF_COMPONENTS.map((x) => <option key={x} value={x}>{COMPONENT[x]}</option>)}</select></label>
                {(d.component === "single-header" || d.component === "single-query-argument") && <label>{d.component === "single-header" ? "Header name" : "Query parameter name"}<input className="mono" value={d.name} onChange={(e) => set(i, { name: e.target.value })} placeholder={d.component === "single-header" ? "User-Agent" : "q"} /></label>}
                {d.type === "string" && <><label>Match type<select value={d.match} onChange={(e) => set(i, { match: e.target.value as aws.WafStringMatch })}>{aws.WAF_STRING_MATCHES.map((x) => <option key={x} value={x}>{MATCH[x]}</option>)}</select></label><label>String to match<input className="mono" value={d.search} onChange={(e) => set(i, { search: e.target.value })} placeholder="/admin" /></label></>}
              </>
            )}
          </div>
          {d.type !== "ip-set" && aws.WAF_TRANSFORMATIONS.map((x) => <label key={x}><input type="checkbox" className="aws-check" checked={d.transformations.includes(x)} onChange={(e) => set(i, { transformations: aws.WAF_TRANSFORMATIONS.filter((y) => (y === x ? e.target.checked : d.transformations.includes(y))) })} /> {TRANSFORMATION[x]} first</label>)}
          <label><input type="checkbox" className="aws-check" checked={d.negated} onChange={(e) => set(i, { negated: e.target.checked })} /> Negate this statement (NOT)</label>
          {drafts.length > 1 && <button type="button" className="link" aria-label={`Remove statement ${i + 1}`} onClick={() => setDrafts(drafts.filter((_, k) => k !== i))}>Remove</button>}
        </fieldset>
      ))}
      <p className="hint">AWS WAF looks at the request as the client sent it: matches are case-sensitive, and <code>%20</code> isn't a space until you add URL decode. Transformations go in the order shown, and each costs 10 WCUs. A request without the part you inspect doesn't match. The body is inspected up to {aws.WAF_BODY_LIMITS[scope] / 1024} KB. {!sets.length && <>For addresses, <a href={awsHref("ipsets")}>create an IP set</a> for {scope === "cloudfront" ? "CloudFront" : "regional resources"} first.</>}</p>
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={() => setDrafts([...drafts, newDraft()])}>Add statement (AND)</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

// -- IP sets

const lines = (s: string) => s.split(/[\s,]+/).filter(Boolean);

export function IpSetsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "IP sets" }]} title="IP sets" type="AWS WAF: addresses to use in the rules of web ACLs" icon="i-pl"
      commands={<Cmd onClick={() => setCreating(true)}>Create IP set</Cmd>}>
      <Equivalent cloud="aws" page="ipsets" />
      {creating && <CreateIpSet onClose={() => setCreating(false)} />}
      {t.ipSets.length === 0 ? <Empty>No IP sets yet. Create one with the addresses you want to allow or block, then name it in a web ACL's rule.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>Scope</th><th>Addresses</th><th>Used by</th></tr></thead>
          <tbody>{t.ipSets.map((s) => <tr key={s.id}><td><a href={awsHref("ipsets", s.id)}>{s.name}</a></td><td>{SCOPE[aws.scopeOf(s)]}</td><td className="mono">{s.addresses.join(", ") || "None"}</td><td>{aws.webAclsUsing(t, s.id).map((a) => a.name).join(", ") || "No web ACL"}</td></tr>)}</tbody>
        </table></div>
      )}
      <p className="hint">IP sets are for web ACLs. For security groups and route tables there are <a href={awsHref("prefixlists")}>prefix lists</a>.</p>
    </BladeLayout>
  );
}

const ADDRESS_HINT = "One on each line, in CIDR notation: 192.0.2.44/32 for a single address. Any range except /0. IPv6 isn't simulated.";

function CreateIpSet({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [addresses, setAddresses] = useState("");
  const [scope, setScope] = useState<aws.WafScope>("regional");
  const submit = () => { const id = run((d) => aws.createIpSet(d, { name, scope, addresses: lines(addresses) })); if (id) window.location.hash = awsHref("ipsets", String(id)); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create IP set</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>IP set name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="office" /></label>
        <ScopeSelect value={scope} onChange={setScope} />
        <label>IP addresses<textarea className="mono" rows={3} value={addresses} onChange={(e) => setAddresses(e.target.value)} placeholder="192.0.2.0/24" /></label>
      </div>
      <p className="hint">{ADDRESS_HINT} The name and the resource type can't be changed later: a web ACL can only use IP sets of its own kind.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create IP set</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function IpSetPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const s = t.ipSets.find((x) => x.id === id);
  const [text, setText] = useState(s?.addresses.join("\n") ?? "");
  if (!s) return <AwsNotFound what="IP set" page="ipsets" list="IP sets" />;
  const users = aws.webAclsUsing(t, id);
  return (
    <AwsBlade page="ipsets" list="IP sets" resource={s} type="IP set" icon="i-pl" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<DeleteButton label="Delete IP set" back={awsHref("ipsets")} run={run} action={(d) => aws.deleteIpSet(d, id)} confirmText={`Delete ${s.name}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[["Name", s.name], ["ID", <span className="mono">{s.id}</span>], ["Scope", SCOPE[aws.scopeOf(s)]], ["IP version", "IPv4"], ["Addresses", String(s.addresses.length)],
            ["Used by", users.length ? users.map((a, n) => <span key={a.id}>{n > 0 && ", "}<a href={awsHref("webacls", a.id, "rules")}>{a.name}</a></span>) : "No web ACL"]]} />
          <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setIpSetAddresses(d, id, lines(text))); }}>
            <label>IP addresses<textarea className="mono" rows={5} value={text} onChange={(e) => setText(e.target.value)} /></label>
            <p className="hint">{ADDRESS_HINT} Every rule that names this set follows the change.</p>
            <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
          </form>
        </>
      )}
    </AwsBlade>
  );
}
