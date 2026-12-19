import { AZURE_DNS, effectiveRoutes, findSubnet, peeredVnets, validate, vmDnsServers, vmDnsSource, type DnsServerRole, type Topology, type Vm, outboundMethod } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, DeleteCmd, Empty, Essentials, Status, Toggle, failTitle } from "../ui";
import { Troubleshoot } from "./troubleshoot";
import { Terminal } from "./terminal";
import { RouteQuestion } from "../guide";
import { EffectiveSecurity } from "./security";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "networking", label: "Networking", group: "Networking" },
  { key: "routes", label: "Effective routes", group: "Networking" },
  { key: "security", label: "Effective security rules", group: "Networking" },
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
            ["Outbound internet", (() => { const o = outboundMethod(t, vm.subnetId); return o.nat ? <a href={href("natgateways", o.nat.id)}>{o.text}</a> : o.text; })()],
            ["DNS servers", <span><span className="mono">{vmDnsServers(t, vm).join(", ")}</span> ({{ nic: "set on this NIC", vnet: `inherited from ${loc?.vnet.name ?? "the virtual network"}`, azure: "Azure-provided, inherited" }[vmDnsSource(t, vm)]})</span>],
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
          <NicDns key={`nicdns-${id}`} t={t} vm={vm} tryUpdate={tryUpdate} />
          <DnsRole key={id} vm={vm} tryUpdate={tryUpdate} />
        </div>
      )}
      {tab === "routes" && (
        <>
          <RouteQuestion vmId={vm.id} subnetId={vm.subnetId} />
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
      {tab === "security" && <EffectiveSecurity vm={vm} />}
      {tab === "troubleshoot" && <Troubleshoot fixedSource={id} />}
    </Blade>
  );
}

type TryEdit = (e: (d: import("@packetwalk/engine").Topology) => void) => string[];
const ips = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

/**
 * NIC "DNS servers" (dnsSettings.dnsServers). Learn (virtual-network-network-interface, "Change DNS
 * servers"): "Inherit from virtual network" or "Custom"; a custom setting "is assigned only to this
 * NIC and overrides any DNS setting for the virtual network the NIC is assigned to".
 */
function NicDns({ t, vm, tryUpdate }: { t: Topology; vm: Vm; tryUpdate: TryEdit }) {
  const [custom, setCustom] = useState(!!vm.nicDnsServers?.length);
  const [list, setList] = useState((vm.nicDnsServers ?? []).join("\n"));
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const vnet = findSubnet(t, vm.subnetId)?.vnet;
  const reach = new Set(vnet ? [vnet.id, ...peeredVnets(t, vnet.id).map((v) => v.id)] : []);
  const servers = t.vms.filter((m) => m.dnsServer && m.privateIp && m.id !== vm.id);
  const warnings = validate(t).filter((i) => i.severity === "warning" && i.resource === vm.name && /NIC DNS server/.test(i.message));
  const save = () => {
    const list2 = custom ? ips(list) : [];
    if (custom && !list2.length) { setErrors(["Add at least one DNS server IP address, or choose Inherit from virtual network."]); return; }
    const errs = tryUpdate((d) => { const x = d.vms.find((v) => v.id === vm.id)!; if (list2.length) x.nicDnsServers = list2; else delete x.nicDnsServers; });
    setErrors(errs);
    setSaved(!errs.length);
  };
  const inherited = vnet?.dnsServers?.length ? `${vnet.name}'s custom DNS servers (${vnet.dnsServers.join(", ")})` : `${vnet?.name ?? "the virtual network"}'s setting: Azure-provided DNS (${AZURE_DNS})`;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h3>DNS servers (network interface)</h3>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {saved && !errors.length && <div className="banner ok" role="status">Saved. In Azure the VM picks this up from DHCP (ipconfig /renew or a restart); here it applies straight away.</div>}
      <fieldset className="plain">
        <legend className="sr-only">NIC DNS servers</legend>
        <label className="inline-check"><input type="radio" name={`nic-dns-${vm.id}`} checked={!custom} onChange={() => { setCustom(false); setSaved(false); }} /> Inherit from virtual network</label>
        <label className="inline-check"><input type="radio" name={`nic-dns-${vm.id}`} checked={custom} onChange={() => { setCustom(true); setSaved(false); }} /> Custom</label>
      </fieldset>
      {!custom && <p className="hint">Uses {inherited}. {vnet && <a href={href("vnets", vnet.id, "dns")}>Change it on the virtual network</a>}</p>}
      {custom && (
        <>
          <label>DNS server IP addresses (one per line, tried in order)
            <textarea className="mono" rows={3} value={list} placeholder="10.0.1.10" onChange={(e) => { setList(e.target.value); setSaved(false); }} />
          </label>
          {servers.length > 0 && (
            <p className="hint">DNS servers in this lab: {servers.map((m, i) => {
              const where = findSubnet(t, m.subnetId)?.vnet;
              return <span key={m.id}>{i > 0 && ", "}<a href={href("vms", m.id, "networking")}>{m.name}</a> <span className="mono">{m.privateIp}</span>{where && !reach.has(where.id) ? " (not reachable from here)" : ""}</span>;
            })}. You can also add <span className="mono">{AZURE_DNS}</span>.</p>
          )}
        </>
      )}
      <p className="hint">A custom setting here applies only to this VM and overrides the virtual network's DNS servers. Other VMs in {vnet?.name ?? "the network"} keep the virtual network's setting.</p>
      {warnings.map((w) => <div key={w.message} className="banner bad" role="note">{w.message}</div>)}
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}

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
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {saved && <div className="banner ok" role="status">Saved.</div>}
      <label className="inline-check"><input type="checkbox" checked={on} onChange={(e) => { setOn(e.target.checked); dirty(); }} /> This machine runs a DNS server</label>
      <p className="hint">Point a virtual network's DNS servers at {vm.privateIp ?? "this VM's IP"} to use it. It answers on UDP/TCP 53. That's ordinary VM traffic: NSGs (on the clients and on this VM) and route tables apply, so allow UDP 53 in from its clients. Its own forwards to 168.63.129.16 skip NSGs unless a rule targets the AzurePlatformDNS tag.</p>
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
