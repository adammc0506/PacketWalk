import { checkPipeline, expandMacros, commitFiles, defaultDevOpsProject, repoPathIssue, stageOrder, templatePath, toBicep, toTerraform, type DevOpsProject, type IacFormat, type PipelineCommand, type PipelineIssue, type PipelineStep } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, Empty, Essentials, Status } from "../ui";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "repos", label: "Files", group: "Repos" },
  { key: "commits", label: "Commits", group: "Repos" },
  { key: "pipelines", label: "Pipelines", group: "Pipelines" },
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
      {tab === "connections" && <Connections />}
    </Blade>
  );
}

function Overview() {
  const { project: p, topology: t, save, author } = useProject();
  const pipe = p.pipelines[0];
  const check = pipe ? checkPipeline(p, pipe) : undefined;
  const bad = check ? check.errors.length + check.resourceErrors.length : 0;
  const restart = (format: IacFormat) => {
    if (confirm(`Replace the repo with a new ${format === "bicep" ? "Bicep" : "Terraform"} project built from the current network? Its history is lost.`)) save(() => defaultDevOpsProject(t, format, author));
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
      ]} />
      <div className="panel">
        <h3>What this is</h3>
        <p>
          A small, simulated Azure DevOps project that lives inside PacketWalk. Its Git repo holds this network as the template you'd get from{" "}
          <a href={href("export")}>Export template</a>, written when the lab or sandbox started, plus an <code>azure-pipelines.yml</code> that previews and deploys it.
          Edit files and commit them on the <a href={href("devops", "repos")}>Files</a> page; the <a href={href("devops", "pipelines")}>Pipelines</a> page checks the YAML the way
          Azure Pipelines does before a run (schema, stage graph, task inputs, service connections, template files).
        </p>
        <p className="hint">Runs, what-if against the portal network, service connection permissions and environment approvals are coming in the next updates. Nothing here reaches real Azure DevOps or Azure.</p>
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
  const { project: p } = useProject();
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
              <button type="button" className="cmd primary" disabled title="Runs arrive in the next update">Run pipeline</button>
              <span className="hint">Runs (validate, what-if and deploy into this network) arrive in the next update.</span>
            </div>
          </div>
        );
      })}
    </>
  );
}

function Connections() {
  const { project: p } = useProject();
  return (
    <>
      <p className="hint">Pipelines sign in to Azure through an Azure Resource Manager service connection, backed by a service principal or workload identity federation. Steps name it with the <code>azureSubscription</code> input.</p>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Scope</th></tr></thead>
          <tbody>
            {p.serviceConnections.map((c) => (
              <tr key={c.id}><td>{c.name}</td><td>Azure Resource Manager</td><td>{c.scopeLevel === "subscription" ? "Subscription: PacketWalk Lab" : "Resource group: rg-packetwalk"}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">Permissions (which roles the connection's identity holds in the lab directory) arrive with pipeline runs.</p>
    </>
  );
}
