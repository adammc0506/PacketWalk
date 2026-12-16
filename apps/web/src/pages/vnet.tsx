import { peeringState, type Topology } from "@packetwalk/engine";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, Empty, Essentials, Status, Toggle } from "../ui";
import { useState } from "react";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "subnets", label: "Subnets", group: "Settings" },
  { key: "peerings", label: "Peerings", group: "Settings" },
  { key: "devices", label: "Connected devices", group: "Settings" },
];

export function VnetPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update } = useStore();
  const vnet = t.vnets.find((v) => v.id === id);
  if (!vnet) return <Empty>Virtual network not found.</Empty>;
  const base = ["vnets", id];
  const crumbs = [{ label: "Virtual networks", to: href("vnets") }, { label: vnet.name }];
  const links = t.peerings.filter((p) => p.localVnetId === id);
  const vms = t.vms.filter((m) => vnet.subnets.some((s) => s.id === m.subnetId));

  return (
    <Blade crumbs={crumbs} title={vnet.name} type="Virtual network" icon="i-vnet" menu={MENU} active={tab} base={base}>
      {tab === "overview" && (
        <Essentials rows={[
          ["Address space", vnet.addressSpaces.join(", ")],
          ["Subnets", vnet.subnets.length],
          ["Peerings", links.length],
          ["Connected devices", vms.length],
          ["Provisioning state", <Status value="Succeeded" />],
        ]} />
      )}
      {tab === "subnets" && <Subnets t={t} vnetId={id} update={update} />}
      {tab === "peerings" && (
        <>
          <p className="hint">Each peering has a link on both sides. Traffic only flows when both links exist (Connected).</p>
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Name</th><th>Remote virtual network</th><th>Peering status</th><th>Allow forwarded traffic</th></tr></thead>
              <tbody>
                {links.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td><a href={href("vnets", p.remoteVnetId)}>{t.vnets.find((v) => v.id === p.remoteVnetId)?.name}</a></td>
                    <td><Status value={peeringState(t, p.localVnetId, p.remoteVnetId) === "Connected" ? "Connected" : "Initiated"} /></td>
                    <td>
                      <Toggle label="" ariaLabel={`Allow forwarded traffic on ${p.name}`} checked={!!p.allowForwardedTraffic} onChange={(v) => update((d) => { d.peerings.find((x) => x.id === p.id)!.allowForwardedTraffic = v; })} />
                    </td>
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
              {vms.map((m) => (
                <tr key={m.id}>
                  <td><a href={href("vms", m.id)}>{m.name}</a></td>
                  <td>Network interface</td>
                  <td className="mono">{m.privateIp}</td>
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

function Subnets({ t, vnetId, update }: { t: Topology; vnetId: string; update: (e: (d: Topology) => void) => void }) {
  const vnet = t.vnets.find((v) => v.id === vnetId)!;
  const [adding, setAdding] = useState(false);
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
        <form className="panel" onSubmit={(e) => { e.preventDefault(); update((d) => { d.vnets.find((v) => v.id === vnetId)!.subnets.push({ id: newId("snet"), name, prefix }); }); setAdding(false); }}>
          <h3>Add subnet</h3>
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label>Subnet address range<input className="mono" placeholder="10.0.2.0/24" value={prefix} onChange={(e) => setPrefix(e.target.value)} required pattern="\d+\.\d+\.\d+\.\d+/\d+" /></label>
          <div className="actions"><button className="cmd primary" type="submit">Save</button><button className="cmd" type="button" onClick={() => setAdding(false)}>Cancel</button></div>
        </form>
      )}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>IPv4</th><th>Network security group</th><th>Route table</th></tr></thead>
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
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
