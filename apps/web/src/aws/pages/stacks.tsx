// CloudFormation stacks. Names and steps follow the console: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stack.html,
// cfn-console-view-stack-data-resources.html (the tabs), cfn-console-delete-stack.html, using-cfn-updating-stacks-changesets-create.html and -view.html, detect-drift-stack.html and detect-drift-resource.html, same guide.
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
/** using-cfn-stack-drift.html, "Drift detection status codes". */
function Drift({ of }: { of: aws.ResourceDrift["status"] | aws.StackDrift["status"] }) {
  return <span className={`status ${of === "IN_SYNC" ? "good" : of === "NOT_CHECKED" || of === "UNKNOWN" ? "neutral" : "bad"}`}>{of}</span>;
}
/** view-stack-events.html, in short. */
const MEANING: Record<aws.CfnStack["status"], string> = {
  REVIEW_IN_PROGRESS: "The stack has a change set, and no template or resources yet. Execute the change set to create it.",
  CREATE_COMPLETE: "Everything in the template was created.",
  CREATE_FAILED: "Something failed, and what had been created was kept, as you asked. Look at the reasons, then delete the stack.",
  ROLLBACK_COMPLETE: "Something failed, so everything that had been created was deleted again. All you can do with this stack now is delete it: then its name is free, and you can try again.",
  ROLLBACK_FAILED: "Something failed, and then something couldn't be deleted. Look at the reasons, then delete the stack.",
  UPDATE_COMPLETE: "The stack is as its template says.",
  UPDATE_ROLLBACK_COMPLETE: "The last update failed, so everything it had changed was put back. The stack still has the template from before, and you can update it again. The reason is on the Events tab.",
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
            <thead><tr><th>Stack name</th><th>Status</th><th>Drift status</th><th>Resources</th><th>Description</th></tr></thead>
            <tbody>{shown.map((s) => <tr key={s.id}><td><a href={awsHref("stacks", s.id)}>{s.name}</a></td><td><State of={s.status} /></td><td><Drift of={s.drift?.status ?? "NOT_CHECKED"} /></td><td>{s.resources.length}</td><td>{s.description || "–"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">A stack works on this network, next to what's there. To start a new sandbox from a template instead, use <a href={awsHref()}>Console Home</a>. {deleted && "AWS shows deleted stacks for 90 days, and PacketWalk the last ten. "}Detect drift on a stack's page to see what was changed by hand.</p>
    </BladeLayout>
  );
}

function CreateStack({ onClose }: { onClose: () => void }) {
  const { error, run, clear } = useAction();
  const [name, setName] = useState(STACK_SAMPLES[0].name), [preserve, setPreserve] = useState(false), [protect, setProtect] = useState(false);
  const f = useTemplate(STACK_SAMPLES[0].template);
  const send = () => {
    const id = run((d) => aws.createStack(d, { name, ...f.input(), preserve, terminationProtection: protect }));
    if (id) window.location.hash = awsHref("stacks", String(id));
  };
  const review = () => {
    const id = run((d) => aws.createNewStackChangeSet(d, { stackName: name, name: "create", ...f.input() }));
    if (id) window.location.hash = awsHref("stacks", String(id), "changesets");
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <h2>Create stack</h2>
      <h3>Specify template</h3>
      <div className="actions" role="group" aria-label="Example templates">
        {STACK_SAMPLES.map((x) => <button key={x.id} type="button" className="cmd" title={x.about} onClick={() => { f.pick(x.template); setName(x.name); clear(); }}>{x.label}</button>)}
      </div>
      <p className="hint">{STACK_SAMPLES.find((x) => x.template === f.template)?.about ?? "Your own template, in YAML."}</p>
      <TemplateText form={f} onChange={clear} />
      <h3 className="aws-after">Specify stack details</h3>
      <div className="form-grid">
        <label>Stack name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={aws.STACK_LIMITS.nameLength} /></label>
        <ParameterFields form={f} />
      </div>
      <h3>Configure stack options</h3>
      <RoleField form={f} />
      <fieldset className="aws-groups"><legend>Behavior on provisioning failure</legend>
        <label><input type="radio" className="aws-check" name="on-failure" checked={!preserve} onChange={() => setPreserve(false)} /> <span>Roll back all stack resources</span></label>
        <label><input type="radio" className="aws-check" name="on-failure" checked={preserve} onChange={() => setPreserve(true)} /> <span>Preserve successfully provisioned resources</span></label>
      </fieldset>
      <Toggle label="Termination protection" checked={protect} onChange={setProtect} />
      <AcknowledgeIam form={f} />
      <Refusal error={error} onDismiss={clear} />
      <div className="actions"><button className="cmd primary" type="submit" disabled={!!f.read.error}>Submit</button><button className="cmd" type="button" disabled={!!f.read.error} onClick={review}>Create change set</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

/** Update stack: directly, or by creating a change set first, and executing it later. */
function UpdateStack({ stack: s, onClose }: { stack: aws.CfnStack; onClose: () => void }) {
  const { error, run, clear } = useAction();
  const f = useTemplate(s.template, s), [name, setName] = useState(() => { let n = 1; while (s.changeSets?.some((c) => c.name === `change-${n}`)) n++; return `change-${n}`; });
  const done = (tab: string) => { onClose(); window.location.hash = awsHref("stacks", s.id, tab); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.createChangeSet(d, s.id, { name, ...f.input() }))) done("changesets"); }}>
      <h2>Update {s.name}</h2>
      <p className="hint">Change the template or a parameter. A change set shows what that would do, and changes nothing until you execute it.</p>
      <TemplateText form={f} onChange={clear} />
      <div className="form-grid aws-after">
        <ParameterFields form={f} />
        <label>Change set name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={128} /></label>
      </div>
      <RoleField form={f} stack={s} />
      <AcknowledgeIam form={f} />
      <Refusal error={error} onDismiss={clear} />
      <div className="actions">
        <button className="cmd primary" type="submit" disabled={!!f.read.error}>Create change set</button>
        <button className="cmd" type="button" disabled={!!f.read.error} onClick={() => { if (run((d) => aws.updateStack(d, s.id, f.input()))) done("events"); }}>Make a direct update</button>
        <button className="cmd" type="button" onClick={onClose}>Cancel</button>
      </div>
      <p className="hint">When an update fails, everything it changed is put back. Keeping what worked isn't simulated for updates.</p>
    </form>
  );
}

/** A template and its parameters while they're being typed. `stack`: the one that has values already. */
function useTemplate(first: string, stack?: aws.CfnStack) {
  const { topology: t } = useAwsStore();
  const [template, setTemplate] = useState(first), [values, setValues] = useState<Record<string, string>>({}), [iam, setIam] = useState(false), [role, setRole] = useState("");
  const read = aws.previewTemplate(t, template);
  const now = (p: aws.ParameterInfo) => stack?.parameters.find((x) => x.key === p.key);
  /** What the parameter has now: what was typed, what the stack has, or its default. For a choice, what the list shows. */
  const valueOf = (p: aws.ParameterInfo): string | undefined => values[p.key] ?? now(p)?.value ?? p.default ?? (p.isList ? undefined : p.allowed[0] ?? p.existing?.[0]?.id);
  return {
    template, read, iam, setIam, role, setRole, valueOf,
    /** "CloudFormation populates each parameter with the current value in the stack, with the exception of parameters declared with the NoEcho attribute" (using-cfn-updating-stacks-changesets-create.html). */
    hidden: (p: aws.ParameterInfo) => !!now(p) && p.noEcho && values[p.key] === undefined,
    setValue: (key: string, x: string) => setValues((all) => ({ ...all, [key]: x })),
    pick: (text: string) => { setTemplate(text); setValues({}); setIam(false); },
    /** Typing in the template keeps what was filled in, for a stack that's there. */
    type: (text: string) => { setTemplate(text); if (!stack) setValues({}); setIam(false); },
    input: () => ({ template, parameters: Object.fromEntries(read.parameters.flatMap((p) => { const v = valueOf(p); return v === undefined ? [] : [[p.key, v]]; })), acknowledgeIam: iam, ...(role ? { roleArn: role } : {}) }),
  };
}
type TemplateForm = ReturnType<typeof useTemplate>;
const TemplateText = ({ form: f, onChange }: { form: TemplateForm; onChange: () => void }) => (
  <>
    <label className="sr-only" htmlFor="stack-template">Template</label>
    <textarea id="stack-template" className="qb-text" spellCheck={false} rows={14} value={f.template} onChange={(e) => { f.type(e.target.value); onChange(); }} />
    {f.read.error && <div className="banner bad" role="status">Line {f.read.error.line}: {f.read.error.message}</div>}
  </>
);
const AcknowledgeIam = ({ form: f }: { form: TemplateForm }) => (f.read.iam ? <label className="aws-tick"><input type="checkbox" className="aws-check" checked={f.iam} onChange={(e) => f.setIam(e.target.checked)} /> <span>I acknowledge that this template may create IAM resources</span></label> : null);
/** "IAM role - optional" among the stack options, once there's a role that CloudFormation may assume: using-iam-servicerole.html */
function RoleField({ form: f, stack: s }: { form: TemplateForm; stack?: aws.CfnStack }) {
  const { topology: t } = useAwsStore(), roles = t.iamRoles.filter((r) => aws.trustsService(r, aws.CLOUDFORMATION));
  if (!roles.length) return null;
  return (
    <div className="form-grid">
      <label>IAM role (optional)
        <select value={f.role} onChange={(e) => f.setRole(e.target.value)}><option value="">{s?.roleArn ? "The one it has" : "None: use your own permissions"}</option>{roles.map((r) => <option key={r.id} value={aws.arnOfIdentity(r)}>{r.name}</option>)}</select>
        <small className="hint">CloudFormation uses this role's permissions for everything it does to the stack, from now on. It can't be taken away again.</small>
      </label>
    </div>
  );
}
function ParameterFields({ form: f }: { form: TemplateForm }) {
  const { topology: t } = useAwsStore();
  return (
    <>
      {f.read.parameters.map((p) => {
        const hidden = f.hidden(p), v = hidden ? "" : f.valueOf(p) ?? "", change = (x: string) => f.setValue(p.key, x), choices = p.isList ? [] : p.allowed.length ? p.allowed.map((x) => ({ id: x, label: x })) : (p.existing ?? []).map((x) => ({ id: x.id, label: labelOfChoice(t, x) }));
        return (
          <label key={p.key} className="stack-param">{p.key}
            {choices.length ? <select value={v} onChange={(e) => change(e.target.value)}>{!choices.some((c) => c.id === v) && <option value={v}>{v || "Choose one"}</option>}{choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</select>
              : <input type={p.noEcho ? "password" : "text"} autoComplete="off" value={v} onChange={(e) => change(e.target.value)} />}
            <small className="hint">{[p.description, hidden ? "Leave it empty to use the existing value." : "", p.existing && !p.existing.length ? "This account has none yet." : "", p.isList ? "More than one: separate them with commas." : ""].filter(Boolean).join(" ")}</small>
          </label>
        );
      })}
    </>
  );
}
/** "app (vpc-0a1b...)": lists have resources by id, and zones are only names. */
function labelOfChoice(t: aws.AwsTopology, x: NonNullable<aws.ParameterInfo["existing"]>[number]): string {
  if (x.list === "zones") return x.id;
  const r = (t[x.list] as aws.Resource[]).find((y) => y.id === x.id);
  return r ? aws.labelOf(r) : x.id;
}

const TABS = [{ key: "info", label: "Stack info" }, { key: "events", label: "Events" }, { key: "resources", label: "Resources" }, { key: "outputs", label: "Outputs" }, { key: "parameters", label: "Parameters" }, { key: "template", label: "Template" }, { key: "changesets", label: "Change sets" }, { key: "drifts", label: "Drifts" }];
const table = (heads: string[], rows: ReactNode[]) => <div className="grid-wrap"><table className="grid"><thead><tr>{heads.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>{rows}</tbody></table></div>;

export function StackPage({ id, tab = "info" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [updating, setUpdating] = useState(false);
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
      commands={deleted ? undefined : <>{aws.canUpdate(s) && <Cmd onClick={() => setUpdating(true)}>Update</Cmd>}{aws.canCheckDrift(s) && <Cmd onClick={() => { if (run((d) => aws.detectDrift(d, id))) window.location.hash = awsHref("stacks", id, "drifts"); }}>Detect drift</Cmd>}<Cmd onClick={remove}>{failed ? "Retry delete" : "Delete"}</Cmd><Cmd onClick={() => run((d) => aws.setTerminationProtection(d, id, !s.terminationProtection))}>{s.terminationProtection ? "Deactivate" : "Activate"} termination protection</Cmd></>}>
      <Refusal error={error} onDismiss={clear} />
      {updating && aws.canUpdate(s) && <UpdateStack key={s.events.length} stack={s} onClose={() => setUpdating(false)} />}
      {!TABS.some((x) => x.key === tab) && <Empty>There's no tab at this address.</Empty>}
      {tab === "info" && (
        <>
          <Essentials rows={[
            ["Stack ID", <span className="mono">{aws.stackId(s, aws.currentAccountId(t))}</span>], ["Status", <State of={s.status} />], ...(s.reason ? [["Status reason", s.reason] as [string, ReactNode]] : []),
            ["Drift status", <Drift of={s.drift?.status ?? "NOT_CHECKED"} />], ["Description", s.description || "–"], ["IAM role", <StackRole arn={s.roleArn} />], ["Termination protection", s.terminationProtection ? "Activated" : "Deactivated"], ["Resources", s.resources.length],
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
      {tab === "outputs" && (s.outputs.length ? table(["Key", "Value", "Description", "Export name"], s.outputs.map((o) => <tr key={o.key}><td>{o.key}</td><td className="mono">{o.value}</td><td>{o.description ?? "–"}</td><td>{o.exportName ?? "–"}</td></tr>)) : <Empty>No outputs. {/^(CREATE|UPDATE)_COMPLETE$/.test(s.status) ? "The template has no Outputs section." : "A stack has them once it has been created."}</Empty>)}
      {tab === "parameters" && (s.parameters.length ? table(["Key", "Value"], s.parameters.map((p) => <tr key={p.key}><td>{p.key}</td><td className="mono">{p.noEcho ? "****" : p.value}</td></tr>)) : <Empty>The template has no parameters.</Empty>)}
      {tab === "template" && !s.template && <Empty>No template yet: the stack only has a change set.</Empty>}
      {tab === "template" && s.template && <pre className="code" tabIndex={0} aria-label={`Template of ${s.name}`}><code>{s.template}</code></pre>}
      {tab === "changesets" && <ChangeSets stack={s} run={run} link={(r) => { const to = pageOf(t, s.resources.find((x) => x.logicalId === r.logicalId)?.id); return to ? <a className="mono" href={to}>{r.physicalId}</a> : <span className="mono">{r.physicalId ?? "–"}</span>; }} />}
      {tab === "drifts" && <Drifts stack={s} run={run} link={link} />}
    </BladeLayout>
  );
}

function StackRole({ arn }: { arn?: string }) {
  const { topology: t } = useAwsStore(), role = arn && aws.roleByArn(t, arn);
  return role ? <a href={awsHref("iamroles", role.id)}>{role.name}</a> : <>{arn ?? "None"}</>;
}

const DIFFERENCE = { ADD: "Added", REMOVE: "Removed", NOT_EQUAL: "Not equal" } as const;
/** "The Drifts page shows": detect-drift-stack.html. */
function Drifts({ stack: s, run, link }: { stack: aws.CfnStack; run: ReturnType<typeof useAction>["run"]; link: (r: aws.StackResource) => ReactNode }) {
  if (!aws.canCheckDrift(s)) return <Empty>Drift detection is for stacks that were created or updated. This one is in {s.status}.</Empty>;
  const of = (r: aws.StackResource): aws.ResourceDrift => s.drift?.resources[r.logicalId] ?? { status: "NOT_CHECKED", differences: [] }, modified = s.resources.filter((r) => of(r).status === "MODIFIED");
  return (
    <>
      <p><strong>Stack drift status:</strong> <Drift of={s.drift?.status ?? "NOT_CHECKED"} /></p>
      <p className="hint">Drift is what somebody changed outside the stack. It compares every property that the template sets with what the resource has now, so a property that isn't in the template is never drift, not even when someone changed it. {s.drift ? "This is how it was when you last chose Detect drift." : "Choose Detect drift to look."}</p>
      <h2>Resource drift status</h2>
      {table(["Logical ID", "Drift status", "Physical ID", "Type", "Actions"], s.resources.map((r) => (
        <tr key={r.logicalId}><td>{r.logicalId}</td><td><Drift of={of(r).status} />{of(r).reason && <div className="hint">{of(r).reason}</div>}</td><td>{link(r)}</td><td className="mono">{r.type}</td>
          <td>{aws.supportsDrift(r.type) ? <button type="button" className="cmd" aria-label={`Detect drift for ${r.logicalId}`} onClick={() => run((d) => aws.detectDrift(d, s.id, r.logicalId))}>Detect drift for resource</button> : "Not supported"}</td></tr>
      )))}
      {modified.map((r) => (
        <section key={r.logicalId} className="panel aws-after" aria-label={`Drift details of ${r.logicalId}`}>
          <h2>{r.logicalId}: drift details</h2>
          {table(["Property", "Change", "Expected value", "Current value"], of(r).differences.map((d) => (
            <tr key={`${d.path} ${d.type}`}><td className="mono">{d.path}</td><td>{DIFFERENCE[d.type]}</td><td className="mono aws-long">{d.expected ?? "–"}</td><td className="mono aws-long">{d.actual ?? (d.type === "NOT_EQUAL" ? "Different: see the resource's page" : "–")}</td></tr>
          )))}
        </section>
      ))}
      <p className="hint">To resolve drift, change the resource back by hand, or put the change in the template and update the stack. An ordinary change set doesn't show drift: it compares the new template with the previous one. AWS also has drift-aware change sets, which compare with the resources as well. PacketWalk doesn't have those.</p>
    </>
  );
}

/** What a change does, in words: API_ResourceChange.html (Replacement, PolicyAction). */
const POLICY: Record<NonNullable<aws.ResourceChange["policyAction"]>, string> = { Delete: "The resource is deleted", Retain: "The resource is kept, outside the stack", ReplaceAndDelete: "Replaced, and the old one is deleted", ReplaceAndRetain: "Replaced, and the old one is kept, outside the stack" };
const REPLACEMENT = { True: "bad", Conditional: "neutral", False: "good" } as const;
/** One row for each property. A parameter that changed gives two details for the same one, of which the static one says more: using-cfn-updating-stacks-changesets-samples.html */
const rowsOf = (c: aws.ResourceChange) => c.details.filter((d) => !(d.evaluation === "Dynamic" && d.changeSource === "DirectModification" && c.details.some((x) => x !== d && x.target.name === d.target.name && x.target.attribute === d.target.attribute)));
const SOURCE = { DirectModification: "The template was edited", ParameterReference: "The parameter", ResourceReference: "Refers to", ResourceAttribute: "Uses" } as const;
function ChangeSets({ stack: s, run, link }: { stack: aws.CfnStack; run: ReturnType<typeof useAction>["run"]; link: (r: aws.ResourceChange) => ReactNode }) {
  if (!s.changeSets?.length) return <Empty>No change sets. {aws.canUpdate(s) ? "Choose Update to create one: it shows what a new template or parameter would do, before anything changes. An update deletes them all." : "This stack can't be updated."}</Empty>;
  return (
    <>
      {s.changeSets.map((c) => (
        <section key={c.id} className="panel" aria-label={`Change set ${c.name}`}>
          <h2>{c.name}</h2>
          {c.description && <p>{c.description}</p>}
          <p><State of={c.status} /> {c.reason ?? `${c.changes.length} ${c.changes.length === 1 ? "resource changes" : "resources change"}.`}</p>
          {c.changes.length > 0 && table(["Action", "Logical ID", "Replacement", "What happens", "Physical ID", "Resource type"], c.changes.map((r) => (
            <tr key={r.logicalId}><td>{r.action}</td><td>{r.logicalId}</td><td>{r.replacement ? <span className={`status ${REPLACEMENT[r.replacement]}`}>{r.replacement}</span> : "–"}</td>
              <td className="aws-long">{r.policyAction ? `${POLICY[r.policyAction]}.` : r.action === "Add" ? "A new resource." : r.replacement === "Conditional" ? "It may be replaced: that's only known once the change set is executed." : "Updated in place."}</td><td>{link(r)}</td><td className="mono">{r.type}</td></tr>
          )))}
          {c.changes.some((r) => r.details.length) && (
            <details className="aws-after"><summary>Property-level changes</summary>
              {table(["Logical ID", "Property", "Requires recreation", "Why", "Before value", "After value"], c.changes.flatMap((r) => rowsOf(r).map((d, i) => (
                <tr key={`${r.logicalId}-${i}`}><td>{r.logicalId}</td><td>{d.target.name ?? d.target.attribute}</td><td>{d.target.requiresRecreation}</td><td>{SOURCE[d.changeSource]}{d.causingEntity ? ` ${d.causingEntity}` : ""}</td><td className="mono aws-long">{d.target.before ?? "–"}</td><td className="mono aws-long">{d.target.after ?? (d.evaluation === "Dynamic" ? "Known after it's executed" : "–")}</td></tr>
              ))))}
            </details>
          )}
          <div className="actions aws-after">
            {c.executionStatus === "AVAILABLE" && (aws.canUpdate(s) || s.status === "REVIEW_IN_PROGRESS") && <button className="cmd primary" type="button" onClick={() => { if (run((d) => aws.executeChangeSet(d, s.id, c.id))) window.location.hash = awsHref("stacks", s.id, "events"); }}>Execute change set</button>}
            <button className="cmd" type="button" onClick={() => run((d) => aws.deleteChangeSet(d, s.id, c.id))}>Delete change set</button>
          </div>
        </section>
      ))}
      <p className="hint">Executing one deletes all change sets of the stack. A change set doesn't promise that the update will work: a name that's taken or a quota shows up when it's executed.</p>
    </>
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
