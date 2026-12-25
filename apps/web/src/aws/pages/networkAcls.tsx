import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials, Status } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";
import { draftOf, matchOf, TrafficFields, TryTraffic } from "./ruleForm";

export function NetworkAclsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Network ACLs" }]} title="Network ACLs" type="Stateless allow and deny rules at the edge of each subnet" icon="i-acl"
      commands={<Cmd onClick={() => setCreating(true)}>Create network ACL</Cmd>}>
      <Equivalent cloud="aws" page="networkacls" />
      {creating && <CreateNetworkAcl onClose={() => setCreating(false)} />}
      {t.networkAcls.length === 0 ? <Empty>No network ACLs yet. Each VPC you create comes with a default one.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Network ACL ID</th><th>Associated with</th><th>Default</th><th>VPC</th><th>Inbound rules</th><th>Outbound rules</th></tr></thead>
            <tbody>
              {t.networkAcls.map((a) => {
                const n = aws.subnetsOfAcl(t, a).length;
                return (
                  <tr key={a.id}>
                    <td><Name of={a} /></td>
                    <td className="mono"><a href={awsHref("networkacls", a.id)}>{a.id}</a></td>
                    <td>{n === 0 ? "–" : `${n} subnet${n === 1 ? "" : "s"}`}</td>
                    <td>{aws.isDefaultAcl(t, a) ? "Yes" : "No"}</td>
                    <td><ResourceLink page="vpcs" of={aws.vpcOf(t, a)} /></td>
                    <td>{a.inbound.length} and *</td>
                    <td>{a.outbound.length} and *</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateNetworkAcl({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [name, setName] = useState("");
  if (!t.vpcs.length) return <div className="panel"><p>A network ACL belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createNetworkAcl(d, { vpcId, name })); if (id) window.location.hash = awsHref("networkacls", String(id), "inbound"); }}>
      <h2>Create network ACL</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-network-acl-01" /></label>
        <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <p className="hint">A new network ACL blocks everything in both directions until you add rules, and no subnet uses it until you associate one.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create network ACL</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "inbound", label: "Inbound rules" }, { key: "outbound", label: "Outbound rules" }, { key: "associations", label: "Subnet associations" }];

export function NetworkAclPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const a = t.networkAcls.find((x) => x.id === id);
  if (!a) return <AwsNotFound what="network ACL" page="networkacls" list="Network ACLs" />;
  const isDefault = aws.isDefaultAcl(t, a);
  const inVpc = t.subnets.filter((s) => s.vpcId === a.vpcId);
  return (
    <AwsBlade page="networkacls" list="Network ACLs" resource={a} type="Network ACL" icon="i-acl" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete network ACL" back={awsHref("networkacls")} run={run} action={(d) => aws.deleteNetworkAcl(d, id)} confirmText={`Delete ${aws.labelOf(a)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Network ACL ID", <span className="mono">{a.id}</span>],
            ["VPC", <ResourceLink page="vpcs" of={aws.vpcOf(t, a)} />],
            ["Default", isDefault ? "Yes" : "No"],
            ["Associated with", <a href={awsHref("networkacls", id, "associations")}>{aws.subnetsOfAcl(t, a).length} subnet(s)</a>],
            ["Inbound rules", <a href={awsHref("networkacls", id, "inbound")}>{a.inbound.length} of {aws.QUOTAS.rulesPerNetworkAcl}, and *</a>],
            ["Outbound rules", <a href={awsHref("networkacls", id, "outbound")}>{a.outbound.length} of {aws.QUOTAS.rulesPerNetworkAcl}, and *</a>],
          ]} />
          <p className="hint">Rules are read from the lowest number up, and the first match decides. They apply when traffic enters or leaves a subnet, not within one. Network ACLs are stateless: a reply needs a rule of its own, for the port the client chose. They don't filter Amazon DNS, DHCP or instance metadata.</p>
        </>
      )}
      {(tab === "inbound" || tab === "outbound") && <Entries key={tab} acl={a} direction={tab} />}
      {tab === "associations" && (
        <>
          <p>{isDefault ? "Subnets that aren't associated with another network ACL use this one. Tick a subnet to bring it back here." : "Tick a subnet to give it this network ACL. A subnet has one at a time. Untick it and it goes back to the VPC's default one."}</p>
          {inVpc.length === 0 ? <Empty>This VPC has no subnets yet.</Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Associated here</th><th>Subnet</th><th>IPv4 CIDR</th><th>Network ACL in use</th></tr></thead>
                <tbody>
                  {inVpc.map((s) => {
                    const used = aws.networkAclFor(t, s);
                    const here = used?.id === id;
                    return (
                      <tr key={s.id}>
                        <td><input type="checkbox" className="aws-check" aria-label={`Associate ${aws.labelOf(s)}`} checked={here} disabled={here && isDefault} onChange={(e) => run((d) => aws.associateNetworkAcl(d, s.id, e.target.checked ? id : undefined))} /></td>
                        <td><ResourceLink page="subnets" of={s} /></td>
                        <td className="mono">{s.cidr}</td>
                        <td>{here ? "This one" : <ResourceLink page="networkacls" of={used} />}{!s.networkAclId && ", the default"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </AwsBlade>
  );
}

/** The rules in the order AWS reads them, `*` last. */
export function EntriesTable({ acl, direction, onEdit, onDelete }: { acl: aws.NetworkAcl; direction: aws.Direction; onEdit?: (e: aws.NetworkAclEntry) => void; onDelete?: (e: aws.NetworkAclEntry) => void }) {
  return (
    <div className="grid-wrap">
      <table className="grid">
        <thead><tr><th>Rule number</th><th>Type</th><th>Protocol</th><th>Port range</th><th>{direction === "inbound" ? "Source" : "Destination"}</th><th>Allow/Deny</th>{onEdit && <th><span className="sr-only">Actions</span></th>}</tr></thead>
        <tbody>
          {aws.entriesOf(acl, direction).map((e) => (
            <tr key={e.number}>
              <td className="mono">{aws.entryLabel(e)}</td><td>{aws.ruleType(e)}</td><td>{aws.protocolLabel(e)}</td><td className="mono">{aws.portLabel(e)}</td><td className="mono">{e.cidr}</td>
              <td><Status value={e.action === "allow" ? "Allow" : "Deny"} /></td>
              {onEdit && (
                <td className="rule-actions">
                  {e === aws.FINAL_ENTRY ? "Always last" : (
                    <>
                      <button type="button" className="link" aria-label={`Edit rule ${e.number}`} onClick={() => onEdit(e)}>Edit</button>
                      <button type="button" className="link" aria-label={`Delete rule ${e.number}`} onClick={() => onDelete?.(e)}>Delete</button>
                    </>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Entries({ acl, direction }: { acl: aws.NetworkAcl; direction: aws.Direction }) {
  const { error, run, clear } = useAction();
  const [editing, setEditing] = useState<aws.NetworkAclEntry | "new">();
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setEditing("new")}>Add new rule</Cmd></div>
      {editing && <EntryForm key={editing === "new" ? "new" : editing.number} acl={acl} direction={direction} entry={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)} />}
      <Refusal error={error} onDismiss={clear} />
      <EntriesTable acl={acl} direction={direction} onEdit={setEditing} onDelete={(e) => { if (run((d) => aws.deleteNetworkAclEntry(d, acl.id, direction, e.number))) setEditing(undefined); }} />
      <TryTraffic direction={direction} answer={(s) => {
        const { allowed, entry } = aws.networkAclVerdict(acl, direction, s);
        return `${allowed ? "Allowed" : "Denied"} by rule ${aws.entryLabel(entry)}, the first that matches.${allowed ? ` The reply is checked again, against the ${direction === "inbound" ? "outbound" : "inbound"} rules.` : ""}`;
      }} />
    </>
  );
}

function EntryForm({ acl, direction, entry, onClose }: { acl: aws.NetworkAcl; direction: aws.Direction; entry?: aws.NetworkAclEntry; onClose: () => void }) {
  const { error, run } = useAction();
  const last = Math.max(0, ...acl[direction].map((e) => e.number));
  // Steps of 100, as AWS recommends: https://docs.aws.amazon.com/vpc/latest/userguide/create-network-acl.html
  const [number, setNumber] = useState(() => String(entry?.number ?? Math.min(32766, (Math.floor(last / 100) + 1) * 100)));
  const [traffic, setTraffic] = useState(() => draftOf(entry));
  const [cidr, setCidr] = useState(entry?.cidr ?? "0.0.0.0/0");
  const [action, setAction] = useState<"allow" | "deny">(entry?.action ?? "allow");
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      const input: aws.NetworkAclEntry = { number: number.trim() ? Number(number) : NaN, ...matchOf(traffic), cidr, action };
      if (run((d) => (entry ? aws.editNetworkAclEntry(d, acl.id, direction, entry.number, input) : aws.addNetworkAclEntry(d, acl.id, direction, input)))) onClose();
    }}>
      <h2>{entry ? `Edit ${direction} rule ${entry.number}` : `Add ${direction} rule`}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Rule number<input className="mono" inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value)} required /></label>
        <TrafficFields draft={traffic} onChange={setTraffic} />
        <label>{direction === "inbound" ? "Source" : "Destination"}<input className="mono" value={cidr} onChange={(e) => setCidr(e.target.value)} required /></label>
        <label>Allow or deny<select value={action} onChange={(e) => setAction(e.target.value as "allow" | "deny")}><option value="allow">Allow</option><option value="deny">Deny</option></select></label>
      </div>
      <p className="hint">From 1 to 32766, lowest first. Leave gaps so you can fit rules in between. Only CIDR blocks here, not security groups. For replies, allow the client's ephemeral ports: 1024-65535 covers most clients.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}
