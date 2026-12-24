import { DEFAULT_RULES, type Direction, type NsgRule } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "inbound", label: "Inbound security rules", group: "Settings" },
  { key: "outbound", label: "Outbound security rules", group: "Settings" },
  { key: "subnets", label: "Subnets", group: "Settings" },
];

export function NsgPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update } = useStore();
  const nsg = t.nsgs.find((n) => n.id === id);
  if (!nsg) return <NotFound>Network security group not found.</NotFound>;
  const crumbs = [{ label: "Network security groups", to: href("nsgs") }, { label: nsg.name }];
  const subnets = t.vnets.flatMap((v) => v.subnets.filter((s) => s.nsgId === id).map((s) => ({ vnet: v, subnet: s })));
  const nics = t.vms.filter((m) => m.nicNsgId === id);

  return (
    <Blade crumbs={crumbs} title={nsg.name} type="Network security group" icon="i-nsg" menu={MENU} active={tab} base={["nsgs", id]}
      commands={<DeleteCmd what={nsg.name} back={href("nsgs")} onDelete={() => update((d) => { d.nsgs = d.nsgs.filter((x) => x.id !== id); })}
        blocker={() => (subnets.length || nics.length ? `${nsg.name} is in use by ${subnets.length} subnet(s) and ${nics.length} network interface(s). Disassociate it first, as Azure requires.` : null)} />}>
      {tab === "overview" && (
        <Essentials rows={[
          ["Custom rules", nsg.rules.length],
          ["Associated with", `${subnets.length} subnets, ${nics.length} network interfaces`],
          ["Provisioning state", <Status value="Succeeded" />],
        ]} />
      )}
      {(tab === "inbound" || tab === "outbound") && <Rules id={id} direction={tab === "inbound" ? "Inbound" : "Outbound"} />}
      {tab === "subnets" && (
        subnets.length ? (
          <div className="grid-wrap"><table className="grid"><thead><tr><th>Name</th><th>Address range</th><th>Virtual network</th></tr></thead>
            <tbody>{subnets.map(({ vnet, subnet }) => <tr key={subnet.id}><td>{subnet.name}</td><td className="mono">{subnet.prefix}</td><td><a href={href("vnets", vnet.id, "subnets")}>{vnet.name}</a></td></tr>)}</tbody>
          </table></div>
        ) : <Empty>Not associated with any subnet. Associate it from the virtual network's Subnets page.</Empty>
      )}
    </Blade>
  );
}

function Rules({ id, direction }: { id: string; direction: Direction }) {
  const { topology: t, update, tryUpdate } = useStore();
  const nsg = t.nsgs.find((n) => n.id === id);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const custom = nsg!.rules.filter((r) => r.direction === direction).sort((a, b) => a.priority - b.priority);
  const defaults = DEFAULT_RULES.filter((r) => r.direction === direction);
  const remove = (name: string) => update((d) => { const n = d.nsgs.find((x) => x.id === id)!; n.rules = n.rules.filter((r) => !(r.name === name && r.direction === direction)); });
  const row = (r: NsgRule, isDefault: boolean) => (
    <tr key={`${r.name}${isDefault}`} className={isDefault ? "dim" : ""}>
      <td>{r.priority}</td><td>{r.name}</td><td>{r.destinationPorts === "*" ? "Any" : r.destinationPorts}</td>
      <td>{r.protocol === "*" ? "Any" : r.protocol}</td><td className="mono">{r.source === "*" ? "Any" : r.source}</td>
      <td className="mono">{r.destination === "*" ? "Any" : r.destination}</td><td><Status value={r.access} /></td>
      <td>{isDefault ? null : <span className="row-actions">
        <button type="button" className="link" onClick={() => { setAdding(false); setErrors([]); setEditing(r.name); }} aria-label={`Edit ${r.name}`}>Edit</button>{" "}
        <button type="button" className="link" onClick={() => remove(r.name)} aria-label={`Delete ${r.name}`}>Delete</button>
      </span>}</td>
    </tr>
  );
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => { setEditing(null); setAdding(true); }}>+ Add</Cmd></div>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((x) => <li key={x}>{x}</li>)}</ul></div>}
        {editing && (() => {
          const orig = custom.find((r) => r.name === editing);
          if (!orig) return null;
          // Learn (manage-network-security-group): an existing rule's name can't be changed; everything else can.
          return <RuleForm key={editing} direction={direction} initial={orig} onCancel={() => { setEditing(null); setErrors([]); }} onSave={(r) => {
            const errs = tryUpdate((d) => { const n = d.nsgs.find((x) => x.id === id)!; n.rules = n.rules.map((x) => (x.name === orig.name && x.direction === direction ? r : x)); });
            setErrors(errs); if (!errs.length) setEditing(null);
          }} />;
        })()}
        {adding && <RuleForm direction={direction} onCancel={() => { setAdding(false); setErrors([]); }} onSave={(r) => { const errs = tryUpdate((d) => { d.nsgs.find((x) => x.id === id)!.rules.push(r); }); setErrors(errs); if (!errs.length) setAdding(false); }} />}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Priority</th><th>Name</th><th>Port</th><th>Protocol</th><th>Source</th><th>Destination</th><th>Action</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{custom.map((r) => row(r, false))}{defaults.map((r) => row(r, true))}</tbody>
        </table>
      </div>
    </>
  );
}

function RuleForm({ direction, initial, onSave, onCancel }: { direction: Direction; initial?: NsgRule; onSave: (r: NsgRule) => void; onCancel: () => void }) {
  const [r, setR] = useState<NsgRule>(initial ?? { name: `rule-${direction === "Inbound" ? "in" : "out"}`, priority: 100, direction, access: "Allow", protocol: "Tcp", source: "*", destination: "*", destinationPorts: "443" });
  const f = <K extends keyof NsgRule>(k: K, v: NsgRule[K]) => setR({ ...r, [k]: v });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(r); }}>
      <h3>{initial ? `Edit ${initial.name}` : `Add ${direction.toLowerCase()} security rule`}</h3>
      <div className="form-grid">
        <label>Source<input className="mono" value={r.source} onChange={(e) => f("source", e.target.value)} placeholder="* , 10.1.0.0/16, VirtualNetwork, Internet" /></label>
        <label>Destination<input className="mono" value={r.destination} onChange={(e) => f("destination", e.target.value)} placeholder={direction === "Outbound" ? "* , 10.0.1.10, VirtualNetwork, AzurePlatformDNS" : "* , 10.0.1.0/24, VirtualNetwork"} /></label>
        <label>Destination port ranges<input className="mono" value={r.destinationPorts} onChange={(e) => f("destinationPorts", e.target.value)} /></label>
        <label>Protocol<select value={r.protocol} onChange={(e) => f("protocol", e.target.value as NsgRule["protocol"])}><option value="*">Any</option><option>Tcp</option><option>Udp</option><option>Icmp</option></select></label>
        <label>Action<select value={r.access} onChange={(e) => f("access", e.target.value as NsgRule["access"])}><option>Allow</option><option>Deny</option></select></label>
        <label>Priority<input type="number" min={100} max={4096} value={r.priority} onChange={(e) => f("priority", Number(e.target.value))} /></label>
        <label>Name<input value={r.name} onChange={(e) => f("name", e.target.value)} required readOnly={!!initial} /></label>
      </div>
      {direction === "Outbound" && <p className="hint">Azure DNS (168.63.129.16) isn't affected by NSG rules, not even a deny-all, unless a rule's destination is the AzurePlatformDNS service tag. Traffic to a custom DNS server on a VM is filtered like any other traffic.</p>}
      <div className="actions"><button className="cmd primary" type="submit">{initial ? "Save" : "Add"}</button><button className="cmd" type="button" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}
