import {
  AZURE_DNS,
  findSubnet,
  firewallDns,
  firewallPrivateIp,
  FIREWALL_MAX_DNS_SERVERS,
  validate,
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
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";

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
  if (!fw) return <NotFound>Firewall not found.</NotFound>;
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
            ["DNS proxy", policy ? <a href={href("fwpolicies", policy.id, "dns")}>{firewallDns(t, fw).proxy ? "Enabled" : "Disabled"}</a> : "Disabled"],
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
  { key: "dns", label: "DNS", group: "Settings" },
];

type Kind = FirewallRuleCollection["kind"];
const KIND_OF: Record<string, Kind> = { dnat: "Dnat", network: "Network", application: "Application" };
const DEFAULT_GROUP: Record<Kind, string> = { Dnat: "DefaultDnatRuleCollectionGroup", Network: "DefaultNetworkRuleCollectionGroup", Application: "DefaultApplicationRuleCollectionGroup" };

export function FirewallPolicyPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update } = useStore();
  const policy = t.firewallPolicies?.find((p) => p.id === id);
  if (!policy) return <NotFound>Firewall policy not found.</NotFound>;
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
            ["DNS proxy", <a href={href("fwpolicies", id, "dns")}>{policy.dnsSettings?.enableProxy ? "Enabled" : "Disabled"}</a>],
            ["DNS servers", policy.dnsSettings?.servers?.length ? policy.dnsSettings.servers.join(", ") : "Azure DNS (default)"],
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
      {tab === "dns" && <DnsSettings key={id} t={t} policyId={id} />}
    </Blade>
  );
}

/**
 * Firewall Policy DNS settings. Learn (azure-firewall dns-settings): Azure DNS by default or up to
 * 15 custom servers; DNS proxy makes the firewall listen on port 53 and forward to those servers.
 * Clients use it by setting the firewall's private IP as their VNet's DNS server.
 */
function DnsSettings({ t, policyId }: { t: Topology; policyId: string }) {
  const { tryUpdate } = useStore();
  const policy = t.firewallPolicies!.find((p) => p.id === policyId)!;
  const [custom, setCustom] = useState(!!policy.dnsSettings?.servers?.length);
  const [list, setList] = useState((policy.dnsSettings?.servers ?? []).join("\n"));
  const [proxy, setProxy] = useState(!!policy.dnsSettings?.enableProxy);
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const users = (t.firewalls ?? []).filter((f) => f.policyId === policyId);
  const ips = users.map((f) => ({ fw: f, ip: firewallPrivateIp(t, f) }));
  const clients = t.vnets.filter((v) => ips.some((x) => x.ip && v.dnsServers?.includes(x.ip)));
  const nicClients = t.vms.filter((m) => ips.some((x) => x.ip && m.nicDnsServers?.includes(x.ip)));
  const dnsVms = t.vms.filter((m) => m.dnsServer && m.privateIp);
  const warnings = validate(t).filter((i) => i.severity === "warning" && /DNS proxy off/.test(i.message) && users.some((f) => i.message.includes(f.name)));
  const save = () => {
    const servers = custom ? list.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean) : [];
    if (custom && !servers.length) { setErrors(["Add at least one DNS server IP address, or choose Default (Azure DNS)."]); return; }
    const errs = tryUpdate((d) => {
      const p = d.firewallPolicies!.find((x) => x.id === policyId)!;
      if (!servers.length && !proxy) delete p.dnsSettings;
      else p.dnsSettings = { enableProxy: proxy, ...(servers.length ? { servers } : {}) };
    });
    setErrors(errs);
    setSaved(!errs.length);
  };
  const touch = () => setSaved(false);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h3>DNS</h3>
      <Errors errors={errors} />
      {saved && !errors.length && <div className="banner ok" role="status">Saved.</div>}
      <fieldset className="plain">
        <legend>DNS servers</legend>
        <label className="inline-check"><input type="radio" name="fw-dns-mode" checked={!custom} onChange={() => { setCustom(false); touch(); }} /> Default (Azure DNS)</label>
        <label className="inline-check"><input type="radio" name="fw-dns-mode" checked={custom} onChange={() => { setCustom(true); touch(); }} /> Custom</label>
      </fieldset>
      {custom && (
        <>
          <label>DNS server IP addresses (up to {FIREWALL_MAX_DNS_SERVERS}, one per line)
            <textarea className="mono" rows={3} value={list} placeholder="10.0.1.10" onChange={(e) => { setList(e.target.value); touch(); }} />
          </label>
          <p className="hint">{dnsVms.length ? <>DNS servers in this lab: {dnsVms.map((m, i) => <span key={m.id}>{i > 0 && ", "}<a href={href("vms", m.id, "networking")}>{m.name}</a> <span className="mono">{m.privateIp}</span></span>)}. </> : "No VM runs a DNS server yet. "}
            Azure Firewall picks one of these at random and doesn't fall back to Azure DNS if none answer (the simulator uses the first that answers). Use addresses outside AzureFirewallSubnet.</p>
        </>
      )}
      <fieldset className="plain">
        <legend>DNS proxy</legend>
        <label className="inline-check"><input type="radio" name="fw-dns-proxy" checked={!proxy} onChange={() => { setProxy(false); touch(); }} /> Disabled</label>
        <label className="inline-check"><input type="radio" name="fw-dns-proxy" checked={proxy} onChange={() => { setProxy(true); touch(); }} /> Enabled</label>
      </fieldset>
      <p className="hint">With DNS proxy on, the firewall listens on port 53 and forwards queries to the DNS servers above. To use it, set a virtual network's DNS servers to the firewall's private IP{ips.length ? <>: {ips.map((x, i) => <span key={x.fw.id}>{i > 0 && ", "}<a href={href("firewalls", x.fw.id)}>{x.fw.name}</a> <span className="mono">{x.ip}</span></span>)}</> : ""}. With Azure DNS upstream, the private DNS zones linked to the firewall's own virtual network answer, not the client's. DNS proxy is also required for FQDNs in network rules.</p>
      <p className="hint">Using the firewall for DNS: {clients.length || nicClients.length ? [...clients.map((v) => <a key={v.id} href={href("vnets", v.id, "dns")}>{v.name} </a>), ...nicClients.map((m) => <a key={m.id} href={href("vms", m.id, "networking")}>{m.name} (NIC) </a>)] : "nothing yet."}</p>
      <p className="hint">Not simulated: the proxy's cache (Azure keeps answers up to their TTL, at most 1 hour, and failures up to 30 minutes). Default upstream is {AZURE_DNS}.</p>
      {warnings.map((w) => <div key={w.message} className="banner bad" role="note">{w.message}</div>)}
      <div className="actions"><button className="cmd primary" type="submit">Apply</button></div>
    </form>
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
            <thead><tr><th>Name</th><th>Source</th><th>Protocol</th><th>Destination</th><th>Ports</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{c.rules.map((r) => <tr key={r.name}><td>{r.name}</td><td className="mono">{j(r.sourceAddresses)}</td><td>{j(r.protocols)}</td><td className="mono">{j([...r.destinationAddresses, ...(r.destinationFqdns ?? [])])}</td><td className="mono">{j(r.destinationPorts)}</td><td>{del(r.name)}</td></tr>)}</tbody>
          </>
        )}
        {c.kind === "Application" && (
          <>
            <thead><tr><th>Name</th><th>Source</th><th>Protocol</th><th>Target FQDNs</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{c.rules.map((r) => <tr key={r.name}><td>{r.name}</td><td className="mono">{j(r.sourceAddresses)}</td><td>{r.protocols.map((p) => `${p.type}:${p.port}`).join(", ")}</td><td className="mono">{j(r.targetFqdns)}</td><td>{del(r.name)}</td></tr>)}</tbody>
          </>
        )}
        {c.kind === "Dnat" && (
          <>
            <thead><tr><th>Name</th><th>Source</th><th>Protocol</th><th>Destination</th><th>Translated to</th><th><span className="sr-only">Actions</span></th></tr></thead>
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
  const [destType, setDestType] = useState<"ip" | "fqdn">("ip");
  if (!open) return <button type="button" className="cmd" onClick={() => setOpen(true)}>+ Add rule</button>;
  const save = () => {
    let rule: FirewallNetworkRule | FirewallApplicationRule | FirewallNatRule;
    if (kind === "Network") rule = { name: name.trim(), protocols: [proto], sourceAddresses: split(source), destinationAddresses: destType === "ip" ? split(dest) : [], ...(destType === "fqdn" ? { destinationFqdns: split(dest) } : {}), destinationPorts: proto === "Icmp" ? ["*"] : split(ports) };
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
          <label>Destination type<select value={destType} onChange={(e) => setDestType(e.target.value as "ip" | "fqdn")}><option value="ip">IP address</option><option value="fqdn">FQDN</option></select></label>
          <label>{destType === "ip" ? "Destination addresses" : "Destination FQDNs (needs DNS proxy)"}<input className="mono" value={dest} onChange={(e) => setDest(e.target.value)} placeholder={destType === "ip" ? "10.2.0.0/16 or *" : "app.contoso.internal"} required /></label>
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
