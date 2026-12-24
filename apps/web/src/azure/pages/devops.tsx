import { approvalRefusal, environmentNameIssue, principalName, projectEnvironments, type DevOpsEnvironment, type RunApproval, checkPipeline, connectionNameIssue, createAutomaticIdentity, directoryOf, effectiveAssignments, RESOURCE_GROUP, RG_SCOPE, scopeName, withDevOpsProject, type ServiceConnection, type Topology, expandMacros, type PipelineRun, type RunResult, commitFiles, defaultDevOpsProject, repoPathIssue, stageOrder, templatePath, toBicep, toTerraform, type DevOpsProject, type IacFormat, type PipelineCommand, type PipelineIssue, type PipelineStep } from "@packetwalk/engine";
import { useEffect, useState, type ReactNode } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, Empty, Essentials, Status } from "../ui";
import { CreatePanel } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "repos", label: "Files", group: "Repos" },
  { key: "commits", label: "Commits", group: "Repos" },
  { key: "pipelines", label: "Pipelines", group: "Pipelines" },
  { key: "runs", label: "Runs", group: "Pipelines" },
  { key: "environments", label: "Environments", group: "Pipelines" },
  { key: "connections", label: "Service connections", group: "Project settings" },
];

/** The project, or a fresh one (the store normally fills it in on load). */
function useProject() {
  const s = useStore();
  const project = s.topology.devops ?? defaultDevOpsProject(s.topology);
  const save = (fn: (p: DevOpsProject) => DevOpsProject) => s.update((d) => { d.devops = fn(d.devops ?? defaultDevOpsProject(d)); });
  return { ...s, project, save, author: s.user?.displayName ?? "Lab Admin" };
}

export function DevOpsPage({ tab = "overview", arg }: { tab?: string; arg?: string }) {
  const { project } = useProject();
  return (
    <Blade crumbs={[{ label: "DevOps project", to: href("devops") }, { label: project.name }]} title={project.name} type="Simulated Azure DevOps project: repo and pipelines" icon="i-devops" menu={MENU} active={tab} base={["devops"]}>
      {tab === "overview" && <Overview />}
      {tab === "repos" && <Files path={arg ? decodeURIComponent(arg) : undefined} />}
      {tab === "commits" && <Commits />}
      {tab === "pipelines" && <Pipelines />}
      {tab === "runs" && (arg ? <RunDetail id={Number(arg)} /> : <Runs />)}
      {tab === "environments" && (arg ? <EnvironmentDetail id={decodeURIComponent(arg)} /> : <Environments />)}
      {tab === "connections" && <Connections />}
    </Blade>
  );
}

function Overview() {
  const { project: p, update, author } = useProject();
  const pipe = p.pipelines[0];
  const check = pipe ? checkPipeline(p, pipe) : undefined;
  const bad = check ? check.errors.length + check.resourceErrors.length : 0;
  const restart = (format: IacFormat) => {
    if (confirm(`Replace the repo with a new ${format === "bicep" ? "Bicep" : "Terraform"} project built from the current network? Its history is lost.`)) update((d) => { Object.assign(d, withDevOpsProject({ ...d, devops: undefined }, format, author)); });
  };
  return (
    <>
      <Essentials rows={[
        ["Repository", <a href={href("devops", "repos")}>{p.repo.name}</a>],
        ["Default branch", p.repo.defaultBranch],
        ["Template", `${templatePath(p.format)} (${p.format === "bicep" ? "Bicep" : "Terraform"})`],
        ["Latest commit", p.repo.commits[0] ? <span><code>{p.repo.commits[0].id}</code> {p.repo.commits[0].message}</span> : "None"],
        ["Pipelines", p.pipelines.map((x) => x.name).join(", ") || "None"],
        ["Pipeline YAML", pipe ? <a href={href("devops", "pipelines")}><Status value={bad ? "Failed" : "Succeeded"} /> {bad ? `${bad} problem${bad === 1 ? "" : "s"}` : "Valid"}</a> : "None"],
        ["Service connections", p.serviceConnections.map((c) => c.name).join(", ") || "None"],
        ["Environments", projectEnvironments(p).map((e) => `${e.name}${e.approval ? " (approval required)" : ""}`).join(", ") || "None"],
        ["Last run", p.runs?.[0] ? <a href={href("devops", "runs", String(p.runs[0].id))}><RunBadge r={p.runs[0].result} /> #{p.runs[0].id} {p.runs[0].commitMessage}</a> : "Never run"],
      ]} />
      <div className="panel">
        <h3>What this is</h3>
        <p>
          A small, simulated Azure DevOps project that lives inside PacketWalk. Its Git repo holds this network as the template you'd get from{" "}
          <a href={href("export")}>Export template</a>, written when the lab or sandbox started, plus an <code>azure-pipelines.yml</code> that previews and deploys it.
          Edit files and commit them on the <a href={href("devops", "repos")}>Files</a> page; the <a href={href("devops", "pipelines")}>Pipelines</a> page checks the YAML the way
          Azure Pipelines does before a run (schema, stage graph, task inputs, service connections, template files).
        </p>
        <p className="hint">
          Run the pipeline from <a href={href("devops", "pipelines")}>Pipelines</a>: it previews the change against this network (what-if or terraform plan) and then deploys it,
          so whatever you commit really changes the lab. Bicep deploys use incremental mode unless the YAML says <code>--mode Complete</code>; Terraform only touches what its state tracks.
          The pipeline signs in through its <a href={href("devops", "connections")}>service connection</a>, so it can only change what that identity's Azure roles allow.
          Add an approval check to an <a href={href("devops", "environments")}>environment</a> and runs pause before deploying until an approver says yes.
          Nothing here reaches real Azure DevOps or Azure.
        </p>
        <div className="actions">
          <Cmd onClick={() => restart("bicep")}>Start over with Bicep</Cmd>
          <Cmd onClick={() => restart("terraform")}>Start over with Terraform</Cmd>
        </div>
      </div>
    </>
  );
}

function Files({ path }: { path?: string }) {
  const { project: p, topology: t, save, author } = useProject();
  const file = p.repo.files.find((f) => f.path === (path ?? p.repo.files.find((x) => x.path === templatePath(p.format))?.path ?? p.repo.files[0]?.path));
  const [editing, setEditing] = useState<{ path: string; content: string; isNew: boolean } | null>(null);
  const [message, setMessage] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const lastChange = (fp: string) => p.repo.commits.find((c) => c.changed.includes(fp));
  const current = p.format === "bicep" ? toBicep(t) : toTerraform(t);
  const tpl = templatePath(p.format);
  const drift = p.repo.files.find((f) => f.path === tpl)?.content !== current;
  // Labs check that the learner opened a file ("repo-file:<path>").
  const { markVisited } = useStore();
  useEffect(() => { if (file) markVisited(`repo-file:${file.path}`); }, [file?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  const pathIssue = editing?.isNew ? repoPathIssue(editing.path) ?? (p.repo.files.some((f) => f.path === editing.path.trim()) ? "A file with that name already exists" : null) : null;

  const commit = () => {
    if (!editing || pathIssue) return;
    const target = editing.path.trim();
    save((proj) => {
      const next = commitFiles(proj, { [target]: editing.content }, message || `${editing.isNew ? "Add" : "Update"} ${target}`, author);
      setNote(next === proj ? "Nothing changed, so there was nothing to commit." : null);
      return next;
    });
    setEditing(null);
    setMessage("");
    window.location.hash = href("devops", "repos", encodeURIComponent(target));
  };

  return (
    <>
      <div className="commandbar">
        <Cmd onClick={() => { setNote(null); setEditing({ path: "", content: "", isNew: true }); }}>+ New file</Cmd>
        {file && <Cmd onClick={() => { setNote(null); setEditing({ path: file.path, content: file.content, isNew: false }); }}>Edit {file.path}</Cmd>}
        {file && <Cmd onClick={() => { if (confirm(`Delete ${file.path}? This makes a commit.`)) save((proj) => commitFiles(proj, { [file.path]: null }, `Delete ${file.path}`, author)); }}>Delete</Cmd>}
        <Cmd onClick={() => { save((proj) => commitFiles(proj, { [tpl]: current }, `Update ${tpl} from the portal`, author)); setNote(drift ? null : `${tpl} already matches the portal.`); }}>Commit portal changes to {tpl}</Cmd>
      </div>
      <p className="hint">
        {drift
          ? <>The network has changed in the portal since {tpl} was last committed. A pipeline deploys the repo, not the portal, so commit the portal's version if you want to keep those changes.</>
          : <>{tpl} matches the network in the portal.</>}
      </p>
      {note && <div className="banner" role="status">{note}</div>}
      {editing && (
        <div className="panel">
          <h3>{editing.isNew ? "New file" : `Edit ${editing.path}`}</h3>
          {editing.isNew && <label>File path<input className="mono" value={editing.path} placeholder="scripts/notes.md" onChange={(e) => setEditing({ ...editing, path: e.target.value })} /></label>}
          {editing.isNew && editing.path && pathIssue && <p className="hint" role="alert">{pathIssue}</p>}
          <label>Contents<textarea className="mono" rows={18} spellCheck={false} value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} /></label>
          <label>Commit message<input value={message} placeholder={`${editing.isNew ? "Add" : "Update"} ${editing.path || "file"}`} onChange={(e) => setMessage(e.target.value)} /></label>
          <p className="hint">Commits go straight to {p.repo.defaultBranch} as {author}.</p>
          <div className="actions">
            <Cmd primary onClick={commit}>Commit</Cmd>
            <Cmd onClick={() => setEditing(null)}>Cancel</Cmd>
          </div>
        </div>
      )}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>Last change</th><th>Commit</th></tr></thead>
          <tbody>
            {p.repo.files.map((f) => {
              const c = lastChange(f.path);
              return (
                <tr key={f.path} aria-selected={f.path === file?.path}>
                  <td><a href={href("devops", "repos", encodeURIComponent(f.path))}>{f.path === file?.path ? <strong>{f.path}</strong> : f.path}</a></td>
                  <td>{c?.message ?? ""}</td>
                  <td><code>{c?.id ?? ""}</code></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {file ? (
        <>
          <h2 className="section-title">{file.path}</h2>
          <pre className="code" tabIndex={0} aria-label={`${file.path} contents`}><code>{file.content}</code></pre>
        </>
      ) : <Empty>The repository is empty.</Empty>}
    </>
  );
}

function Commits() {
  const { project: p } = useProject();
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Commit</th><th>Message</th><th>Author</th><th>Files</th></tr></thead>
        <tbody>
          {p.repo.commits.map((c) => (
            <tr key={c.id}><td><code>{c.id}</code></td><td>{c.message}</td><td>{c.author}</td><td className="mono">{c.changed.join(", ")}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function IssueList({ title, issues, file, tone }: { title: string; issues: PipelineIssue[]; file: string; tone: "bad" | "warn" }) {
  if (!issues.length) return null;
  return (
    <div className={`banner ${tone}`} role={tone === "bad" ? "alert" : "status"}>
      <strong>{title}</strong>
      <ul>{issues.map((e, i) => <li key={i} className="mono">/{file} (Line: {e.line}, Col: {e.col}): {e.message}</li>)}</ul>
    </div>
  );
}

function commandLabel(c: PipelineCommand, vars: Record<string, string>): string {
  return expandMacros(rawCommandLabel(c), vars);
}

function rawCommandLabel(c: PipelineCommand): string {
  if (c.kind === "az-deployment-group") return `az deployment group ${c.action} → ${c.templateFile ?? "?"} in ${c.resourceGroup ?? "?"} (${c.mode} mode)`;
  if (c.kind === "az-bicep-build") return `az bicep build → ${c.file ?? "?"}`;
  if (c.kind === "terraform") return `terraform ${c.action}${c.planFile ? ` (${c.planFile})` : ""}${c.autoApprove ? " -auto-approve" : ""}`;
  return c.text;
}

function StepItem({ s, vars }: { s: PipelineStep; vars: Record<string, string> }) {
  const what = s.kind === "task" ? s.task : s.kind;
  return (
    <li>
      <strong>{s.displayName}</strong> <span className="hint">({what}{s.serviceConnection ? `, service connection ${expandMacros(s.serviceConnection, vars)}` : ""}, line {s.line})</span>
      {s.commands.length > 0 && <ul className="mono">{s.commands.map((c, i) => <li key={i}>{commandLabel(c, vars)}</li>)}</ul>}
    </li>
  );
}

function Pipelines() {
  const { project: p, runDevOpsPipeline } = useProject();
  if (!p.pipelines.length) return <Empty>No pipelines.</Empty>;
  return (
    <>
      {p.pipelines.map((pipe) => {
        const r = checkPipeline(p, pipe);
        const ok = !r.errors.length && !r.resourceErrors.length;
        return (
          <div key={pipe.id}>
            <Essentials rows={[
              ["Pipeline", pipe.name],
              ["YAML file", <a href={href("devops", "repos", encodeURIComponent(pipe.yamlPath))}>/{pipe.yamlPath}</a>],
              ["Status", <Status value={ok ? "Succeeded" : "Failed"} />],
              ...(r.pipeline ? [
                ["Trigger", r.pipeline.trigger === "none" ? "None (manual runs only)" : `Pushes to ${r.pipeline.trigger.join(", ")}`] as [string, string],
                ["Agent pool", r.pipeline.pool ?? "Azure Pipelines"] as [string, string],
              ] : []),
            ]} />
            <IssueList title="The pipeline is not valid." issues={r.errors} file={pipe.yamlPath} tone="bad" />
            <IssueList title="A run would fail before it starts:" issues={r.resourceErrors} file={pipe.yamlPath} tone="bad" />
            <IssueList title="Warnings" issues={r.warnings} file={pipe.yamlPath} tone="warn" />
            {r.pipeline && (
              <>
                <h2 className="section-title">Stages</h2>
                <ol className="pipeline-stages">
                  {stageOrder(r.pipeline.stages).map((s) => (
                    <li key={s.name} className="panel">
                      <h3>{s.implicit ? "Jobs" : s.displayName}{!s.implicit && s.displayName !== s.name && <span className="hint"> ({s.name})</span>}</h3>
                      {!s.implicit && <p className="hint">{s.dependsOn.length ? `Runs after ${s.dependsOn.join(", ")}` : "Runs first"}</p>}
                      {s.jobs.map((j) => (
                        <div key={j.name}>
                          <p><strong>{j.displayName}</strong> <span className="hint">{j.kind === "deployment" ? `deployment job → environment ${j.environment ?? "(none)"}` : "job"}</span></p>
                          <ol>{j.steps.map((st, i) => <StepItem key={i} s={st} vars={r.pipeline!.variables} />)}</ol>
                        </div>
                      ))}
                    </li>
                  ))}
                </ol>
              </>
            )}
            <div className="actions">
              <Cmd primary onClick={() => { const run = runDevOpsPipeline(pipe.id); window.location.hash = href("devops", "runs", String(run.id)); }}>Run pipeline</Cmd>
              <span className="hint">Runs the YAML on {p.repo.defaultBranch} at <code>{p.repo.commits[0]?.id}</code> against this network.</span>
            </div>
            <RunTable runs={(p.runs ?? []).filter((x) => x.pipelineId === pipe.id).slice(0, 5)} />
          </div>
        );
      })}
    </>
  );
}

function Connections() {
  const { project: p, topology: t, update, tryUpdate } = useProject();
  const d = directoryOf(t);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [scopeLevel, setScopeLevel] = useState<"resourceGroup" | "subscription">("resourceGroup");
  const [identity, setIdentity] = useState("automatic");
  // Labs check that the learner looked at the connections and their identities.
  const { markVisited } = useStore();
  useEffect(() => { markVisited("devops:connections"); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const used = (c: ServiceConnection) => p.pipelines.some((pipe) => { const r = checkPipeline(p, pipe); return r.pipeline?.stages.some((s) => s.jobs.some((j) => j.steps.some((st) => st.serviceConnection && expandMacros(st.serviceConnection, r.pipeline!.variables) === c.name))); });
  const create = (): string[] => {
    const issue = connectionNameIssue(p, name);
    if (issue) return [issue];
    const conn: ServiceConnection = { id: `sc-${Date.now().toString(36)}`, name: name.trim(), kind: "AzureRM", scopeLevel };
    return tryUpdate((x) => {
      let next: Topology = x;
      if (identity === "automatic") { const r = createAutomaticIdentity(x, p.name, conn); next = r.topology; conn.principalId = r.principalId; }
      else conn.principalId = identity;
      Object.assign(x, next, { devops: { ...p, serviceConnections: [...p.serviceConnections, conn] } });
    });
  };
  return (
    <>
      <p className="hint">
        Pipelines sign in to Azure through an Azure Resource Manager service connection, backed by a service principal (here with workload identity federation, so there's no secret).
        Steps name it with the <code>azureSubscription</code> input. ARM checks that principal's Azure roles on every operation the run performs, exactly as it would for a person.
      </p>
      <div className="commandbar">
        <Cmd onClick={() => setCreating(true)}>+ New service connection</Cmd>
        <Cmd onClick={() => { window.location.hash = href("resourcegroup", "iam"); }}>Resource group access control (IAM)</Cmd>
      </div>
      {creating && (
        <CreatePanel title="New Azure service connection" submit="Save" onClose={() => { setCreating(false); setName(""); }} apply={create}>
          <label>Service connection name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="sc-network-deploy" required /></label>
          <label>Scope level
            <select value={scopeLevel} onChange={(e) => setScopeLevel(e.target.value as "resourceGroup" | "subscription")}>
              <option value="resourceGroup">Subscription, narrowed to resource group {RESOURCE_GROUP}</option>
              <option value="subscription">Subscription (PacketWalk Lab)</option>
            </select>
          </label>
          <label>Identity
            <select value={identity} onChange={(e) => setIdentity(e.target.value)}>
              <option value="automatic">Create a new identity (workload identity federation, automatic)</option>
              {(d.servicePrincipals ?? []).map((x) => <option key={x.id} value={x.id}>Existing app registration: {x.displayName} (manual, no roles added)</option>)}
            </select>
          </label>
          <p className="hint">
            {identity === "automatic"
              ? <>Azure DevOps creates an app registration and assigns it <strong>Contributor</strong> at the scope you pick, which needs you to be allowed to assign roles there (Owner or User Access Administrator).</>
              : <>An existing identity keeps the roles it has. Give it what the pipeline needs in Access control (IAM).</>}
          </p>
        </CreatePanel>
      )}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Scope</th><th>Identity</th><th>Azure roles</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {p.serviceConnections.map((c) => {
              const sp = d.servicePrincipals?.find((x) => x.id === c.principalId);
              const roles = sp ? effectiveAssignments(t, sp.id, RG_SCOPE) : [];
              return (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>Azure Resource Manager</td>
                  <td>{c.scopeLevel === "subscription" ? "Subscription: PacketWalk Lab" : `Resource group: ${RESOURCE_GROUP}`}</td>
                  <td>{sp ? <span>{sp.displayName}<br /><span className="hint mono">App (client) ID {sp.appId}</span></span> : <Status value="Failed" />}{!sp && " Identity not found"}</td>
                  <td>{roles.length ? roles.map((r) => `${r.role?.name ?? "?"} (${scopeName(r.assignment.scope)})`).join(", ") : "None on the resource group"}</td>
                  <td>{used(c)
                    ? <span className="hint">Used by a pipeline</span>
                    : <button type="button" className="link" onClick={() => { if (confirm(`Delete service connection ${c.name}? Its identity and role assignments stay in the directory.`)) update((x) => { x.devops = { ...p, serviceConnections: p.serviceConnections.filter((y) => y.id !== c.id) }; }); }}>Delete</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="hint">Roles are what ARM checks when a run deploys: a Bicep deployment needs <code>Microsoft.Resources/deployments/write</code> and write on every resource in the template; Terraform needs read on what it tracks and write on what it changes. Add or remove roles for the identity in the resource group's <a href={href("resourcegroup", "iam")}>Access control (IAM)</a>.</p>
    </>
  );
}

const RESULT_LABEL: Record<RunResult, string> = { succeeded: "Succeeded", failed: "Failed", skipped: "Skipped", succeededWithIssues: "Partially succeeded", waiting: "Waiting" };

function RunBadge({ r }: { r: RunResult }) {
  return <Status value={RESULT_LABEL[r]} />;
}

function changeSummary(run: PipelineRun): string {
  const c = run.changed;
  const parts = [c.create && `${c.create} created`, c.modify && `${c.modify} modified`, c.delete && `${c.delete} deleted`].filter(Boolean);
  return parts.length ? parts.join(", ") : "No changes";
}

function RunTable({ runs }: { runs: PipelineRun[] }) {
  if (!runs.length) return <Empty>No runs yet.</Empty>;
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Run</th><th>Result</th><th>Commit</th><th>Requested by</th><th>Network changes</th></tr></thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td><a href={href("devops", "runs", String(r.id))}>#{r.id}</a></td>
              <td><RunBadge r={r.result} /></td>
              <td><code>{r.commit}</code> {r.commitMessage}</td>
              <td>{r.requestedBy}</td>
              <td>{changeSummary(r)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Runs() {
  const { project: p } = useProject();
  return (
    <>
      <p className="hint">The latest {p.runs?.length ?? 0} run{p.runs?.length === 1 ? "" : "s"} (PacketWalk keeps up to 20). Start one from <a href={href("devops", "pipelines")}>Pipelines</a>.</p>
      <RunTable runs={p.runs ?? []} />
    </>
  );
}

function RunDetail({ id }: { id: number }) {
  const { project: p, runDevOpsPipeline } = useProject();
  const run = p.runs?.find((r) => r.id === id);
  if (!run) return <Empty>Run #{id} isn't in the project any more. <a href={href("devops", "runs")}>All runs</a></Empty>;
  return (
    <>
      <div className="commandbar">
        <Cmd onClick={() => { const r = runDevOpsPipeline(run.pipelineId); window.location.hash = href("devops", "runs", String(r.id)); }}>Run again</Cmd>
        <Cmd onClick={() => { window.location.hash = href("devops", "runs"); }}>All runs</Cmd>
      </div>
      <Essentials rows={[
        ["Run", `#${run.id} (${run.pipelineName})`],
        ["Result", <RunBadge r={run.result} />],
        ["Commit", <span><code>{run.commit}</code> {run.commitMessage}</span>],
        ["Requested by", run.requestedBy],
        ...(run.denied?.length ? [["Refused operations", <span className="mono">{run.denied.join(", ")}</span>] as [string, ReactNode]] : []),
        ["Network changes", <span>{changeSummary(run)}{run.changed.create + run.changed.modify + run.changed.delete > 0 && <> · <a href={href("topology")}>see the map</a></>}</span>],
      ]} />
      {(run.approvals ?? []).map((a, i) => <ApprovalPanel key={i} run={run} a={a} />)}
      {run.errors.length > 0 && (
        <div className="banner bad" role="alert">
          <strong>The run couldn't start.</strong>
          <ul>{run.errors.map((e, i) => <li key={i} className="mono">{e}</li>)}</ul>
        </div>
      )}
      <ol className="pipeline-stages">
        {run.stages.map((s) => (
          <li key={s.name} className="panel">
            <h3><RunBadge r={s.result} /> {s.displayName}</h3>
            {s.jobs.map((j) => (
              <div key={j.name} className="run-job">
                <p><strong>{j.displayName}</strong> <RunBadge r={j.result} />{j.environment && <span className="hint"> environment {j.environment}</span>}</p>
                {j.steps.map((st, i) => (
                  <details key={i} className="run-step" open={st.result === "failed"}>
                    <summary><RunBadge r={st.result} /> {st.name}</summary>
                    {st.log.length ? <pre className="code" tabIndex={0} aria-label={`${st.name} log`}><code>{st.log.join("\n")}</code></pre> : <p className="hint">{st.result === "skipped" ? "Skipped: an earlier step, job or stage failed, or an approval was rejected." : st.result === "waiting" ? "Not started: the stage is waiting for approval." : "No output."}</p>}
                  </details>
                ))}
              </div>
            ))}
          </li>
        ))}
      </ol>
    </>
  );
}

function ApprovalPanel({ run, a }: { run: PipelineRun; a: RunApproval }) {
  const { topology: t, user, decideDevOpsApproval } = useProject();
  const d = directoryOf(t);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const names = a.approvers.map((x) => principalName(d, x)).join(", ");
  const decide = (decision: "approve" | "reject") => setError(decideDevOpsApproval(run.id, a.environment, decision, comment));
  if (a.status !== "pending") {
    return (
      <p className={`banner ${a.status === "approved" ? "" : "bad"}`}>
        Approval for <strong>{a.environment}</strong> (stage {a.stage}): <Status value={a.status === "approved" ? "Succeeded" : "Failed"} /> {a.status}{a.by ? ` by ${a.by}` : " (another check on the stage was rejected)"}{a.comment ? `: "${a.comment}"` : ""}
      </p>
    );
  }
  const me = user?.id ?? "user-admin";
  const blocked = approvalRefusal(t, run, a, me, "approve");
  return (
    <div className="panel" role="region" aria-label={`Approval for ${a.environment}`}>
      <h3>Waiting for approval: {a.environment}</h3>
      <p>Stage <strong>{a.stage}</strong> deploys to environment <a href={href("devops", "environments", encodeURIComponent(a.environment))}>{a.environment}</a>, which has an Approvals check. The run is paused until an approver decides.</p>
      <p className="hint">Approvers: {names || "none"}{a.allowSelfApproval ? "" : " · the person who requested the run can't approve it"}. One member of a group is enough.</p>
      {a.instructions && <p><strong>Instructions:</strong> {a.instructions}</p>}
      <p className="hint">Check the preview in the stage before it (what-if or terraform plan), then decide. Approving runs the stage against the network as it is now.</p>
      <label>Comment (optional)<input value={comment} onChange={(e) => setComment(e.target.value)} /></label>
      {blocked && <p className="hint">Signed in as {user?.displayName ?? "Lab Admin"}: {blocked}</p>}
      {error && <div className="banner bad" role="alert">{error}</div>}
      <div className="actions">
        <Cmd primary onClick={() => decide("approve")}>Approve</Cmd>
        <Cmd onClick={() => decide("reject")}>Reject</Cmd>
      </div>
    </div>
  );
}

/** Jobs that deployed (or tried to) to an environment, newest first. */
function deploymentsTo(runs: PipelineRun[], env: string) {
  return runs.flatMap((r) => r.stages.flatMap((s) => s.jobs.filter((j) => j.environment?.toLowerCase() === env.toLowerCase()).map((j) => ({ run: r, stage: s, job: j }))));
}

function Environments() {
  const { project: p, save } = useProject();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const envs = projectEnvironments(p);
  const create = (): string[] => {
    const issue = environmentNameIssue(p, name);
    if (issue) return [issue];
    const env: DevOpsEnvironment = { id: `env-${Date.now().toString(36)}`, name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) };
    save((x) => ({ ...x, environments: [...projectEnvironments(x), env] }));
    return [];
  };
  return (
    <>
      <p className="hint">
        A deployment job names an <code>environment</code>. Checks on the environment run before the stage that uses it starts: with an Approvals check, the run waits until an approver approves it.
        A run that names an environment that doesn't exist fails before it starts.
      </p>
      <div className="commandbar"><Cmd onClick={() => setCreating(true)}>+ New environment</Cmd></div>
      {creating && (
        <CreatePanel title="New environment" onClose={() => { setCreating(false); setName(""); setDescription(""); }} apply={create}>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="packetwalk-test" required /></label>
          <label>Description<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
          <p className="hint">Resource: None (PacketWalk doesn't model Kubernetes or VM resources in environments).</p>
        </CreatePanel>
      )}
      {!envs.length ? <Empty>No environments.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Checks</th><th>Last deployment</th></tr></thead>
            <tbody>
              {envs.map((e) => {
                const last = deploymentsTo(p.runs ?? [], e.name)[0];
                return (
                  <tr key={e.id}>
                    <td><a href={href("devops", "environments", encodeURIComponent(e.id))}>{e.name}</a>{e.description && <div className="hint">{e.description}</div>}</td>
                    <td>{e.approval ? "Approvals" : "None"}</td>
                    <td>{last ? <a href={href("devops", "runs", String(last.run.id))}><RunBadge r={last.job.result} /> #{last.run.id} {last.run.commitMessage}</a> : "Never deployed"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function EnvironmentDetail({ id }: { id: string }) {
  const { project: p, topology: t, save } = useProject();
  const d = directoryOf(t);
  const env = projectEnvironments(p).find((e) => e.id === id || e.name === id);
  const [editing, setEditing] = useState(false);
  const [approvers, setApprovers] = useState<string[]>(env?.approval?.approvers ?? []);
  const [instructions, setInstructions] = useState(env?.approval?.instructions ?? "");
  const [allowSelf, setAllowSelf] = useState(env?.approval?.allowSelfApproval ?? true);
  if (!env) return <Empty>That environment isn't in the project. <a href={href("devops", "environments")}>All environments</a></Empty>;
  const setEnv = (fn: (e: DevOpsEnvironment) => DevOpsEnvironment | null) => save((x) => ({ ...x, environments: projectEnvironments(x).flatMap((e) => (e.id === env.id ? (fn(e) ? [fn(e)!] : []) : [e])) }));
  const used = p.pipelines.some((pipe) => checkPipeline(p, pipe).pipeline?.stages.some((s) => s.jobs.some((j) => j.environment?.toLowerCase() === env.name.toLowerCase())));
  const history = deploymentsTo(p.runs ?? [], env.name);
  const saveCheck = (): string[] => {
    if (!approvers.length) return ["Add at least one approver"];
    setEnv((e) => ({ ...e, approval: { approvers, allowSelfApproval: allowSelf, ...(instructions.trim() ? { instructions: instructions.trim() } : {}) } }));
    return [];
  };
  const toggle = (pid: string) => setApprovers((a) => (a.includes(pid) ? a.filter((x) => x !== pid) : [...a, pid]));
  return (
    <>
      <div className="commandbar">
        <Cmd onClick={() => { window.location.hash = href("devops", "environments"); }}>All environments</Cmd>
        <Cmd onClick={() => { if (confirm(`Delete environment ${env.name}?${used ? " A pipeline uses it, so its runs will fail until it exists again." : ""}`)) { setEnv(() => null); window.location.hash = href("devops", "environments"); } }}>Delete</Cmd>
      </div>
      <Essentials rows={[
        ["Environment", env.name],
        ["Description", env.description ?? "None"],
        ["Used by a pipeline", used ? "Yes" : "No"],
        ["Approvals", env.approval ? `${env.approval.approvers.map((x) => principalName(d, x)).join(", ")}${env.approval.allowSelfApproval ? "" : " (can't approve own runs)"}` : "No checks"],
      ]} />
      <div className="panel">
        <h3>Approvals and checks</h3>
        {!editing && (env.approval
          ? <>
              <p>Approvals: one of <strong>{env.approval.approvers.map((x) => principalName(d, x)).join(", ")}</strong> must approve before a stage deploys here.{env.approval.instructions && <> Instructions: “{env.approval.instructions}”.</>}</p>
              <div className="actions">
                <Cmd onClick={() => { setApprovers(env.approval!.approvers); setInstructions(env.approval!.instructions ?? ""); setAllowSelf(env.approval!.allowSelfApproval); setEditing(true); }}>Edit approvals</Cmd>
                <Cmd onClick={() => setEnv((e) => { const { approval: _, ...rest } = e; return rest; })}>Remove check</Cmd>
              </div>
            </>
          : <><p>No checks: deployment jobs targeting {env.name} start as soon as their stage can run.</p><Cmd onClick={() => { setApprovers([]); setInstructions(""); setAllowSelf(true); setEditing(true); }}>+ Add approvals</Cmd></>)}
        {editing && (
          <CreatePanel title="Approvals" submit="Save" onClose={() => setEditing(false)} apply={saveCheck}>
            <fieldset>
              <legend>Approvers (users or groups)</legend>
              {[...d.users.map((u) => ({ id: u.id, name: u.displayName, kind: "User" })), ...d.groups.map((g) => ({ id: g.id, name: g.displayName, kind: "Group" }))].map((x) => (
                <label key={x.id} className="inline-label"><input type="checkbox" checked={approvers.includes(x.id)} onChange={() => toggle(x.id)} /> {x.name} <span className="hint">({x.kind})</span></label>
              ))}
            </fieldset>
            <label>Instructions to approvers<input value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Read the what-if before approving" /></label>
            <label className="inline-label"><input type="checkbox" checked={allowSelf} onChange={(e) => setAllowSelf(e.target.checked)} /> Allow approvers to approve their own runs</label>
            <p className="hint">Changes don't affect runs already waiting: the approver list is fixed when the check starts.</p>
          </CreatePanel>
        )}
      </div>
      <div className="panel">
        <h3>Deployments</h3>
        {!history.length ? <p className="hint">Nothing has deployed to {env.name} yet.</p> : (
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Run</th><th>Job</th><th>Result</th><th>Commit</th><th>Requested by</th></tr></thead>
              <tbody>
                {history.map((h, i) => (
                  <tr key={i}>
                    <td><a href={href("devops", "runs", String(h.run.id))}>#{h.run.id}</a></td>
                    <td>{h.job.displayName}</td>
                    <td><RunBadge r={h.job.result} /></td>
                    <td><code>{h.run.commit}</code> {h.run.commitMessage}</td>
                    <td>{h.run.requestedBy}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
