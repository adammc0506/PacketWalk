// AWS Network Firewall: firewalls, firewall policies and rule groups. Names and steps follow https://docs.aws.amazon.com/network-firewall/latest/developerguide/creating-firewall.html, firewall-policy-settings.html,
// rule-group-stateless-creating.html, stateful-rule-groups-basic.html and vpc-config-route-tables.html.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";
import { picked, ZonePicker, zonesOf } from "./pickers";

const STATELESS: Record<aws.StatelessAction, string> = { pass: "Pass", drop: "Drop", forward: "Forward to stateful rule groups" };
const STATEFUL: Record<aws.StatefulAction, string> = { PASS: "Pass", DROP: "Drop", REJECT: "Reject", ALERT: "Alert" };
const ORDER: Record<aws.FirewallRuleOrder, string> = { STRICT_ORDER: "Strict order", DEFAULT_ACTION_ORDER: "Action order" };
const DEFAULTS = { "": "None: pass", drop_strict: "Drop all", drop_established: "Drop established" } as const;
const TYPE = { STATELESS: "Stateless", STATEFUL: "Stateful" } as const;
const numberOf = (s: string) => (s.trim() === "" ? NaN : Number(s));
const joined = (list: ReactNode[]) => list.map((x, i) => <span key={i}>{i > 0 && ", "}{x}</span>);
const words = (s: string) => s.split(/[\s,]+/).filter(Boolean);

const StatelessSelect = ({ label, value, onChange }: { label: string; value: aws.StatelessAction; onChange: (a: aws.StatelessAction) => void }) => <label>{label}<select value={value} onChange={(e) => onChange(e.target.value as aws.StatelessAction)}>{(["forward", "pass", "drop"] as const).map((a) => <option key={a} value={a}>{STATELESS[a]}</option>)}</select></label>;
const DefaultSelect = ({ value, onChange }: { value: keyof typeof DEFAULTS; onChange: (a: keyof typeof DEFAULTS) => void }) => <label>Stateful default action<select value={value} onChange={(e) => onChange(e.target.value as keyof typeof DEFAULTS)}>{Object.entries(DEFAULTS).map(([k, text]) => <option key={k} value={k}>{text}</option>)}</select></label>;
const ESTABLISHED = "Drop all drops everything that no rule passes. Drop established lets a TCP connection open first, for rules that look at what's inside it, and drops all UDP and ping that no rule passes.";

// -- Firewalls

export function FirewallsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Firewalls" }]} title="Firewalls" type="AWS Network Firewall: inspects the traffic that route tables send to its endpoints" icon="i-fw"
      commands={<Cmd onClick={() => setCreating(true)}>Create firewall</Cmd>}>
      <Equivalent cloud="aws" page="firewalls" />
      {creating && <CreateFirewall onClose={() => setCreating(false)} />}
      {t.networkFirewalls.length === 0 ? <Empty>No firewalls yet. Give each zone a small subnet for a firewall endpoint, make a <a href={awsHref("firewallpolicies")}>firewall policy</a>, then create the firewall.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>VPC</th><th>Firewall policy</th><th>Availability Zones</th><th>Route tables that lead to it</th></tr></thead>
          <tbody>{t.networkFirewalls.map((f) => (
            <tr key={f.id}>
              <td><a href={awsHref("firewalls", f.id)}>{f.name}</a></td>
              <td><ResourceLink page="vpcs" of={aws.vpcOf(t, f)} /></td>
              <td><PolicyLink id={f.policyId} /></td>
              <td>{aws.firewallSubnets(t, f).map((s) => s.az).join(", ")}</td>
              <td>{aws.tablesWithFirewall(t, f).length || "None"}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      <p className="hint">AWS charges for every hour a firewall endpoint exists and for the data it processes. Here they're free. Not simulated: firewalls attached to a transit gateway, NAT/Proxy firewalls, extra endpoints in other VPCs, TLS inspection and logs.</p>
    </BladeLayout>
  );
}

function PolicyLink({ id }: { id: string }) {
  const p = useAwsStore().topology.firewallPolicies.find((x) => x.id === id);
  return p ? <a href={awsHref("firewallpolicies", id)}>{p.name}</a> : <>–</>;
}

function CreateFirewall({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [zones, setZones] = useState<Record<string, string>>({});
  const [policyId, setPolicy] = useState(t.firewallPolicies[0]?.id ?? "");
  if (!t.vpcs.length || !t.firewallPolicies.length) return <div className="panel"><p>{!t.vpcs.length ? <>A firewall belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</> : <>A firewall needs a firewall policy. <a href={awsHref("firewallpolicies")}>Create one first</a>.</>}</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const submit = () => { const id = run((d) => aws.createFirewall(d, { name, vpcId, policyId, subnetIds: picked(t, vpcId, zones) })); if (id) window.location.hash = awsHref("firewalls", String(id)); };
  const busy = picked(t, vpcId, zones).filter((id) => t.instances.some((i) => i.subnetId === id) || t.natGateways.some((n) => n.availabilityMode === "zonal" && n.subnetId === id));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create firewall</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Firewall name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="inspection" /></label>
        <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
        <label>Firewall policy<select value={policyId} onChange={(e) => setPolicy(e.target.value)}>{t.firewallPolicies.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      </div>
      <ZonePicker vpcId={vpcId} value={zones} onChange={setZones} />
      {busy.length > 0 && <div className="banner warn">There are other resources in {busy.map((id) => aws.labelOf(t.subnets.find((s) => s.id === id)!)).join(", ")}. An endpoint can't filter traffic into or out of its own subnet, so give it a subnet with nothing else in it.</div>}
      <p className="hint">AWS makes a firewall endpoint in each subnet. It filters nothing yet: that starts when route tables send traffic to it, and back. The name and the VPC can't be changed later.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create firewall</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const PROTECTIONS = [["deleteProtection", "Delete protection"], ["subnetChangeProtection", "Subnet change protection"], ["policyChangeProtection", "Firewall policy change protection"]] as const;

export function FirewallPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const f = t.networkFirewalls.find((x) => x.id === id);
  if (!f) return <AwsNotFound what="firewall" page="firewalls" list="Firewalls" />;
  const tables = aws.tablesWithFirewall(t, f);
  return (
    <AwsBlade page="firewalls" list="Firewalls" resource={f} type="Firewall" icon="i-fw" tabs={[{ key: "details", label: "Details" }, { key: "endpoints", label: "Firewall endpoints" }]} tab={tab}
      actions={<DeleteButton label="Delete firewall" back={awsHref("firewalls")} run={run} action={(d) => aws.deleteFirewall(d, id)} confirmText={`Delete ${f.name} and its endpoints?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && !tables.length && <div className="banner warn">No route table leads to this firewall, so it inspects nothing. <a href={awsHref("firewalls", id, "endpoints")}>See its endpoints</a></div>}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Name", f.name], ["VPC", <ResourceLink page="vpcs" of={aws.vpcOf(t, f)} />], ["Firewall policy", <PolicyLink id={f.policyId} />],
            ["Firewall endpoints", <a href={awsHref("firewalls", id, "endpoints")}>{f.interfaces.length}</a>],
            ["Routes to it in", tables.length ? joined(tables.map((r) => <ResourceLink page="routetables" of={r} />)) : "No route table"],
          ]} />
          <form className="panel aws-after" onSubmit={(e) => e.preventDefault()}>
            <label className="aws-pick">Associated firewall policy<select value={f.policyId} onChange={(e) => { const to = e.target.value; run((d) => aws.associateFirewallPolicy(d, id, to)); }}>{t.firewallPolicies.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            <fieldset className="aws-groups"><legend>Change protections</legend>
              {PROTECTIONS.map(([key, label]) => <label key={key}><input type="checkbox" className="aws-check" checked={f[key]} onChange={(e) => { const on = e.target.checked; run((d) => aws.setFirewallProtection(d, id, { [key]: on })); }} /> {label}</label>)}
            </fieldset>
            <p className="hint">All three are on for a new firewall, against changes by accident. Turn one off to make that change.</p>
          </form>
          <p className="hint">To see it work, test a connection in an instance's Terminal tab: the steps show which rule decided. <a href={awsHref("map")}>The map</a> shows the endpoint in its subnet.</p>
        </>
      )}
      {tab === "endpoints" && <Endpoints key={f.interfaces.map((n) => n.subnetId).join()} firewall={f} run={run} />}
    </AwsBlade>
  );
}

/** By name where it has one: the table is wide enough without ids. */
const TableLink = ({ of }: { of?: aws.RouteTable }) => (of ? <a href={awsHref("routetables", of.id, "routes")}>{aws.nameOf(of) || of.id}</a> : <>–</>);

function Endpoints({ firewall: f, run }: { firewall: aws.NetworkFirewall; run: ReturnType<typeof useAction>["run"] }) {
  const { topology: t } = useAwsStore();
  const [zones, setZones] = useState(() => zonesOf(aws.firewallSubnets(t, f)));
  return (
    <>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Availability Zone</th><th>Firewall subnet</th><th>Endpoint ID</th><th>Private IPv4 address</th><th>Its subnet's route table</th><th>Route tables that lead to it</th></tr></thead>
        <tbody>{f.interfaces.map((n) => {
          const s = t.subnets.find((x) => x.id === n.subnetId);
          return <tr key={n.id}><td>{s?.az}</td><td><ResourceLink page="subnets" of={s} /></td><td className="mono">{n.endpointId}</td><td className="mono">{n.privateIp}</td><td>{s && <TableLink of={aws.routeTableFor(t, s)?.table} />}</td><td>{aws.tablesWithFirewall(t, f, n.endpointId).length ? joined(aws.tablesWithFirewall(t, f, n.endpointId).map((r) => <TableLink of={r} />)) : "None"}</td></tr>;
        })}</tbody>
      </table></div>
      <h2 className="section-title">How to route traffic through it</h2>
      <ol className="aws-steps">
        <li>In the route table of the subnet you want to protect, send 0.0.0.0/0, or the whole block of another subnet, to the endpoint.</li>
        <li>In the firewall subnet's own route table, send it on: 0.0.0.0/0 to a NAT gateway or, for a subnet whose instances have public addresses, to the internet gateway.</li>
        <li>Bring the replies back the same way: in the NAT gateway's subnet, or in the other subnet, send the protected subnet's block to the same endpoint. When it goes straight to the internet gateway, do that in a route table with an edge association to that gateway.</li>
      </ol>
      <p className="hint">Both directions have to go through the same endpoint. AWS doesn't support asymmetric routing: a reply that goes around the firewall breaks the connection. An endpoint also works for subnets in other zones. Not simulated yet: a firewall behind a transit gateway. AWS doesn't support inspecting traffic over VPC peering.</p>
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setFirewallSubnets(d, f.id, picked(t, f.vpcId, zones))); }}>
        <h2>Edit firewall subnets</h2>
        <ZonePicker vpcId={f.vpcId} value={zones} onChange={setZones} />
        <div className="actions"><button className="cmd primary" type="submit">Save subnets</button></div>
      </form>
    </>
  );
}

// -- Firewall policies

export function FirewallPoliciesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Firewall policies" }]} title="Firewall policies" type="AWS Network Firewall: which rule groups a firewall uses, and what happens when no rule matches" icon="i-fwp"
      commands={<Cmd onClick={() => setCreating(true)}>Create firewall policy</Cmd>}>
      <Equivalent cloud="aws" page="firewallpolicies" />
      {creating && <CreatePolicy onClose={() => setCreating(false)} />}
      {t.firewallPolicies.length === 0 ? <Empty>No firewall policies yet. A firewall needs one, and several firewalls can share it.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>Stateless default action</th><th>Stateful rule order</th><th>Stateful default action</th><th>Rule groups</th><th>Used by</th></tr></thead>
          <tbody>{t.firewallPolicies.map((p) => <tr key={p.id}><td><a href={awsHref("firewallpolicies", p.id)}>{p.name}</a></td><td>{STATELESS[p.statelessDefaultAction]}</td><td>{ORDER[p.ruleOrder]}</td><td>{p.ruleOrder === "STRICT_ORDER" ? DEFAULTS[p.statefulDefaultAction ?? ""] : "Pass"}</td><td>{p.statelessGroups.length + p.statefulGroups.length}</td><td>{aws.firewallsUsing(t, p.id).map((f) => f.name).join(", ") || "No firewall"}</td></tr>)}</tbody>
        </table></div>
      )}
      <p className="hint">These are policies of the kind AWS calls Classic, with stateless and stateful rule groups. Next Generation policies aren't simulated.</p>
    </BladeLayout>
  );
}

function CreatePolicy({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [statelessDefaultAction, setStateless] = useState<aws.StatelessAction>("forward");
  const [ruleOrder, setOrder] = useState<aws.FirewallRuleOrder>("STRICT_ORDER");
  const [stateful, setStateful] = useState<keyof typeof DEFAULTS>("");
  const strict = ruleOrder === "STRICT_ORDER";
  const submit = () => { const id = run((d) => aws.createFirewallPolicy(d, { name, statelessDefaultAction, ruleOrder, ...(strict && stateful ? { statefulDefaultAction: stateful } : {}) })); if (id) window.location.hash = awsHref("firewallpolicies", String(id)); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create firewall policy</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Firewall policy name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="inspection-policy" /></label>
        <StatelessSelect label="Stateless default action" value={statelessDefaultAction} onChange={setStateless} />
        <label>Stateful rule order<select value={ruleOrder} onChange={(e) => setOrder(e.target.value as aws.FirewallRuleOrder)}>{Object.entries(ORDER).map(([k, text]) => <option key={k} value={k}>{text}</option>)}</select></label>
        {strict && <DefaultSelect value={stateful} onChange={setStateful} />}
      </div>
      <p className="hint">{strict ? `Strict order, which AWS recommends, evaluates stateful rules as they're written, groups by priority. ${ESTABLISHED}` : "Action order evaluates all Pass rules first, then Drop, then Reject, then Alert, wherever they're written. What no rule matches passes."} The name and the rule order can't be changed later.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create firewall policy</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function FirewallPolicyPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const p = t.firewallPolicies.find((x) => x.id === id);
  if (!p) return <AwsNotFound what="firewall policy" page="firewallpolicies" list="Firewall policies" />;
  const used = aws.firewallsUsing(t, id), strict = p.ruleOrder === "STRICT_ORDER";
  return (
    <AwsBlade page="firewallpolicies" list="Firewall policies" resource={p} type="Firewall policy" icon="i-fwp" tabs={[{ key: "details", label: "Details" }, { key: "rulegroups", label: "Rule groups" }]} tab={tab}
      actions={<DeleteButton label="Delete firewall policy" back={awsHref("firewallpolicies")} run={run} action={(d) => aws.deleteFirewallPolicy(d, id)} confirmText={`Delete ${p.name}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Name", p.name], ["Stateful rule order", ORDER[p.ruleOrder]],
            ["Rule groups", <a href={awsHref("firewallpolicies", id, "rulegroups")}>{p.statelessGroups.length} stateless, {p.statefulGroups.length} stateful</a>],
            ["Used by", used.length ? joined(used.map((f) => <a href={awsHref("firewalls", f.id)}>{f.name}</a>)) : "No firewall"],
          ]} />
          <form className="panel aws-after" onSubmit={(e) => e.preventDefault()}>
            <div className="form-grid">
              <StatelessSelect label="Stateless default action" value={p.statelessDefaultAction} onChange={(a) => run((d) => aws.updateFirewallPolicy(d, id, { statelessDefaultAction: a }))} />
              {strict && <DefaultSelect value={p.statefulDefaultAction ?? ""} onChange={(a) => run((d) => aws.updateFirewallPolicy(d, id, { statefulDefaultAction: a || null }))} />}
            </div>
            <p className="hint">The stateless default action is for packets that no stateless rule matches. With Pass, the stateful rules never see them. {strict ? ESTABLISHED : "In action order, what no stateful rule matches passes."}</p>
          </form>
        </>
      )}
      {tab === "rulegroups" && (
        <>
          <PolicyGroups policy={p} type="STATELESS" run={run} />
          <PolicyGroups policy={p} type="STATEFUL" run={run} />
        </>
      )}
    </AwsBlade>
  );
}

function PolicyGroups({ policy: p, type, run }: { policy: aws.FirewallPolicy; type: "STATELESS" | "STATEFUL"; run: ReturnType<typeof useAction>["run"] }) {
  const { topology: t } = useAwsStore();
  const [typed, setTyped] = useState("");
  const [choice, setChoice] = useState("");
  const list = type === "STATELESS" ? p.statelessGroups : p.statefulGroups;
  const others = t.firewallRuleGroups.filter((g) => g.type === type && !list.some((x) => x.id === g.id));
  const chosen = others.find((g) => g.id === choice) ?? others[0];
  const ordered = type === "STATELESS" || p.ruleOrder === "STRICT_ORDER";
  const word = TYPE[type].toLowerCase();
  return (
    <section aria-label={`${TYPE[type]} rule groups`}>
      <h2 className="section-title">{TYPE[type]} rule groups</h2>
      {list.length === 0 ? <Empty>None. {type === "STATELESS" ? `Every packet gets the stateless default action: ${STATELESS[p.statelessDefaultAction]}.` : "No stateful rule matches anything."}</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr>{ordered && <th>Priority</th>}<th>Name</th><th>Rules</th><th>Capacity</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{list.map(({ id, priority }) => { const g = t.firewallRuleGroups.find((x) => x.id === id)!; return (
            <tr key={id}>{ordered && <td>{priority}</td>}<td><a href={awsHref("rulegroups", id)}>{g.name}</a></td><td>{g.rules.length}</td><td>{g.capacity}</td>
              <td><button type="button" className="link" aria-label={`Remove ${g.name}`} onClick={() => run((d) => aws.removeRuleGroupFromPolicy(d, p.id, id))}>Remove</button></td></tr>
          ); })}</tbody>
        </table></div>
      )}
      {chosen ? (
        <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (run((d) => aws.addRuleGroupToPolicy(d, p.id, chosen.id, typed.trim() ? numberOf(typed) : undefined))) setTyped(""); }}>
          <div className="form-grid">
            <label>Add {word} rule group<select value={chosen.id} onChange={(e) => setChoice(e.target.value)}>{others.map((g) => <option key={g.id} value={g.id}>{g.name}{g.type === "STATEFUL" ? `, ${ORDER[g.ruleOrder].toLowerCase()}` : ""}</option>)}</select></label>
            {ordered && <label>Priority (optional)<input className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="After the others" /></label>}
          </div>
          <div className="actions"><button className="cmd primary" type="submit">Add {word} rule group</button></div>
        </form>
      ) : <p>{t.firewallRuleGroups.some((g) => g.type === type) ? `Every ${word} rule group is in it.` : <>There's no {word} rule group yet. <a href={awsHref("rulegroups")}>Create one</a></>}</p>}
    </section>
  );
}

// -- Rule groups

export function RuleGroupsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Rule groups" }]} title="Rule groups" type="AWS Network Firewall: rules to use in firewall policies" icon="i-acl"
      commands={<Cmd onClick={() => setCreating(true)}>Create rule group</Cmd>}>
      <Equivalent cloud="aws" page="rulegroups" />
      {creating && <CreateRuleGroup onClose={() => setCreating(false)} />}
      {t.firewallRuleGroups.length === 0 ? <Empty>No rule groups yet. Create one, give it rules, then add it to a <a href={awsHref("firewallpolicies")}>firewall policy</a>.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Rules</th><th>Capacity used</th><th>Used by</th></tr></thead>
          <tbody>{t.firewallRuleGroups.map((g) => <tr key={g.id}><td><a href={awsHref("rulegroups", g.id, "rules")}>{g.name}</a></td><td>{TYPE[g.type]}{g.type === "STATEFUL" && `, ${ORDER[g.ruleOrder].toLowerCase()}`}</td><td>{g.rules.length}</td><td>{aws.capacityNeeded(g)} of {g.capacity}</td><td>{aws.policiesUsing(t, g.id).map((p) => p.name).join(", ") || "No firewall policy"}</td></tr>)}</tbody>
        </table></div>
      )}
      <p className="hint">Stateless rules look at each packet alone, like a network ACL. Stateful rules follow connections, like a security group. Not simulated yet: domain lists. Not simulated: Suricata rules, managed rule groups and alerts in logs.</p>
    </BladeLayout>
  );
}

function CreateRuleGroup({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [type, setType] = useState<"STATELESS" | "STATEFUL">("STATEFUL");
  const [ruleOrder, setOrder] = useState<aws.FirewallRuleOrder>("STRICT_ORDER");
  const [capacity, setCapacity] = useState("100");
  const submit = () => { const base = { name, capacity: numberOf(capacity) }; const id = run((d) => aws.createFirewallRuleGroup(d, type === "STATEFUL" ? { ...base, type, ruleOrder } : { ...base, type })); if (id) window.location.hash = awsHref("rulegroups", String(id), "rules"); };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h2>Create rule group</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Rule group name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="allow-https" /></label>
        <label>Rule group type<select value={type} onChange={(e) => setType(e.target.value as typeof type)}><option value="STATEFUL">Stateful</option><option value="STATELESS">Stateless</option></select></label>
        {type === "STATEFUL" && <label>Rule evaluation order<select value={ruleOrder} onChange={(e) => setOrder(e.target.value as aws.FirewallRuleOrder)}>{Object.entries(ORDER).map(([k, text]) => <option key={k} value={k}>{text}</option>)}</select></label>}
        <label>Capacity<input className="mono" value={capacity} onChange={(e) => setCapacity(e.target.value)} /></label>
      </div>
      <p className="hint">None of these can be changed later, so leave room for more rules. {type === "STATEFUL" ? "A stateful rule takes 1. The order has to be the same as the firewall policy's." : "A stateless rule takes the number of its protocols, sources, destinations, source ports and destination ports, multiplied."}</p>
      <div className="actions"><button className="cmd primary" type="submit">Create rule group</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function RuleGroupPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const g = t.firewallRuleGroups.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="rule group" page="rulegroups" list="Rule groups" />;
  const used = aws.policiesUsing(t, id);
  return (
    <AwsBlade page="rulegroups" list="Rule groups" resource={g} type="Rule group" icon="i-acl" tabs={[{ key: "details", label: "Details" }, { key: "rules", label: "Rules" }]} tab={tab}
      actions={<DeleteButton label="Delete rule group" back={awsHref("rulegroups")} run={run} action={(d) => aws.deleteFirewallRuleGroup(d, id)} confirmText={`Delete ${g.name} and its rules?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && !used.length && <div className="banner warn">No firewall policy uses this rule group, so its rules do nothing. <a href={awsHref("firewallpolicies")}>Go to Firewall policies</a></div>}
      {tab === "details" && <Essentials rows={[
        ["Name", g.name], ["Type", TYPE[g.type]], ...(g.type === "STATEFUL" ? [["Rule evaluation order", ORDER[g.ruleOrder]] as [string, ReactNode]] : []),
        ["Rules", <a href={awsHref("rulegroups", id, "rules")}>{g.rules.length}</a>], ["Capacity", `${aws.capacityNeeded(g)} of ${g.capacity} used`],
        ["Used by", used.length ? joined(used.map((p) => <a href={awsHref("firewallpolicies", p.id, "rulegroups")}>{p.name}</a>)) : "No firewall policy"],
      ]} />}
      {tab === "rules" && (g.type === "STATELESS" ? <StatelessRules group={g} run={run} /> : <StatefulRules group={g} run={run} />)}
    </AwsBlade>
  );
}

const any = (list: string[]) => list.join(", ") || "Any";

function StatelessRules({ group: g, run }: { group: aws.StatelessGroup; run: ReturnType<typeof useAction>["run"] }) {
  const [editing, setEditing] = useState<number | "new">();
  const rule = g.rules.find((r) => r.priority === editing);
  return (
    <>
      {g.rules.length === 0 ? <Empty>No rules yet.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Priority</th><th>Protocol</th><th>Source</th><th>Source ports</th><th>Destination</th><th>Destination ports</th><th>Action</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{g.rules.map((r) => (
            <tr key={r.priority}>
              <td>{r.priority}</td><td>{any(r.protocols.map((x) => x.toUpperCase()))}</td><td className="mono">{any(r.sources)}</td><td className="mono">{any(r.sourcePorts)}</td><td className="mono">{any(r.destinations)}</td><td className="mono">{any(r.destinationPorts)}</td><td>{STATELESS[r.action]}</td>
              <td className="rule-actions"><button type="button" className="link" aria-label={`Edit rule ${r.priority}`} onClick={() => setEditing(r.priority)}>Edit</button><button type="button" className="link" aria-label={`Delete rule ${r.priority}`} onClick={() => { setEditing(undefined); run((d) => aws.deleteStatelessRule(d, g.id, r.priority)); }}>Delete</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {editing === undefined ? <div className="actions"><button type="button" className="cmd" onClick={() => setEditing("new")}>Add rule</button></div>
        : <StatelessForm key={editing} group={g} rule={rule} onClose={() => setEditing(undefined)} />}
      <p className="hint">The lowest priority goes first, and the first match decides. These rules know nothing of connections: a reply needs a rule of its own, with source and destination swapped. If you forward one direction to the stateful rules and pass the other, the connection breaks.</p>
    </>
  );
}

function StatelessForm({ group: g, rule, onClose }: { group: aws.StatelessGroup; rule?: aws.StatelessRule; onClose: () => void }) {
  const { error, run } = useAction();
  const [priority, setPriority] = useState(String(rule?.priority ?? Math.max(0, ...g.rules.map((r) => r.priority)) + 10));
  const [action, setAction] = useState<aws.StatelessAction>(rule?.action ?? "forward");
  const [protocols, setProtocols] = useState<aws.StatelessRule["protocols"]>(rule?.protocols ?? ["tcp"]);
  const [f, setF] = useState({ sources: rule?.sources.join(", ") ?? "", sourcePorts: rule?.sourcePorts.join(", ") ?? "", destinations: rule?.destinations.join(", ") ?? "", destinationPorts: rule?.destinationPorts.join(", ") ?? "" });
  const box = (key: keyof typeof f, label: string, placeholder: string) => <label>{label}<input className="mono" value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} placeholder={placeholder} /></label>;
  const save = () => run((d) => aws.saveStatelessRule(d, g.id, { priority: numberOf(priority), action, protocols, sources: words(f.sources), sourcePorts: words(f.sourcePorts), destinations: words(f.destinations), destinationPorts: words(f.destinationPorts) }, rule?.priority));
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h2>{rule ? `Edit rule ${rule.priority}` : "Add rule"}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Priority<input className="mono" value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
        <StatelessSelect label="Action" value={action} onChange={setAction} />
        {box("sources", "Source", "Any")}{box("sourcePorts", "Source port", "Any")}{box("destinations", "Destination", "Any")}{box("destinationPorts", "Destination port", "Any")}
      </div>
      <fieldset className="aws-groups"><legend>Protocol (none ticked: all)</legend>
        {(["tcp", "udp", "icmp"] as const).map((x) => <label key={x}><input type="checkbox" className="aws-check" checked={protocols.includes(x)} onChange={(e) => setProtocols((["tcp", "udp", "icmp"] as const).filter((y) => (y === x ? e.target.checked : protocols.includes(y))))} /> {x.toUpperCase()}</label>)}
      </fieldset>
      <p className="hint">Blocks in CIDR notation, and ports such as 443 or 1024:65535. Put a comma between two. Leave a field empty for any.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

function StatefulRules({ group: g, run }: { group: aws.StatefulGroup; run: ReturnType<typeof useAction>["run"] }) {
  const [editing, setEditing] = useState<number | "new">();
  const rule = g.rules.find((r) => r.sid === editing);
  const strict = g.ruleOrder === "STRICT_ORDER";
  const shown = (x: string) => (x === "ANY" ? "Any" : x);
  return (
    <>
      {g.rules.length === 0 ? <Empty>No rules yet.</Empty> : (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th><abbr title="Signature ID">SID</abbr></th><th>Action</th><th>Protocol</th><th>Source</th><th>Source port</th><th>Direction</th><th>Destination</th><th>Destination port</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{g.rules.map((r, i) => (
            <tr key={r.sid}>
              <td>{r.sid}</td><td>{STATEFUL[r.action]}</td><td>{r.protocol}</td><td className="mono">{shown(r.source)}</td><td className="mono">{shown(r.sourcePort)}</td><td>{r.direction === "ANY" ? "Any" : "Forward"}</td><td className="mono">{shown(r.destination)}</td><td className="mono">{shown(r.destinationPort)}</td>
              <td className="rule-actions">
                {strict && i > 0 && <button type="button" className="link" aria-label={`Move rule ${r.sid} up`} onClick={() => run((d) => aws.moveStatefulRuleUp(d, g.id, r.sid))}>↑</button>}
                <button type="button" className="link" aria-label={`Edit rule ${r.sid}`} onClick={() => setEditing(r.sid)}>Edit</button><button type="button" className="link" aria-label={`Delete rule ${r.sid}`} onClick={() => { setEditing(undefined); run((d) => aws.deleteStatefulRule(d, g.id, r.sid)); }}>Delete</button>
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {editing === undefined ? <div className="actions"><button type="button" className="cmd" onClick={() => setEditing("new")}>Add rule</button></div>
        : <StatefulForm key={editing} group={g} rule={rule} onClose={() => setEditing(undefined)} />}
      <p className="hint">{strict ? "The rules are evaluated from top to bottom." : "All Pass rules are evaluated first, then Drop, then Reject, then Alert, wherever they are in the list."} A Pass rule for the request lets the whole connection through, replies included. Forward matches packets from the source to the destination, Any both ways. Alert only writes to the logs, which aren't simulated, and evaluation goes on. PacketWalk numbers the rules itself.</p>
    </>
  );
}

function StatefulForm({ group: g, rule, onClose }: { group: aws.StatefulGroup; rule?: aws.StatefulRule; onClose: () => void }) {
  const { error, run } = useAction();
  const [r, setR] = useState<Omit<aws.StatefulRule, "sid">>(() => rule ?? { action: "PASS", protocol: "TCP", source: "ANY", sourcePort: "ANY", direction: "FORWARD", destination: "ANY", destinationPort: "ANY" });
  const ports = r.protocol === "TCP" || r.protocol === "UDP";
  const box = (key: "source" | "sourcePort" | "destination" | "destinationPort", label: string, off = false) => <label>{label}<input className="mono" disabled={off} value={off ? "ANY" : r[key]} onChange={(e) => setR({ ...r, [key]: e.target.value })} /></label>;
  const filled = (x: string) => (!x.trim() || /^any$/i.test(x.trim()) ? "ANY" : x.trim());
  const save = () => run((d) => aws.saveStatefulRule(d, g.id, { action: r.action, protocol: r.protocol, direction: r.direction, source: filled(r.source), destination: filled(r.destination), sourcePort: ports ? filled(r.sourcePort) : "ANY", destinationPort: ports ? filled(r.destinationPort) : "ANY" }, rule?.sid));
  return (
    <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); if (save()) onClose(); }}>
      <h2>{rule ? `Edit rule ${rule.sid}` : "Add rule"}</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Action<select value={r.action} onChange={(e) => setR({ ...r, action: e.target.value as aws.StatefulAction })}>{Object.entries(STATEFUL).map(([k, text]) => <option key={k} value={k}>{text}</option>)}</select></label>
        <label>Protocol<select value={r.protocol} onChange={(e) => setR({ ...r, protocol: e.target.value as aws.StatefulRule["protocol"] })}><option value="TCP">TCP</option><option value="UDP">UDP</option><option value="ICMP">ICMP</option><option value="IP">IP (all traffic)</option></select></label>
        <label>Traffic direction<select value={r.direction} onChange={(e) => setR({ ...r, direction: e.target.value as aws.StatefulRule["direction"] })}><option value="FORWARD">Forward</option><option value="ANY">Any</option></select></label>
        {box("source", "Source")}{box("sourcePort", "Source port", !ports)}{box("destination", "Destination")}{box("destinationPort", "Destination port", !ports)}
      </div>
      <p className="hint">One block in CIDR notation, a port such as 443, a range such as 1024:65535, or ANY. HTTP, TLS and the other application protocols aren't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save rule</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}
