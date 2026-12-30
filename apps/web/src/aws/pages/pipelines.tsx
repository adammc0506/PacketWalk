// CodePipeline pipelines. Names follow the console: https://docs.aws.amazon.com/codepipeline/latest/userguide/pipelines-create.html ("Create pipeline", "New service role"), approvals-approve-or-reject.html ("Review", "Approve", "Reject", "Submit"), pipelines-stop.html and stage-retry.html, same guide.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Toggle } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, useAction } from "../ui";

type Run = ReturnType<typeof useAction>["run"];
function State({ of }: { of: string }) {
  const kind = of === "Succeeded" ? "good" : of === "Failed" ? "bad" : "neutral";
  return <span className={`status ${kind}`}>{of}</span>;
}
const TRIGGER = { CreatePipeline: "The pipeline was created", StartPipelineExecution: "Release change", CloudWatchEvent: "A commit" } as const;
const KIND: Record<aws.PipelineAction["kind"], string> = { source: "AWS CodeCommit", "change-set": "AWS CloudFormation: create or replace a change set", approval: "Manual approval", execute: "AWS CloudFormation: execute a change set" };
const short = (id: string) => id.slice(0, 8);
const commitOf = (e: aws.PipelineExecution) => (e.commit ? <><span className="mono" title={e.commit.id}>{short(e.commit.id)}</span> {e.commit.message}</> : "–");

export function PipelinesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Pipelines" }]} title="Pipelines" type="AWS CodePipeline: from a commit to a deployed stack" icon="i-devops"
      commands={<Cmd onClick={() => setCreating(true)}>Create pipeline</Cmd>}>
      <Equivalent cloud="aws" page="pipelines" />
      {creating && <PipelineForm onClose={() => setCreating(false)} />}
      {t.pipelines.length === 0 ? <Empty>No pipelines yet. A pipeline takes a CloudFormation template from a <a href={awsHref("repositories")}>repository</a>, shows what it would change, waits for an approval, and deploys it.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Latest execution status</th><th>Latest source revision</th><th>Started by</th></tr></thead>
            <tbody>{t.pipelines.map((p) => <tr key={p.id}><td><a href={awsHref("pipelines", p.id)}>{p.name}</a></td><td><State of={p.executions[0].status} /></td><td>{commitOf(p.executions[0])}</td><td>{TRIGGER[p.executions[0].trigger.type]}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">Simulated here: a CodeCommit source, CloudFormation change sets and manual approvals. On AWS a pipeline also needs an S3 bucket for its artifacts, and its role needs access to that. PacketWalk doesn't check either, and the <a href={awsHref("export")}>export</a> adds what's missing.</p>
    </BladeLayout>
  );
}

const NEW = "new";

/** Create pipeline, and Edit for one that's there. */
function PipelineForm({ pipeline: p, onClose }: { pipeline?: aws.Pipeline; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const was = p && aws.standardSettings(p.stages), trusted = (service: string) => t.iamRoles.filter((r) => aws.trustsService(r, service)), arn = aws.arnOfIdentity;
  const forStacks = trusted(aws.CLOUDFORMATION), forPipeline = trusted(aws.CODEPIPELINE);
  const [name, setName] = useState("network"), [service, setService] = useState(p?.roleArn ?? NEW), [repositoryName, setRepository] = useState(was?.repositoryName ?? t.repositories[0]?.name ?? "");
  const files = t.repositories.find((r) => r.name === repositoryName)?.files.map((f) => f.path) ?? [];
  const [typed, setTemplate] = useState(was?.templatePath), [configurationPath, setConfiguration] = useState(was?.configurationPath ?? ""), [stackName, setStack] = useState(was?.stackName ?? "network"), [roleArn, setRole] = useState(was?.roleArn ?? (forStacks[0] ? arn(forStacks[0]) : ""));
  const [iam, setIam] = useState(!!was?.acknowledgeIam), [approve, setApprove] = useState(was ? !!was.approval : true), [comments, setComments] = useState(was?.approval?.comments ?? ""), [separate, setSeparate] = useState(!!was?.separate);
  const templatePath = typed ?? files.find((f) => /\.ya?ml$/.test(f)) ?? files[0] ?? "";
  const missing = [
    ...(t.repositories.length ? [] : [<>A <a href={awsHref("repositories")}>repository</a> with a CloudFormation template in it.</>]),
    ...(forStacks.length ? [] : [<>A <a href={awsHref("iamroles")}>role</a> that CloudFormation may assume, with permission to make what's in the template. Under Who's trusted, choose AWS service: CloudFormation.</>]),
  ];
  const submit = () => {
    const stages = aws.standardStages({ repositoryName, stackName: stackName.trim(), templatePath, configurationPath, roleArn, acknowledgeIam: iam, ...(approve ? { approval: { comments } } : {}), separate });
    if (p) { if (run((d) => aws.updatePipeline(d, p.id, { roleArn: service, stages }))) onClose(); return; }
    const id = run((d) => aws.createPipeline(d, { name, stages, ...(service === NEW ? {} : { roleArn: service }) }));
    if (id) window.location.hash = awsHref("pipelines", String(id));
  };
  const option = (r: aws.IamRole) => <option key={r.id} value={arn(r)}>{r.name}</option>, file = (f: string) => <option key={f} value={f}>{f}</option>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>{p ? `Edit ${p.name}` : "Create pipeline"}</h2>
      {missing.length > 0 && <div className="banner info"><strong>You need this first</strong><ul>{missing.map((m, i) => <li key={i}>{m}</li>)}</ul></div>}
      <h3>Pipeline settings</h3>
      <div className="form-grid">
        {!p && <label>Pipeline name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={aws.PIPELINE_LIMITS.nameLength} /></label>}
        <label>Service role<select value={service} onChange={(e) => setService(e.target.value)}>{!p && <option value={NEW}>New service role</option>}{p && !forPipeline.some((r) => arn(r) === service) && <option value={service}>{service}</option>}{forPipeline.map(option)}</select></label>
      </div>
      <h3>Source</h3>
      <div className="form-grid">
        <label>Repository name<select value={repositoryName} onChange={(e) => { setRepository(e.target.value); setTemplate(undefined); setConfiguration(""); }} required>{!t.repositories.some((r) => r.name === repositoryName) && <option value={repositoryName}>{repositoryName || "None yet"}</option>}{t.repositories.map((r) => <option key={r.id} value={r.name}>{r.name}</option>)}</select></label>
      </div>
      <h3>Deploy</h3>
      <div className="form-grid">
        <label>Stack name<input value={stackName} onChange={(e) => setStack(e.target.value)} required maxLength={aws.STACK_LIMITS.nameLength} /></label>
        <label>Template<select value={templatePath} onChange={(e) => setTemplate(e.target.value)} required>{!files.includes(templatePath) && <option value={templatePath}>{templatePath || "None yet"}</option>}{files.map(file)}</select></label>
        <label>Template configuration (optional)<select value={configurationPath} onChange={(e) => setConfiguration(e.target.value)}><option value="">None: use the defaults of the parameters</option>{configurationPath && !files.includes(configurationPath) && <option value={configurationPath}>{configurationPath}</option>}{files.filter((f) => f.endsWith(".json")).map(file)}</select></label>
        <label>Role for CloudFormation<select value={roleArn} onChange={(e) => setRole(e.target.value)} required>{!forStacks.some((r) => arn(r) === roleArn) && <option value={roleArn}>{roleArn || "None yet"}</option>}{forStacks.map(option)}</select></label>
      </div>
      <label className="aws-tick"><input type="checkbox" className="aws-check" checked={iam} onChange={(e) => setIam(e.target.checked)} /> <span>The template may create IAM resources (CAPABILITY_NAMED_IAM)</span></label>
      <Toggle label="Manual approval before the change set is executed" checked={approve} onChange={setApprove} />
      {approve && <div className="form-grid"><label>Comments for the reviewer (optional)<input value={comments} onChange={(e) => setComments(e.target.value)} maxLength={aws.PIPELINE_LIMITS.value} placeholder="Look for replacements in the change set" /></label></div>}
      <fieldset className="aws-groups"><legend>Stages after the source</legend>
        <label><input type="radio" className="aws-check" name="stages" checked={!separate} onChange={() => setSeparate(false)} /> <span>One stage with all of it. A newer commit waits until this one is approved or rejected.</span></label>
        <label><input type="radio" className="aws-check" name="stages" checked={separate} onChange={() => setSeparate(true)} /> <span>A stage for each step. A newer commit replaces the change set while the older one waits for its approval, so what's approved may not be what was reviewed.</span></label>
      </fieldset>
      <p className="hint">{p ? `If the pipeline is running, that execution fails when you save. Nothing runs again until you release a change or commit something.${service === p.roleArn ? "" : " AWS's pages disagree about the service role: the CodePipeline guide says a pipeline keeps the one it was created with, and CloudFormation's page says it can change. PacketWalk lets you change it."}` : service === NEW ? "The new service role may read the repository, work with this one stack, and pass the other role to CloudFormation. CloudFormation then makes the resources with that other role. The pipeline runs as soon as it's created." : "The pipeline runs as soon as it's created."}</p>
      <Refusal error={error} onDismiss={clear} />
      <div className="actions"><button className="cmd primary" type="submit">{p ? "Save" : "Create pipeline"}</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function PipelinePage({ id, tab = "pipeline" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [editing, setEditing] = useState(false);
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return <AwsNotFound what="pipeline" page="pipelines" list="Pipelines" />;
  return (
    <AwsBlade page="pipelines" list="Pipelines" resource={p} type="Pipeline" icon="i-devops" tabs={[{ key: "pipeline", label: "Pipeline" }, { key: "history", label: "Execution history" }, { key: "settings", label: "Settings" }]} tab={tab}
      actions={<><Cmd onClick={() => run((d) => aws.startPipeline(d, id))}>Release change</Cmd><Cmd onClick={() => setEditing(true)}>Edit</Cmd>
        <DeleteButton label="Delete pipeline" back={awsHref("pipelines")} run={run} action={(d) => aws.deletePipeline(d, id)} confirmText={`Delete ${p.name}? The stack it deployed, the repository and the roles stay.`} /></>}>
      <Refusal error={error} onDismiss={clear} />
      {editing && (aws.standardSettings(p.stages) ? <PipelineForm key={p.version} pipeline={p} onClose={() => setEditing(false)} />
        : <div className="banner info" role="status">This pipeline came from a template, and its stages are different from the ones this form makes. Change the template instead. <button className="cmd" type="button" onClick={() => setEditing(false)}>Close</button></div>)}
      {tab === "pipeline" && p.stages.map((s) => <Stage key={s.name} pipeline={p} stage={s} run={run} />)}
      {tab === "history" && <History pipeline={p} run={run} />}
      {tab === "settings" && <Settings pipeline={p} />}
    </AwsBlade>
  );
}

function RoleLink({ arn }: { arn: string }) {
  const { topology: t } = useAwsStore();
  const role = aws.roleByArn(t, arn);
  return role ? <a href={awsHref("iamroles", role.id)}>{role.name}</a> : <span className="mono">{arn}</span>;
}
/** Where an action's work can be seen. */
function Where({ action: a }: { action: aws.PipelineAction }) {
  const { topology: t } = useAwsStore();
  if (a.kind === "source") { const r = t.repositories.find((x) => x.name === a.repositoryName); return r ? <a href={awsHref("repositories", r.id)}>{r.name}</a> : <>{a.repositoryName}</>; }
  if (a.kind === "approval") return <>{a.comments || "–"}</>;
  const s = t.stacks.find((x) => x.name === a.stackName && !aws.isDeleted(x));
  return s ? <a href={awsHref("stacks", s.id, a.kind === "change-set" ? "changesets" : "events")}>{a.kind === "change-set" ? `Change sets of ${s.name}` : `Events of ${s.name}`}</a> : <>{a.stackName}</>;
}

function Stage({ pipeline: p, stage: s, run }: { pipeline: aws.Pipeline; stage: aws.PipelineStage; run: Run }) {
  const e = aws.latestIn(p, s.name), now = e?.stages.find((x) => x.name === s.name), waiting = p.executions.find((x) => aws.waitsFor(p, x) === s);
  const open = now?.actions.find((a) => a.token), retry = (all: boolean) => run((d) => aws.retryStage(d, p.id, s.name, all));
  return (
    <section className="panel" aria-label={`Stage ${s.name}`}>
      {waiting && <div className="banner info" role="status">Waiting to enter {s.name}: {commitOf(waiting)}. It goes on when the execution below has finished, unless a newer one takes its place.</div>}
      <h2>{s.name}</h2>
      <p>{now ? <State of={now.status} /> : <span className="status neutral">Didn't run yet</span>} {e && <>Execution <span className="mono">{short(e.id)}</span>: {commitOf(e)}</>}</p>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Action</th><th>Provider</th><th>Status</th><th>What happened</th><th>Details</th></tr></thead>
          <tbody>{[...s.actions].sort((a, b) => a.runOrder - b.runOrder).map((a) => {
            const r = now?.actions.find((x) => x.name === a.name);
            return <tr key={a.name}><td>{a.name}</td><td>{KIND[a.kind]}</td><td>{r ? <State of={r.status} /> : "–"}</td><td className="aws-long">{r?.summary ?? (r?.token ? "Waiting for a review" : "–")}{r?.by && <div className="hint">By {r.by}</div>}</td><td><Where action={a} /></td></tr>;
          })}</tbody>
        </table>
      </div>
      {open && e && <Review key={open.token} pipeline={p} execution={e} stage={s} run={run} action={s.actions.find((a) => a.name === open.name)!} token={open.token!} />}
      {!aws.retryProblem(p, s.name) && (
        <div className="actions aws-after"><button type="button" className="cmd" onClick={() => retry(false)}>Retry failed actions</button><button type="button" className="cmd" onClick={() => retry(true)}>Retry stage</button></div>
      )}
    </section>
  );
}

/** "Review": the comments, the revision, and the answer. */
function Review({ pipeline: p, execution: e, stage, action: a, token, run }: { pipeline: aws.Pipeline; execution: aws.PipelineExecution; stage: aws.PipelineStage; action: aws.PipelineAction; token: string; run: Run }) {
  const { topology: t } = useAwsStore();
  const [summary, setSummary] = useState("");
  const next = p.stages.flatMap((s) => s.actions).find((x) => x.kind === "execute"), stack = next?.kind === "execute" ? t.stacks.find((s) => s.name === next.stackName && !aws.isDeleted(s)) : undefined;
  const set = next?.kind === "execute" ? stack?.changeSets?.find((c) => c.name === next.changeSetName) : undefined;
  const answer = (result: "Approved" | "Rejected") => run((d) => aws.answerApproval(d, p.id, { executionId: e.id, stage: stage.name, action: a.name, token, result, summary }));
  return (
    <form className="panel aws-after" aria-label={`Review ${a.name}`} onSubmit={(x) => { x.preventDefault(); answer("Approved"); }}>
      <h3>Review</h3>
      {a.kind === "approval" && a.comments && <p>{a.comments}</p>}
      {set && stack && (
        <>
          <p>The change set <a href={awsHref("stacks", stack.id, "changesets")}>{set.name}</a> {set.changes.length ? "would do this:" : "changes nothing."}</p>
          <ul>{set.changes.map((c) => <li key={c.logicalId}><strong>{c.action}</strong> {c.logicalId} <span className="mono">{c.type}</span>{c.replacement && c.replacement !== "False" ? `, replacement: ${c.replacement}` : ""}</li>)}</ul>
        </>
      )}
      <label>Comments (optional)<input value={summary} onChange={(x) => setSummary(x.target.value)} maxLength={512} /></label>
      <div className="actions"><button type="submit" className="cmd primary">Approve</button><button type="button" className="cmd" onClick={() => answer("Rejected")}>Reject</button></div>
      <p className="hint">On AWS an approval that nobody answers fails after seven days. Here it waits.</p>
    </form>
  );
}

function History({ pipeline: p, run }: { pipeline: aws.Pipeline; run: Run }) {
  return (
    <>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Execution ID</th><th>Status</th><th>Source revision</th><th>Trigger</th><th>Actions</th></tr></thead>
          <tbody>{p.executions.map((e) => (
            <tr key={e.id}><td className="mono" title={e.id}>{short(e.id)}</td><td><State of={e.status} />{e.reason && <div className="hint">{e.reason}</div>}</td><td>{commitOf(e)}</td><td className="aws-long">{TRIGGER[e.trigger.type]}<div className="hint">{e.trigger.detail}</div></td>
              <td>{e.status === "InProgress" ? <button type="button" className="cmd" aria-label={`Stop execution ${short(e.id)}`} onClick={() => run((d) => aws.stopExecution(d, p.id, e.id))}>Stop and abandon</button> : "–"}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <p className="hint">The newest is at the top. Superseded: it waited for a stage, and a newer execution took its place. AWS keeps twelve months of these, and PacketWalk the last ten.</p>
    </>
  );
}

function Settings({ pipeline: p }: { pipeline: aws.Pipeline }) {
  const s = aws.standardSettings(p.stages), { topology: t } = useAwsStore(), bucket = t.buckets.find((b) => b.id === p.artifactBucket);
  const rows: [string, ReactNode][] = [
    ["Service role", <RoleLink arn={p.roleArn} />], ["Execution mode", "Superseded"], ["Version", p.version], ["Artifact bucket", bucket ? <a href={awsHref("buckets", bucket.id)}>{bucket.id}</a> : p.artifactBucket ?? "Not simulated"],
    ...(s ? [["Role for CloudFormation", <RoleLink arn={s.roleArn} />], ["Repository", s.repositoryName], ["Branch", aws.BRANCH], ["Template", s.templatePath], ["Template configuration", s.configurationPath ?? "–"], ["Stack", s.stackName], ["Capabilities", s.acknowledgeIam ? "CAPABILITY_NAMED_IAM" : "–"], ["Manual approval", s.approval ? "Yes" : "No"]] as [string, ReactNode][] : []),
  ];
  return (
    <>
      <Essentials rows={rows} />
      <p className="aws-after">Three sets of permissions count here. Who may commit decides what's in the template. The service role takes the steps of the pipeline. CloudFormation's role makes, changes and deletes the resources. The person who approves needs only <code>codepipeline:PutApprovalResult</code>.</p>
    </>
  );
}
