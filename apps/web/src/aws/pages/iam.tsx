import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { POLICY_EXAMPLES } from "../policyExamples";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, useAction } from "../ui";

const ROOT = "Root user";

/** Who makes the changes, and with which role. It's there once the account has a user to pick. */
export function UserSwitcher() {
  const { whole: t } = useAwsStore();
  const { error, run, clear } = useAction();
  if (!t.iamUsers.length) return null;
  /** Users and roles of the member accounts, with the name of their account. */
  const named = (x: aws.IamUser | aws.IamRole) => (x.ownerId ? `${x.name} · ${t.organization?.accounts.find((a) => a.id === x.ownerId)?.name ?? x.ownerId}` : x.name);
  const user = aws.signedInUser(t), role = aws.assumedRole(t);
  const pick = (value: string) => {
    const [kind, id] = value.split(":");
    // Picking yourself while you have a role is switching back.
    run((d) => (kind === "role" ? aws.assumeRole(d, id) : id && id === user?.id ? aws.switchBack(d) : aws.signIn(d, id || undefined)));
  };
  return (
    <div className="account">
      <label>
        <span className="sr-only">Signed in as</span>
        <select value={role ? `role:${role.id}` : `user:${user?.id ?? ""}`} onChange={(e) => pick(e.target.value)} title={role ? `${user!.name}, with the role ${named(role)}` : "Signed in as"}>
          <optgroup label="Sign in as">
            <option value="user:">{ROOT}</option>
            {t.iamUsers.map((u) => <option key={u.id} value={`user:${u.id}`}>{named(u)}</option>)}
          </optgroup>
          {t.iamRoles.length > 0 && <optgroup label="Switch role">{t.iamRoles.map((r) => <option key={r.id} value={`role:${r.id}`}>{named(r)}</option>)}</optgroup>}
        </select>
      </label>
      {error && <div className="account-refusal"><Refusal error={error} onDismiss={clear} /></div>}
    </div>
  );
}

export const policyPage = (t: aws.AwsTopology, p: aws.NamedPolicy) => awsHref("iampolicies", t.iamPolicies.find((x) => aws.arnOfPolicy(x) === p.arn)?.id ?? p.name);
const typeOf = (t: aws.AwsTopology, arn: string) => (t.iamPolicies.some((p) => aws.arnOfPolicy(p) === arn) ? "Customer managed" : "AWS managed");

export function IamUsersPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  const me = aws.signedInUser(t), role = aws.assumedRole(t);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Users" }]} title="Users" type="People and programs with their own sign-in to the account" icon="i-user"
      commands={<Cmd onClick={() => setCreating(true)}>Create user</Cmd>}>
      <Equivalent cloud="aws" page="iamusers" />
      {creating && <CreateUser onClose={() => setCreating(false)} />}
      <p>You're signed in as <strong>{me ? me.name : "the root user"}</strong>{t.organization && <> in the account {aws.accountLabel(t, aws.currentAccountId(t))}</>}{role && <>, with the permissions of the role <strong>{role.name}</strong></>}. {t.iamUsers.length ? "Pick someone else at the top of the page to try what they may do." : "Create a user, then pick them at the top of the page to try what they may do."}</p>
      {t.iamUsers.length === 0 ? <Empty>No users yet.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>User name</th><th>Policies</th><th>User ID</th></tr></thead>
            <tbody>{t.iamUsers.map((u) => <tr key={u.id}><td><a href={awsHref("iamusers", u.id)}>{u.name}</a></td><td>{aws.policiesOf(t, u).map((p) => p.name).join(", ") || "None"}</td><td className="mono">{u.id}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      <p className="hint">The root user came with the account and can do everything, whatever the policies say.{t.organization && " A member account that's made in an organization has no root user to sign in with."} AWS strongly recommends not using it for everyday tasks. PacketWalk checks what a user changes, not what they look at: on AWS you'd need permission for that too. Groups, passwords and access keys aren't simulated.</p>
    </BladeLayout>
  );
}

export function PolicyPicker({ legend, picked, onChange }: { legend: string; picked: string[]; onChange: (arns: string[]) => void }) {
  const { topology: t } = useAwsStore();
  return (
    <fieldset className="aws-groups"><legend>{legend}</legend>
      {aws.managedPolicies(t).map((p) => <label key={p.arn}><input type="checkbox" className="aws-check" checked={picked.includes(p.arn)} onChange={(e) => onChange(e.target.checked ? [...picked, p.arn] : picked.filter((x) => x !== p.arn))} /> {p.name}</label>)}
    </fieldset>
  );
}

function CreateUser({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createUser(d, { name, policyArns: picked })); if (id) window.location.hash = awsHref("iamusers", String(id)); }}>
      <h2>Create user</h2>
      <Refusal error={error} />
      <div className="form-grid"><label>User name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="sam" required /></label></div>
      <PolicyPicker legend="Attach policies directly (optional)" picked={picked} onChange={setPicked} />
      <p className="hint">Without a policy the user can do nothing.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create user</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function IamUserPage({ id, tab = "permissions" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const u = t.iamUsers.find((x) => x.id === id);
  if (!u) return <AwsNotFound what="user" page="iamusers" list="Users" />;
  const me = t.signedInAs === id, role = me ? aws.assumedRole(t) : undefined;
  return (
    <AwsBlade page="iamusers" list="Users" resource={u} type="User" icon="i-user" tabs={[{ key: "permissions", label: "Permissions" }, { key: "simulator", label: "Policy simulator" }]} tab={tab}
      actions={<>{!me && <Cmd onClick={() => run((d) => aws.signIn(d, id))}>Sign in as {u.name}</Cmd>}{role && <Cmd onClick={() => run(aws.switchBack)}>Switch back</Cmd>}
        <DeleteButton label="Delete user" back={awsHref("iamusers")} run={run} action={(d) => aws.deleteUser(d, id)} confirmText={`Delete ${u.name}?${me ? " You're signed in as this user, and will be the root user again." : ""}`} /></>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "permissions" && (
        <>
          <Essentials rows={[["User name", u.name], ["ARN", <span className="mono">{aws.arnOfIdentity(u)}</span>], ["User ID", <span className="mono">{u.id}</span>], ["Signed in", role ? <>Yes, with the role <a href={awsHref("iamroles", role.id)}>{role.name}</a> instead of these permissions</> : me ? "Yes, that's you now" : "No"]]} />
          <AttachedPolicies of={u} run={run} attach={aws.attachUserPolicy} detach={aws.detachUserPolicy} />
        </>
      )}
      {tab === "simulator" && <Simulator of={u} />}
    </AwsBlade>
  );
}

type Change = (t: aws.AwsTopology, id: string, arn: string) => aws.Result;
/** The policies of a user or a role. */
export function AttachedPolicies({ of: u, run, attach, detach }: { of: aws.IamUser | aws.IamRole; run: ReturnType<typeof useAction>["run"]; attach: Change; detach: Change }) {
  const { topology: t } = useAwsStore();
  const attached = aws.policiesOf(t, u), rest = aws.managedPolicies(t).filter((p) => !u.policyArns.includes(p.arn));
  const [chosen, setChosen] = useState("");
  const arn = rest.some((p) => p.arn === chosen) ? chosen : rest[0]?.arn ?? "";
  return (
    <>
      <h2>Permissions policies</h2>
      {attached.length === 0 ? <Empty>No policies, so {u.name} can do nothing.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Policy name</th><th>Type</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{attached.map((p) => <tr key={p.arn}><td><a href={policyPage(t, p)}>{p.name}</a></td><td>{typeOf(t, p.arn)}</td><td><button type="button" className="link" aria-label={`Remove ${p.name}`} onClick={() => run((d) => detach(d, u.id, p.arn))}>Remove</button></td></tr>)}</tbody>
          </table>
        </div>
      )}
      {rest.length > 0 && (
        <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => attach(d, u.id, arn)); }}>
          <h2>Add permissions</h2>
          <label className="aws-pick">Policy<select value={arn} onChange={(e) => setChosen(e.target.value)}>{rest.map((p) => <option key={p.arn} value={p.arn}>{p.name}</option>)}</select></label>
          <div className="actions"><button className="cmd primary" type="submit">Add permissions</button></div>
        </form>
      )}
      <p className="hint">The policies count together. One Allow is enough, in whichever policy it is, but one Deny that applies beats every Allow. What nothing allows is denied. A policy of your own is on the <a href={awsHref("iampolicies")}>Policies</a> page.</p>
    </>
  );
}

const ACTIONS = ["ec2:CreateVpc", "ec2:DeleteVpc", "ec2:CreateSubnet", "ec2:CreateRoute", "ec2:AuthorizeSecurityGroupIngress", "ec2:RunInstances", "ec2:CreateTransitGateway", "elasticloadbalancing:CreateLoadBalancer", "route53:CreateHostedZone", "s3:CreateBucket", "iam:CreateUser", "sts:AssumeRole"];

/** AWS has a simulator of its own, on another site. This one asks the same question, with the resource's own tags. */
export function Simulator({ of: u }: { of: aws.IamUser | aws.IamRole }) {
  const { topology: t } = useAwsStore();
  const [action, setAction] = useState("ec2:DeleteVpc");
  const [arn, setArn] = useState("*");
  const a = action.trim(), resource = arn.trim() || "*";
  const d = aws.judge(t, u, { action: a, region: aws.regionOf(a, resource) }, { arn: resource, tags: aws.tagsOfArn(t, resource) });
  const where = d.policy && <><a href={d.scp ? awsHref("scps", d.policy.arn.split("/").pop()!) : policyPage(t, d.policy)}>{d.policy.name}</a>, statement {d.statement}{d.sid ? ` (${d.sid})` : ""}</>;
  return (
    <div className="panel">
      <h2>May {u.name} do this?</h2>
      <div className="form-grid">
        <label>Action<input className="mono" list="iam-actions" value={action} onChange={(e) => setAction(e.target.value)} /></label>
        <label>Resource ARN, or *<input className="mono" value={arn} onChange={(e) => setArn(e.target.value)} /></label>
      </div>
      <datalist id="iam-actions">{ACTIONS.map((x) => <option key={x} value={x} />)}</datalist>
      <p role="status"><Status value={d.decision === "allow" ? "Allow" : "Deny"} />{" "}
        {d.decision === "allow" ? <>Allowed by {where}, and nothing denies it.</> : d.decision === "explicit-deny" ? <>Denied by {where}. An explicit deny beats every allow{d.scp && ", and this one is the organization's: a service control policy"}.</> : d.scp ? <>No service control policy allows it, at some level between the organization's root and this account. The account's own policies can't change that.</> : <>No policy allows it. That's an implicit deny.</>}</p>
      {a.toLowerCase() === "sts:assumerole" && <p className="hint">This is only half of it: a role's trust policy decides too. "Who can switch" on the role's page counts both.</p>}
      <p className="hint">Write <code>*</code> for the resource when the action isn't about one that exists yet. A statement about particular ARNs then doesn't match. An ARN looks like <span className="mono">arn:aws:ec2:{aws.REGION.code}:{aws.currentAccountId(t)}:vpc/vpc-…</span></p>
    </div>
  );
}

const attachedTo = (t: aws.AwsTopology, arn: string) => aws.usersWithPolicy(t, arn).length + aws.rolesWithPolicy(t, arn).length;

export function IamPoliciesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Policies" }]} title="Policies" type="What may be done, on which resources" icon="i-policy"
      commands={<Cmd onClick={() => setCreating(true)}>Create policy</Cmd>}>
      {creating && <CreatePolicy onClose={() => setCreating(false)} />}
      <h2>Customer managed</h2>
      {t.iamPolicies.length === 0 ? <Empty>No policies of your own yet.</Empty> : (
        <div className="grid-wrap">
          <table className="grid"><thead><tr><th>Policy name</th><th>Attached to</th><th>Description</th></tr></thead>
            <tbody>{t.iamPolicies.map((p) => <tr key={p.id}><td><a href={awsHref("iampolicies", p.id)}>{p.name}</a></td><td>{attachedTo(t, aws.arnOfPolicy(p))}</td><td>{p.description ?? "–"}</td></tr>)}</tbody></table>
        </div>
      )}
      <h2>AWS managed</h2>
      <div className="grid-wrap">
        <table className="grid"><thead><tr><th>Policy name</th><th>Attached to</th><th>What it's for</th></tr></thead>
          <tbody>{aws.AWS_MANAGED_POLICIES.map((p) => <tr key={p.arn}><td><a href={awsHref("iampolicies", p.name)}>{p.name}</a></td><td>{attachedTo(t, p.arn)}</td><td>{p.description}</td></tr>)}</tbody></table>
      </div>
      <p className="hint">AWS maintains its own policies, and you can't change them. It has many more than these. Most allow their actions on every resource, so a policy of your own can be stricter.</p>
    </BladeLayout>
  );
}

export const DocumentField = ({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) => (
  <label>{label}<textarea className="mono" aria-label={label} rows={16} spellCheck={false} autoCapitalize="off" value={value} onChange={(e) => onChange(e.target.value)} /></label>
);
export const Limits = () => <p className="hint">Simulated condition operators: {aws.CONDITION_OPERATORS.map((o, i) => <span key={o}>{i > 0 && ", "}<code>{o}</code></span>)}, each also with <code>IfExists</code>. Keys: {aws.CONDITION_KEYS.map((k, i) => <span key={k}>{i > 0 && ", "}<code>{k.endsWith("/") ? `${k}tag-key` : k}</code></span>)}. Policy variables aren't simulated.</p>;

function CreatePolicy({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [example, setExample] = useState(POLICY_EXAMPLES[0].id);
  const [document, setDocument] = useState(POLICY_EXAMPLES[0].document);
  const pick = (id: string) => { setExample(id); setDocument(POLICY_EXAMPLES.find((x) => x.id === id)!.document); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createPolicy(d, { name, description, document })); if (id) window.location.hash = awsHref("iampolicies", String(id)); }}>
      <h2>Create policy</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Policy name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="network-builders" required /></label>
        <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <label>Start from an example<select value={example} onChange={(e) => pick(e.target.value)}>{POLICY_EXAMPLES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
      </div>
      <DocumentField label="Policy document (JSON)" value={document} onChange={setDocument} />
      <Limits />
      <div className="actions"><button className="cmd primary" type="submit">Create policy</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const Json = ({ text }: { text: string }) => <pre className="code" tabIndex={0} aria-label="Policy document"><code>{text}</code></pre>;

function Entities({ arn }: { arn: string }) {
  const { topology: t } = useAwsStore();
  const users = aws.usersWithPolicy(t, arn), roles = aws.rolesWithPolicy(t, arn);
  return users.length + roles.length === 0 ? <Empty>No user or role has this policy.</Empty> : (
    <div className="grid-wrap"><table className="grid"><thead><tr><th>Entity name</th><th>Entity type</th></tr></thead>
      <tbody>{users.map((u) => <tr key={u.id}><td><a href={awsHref("iamusers", u.id)}>{u.name}</a></td><td>User</td></tr>)}{roles.map((r) => <tr key={r.id}><td><a href={awsHref("iamroles", r.id)}>{r.name}</a></td><td>Role</td></tr>)}</tbody></table></div>
  );
}

export function IamPolicyPage({ id, tab = "permissions" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const managed = aws.AWS_MANAGED_POLICIES.find((x) => x.name === id);
  if (managed) return <AwsManagedPolicyPage policy={managed} />;
  const p = t.iamPolicies.find((x) => x.id === id);
  if (!p) return <AwsNotFound what="policy" page="iampolicies" list="Policies" />;
  const current = p.versions.find((v) => v.id === p.defaultVersion)!;
  return (
    <AwsBlade page="iampolicies" list="Policies" resource={p} type="Customer managed policy" icon="i-policy" tabs={[{ key: "permissions", label: "Permissions" }, { key: "entities", label: "Entities attached" }, { key: "versions", label: "Policy versions" }]} tab={tab}
      actions={<DeleteButton label="Delete policy" back={awsHref("iampolicies")} run={run} action={(d) => aws.deletePolicy(d, id)} confirmText={`Delete ${p.name}, with all its versions?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "permissions" && (
        <>
          <Essentials rows={[["Policy name", p.name], ["ARN", <span className="mono">{aws.arnOfPolicy(p)}</span>], ["Description", p.description ?? "–"], ["Default version", `v${p.defaultVersion}`]]} />
          <EditPolicy key={p.defaultVersion} policy={p} document={current.document} />
        </>
      )}
      {tab === "entities" && <Entities arn={aws.arnOfPolicy(p)} />}
      {tab === "versions" && (
        <>
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Version</th><th>Default</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{[...p.versions].reverse().map((v) => <tr key={v.id}><td>v{v.id}</td><td>{v.id === p.defaultVersion ? "Yes" : "No"}</td>
              <td>{v.id !== p.defaultVersion && <button type="button" className="link" aria-label={`Set v${v.id} as default`} onClick={() => run((d) => aws.setDefaultPolicyVersion(d, id, v.id))}>Set as default</button>}</td></tr>)}</tbody></table></div>
          <p className="hint">The default version is the one in effect, for everyone who has the policy. A policy keeps five versions at most. Saving a sixth takes the place of the oldest one that isn't the default.</p>
        </>
      )}
    </AwsBlade>
  );
}

function EditPolicy({ policy: p, document }: { policy: aws.IamPolicy; document: string }) {
  const { error, run, clear } = useAction();
  const [text, setText] = useState(document);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.editPolicy(d, p.id, text)); }}>
      <h2>Permissions defined in this policy</h2>
      <Refusal error={error} onDismiss={clear} />
      <DocumentField label="Policy document (JSON)" value={text} onChange={setText} />
      <Limits />
      <div className="actions"><button className="cmd primary" type="submit" disabled={text.trim() === document}>Save changes</button></div>
    </form>
  );
}

/** One of AWS's own: to look at only. */
function AwsManagedPolicyPage({ policy: p }: { policy: aws.AwsManagedPolicy }) {
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Policies", to: awsHref("iampolicies") }, { label: p.name }]} title={p.name} type="AWS managed policy" icon="i-policy">
      <Essentials rows={[["Policy name", p.name], ["ARN", <span className="mono">{p.arn}</span>], ["What it's for", p.description], ["Copied from version", p.version]]} />
      <h2>Entities attached</h2>
      <Entities arn={p.arn} />
      <h2>Permissions defined in this policy</h2>
      <p className="hint">You can't change it. To do something else, copy it into a <a href={awsHref("iampolicies")}>policy of your own</a>, which leaves out some conditions AWS uses here.</p>
      <Json text={JSON.stringify(p.document, null, 2)} />
    </BladeLayout>
  );
}
