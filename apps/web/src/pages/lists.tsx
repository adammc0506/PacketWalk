import { peeringState, validate } from "@packetwalk/engine";
import { href, useStore } from "../store";
import { Blade, Cmd, Status } from "../ui";
import { TopologyMap } from "./topology";

export const TYPES = {
  vnets: { title: "Virtual networks", type: "Virtual network", icon: "i-vnet" },
  vms: { title: "Virtual machines", type: "Virtual machine", icon: "i-vm" },
  nsgs: { title: "Network security groups", type: "Network security group", icon: "i-nsg" },
  routetables: { title: "Route tables", type: "Route table", icon: "i-rt" },
} as const;
export type TypeKey = keyof typeof TYPES;

export function ListPage({ kind }: { kind: TypeKey | "all" }) {
  const { topology: t } = useStore();
  const all: { kind: TypeKey; id: string; name: string; detail: string }[] = [
    ...t.vnets.map((v) => ({ kind: "vnets" as const, id: v.id, name: v.name, detail: v.addressSpaces.join(", ") })),
    ...t.vms.map((v) => ({ kind: "vms" as const, id: v.id, name: v.name, detail: v.privateIp ?? "" })),
    ...t.nsgs.map((n) => ({ kind: "nsgs" as const, id: n.id, name: n.name, detail: `${n.rules.length} custom rules` })),
    ...t.routeTables.map((r) => ({ kind: "routetables" as const, id: r.id, name: r.name, detail: `${r.routes.length} routes` })),
  ];
  const list = kind === "all" ? all : all.filter((r) => r.kind === kind);
  const meta = kind === "all" ? { title: "All resources", icon: "i-all" } : TYPES[kind];
  return (
    <Blade crumbs={[{ label: meta.title }]} title={meta.title} type="Resources in this lab" icon={meta.icon}>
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
  const pairs = t.peerings.filter((p) => p.localVnetId < p.remoteVnetId);
  return (
    <Blade crumbs={[]} title="Hub-and-spoke lab" type="Your lab: everything runs in this browser and is saved here" icon="i-all">
      <div className="commandbar">
        <Cmd onClick={() => { if (confirm("Reset the lab to the starting template? Your changes will be lost.")) reset(); }}>Reset lab</Cmd>
      </div>
      <div className="panel challenge">
        <h3>Challenge</h3>
        <p>web01 in spoke 1 can't reach app02 in spoke 2 on TCP 443. Make it work through the hub appliance nva01, then prove it with Connection troubleshoot.</p>
        <p className="hint">Hint: peering isn't transitive. Look at route tables, the peerings' settings and nva01's network interface.</p>
        <a className="cmd primary" href={href("troubleshoot")}>Open Connection troubleshoot</a>
      </div>
      <h2 className="section-title">Topology <a className="small-link" href={href("topology")}>Open full map</a></h2>
      <TopologyMap compact />
      <div className="tiles">
        {(Object.keys(TYPES) as TypeKey[]).map((k) => (
          <a key={k} className="tile" href={href(k)}>
            <span className={`res-icon ${TYPES[k].icon}`} aria-hidden />
            <span className="tile-count">{k === "vnets" ? t.vnets.length : k === "vms" ? t.vms.length : k === "nsgs" ? t.nsgs.length : t.routeTables.length}</span>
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
