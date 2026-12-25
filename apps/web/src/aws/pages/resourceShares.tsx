// AWS Resource Access Manager: what this account shares with others of its organization, and what they share with it.
// Steps and names: https://docs.aws.amazon.com/ram/latest/userguide/getting-started-sharing.html
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, useAction } from "../ui";

type Run = ReturnType<typeof useAction>["run"];

/** An account, OU or the organization, by the id a share has for it. */
function principalName(t: aws.AwsTopology, id: string): string {
  const o = t.organization, unit = o?.units.find((u) => u.id === id);
  return o?.id === id ? `The whole organization (${id})` : unit ? `Organizational unit ${unit.name} (${id})` : o?.accounts.some((a) => a.id === id && !a.closed) ? `Account ${aws.accountLabel(t, id)}` : `${id}, which isn't in the organization any more`;
}
/** Everyone this account can share with. */
const choicesOf = (t: aws.AwsTopology): string[] => (t.organization ? [t.organization.id, ...t.organization.units.map((u) => u.id), ...t.organization.accounts.filter((a) => !a.closed && a.id !== aws.currentAccountId(t)).map((a) => a.id)] : []);

/** The setting in AWS RAM that everything else here waits for. */
function Sharing({ run }: { run: Run }) {
  const { topology: t } = useAwsStore();
  if (t.organization?.ramSharing) return null;
  return (
    <div className="panel">
      <h2>Sharing with AWS Organizations</h2>
      {!t.organization ? <p>There's one account so far, so there's nobody to share with. <a href={awsHref("accounts")}>Create an organization</a> with a second account first.</p> : (
        <>
          <p>Once it's enabled, the accounts of your organization can use what's shared with them without an invitation. Only the management account can enable it, once for all of them.</p>
          {aws.currentAccountId(t) === aws.ACCOUNT_ID ? <div className="actions"><button type="button" className="cmd primary" onClick={() => run(aws.enableOrganizationSharing)}>Enable sharing with AWS Organizations</button></div> : <p className="hint">You're in the account {aws.accountLabel(t, aws.currentAccountId(t))}. Switch back at the top of the page to enable it.</p>}
        </>
      )}
    </div>
  );
}

export function ResourceSharesPage() {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [creating, setCreating] = useState(false);
  const mine = t.resourceShares, theirs = aws.sharedWithMe(t);
  const table = (list: aws.ResourceShare[], last: string, cell: (s: aws.ResourceShare) => ReactNode, linked: boolean) => (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Name</th><th>ID</th><th>Transit gateways</th><th>{last}</th></tr></thead>
        <tbody>{list.map((s) => (
          <tr key={s.id}>
            <td>{linked ? <a href={awsHref("resourceshares", s.id)}>{s.name}</a> : s.name}</td><td className="mono">{s.id}</td>
            <td>{s.transitGatewayIds.length ? s.transitGatewayIds.map((id, i) => <span key={id}>{i > 0 && ", "}<a className="mono" href={awsHref("transitgateways", id)}>{id}</a></span>) : "None"}</td><td>{cell(s)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Resource shares" }]} title="Resource shares" type="What accounts of your organization let each other use" icon="i-org"
      commands={<Cmd onClick={() => setCreating(true)}>Create resource share</Cmd>}>
      <Equivalent cloud="aws" page="resourceshares" />
      <Refusal error={error} onDismiss={clear} />
      <Sharing run={run} />
      {creating && <ShareForm onClose={() => setCreating(false)} />}
      <h2 className="section-title">Shared by me</h2>
      {mine.length ? table(mine, "Shared with", (s) => s.principals.map((p) => principalName(t, p)).join(", ") || "Nobody yet", true) : <Empty>This account shares nothing. Share a transit gateway, and other accounts can attach their VPCs to it.</Empty>}
      <h2 className="section-title">Shared with me</h2>
      {theirs.length ? table(theirs, "Owner", (s) => aws.accountLabel(t, aws.ownerOf(s)), false) : <Empty>No other account shares anything with this one.</Empty>}
      <p className="hint">Only transit gateways can be shared here. On AWS other things can be too, such as subnets and prefix lists. Accounts outside the organization, which get an invitation, and customer managed permissions aren't simulated. Every Availability Zone has the same name in each account here; AWS gives them an ID for that, because the names can differ.</p>
    </BladeLayout>
  );
}

/** Create one, or change the one that's given. */
function ShareForm({ share, onClose }: { share?: aws.ResourceShare; onClose?: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState(share?.name ?? "");
  const [transitGatewayIds, setGateways] = useState(share?.transitGatewayIds ?? []);
  const [principals, setPrincipals] = useState(share?.principals ?? []);
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const everyone = [...new Set([...choicesOf(t), ...(share?.principals ?? [])])];
  const send = () => {
    if (share) { run((d) => aws.updateResourceShare(d, share.id, { name, transitGatewayIds, principals })); return; }
    const id = run((d) => aws.createResourceShare(d, { name, transitGatewayIds, principals }));
    if (id) window.location.hash = awsHref("resourceshares", String(id));
  };
  return (
    <form className={`panel${share ? " aws-after" : ""}`} onSubmit={(e) => { e.preventDefault(); send(); }}>
      <h2>{share ? "Modify resource share" : "Create resource share"}</h2>
      <Refusal error={error} />
      <div className="form-grid"><label>Name of the share<input value={name} onChange={(e) => setName(e.target.value)} placeholder="core-network" required /></label></div>
      <fieldset className="aws-groups"><legend>Transit gateways</legend>
        {t.transitGateways.map((g) => <label key={g.id}><input type="checkbox" className="aws-check" checked={transitGatewayIds.includes(g.id)} onChange={() => setGateways(toggle(transitGatewayIds, g.id))} /> <span>{aws.labelOf(g)}</span></label>)}
        {!t.transitGateways.length && <p className="hint">This account has none of its own. <a href={awsHref("transitgateways")}>Create a transit gateway</a> first.</p>}
      </fieldset>
      <fieldset className="aws-groups"><legend>Principals: who may use them</legend>
        {everyone.map((id) => <label key={id}><input type="checkbox" className="aws-check" checked={principals.includes(id)} onChange={() => setPrincipals(toggle(principals, id))} /> <span>{principalName(t, id)}</span></label>)}
        {!everyone.length && <p className="hint">There's no other account yet.</p>}
      </fieldset>
      <p className="hint">Sharing with an organizational unit covers the accounts in it and in the units under it, also those that are moved there later. {share ? "Taking an account or a transit gateway out stops new attachments. Those that are there keep working until somebody deletes them." : "The transit gateway stays yours: other accounts can attach their VPCs to it, and nothing else."}</p>
      <div className="actions"><button className="cmd primary" type="submit">{share ? "Update resource share" : "Create resource share"}</button>{onClose && <button className="cmd" type="button" onClick={onClose}>Cancel</button>}</div>
    </form>
  );
}

export function ResourceSharePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t, whole } = useAwsStore();
  const { error, run, clear } = useAction();
  const s = t.resourceShares.find((x) => x.id === id);
  if (!s) return <AwsNotFound what="resource share" page="resourceshares" list="Resource shares" />;
  const reached = aws.accountIds(t).filter((a) => a !== aws.currentAccountId(t) && aws.hasAccess(whole.organization, s, a));
  return (
    <AwsBlade page="resourceshares" list="Resource shares" resource={s} type="Resource share" icon="i-org" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<DeleteButton label="Delete resource share" back={awsHref("resourceshares")} run={run} action={(d) => aws.deleteResourceShare(d, id)} confirmText={`Delete ${s.name}? Other accounts can't attach anything new. The transit gateways and the attachments that are there stay.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Name", s.name], ["ID", <span className="mono">{s.id}</span>], ["Owner", aws.accountLabel(t, aws.currentAccountId(t))], ["Status", "Active"],
            ["Accounts that have access now", reached.map((a) => aws.accountLabel(t, a)).join(", ") || "None"],
          ]} />
          <ShareForm key={JSON.stringify(s)} share={s} />
        </>
      )}
    </AwsBlade>
  );
}
