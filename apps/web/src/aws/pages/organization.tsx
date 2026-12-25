// AWS Organizations: the tree of accounts, and the service control policies on it.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { SCP_EXAMPLES } from "../policyExamples";
import { useAwsStore } from "../store";
import { AwsNotFound, DeleteButton, Refusal, useAction } from "../ui";
import { DocumentField, Limits } from "./iam";

/** The root, then every OU and account under it, with how deep each is. */
function treeOf(o: aws.Organization): { id: string; name: string; depth: number; kind: "Root" | "Organizational unit" | "Account"; account?: aws.OrganizationAccount }[] {
  const under = (parentId: string, depth: number): ReturnType<typeof treeOf> => [
    ...o.units.filter((u) => u.parentId === parentId).flatMap((u) => [{ id: u.id, name: u.name, depth, kind: "Organizational unit" as const }, ...under(u.id, depth + 1)]),
    ...o.accounts.filter((a) => a.parentId === parentId).map((account) => ({ id: account.id, name: account.name, depth, kind: "Account" as const, account })),
  ];
  return [{ id: o.rootId, name: "Root", depth: 0, kind: "Root" }, ...under(o.rootId, 1)];
}
/** Where an account or OU can go, as "Root / Workloads / Test". */
const placeName = (o: aws.Organization, id: string) => aws.pathTo(o, id).map((x) => aws.targetName(o, x)).join(" / ");
const places = (o: aws.Organization) => [o.rootId, ...o.units.map((u) => u.id)];

function ManagementOnly() {
  const { topology: t } = useAwsStore();
  return aws.currentAccountId(t) === aws.ACCOUNT_ID ? null : <div className="banner">You're in the account {aws.accountLabel(t, aws.currentAccountId(t))}. Only the management account can change the organization. Switch back at the top of the page first.</div>;
}

const NoOrganization = ({ run }: { run: ReturnType<typeof useAction>["run"] }) => (
  <div className="panel">
    <h2>One account so far</h2>
    <p>An organization holds many accounts, each with its own networks, users and quotas. This account becomes its management account. Accounts go into organizational units, and service control policies on those limit what the accounts may do.</p>
    <div className="actions"><button type="button" className="cmd primary" onClick={() => run(aws.createOrganization)}>Create an organization</button></div>
  </div>
);

export function AccountsPage() {
  const { topology: t, whole } = useAwsStore();
  const { error, run, clear } = useAction();
  const [adding, setAdding] = useState<"account" | "unit">();
  const o = t.organization;
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "AWS accounts" }]} title="AWS accounts" type="The accounts of your organization, in organizational units" icon="i-org"
      commands={o && <><Cmd onClick={() => setAdding("account")}>Add an AWS account</Cmd><Cmd onClick={() => setAdding("unit")}>Create organizational unit</Cmd>
        <Cmd onClick={() => { if (confirm("Delete the organization, with its organizational units and policies?")) run(aws.deleteOrganization); }}>Delete organization</Cmd></>}>
      <Equivalent cloud="aws" page="accounts" />
      <Refusal error={error} onDismiss={clear} />
      {!o ? <NoOrganization run={run} /> : (
        <>
          <ManagementOnly />
          {adding === "account" && <AddAccount onClose={() => setAdding(undefined)} />}
          {adding === "unit" && <CreateUnit o={o} onClose={() => setAdding(undefined)} />}
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Organizational structure</th><th>Kind</th><th>ID</th><th>VPCs</th><th>Service control policies</th></tr></thead>
              <tbody>{treeOf(o).map((x) => (
                <tr key={x.id}>
                  <td><span style={{ paddingLeft: x.depth * 18 }}><a href={awsHref("accounts", x.id)}>{x.name}</a>{x.id === aws.ACCOUNT_ID && " (management account)"}{x.account?.closed && <> <Status value="CLOSED" /></>}</span></td>
                  <td>{x.kind}</td><td className="mono">{x.id}</td><td>{x.account ? whole.vpcs.filter((v) => aws.ownerOf(v) === x.id).length : "–"}</td>
                  <td>{o.scpsEnabled ? aws.attachedScps(o, x.id).map((p) => p.name).join(", ") : "Off"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <HowToGetIn />
          <p className="hint">Invitations, delegated administrators, IAM Identity Center and resource control policies aren't simulated. Each account has its own networks. They meet over the internet, or over a <a href={awsHref("peerings")}>peering connection</a> that one account asks for and the other accepts. And one account can <a href={awsHref("resourceshares")}>share its transit gateway</a>, so that others attach their VPCs to it. How companies arrange their accounts: <a href={awsHref("landingzones")}>landing zones explained</a>.</p>
        </>
      )}
    </BladeLayout>
  );
}

function HowToGetIn() {
  const { topology: t } = useAwsStore();
  const o = t.organization!;
  if (o.accounts.length === 1) return null;
  return (
    <div className="panel aws-after">
      <h2>Work in a member account</h2>
      <p>A new account has no user, and no root user to sign in with. It has one role, <code>{aws.MEMBER_ROLE}</code>, which trusts the management account and may do everything the service control policies leave open. So:</p>
      <ol>
        <li>In the management account, <a href={awsHref("iamusers")}>create a user</a> who may switch roles, such as one with AdministratorAccess. The root user can't switch.</li>
        <li>Pick that user at the top of the page, then the role with the account's name.</li>
        <li>Everything you make now is in that account. Pick the user again to switch back.</li>
      </ol>
    </div>
  );
}

function AddAccount({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [roleName, setRoleName] = useState<string>(aws.MEMBER_ROLE);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.createAccount(d, { name, email, roleName }))) onClose(); }}>
      <h2>Add an AWS account</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>AWS account name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="dev" required /></label>
        <label>Email address of the account's owner<input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="aws-dev@example.com" required /></label>
        <label>IAM role name<input value={roleName} onChange={(e) => setRoleName(e.target.value)} /></label>
      </div>
      <p className="hint">Make up an address: nothing is sent, and it only has to be different for every account. The account starts in the root, and you can move it afterwards.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create AWS account</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

function CreateUnit({ o, onClose }: { o: aws.Organization; onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [parentId, setParent] = useState(o.rootId);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.createOrganizationalUnit(d, { name, parentId }))) onClose(); }}>
      <h2>Create organizational unit</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Organizational unit name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Workloads" required /></label>
        <label>In<select value={parentId} onChange={(e) => setParent(e.target.value)}>{places(o).map((id) => <option key={id} value={id}>{placeName(o, id)}</option>)}</select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Create organizational unit</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

/** The page of the root, an OU or an account. */
export function OrganizationTargetPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t, whole } = useAwsStore();
  const { error, run, clear } = useAction();
  const o = t.organization, unit = o?.units.find((u) => u.id === id), account = o?.accounts.find((a) => a.id === id);
  if (!o || (!unit && !account && id !== o.rootId)) return <AwsNotFound what="account or organizational unit" page="accounts" list="AWS accounts" />;
  const management = id === aws.ACCOUNT_ID, name = aws.targetName(o, id), back = awsHref("accounts");
  const menu = [{ key: "details", label: "Details" }, { key: "policies", label: "Policies" }];
  const children = treeOf(o).filter((x) => x.id !== o.rootId && (x.account ? x.account.parentId : o.units.find((u) => u.id === x.id)!.parentId) === id);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "AWS accounts", to: back }, { label: name }]} title={name} type={`${account ? (management ? "Management account" : "Member account") : unit ? "Organizational unit" : "Root of the organization"} ${id}`} icon="i-org"
      menu={menu} active={tab} tabHref={(k) => awsHref("accounts", id, k)}
      commands={<>
        {unit && <DeleteButton label="Delete organizational unit" back={back} run={run} action={(d) => aws.deleteOrganizationalUnit(d, id)} confirmText={`Delete ${name}?`} />}
        {account && !management && !account.closed && <Cmd onClick={() => { if (confirm(`Close ${name}? Everything in it is deleted. On AWS it could be reopened for 90 days; here it can't.`)) run((d) => aws.closeAccount(d, id)); }}>Close account</Cmd>}
        {account?.closed && <DeleteButton label="Let the 90 days pass" back={back} run={run} action={(d) => aws.skipClosurePeriod(d, id)} confirmText={`Let the 90 days pass, so that ${name} leaves the organization for good?`} />}
      </>}>
      <Refusal error={error} onDismiss={clear} />
      <ManagementOnly />
      {!menu.some((x) => x.key === tab) && <Empty>There's no tab at this address.</Empty>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Name", name], ["ID", <span className="mono">{id}</span>], ["ARN", <span className="mono">{aws.organizationArn(o, id)}</span>], ["Path", placeName(o, id)],
            ...(account ? [["Email", account.email], ["Status", <Status value={account.closed ? "CLOSED" : "Active"} />], ["In it", `${whole.vpcs.filter((v) => aws.ownerOf(v) === id).length} VPCs, ${whole.instances.filter((v) => aws.ownerOf(v) === id).length} instances, ${whole.iamUsers.filter((v) => aws.ownerOf(v) === id).length} users`]] as [string, ReactNode][] : []),
          ]} />
          {account && !account.closed && <Move key={account.parentId} o={o} account={account} run={run} />}
          {account?.closed && <p className="hint">A closed account counts towards the quota of {aws.QUOTAS.accountsPerOrganization} accounts, and the organization can't be deleted, until its 90 days are over.</p>}
          {!account && (
            <>
              <h2>Children</h2>
              {children.length === 0 ? <Empty>Nothing in here yet.</Empty> : <div className="grid-wrap"><table className="grid"><thead><tr><th>Name</th><th>Kind</th><th>ID</th></tr></thead>
                <tbody>{children.map((x) => <tr key={x.id}><td><a href={awsHref("accounts", x.id)}>{x.name}</a></td><td>{x.kind}</td><td className="mono">{x.id}</td></tr>)}</tbody></table></div>}
            </>
          )}
        </>
      )}
      {tab === "policies" && <Policies o={o} id={id} run={run} />}
    </BladeLayout>
  );
}

function Move({ o, account: a, run }: { o: aws.Organization; account: aws.OrganizationAccount; run: ReturnType<typeof useAction>["run"] }) {
  const others = places(o).filter((id) => id !== a.parentId);
  const [to, setTo] = useState(others[0] ?? "");
  if (!others.length) return <p className="hint">Create an organizational unit to move this account to.</p>;
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.moveAccount(d, a.id, to)); }}>
      <h2>Move AWS account</h2>
      <label className="aws-pick">To<select value={to} onChange={(e) => setTo(e.target.value)}>{others.map((id) => <option key={id} value={id}>{placeName(o, id)}</option>)}</select></label>
      <p className="hint">The policies of its new place count from then on, and those of the old one no longer.</p>
      <div className="actions"><button className="cmd primary" type="submit">Move AWS account</button></div>
    </form>
  );
}

const ScpLink = ({ policy: p }: { policy: aws.ServiceControlPolicy }) => <a href={awsHref("scps", p.id)}>{p.name}</a>;

function Policies({ o, id, run }: { o: aws.Organization; id: string; run: ReturnType<typeof useAction>["run"] }) {
  const attached = aws.attachedScps(o, id), rest = aws.scpsOf(o).filter((p) => !attached.includes(p)), above = aws.pathTo(o, id).slice(0, -1);
  const [chosen, setChosen] = useState("");
  const policyId = rest.some((p) => p.id === chosen) ? chosen : rest[0]?.id ?? "";
  if (!o.scpsEnabled) return <Empty>Service control policies are disabled. <a href={awsHref("scps")}>Enable them</a> first.</Empty>;
  return (
    <>
      {id === aws.ACCOUNT_ID && <div className="banner">Service control policies never limit the management account, whatever is attached here or above. That's one reason to keep networks and servers out of it.</div>}
      <h2>Attached here</h2>
      <div className="grid-wrap"><table className="grid"><thead><tr><th>Policy name</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{attached.map((p) => <tr key={p.id}><td><ScpLink policy={p} /></td><td><button type="button" className="link" aria-label={`Detach ${p.name}`} onClick={() => run((d) => aws.detachScp(d, p.id, id))}>Detach</button></td></tr>)}</tbody></table></div>
      {rest.length > 0 && (
        <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.attachScp(d, policyId, id)); }}>
          <h2>Attach a service control policy</h2>
          <label className="aws-pick">Policy<select value={policyId} onChange={(e) => setChosen(e.target.value)}>{rest.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <div className="actions"><button className="cmd primary" type="submit">Attach policy</button></div>
        </form>
      )}
      {above.length > 0 && (
        <>
          <h2>From above</h2>
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Level</th><th>Policies</th></tr></thead>
            <tbody>{above.map((x) => <tr key={x}><td><a href={awsHref("accounts", x, "policies")}>{aws.targetName(o, x)}</a></td><td>{aws.attachedScps(o, x).map((p, i) => <span key={p.id}>{i > 0 && ", "}<ScpLink policy={p} /></span>)}</td></tr>)}</tbody></table></div>
        </>
      )}
      <p className="hint">An action has to be allowed at <strong>every</strong> level, from the root down to the account, and a deny at any level is final. These policies never grant anything: users and roles still need their own.</p>
      {o.accounts.some((a) => a.id === id) && <Check o={o} id={id} />}
    </>
  );
}

/** PacketWalk's own: what the service control policies say about one action, for everyone in an account or for one user or role. */
function Check({ o, id }: { o: aws.Organization; id: string }) {
  const { whole } = useAwsStore();
  const [action, setAction] = useState("ec2:CreateVpc");
  const [asked, setAsked] = useState("");
  // A policy can make an exception for a role, by aws:PrincipalArn.
  const people = [...whole.iamRoles, ...whole.iamUsers].filter((x) => aws.ownerOf(x) === id), person = people.find((x) => x.id === asked);
  const a = action.trim(), d = aws.evaluateScps(o, id, { action: a, resource: "*", region: aws.regionOf(a), principalArn: person && aws.arnOfIdentity(person) });
  const level = d.targetId && <a href={awsHref("accounts", d.targetId, "policies")}>{aws.targetName(o, d.targetId)}</a>;
  return (
    <div className="panel">
      <h2>Is an action left open?</h2>
      <label className="aws-pick">Action<input className="mono" value={action} onChange={(e) => setAction(e.target.value)} /></label>
      {people.length > 0 && <label className="aws-pick">For<select value={person?.id ?? ""} onChange={(e) => setAsked(e.target.value)}><option value="">Anyone without an exception</option>{people.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>}
      <p role="status"><Status value={d.decision === "allow" ? "Allow" : "Deny"} />{" "}
        {d.decision === "allow" ? "No service control policy is in the way. A policy in the account still has to allow it." : d.decision === "explicit-deny" ? <>{d.policy!.name}, attached to {level}, denies it.</> : <>No policy attached to {level} allows it, so it's denied for everything below.</>}</p>
    </div>
  );
}

export function ScpsPage() {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [creating, setCreating] = useState(false);
  const o = t.organization;
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Service control policies" }]} title="Service control policies" type="The most that users and roles in member accounts may do" icon="i-scp"
      commands={o && (o.scpsEnabled
        ? <><Cmd onClick={() => setCreating(true)}>Create policy</Cmd><Cmd onClick={() => { if (confirm("Disable service control policies? They're detached everywhere, and enabling them again only brings back FullAWSAccess.")) run((d) => aws.setScpsEnabled(d, false)); }}>Disable service control policies</Cmd></>
        : <Cmd onClick={() => run((d) => aws.setScpsEnabled(d, true))}>Enable service control policies</Cmd>)}>
      <Equivalent cloud="aws" page="scps" />
      <Refusal error={error} onDismiss={clear} />
      {!o ? <Empty>There's no organization yet. <a href={awsHref("accounts")}>Create one</a> first.</Empty> : (
        <>
          <ManagementOnly />
          {creating && o.scpsEnabled && <CreateScp onClose={() => setCreating(false)} />}
          {!o.scpsEnabled && <div className="banner">Service control policies are disabled, so nothing limits the member accounts.</div>}
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Name</th><th>Kind</th><th>Attached to</th><th>Description</th></tr></thead>
            <tbody>{aws.scpsOf(o).map((p) => <tr key={p.id}><td><ScpLink policy={p} /></td><td>{p.id === aws.FULL_AWS_ACCESS.id ? "AWS managed policy" : "Customer managed policy"}</td><td>{o.attachments.filter((a) => a.policyId === p.id).map((a) => aws.targetName(o, a.targetId)).join(", ") || "Nothing"}</td><td>{p.description ?? "–"}</td></tr>)}</tbody></table></div>
          <p className="hint">FullAWSAccess is attached to every root, organizational unit and account when it's made, so nothing is limited at first. Add a policy that denies something beside it, or put a policy that allows less in its place.</p>
        </>
      )}
    </BladeLayout>
  );
}

function CreateScp({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [example, setExample] = useState(SCP_EXAMPLES[0].id);
  const [document, setDocument] = useState(SCP_EXAMPLES[0].document);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createScp(d, { name, description, document })); if (id) window.location.hash = awsHref("scps", String(id)); }}>
      <h2>Create policy</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Policy name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="central-vpcs" required /></label>
        <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <label>Start from an example<select value={example} onChange={(e) => { setExample(e.target.value); setDocument(SCP_EXAMPLES.find((x) => x.id === e.target.value)!.document); }}>{SCP_EXAMPLES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
      </div>
      <DocumentField label="Policy document (JSON)" value={document} onChange={setDocument} />
      <Limits />
      <p className="hint">It does nothing until it's attached to the root, an organizational unit or an account.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create policy</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function ScpPage({ id, tab = "content" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const o = t.organization, p = o && aws.scpsOf(o).find((x) => x.id === id);
  if (!o || !p) return <AwsNotFound what="service control policy" page="scps" list="Service control policies" />;
  const managed = p.id === aws.FULL_AWS_ACCESS.id, targets = o.attachments.filter((a) => a.policyId === id).map((a) => a.targetId);
  const menu = [{ key: "content", label: "Content" }, { key: "targets", label: "Targets" }];
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Service control policies", to: awsHref("scps") }, { label: p.name }]} title={p.name} type={`${managed ? "AWS managed" : "Customer managed"} service control policy ${id}`} icon="i-scp"
      menu={menu} active={tab} tabHref={(k) => awsHref("scps", id, k)}
      commands={!managed && <DeleteButton label="Delete policy" back={awsHref("scps")} run={run} action={(d) => aws.deleteScp(d, id)} confirmText={`Delete ${p.name}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      <ManagementOnly />
      {!menu.some((x) => x.key === tab) && <Empty>There's no tab at this address.</Empty>}
      {tab === "content" && (
        <>
          <Essentials rows={[["Policy name", p.name], ["ARN", <span className="mono">{aws.organizationArn(o, id)}</span>], ["Description", p.description ?? "–"]]} />
          {managed ? <><p className="hint">You can't change it.</p><pre className="code" tabIndex={0} aria-label="Policy document"><code>{p.document}</code></pre></> : <EditScp key={p.document} policy={p} />}
        </>
      )}
      {tab === "targets" && (targets.length === 0 ? <Empty>It isn't attached to anything, so it does nothing. Attach it on the Policies tab of the root, an organizational unit or an account.</Empty> : (
        <div className="grid-wrap"><table className="grid"><thead><tr><th>Target</th><th>ID</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{targets.map((x) => <tr key={x}><td><a href={awsHref("accounts", x, "policies")}>{aws.targetName(o, x)}</a></td><td className="mono">{x}</td><td><button type="button" className="link" aria-label={`Detach from ${aws.targetName(o, x)}`} onClick={() => run((d) => aws.detachScp(d, id, x))}>Detach</button></td></tr>)}</tbody></table></div>
      ))}
    </BladeLayout>
  );
}

function EditScp({ policy: p }: { policy: aws.ServiceControlPolicy }) {
  const { error, run, clear } = useAction();
  const [text, setText] = useState(p.document);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.updateScp(d, p.id, text)); }}>
      <h2>Edit policy</h2>
      <Refusal error={error} onDismiss={clear} />
      <DocumentField label="Policy document (JSON)" value={text} onChange={setText} />
      <Limits />
      <div className="actions"><button className="cmd primary" type="submit" disabled={text.trim() === p.document}>Save changes</button></div>
    </form>
  );
}
