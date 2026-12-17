import { AZURE_DNS, effectiveRoutes, findSubnet, type DnsServerRole, type Vm } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, DeleteCmd, Empty, Essentials, Status, Toggle } from "../ui";
import { Troubleshoot } from "./troubleshoot";
import { Terminal } from "./terminal";
import { RouteQuestion } from "../guide";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "networking", label: "Networking", group: "Networking" },
  { key: "routes", label: "Effective routes", group: "Networking" },
  { key: "terminal", label: "Terminal", group: "Help" },
  { key: "troubleshoot", label: "Connection troubleshoot", group: "Help" },
];

export function VmPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const vm = t.vms.find((v) => v.id === id);
  if (!vm) return <Empty>Virtual machine not found.</Empty>;
  const loc = findSubnet(t, vm.subnetId);
  const crumbs = [{ label: "Virtual machines", to: href("vms") }, { label: vm.name }];
  const set = (edit: (v: NonNullable<typeof vm>) => void) => update((d) => edit(d.vms.find((x) => x.id === id)!));
  const subnetNsg = t.nsgs.find((n) => n.id === loc?.subnet.nsgId);

  return (
    <Blade crumbs={crumbs} title={vm.name} type="Virtual machine (test machine)" icon="i-vm" menu={MENU} active={tab} base={["vms", id]}
      commands={<DeleteCmd what={vm.name} back={href("vms")} blocker={() => null} onDelete={() => update((d) => { d.vms = d.vms.filter((x) => x.id !== id); })} />}>
      {tab === "terminal" && <Terminal key={id} vmId={id} />}
      {tab === "overview" && (
        <Essentials rows={[
          ["Status", <Status value="Running" />],
          ["Operating system", vm.os ?? "Linux"],
          ["Virtual network/subnet", loc ? <><a href={href("vnets", loc.vnet.id)}>{loc.vnet.name}</a>/{loc.subnet.name}</> : "—"],
          ["Private IP address", <span className="mono">{vm.privateIp}</span>],
          ["Listening ports", vm.listeners?.length ? vm.listeners.map((l) => `${l.protocol} ${l.port}`).join(", ") : "None"],
          ...(vm.dnsServer ? [["DNS server role", <a href={href("vms", id, "networking")}>On</a>] as [string, JSX.Element]] : []),
        ]} />
      )}
      {tab === "networking" && (
        <div className="stack">
          <Essentials rows={[
            ["Network interface", `${vm.name}-nic`],
            ["Private IP", <span className="mono">{vm.privateIp}</span>],
            ["Subnet NSG", subnetNsg ? <a href={href("nsgs", subnetNsg.id)}>{subnetNsg.name}</a> : "None"],
          ]} />
          <div className="panel">
            <h3>Network interface settings</h3>
            <Toggle label="IP forwarding" checked={!!vm.ipForwarding} onChange={(v) => set((x) => { x.ipForwarding = v; })} />
            <p className="hint">Lets this VM forward traffic not addressed to it, so it can act as a network virtual appliance.</p>
            <label>NIC network security group
              <select value={vm.nicNsgId ?? ""} onChange={(e) => set((x) => { x.nicNsgId = e.target.value || undefined; })}>
                <option value="">None</option>
                {t.nsgs.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
              </select>
            </label>
            <label>Listening ports (comma separated TCP ports)
              <input className="mono" defaultValue={(vm.listeners ?? []).map((l) => l.port).join(",")} onBlur={(e) => set((x) => {
                x.listeners = e.target.value.split(",").map((p) => Number(p.trim())).filter((p) => p > 0 && p < 65536).map((port) => ({ protocol: "Tcp" as const, port }));
              })} />
            </label>
          </div>
          <DnsRole key={id} vm={vm} tryUpdate={tryUpdate} />
        </div>
      )}
      {tab === "routes" && (
        <>
          <RouteQuestion subnetId={vm.subnetId} />
          <p className="hint">Routes in effect for this VM's network interface. Longest prefix wins; a user route replaces a system route with the same prefix.</p>
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Source</th><th>State</th><th>Address prefixes</th><th>Next hop type</th><th>Next hop IP address</th></tr></thead>
              <tbody>
                {effectiveRoutes(t, vm.subnetId).map((r, i) => (
                  <tr key={i} className={r.state === "Invalid" ? "dim" : ""}>
                    <td>{r.source}</td><td>{r.state}</td><td className="mono">{r.prefix}</td>
                    <td>{r.nextHopType === "VNetPeering" ? "VNet peering" : r.nextHopType === "VnetLocal" ? "Virtual network" : r.nextHopType === "InterfaceEndpoint" ? "Interface endpoint" : r.nextHopType}</td>
                    <td className="mono">{r.nextHopIp ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === "troubleshoot" && <Troubleshoot fixedSource={id} />}
    </Blade>
  );
}

type TryEdit = (e: (d: import("@packetwalk/engine").Topology) => void) => string[];
const ips = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

/**
 * The DNS server role inside the guest (Windows DNS, BIND...). Learn (private-dns-privatednszone):
 * a VM DNS server needs a conditional forwarder to 168.63.129.16 for private zones, and the zones
 * must be linked to this VM's virtual network.
 */
function DnsRole({ vm, tryUpdate }: { vm: Vm; tryUpdate: TryEdit }) {
  const [on, setOn] = useState(!!vm.dnsServer);
  const [fwd, setFwd] = useState((vm.dnsServer?.forwarders ?? []).join(", "));
  const [conds, setConds] = useState((vm.dnsServer?.conditionalForwarders ?? []).map((c) => ({ domain: c.domain, servers: c.servers.join(", ") })));
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const dirty = () => setSaved(false);
  const save = () => {
    const role: DnsServerRole | undefined = on ? {
      forwarders: ips(fwd),
      conditionalForwarders: conds.filter((c) => c.domain.trim() || c.servers.trim()).map((c) => ({ domain: c.domain.trim(), servers: ips(c.servers) })),
    } : undefined;
    const errs = tryUpdate((d) => { const x = d.vms.find((v) => v.id === vm.id)!; if (role) x.dnsServer = role; else delete x.dnsServer; });
    setErrors(errs);
    setSaved(!errs.length);
  };
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h3>DNS server role (inside the VM)</h3>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>Validation failed.</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {saved && <div className="banner ok" role="status">Saved.</div>}
      <label className="inline-check"><input type="checkbox" checked={on} onChange={(e) => { setOn(e.target.checked); dirty(); }} /> This machine runs a DNS server</label>
      <p className="hint">Point a virtual network's DNS servers at {vm.privateIp ?? "this VM's IP"} to use it. It answers on UDP/TCP 53; Azure lets that traffic past NSGs once custom DNS servers are set.</p>
      {on && (
        <>
          <label>Forwarders (for everything else; leave empty to use the internet's root hints)
            <input className="mono" value={fwd} placeholder={AZURE_DNS} onChange={(e) => { setFwd(e.target.value); dirty(); }} />
          </label>
          <h4>Conditional forwarders</h4>
          <p className="hint">Names under the domain go to these servers; the most specific domain wins. For blob private endpoints, forward blob.core.windows.net (or privatelink.blob.core.windows.net) to {AZURE_DNS}.</p>
          {conds.map((c, i) => (
            <div className="fwd-row" key={i}>
              <label>Domain<input className="mono" value={c.domain} placeholder="privatelink.blob.core.windows.net" onChange={(e) => { const v = e.target.value; setConds((cs) => cs.map((x, j) => (j === i ? { ...x, domain: v } : x))); dirty(); }} /></label>
              <label>Servers<input className="mono" value={c.servers} placeholder={AZURE_DNS} onChange={(e) => { const v = e.target.value; setConds((cs) => cs.map((x, j) => (j === i ? { ...x, servers: v } : x))); dirty(); }} /></label>
              <button type="button" className="cmd" aria-label={`Remove conditional forwarder ${c.domain}`} onClick={() => { setConds((cs) => cs.filter((_, j) => j !== i)); dirty(); }}>Remove</button>
            </div>
          ))}
          <button type="button" className="cmd" onClick={() => { setConds((cs) => [...cs, { domain: "", servers: AZURE_DNS }]); dirty(); }}>+ Conditional forwarder</button>
        </>
      )}
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}
