import { useState } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";
import { InstanceTable } from "./instances";
import { draftOf, matchOf, TrafficFields, TryTraffic } from "./ruleForm";

export function SecurityGroupsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Security groups" }]} title="Security groups" type="Stateful allow rules around each resource" icon="i-sg"
      commands={<Cmd onClick={() => setCreating(true)}>Create security group</Cmd>}>
      <Equivalent cloud="aws" page="securitygroups" />
      {creating && <CreateSecurityGroup onClose={() => setCreating(false)} />}
      {t.securityGroups.length === 0 ? <Empty>No security groups yet. Each VPC you create comes with a default one.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Security group ID</th><th>Security group name</th><th>VPC</th><th>Description</th><th>Inbound rules</th><th>Outbound rules</th></tr></thead>
            <tbody>
              {t.securityGroups.map((g) => (
                <tr key={g.id}>
                  <td><Name of={g} /></td>
                  <td className="mono"><a href={awsHref("securitygroups", g.id)}>{g.id}</a></td>
                  <td>{g.name}</td>
                  <td><ResourceLink page="vpcs" of={aws.vpcOf(t, g)} /></td>
                  <td>{g.description}</td>
                  <td>{g.inbound.length}</td>
                  <td>{g.outbound.length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateSecurityGroup({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  if (!t.vpcs.length) return <div className="panel"><p>A security group belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createSecurityGroup(d, { vpcId, name, description })); if (id) window.location.hash = awsHref("securitygroups", String(id), "inbound"); }}>
      <h2>Create security group</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Security group name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="web-servers" required /></label>
        <label>Description<input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Allows HTTPS from anywhere" required /></label>
        <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <p className="hint">The name and description can't be changed later. A new group lets nothing in and everything out until you change its rules.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create security group</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "inbound", label: "Inbound rules" }, { key: "outbound", label: "Outbound rules" }, { key: "instances", label: "Instances" }];

export function SecurityGroupPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const g = t.securityGroups.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="security group" page="securitygroups" list="Security groups" />;
  const users = aws.groupsReferencing(t, id);
  const size = (d: aws.Direction) => `${g[d].length} (${aws.ruleCount(t, g[d])} of ${aws.QUOTAS.rulesPerSecurityGroup} used)`;
  return (
    <AwsBlade page="securitygroups" list="Security groups" resource={g} type="Security group" icon="i-sg" tabs={TABS} tab={tab}
      actions={<DeleteButton label="Delete security group" back={awsHref("securitygroups")} run={run} action={(d) => aws.deleteSecurityGroup(d, id)} confirmText={`Delete ${aws.labelOf(g)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Security group ID", <span className="mono">{g.id}</span>],
            ["Security group name", g.name],
            ["Description", g.description],
            ["VPC", <ResourceLink page="vpcs" of={aws.vpcOf(t, g)} />],
            ["Inbound rules", <a href={awsHref("securitygroups", id, "inbound")}>{size("inbound")}</a>],
            ["Outbound rules", <a href={awsHref("securitygroups", id, "outbound")}>{size("outbound")}</a>],
            ["Used by", <a href={awsHref("securitygroups", id, "instances")}>{aws.instancesInGroup(t, id).length} instance(s)</a>],
            ["Named in rules of", users.length ? users.map((u, i) => <span key={u.id}>{i > 0 && ", "}<ResourceLink page="securitygroups" of={u} /></span>) : "No other group"],
          ]} />
          <p className="hint">All the rules are checked, in no order, and traffic gets through when any one of them allows it. There are no deny rules. Replies always get through: security groups are stateful. They can't block DNS requests to the Amazon DNS server.</p>
        </>
      )}
      {tab === "instances" && <InstanceTable instances={aws.instancesInGroup(t, id)} empty="No instance uses this security group." />}
      {(tab === "inbound" || tab === "outbound") && <Rules key={tab} group={g} direction={tab} />}
    </AwsBlade>
  );
}

function PeerLabel({ peer }: { peer: aws.RulePeer }) {
  const { topology: t } = useAwsStore();
  if ("cidr" in peer) return <span className="mono">{peer.cidr}</span>;
  return "groupId" in peer ? <ResourceLink page="securitygroups" of={t.securityGroups.find((g) => g.id === peer.groupId)} /> : <ResourceLink page="prefixlists" of={t.prefixLists.find((p) => p.id === peer.prefixListId)} />;
}

function Rules({ group: g, direction }: { group: aws.SecurityGroup; direction: aws.Direction }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  /** A rule being edited, or "new". */
  const [editing, setEditing] = useState<aws.SecurityGroupRule | "new">();
  const [remote, setRemote] = useState("");
  const rules = g[direction];
  const peerTitle = direction === "inbound" ? "Source" : "Destination";
  const nothing = direction === "inbound" ? "No inbound rules, so no new traffic gets in. Replies to traffic these resources sent still do." : "No outbound rules, so these resources can't start any traffic. Replies still get out.";
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setEditing("new")}>Add rule</Cmd></div>
      {editing && <RuleForm key={editing === "new" ? "new" : editing.id} group={g} direction={direction} rule={editing === "new" ? undefined : editing} onClose={() => setEditing(undefined)} />}
      <Refusal error={error} onDismiss={clear} />
      {rules.length === 0 ? <Empty>{nothing}</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Type</th><th>Protocol</th><th>Port range</th><th>{peerTitle}</th><th>Description</th><th>Rule ID</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {rules.map((r, i) => (
                <tr key={r.id}>
                  <td>{aws.ruleType(r)}</td><td>{aws.protocolLabel(r)}</td><td className="mono">{aws.portLabel(r)}</td>
                  <td><PeerLabel peer={r.peer} /></td><td>{r.description ?? "–"}</td><td className="mono">{r.id}</td>
                  <td className="rule-actions">
                    <button type="button" className="link" aria-label={`Edit rule ${i + 1}`} onClick={() => setEditing(r)}>Edit</button>
                    <button type="button" className="link" aria-label={`Delete rule ${i + 1}`} onClick={() => { if (run((d) => aws.deleteSecurityGroupRule(d, g.id, direction, r.id))) setEditing(undefined); }}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <TryTraffic direction={direction}
        extra={<label>Security group at the other end<select value={remote} onChange={(e) => setRemote(e.target.value)}><option value="">None, or not in this VPC</option>{t.securityGroups.filter((x) => x.vpcId === g.vpcId).map((x) => <option key={x.id} value={x.id}>{aws.labelOf(x)}</option>)}</select></label>}
        answer={(s) => {
          const v = aws.securityGroupVerdict(t, [g], direction, { ...s, remoteGroups: remote ? [remote] : [] });
          if (!v.allowed) return "Blocked: no rule in this group allows it. A resource with more than one security group gets the rules of them all.";
          const numbers = v.matches.map((m) => rules.indexOf(m.rule) + 1);
          return `Allowed by ${numbers.length === 1 ? "rule" : "rules"} ${numbers.join(" and ")} in the list above. The reply is allowed too.`;
        }} />
    </>
  );
}

type PeerKind = "cidr" | "groupId" | "prefixListId";

function RuleForm({ group: g, direction, rule, onClose }: { group: aws.SecurityGroup; direction: aws.Direction; rule?: aws.SecurityGroupRule; onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [traffic, setTraffic] = useState(() => draftOf(rule));
  const [kind, setKind] = useState<PeerKind>(() => (rule ? (Object.keys(rule.peer)[0] as PeerKind) : "cidr"));
  const [value, setValue] = useState<string>(() => (rule ? Object.values(rule.peer)[0] : ""));
  const [description, setDescription] = useState(rule?.description ?? "");
  const side = direction === "inbound" ? "Source" : "Destination";
  const groups = t.securityGroups.filter((x) => x.vpcId === g.vpcId);
  const options: aws.Resource[] = kind === "groupId" ? groups : t.prefixLists;
  const pick = (k: PeerKind) => { setKind(k); setValue(k === "cidr" ? "" : (k === "groupId" ? groups : t.prefixLists)[0]?.id ?? ""); };
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      const input: aws.SecurityGroupRuleInput = { ...matchOf(traffic), peer: { [kind]: value } as aws.RulePeer, description };
      if (run((d) => (rule ? aws.modifySecurityGroupRule(d, g.id, direction, rule.id, input) : aws.addSecurityGroupRule(d, g.id, direction, input)))) onClose();
    }}>
      <h2>{rule ? `Edit ${direction} rule` : `Add ${direction} rule`}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <TrafficFields draft={traffic} onChange={setTraffic} />
        <label>{side} type
          <select value={kind} onChange={(e) => pick(e.target.value as PeerKind)} disabled={!!rule}>
            <option value="cidr">IPv4 CIDR block</option><option value="groupId">Security group</option><option value="prefixListId">Prefix list</option>
          </select>
        </label>
        {kind === "cidr"
          ? <label>{side}<input className="mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder="0.0.0.0/0 for anywhere" required /></label>
          : options.length ? <label>{side}<select value={value} onChange={(e) => setValue(e.target.value)}>{options.map((o) => <option key={o.id} value={o.id}>{aws.labelOf(o)}</option>)}</select></label>
            : <p className="hint">No prefix lists yet. <a href={awsHref("prefixlists")}>Create one first</a>.</p>}
        <label>Description (optional)<input value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      </div>
      <p className="hint">
        {kind === "groupId" ? "Matches every resource that has that group, by its private address. It doesn't copy that group's rules."
          : kind === "prefixListId" ? "Matches every address in the list. It counts as the list's maximum number of entries, not as one rule."
            : "A single address needs /32. 0.0.0.0/0 is any IPv4 address."}
        {rule && ` You can't change the ${side.toLowerCase()} type of a rule: delete it and add another.`}
      </p>
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}
