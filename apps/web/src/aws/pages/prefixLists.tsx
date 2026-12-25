import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

export function PrefixListsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Managed prefix lists" }]} title="Managed prefix lists" type="Named sets of CIDR blocks to use in rules" icon="i-pl"
      commands={<Cmd onClick={() => setCreating(true)}>Create prefix list</Cmd>}>
      <Equivalent cloud="aws" page="prefixlists" />
      {creating && <CreatePrefixList onClose={() => setCreating(false)} />}
      {t.prefixLists.length === 0 ? <Empty>No prefix lists yet. Put addresses you use often, such as your offices, in one list and name it in security group rules.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Prefix list ID</th><th>Prefix list name</th><th>Entries</th><th>Max entries</th><th>Version</th></tr></thead>
            <tbody>
              {t.prefixLists.map((p) => (
                <tr key={p.id}><td className="mono"><a href={awsHref("prefixlists", p.id)}>{p.id}</a></td><td>{p.name}</td><td>{p.entries.length}</td><td>{p.maxEntries}</td><td>{p.version}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h2>AWS-managed prefix lists</h2>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Prefix list ID</th><th>Prefix list name</th><th>Weight</th></tr></thead>
          <tbody>{aws.AWS_PREFIX_LISTS.map((p) => <tr key={p.id}><td className="mono"><a href={awsHref("prefixlists", p.id)}>{p.id}</a></td><td>{p.name}</td><td>{p.maxEntries}</td></tr>)}</tbody>
        </table>
      </div>
      <p className="hint">AWS keeps lists of its own services' addresses, for security group rules and gateway endpoints. You can use them, but not change them. Their IDs and addresses here are simulated. AWS has more of them, and lets you route to your own lists too, which isn't simulated.</p>
    </BladeLayout>
  );
}

function CreatePrefixList({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [max, setMax] = useState("5");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createPrefixList(d, { name, maxEntries: Number(max) })); if (id) window.location.hash = awsHref("prefixlists", String(id), "entries"); }}>
      <h2>Create prefix list</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Prefix list name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="offices" required /></label>
        <label>Max entries<input className="mono" inputMode="numeric" value={max} onChange={(e) => setMax(e.target.value)} required /></label>
      </div>
      <p className="hint">A rule that uses the list counts as this many rules, however many entries it has, so don't make it bigger than you need. IPv4 only here.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create prefix list</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "entries", label: "Entries" }, { key: "associations", label: "Associations" }];

export function PrefixListPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const p = t.prefixLists.find((x) => x.id === id);
  const managed = aws.AWS_PREFIX_LISTS.find((x) => x.id === id);
  if (managed) return <AwsManagedList list={managed} />;
  if (!p) return <AwsNotFound what="prefix list" page="prefixlists" list="Managed prefix lists" />;
  const users = aws.groupsUsingList(t, id);
  return (
    <AwsBlade page="prefixlists" list="Managed prefix lists" resource={p} type="Prefix list" icon="i-pl" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete prefix list" back={awsHref("prefixlists")} run={run} action={(d) => aws.deletePrefixList(d, id)} confirmText={`Delete ${aws.labelOf(p)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Prefix list ID", <span className="mono">{p.id}</span>],
            ["Prefix list name", p.name],
            ["Address family", "IPv4"],
            ["Entries", <a href={awsHref("prefixlists", id, "entries")}>{p.entries.length}</a>],
            ["Max entries", p.maxEntries],
            ["Version", p.version],
          ]} />
          <Resize key={p.maxEntries} list={p} />
        </>
      )}
      {tab === "entries" && <Entries key={p.version} list={p} />}
      {tab === "associations" && (users.length === 0 ? <Empty>No security group uses this list yet.</Empty> : (
        <div className="grid-wrap">
          <table className="grid"><thead><tr><th>Security group</th><th>VPC</th></tr></thead>
            <tbody>{users.map((g) => <tr key={g.id}><td><ResourceLink page="securitygroups" of={g} /></td><td><ResourceLink page="vpcs" of={aws.vpcOf(t, g)} /></td></tr>)}</tbody>
          </table>
        </div>
      ))}
    </AwsBlade>
  );
}

/** One of AWS's own lists: to look at only. */
function AwsManagedList({ list: p }: { list: aws.PrefixList }) {
  const { topology: t } = useAwsStore();
  const users = aws.groupsUsingList(t, p.id);
  const endpoints = aws.gatewayEndpoints(t).filter((e) => aws.serviceOf(e.service).list.id === p.id);
  const cloudFront = p.id === aws.CLOUDFRONT_LIST.id;
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Managed prefix lists", to: awsHref("prefixlists") }, { label: p.name }]} title={p.name} type={`AWS-managed prefix list ${p.id}`} icon="i-pl">
      <Essentials rows={[
        ["Prefix list ID", <span className="mono">{p.id}</span>],
        ["Owner ID", "AWS"],
        ["Entries (simulated)", <span className="mono">{p.entries.map((e) => e.cidr).join(", ")}</span>],
        ["Weight", p.maxEntries],
        ...(cloudFront ? [] : [["Gateway endpoints", endpoints.length ? endpoints.map((e, i) => <span key={e.id}>{i > 0 && ", "}<ResourceLink page="endpoints" of={e} /></span>) : "None"] as [string, ReactNode]]),
        ["Security groups", users.length ? users.map((g, i) => <span key={g.id}>{i > 0 && ", "}<ResourceLink page="securitygroups" of={g} /></span>) : "None"],
      ]} />
      {cloudFront && <p className="hint">The addresses that <a href={awsHref("distributions")}>CloudFront</a> connects to origins from. Allow only this list in a load balancer's security group, and nobody can go round CloudFront. Its weight leaves room for only 5 more rules in that group.</p>}
      <p className="hint">The weight is how many rules or routes the list counts as. A network ACL rule can't name a prefix list, so it needs the addresses themselves.</p>
    </BladeLayout>
  );
}

function Resize({ list }: { list: aws.PrefixList }) {
  const { error, run } = useAction();
  const [max, setMax] = useState(String(list.maxEntries));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.resizePrefixList(d, list.id, Number(max))); }}>
      <h2>Resize prefix list</h2>
      <Refusal error={error} />
      <label className="aws-pick">New max entries<input className="mono" inputMode="numeric" value={max} onChange={(e) => setMax(e.target.value)} required /></label>
      <p className="hint">Refused when a security group that uses the list has no room for the new size.</p>
      <div className="actions"><button className="cmd primary" type="submit" disabled={max === String(list.maxEntries)}>Resize</button></div>
    </form>
  );
}

function Entries({ list }: { list: aws.PrefixList }) {
  const { error, run } = useAction();
  const [cidr, setCidr] = useState("");
  const [description, setDescription] = useState("");
  return (
    <>
      <Refusal error={error} />
      {list.entries.length === 0 ? <Empty>No entries, so rules that use this list match nothing.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>CIDR block</th><th>Description</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.entries.map((e, i) => (
                <tr key={i}><td className="mono">{e.cidr}</td><td>{e.description ?? "–"}</td>
                  <td><button type="button" className="link" aria-label={`Remove ${e.cidr}`} onClick={() => run((d) => aws.setPrefixListEntries(d, list.id, list.entries.filter((_, j) => j !== i)))}>Remove</button></td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setPrefixListEntries(d, list.id, [...list.entries, { cidr, description }])); }}>
        <h2>Add new entry</h2>
        <div className="form-grid">
          <label>CIDR block<input className="mono" value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="203.0.113.0/24" required /></label>
          <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        </div>
        <p className="hint">Each change makes a new version, and every rule that uses the list follows it at once. Going back to an older version isn't simulated.</p>
        <div className="actions"><button className="cmd primary" type="submit">Add entry</button></div>
      </form>
    </>
  );
}
