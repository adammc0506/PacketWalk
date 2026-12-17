import { peeringState, type PrivateEndpointNetworkPolicies, type Topology } from "@packetwalk/engine";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, Toggle } from "../ui";
import { useState } from "react";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "subnets", label: "Subnets", group: "Settings" },
  { key: "peerings", label: "Peerings", group: "Settings" },
  { key: "devices", label: "Connected devices", group: "Settings" },
];

export function VnetPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const vnet = t.vnets.find((v) => v.id === id);
  const [peering, setPeering] = useState(false);
  if (!vnet) return <Empty>Virtual network not found.</Empty>;
  const base = ["vnets", id];
  const crumbs = [{ label: "Virtual networks", to: href("vnets") }, { label: vnet.name }];
  const links = t.peerings.filter((p) => p.localVnetId === id);
  const vms = t.vms.filter((m) => vnet.subnets.some((s) => s.id === m.subnetId));
  const pes = (t.privateEndpoints ?? []).filter((p) => vnet.subnets.some((s) => s.id === p.subnetId));
  const devices = [
    ...vms.map((m) => ({ id: m.id, name: m.name, to: href("vms", m.id), type: "Network interface", ip: m.privateIp, subnetId: m.subnetId })),
    ...pes.map((p) => ({ id: p.id, name: `${p.name}.nic`, to: href("privateendpoints", p.id), type: "Private endpoint", ip: p.privateIp, subnetId: p.subnetId })),
  ];

  return (
    <Blade crumbs={crumbs} title={vnet.name} type="Virtual network" icon="i-vnet" menu={MENU} active={tab} base={base}
      commands={<DeleteCmd what={`${vnet.name} and its peerings`} back={href("vnets")}
        blocker={() => (devices.length ? `${vnet.name} has ${devices.length} connected device(s). Delete or move them first: Azure won't delete a virtual network with subnets in use.` : null)}
        onDelete={() => update((d) => {
          d.vnets = d.vnets.filter((v) => v.id !== id);
          // Peerings on both sides go too (Azure leaves the remote side Disconnected; here it's removed to keep the lab tidy).
          d.peerings = d.peerings.filter((p) => p.localVnetId !== id && p.remoteVnetId !== id);
          // Its private DNS zone links go with it.
          for (const z of d.privateDnsZones ?? []) z.links = z.links.filter((l) => l.vnetId !== id);
        })} />}>
      {tab === "overview" && (
        <Essentials rows={[
          ["Address space", vnet.addressSpaces.join(", ")],
          ["Subnets", vnet.subnets.length],
          ["Peerings", links.length],
          ["Connected devices", devices.length],
          ["Provisioning state", <Status value="Succeeded" />],
        ]} />
      )}
      {tab === "subnets" && <Subnets t={t} vnetId={id} update={update} tryUpdate={tryUpdate} />}
      {tab === "peerings" && (
        <>
          <div className="commandbar"><Cmd onClick={() => setPeering(true)}>+ Add</Cmd></div>
          {peering && <AddPeering t={t} vnetId={id} tryUpdate={tryUpdate} onClose={() => setPeering(false)} />}
          <p className="hint">Each peering has a link on both sides. Traffic only flows when both links exist (Connected).</p>
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Name</th><th>Remote virtual network</th><th>Peering status</th><th>Allow forwarded traffic</th><th /></tr></thead>
              <tbody>
                {links.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td><a href={href("vnets", p.remoteVnetId)}>{t.vnets.find((v) => v.id === p.remoteVnetId)?.name}</a></td>
                    <td><Status value={peeringState(t, p.localVnetId, p.remoteVnetId) === "Connected" ? "Connected" : "Initiated"} /></td>
                    <td>
                      <Toggle label="" ariaLabel={`Allow forwarded traffic on ${p.name}`} checked={!!p.allowForwardedTraffic} onChange={(v) => update((d) => { d.peerings.find((x) => x.id === p.id)!.allowForwardedTraffic = v; })} />
                    </td>
                    <td><button type="button" className="link" onClick={() => { if (confirm(`Delete peering ${p.name}? The other side stays and shows as Initiated until you delete or re-create this one.`)) update((d) => { d.peerings = d.peerings.filter((x) => x.id !== p.id); }); }}>Delete</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {links.length === 0 && <Empty>No peerings.</Empty>}
        </>
      )}
      {tab === "devices" && (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Device</th><th>Type</th><th>IP address</th><th>Subnet</th></tr></thead>
            <tbody>
              {devices.map((m) => (
                <tr key={m.id}>
                  <td><a href={m.to}>{m.name}</a></td>
                  <td>{m.type}</td>
                  <td className="mono">{m.ip}</td>
                  <td>{vnet.subnets.find((s) => s.id === m.subnetId)?.name}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Blade>
  );
}

type Edit = (e: (d: Topology) => void) => void;
type TryEdit = (e: (d: Topology) => void) => string[];

function Subnets({ t, vnetId, update, tryUpdate }: { t: Topology; vnetId: string; update: Edit; tryUpdate: TryEdit }) {
  const vnet = t.vnets.find((v) => v.id === vnetId)!;
  const [adding, setAdding] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [name, setName] = useState("snet-new");
  const [prefix, setPrefix] = useState("");
  const setSubnet = (sid: string, field: "nsgId" | "routeTableId", value: string) =>
    update((d) => {
      const s = d.vnets.find((v) => v.id === vnetId)!.subnets.find((x) => x.id === sid)!;
      s[field] = value || undefined;
    });
  return (
    <>
      <div className="commandbar">
        <Cmd onClick={() => setAdding(true)}>+ Subnet</Cmd>
      </div>
      {adding && (
        <form className="panel" onSubmit={(e) => {
          e.preventDefault();
          const errs = tryUpdate((d) => { d.vnets.find((v) => v.id === vnetId)!.subnets.push({ id: newId("snet"), name: name.trim(), prefix: prefix.trim() }); });
          setErrors(errs);
          if (!errs.length) setAdding(false);
        }}>
          <h3>Add subnet</h3>
          {errors.length > 0 && <div className="banner bad" role="alert"><strong>Validation failed.</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
          <p className="hint">Special names: AzureFirewallSubnet (/26 or larger), GatewaySubnet, AzureBastionSubnet (/26), RouteServerSubnet (/27).</p>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label>Subnet address range<input className="mono" placeholder="10.0.2.0/24" value={prefix} onChange={(e) => setPrefix(e.target.value)} required  /></label>
          <div className="actions"><button className="cmd primary" type="submit">Save</button><button className="cmd" type="button" onClick={() => setAdding(false)}>Cancel</button></div>
        </form>
      )}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>IPv4</th><th>Network security group</th><th>Route table</th><th>Private endpoint network policies</th><th /></tr></thead>
          <tbody>
            {vnet.subnets.map((s) => (
              <tr key={s.id}>
                <td>{s.name}</td>
                <td className="mono">{s.prefix}</td>
                <td>
                  <select aria-label={`NSG for ${s.name}`} value={s.nsgId ?? ""} onChange={(e) => setSubnet(s.id, "nsgId", e.target.value)}>
                    <option value="">None</option>
                    {t.nsgs.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
                  </select>
                </td>
                <td>
                  <select aria-label={`Route table for ${s.name}`} value={s.routeTableId ?? ""} onChange={(e) => setSubnet(s.id, "routeTableId", e.target.value)}>
                    <option value="">None</option>
                    {t.routeTables.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                  </select>
                </td>
                <td>
                  <select aria-label={`Private endpoint network policies for ${s.name}`} value={s.privateEndpointNetworkPolicies ?? "Disabled"}
                    onChange={(e) => update((d) => { const x = d.vnets.find((v) => v.id === vnetId)!.subnets.find((y) => y.id === s.id)!; x.privateEndpointNetworkPolicies = e.target.value === "Disabled" ? undefined : e.target.value as PrivateEndpointNetworkPolicies; })}>
                    <option value="Disabled">Disabled</option>
                    <option value="NetworkSecurityGroupEnabled">Network security groups</option>
                    <option value="RouteTableEnabled">Route tables</option>
                    <option value="Enabled">Both</option>
                  </select>
                </td>
                <td><button type="button" className="link" onClick={() => {
                  const inUse = t.vms.filter((m) => m.subnetId === s.id).length + (t.privateEndpoints ?? []).filter((p) => p.subnetId === s.id).length;
                  if (inUse) { alert(`${s.name} has ${inUse} network interface(s) in it. Azure won't delete a subnet that's in use.`); return; }
                  if (confirm(`Delete subnet ${s.name}?`)) update((d) => { const v = d.vnets.find((x) => x.id === vnetId)!; v.subnets = v.subnets.filter((x) => x.id !== s.id); });
                }}>Delete</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AddPeering({ t, vnetId, tryUpdate, onClose }: { t: Topology; vnetId: string; tryUpdate: TryEdit; onClose: () => void }) {
  const local = t.vnets.find((v) => v.id === vnetId)!;
  const candidates = t.vnets.filter((v) => v.id !== vnetId && !t.peerings.some((p) => p.localVnetId === vnetId && p.remoteVnetId === v.id));
  const [remoteId, setRemoteId] = useState(candidates[0]?.id ?? "");
  const remote = t.vnets.find((v) => v.id === remoteId);
  const short = (n: string) => n.replace(/^vnet-/, "");
  const [fwdLocal, setFwdLocal] = useState(false);
  const [fwdRemote, setFwdRemote] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  if (!candidates.length) return <div className="panel"><p>{local.name} is already peered with every other virtual network.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => {
      e.preventDefault();
      if (!remote) return;
      const errs = tryUpdate((d) => {
        d.peerings.push({ id: newId("peer"), name: `${short(local.name)}-to-${short(remote.name)}`, localVnetId: local.id, remoteVnetId: remote.id, allowForwardedTraffic: fwdLocal });
        d.peerings.push({ id: newId("peer"), name: `${short(remote.name)}-to-${short(local.name)}`, localVnetId: remote.id, remoteVnetId: local.id, allowForwardedTraffic: fwdRemote });
      });
      setErrors(errs);
      if (!errs.length) onClose();
    }}>
      <h3>Add peering</h3>
      <p className="hint">Creates both links, like the portal does. Peering isn't transitive and the address spaces mustn't overlap.</p>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>Validation failed.</strong> Nothing was created.<ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      <label>Remote virtual network
        <select value={remoteId} onChange={(e) => setRemoteId(e.target.value)}>{candidates.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.addressSpaces.join(", ")})</option>)}</select>
      </label>
      <Toggle label={`Allow forwarded traffic into ${local.name}`} checked={fwdLocal} onChange={setFwdLocal} />
      <Toggle label={`Allow forwarded traffic into ${remote?.name ?? "the remote network"}`} checked={fwdRemote} onChange={setFwdRemote} />
      <div className="actions"><button className="cmd primary" type="submit">Add</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}
