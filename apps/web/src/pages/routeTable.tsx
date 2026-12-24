import type { NextHopType, Route } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "routes", label: "Routes", group: "Settings" },
  { key: "subnets", label: "Subnets", group: "Settings" },
];

export function RouteTablePage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const rt = t.routeTables.find((r) => r.id === id);
  const [routeErrors, setRouteErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  if (!rt) return <NotFound>Route table not found.</NotFound>;
  const crumbs = [{ label: "Route tables", to: href("routetables") }, { label: rt.name }];
  const subnets = t.vnets.flatMap((v) => v.subnets.filter((s) => s.routeTableId === id).map((s) => ({ vnet: v, subnet: s })));

  return (
    <Blade crumbs={crumbs} title={rt.name} type="Route table" icon="i-rt" menu={MENU} active={tab} base={["routetables", id]}
      commands={<DeleteCmd what={rt.name} back={href("routetables")} onDelete={() => update((d) => { d.routeTables = d.routeTables.filter((x) => x.id !== id); })}
        blocker={() => (subnets.length ? `${rt.name} is attached to ${subnets.length} subnet(s). Disassociate it first, as Azure requires.` : null)} />}>
      {tab === "overview" && (
        <Essentials rows={[
          ["Routes", rt.routes.length],
          ["Associated subnets", subnets.length ? subnets.map((s) => `${s.vnet.name}/${s.subnet.name}`).join(", ") : "None"],
          ["Propagate gateway routes", rt.disableBgpRoutePropagation ? "No" : "Yes"],
          ["Provisioning state", <Status value="Succeeded" />],
        ]} />
      )}
      {tab === "routes" && (
        <>
          <div className="commandbar"><Cmd onClick={() => { setEditing(null); setAdding(true); }}>+ Add</Cmd></div>
          {routeErrors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(routeErrors)}</strong><ul>{routeErrors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
          {editing && (() => {
            const current = rt.routes.find((r) => r.name === editing);
            return current ? <RouteForm key={editing} initial={current} title={`Edit route ${editing}`} onCancel={() => { setEditing(null); setRouteErrors([]); }} onSave={(r) => {
              const errs = tryUpdate((d) => { const x = d.routeTables.find((y) => y.id === id)!; x.routes = x.routes.map((y) => (y.name === editing ? r : y)); });
              setRouteErrors(errs);
              if (!errs.length) setEditing(null);
            }} /> : null;
          })()}
          {adding && <RouteForm onCancel={() => { setAdding(false); setRouteErrors([]); }} onSave={(r) => { const errs = tryUpdate((d) => { d.routeTables.find((x) => x.id === id)!.routes.push(r); }); setRouteErrors(errs); if (!errs.length) setAdding(false); }} />}
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Name</th><th>Address prefix</th><th>Next hop type</th><th>Next hop IP address</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {rt.routes.map((r) => (
                  <tr key={r.name}>
                    <td>{r.name}</td><td className="mono">{r.prefix}</td><td>{r.nextHopType}</td><td className="mono">{r.nextHopIp ?? "—"}</td>
                    <td className="row-actions">
                      <button type="button" className="link" onClick={() => { setAdding(false); setEditing(r.name); setRouteErrors([]); }}>Edit</button>
                      <button type="button" className="link" onClick={() => update((d) => { const x = d.routeTables.find((y) => y.id === id)!; x.routes = x.routes.filter((y) => y.name !== r.name); })}>Delete</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === "subnets" && (
        subnets.length ? (
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Name</th><th>Address range</th><th>Virtual network</th></tr></thead>
            <tbody>{subnets.map(({ vnet, subnet }) => <tr key={subnet.id}><td>{subnet.name}</td><td className="mono">{subnet.prefix}</td><td><a href={href("vnets", vnet.id, "subnets")}>{vnet.name}</a></td></tr>)}</tbody>
          </table></div>
        ) : <Empty>Not associated with any subnet yet. A route table does nothing until it's attached to a subnet: open a virtual network's Subnets page to attach it.</Empty>
      )}
    </Blade>
  );
}

function RouteForm({ onSave, onCancel, initial, title = "Add route" }: { onSave: (r: Route) => void; onCancel: () => void; initial?: Route; title?: string }) {
  const [r, setR] = useState<Route>(initial ?? { name: "route-new", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "" });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ ...r, nextHopIp: r.nextHopType === "VirtualAppliance" ? r.nextHopIp : undefined }); }}>
      <h3>{title}</h3>
      <div className="form-grid">
        <label>Route name<input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} required /></label>
        <label>Destination IP addresses/CIDR ranges<input className="mono" value={r.prefix} onChange={(e) => setR({ ...r, prefix: e.target.value })} required /></label>
        <label>Next hop type
          <select value={r.nextHopType} onChange={(e) => setR({ ...r, nextHopType: e.target.value as NextHopType })}>
            <option value="VirtualAppliance">Virtual appliance</option>
            <option value="VirtualNetworkGateway">Virtual network gateway</option>
            <option value="VnetLocal">Virtual network</option>
            <option value="Internet">Internet</option>
            <option value="None">None</option>
          </select>
        </label>
        {r.nextHopType === "VirtualAppliance" && <label>Next hop address<input className="mono" value={r.nextHopIp ?? ""} onChange={(e) => setR({ ...r, nextHopIp: e.target.value })} required /></label>}
      </div>
      <div className="actions"><button className="cmd primary" type="submit">{initial ? "Save" : "Add"}</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
