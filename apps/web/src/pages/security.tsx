import { effectiveSecurityRules, securityVerdict, type Direction, type EffectiveNsg, type EffectiveSecurityRule, type Protocol, type Vm } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Status } from "../ui";
import { SecurityQuestion } from "../guide";

/**
 * A VM's "Effective security rules" (Learn diagnose-network-traffic-filter-problem): every rule that
 * applies to the NIC, from the subnet's NSG and the NIC's own, default rules included, with service
 * tags expanded. Plus an IP flow verify panel (Learn network-watcher-ip-flow-verify-overview) that
 * names the rule allowing or denying one flow.
 */
export function EffectiveSecurity({ vm }: { vm: Vm }) {
  const { topology: t } = useStore();
  const applied = effectiveSecurityRules(t, vm);
  return (
    <div className="stack">
      <SecurityQuestion vmId={vm.id} />
      <p className="hint">
        Rules in effect for {vm.name}-nic. Inbound traffic is checked against the subnet's NSG first, then the network interface's; outbound, the
        network interface's first. In each NSG the lowest priority number that matches wins and processing stops. A flow needs an allow from every NSG.
      </p>
      {applied.length === 0 && <div className="banner ok" role="status">No network security group is associated with this network interface or its subnet, so all traffic is allowed.</div>}
      {applied.map((e) => <NsgRules key={e.nsg.id} e={e} />)}
      <FlowVerify vm={vm} />
    </div>
  );
}

const show = (v: string) => (v === "*" ? "Any" : v);
const TAGS = new Set(["VirtualNetwork", "AzureLoadBalancer", "AzurePlatformDNS", "AzureFrontDoor.Backend"]);
/** Service tags show what they expand to on this NIC, like the portal's "Expanded" view. */
const addr = (field: string, expanded: string[]) =>
  TAGS.has(field.trim()) && expanded.length ? <>{field} <span className="hint-inline">({expanded.join(", ")})</span></> : show(field);

function NsgRules({ e }: { e: EffectiveNsg }) {
  const table = (direction: Direction) => (
    <div className="grid-wrap">
      <table className="grid">
        <caption className="sr-only">{direction} rules of {e.nsg.name}</caption>
        <thead><tr><th>Priority</th><th>Name</th><th>Source</th><th>Destination</th><th>Port</th><th>Protocol</th><th>Access</th></tr></thead>
        <tbody>{e.rules.filter((r) => r.direction === direction).map((r: EffectiveSecurityRule) => (
          <tr key={`${r.name}-${r.isDefault}`} className={r.isDefault ? "dim" : ""}>
            <td>{r.priority}</td><td>{r.name}</td>
            <td className="mono">{addr(r.source, r.expandedSource)}</td>
            <td className="mono">{addr(r.destination, r.expandedDestination)}</td>
            <td>{show(r.destinationPorts)}</td><td>{show(r.protocol)}</td><td><Status value={r.access} /></td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
  return (
    <div className="panel">
      <h3>{e.level === "Subnet" ? "Subnet" : "Network interface"}: <a href={href("nsgs", e.nsg.id, "inbound")}>{e.nsg.name}</a></h3>
      <h4>Inbound</h4>
      {table("Inbound")}
      <h4>Outbound</h4>
      {table("Outbound")}
    </div>
  );
}

function FlowVerify({ vm }: { vm: Vm }) {
  const { topology: t } = useStore();
  const [direction, setDirection] = useState<Direction>("Inbound");
  const [protocol, setProtocol] = useState<Protocol>("Tcp");
  const [remote, setRemote] = useState("10.0.0.4");
  const [port, setPort] = useState("443");
  const [checked, setChecked] = useState(false);
  const local = vm.privateIp ?? "";
  const flow = direction === "Inbound"
    ? { srcIp: remote.trim(), dstIp: local, protocol, port: protocol === "Icmp" ? undefined : Number(port) }
    : { srcIp: local, dstIp: remote.trim(), protocol, port: protocol === "Icmp" ? undefined : Number(port) };
  const v = checked ? securityVerdict(t, vm, flow, direction) : null;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); setChecked(true); }}>
      <h3>IP flow verify</h3>
      <p className="hint">Like Network Watcher's IP flow verify: checks one flow against this VM's NSGs only (not routes, peerings or firewalls) and names the rule that decides.</p>
      <div className="form-grid">
        <label>Direction<select value={direction} onChange={(e) => { setDirection(e.target.value as Direction); setChecked(false); }}><option>Inbound</option><option>Outbound</option></select></label>
        <label>Protocol<select value={protocol} onChange={(e) => { setProtocol(e.target.value as Protocol); setChecked(false); }}><option>Tcp</option><option>Udp</option><option>Icmp</option></select></label>
        <label>Remote IP address<input className="mono" value={remote} onChange={(e) => { setRemote(e.target.value); setChecked(false); }} /></label>
        {protocol !== "Icmp" && <label>{direction === "Inbound" ? "Local port" : "Remote port"}<input className="mono" inputMode="numeric" value={port} onChange={(e) => { setPort(e.target.value); setChecked(false); }} /></label>}
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Check</button></div>
      {v && (
        <div className={v.allowed ? "banner ok" : "banner bad"} role="status">
          <strong>Access {v.allowed ? "allowed" : "denied"}</strong>
          {v.checks.length === 0 ? <div>No NSG applies to this network interface.</div> : (
            <ul>{v.checks.map((c) => <li key={c.nsg.id}>{c.nsg.name} ({c.level === "Subnet" ? "subnet" : "network interface"}): {c.decision.rule.name}, priority {c.decision.rule.priority} → {c.decision.access}</li>)}</ul>
          )}
        </div>
      )}
    </form>
  );
}
