// CodeCommit repositories. Names follow the console: https://docs.aws.amazon.com/codecommit/latest/userguide/how-to-create-file.html ("Add file", "Create file", "Author name", "Commit message", "Commit changes") and how-to-edit-file.html, same guide.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty } from "../../shared/ui";
import { STACK_SAMPLES } from "../stackSamples";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, useAction } from "../ui";

/** The pipelines that a push to this repository starts. */
const pipelinesOf = (t: aws.AwsTopology, name: string) => t.pipelines.filter((p) => p.stages[0].actions.some((a) => a.kind === "source" && a.repositoryName === name));

export function RepositoriesPage() {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [creating, setCreating] = useState(false), [name, setName] = useState("network"), [description, setDescription] = useState("");
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Repositories" }]} title="Repositories" type="AWS CodeCommit: files with their history" icon="i-code"
      commands={<Cmd onClick={() => setCreating(true)}>Create repository</Cmd>}>
      {creating && (
        <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createRepository(d, { name, description })); if (id) window.location.hash = awsHref("repositories", String(id)); }}>
          <h2>Create repository</h2>
          <Refusal error={error} onDismiss={clear} />
          <div className="form-grid">
            <label>Repository name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={aws.REPOSITORY_LIMITS.nameLength} /></label>
            <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
          </div>
          <div className="actions"><button className="cmd primary" type="submit">Create</button><button className="cmd" type="button" onClick={() => { setCreating(false); clear(); }}>Cancel</button></div>
        </form>
      )}
      {t.repositories.length === 0 ? <Empty>No repositories yet. Create one for your CloudFormation templates, and a <a href={awsHref("pipelines")}>pipeline</a> can deploy every change you commit.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Description</th><th>Last commit</th><th>Pipelines</th></tr></thead>
            <tbody>{t.repositories.map((r) => (
              <tr key={r.id}><td><a href={awsHref("repositories", r.id)}>{r.name}</a></td><td>{r.description || "–"}</td><td>{r.commits[0]?.message ?? "Empty"}</td><td>{pipelinesOf(t, r.name).map((p) => p.name).join(", ") || "–"}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <p className="hint">Each repository has one branch here, {aws.BRANCH}. Other branches, pull requests and Git itself aren't simulated.</p>
    </BladeLayout>
  );
}

export function RepositoryPage({ id, tab = "code" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const r = t.repositories.find((x) => x.id === id);
  if (!r) return <AwsNotFound what="repository" page="repositories" list="Repositories" />;
  const users = pipelinesOf(t, r.name);
  return (
    <AwsBlade page="repositories" list="Repositories" resource={r} type="Repository" icon="i-code" tabs={[{ key: "code", label: "Code" }, { key: "commits", label: "Commits" }]} tab={tab}
      actions={<DeleteButton label="Delete repository" back={awsHref("repositories")} run={run} action={(d) => aws.deleteRepository(d, id)} confirmText={`Delete ${r.name}, with its history?${users.length ? ` The pipeline ${users[0].name} will fail the next time it runs.` : ""}`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "code" && <Code repository={r} pipelines={users} run={run} />}
      {tab === "commits" && (r.commits.length ? (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Commit ID</th><th>Commit message</th><th>Author</th><th>File</th></tr></thead>
            <tbody>{r.commits.map((c) => <tr key={c.id}><td className="mono" title={c.id}>{c.id.slice(0, 8)}</td><td>{c.message}</td><td>{c.author}</td><td className="mono">{c.path}</td></tr>)}</tbody>
          </table>
        </div>
      ) : <Empty>No commits yet. Add a file on the Code tab.</Empty>)}
    </AwsBlade>
  );
}

function Code({ repository: r, pipelines, run }: { repository: aws.Repository; pipelines: aws.Pipeline[]; run: ReturnType<typeof useAction>["run"] }) {
  const [open, setOpen] = useState<string | undefined>(r.files[0]?.path), [done, setDone] = useState(false);
  const file = r.files.find((f) => f.path === open), adding = !file;
  const pick = (path: string | undefined) => { setOpen(path); setDone(false); };
  return (
    <>
      <div className="actions" role="group" aria-label="Files">
        {r.files.map((f) => <button key={f.path} type="button" className={`cmd mono${f.path === open ? " primary" : ""}`} aria-pressed={f.path === open} onClick={() => pick(f.path)}>{f.path}</button>)}
        {!adding && <Cmd onClick={() => pick(undefined)}>Create file</Cmd>}
      </div>
      {done && (
        <div className="banner ok" role="status">Committed to {aws.BRANCH}: {r.commits[0]?.message}.{" "}
          {pipelines.length ? <>It started {pipelines.map((p, i) => <span key={p.id}>{i > 0 && " and "}<a href={awsHref("pipelines", p.id)}>{p.name}</a></span>)}.</> : <>No <a href={awsHref("pipelines")}>pipeline</a> uses this repository, so nothing else happens.</>}
        </div>
      )}
      <FileForm key={`${open ?? ""}|${r.commits[0]?.id ?? ""}`} file={file} first={!r.files.length}
        commit={(input) => { if (run((d) => aws.putFile(d, r.id, input))) { setOpen(input.content === undefined ? r.files.find((f) => f.path !== input.path)?.path : input.path.trim()); setDone(true); } }} />
      <p className="hint">{pipelines.length ? "Everyone who may change a file here changes the network too, through the pipeline and its roles, whatever their own permissions are." : "A commit changes only the repository. A pipeline deploys what's in it."}</p>
    </>
  );
}

function FileForm({ file, first, commit }: { file?: aws.RepositoryFile; first: boolean; commit: (input: aws.FileInput & { content?: string }) => void }) {
  const [path, setPath] = useState(file?.path ?? (first ? "template.yaml" : "")), [content, setContent] = useState(file?.content ?? (first ? STACK_SAMPLES[0].template : "")), [message, setMessage] = useState(""), [author, setAuthor] = useState("");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); commit({ path, content, message, author }); }}>
      <h2>{file ? `Edit ${file.path}` : "Create a file"}</h2>
      {!file && first && <p className="hint">This is an example: a VPC with a web server. Change it, or put your own template here.</p>}
      {!file && <div className="form-grid"><label>File name<input className="mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="template.yaml" required /></label></div>}
      <label className="sr-only" htmlFor="repository-file">Contents</label>
      <textarea id="repository-file" className="qb-text" spellCheck={false} rows={16} value={content} onChange={(e) => setContent(e.target.value)} />
      <div className="form-grid aws-after">
        <label>Author name (optional)<input value={author} onChange={(e) => setAuthor(e.target.value)} placeholder="Your user name" /></label>
        <label>Commit message (optional)<input value={message} onChange={(e) => setMessage(e.target.value)} /></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Commit changes</button>{file && <button className="cmd" type="button" onClick={() => { if (confirm(`Delete ${file.path}? That's a commit too.`)) commit({ path: file.path, message, author }); }}>Delete file</button>}</div>
    </form>
  );
}
