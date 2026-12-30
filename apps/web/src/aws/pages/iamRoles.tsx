// IAM roles: who may switch to one, what it may do, and switching.
import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { trustExamples } from "../policyExamples";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, useAction } from "../ui";
import { AttachedPolicies, DocumentField, Limits, PolicyPicker, Simulator } from "./iam";

export function IamRolesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  const role = aws.assumedRole(t);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Roles" }]} title="Roles" type="Permissions to take on for a while" icon="i-role"
      commands={<Cmd onClick={() => setCreating(true)}>Create role</Cmd>}>
      <Equivalent cloud="aws" page="iamusers" />
      {creating && <CreateRole onClose={() => setCreating(false)} />}
      <p>A role has no sign-in of its own. A user who's trusted switches to it and has its permissions <strong>instead of</strong> their own, until they switch back.{role && <> You have the role <strong>{role.name}</strong> now.</>}</p>
      {t.iamRoles.length === 0 ? <Empty>No roles yet.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Role name</th><th>Trusted entities</th><th>Policies</th></tr></thead>
            <tbody>{t.iamRoles.map((r) => <tr key={r.id}><td><a href={awsHref("iamroles", r.id)}>{r.name}</a></td><td className="aws-long">{trusted(t, r)}</td><td>{aws.policiesOf(t, r).map((p) => p.name).join(", ") || "None"}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      {t.iamRoles.length > 0 && t.iamUsers.length === 0 && <p className="hint">The root user can't switch roles. <a href={awsHref("iamusers")}>Create a user</a> to try one.</p>}
      <p className="hint">On AWS a session with a role ends after an hour unless you change that. Here it lasts until you switch back. External IDs, multi-factor authentication, session policies and sign-in from other identity providers aren't simulated, and of the services that use a role, only CloudFormation and CodePipeline are.</p>
    </BladeLayout>
  );
}

const principalLabel = (p: string) => { const account = aws.accountPrincipal(p); return account ? `Account: ${account}` : /^arn:aws:iam::\d+:/.test(p) ? p.replace(/^arn:aws:iam::\d+:(user|role)\//, (_, kind) => (kind === "user" ? "User: " : "Role: ")) : /^A[A-Z0-9]{20}$/.test(p) ? `Deleted: ${p}` : p; };
const trusted = (t: aws.AwsTopology, r: aws.IamRole) => [...new Set(aws.trustStatements(aws.trustPolicyText(t, r)).filter((s) => s.Effect === "Allow").flatMap((s) => [...aws.listOf(s.Principal?.AWS).map(principalLabel), ...aws.listOf(s.Principal?.Service).map((x) => `Service: ${x}`)]))].join(", ") || "Nobody";

function CreateRole({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const examples = trustExamples(aws.currentAccountId(t), t.iamUsers[0] && aws.arnOfIdentity(t.iamUsers[0]));
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [example, setExample] = useState(examples[0].id);
  const [trustPolicy, setTrustPolicy] = useState(examples[0].document);
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createRole(d, { name, description, trustPolicy, policyArns: picked })); if (id) window.location.hash = awsHref("iamroles", String(id)); }}>
      <h2>Create role</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Role name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="network-admin" required /></label>
        <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <label>Who's trusted<select value={example} onChange={(e) => { setExample(e.target.value); setTrustPolicy(examples.find((x) => x.id === e.target.value)!.document); }}>{examples.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
      </div>
      <DocumentField label="Trust policy (JSON)" value={trustPolicy} onChange={setTrustPolicy} />
      <PolicyPicker legend="Permissions policies (optional)" picked={picked} onChange={setPicked} />
      <p className="hint">Without a permissions policy the role can do nothing.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create role</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function IamRolePage({ id, tab = "permissions" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const r = t.iamRoles.find((x) => x.id === id);
  if (!r) return <AwsNotFound what="role" page="iamroles" list="Roles" />;
  const active = aws.assumedRole(t)?.id === id, trust = aws.trustPolicyText(t, r);
  return (
    <AwsBlade page="iamroles" list="Roles" resource={r} type="Role" icon="i-role" tabs={[{ key: "permissions", label: "Permissions" }, { key: "trust", label: "Trust relationships" }, { key: "who", label: "Who can switch" }, { key: "simulator", label: "Policy simulator" }]} tab={tab}
      actions={<>{active ? <Cmd onClick={() => run(aws.switchBack)}>Switch back</Cmd> : <Cmd onClick={() => run((d) => aws.assumeRole(d, id))}>Switch role</Cmd>}
        <DeleteButton label="Delete role" back={awsHref("iamroles")} run={run} action={(d) => aws.deleteRole(d, id)} confirmText={`Delete ${r.name}?${active ? " You have this role now, and will have your own permissions again." : ""}`} /></>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "permissions" && (
        <>
          <Essentials rows={[["Role name", r.name], ["ARN", <span className="mono">{aws.arnOfIdentity(r)}</span>], ["Role ID", <span className="mono">{r.id}</span>], ["Description", r.description ?? "–"], ["In use", active ? `Yes, ${aws.signedInUser(t)!.name} has it now` : "No"]]} />
          <AttachedPolicies of={r} run={run} attach={aws.attachRolePolicy} detach={aws.detachRolePolicy} />
        </>
      )}
      {tab === "trust" && <EditTrust key={trust} id={id} document={trust} />}
      {tab === "who" && <WhoCanSwitch role={r} />}
      {tab === "simulator" && <Simulator of={r} />}
    </AwsBlade>
  );
}

function EditTrust({ id, document }: { id: string; document: string }) {
  const { error, run, clear } = useAction();
  const [text, setText] = useState(document);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.updateTrustPolicy(d, id, text)); }}>
      <h2>Trusted entities</h2>
      <Refusal error={error} onDismiss={clear} />
      <p className="hint">Who may assume this role. Naming the account (<code>:root</code>) lets its administrators decide: a user then needs a policy that allows <code>sts:AssumeRole</code> too. A user or role named here needs nothing else.</p>
      <DocumentField label="Trust policy (JSON)" value={text} onChange={setText} />
      <p className="hint">AWS keeps the unique ID of a user or role, not its name. If you delete one, its ID shows up here, and a new one with the same name isn't trusted until you write its ARN again.</p>
      <Limits />
      <div className="actions"><button className="cmd primary" type="submit" disabled={text.trim() === document}>Update policy</button></div>
    </form>
  );
}

function WhoCanSwitch({ role }: { role: aws.IamRole }) {
  const { topology: t } = useAwsStore();
  const everyone = aws.whoCanAssume(t, role);
  return (
    <>
      <p className="hint">Two policies count: this role's trust policy, and the policies of whoever asks. The root user can never switch roles.</p>
      {everyone.length === 0 ? <Empty>There are no users yet.</Empty> : (
        <div className="grid-wrap"><table className="grid"><thead><tr><th>Who</th><th>Can switch</th><th>Why not</th></tr></thead>
          <tbody>{everyone.map(({ actor, problem }) => { const isRole = aws.isRole(actor.identity); return (
            <tr key={actor.identity.id}><td>{aws.ownerOf(actor.identity) === aws.ownerOf(role) ? <a href={awsHref(isRole ? "iamroles" : "iamusers", actor.identity.id)}>{actor.identity.name}</a> : <>{actor.identity.name}, in {aws.accountLabel(t, aws.ownerOf(actor.identity))}</>}{isRole && " (role)"}</td><td><Status value={problem ? "Deny" : "Allow"} /></td><td className="aws-long">{problem?.message ?? "–"}</td></tr>
          ); })}</tbody></table></div>
      )}
    </>
  );
}
