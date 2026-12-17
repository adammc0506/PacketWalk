import { peeringState, validate } from "@packetwalk/engine";
import { useState } from "react";
import { CreateForm } from "./create";
import { href, useStore } from "../store";
import { Blade, Cmd, Status } from "../ui";
import { TopologyMap } from "./topology";
import { LabCard, LabPicker } from "../guide";
import { firewallPrivateIp } from "@packetwalk/engine";

export const TYPES = {
  vnets: { title: "Virtual networks", type: "Virtual network", icon: "i-vnet" },
  vms: { title: "Virtual machines", type: "Virtual machine", icon: "i-vm" },
  nsgs: { title: "Network security groups", type: "Network security group", icon: "i-nsg" },
  routetables: { title: "Route tables", type: "Route table", icon: "i-rt" },
  firewalls: { title: "Firewalls", type: "Firewall", icon: "i-fw" },
  fwpolicies: { title: "Firewall policies", type: "Firewall policy", icon: "i-fwp" },
  dnszones: { title: "Private DNS zones", type: "Private DNS zone", icon: "i-dns" },
  storage: { title: "Storage accounts", type: "Storage account", icon: "i-st" },
  privateendpoints: { title: "Private endpoints", type: "Private endpoint", icon: "i-pe" },
} as const;
export type TypeKey = keyof typeof TYPES;

export function ListPage({ kind }: { kind: TypeKey | "all" }) {
  const { topology: t } = useStore();
  const all: { kind: TypeKey; id: string; name: string; detail: string }[] = [
    ...t.vnets.map((v) => ({ kind: "vnets" as const, id: v.id, name: v.name, detail: v.addressSpaces.join(", ") })),
    ...t.vms.map((v) => ({ kind: "vms" as const, id: v.id, name: v.name, detail: v.privateIp ?? "" })),
    ...t.nsgs.map((n) => ({ kind: "nsgs" as const, id: n.id, name: n.name, detail: `${n.rules.length} custom rules` })),
    ...t.routeTables.map((r) => ({ kind: "routetables" as const, id: r.id, name: r.name, detail: `${r.routes.length} routes` })),
    ...(t.firewalls ?? []).map((f) => ({ kind: "firewalls" as const, id: f.id, name: f.name, detail: `${firewallPrivateIp(t, f) ?? ""} · ${f.publicIp}` })),
    ...(t.firewallPolicies ?? []).map((p) => ({ kind: "fwpolicies" as const, id: p.id, name: p.name, detail: `${p.ruleCollectionGroups.reduce((n, g) => n + g.collections.length, 0)} rule collections` })),
    ...(t.privateDnsZones ?? []).map((z) => ({ kind: "dnszones" as const, id: z.id, name: z.name, detail: `${z.records.length} record sets · ${z.links.length} links` })),
    ...(t.storageAccounts ?? []).map((s) => ({ kind: "storage" as const, id: s.id, name: s.name, detail: `${s.name}.blob.core.windows.net · public access ${s.publicNetworkAccess ?? "Enabled"}` })),
    ...(t.privateEndpoints ?? []).map((p) => ({ kind: "privateendpoints" as const, id: p.id, name: p.name, detail: `${p.privateIp ?? ""} → ${(t.storageAccounts ?? []).find((s) => s.id === p.storageAccountId)?.name ?? "(deleted)"} (${p.subresource})` })),
  ];
  const list = kind === "all" ? all : all.filter((r) => r.kind === kind);
  const meta = kind === "all" ? { title: "All resources", icon: "i-all" } : TYPES[kind];
  const [creating, setCreating] = useState(false);
  return (
    <Blade crumbs={[{ label: meta.title }]} title={meta.title} type="Resources in this lab" icon={meta.icon}>
      {kind !== "all" && (
        <div className="commandbar"><Cmd onClick={() => setCreating(true)}>+ Create</Cmd></div>
      )}
      {kind !== "all" && creating && <CreateForm key={kind} kind={kind} onClose={() => setCreating(false)} />}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Details</th></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td><span className={`res-icon small ${TYPES[r.kind].icon}`} aria-hidden /><a href={href(r.kind, r.id)}>{r.name}</a></td>
                <td>{TYPES[r.kind].type}</td>
                <td className="mono">{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Blade>
  );
}

export function HomePage() {
  const { topology: t, reset } = useStore();
  const issues = validate(t);
  const counts: Record<TypeKey, number> = { vnets: t.vnets.length, vms: t.vms.length, nsgs: t.nsgs.length, routetables: t.routeTables.length, firewalls: t.firewalls?.length ?? 0, fwpolicies: t.firewallPolicies?.length ?? 0, dnszones: t.privateDnsZones?.length ?? 0, storage: t.storageAccounts?.length ?? 0, privateendpoints: t.privateEndpoints?.length ?? 0 };
  const pairs = t.peerings.filter((p) => p.localVnetId < p.remoteVnetId);
  return (
    <Blade crumbs={[]} title="PacketWalk labs" type="Your lab: everything runs in this browser and is saved here" icon="i-all">
      <div className="commandbar">
        <Cmd onClick={() => { if (confirm("Reset the lab to the starting template? Your changes will be lost.")) reset(); }}>Reset lab</Cmd>
      </div>
      <LabPicker />
      <LabCard />
      <h2 className="section-title">Topology <a className="small-link" href={href("topology")}>Open full map</a></h2>
      <TopologyMap compact />
      <div className="tiles">
        {(Object.keys(TYPES) as TypeKey[]).map((k) => (
          <a key={k} className="tile" href={href(k)}>
            <span className={`res-icon ${TYPES[k].icon}`} aria-hidden />
            <span className="tile-count">{counts[k]}</span>
            <span>{TYPES[k].title}</span>
          </a>
        ))}
      </div>
      <h2 className="section-title">Peerings</h2>
      <ul className="plain">
        {pairs.map((p) => {
          const a = t.vnets.find((v) => v.id === p.localVnetId)?.name;
          const b = t.vnets.find((v) => v.id === p.remoteVnetId)?.name;
          return <li key={p.id}>{a} ↔ {b} <Status value={peeringState(t, p.localVnetId, p.remoteVnetId)} /></li>;
        })}
      </ul>
      {issues.length > 0 && (
        <>
          <h2 className="section-title">Configuration issues</h2>
          <ul className="plain">{issues.map((i, k) => <li key={k}><Status value={i.severity === "error" ? "Failed" : "Warning"} /> {i.resource}: {i.message}</li>)}</ul>
        </>
      )}
    </Blade>
  );
}
