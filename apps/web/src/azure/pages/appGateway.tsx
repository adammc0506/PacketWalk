import {
  WAF_DEFAULT_RULE_SET, AGW_DEFAULT_INSTANCES, AGW_MAX_HOSTNAMES, AGW_MAX_INSTANCES, agwBackendHealth, agwInstanceCount, agwInstanceIps, appGateways, effectiveProbe, findSubnet, isBasicListener, nextPublicIp, SPECIAL_SUBNETS, usedPublicIps,
  type AgwBackendSettings, type AgwListener, type AgwProbe, type AgwProtocol, type AgwRule, type AppGateway, type Topology,
  placementLike,
} from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "configuration", label: "Configuration", group: "Settings" },
  { key: "frontend", label: "Frontend IP configurations", group: "Settings" },
  { key: "backendpools", label: "Backend pools", group: "Settings" },
  { key: "backendsettings", label: "Backend settings", group: "Settings" },
  { key: "listeners", label: "Listeners", group: "Settings" },
  { key: "rules", label: "Rules", group: "Settings" },
  { key: "probes", label: "Health probes", group: "Settings" },
  { key: "waf", label: "Web application firewall", group: "Settings" },
  { key: "backendhealth", label: "Backend health", group: "Monitoring" },
];

const listenerText = (l: AgwListener) => `${l.protocol.toUpperCase()} ${l.port} on ${l.frontend.toLowerCase()} IP${isBasicListener(l) ? " (basic)" : ` · ${(l.hostNames ?? []).join(", ")}`}`;

/** VMs that can be backend targets: any VM outside the gateway's own subnet (reachable by routing). */
const candidateVms = (t: Topology, gw: AppGateway) => t.vms.filter((v) => v.subnetId !== gw.subnetId);

export function AppGatewayPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const gw = appGateways(t).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState<"listener" | "rule" | "probe" | "settings" | "pool" | null>(null);
  if (!gw) return <NotFound>Application gateway not found.</NotFound>;
  const edit = (fn: (x: AppGateway) => void) => {
    const errs = tryUpdate((d) => fn(d.appGateways!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const del = (fn: (x: AppGateway) => void) => { edit(fn); };
  const loc = findSubnet(t, gw.subnetId);
  const instances = agwInstanceIps(t, gw);
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;
  const addBar = (what: NonNullable<typeof adding>) => <div className="commandbar"><Cmd onClick={() => { setAdding(what); setErrors([]); }}>+ Add</Cmd></div>;
  const saved = (errs: string[]) => { if (!errs.length) setAdding(null); };
  const wafPol = gw.wafPolicyId ? (t.wafPolicies ?? []).find((p) => p.id === gw.wafPolicyId) : undefined;
  const firstListener = gw.listeners.find((l) => l.frontend === "Private") ?? gw.listeners[0];

  return (
    <Blade crumbs={[{ label: "Application gateways", to: href("appgateways") }, { label: gw.name }]} title={gw.name} type="Application gateway" icon="i-agw" menu={MENU} active={tab} base={["appgateways", id]}
      commands={<DeleteCmd what={gw.name} back={href("appgateways")} blocker={() => null} onDelete={() => update((d) => { d.appGateways = (d.appGateways ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Tier", gw.sku === "WAF_v2" ? "WAF V2" : "Standard V2"],
            ...(gw.sku === "WAF_v2" ? [["WAF policy", wafPol ? <a href={href("wafpolicies", wafPol.id)}>{wafPol.name} ({wafPol.mode})</a> : "None"] as [string, React.ReactNode]] : []),
            ["Virtual network / subnet", loc ? <><a href={href("vnets", loc.vnet.id)}>{loc.vnet.name}</a> / {loc.subnet.name} ({loc.subnet.prefix})</> : "—"],
            ["Frontend public IP address", <span className="mono">{gw.publicIp ?? "—"}</span>],
            ["Frontend private IP address", <span className="mono">{gw.privateIp ?? "—"}</span>],
            ["Instance count", `${agwInstanceCount(gw)} (${instances.join(", ") || "no free addresses"})`],
            ["Listeners", gw.listeners.length],
            ["Rules", gw.rules.length],
            ["Backend pools", gw.backendPools.map((p) => `${p.name} (${(p.vmIds?.length ?? 0) + (p.addresses?.length ?? 0)})`).join(", ") || "None"],
            ["Operational state", <Status value="Running" />],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">Application Gateway is a layer 7 reverse proxy. It ends the client's TCP connection at a listener, picks a rule (lowest priority number first), and opens a new connection from one of its instances ({instances.join(", ") || "subnet addresses"}) to a healthy backend. So the backend's NSG must allow the gateway's subnet, not the client; the client's address travels in the X-Forwarded-For header.</p>
          <p className="hint">Try it: from the <strong>Internet client</strong> in Connection troubleshoot to <span className="mono">{gw.publicIp}</span>{gw.privateIp && firstListener ? <>, or in a VM's terminal <span className="mono">curl http://{(firstListener.hostNames ?? [])[0] && !isBasicListener(firstListener) ? `${firstListener.hostNames![0]}:${firstListener.port}/ --resolve ${firstListener.hostNames![0]}:${firstListener.port}:${gw.privateIp}` : `${gw.privateIp}:${firstListener.port}/`}</span></> : null}. A TCP test succeeds as soon as a listener accepts the connection; curl shows whether the request gets 200, 403 (blocked by the WAF), 404 or 502.</p>
        </>
      )}
      {tab === "configuration" && (
        <>
          {banner}
          <InstanceForm key={agwInstanceCount(gw)} value={agwInstanceCount(gw)} onSave={(n) => edit((x) => { x.instances = n === AGW_DEFAULT_INSTANCES ? undefined : n; })} />
        </>
      )}
      {tab === "frontend" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Type</th><th>IP address</th><th>Associated listeners</th></tr></thead>
            <tbody>
              <tr><td>Public</td><td className="mono">{gw.publicIp ?? "—"}</td><td>{gw.listeners.filter((l) => l.frontend === "Public").map((l) => l.name).join(", ") || "None"}</td></tr>
              <tr><td>Private</td><td className="mono">{gw.privateIp ?? "—"}</td><td>{gw.listeners.filter((l) => l.frontend === "Private").map((l) => l.name).join(", ") || "None"}</td></tr>
            </tbody>
          </table></div>
          <PrivateIpForm key={gw.privateIp ?? ""} ip={gw.privateIp ?? ""} prefix={loc?.subnet.prefix} onSave={(ip) => edit((x) => { x.privateIp = ip || undefined; })} />
          <p className="hint">v2 gateways need a public frontend IP (simulated from 203.0.113.0/24); the private one is optional and must be a static address in {loc?.subnet.name ?? "the gateway subnet"}.</p>
        </>
      )}
      {tab === "backendpools" && (
        <>
          {addBar("pool")}
          {banner}
          {adding === "pool" && <NameForm title="Add backend pool" initial={`pool-${gw.backendPools.length + 1}`} onCancel={() => setAdding(null)} onSave={(name) => saved(edit((x) => { x.backendPools.push({ name, vmIds: [] }); }))} />}
          {gw.backendPools.map((p) => (
            <div className="panel" key={p.name}>
              <h3>{p.name}</h3>
              <div className="grid-wrap"><table className="grid">
                <thead><tr><th>Target</th><th>IP address</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {(p.vmIds ?? []).map((vid) => { const vm = t.vms.find((v) => v.id === vid); return (
                    <tr key={vid}><td>{vm ? <a href={href("vms", vm.id)}>{vm.name}</a> : "(deleted)"} (virtual machine)</td><td className="mono">{vm?.privateIp ?? "—"}</td>
                      <td className="row-actions"><button type="button" className="link" onClick={() => del((x) => { const q = x.backendPools.find((y) => y.name === p.name)!; q.vmIds = (q.vmIds ?? []).filter((v) => v !== vid); })}>Remove</button></td></tr>
                  ); })}
                  {(p.addresses ?? []).map((a) => (
                    <tr key={a}><td>IP address</td><td className="mono">{a}</td>
                      <td className="row-actions"><button type="button" className="link" onClick={() => del((x) => { const q = x.backendPools.find((y) => y.name === p.name)!; q.addresses = (q.addresses ?? []).filter((v) => v !== a); })}>Remove</button></td></tr>
                  ))}
                </tbody>
              </table></div>
              {!(p.vmIds ?? []).length && !(p.addresses ?? []).length && <p className="hint">Empty: rules sending requests here answer 502 Bad Gateway.</p>}
              <AddTarget vms={candidateVms(t, gw).filter((v) => !(p.vmIds ?? []).includes(v.id))}
                onAddVm={(vmId) => edit((x) => { const q = x.backendPools.find((y) => y.name === p.name)!; (q.vmIds ??= []).push(vmId); })}
                onAddIp={(ip) => edit((x) => { const q = x.backendPools.find((y) => y.name === p.name)!; (q.addresses ??= []).push(ip); })} />
              <div className="actions"><button type="button" className="link" disabled={gw.rules.some((r) => r.backendPool === p.name)} title={gw.rules.some((r) => r.backendPool === p.name) ? "A rule uses this pool" : undefined} onClick={() => del((x) => { x.backendPools = x.backendPools.filter((y) => y.name !== p.name); })}>Delete pool</button></div>
            </div>
          ))}
        </>
      )}
      {tab === "backendsettings" && (
        <>
          {addBar("settings")}
          {banner}
          {adding === "settings" && <SettingsForm gw={gw} onCancel={() => setAdding(null)} onSave={(s) => saved(edit((x) => { x.backendSettings.push(s); }))} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Protocol</th><th>Port</th><th>Health probe</th><th>Used by</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{gw.backendSettings.map((s) => {
              const users = gw.rules.filter((r) => r.backendSettings === s.name).map((r) => r.name);
              return <tr key={s.name}><td>{s.name}</td><td>{s.protocol.toUpperCase()}</td><td>{s.port}</td><td>{effectiveProbe(gw, s).custom ? effectiveProbe(gw, s).name : "Default probe"}</td><td>{users.join(", ") || "None"}</td>
                <td className="row-actions"><button type="button" className="link" disabled={users.length > 0} onClick={() => del((x) => { x.backendSettings = x.backendSettings.filter((y) => y.name !== s.name); })}>Delete</button></td></tr>;
            })}</tbody>
          </table></div>
          <p className="hint">Backend settings say how the gateway connects to the backends: protocol and port. Without a custom probe, the default probe sends GET / on the same protocol and port; a 200-399 answer is healthy.</p>
        </>
      )}
      {tab === "listeners" && (
        <>
          {addBar("listener")}
          {banner}
          {adding === "listener" && <ListenerForm gw={gw} onCancel={() => setAdding(null)} onSave={(l) => saved(edit((x) => { x.listeners.push(l); }))} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Protocol</th><th>Port</th><th>Frontend IP</th><th>Type</th><th>Host names</th><th>Rule</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{gw.listeners.map((l) => {
              const rule = gw.rules.find((r) => r.listener === l.name);
              return <tr key={l.name}><td>{l.name}</td><td>{l.protocol.toUpperCase()}</td><td>{l.port}</td><td>{l.frontend}</td><td>{isBasicListener(l) ? "Basic" : "Multi site"}</td><td className="mono">{(l.hostNames ?? []).join(", ") || "—"}</td><td>{rule?.name ?? "None"}</td>
                <td className="row-actions"><button type="button" className="link" disabled={!!rule} title={rule ? "A rule uses this listener" : undefined} onClick={() => del((x) => { x.listeners = x.listeners.filter((y) => y.name !== l.name); })}>Delete</button></td></tr>;
            })}</tbody>
          </table></div>
          <p className="hint">A basic listener takes every request on its frontend and port; a multi-site listener only takes requests whose Host header matches one of its host names (up to {AGW_MAX_HOSTNAMES}, wildcards * and ? allowed). HTTPS listeners are accepted, but certificates aren't simulated.</p>
        </>
      )}
      {tab === "rules" && (
        <>
          {addBar("rule")}
          {banner}
          {adding === "rule" && <RuleForm gw={gw} onCancel={() => setAdding(null)} onSave={(r) => saved(edit((x) => { x.rules.push(r); }))} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Priority</th><th>Listener</th><th>Backend pool</th><th>Backend setting</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{[...gw.rules].sort((a, b) => a.priority - b.priority).map((r) => {
              const l = gw.listeners.find((x) => x.name === r.listener);
              return <tr key={r.name}><td>{r.name}</td><td>{r.priority}</td><td>{r.listener}{l ? <span className="hint"> ({listenerText(l)})</span> : null}</td><td>{r.backendPool}</td><td>{r.backendSettings}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => del((x) => { x.rules = x.rules.filter((y) => y.name !== r.name); })}>Delete</button></td></tr>;
            })}</tbody>
          </table></div>
          {!gw.rules.length && <Empty>No rules: listeners accept connections but have nowhere to send requests.</Empty>}
          <p className="hint">Rules are evaluated by priority, 1 (first) to 20000, and each needs a unique priority. Put multi-site rules ahead of a basic one on the same port, or the basic one takes every request.</p>
        </>
      )}
      {tab === "probes" && (
        <>
          {addBar("probe")}
          {banner}
          {adding === "probe" && <ProbeForm onCancel={() => setAdding(null)} onSave={(p) => saved(edit((x) => { x.probes.push(p); }))} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Protocol</th><th>Path</th><th>Port</th><th>Used by</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{gw.probes.map((p) => {
              const users = gw.backendSettings.filter((s) => s.probe === p.name).map((s) => s.name);
              return <tr key={p.name}><td>{p.name}</td><td>{p.protocol.toUpperCase()}</td><td className="mono">{p.path}</td><td>{p.port ?? "From backend setting"}</td><td>{users.join(", ") || "None"}</td>
                <td className="row-actions"><button type="button" className="link" disabled={users.length > 0} onClick={() => del((x) => { x.probes = x.probes.filter((y) => y.name !== p.name); })}>Delete</button></td></tr>;
            })}</tbody>
          </table></div>
          {!gw.probes.length && <p className="hint">No custom probes: every backend setting uses the default probe (GET / on its own protocol and port).</p>}
          {gw.backendSettings.length > 0 && gw.probes.length > 0 && <ProbePicker gw={gw} onPick={(settings, probe) => edit((x) => { x.backendSettings.find((s) => s.name === settings)!.probe = probe || undefined; })} />}
        </>
      )}
      {tab === "backendhealth" && <BackendHealth gw={gw} />}
      {tab === "waf" && (
        <>
          {banner}
          <WafSettings gw={gw} edit={edit} />
        </>
      )}
    </Blade>
  );
}

function WafSettings({ gw, edit }: { gw: AppGateway; edit: (fn: (x: AppGateway) => void) => string[] }) {
  const { topology: t } = useStore();
  const pols = t.wafPolicies ?? [];
  const waf = gw.sku === "WAF_v2";
  const name = (id?: string) => pols.find((p) => p.id === id)?.name;
  return (
    <>
      <div className="panel">
        <h3>Tier</h3>
        <div className="form-grid">
          <label>Tier<select value={gw.sku ?? "Standard_v2"} onChange={(e) => edit((x) => {
            const sku = e.target.value as AppGateway["sku"];
            x.sku = sku;
            // Leaving WAF V2 drops the policy associations (only WAF_v2 supports them).
            if (sku !== "WAF_v2") { x.wafPolicyId = undefined; x.listeners.forEach((l) => { l.wafPolicyId = undefined; }); }
          })}><option value="Standard_v2">Standard V2</option><option value="WAF_v2">WAF V2</option></select></label>
          {waf && <label>WAF policy (global)<select value={gw.wafPolicyId ?? ""} onChange={(e) => edit((x) => { x.wafPolicyId = e.target.value || undefined; })}><option value="">None</option>{pols.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.mode})</option>)}</select></label>}
        </div>
        <p className="hint">WAF policies can only be associated with the WAF V2 tier. {waf && !pols.length ? <>There are no WAF policies yet: <a href={href("wafpolicies")}>create one</a>.</> : null}</p>
      </div>
      {waf && (
        <>
          <h3 className="section-title">Per-site policies</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Listener</th><th>Effective policy</th><th>Listener's own policy</th></tr></thead>
            <tbody>{gw.listeners.map((l) => {
              const eff = name(l.wafPolicyId) ?? name(gw.wafPolicyId);
              return <tr key={l.name}><td>{l.name} <span className="hint">({listenerText(l)})</span></td><td>{eff ? `${eff} (${l.wafPolicyId ? "per-site" : "global"})` : <strong>None: not inspected</strong>}</td>
                <td><select aria-label={`WAF policy for ${l.name}`} value={l.wafPolicyId ?? ""} onChange={(e) => edit((x) => { x.listeners.find((y) => y.name === l.name)!.wafPolicyId = e.target.value || undefined; })}><option value="">Use the gateway's</option>{pols.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.mode})</option>)}</select></td></tr>;
            })}</tbody>
          </table></div>
          <p className="hint">The most specific policy wins: a listener's own (per-site) policy replaces the gateway's (global) one for that listener only. The WAF inspects each request after the listener accepts it and before a rule routes it; a blocked request gets 403 Forbidden and never reaches a backend.</p>
        </>
      )}
    </>
  );
}

function BackendHealth({ gw }: { gw: AppGateway }) {
  const { topology: t } = useStore();
  const pairs = [...new Map(gw.rules.map((r) => [`${r.backendPool}|${r.backendSettings}`, r])).values()];
  if (!pairs.length) return <Empty>No rules yet, so no backend is probed.</Empty>;
  return (
    <>
      {pairs.map((r) => {
        const settings = gw.backendSettings.find((s) => s.name === r.backendSettings);
        const health = agwBackendHealth(t, gw, r.backendPool, r.backendSettings);
        return (
          <div className="panel" key={`${r.backendPool}|${r.backendSettings}`}>
            <h3>{r.backendPool} · {r.backendSettings}{settings ? ` (${effectiveProbe(gw, settings).name})` : ""}</h3>
            <div className="grid-wrap"><table className="grid">
              <thead><tr><th>Server</th><th>Status</th><th>Details</th></tr></thead>
              <tbody>{health.map((h) => <tr key={`${h.name}${h.ip}`}><td>{h.name} <span className="mono">{h.ip ?? ""}</span></td><td><Status value={h.healthy ? "Healthy" : "Unhealthy"} /></td><td className="hint">{h.reason}</td></tr>)}</tbody>
            </table></div>
            {!health.length && <p className="hint">The pool is empty: requests get 502 Bad Gateway.</p>}
          </div>
        );
      })}
      <p className="hint">Probes come from the gateway's instances in its subnet, so they cross the same NSGs and routes as real requests. When every server is unhealthy, the gateway answers 502 Bad Gateway.</p>
    </>
  );
}

function InstanceForm({ value, onSave }: { value: number; onSave: (n: number) => void }) {
  const [v, setV] = useState(String(value));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(Number(v)); }}>
      <label>Instance count (manual scale)<input type="number" min={1} max={AGW_MAX_INSTANCES} value={v} onChange={(e) => setV(e.target.value)} /></label>
      <p className="hint">1 to {AGW_MAX_INSTANCES} instances. Each takes one address in the gateway subnet (plus one for a private frontend IP), which is why a /24 is recommended. Autoscaling isn't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}

function PrivateIpForm({ ip, prefix, onSave }: { ip: string; prefix?: string; onSave: (ip: string) => void }) {
  const [v, setV] = useState(ip);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(v.trim()); }}>
      <h3>Private frontend IP</h3>
      <div className="form-grid"><label>Static IP address in {prefix ?? "the subnet"} (empty = none)<input className="mono" value={v} onChange={(e) => setV(e.target.value)} /></label></div>
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}

function NameForm({ title, initial, onSave, onCancel }: { title: string; initial: string; onSave: (name: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(v.trim()); }}>
      <h3>{title}</h3>
      <div className="form-grid"><label>Name<input value={v} onChange={(e) => setV(e.target.value)} required /></label></div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function AddTarget({ vms, onAddVm, onAddIp }: { vms: { id: string; name: string; privateIp?: string }[]; onAddVm: (id: string) => void; onAddIp: (ip: string) => void }) {
  const [pick, setPick] = useState("");
  const [ip, setIp] = useState("");
  return (
    <div className="actions">
      {vms.length > 0 && <>
        <select aria-label="Virtual machine to add" value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">Add a virtual machine…</option>
          {vms.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.privateIp})</option>)}
        </select>
        <button type="button" className="cmd" disabled={!pick} onClick={() => { onAddVm(pick); setPick(""); }}>Add</button>
      </>}
      <input className="mono" aria-label="IP address to add" placeholder="or an IP address" value={ip} onChange={(e) => setIp(e.target.value)} />
      <button type="button" className="cmd" disabled={!ip.trim()} onClick={() => { onAddIp(ip.trim()); setIp(""); }}>Add IP</button>
    </div>
  );
}

function ProtocolSelect({ value, onChange }: { value: AgwProtocol; onChange: (p: AgwProtocol) => void }) {
  return <select value={value} onChange={(e) => onChange(e.target.value as AgwProtocol)}><option value="Http">HTTP</option><option value="Https">HTTPS</option></select>;
}

function ListenerFields({ l, set, hasPrivate }: { l: AgwListener; set: (l: AgwListener) => void; hasPrivate: boolean }) {
  const multi = l.hostNames !== undefined;
  return (
    <>
      <label>Listener name<input value={l.name} onChange={(e) => set({ ...l, name: e.target.value })} required /></label>
      <label>Frontend IP<select value={l.frontend} onChange={(e) => set({ ...l, frontend: e.target.value as AgwListener["frontend"] })}><option>Public</option>{hasPrivate && <option>Private</option>}</select></label>
      <label>Protocol<ProtocolSelect value={l.protocol} onChange={(protocol) => set({ ...l, protocol, port: l.port === 80 && protocol === "Https" ? 443 : l.port === 443 && protocol === "Http" ? 80 : l.port })} /></label>
      <label>Port<input type="number" value={l.port} onChange={(e) => set({ ...l, port: Number(e.target.value) })} required /></label>
      <label>Listener type<select value={multi ? "multi" : "basic"} onChange={(e) => set({ ...l, hostNames: e.target.value === "multi" ? [""] : undefined })}><option value="basic">Basic</option><option value="multi">Multi site</option></select></label>
      {multi && <label>Host names (comma separated)<input className="mono" value={(l.hostNames ?? []).join(", ")} onChange={(e) => set({ ...l, hostNames: e.target.value.split(",").map((x) => x.trim()) })} placeholder="www.contoso.com, *.contoso.com" /></label>}
    </>
  );
}

function ListenerForm({ gw, onSave, onCancel }: { gw: AppGateway; onSave: (l: AgwListener) => void; onCancel: () => void }) {
  const [l, setL] = useState<AgwListener>({ name: `listener-${gw.listeners.length + 1}`, frontend: "Public", protocol: "Http", port: 80 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ ...l, hostNames: l.hostNames?.filter(Boolean) }); }}>
      <h3>Add listener</h3>
      <div className="form-grid"><ListenerFields l={l} set={setL} hasPrivate={!!gw.privateIp} /></div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function SettingsFields({ s, set, probes }: { s: AgwBackendSettings; set: (s: AgwBackendSettings) => void; probes: AgwProbe[] }) {
  return (
    <>
      <label>Backend settings name<input value={s.name} onChange={(e) => set({ ...s, name: e.target.value })} required /></label>
      <label>Backend protocol<ProtocolSelect value={s.protocol} onChange={(protocol) => set({ ...s, protocol, port: s.port === 80 && protocol === "Https" ? 443 : s.port === 443 && protocol === "Http" ? 80 : s.port })} /></label>
      <label>Backend port<input type="number" value={s.port} onChange={(e) => set({ ...s, port: Number(e.target.value) })} required /></label>
      {probes.length > 0 && <label>Custom probe<select value={s.probe ?? ""} onChange={(e) => set({ ...s, probe: e.target.value || undefined })}><option value="">Default probe</option>{probes.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>}
    </>
  );
}

function SettingsForm({ gw, onSave, onCancel }: { gw: AppGateway; onSave: (s: AgwBackendSettings) => void; onCancel: () => void }) {
  const [s, setS] = useState<AgwBackendSettings>({ name: `settings-${gw.backendSettings.length + 1}`, protocol: "Http", port: 80 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(s); }}>
      <h3>Add backend setting</h3>
      <div className="form-grid"><SettingsFields s={s} set={setS} probes={gw.probes} /></div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function RuleForm({ gw, onSave, onCancel }: { gw: AppGateway; onSave: (r: AgwRule) => void; onCancel: () => void }) {
  const free = gw.listeners.filter((l) => !gw.rules.some((r) => r.listener === l.name));
  const top = Math.max(0, ...gw.rules.map((r) => r.priority));
  const [r, setR] = useState<AgwRule>({ name: `rule-${gw.rules.length + 1}`, priority: Math.min(20000, top + 10 || 100), listener: free[0]?.name ?? gw.listeners[0]?.name ?? "", backendPool: gw.backendPools[0]?.name ?? "", backendSettings: gw.backendSettings[0]?.name ?? "" });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(r); }}>
      <h3>Add routing rule (basic)</h3>
      <div className="form-grid">
        <label>Rule name<input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} required /></label>
        <label>Priority (1-20000)<input type="number" value={r.priority} onChange={(e) => setR({ ...r, priority: Number(e.target.value) })} required /></label>
        <label>Listener<select value={r.listener} onChange={(e) => setR({ ...r, listener: e.target.value })}>{gw.listeners.map((l) => <option key={l.name} value={l.name}>{l.name} ({listenerText(l)})</option>)}</select></label>
        <label>Backend target<select value={r.backendPool} onChange={(e) => setR({ ...r, backendPool: e.target.value })}>{gw.backendPools.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
        <label>Backend settings<select value={r.backendSettings} onChange={(e) => setR({ ...r, backendSettings: e.target.value })}>{gw.backendSettings.map((s) => <option key={s.name}>{s.name}</option>)}</select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
      <p className="hint">Path-based rules and redirects aren't simulated yet.</p>
    </form>
  );
}

function ProbeForm({ onSave, onCancel }: { onSave: (p: AgwProbe) => void; onCancel: () => void }) {
  const [p, setP] = useState<AgwProbe>({ name: "probe-1", protocol: "Http", path: "/" });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(p); }}>
      <h3>Add health probe</h3>
      <div className="form-grid">
        <label>Name<input value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} required /></label>
        <label>Protocol<ProtocolSelect value={p.protocol} onChange={(protocol) => setP({ ...p, protocol })} /></label>
        <label>Path<input className="mono" value={p.path} onChange={(e) => setP({ ...p, path: e.target.value })} required /></label>
        <label>Port (empty = backend setting's)<input type="number" value={p.port ?? ""} onChange={(e) => setP({ ...p, port: e.target.value ? Number(e.target.value) : undefined })} /></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
      <p className="hint">The probe's protocol must match the backend settings that use it. Attach it below once it exists.</p>
    </form>
  );
}

function ProbePicker({ gw, onPick }: { gw: AppGateway; onPick: (settings: string, probe: string) => void }) {
  const [s, setS] = useState(gw.backendSettings[0].name);
  const [p, setP] = useState("");
  return (
    <div className="actions">
      <select aria-label="Backend setting" value={s} onChange={(e) => setS(e.target.value)}>{gw.backendSettings.map((x) => <option key={x.name}>{x.name}</option>)}</select>
      <select aria-label="Probe" value={p} onChange={(e) => setP(e.target.value)}><option value="">Default probe</option>{gw.probes.map((x) => <option key={x.name}>{x.name}</option>)}</select>
      <button type="button" className="cmd" onClick={() => onPick(s, p)}>Use for backend setting</button>
    </div>
  );
}

/** One-page version of the portal's create wizard: subnet, frontends, a backend pool and a basic rule. */
export function CreateAppGateway({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  // A dedicated subnet: no VMs, endpoints, load balancer frontends or firewalls in it, and not a reserved name.
  const busy = new Set([...t.vms.map((v) => v.subnetId), ...(t.privateEndpoints ?? []).map((p) => p.subnetId), ...(t.loadBalancers ?? []).flatMap((l) => l.frontends.map((f) => f.subnetId ?? "")), ...(t.firewalls ?? []).map((f) => f.subnetId)]);
  const subnets = t.vnets.flatMap((v) => v.subnets.filter((s) => SPECIAL_SUBNETS[s.name] === undefined && !busy.has(s.id)).map((s) => ({ id: s.id, label: `${v.name} / ${s.name} (${s.prefix})` })));
  const [name, setName] = useState(`agw-${(t.appGateways?.length ?? 0) + 1}`);
  const [subnetId, setSubnetId] = useState(subnets[0]?.id ?? "");
  const [privateIp, setPrivateIp] = useState("");
  const [listener, setListener] = useState<AgwListener>({ name: "listener-80", frontend: "Public", protocol: "Http", port: 80 });
  const [settings, setSettings] = useState<AgwBackendSettings>({ name: "settings-80", protocol: "Http", port: 80 });
  const [vmIds, setVmIds] = useState<string[]>([]);
  const [sku, setSku] = useState<NonNullable<AppGateway["sku"]>>("Standard_v2");
  const [wafPolicyId, setWafPolicyId] = useState("new");
  if (!subnets.length) return <div className="panel"><p>An application gateway needs a dedicated subnet with nothing else in it. Add an empty subnet to a virtual network first (a /24 is recommended).</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const vms = t.vms.filter((v) => v.subnetId !== subnetId);
  return (
    <CreatePanel title="Create application gateway" onClose={onClose} apply={() => tryUpdate((d) => {
      let pol: string | undefined;
      if (sku === "WAF_v2") {
        pol = wafPolicyId;
        // The portal creates a new policy in Detection mode with the recommended rule set.
        if (pol === "new") { pol = newId("waf"); (d.wafPolicies ??= []).push({ id: pol, name: `${name.trim()}-waf`, mode: "Detection", ruleSet: WAF_DEFAULT_RULE_SET, customRules: [] }); }
      }
      (d.appGateways ??= []).push({
        id: newId("agw"), name: name.trim(), ...placementLike(d.vnets.find((v) => v.subnets.some((x) => x.id === subnetId))), sku, ...(pol ? { wafPolicyId: pol } : {}), subnetId, publicIp: nextPublicIp(usedPublicIps(d), 60), privateIp: privateIp.trim() || undefined,
        listeners: [{ ...listener, hostNames: listener.hostNames?.filter(Boolean) }],
        backendPools: [{ name: "pool-1", vmIds }],
        backendSettings: [settings],
        probes: [],
        rules: [{ name: "rule-1", priority: 100, listener: listener.name, backendPool: "pool-1", backendSettings: settings.name }],
      });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Tier<select value={sku} onChange={(e) => setSku(e.target.value as NonNullable<AppGateway["sku"]>)}><option value="Standard_v2">Standard V2</option><option value="WAF_v2">WAF V2</option></select></label>
      {sku === "WAF_v2" && <label>WAF policy<select value={wafPolicyId} onChange={(e) => setWafPolicyId(e.target.value)}><option value="new">Create new ({name.trim()}-waf, Detection)</option>{(t.wafPolicies ?? []).map((p) => <option key={p.id} value={p.id}>{p.name} ({p.mode})</option>)}</select></label>}
      <label>Subnet (dedicated, empty)<select value={subnetId} onChange={(e) => setSubnetId(e.target.value)}>{subnets.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
      <p className="hint">Frontend: a new Standard static public IP (simulated from 203.0.113.0/24). Instances: {AGW_DEFAULT_INSTANCES}. The gateway goes in its virtual network's subscription, resource group and region.</p>
      <label>Private frontend IP (optional, static)<input className="mono" value={privateIp} onChange={(e) => setPrivateIp(e.target.value)} placeholder="e.g. 10.0.3.10" /></label>
      <ListenerFields l={listener} set={setListener} hasPrivate={!!privateIp.trim()} />
      <SettingsFields s={settings} set={setSettings} probes={[]} />
      <fieldset className="plain lb-pool"><legend>Backend pool pool-1</legend>
        {vms.length ? vms.map((v) => <label key={v.id} className="inline-check"><input type="checkbox" checked={vmIds.includes(v.id)} onChange={(e) => setVmIds(e.target.checked ? [...vmIds, v.id] : vmIds.filter((x) => x !== v.id))} /> {v.name} ({v.privateIp})</label>) : <span className="hint">No VMs yet; an empty pool answers 502.</span>}
      </fieldset>
      <p className="hint">Rule rule-1 (priority 100) sends the listener's requests to pool-1 with these backend settings. Path-based rules, redirects, rewrites and certificates aren't simulated yet.</p>
    </CreatePanel>
  );
}
