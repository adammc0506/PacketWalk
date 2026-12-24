import { findSubnet, natGatewaySubnets, placementLike, NAT_IDLE_TIMEOUT_DEFAULT, NAT_IDLE_TIMEOUT_MAX, NAT_MAX_PUBLIC_IPS, nextNatPublicIp, usedPublicIps, WHATS_MY_IP, type NatGateway } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel, useRegionAndTag } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "outboundips", label: "Outbound IP", group: "Settings" },
  { key: "subnets", label: "Subnets", group: "Settings" },
  { key: "configuration", label: "Configuration", group: "Settings" },
];

export function NatGatewayPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const ng = (t.natGateways ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  if (!ng) return <NotFound>NAT gateway not found.</NotFound>;
  const edit = (fn: (x: NatGateway) => void) => {
    const errs = tryUpdate((d) => fn(d.natGateways!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const subnets = natGatewaySubnets(t, id);
  const vnet = subnets[0]?.vnet;
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;

  return (
    <Blade crumbs={[{ label: "NAT gateways", to: href("natgateways") }, { label: ng.name }]} title={ng.name} type="NAT gateway" icon="i-nat" menu={MENU} active={tab} base={["natgateways", id]}
      commands={<DeleteCmd what={ng.name} back={href("natgateways")}
        blocker={() => subnets.length ? `${ng.name} is associated with ${subnets.map((s) => `${s.vnet.name}/${s.subnet.name}`).join(", ")}. Azure won't delete a NAT gateway that's in use: dissociate the subnets first.` : null}
        onDelete={() => update((d) => { d.natGateways = (d.natGateways ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["SKU", "Standard"],
            ["Virtual network", vnet ? <a href={href("vnets", vnet.id)}>{vnet.name}</a> : "—"],
            ["Subnets", subnets.length ? subnets.map((s) => s.subnet.name).join(", ") : "None"],
            ["Outbound IP addresses", <span className="mono">{ng.publicIps.join(", ") || "None"}</span>],
            ["TCP idle timeout (minutes)", ng.idleTimeoutMinutes ?? NAT_IDLE_TIMEOUT_DEFAULT],
            ["Availability zone", "No zone"],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">A NAT gateway gives every VM in its subnets outbound internet access from its public IPs, and lets nothing in that the VMs didn't start. It beats default outbound access, VM public IPs and load balancer outbound rules, but a route table that sends 0.0.0.0/0 to a firewall or appliance beats it. Check with <span className="mono">curl {WHATS_MY_IP.name}</span> in a VM's terminal: it prints the public IP your traffic left from.</p>
        </>
      )}
      {tab === "outboundips" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Public IP address</th><th>Name</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{ng.publicIps.map((ip, i) => (
              <tr key={ip}><td className="mono">{ip}</td><td>{`${ng.name}-pip${i ? `-${i + 1}` : ""}`} (Standard, static)</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.publicIps = x.publicIps.filter((y) => y !== ip); })}>Remove</button></td></tr>
            ))}</tbody>
          </table></div>
          {!ng.publicIps.length && <p className="hint">No public IP: subnets using this NAT gateway have no outbound internet access.</p>}
          {ng.publicIps.length < NAT_MAX_PUBLIC_IPS && <div className="commandbar"><Cmd onClick={() => edit((x) => { x.publicIps.push(nextNatPublicIp(usedPublicIps(t))); })}>+ Add public IP address</Cmd></div>}
          <p className="hint">Up to {NAT_MAX_PUBLIC_IPS} Standard public IPs; Azure picks one for each connection. The lab simulates addresses from 203.0.113.0/24.</p>
        </>
      )}
      {tab === "subnets" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Virtual network</th><th>Subnet</th><th>Address range</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{subnets.map(({ vnet: v, subnet: s }) => (
              <tr key={s.id}><td><a href={href("vnets", v.id)}>{v.name}</a></td><td>{s.name}</td><td className="mono">{s.prefix}</td>
                <td className="row-actions"><button type="button" className="link" onClick={() => setErrors(tryUpdate((d) => { const x = findSubnet(d, s.id)?.subnet; if (x) x.natGatewayId = undefined; }))}>Disassociate</button></td></tr>
            ))}</tbody>
          </table></div>
          {!subnets.length && <p className="hint">Not associated with any subnet yet.</p>}
          <AddSubnet natId={id} onAdd={(sid) => setErrors(tryUpdate((d) => { const x = findSubnet(d, sid)?.subnet; if (x) x.natGatewayId = id; }))} />
          <p className="hint">One NAT gateway per subnet, and all its subnets must be in one virtual network. GatewaySubnet can't use one; AzureFirewallSubnet can (the firewall's outbound traffic then leaves from the NAT gateway's IPs).</p>
        </>
      )}
      {tab === "configuration" && (
        <>
          {banner}
          <IdleForm key={ng.idleTimeoutMinutes ?? NAT_IDLE_TIMEOUT_DEFAULT} value={ng.idleTimeoutMinutes ?? NAT_IDLE_TIMEOUT_DEFAULT} onSave={(n) => edit((x) => { x.idleTimeoutMinutes = n === NAT_IDLE_TIMEOUT_DEFAULT ? undefined : n; })} />
        </>
      )}
    </Blade>
  );
}

function AddSubnet({ natId, onAdd }: { natId: string; onAdd: (subnetId: string) => void }) {
  const { topology: t } = useStore();
  const options = t.vnets.flatMap((v) => v.subnets.filter((s) => s.natGatewayId !== natId).map((s) => ({ id: s.id, label: `${v.name} / ${s.name}${s.natGatewayId ? " (has another NAT gateway)" : ""}` })));
  const [sid, setSid] = useState("");
  if (!options.length) return null;
  return (
    <div className="actions">
      <select aria-label="Subnet to associate" value={sid} onChange={(e) => setSid(e.target.value)}><option value="">Associate a subnet…</option>{options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select>
      <button type="button" className="cmd" disabled={!sid} onClick={() => { onAdd(sid); setSid(""); }}>Associate</button>
    </div>
  );
}

function IdleForm({ value, onSave }: { value: number; onSave: (n: number) => void }) {
  const [v, setV] = useState(String(value));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave(Number(v)); }}>
      <label>TCP idle timeout (minutes)<input type="number" min={NAT_IDLE_TIMEOUT_DEFAULT} max={NAT_IDLE_TIMEOUT_MAX} value={v} onChange={(e) => setV(e.target.value)} /></label>
      <p className="hint">{NAT_IDLE_TIMEOUT_DEFAULT} to {NAT_IDLE_TIMEOUT_MAX} minutes (default {NAT_IDLE_TIMEOUT_DEFAULT}). UDP's idle timeout is fixed at 4 minutes. Timeouts aren't simulated; the setting is kept for export.</p>
      <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
    </form>
  );
}

export function CreateNatGateway({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState(`ng-${(t.natGateways?.length ?? 0) + 1}`);
  const subnets = t.vnets.flatMap((v) => v.subnets.filter((s) => s.name !== "GatewaySubnet").map((s) => ({ id: s.id, vnet: v.id, label: `${v.name} / ${s.name} (${s.prefix})${s.natGatewayId ? " - replaces its NAT gateway" : ""}` })));
  const [picked, setPicked] = useState<string[]>([]);
  const vnetOf = (sid: string) => subnets.find((s) => s.id === sid)?.vnet;
  const rt = useRegionAndTag();
  // Learn (virtual-network-manage-subnet): a subnet's NAT gateway "must exist in the same subscription and location as
  // the virtual network", so with subnets picked it goes with their VNet (PacketWalk keeps its resource group too).
  const meta = picked.length ? placementLike(t.vnets.find((v) => v.id === vnetOf(picked[0]))) : rt.meta;
  return (
    <CreatePanel title="Create NAT gateway (Standard)" onClose={onClose} apply={() => tryUpdate((d) => {
      const nid = newId("ng");
      (d.natGateways ??= []).push({ id: nid, name: name.trim(), ...meta, publicIps: [nextNatPublicIp(usedPublicIps(d))] });
      for (const sid of picked) { const s = findSubnet(d, sid)?.subnet; if (s) s.natGatewayId = nid; }
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <p className="hint">Outbound IP: a new Standard static public IP (simulated from 203.0.113.0/24). Add more later, up to {NAT_MAX_PUBLIC_IPS}.</p>
      <fieldset className="plain lb-pool"><legend>Subnets (one virtual network)</legend>
        {subnets.length ? subnets.map((s) => (
          <label key={s.id} className="inline-check"><input type="checkbox" checked={picked.includes(s.id)} disabled={!picked.includes(s.id) && !!picked.length && vnetOf(picked[0]) !== s.vnet}
            onChange={(e) => setPicked(e.target.checked ? [...picked, s.id] : picked.filter((x) => x !== s.id))} /> {s.label}</label>
        )) : <span className="hint">No subnets yet. You can associate subnets later.</span>}
      </fieldset>
      {picked.length ? <p className="hint">Goes in the subnets' virtual network subscription, resource group and region: a subnet's NAT gateway must be in the same subscription and location as its virtual network.</p> : rt.fields}
    </CreatePanel>
  );
}
