import { findSubnet, isHaPorts, poolHealth, SPECIAL_SUBNETS, type LbProbe, type LbProbeProtocol, type LbRule, type LoadBalancer, type Topology } from "@packetwalk/engine";
import { useState, type ReactNode } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle } from "../ui";
import { CreatePanel } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "frontend", label: "Frontend IP configuration", group: "Settings" },
  { key: "backendpools", label: "Backend pools", group: "Settings" },
  { key: "probes", label: "Health probes", group: "Settings" },
  { key: "rules", label: "Load balancing rules", group: "Settings" },
];

const ruleText = (r: LbRule) => (isHaPorts(r) ? "HA ports (all TCP/UDP)" : `${r.protocol.toUpperCase()} ${r.frontendPort} → ${r.backendPort}`);

/** VMs that can join a pool: those in the frontend's virtual network (Learn components). */
function candidateVms(t: Topology, lb: { frontends: { subnetId: string }[] }) {
  const vnet = lb.frontends[0] && findSubnet(t, lb.frontends[0].subnetId)?.vnet;
  return vnet ? t.vms.filter((v) => findSubnet(t, v.subnetId)?.vnet.id === vnet.id) : [];
}

export function LoadBalancerPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const lb = (t.loadBalancers ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState<"probe" | "rule" | null>(null);
  if (!lb) return <Empty>Load balancer not found.</Empty>;
  const edit = (fn: (x: LoadBalancer) => void) => {
    const errs = tryUpdate((d) => fn(d.loadBalancers!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const fe = lb.frontends[0];
  const loc = fe && findSubnet(t, fe.subnetId);
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;

  return (
    <Blade crumbs={[{ label: "Load balancers", to: href("loadbalancers") }, { label: lb.name }]} title={lb.name} type="Load balancer" icon="i-lb" menu={MENU} active={tab} base={["loadbalancers", id]}
      commands={<DeleteCmd what={lb.name} back={href("loadbalancers")} blocker={() => null} onDelete={() => update((d) => { d.loadBalancers = (d.loadBalancers ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["SKU", "Standard"],
            ["Type", "Internal"],
            ["Virtual network", loc ? <a href={href("vnets", loc.vnet.id)}>{loc.vnet.name}</a> : "—"],
            ["Private IP address", <span className="mono">{lb.frontends.map((f) => f.privateIp).join(", ") || "—"}</span>],
            ["Backend pools", lb.backendPools.map((p) => `${p.name} (${p.vmIds.length})`).join(", ") || "None"],
            ["Load balancing rules", lb.rules.length],
            ["Health probes", lb.probes.length],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">Test it with Connection troubleshoot or a VM's terminal against the frontend IP, for example <span className="mono">nc -zv {fe?.privateIp ?? "10.0.0.4"} {lb.rules.find((r) => !isHaPorts(r))?.frontendPort ?? 80}</span>. Load Balancer passes traffic through: the backend sees the client's IP, and its NSGs must allow the client and the AzureLoadBalancer probe source (168.63.129.16).</p>
        </>
      )}
      {tab === "frontend" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>IP address</th><th>Subnet</th><th>Rules</th></tr></thead>
            <tbody>{lb.frontends.map((f) => {
              const l = findSubnet(t, f.subnetId);
              return <tr key={f.name}><td>{f.name}</td><td className="mono">{f.privateIp ?? "—"}</td><td>{l ? `${l.vnet.name}/${l.subnet.name}` : "(deleted)"}</td><td>{lb.rules.filter((r) => r.frontend === f.name).map((r) => r.name).join(", ") || "None"}</td></tr>;
            })}</tbody>
          </table></div>
          {fe && <FrontendIpForm key={fe.privateIp} ip={fe.privateIp ?? ""} onSave={(ip) => edit((x) => { x.frontends[0].privateIp = ip || undefined; })} />}
        </>
      )}
      {tab === "backendpools" && (
        <>
          {banner}
          {lb.backendPools.map((p) => {
            const health = poolHealth(t, lb, p.name);
            return (
              <div className="panel" key={p.name}>
                <h3>{p.name}</h3>
                <div className="grid-wrap"><table className="grid">
                  <thead><tr><th>Virtual machine</th><th>IP address</th>{health.map((h) => <th key={h.probe}>Health ({h.probe})</th>)}<th /></tr></thead>
                  <tbody>{p.vmIds.map((vid) => {
                    const vm = t.vms.find((v) => v.id === vid);
                    return (
                      <tr key={vid}>
                        <td>{vm ? <a href={href("vms", vm.id)}>{vm.name}</a> : "(deleted)"}</td>
                        <td className="mono">{vm?.privateIp ?? "—"}</td>
                        {health.map((h) => { const r = h.results.find((x) => x.vm.id === vid); return <td key={h.probe}>{r ? <><Status value={r.up ? "Up" : "Down"} /> <span className="hint">{r.reason}</span></> : "—"}</td>; })}
                        <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { const q = x.backendPools.find((y) => y.name === p.name)!; q.vmIds = q.vmIds.filter((v) => v !== vid); })}>Remove</button></td>
                      </tr>
                    );
                  })}</tbody>
                </table></div>
                {!health.length && <p className="hint">No load-balancing rule uses this pool yet, so no probe checks it.</p>}
                <AddVm vms={candidateVms(t, lb).filter((v) => !p.vmIds.includes(v.id))} onAdd={(vmId) => edit((x) => { x.backendPools.find((y) => y.name === p.name)!.vmIds.push(vmId); })} />
              </div>
            );
          })}
        </>
      )}
      {tab === "probes" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setAdding("probe"); setErrors([]); }}>+ Add</Cmd></div>
          {banner}
          {adding === "probe" && <ProbeForm onCancel={() => setAdding(null)} onSave={(p) => { if (!edit((x) => { x.probes.push(p); }).length) setAdding(null); }} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Protocol</th><th>Port</th><th>Path</th><th>Used by</th><th /></tr></thead>
            <tbody>{lb.probes.map((p) => {
              const users = lb.rules.filter((r) => r.probe === p.name).map((r) => r.name);
              return (
                <tr key={p.name}><td>{p.name}</td><td>{p.protocol.toUpperCase()}</td><td>{p.port}</td><td className="mono">{p.requestPath ?? "—"}</td><td>{users.join(", ") || "None"}</td>
                  <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.probes = x.probes.filter((y) => y.name !== p.name); })}>Delete</button></td></tr>
              );
            })}</tbody>
          </table></div>
        </>
      )}
      {tab === "rules" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setAdding("rule"); setErrors([]); }}>+ Add</Cmd></div>
          {banner}
          {adding === "rule" && <RuleForm lb={lb} onCancel={() => setAdding(null)} onSave={(r) => { if (!edit((x) => { x.rules.push(r); }).length) setAdding(null); }} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Frontend</th><th>Ports</th><th>Backend pool</th><th>Health probe</th><th /></tr></thead>
            <tbody>{lb.rules.map((r) => (
              <tr key={r.name}><td>{r.name}</td><td>{r.frontend}</td><td className="mono">{ruleText(r)}</td><td>{r.backendPool}</td><td>{r.probe}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.rules = x.rules.filter((y) => y.name !== r.name); })}>Delete</button></td></tr>
            ))}</tbody>
          </table></div>
          {!lb.rules.length && <Empty>No load-balancing rules: the frontend doesn't forward anything yet.</Empty>}
        </>
      )}
    </Blade>
  );
}

function FrontendIpForm({ ip, onSave }: { ip: string; onSave: (ip: string) => void }) {
  const [v, setV] = useState(ip);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(v.trim()); }}>
      <h3>Private IP address</h3>
      <div className="form-grid"><label>IP address (empty = next free, Dynamic)<input className="mono" value={v} onChange={(e) => setV(e.target.value)} /></label></div>
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}

function AddVm({ vms, onAdd }: { vms: { id: string; name: string; privateIp?: string }[]; onAdd: (id: string) => void }) {
  const [pick, setPick] = useState("");
  if (!vms.length) return <p className="hint">Every VM in this virtual network is already in the pool.</p>;
  return (
    <div className="actions">
      <select aria-label="Virtual machine to add" value={pick} onChange={(e) => setPick(e.target.value)}>
        <option value="">Add a virtual machine…</option>
        {vms.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.privateIp})</option>)}
      </select>
      <button type="button" className="cmd" disabled={!pick} onClick={() => { onAdd(pick); setPick(""); }}>Add</button>
    </div>
  );
}

function ProbeFields({ p, set }: { p: LbProbe; set: (p: LbProbe) => void }) {
  return (
    <>
      <label>Probe name<input value={p.name} onChange={(e) => set({ ...p, name: e.target.value })} required /></label>
      <label>Protocol
        <select value={p.protocol} onChange={(e) => { const protocol = e.target.value as LbProbeProtocol; set({ ...p, protocol, requestPath: protocol === "Tcp" ? undefined : p.requestPath ?? "/" }); }}>
          <option value="Tcp">TCP</option><option value="Http">HTTP</option><option value="Https">HTTPS</option>
        </select>
      </label>
      <label>Port<input type="number" value={p.port} onChange={(e) => set({ ...p, port: Number(e.target.value) })} required /></label>
      {p.protocol !== "Tcp" && <label>Path<input className="mono" value={p.requestPath ?? ""} onChange={(e) => set({ ...p, requestPath: e.target.value })} /></label>}
    </>
  );
}

function ProbeForm({ onSave, onCancel }: { onSave: (p: LbProbe) => void; onCancel: () => void }) {
  const [p, setP] = useState<LbProbe>({ name: "probe-new", protocol: "Tcp", port: 80 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(p); }}>
      <h3>Add health probe</h3>
      <div className="form-grid"><ProbeFields p={p} set={setP} /></div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function RuleFields({ r, set, children }: { r: LbRule; set: (r: LbRule) => void; children?: ReactNode }) {
  const ha = r.protocol === "All";
  return (
    <>
      <label>Rule name<input value={r.name} onChange={(e) => set({ ...r, name: e.target.value })} required /></label>
      {children}
      <label className="inline-check"><input type="checkbox" checked={ha} onChange={(e) => set(e.target.checked ? { ...r, protocol: "All", frontendPort: 0, backendPort: 0 } : { ...r, protocol: "Tcp", frontendPort: 80, backendPort: 80 })} /> High availability ports</label>
      {!ha && (
        <>
          <label>Protocol<select value={r.protocol} onChange={(e) => set({ ...r, protocol: e.target.value as LbRule["protocol"] })}><option value="Tcp">TCP</option><option value="Udp">UDP</option></select></label>
          <label>Port<input type="number" value={r.frontendPort} onChange={(e) => set({ ...r, frontendPort: Number(e.target.value) })} required /></label>
          <label>Backend port<input type="number" value={r.backendPort} onChange={(e) => set({ ...r, backendPort: Number(e.target.value) })} required /></label>
        </>
      )}
    </>
  );
}

function RuleForm({ lb, onSave, onCancel }: { lb: LoadBalancer; onSave: (r: LbRule) => void; onCancel: () => void }) {
  const [r, setR] = useState<LbRule>({ name: "rule-new", frontend: lb.frontends[0]?.name ?? "", backendPool: lb.backendPools[0]?.name ?? "", probe: lb.probes[0]?.name ?? "", protocol: "Tcp", frontendPort: 80, backendPort: 80 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(r); }}>
      <h3>Add load balancing rule</h3>
      <div className="form-grid">
        <RuleFields r={r} set={setR}>
          <label>Frontend IP address<select value={r.frontend} onChange={(e) => setR({ ...r, frontend: e.target.value })}>{lb.frontends.map((f) => <option key={f.name} value={f.name}>{f.name} ({f.privateIp})</option>)}</select></label>
          <label>Backend pool<select value={r.backendPool} onChange={(e) => setR({ ...r, backendPool: e.target.value })}>{lb.backendPools.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
          <label>Health probe<select value={r.probe} onChange={(e) => setR({ ...r, probe: e.target.value })}>{lb.probes.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
        </RuleFields>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

/** One-page version of the portal's create wizard: frontend, a backend pool, a probe and a rule. */
export function CreateLoadBalancer({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const subnets = t.vnets.flatMap((v) => v.subnets.filter((s) => SPECIAL_SUBNETS[s.name] === undefined).map((s) => ({ id: s.id, label: `${v.name} / ${s.name} (${s.prefix})` })));
  const [name, setName] = useState("lb-internal");
  const [subnetId, setSubnetId] = useState(subnets[0]?.id ?? "");
  const [ip, setIp] = useState("");
  const [vmIds, setVmIds] = useState<string[]>([]);
  const [probe, setProbe] = useState<LbProbe>({ name: "probe-80", protocol: "Tcp", port: 80 });
  const [rule, setRule] = useState<LbRule>({ name: "rule-80", frontend: "fe-1", backendPool: "pool-1", probe: "probe-80", protocol: "Tcp", frontendPort: 80, backendPort: 80 });
  if (!subnets.length) return <div className="panel"><p>Create a virtual network with a subnet first.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const vms = candidateVms(t, { frontends: [{ subnetId }] });
  return (
    <CreatePanel title="Create load balancer (Standard, internal)" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.loadBalancers ??= []).push({
        id: newId("lb"), name: name.trim(),
        frontends: [{ name: "fe-1", subnetId, privateIp: ip.trim() || undefined }],
        backendPools: [{ name: "pool-1", vmIds: vmIds.filter((v) => vms.some((x) => x.id === v)) }],
        probes: [probe],
        rules: [{ ...rule, frontend: "fe-1", backendPool: "pool-1", probe: probe.name }],
      });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Frontend virtual network / subnet<select value={subnetId} onChange={(e) => { setSubnetId(e.target.value); setVmIds([]); }}>{subnets.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
      <label>Frontend private IP (empty = Dynamic)<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} /></label>
      <fieldset className="plain lb-pool"><legend>Backend pool pool-1 (VMs in the same virtual network)</legend>
        {vms.length ? vms.map((v) => <label key={v.id} className="inline-check"><input type="checkbox" checked={vmIds.includes(v.id)} onChange={(e) => setVmIds(e.target.checked ? [...vmIds, v.id] : vmIds.filter((x) => x !== v.id))} /> {v.name} ({v.privateIp})</label>) : <span className="hint">No VMs in this virtual network yet.</span>}
      </fieldset>
      <ProbeFields p={probe} set={setProbe} />
      <RuleFields r={rule} set={setRule} />
      <p className="hint">Standard SKU, internal frontend. Public frontends, inbound NAT rules, outbound rules and floating IP aren't simulated yet.</p>
    </CreatePanel>
  );
}
