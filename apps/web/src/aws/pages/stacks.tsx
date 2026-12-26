// CloudFormation stacks. Names and steps follow the console: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stack.html,
// cfn-console-view-stack-data-resources.html (the tabs) and cfn-console-delete-stack.html, same guide.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Toggle } from "../../shared/ui";
import { STACK_SAMPLES } from "../stackSamples";
import { useAwsStore } from "../store";
import { AwsNotFound, Refusal, useAction } from "../ui";

/** The status codes, as they are. */
function State({ of }: { of: string }) {
  const kind = /FAILED|ROLLBACK/.test(of) ? "bad" : /^(CREATE|UPDATE)_COMPLETE$/.test(of) ? "good" : "neutral";
  return <span className={`status ${kind}`}>{of}</span>;
}
/** view-stack-events.html, in short. */
const MEANING: Record<aws.CfnStack["status"], string> = {
  CREATE_COMPLETE: "Everything in the template was created.",
  CREATE_FAILED: "Something failed, and what had been created was kept, as you asked. Look at the reasons, then delete the stack.",
  ROLLBACK_COMPLETE: "Something failed, so everything that had been created was deleted again. All you can do with this stack now is delete it: then its name is free, and you can try again.",
  ROLLBACK_FAILED: "Something failed, and then something couldn't be deleted. Look at the reasons, then delete the stack.",
  DELETE_FAILED: "Something couldn't be deleted. The rest is gone. Take away what's in the way, or keep the resource, and delete the stack again.",
  DELETE_COMPLETE: "The stack is deleted. Resources with the status DELETE_SKIPPED were kept, and still exist.",
};

const PAGES: [keyof aws.AwsTopology, string][] = [
  ["vpcs", "vpcs"], ["subnets", "subnets"], ["routeTables", "routetables"], ["securityGroups", "securitygroups"], ["networkAcls", "networkacls"], ["prefixLists", "prefixlists"], ["dhcpOptions", "dhcpoptions"], ["internetGateways", "internetgateways"], ["natGateways", "natgateways"], ["peeringConnections", "peerings"],
  ["transitGateways", "transitgateways"], ["transitGatewayAttachments", "tgwattachments"], ["transitGatewayDxAttachments", "tgwattachments"], ["transitGatewayRouteTables", "tgwroutetables"], ["resourceShares", "resourceshares"], ["customerGateways", "customergateways"], ["vpnGateways", "vpngateways"], ["vpnConnections", "vpnconnections"],
  ["dxConnections", "directconnect"], ["virtualInterfaces", "virtualinterfaces"], ["dxGateways", "dxgateways"], ["instances", "instances"], ["elasticIps", "elasticips"], ["vpcEndpoints", "endpoints"], ["buckets", "buckets"], ["hostedZones", "hostedzones"], ["resolverEndpoints", "resolverendpoints"], ["resolverRules", "resolverrules"],
  ["loadBalancers", "loadbalancers"], ["targetGroups", "targetgroups"], ["webAcls", "webacls"], ["ipSets", "ipsets"], ["distributions", "distributions"], ["networkFirewalls", "firewalls"], ["firewallPolicies", "firewallpolicies"], ["firewallRuleGroups", "rulegroups"], ["iamUsers", "iamusers"], ["iamPolicies", "iampolicies"], ["iamRoles", "iamroles"],
];
/** The page of something in the network, while it's there. */
function pageOf(t: aws.AwsTopology, id: string | undefined): string | undefined {
  const page = id && PAGES.find(([list]) => (t[list] as aws.Resource[]).some((r) => r.id === id))?.[1];
  return page ? awsHref(page, id) : undefined;
}

export function StacksPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false), [deleted, setDeleted] = useState(false);
  const shown = t.stacks.filter((s) => aws.isDeleted(s) === deleted), others = t.stacks.length - shown.length;
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Stacks" }]} title="Stacks" type="AWS CloudFormation: resources made from a template, and kept together" icon="i-code"
      commands={<Cmd onClick={() => setCreating(true)}>Create stack</Cmd>}>
      <Equivalent cloud="aws" page="stacks" />
      {creating && <CreateStack onClose={() => setCreating(false)} />}
      <div className="segmented" role="group" aria-label="Filter status">
        <button type="button" aria-pressed={!deleted} onClick={() => setDeleted(false)}>Active</button>
        <button type="button" aria-pressed={deleted} onClick={() => setDeleted(true)}>Deleted</button>
      </div>
      {shown.length === 0 ? <Empty>{deleted ? "No deleted stacks." : <>No stacks{others ? " that aren't deleted" : " yet"}. Create one from a template: everything in it is made at once, in the right order, and deleted together.</>}</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Stack name</th><th>Status</th><th>Resources</th><th>Description</th></tr></thead>
            <tbody>{shown.map((s) => <tr key={s.id}><td><a href={awsHref("stacks", s.id)}>{s.name}</a></td><td><State of={s.status} /></td><td>{s.resources.length}</td><td>{s.description || "–"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">A stack works on this network, next to what's there. To start a new sandbox from a template instead, use <a href={awsHref()}>Console Home</a>. {deleted && "AWS shows deleted stacks for 90 days, and PacketWalk the last ten. "}Updates, change sets and drift aren't simulated yet.</p>
    </BladeLayout>
  );
}

function CreateStack({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [name, setName] = useState(STACK_SAMPLES[0].name), [template, setTemplate] = useState(STACK_SAMPLES[0].template);
  const [values, setValues] = useState<Record<string, string>>({});
  const [preserve, setPreserve] = useState(false), [protect, setProtect] = useState(false), [iam, setIam] = useState(false);
  const read = aws.previewTemplate(t, template);
  /** What the parameter has now: what was typed, or its default. For a choice, what the list shows. */
  const valueOf = (p: aws.ParameterInfo): string | undefined => values[p.key] ?? p.default ?? (p.isList ? undefined : p.allowed[0] ?? p.existing?.[0]?.id);
  const send = () => {
    const parameters = Object.fromEntries(read.parameters.flatMap((p) => { const v = valueOf(p); return v === undefined ? [] : [[p.key, v]]; }));
    const id = run((d) => aws.createStack(d, { name, template, parameters, preserve, terminationProtection: protect, acknowledgeIam: iam }));
    if (id) window.location.hash = awsHref("stacks", String(id));
  };
  const pick = (text: string, as?: string) => { setTemplate(text); if (as) setName(as); setValues({}); setIam(false); clear(); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <h2>Create stack</h2>
      <h3>Specify template</h3>
      <div className="actions" role="group" aria-label="Example templates">
        {STACK_SAMPLES.map((x) => <button key={x.id} type="button" className="cmd" title={x.about} onClick={() => pick(x.template, x.name)}>{x.label}</button>)}
      </div>
      <p className="hint">{STACK_SAMPLES.find((x) => x.template === template)?.about ?? "Your own template, in YAML."}</p>
      <label className="sr-only" htmlFor="stack-template">Template</label>
      <textarea id="stack-template" className="qb-text" spellCheck={false} rows={14} value={template} onChange={(e) => pick(e.target.value)} />
      {read.error && <div className="banner bad" role="status">Line {read.error.line}: {read.error.message}</div>}
      <h3 className="aws-after">Specify stack details</h3>
      <div className="form-grid">
        <label>Stack name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={aws.STACK_LIMITS.nameLength} /></label>
        {read.parameters.map((p) => {
          const v = valueOf(p) ?? "", change = (x: string) => setValues((all) => ({ ...all, [p.key]: x })), choices = p.isList ? [] : p.allowed.length ? p.allowed.map((x) => ({ id: x, label: x })) : (p.existing ?? []).map((x) => ({ id: x.id, label: labelOfChoice(t, x) }));
          return (
            <label key={p.key} className="stack-param">{p.key}
              {choices.length ? <select value={v} onChange={(e) => change(e.target.value)}>{!choices.some((c) => c.id === v) && <option value={v}>{v || "Choose one"}</option>}{choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</select>
                : <input type={p.noEcho ? "password" : "text"} autoComplete="off" value={v} onChange={(e) => change(e.target.value)} />}
              <small className="hint">{[p.description, p.existing && !p.existing.length ? "This account has none yet." : "", p.isList ? "More than one: separate them with commas." : ""].filter(Boolean).join(" ")}</small>
            </label>
          );
        })}
      </div>
      <h3>Configure stack options</h3>
      <fieldset className="aws-groups"><legend>Behavior on provisioning failure</legend>
        <label><input type="radio" className="aws-check" name="on-failure" checked={!preserve} onChange={() => setPreserve(false)} /> <span>Roll back all stack resources</span></label>
        <label><input type="radio" className="aws-check" name="on-failure" checked={preserve} onChange={() => setPreserve(true)} /> <span>Preserve successfully provisioned resources</span></label>
      </fieldset>
      <Toggle label="Termination protection" checked={protect} onChange={setProtect} />
      {read.iam && <label className="aws-tick"><input type="checkbox" className="aws-check" checked={iam} onChange={(e) => setIam(e.target.checked)} /> <span>I acknowledge that this template may create IAM resources</span></label>}
      <Refusal error={error} onDismiss={clear} />
      <div className="actions"><button className="cmd primary" type="submit" disabled={!!read.error}>Submit</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}
/** "app (vpc-0a1b...)": lists have resources by id, and zones are only names. */
function labelOfChoice(t: aws.AwsTopology, x: NonNullable<aws.ParameterInfo["existing"]>[number]): string {
  if (x.list === "zones") return x.id;
  const r = (t[x.list] as aws.Resource[]).find((y) => y.id === x.id);
  return r ? aws.labelOf(r) : x.id;
}

const TABS = [{ key: "info", label: "Stack info" }, { key: "events", label: "Events" }, { key: "resources", label: "Resources" }, { key: "outputs", label: "Outputs" }, { key: "parameters", label: "Parameters" }, { key: "template", label: "Template" }];
const table = (heads: string[], rows: ReactNode[]) => <div className="grid-wrap"><table className="grid"><thead><tr>{heads.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>{rows}</tbody></table></div>;

export function StackPage({ id, tab = "info" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const s = t.stacks.find((x) => x.id === id);
  if (!s) return <AwsNotFound what="stack" page="stacks" list="Stacks" />;
  const deleted = aws.isDeleted(s), failed = s.status === "DELETE_FAILED";
  // Its page stays: what happened is on the Events tab.
  const remove = () => {
    if (confirm(`Delete the stack ${s.name}, and everything it made? Resources with a DeletionPolicy of Retain stay.`) && run((d) => aws.deleteStack(d, id))) window.location.hash = awsHref("stacks", id, "events");
  };
  const link = (r: aws.StackResource) => { const to = pageOf(t, r.id); return to ? <a className="mono" href={to}>{r.physicalId}</a> : <span className="mono">{r.physicalId || "–"}</span>; };
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Stacks", to: awsHref("stacks") }, { label: s.name }]} title={s.name} type={`Stack ${s.id}`} icon="i-code" menu={TABS} active={tab} tabHref={(x) => awsHref("stacks", id, x)}
      commands={deleted ? undefined : <><Cmd onClick={remove}>{failed ? "Retry delete" : "Delete"}</Cmd><Cmd onClick={() => run((d) => aws.setTerminationProtection(d, id, !s.terminationProtection))}>{s.terminationProtection ? "Deactivate" : "Activate"} termination protection</Cmd></>}>
      <Refusal error={error} onDismiss={clear} />
      {!TABS.some((x) => x.key === tab) && <Empty>There's no tab at this address.</Empty>}
      {tab === "info" && (
        <>
          <Essentials rows={[
            ["Stack ID", <span className="mono">{aws.stackId(s, aws.currentAccountId(t))}</span>], ["Status", <State of={s.status} />], ...(s.reason ? [["Status reason", s.reason] as [string, ReactNode]] : []),
            ["Description", s.description || "–"], ["Termination protection", s.terminationProtection ? "Activated" : "Deactivated"], ["Resources", s.resources.length],
          ]} />
          <p className="aws-after">{MEANING[s.status]}</p>
          {failed && <KeepForm key={s.events.length} stack={s} run={run} />}
          {s.notes.length > 0 && <div className="banner info"><strong>What PacketWalk left out or filled in</strong><ul>{s.notes.map((n) => <li key={n}>{n}</li>)}</ul></div>}
        </>
      )}
      {tab === "events" && (
        <>
          <p className="hint">The newest is at the top. PacketWalk does everything at once, so there are no times. On AWS this takes minutes, and what doesn't depend on each other happens side by side.</p>
          {table(["Logical ID", "Status", "Status reason", "Type"], [...s.events].reverse().map((e, i) => <tr key={i}><td>{e.logicalId}</td><td><State of={e.status} /></td><td className="aws-long">{e.reason ?? "–"}</td><td className="mono">{e.type}</td></tr>))}
        </>
      )}
      {tab === "resources" && table(["Logical ID", "Physical ID", "Type", "Status", "Status reason"], s.resources.map((r) => <tr key={r.logicalId}><td>{r.logicalId}</td><td>{link(r)}</td><td className="mono">{r.type}</td><td><State of={r.status} /></td><td className="aws-long">{r.reason ?? "–"}</td></tr>))}
      {tab === "outputs" && (s.outputs.length ? table(["Key", "Value", "Description", "Export name"], s.outputs.map((o) => <tr key={o.key}><td>{o.key}</td><td className="mono">{o.value}</td><td>{o.description ?? "–"}</td><td>{o.exportName ?? "–"}</td></tr>)) : <Empty>No outputs. {/^CREATE_COMPLETE$/.test(s.status) ? "The template has no Outputs section." : "A stack has them once it has been created."}</Empty>)}
      {tab === "parameters" && (s.parameters.length ? table(["Key", "Value"], s.parameters.map((p) => <tr key={p.key}><td>{p.key}</td><td className="mono">{p.noEcho ? "****" : p.value}</td></tr>)) : <Empty>The template has no parameters.</Empty>)}
      {tab === "template" && <pre className="code" tabIndex={0} aria-label={`Template of ${s.name}`}><code>{s.template}</code></pre>}
    </BladeLayout>
  );
}

/** "Retry delete" with its two options: cfn-console-delete-stack.html. */
function KeepForm({ stack: s, run }: { stack: aws.CfnStack; run: ReturnType<typeof useAction>["run"] }) {
  const failed = s.resources.filter((r) => r.status === "DELETE_FAILED");
  const [retain, setRetain] = useState<string[]>([]);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.deleteStack(d, s.id, { retain })); }}>
      <h2>Delete this stack but retain resources</h2>
      <ul>{failed.map((r) => <li key={r.logicalId}><strong>{r.logicalId}</strong>: {r.reason}</li>)}</ul>
      <fieldset className="aws-groups"><legend>Resources to retain</legend>
        {failed.map((r) => <label key={r.logicalId}><input type="checkbox" className="aws-check" checked={retain.includes(r.logicalId)} onChange={(e) => setRetain(e.target.checked ? [...retain, r.logicalId] : retain.filter((x) => x !== r.logicalId))} /> <span>{r.logicalId}</span></label>)}
      </fieldset>
      <p className="hint">They stay in your network, and no stack looks after them any more. Force delete keeps everything that failed, and what that needs.</p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={!retain.length}>Delete and retain these</button><button className="cmd" type="button" onClick={() => run((d) => aws.deleteStack(d, s.id, { force: true }))}>Force delete this entire stack</button></div>
    </form>
  );
}
