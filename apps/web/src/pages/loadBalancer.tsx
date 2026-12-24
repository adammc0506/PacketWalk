import { findSubnet, frontendIp, inboundNatRulesOf, isPoolNatRule, natPortMappings, type LbInboundNatRule, outboundRulesOf, snatPortsPerInstance, type LbOutboundRule, placementLike, isHaPorts, isPublicLb, nextPublicIp, poolHealth, SPECIAL_SUBNETS, usedPublicIps, type LbProbe, type LbProbeProtocol, type LbRule, type LoadBalancer, type Topology } from "@packetwalk/engine";
import { useState, type ReactNode } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "frontend", label: "Frontend IP configuration", group: "Settings" },
  { key: "backendpools", label: "Backend pools", group: "Settings" },
  { key: "probes", label: "Health probes", group: "Settings" },
  { key: "rules", label: "Load balancing rules", group: "Settings" },
  { key: "inboundnat", label: "Inbound NAT rules", group: "Settings" },
  { key: "outbound", label: "Outbound rules", group: "Settings" },
];

const ruleText = (r: LbRule) => (isHaPorts(r) ? "HA ports (all TCP/UDP)" : `${r.protocol.toUpperCase()} ${r.frontendPort} → ${r.backendPort}`);

/**
 * VMs that can join a pool: those in the load balancer's virtual network (Learn components). An
 * internal load balancer's is its frontend's; a public one's is that of the VMs already in its pools.
 */
function candidateVms(t: Topology, lb: Pick<LoadBalancer, "frontends" | "backendPools">) {
  const sub = lb.frontends.find((f) => f.subnetId)?.subnetId;
  const firstVm = lb.backendPools.flatMap((p) => p.vmIds).map((id) => t.vms.find((v) => v.id === id)).find((v) => v);
  const vnet = sub ? findSubnet(t, sub)?.vnet : firstVm ? findSubnet(t, firstVm.subnetId)?.vnet : undefined;
  if (!vnet) return isPublicLb(lb as LoadBalancer) ? t.vms : [];
  return t.vms.filter((v) => findSubnet(t, v.subnetId)?.vnet.id === vnet.id);
}

/** The load balancer's virtual network: its frontend subnet's, or (public) its backends'. */
function lbVnet(t: Topology, lb: LoadBalancer) {
  const sub = lb.frontends.find((f) => f.subnetId)?.subnetId;
  if (sub) return findSubnet(t, sub)?.vnet;
  const vm = lb.backendPools.flatMap((p) => p.vmIds).map((id) => t.vms.find((v) => v.id === id)).find((v) => v);
  return vm ? findSubnet(t, vm.subnetId)?.vnet : undefined;
}

export function LoadBalancerPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const lb = (t.loadBalancers ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState<"probe" | "rule" | "outbound" | "nat" | null>(null);
  if (!lb) return <NotFound>Load balancer not found.</NotFound>;
  const edit = (fn: (x: LoadBalancer) => void) => {
    const errs = tryUpdate((d) => fn(d.loadBalancers!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const fe = lb.frontends[0];
  const pub = isPublicLb(lb);
  const vnet = lbVnet(t, lb);
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;

  return (
    <Blade crumbs={[{ label: "Load balancers", to: href("loadbalancers") }, { label: lb.name }]} title={lb.name} type="Load balancer" icon="i-lb" menu={MENU} active={tab} base={["loadbalancers", id]}
      commands={<DeleteCmd what={lb.name} back={href("loadbalancers")} blocker={() => null} onDelete={() => update((d) => { d.loadBalancers = (d.loadBalancers ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["SKU", "Standard"],
            ["Type", pub ? "Public" : "Internal"],
            ["Virtual network", vnet ? <a href={href("vnets", vnet.id)}>{vnet.name}</a> : "—"],
            [pub ? "Public IP address" : "Private IP address", <span className="mono">{lb.frontends.map(frontendIp).filter(Boolean).join(", ") || "—"}</span>],
            ["Backend pools", lb.backendPools.map((p) => `${p.name} (${p.vmIds.length})`).join(", ") || "None"],
            ["Load balancing rules", lb.rules.length],
            ["Health probes", lb.probes.length],
            ["Inbound NAT rules", inboundNatRulesOf(lb).length],
            ...(pub ? [["Outbound rules", outboundRulesOf(lb).length] as [string, ReactNode]] : []),
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          {pub ? <p className="hint">Test it with Connection troubleshoot from the <strong>Internet client</strong> to <span className="mono">{fe?.publicIp}</span> on port {lb.rules[0]?.frontendPort ?? 80}. A Standard public load balancer is closed by default: the backends need an NSG on their subnet or network interface that allows the client (for example source <span className="mono">Internet</span>), and the reply must go straight back out, not through a firewall. Ping to the frontend is answered by the load balancer itself while at least one backend is probed up. A VM can test it too (<span className="mono">curl http://{fe?.publicIp}/</span>): it goes out through its own outbound method and comes back in, so the backend sees that public IP (NAT gateway, outbound rule, firewall), not the VM's private address.</p>
          : <p className="hint">Test it with Connection troubleshoot or a VM's terminal against the frontend IP, for example <span className="mono">nc -zv {fe?.privateIp ?? "10.0.0.4"} {lb.rules.find((r) => !isHaPorts(r))?.frontendPort ?? 80}</span>. Load Balancer passes traffic through: the backend sees the client's IP, and its NSGs must allow the client and the AzureLoadBalancer probe source (168.63.129.16).</p>}
        </>
      )}
      {tab === "frontend" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>IP address</th><th>{pub ? "Public IP address" : "Subnet"}</th><th>Rules</th></tr></thead>
            <tbody>{lb.frontends.map((f) => {
              const l = f.subnetId ? findSubnet(t, f.subnetId) : undefined;
              return <tr key={f.name}><td>{f.name}</td><td className="mono">{frontendIp(f) ?? "—"}</td><td>{f.publicIp ? `${lb.name}-${f.name}-pip (Standard, static)` : l ? `${l.vnet.name}/${l.subnet.name}` : "(deleted)"}</td><td>{lb.rules.filter((r) => r.frontend === f.name).map((r) => r.name).join(", ") || "None"}</td></tr>;
            })}</tbody>
          </table></div>
          {pub && <p className="hint">Azure assigns the public IP address when the public IP resource is created; the lab simulates one from 203.0.113.0/24. A second frontend is useful for outbound rules, so outbound traffic leaves from an address that isn't used for inbound.</p>}
          {pub && <div className="actions"><button type="button" className="cmd" onClick={() => edit((x) => { let n = x.frontends.length + 1; while (x.frontends.some((f) => f.name === `fe-${n}`)) n++; x.frontends.push({ name: `fe-${n}`, publicIp: nextPublicIp(usedPublicIps(t)) }); })}>+ Add public frontend</button></div>}
          {fe && !pub && <FrontendIpForm key={fe.privateIp} ip={fe.privateIp ?? ""} onSave={(ip) => edit((x) => { x.frontends[0].privateIp = ip || undefined; })} />}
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
                  <thead><tr><th>Virtual machine</th><th>IP address</th>{health.map((h) => <th key={h.probe}>Health ({h.probe})</th>)}<th><span className="sr-only">Actions</span></th></tr></thead>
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
            <thead><tr><th>Name</th><th>Protocol</th><th>Port</th><th>Path</th><th>Used by</th><th><span className="sr-only">Actions</span></th></tr></thead>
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
            <thead><tr><th>Name</th><th>Frontend</th><th>Ports</th><th>Backend pool</th><th>Health probe</th>{pub && <th>Outbound SNAT</th>}<th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{lb.rules.map((r) => (
              <tr key={r.name}><td>{r.name}</td><td>{r.frontend}</td><td className="mono">{ruleText(r)}</td><td>{r.backendPool}</td><td>{r.probe}</td>
                {pub && <td>{r.disableOutboundSnat ? "Use outbound rules" : `Implicit (${r.protocol.toUpperCase()} only)`} <button type="button" className="link" onClick={() => edit((x) => { const y = x.rules.find((z) => z.name === r.name)!; y.disableOutboundSnat = !y.disableOutboundSnat || undefined; })}>{r.disableOutboundSnat ? "Use implicit" : "Disable"}</button></td>}
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.rules = x.rules.filter((y) => y.name !== r.name); })}>Delete</button></td></tr>
            ))}</tbody>
          </table></div>
          {!lb.rules.length && <Empty>No load-balancing rules: the frontend doesn't forward anything yet.</Empty>}
          {pub && <p className="hint">Outbound SNAT: a load-balancing rule that doesn't disable it also gives its backends outbound internet access from the frontend IP, for the rule's protocol only. Learn calls this the worst option; use an outbound rule (or a NAT gateway) and set the rule to "Use outbound rules".</p>}
        </>
      )}
      {tab === "inboundnat" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setAdding("nat"); setErrors([]); }}>+ Add</Cmd></div>
          {banner}
          {adding === "nat" && <NatRuleForm lb={lb} vms={candidateVms(t, lb)} onCancel={() => setAdding(null)} onSave={(n) => { if (!edit((x) => { (x.inboundNatRules ??= []).push(n); }).length) setAdding(null); }} />}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Type</th><th>Frontend</th><th>Protocol</th><th>Frontend port</th><th>Target</th><th>Backend port</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{inboundNatRulesOf(lb).map((n) => {
              const vm = n.vmId ? t.vms.find((v) => v.id === n.vmId) : undefined;
              return (
                <tr key={n.name}><td>{n.name}</td><td>{isPoolNatRule(n) ? "Backend pool" : "Azure virtual machine"}</td><td>{n.frontend} <span className="mono">({frontendIp(lb.frontends.find((f) => f.name === n.frontend) ?? { name: "" }) ?? "missing"})</span></td><td>{n.protocol.toUpperCase()}</td>
                  <td className="mono">{isPoolNatRule(n) ? `${n.frontendPortRangeStart}-${n.frontendPortRangeEnd}` : n.frontendPort}</td>
                  <td>{isPoolNatRule(n) ? n.backendPool : vm ? <a href={href("vms", vm.id)}>{vm.name}</a> : "(deleted)"}</td><td className="mono">{n.backendPort}</td>
                  <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.inboundNatRules = inboundNatRulesOf(x).filter((y) => y.name !== n.name); if (!x.inboundNatRules.length) delete x.inboundNatRules; })}>Delete</button></td></tr>
              );
            })}</tbody>
          </table></div>
          {!inboundNatRulesOf(lb).length && <Empty>No inbound NAT rules.</Empty>}
          {inboundNatRulesOf(lb).some(isPoolNatRule) && (
            <div className="panel">
              <h2>Port mapping</h2>
              <div className="grid-wrap"><table className="grid">
                <thead><tr><th>Rule</th><th>Virtual machine</th><th>Frontend</th><th>Backend</th></tr></thead>
                <tbody>{inboundNatRulesOf(lb).filter(isPoolNatRule).flatMap((n) => natPortMappings(t, lb, n).map((m) => (
                  <tr key={`${n.name}-${m.vm.id}`}><td>{n.name}</td><td>{m.vm.name}</td><td className="mono">{frontendIp(lb.frontends.find((f) => f.name === n.frontend) ?? { name: "" })}:{m.frontendPort}</td><td className="mono">{m.vm.privateIp}:{m.backendPort}</td></tr>
                )))}</tbody>
              </table></div>
            </div>
          )}
          <p className="hint">An inbound NAT rule forwards one frontend port to one VM, for example SSH or RDP to a single machine. A backend pool rule gives each VM in the pool its own port from a range (in pool order here; a new VM needs a free port in the range). No health probe is used. The backend sees the client's IP, so its NSG must allow it{pub ? ", and a public load balancer is closed until an NSG does" : ""}. Try it with {pub ? <>Connection troubleshoot from the <strong>Internet client</strong> to <span className="mono">{fe?.publicIp}</span> on the frontend port</> : <><span className="mono">nc -zv {fe?.privateIp ?? "10.0.0.4"} &lt;frontend port&gt;</span> from another VM</>}.</p>
        </>
      )}
      {tab === "outbound" && (
        <>
          {pub && <div className="commandbar"><Cmd onClick={() => { setAdding("outbound"); setErrors([]); }}>+ Add</Cmd></div>}
          {banner}
          {!pub && <Empty>Outbound rules are only available on a public load balancer. Give an internal load balancer's backends outbound access with a NAT gateway on their subnet.</Empty>}
          {pub && adding === "outbound" && <OutboundForm lb={lb} onCancel={() => setAdding(null)} onSave={(o) => { if (!edit((x) => { (x.outboundRules ??= []).push(o); }).length) setAdding(null); }} />}
          {pub && <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Frontend IP addresses</th><th>Backend pool</th><th>Protocol</th><th>SNAT ports per instance</th><th>Idle timeout</th><th>TCP reset</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{outboundRulesOf(lb).map((o) => (
              <tr key={o.name}><td>{o.name}</td><td className="mono">{o.frontends.map((n) => `${n} (${lb.frontends.find((f) => f.name === n)?.publicIp ?? "missing"})`).join(", ")}</td><td>{o.backendPool}</td><td>{o.protocol === "All" ? "All" : o.protocol.toUpperCase()}</td>
                <td>{snatPortsPerInstance(lb, o)}{o.allocatedOutboundPorts ? "" : " (default)"}</td><td>{o.idleTimeoutMinutes ?? 4} min</td><td>{o.enableTcpReset ? "Enabled" : "Disabled"}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.outboundRules = outboundRulesOf(x).filter((y) => y.name !== o.name); if (!x.outboundRules.length) delete x.outboundRules; })}>Delete</button></td></tr>
            ))}</tbody>
          </table></div>}
          {pub && !outboundRulesOf(lb).length && <Empty>No outbound rules.</Empty>}
          {pub && <p className="hint">An outbound rule SNATs every VM in the backend pool to the frontend's public IP (TCP and UDP only: Load Balancer doesn't support ICMP for outbound NAT). A NAT gateway on the subnet takes precedence. A frontend used by an outbound rule can't also give implicit outbound SNAT, so set load-balancing rules on that frontend to "Use outbound rules". Try it with <span className="mono">curl ifconfig.me</span> from a backend VM.</p>}
        </>
      )}
    </Blade>
  );
}

function OutboundForm({ lb, onSave, onCancel }: { lb: LoadBalancer; onSave: (o: LbOutboundRule) => void; onCancel: () => void }) {
  const unused = lb.frontends.filter((f) => !lb.rules.some((r) => r.frontend === f.name));
  const [o, setO] = useState<LbOutboundRule>({ name: "outbound-rule", frontends: [(unused[0] ?? lb.frontends[0])?.name ?? ""], backendPool: lb.backendPools[0]?.name ?? "", protocol: "All", allocatedOutboundPorts: 0, idleTimeoutMinutes: 4 });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ ...o, allocatedOutboundPorts: o.allocatedOutboundPorts || undefined, enableTcpReset: o.enableTcpReset || undefined }); }}>
      <h3>Add outbound rule</h3>
      <div className="form-grid">
        <label>Name<input value={o.name} onChange={(e) => setO({ ...o, name: e.target.value })} required /></label>
        <fieldset className="plain"><legend>Frontend IP addresses</legend>
          {lb.frontends.map((f) => <label key={f.name} className="inline-check"><input type="checkbox" checked={o.frontends.includes(f.name)} onChange={(e) => setO({ ...o, frontends: e.target.checked ? [...o.frontends, f.name] : o.frontends.filter((x) => x !== f.name) })} /> {f.name} ({f.publicIp})</label>)}
        </fieldset>
        <label>Backend pool<select value={o.backendPool} onChange={(e) => setO({ ...o, backendPool: e.target.value })}>{lb.backendPools.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
        <label>Protocol<select value={o.protocol} onChange={(e) => setO({ ...o, protocol: e.target.value as LbOutboundRule["protocol"] })}><option value="All">All</option><option value="Tcp">TCP</option><option value="Udp">UDP</option></select></label>
        <label>Ports per instance (0 = default allocation)<input type="number" step={8} min={0} value={o.allocatedOutboundPorts ?? 0} onChange={(e) => setO({ ...o, allocatedOutboundPorts: Number(e.target.value) })} /></label>
        <label>Idle timeout (minutes)<input type="number" min={4} max={120} value={o.idleTimeoutMinutes ?? 4} onChange={(e) => setO({ ...o, idleTimeoutMinutes: Number(e.target.value) })} /></label>
        <label className="inline-check"><input type="checkbox" checked={!!o.enableTcpReset} onChange={(e) => setO({ ...o, enableTcpReset: e.target.checked })} /> TCP reset on idle timeout</label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function NatRuleForm({ lb, vms, onSave, onCancel }: { lb: LoadBalancer; vms: { id: string; name: string; privateIp?: string }[]; onSave: (n: LbInboundNatRule) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<"vm" | "pool">("vm");
  const [n, setN] = useState<LbInboundNatRule>({ name: "nat-ssh", frontend: lb.frontends[0]?.name ?? "", protocol: "Tcp", backendPort: 22, vmId: vms[0]?.id, frontendPort: 2201, backendPool: lb.backendPools[0]?.name, frontendPortRangeStart: 5000, frontendPortRangeEnd: 5009 });
  const submit = () => {
    const base = { name: n.name.trim(), frontend: n.frontend, protocol: n.protocol, backendPort: n.backendPort };
    onSave(kind === "vm" ? { ...base, vmId: n.vmId, frontendPort: n.frontendPort } : { ...base, backendPool: n.backendPool, frontendPortRangeStart: n.frontendPortRangeStart, frontendPortRangeEnd: n.frontendPortRangeEnd });
  };
  const num = (v: string) => (v === "" ? undefined : Number(v));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h3>Add inbound NAT rule</h3>
      <div className="form-grid">
        <label>Name<input value={n.name} onChange={(e) => setN({ ...n, name: e.target.value })} required /></label>
        <label>Type<select value={kind} onChange={(e) => setKind(e.target.value as "vm" | "pool")}><option value="vm">Azure virtual machine</option><option value="pool">Backend pool</option></select></label>
        <label>Frontend IP address<select value={n.frontend} onChange={(e) => setN({ ...n, frontend: e.target.value })}>{lb.frontends.map((f) => <option key={f.name} value={f.name}>{f.name} ({frontendIp(f)})</option>)}</select></label>
        <label>Protocol<select value={n.protocol} onChange={(e) => setN({ ...n, protocol: e.target.value as "Tcp" | "Udp" })}><option value="Tcp">TCP</option><option value="Udp">UDP</option></select></label>
        {kind === "vm" ? (
          <>
            <label>Target virtual machine<select value={n.vmId ?? ""} onChange={(e) => setN({ ...n, vmId: e.target.value })}>{vms.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.privateIp ?? "no IP"})</option>)}</select></label>
            <label>Frontend port<input type="number" min={1} max={65534} value={n.frontendPort ?? ""} onChange={(e) => setN({ ...n, frontendPort: num(e.target.value) })} required /></label>
          </>
        ) : (
          <>
            <label>Target backend pool<select value={n.backendPool ?? ""} onChange={(e) => setN({ ...n, backendPool: e.target.value })}>{lb.backendPools.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
            <label>Frontend port range start<input type="number" min={1} max={65534} value={n.frontendPortRangeStart ?? ""} onChange={(e) => setN({ ...n, frontendPortRangeStart: num(e.target.value) })} required /></label>
            <label>Maximum number of machines in the backend pool<input type="number" min={1} value={(n.frontendPortRangeEnd ?? 0) - (n.frontendPortRangeStart ?? 0) + 1} onChange={(e) => setN({ ...n, frontendPortRangeEnd: (n.frontendPortRangeStart ?? 0) + Math.max(Number(e.target.value), 1) - 1 })} required /></label>
          </>
        )}
        <label>Backend port<input type="number" min={1} max={65535} value={n.backendPort} onChange={(e) => setN({ ...n, backendPort: Number(e.target.value) })} required /></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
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

function RuleFields({ r, set, children, noHa }: { r: LbRule; set: (r: LbRule) => void; children?: ReactNode; noHa?: boolean }) {
  const ha = r.protocol === "All";
  return (
    <>
      <label>Rule name<input value={r.name} onChange={(e) => set({ ...r, name: e.target.value })} required /></label>
      {children}
      {!noHa && <label className="inline-check"><input type="checkbox" checked={ha} onChange={(e) => set(e.target.checked ? { ...r, protocol: "All", frontendPort: 0, backendPort: 0 } : { ...r, protocol: "Tcp", frontendPort: 80, backendPort: 80 })} /> High availability ports</label>}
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
  const [r, setR] = useState<LbRule>({ name: "rule-new", frontend: lb.frontends[0]?.name ?? "", backendPool: lb.backendPools[0]?.name ?? "", probe: lb.probes[0]?.name ?? "", protocol: "Tcp", frontendPort: 80, backendPort: 80, ...(isPublicLb(lb) ? { disableOutboundSnat: true } : {}) });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(r); }}>
      <h3>Add load balancing rule</h3>
      <div className="form-grid">
        <RuleFields r={r} set={setR} noHa={isPublicLb(lb)}>
          <label>Frontend IP address<select value={r.frontend} onChange={(e) => setR({ ...r, frontend: e.target.value })}>{lb.frontends.map((f) => <option key={f.name} value={f.name}>{f.name} ({frontendIp(f)})</option>)}</select></label>
          <label>Backend pool<select value={r.backendPool} onChange={(e) => setR({ ...r, backendPool: e.target.value })}>{lb.backendPools.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
          <label>Health probe<select value={r.probe} onChange={(e) => setR({ ...r, probe: e.target.value })}>{lb.probes.map((p) => <option key={p.name}>{p.name}</option>)}</select></label>
          {isPublicLb(lb) && <label>Outbound source network address translation (SNAT)<select value={r.disableOutboundSnat ? "rules" : "implicit"} onChange={(e) => setR({ ...r, disableOutboundSnat: e.target.value === "rules" || undefined })}><option value="rules">Use outbound rules (recommended)</option><option value="implicit">Use the frontend IP for outbound (implicit, not recommended)</option></select></label>}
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
  const [type, setType] = useState<"Internal" | "Public">("Internal");
  const [subnetId, setSubnetId] = useState(subnets[0]?.id ?? "");
  const [vnetId, setVnetId] = useState(t.vnets[0]?.id ?? "");
  const [ip, setIp] = useState("");
  const [vmIds, setVmIds] = useState<string[]>([]);
  const [probe, setProbe] = useState<LbProbe>({ name: "probe-80", protocol: "Tcp", port: 80 });
  const [rule, setRule] = useState<LbRule>({ name: "rule-80", frontend: "fe-1", backendPool: "pool-1", probe: "probe-80", protocol: "Tcp", frontendPort: 80, backendPort: 80 });
  if (!subnets.length) return <div className="panel"><p>Create a virtual network with a subnet first.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  const pub = type === "Public";
  const vms = pub ? t.vms.filter((v) => findSubnet(t, v.subnetId)?.vnet.id === vnetId) : candidateVms(t, { frontends: [{ name: "fe-1", subnetId }], backendPools: [] });
  return (
    <CreatePanel title={`Create load balancer (Standard, ${pub ? "public" : "internal"})`} onClose={onClose} apply={() => tryUpdate((d) => {
      (d.loadBalancers ??= []).push({
        id: newId("lb"), name: name.trim(), ...placementLike(pub ? d.vnets.find((v) => v.id === vnetId) : d.vnets.find((v) => v.subnets.some((x) => x.id === subnetId))),
        frontends: [pub ? { name: "fe-1", publicIp: nextPublicIp(usedPublicIps(d)) } : { name: "fe-1", subnetId, privateIp: ip.trim() || undefined }],
        backendPools: [{ name: "pool-1", vmIds: vmIds.filter((v) => vms.some((x) => x.id === v)) }],
        probes: [probe],
        rules: [{ ...rule, ...(pub && rule.protocol === "All" ? { protocol: "Tcp" as const, frontendPort: 80, backendPort: 80 } : {}), frontend: "fe-1", backendPool: "pool-1", probe: probe.name, ...(pub ? { disableOutboundSnat: true } : {}) }],
      });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Type<select value={type} onChange={(e) => { const v = e.target.value as "Internal" | "Public"; setType(v); setVmIds([]); if (name === "lb-internal" || name === "lb-public") setName(v === "Public" ? "lb-public" : "lb-internal"); }}><option>Internal</option><option>Public</option></select></label>
      {pub ? (
        <>
          <label>Backend virtual network<select value={vnetId} onChange={(e) => { setVnetId(e.target.value); setVmIds([]); }}>{t.vnets.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
          <p className="hint">Frontend: a new Standard static public IP (simulated from 203.0.113.0/24).</p>
        </>
      ) : (
        <>
          <label>Frontend virtual network / subnet<select value={subnetId} onChange={(e) => { setSubnetId(e.target.value); setVmIds([]); }}>{subnets.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
          <label>Frontend private IP (empty = Dynamic)<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} /></label>
        </>
      )}
      <fieldset className="plain lb-pool"><legend>Backend pool pool-1 (VMs in the same virtual network)</legend>
        {vms.length ? vms.map((v) => <label key={v.id} className="inline-check"><input type="checkbox" checked={vmIds.includes(v.id)} onChange={(e) => setVmIds(e.target.checked ? [...vmIds, v.id] : vmIds.filter((x) => x !== v.id))} /> {v.name} ({v.privateIp})</label>) : <span className="hint">No VMs in this virtual network yet.</span>}
      </fieldset>
      <ProbeFields p={probe} set={setProbe} />
      <RuleFields r={rule} set={setRule} noHa={pub} />
      <p className="hint">{pub ? "Standard SKU, public frontend: closed to inbound traffic until an NSG on the backends allows it. Add outbound rules from the load balancer's Outbound rules page." : "Standard SKU, internal frontend."} Add inbound NAT rules (port forwarding) from the load balancer's Inbound NAT rules page. Floating IP isn't simulated yet.</p>
    </CreatePanel>
  );
}
