import {
  findSubnet,
  firewallPrivateIp,
  type Access,
  type FirewallApplicationRule,
  type FirewallNatRule,
  type FirewallNetworkRule,
  type FirewallRuleCollection,
  type FwNetProtocol,
  type Topology,
} from "@packetwalk/engine";
import { useState, type FormEvent, type ReactNode } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle } from "../ui";

const split = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

function Errors({ errors }: { errors: string[] }) {
  if (!errors.length) return null;
  return <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was saved.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;
}

// ------------------------------------------------------------------ Firewall

const FW_MENU = [
  { key: "overview", label: "Overview" },
  { key: "logs", label: "Logs", group: "Monitoring" },
];

export function FirewallPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate, fwLog } = useStore();
  const fw = t.firewalls?.find((f) => f.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  if (!fw) return <Empty>Firewall not found.</Empty>;
  const loc = findSubnet(t, fw.subnetId);
  const policy = t.firewallPolicies?.find((p) => p.id === fw.policyId);
  const ip = firewallPrivateIp(t, fw);
  const log = fwLog.filter((l) => l.firewall === fw.name);
  return (
    <Blade crumbs={[{ label: "Firewalls", to: href("firewalls") }, { label: fw.name }]} title={fw.name} type="Firewall (Standard)" icon="i-fw" menu={FW_MENU} active={tab} base={["firewalls", id]}
      commands={<DeleteCmd what={fw.name} back={href("firewalls")} blocker={() => null} onDelete={() => update((d) => { d.firewalls = (d.firewalls ?? []).filter((f) => f.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Virtual network", loc ? <a href={href("vnets", loc.vnet.id, "subnets")}>{loc.vnet.name}</a> : "—"],
            ["Subnet", loc ? `${loc.subnet.name} (${loc.subnet.prefix})` : "—"],
            ["Private IP", <span className="mono">{ip ?? "—"}</span>],
            ["Public IP (simulated)", <span className="mono">{fw.publicIp}</span>],
            ["Firewall policy", policy ? <a href={href("fwpolicies", policy.id)}>{policy.name}</a> : "None: everything is denied"],
            ["SKU", "Standard"],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <div className="panel">
            <h3>Firewall policy</h3>
            <Errors errors={errors} />
            <label>Associated policy
              <select value={fw.policyId ?? ""} onChange={(e) => setErrors(tryUpdate((d) => { d.firewalls!.find((f) => f.id === id)!.policyId = e.target.value || undefined; }))}>
                <option value="">None</option>
                {(t.firewallPolicies ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
          <div className="panel">
            <h3>How traffic reaches it</h3>
            <p>Send traffic here with a user-defined route: next hop <strong>Virtual appliance</strong>, address <span className="mono">{ip}</span>. Unlike a VM appliance there's no IP forwarding switch: the firewall always forwards, but only what a rule allows.</p>
            <p className="hint">Rules run in this order: DNAT, then network, then application, each by rule collection group priority and then rule collection priority. Application rules always SNAT; network rules SNAT only to public addresses; inbound DNAT is SNATed to the firewall's private IP.</p>
          </div>
        </>
      )}
      {tab === "logs" && (
        log.length ? (
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Time</th><th>Action</th><th>Log entry</th></tr></thead>
              <tbody>{log.map((l, i) => <tr key={i}><td>{l.at}</td><td><Status value={l.allowed ? "Allow" : "Deny"} /></td><td className="mono small">{l.line}</td></tr>)}</tbody>
            </table>
          </div>
        ) : <Empty>No traffic yet. Run a test through this firewall in <a href={href("troubleshoot")}>Connection troubleshoot</a> and its log entries appear here.</Empty>
      )}
    </Blade>
  );
}

// ------------------------------------------------------------------ Firewall policy

const POL_MENU = [
  { key: "overview", label: "Overview" },
  { key: "dnat", label: "DNAT rules", group: "Settings" },
  { key: "network", label: "Network rules", group: "Settings" },
  { key: "application", label: "Application rules", group: "Settings" },
];

type Kind = FirewallRuleCollection["kind"];
const KIND_OF: Record<string, Kind> = { dnat: "Dnat", network: "Network", application: "Application" };
const DEFAULT_GROUP: Record<Kind, string> = { Dnat: "DefaultDnatRuleCollectionGroup", Network: "DefaultNetworkRuleCollectionGroup", Application: "DefaultApplicationRuleCollectionGroup" };

export function FirewallPolicyPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update } = useStore();
  const policy = t.firewallPolicies?.find((p) => p.id === id);
  if (!policy) return <Empty>Firewall policy not found.</Empty>;
  const users = (t.firewalls ?? []).filter((f) => f.policyId === id);
  const kind = KIND_OF[tab];
  return (
    <Blade crumbs={[{ label: "Firewall policies", to: href("fwpolicies") }, { label: policy.name }]} title={policy.name} type="Firewall policy (Standard)" icon="i-fwp" menu={POL_MENU} active={tab} base={["fwpolicies", id]}
      commands={<DeleteCmd what={policy.name} back={href("fwpolicies")} onDelete={() => update((d) => { d.firewallPolicies = (d.firewallPolicies ?? []).filter((p) => p.id !== id); })}
        blocker={() => (users.length ? `${policy.name} is associated with ${users.map((u) => u.name).join(", ")}. Remove the association first.` : null)} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Associated firewalls", users.length ? users.map((u) => <a key={u.id} href={href("firewalls", u.id)}>{u.name} </a>) : "None"],
            ["Rule collection groups", policy.ruleCollectionGroups.length],
            ["Threat intelligence", "Alert only (not simulated)"],
          ]} />
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Rule collection group</th><th>Priority</th><th>Rule collections</th></tr></thead>
              <tbody>{[...policy.ruleCollectionGroups].sort((a, b) => a.priority - b.priority).map((g) => (
                <tr key={g.name}><td>{g.name}</td><td>{g.priority}</td><td>{g.collections.map((c) => `${c.name} (${c.kind})`).join(", ") || "—"}</td></tr>
              ))}</tbody>
            </table>
          </div>
          <p className="hint">Processing order: all DNAT collections, then all network, then all application, whatever the priorities. Within each type, lower group priority first, then lower collection priority, then rules top to bottom. The first match wins; no match means deny.</p>
        </>
      )}
      {kind && <Collections t={t} policyId={id} kind={kind} />}
    </Blade>
  );
}

function Collections({ t, policyId, kind }: { t: Topology; policyId: string; kind: Kind }) {
  const { tryUpdate, update } = useStore();
  const policy = t.firewallPolicies!.find((p) => p.id === policyId)!;
  const [adding, setAdding] = useState(false);
  const list = [...policy.ruleCollectionGroups].sort((a, b) => a.priority - b.priority)
    .flatMap((g) => [...g.collections].sort((a, b) => a.priority - b.priority).filter((c) => c.kind === kind).map((c) => ({ g, c })));
  const label = kind === "Dnat" ? "DNAT" : kind.toLowerCase();
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ Add a rule collection</Cmd></div>
      {adding && <AddCollection policyId={policyId} kind={kind} onClose={() => setAdding(false)} />}
      {!list.length && !adding && <Empty>No {label} rule collections yet.</Empty>}
      {list.map(({ g, c }) => (
        <div className="panel" key={`${g.name}/${c.name}`}>
          <div className="lab-head">
            <h3>{c.name}</h3>
            <button type="button" className="link" onClick={() => { if (confirm(`Delete rule collection ${c.name}?`)) update((d) => { const gg = d.firewallPolicies!.find((p) => p.id === policyId)!.ruleCollectionGroups.find((x) => x.name === g.name)!; gg.collections = gg.collections.filter((x) => x.name !== c.name); }); }}>Delete collection</button>
          </div>
          <p className="hint">Priority {c.priority} · {c.kind === "Dnat" ? "Action DNAT" : <>Action <Status value={c.action} /></>} · Group {g.name} ({g.priority})</p>
          <RulesTable c={c} onDelete={(name) => update((d) => {
            const cc = d.firewallPolicies!.find((p) => p.id === policyId)!.ruleCollectionGroups.find((x) => x.name === g.name)!.collections.find((x) => x.name === c.name)!;
            (cc.rules as { name: string }[]).splice(cc.rules.findIndex((r) => r.name === name), 1);
          })} />
          <AddRule t={t} policyId={policyId} kind={kind} onAdd={(rule) => tryUpdate((d) => {
            const cc = d.firewallPolicies!.find((p) => p.id === policyId)!.ruleCollectionGroups.find((x) => x.name === g.name)!.collections.find((x) => x.name === c.name)!;
            (cc.rules as unknown[]).push(rule);
          })} />
        </div>
      ))}
    </>
  );
}

function RulesTable({ c, onDelete }: { c: FirewallRuleCollection; onDelete: (name: string) => void }) {
  if (!c.rules.length) return <p className="hint">No rules yet.</p>;
  const del = (name: string) => <button type="button" className="link" onClick={() => onDelete(name)}>Delete</button>;
  const j = (xs: string[]) => xs.join(", ");
  return (
    <div className="grid-wrap">
      <table className="grid">
        {c.kind === "Network" && (
          <>
            <thead><tr><th>Name</th><th>Source</th><th>Protocol</th><th>Destination</th><th>Ports</th><th /></tr></thead>
            <tbody>{c.rules.map((r) => <tr key={r.name}><td>{r.name}</td><td className="mono">{j(r.sourceAddresses)}</td><td>{j(r.protocols)}</td><td className="mono">{j(r.destinationAddresses)}</td><td className="mono">{j(r.destinationPorts)}</td><td>{del(r.name)}</td></tr>)}</tbody>
          </>
        )}
        {c.kind === "Application" && (
          <>
            <thead><tr><th>Name</th><th>Source</th><th>Protocol</th><th>Target FQDNs</th><th /></tr></thead>
            <tbody>{c.rules.map((r) => <tr key={r.name}><td>{r.name}</td><td className="mono">{j(r.sourceAddresses)}</td><td>{r.protocols.map((p) => `${p.type}:${p.port}`).join(", ")}</td><td className="mono">{j(r.targetFqdns)}</td><td>{del(r.name)}</td></tr>)}</tbody>
          </>
        )}
        {c.kind === "Dnat" && (
          <>
            <thead><tr><th>Name</th><th>Source</th><th>Protocol</th><th>Destination</th><th>Translated to</th><th /></tr></thead>
            <tbody>{c.rules.map((r) => <tr key={r.name}><td>{r.name}</td><td className="mono">{j(r.sourceAddresses)}</td><td>{j(r.protocols)}</td><td className="mono">{r.destinationAddress}:{r.destinationPort}</td><td className="mono">{r.translatedAddress}:{r.translatedPort}</td><td>{del(r.name)}</td></tr>)}</tbody>
          </>
        )}
      </table>
    </div>
  );
}

function Panel({ title, errors, onSubmit, onCancel, submit, children }: { title: string; errors: string[]; onSubmit: () => void; onCancel?: () => void; submit: string; children: ReactNode }) {
  return (
    <form className="panel sub" onSubmit={(e: FormEvent) => { e.preventDefault(); onSubmit(); }}>
      <h4>{title}</h4>
      <Errors errors={errors} />
      <div className="form-grid">{children}</div>
      <div className="actions"><button className="cmd primary" type="submit">{submit}</button>{onCancel && <button className="cmd" type="button" onClick={onCancel}>Cancel</button>}</div>
    </form>
  );
}

function AddCollection({ policyId, kind, onClose }: { policyId: string; kind: Kind; onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const policy = t.firewallPolicies!.find((p) => p.id === policyId)!;
  const groups = policy.ruleCollectionGroups.map((g) => g.name);
  const [group, setGroup] = useState(groups.includes(DEFAULT_GROUP[kind]) ? DEFAULT_GROUP[kind] : groups[0] ?? DEFAULT_GROUP[kind]);
  const [name, setName] = useState(kind === "Dnat" ? "rc-dnat" : kind === "Network" ? "rc-network" : "rc-app");
  const [priority, setPriority] = useState(kind === "Dnat" ? 100 : kind === "Network" ? 200 : 300);
  const [action, setAction] = useState<Access>("Allow");
  const [errors, setErrors] = useState<string[]>([]);
  return (
    <Panel title={`Add ${kind === "Dnat" ? "DNAT" : kind.toLowerCase()} rule collection`} errors={errors} submit="Add" onCancel={onClose} onSubmit={() => {
      const errs = tryUpdate((d) => {
        const p = d.firewallPolicies!.find((x) => x.id === policyId)!;
        let g = p.ruleCollectionGroups.find((x) => x.name === group);
        if (!g) { g = { name: group, priority: kind === "Dnat" ? 100 : kind === "Network" ? 200 : 300, collections: [] }; p.ruleCollectionGroups.push(g); }
        const base = { name: name.trim(), priority };
        g.collections.push(kind === "Dnat" ? { kind, ...base, rules: [] } : kind === "Network" ? { kind, ...base, action, rules: [] } : { kind, ...base, action, rules: [] });
      });
      setErrors(errs);
      if (!errs.length) onClose();
    }}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Priority (100–65000)<input type="number" value={priority} onChange={(e) => setPriority(Number(e.target.value))} /></label>
      {kind !== "Dnat" && <label>Action<select value={action} onChange={(e) => setAction(e.target.value as Access)}><option>Allow</option><option>Deny</option></select></label>}
      <label>Rule collection group
        <select value={group} onChange={(e) => setGroup(e.target.value)}>{[...new Set([...groups, DEFAULT_GROUP[kind]])].map((g) => <option key={g}>{g}</option>)}</select>
      </label>
    </Panel>
  );
}

function AddRule({ t, policyId, kind, onAdd }: { t: Topology; policyId: string; kind: Kind; onAdd: (rule: FirewallNetworkRule | FirewallApplicationRule | FirewallNatRule) => string[] }) {
  const pips = (t.firewalls ?? []).filter((f) => f.policyId === policyId).map((f) => f.publicIp);
  const [open, setOpen] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [name, setName] = useState("rule-1");
  // Neutral starting values: the learner fills in the addresses, so labs aren't solved by the form.
  const [source, setSource] = useState("*");
  const [proto, setProto] = useState<FwNetProtocol>("Tcp");
  const [dest, setDest] = useState(kind === "Dnat" ? pips[0] ?? "" : "");
  const [ports, setPorts] = useState("");
  const [appProto, setAppProto] = useState("Https:443");
  const [fqdns, setFqdns] = useState("");
  const [toIp, setToIp] = useState("");
  const [toPort, setToPort] = useState(443);
  if (!open) return <button type="button" className="cmd" onClick={() => setOpen(true)}>+ Add rule</button>;
  const save = () => {
    let rule: FirewallNetworkRule | FirewallApplicationRule | FirewallNatRule;
    if (kind === "Network") rule = { name: name.trim(), protocols: [proto], sourceAddresses: split(source), destinationAddresses: split(dest), destinationPorts: proto === "Icmp" ? ["*"] : split(ports) };
    else if (kind === "Application") rule = { name: name.trim(), sourceAddresses: split(source), protocols: appProto.split(",").map((p) => { const [type, port] = p.split(":"); return { type: type as "Http" | "Https", port: Number(port) }; }), targetFqdns: split(fqdns) };
    else rule = { name: name.trim(), sourceAddresses: split(source), protocols: [proto === "Udp" ? "Udp" : "Tcp"], destinationAddress: dest.trim(), destinationPort: Number(ports), translatedAddress: toIp.trim(), translatedPort: toPort };
    const errs = onAdd(rule);
    setErrors(errs);
    if (!errs.length) { setOpen(false); setName(`rule-${Math.floor(Math.random() * 900 + 100)}`); }
  };
  return (
    <Panel title="Add rule" errors={errors} submit="Add rule" onCancel={() => { setOpen(false); setErrors([]); }} onSubmit={save}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Source addresses<input className="mono" value={source} onChange={(e) => setSource(e.target.value)} placeholder="* or 10.1.0.0/16, 10.3.0.4" /></label>
      {kind === "Network" && (
        <>
          <label>Protocol<select value={proto} onChange={(e) => setProto(e.target.value as FwNetProtocol)}><option value="Tcp">TCP</option><option value="Udp">UDP</option><option value="Icmp">ICMP</option><option value="Any">Any</option></select></label>
          <label>Destination addresses<input className="mono" value={dest} onChange={(e) => setDest(e.target.value)} placeholder="10.2.0.0/16 or *" required /></label>
          {proto !== "Icmp" && <label>Destination ports<input className="mono" value={ports} onChange={(e) => setPorts(e.target.value)} placeholder="443, 8000-8080 or *" required /></label>}
        </>
      )}
      {kind === "Application" && (
        <>
          <label>Protocol<select value={appProto} onChange={(e) => setAppProto(e.target.value)}><option value="Https:443">HTTPS:443</option><option value="Http:80">HTTP:80</option><option value="Http:80,Https:443">HTTP:80, HTTPS:443</option></select></label>
          <label>Target FQDNs<input className="mono" value={fqdns} onChange={(e) => setFqdns(e.target.value)} placeholder="www.example.com, *.contoso.com" required /></label>
        </>
      )}
      {kind === "Dnat" && (
        <>
          <label>Protocol<select value={proto} onChange={(e) => setProto(e.target.value as FwNetProtocol)}><option value="Tcp">TCP</option><option value="Udp">UDP</option></select></label>
          <label>Destination (firewall public IP)
            {pips.length ? <select value={dest} onChange={(e) => setDest(e.target.value)}>{pips.map((p) => <option key={p}>{p}</option>)}</select> : <input className="mono" value={dest} onChange={(e) => setDest(e.target.value)} />}
          </label>
          <label>Destination port<input className="mono" value={ports} onChange={(e) => setPorts(e.target.value)} placeholder="8443" required /></label>
          <label>Translated address<input className="mono" value={toIp} onChange={(e) => setToIp(e.target.value)} placeholder="private IP of the server" required /></label>
          <label>Translated port<input type="number" value={toPort} onChange={(e) => setToPort(Number(e.target.value))} /></label>
        </>
      )}
    </Panel>
  );
}
