import { effectiveRoutes, findSubnet } from "@packetwalk/engine";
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
  const { topology: t, update } = useStore();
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
