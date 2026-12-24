import { findSubnet, nextRouteServerPublicIp, placementLike, peerStatuses, programmedRoutes, ROUTE_SERVER_ASN, ROUTE_SERVER_LIMITS, routeExchange, routeServerAdvertised, routeServerIps, routeServerVnet, routeServerVnets, usedPublicIps, vmByIp, type RouteServer, type RouteServerPeer } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, Toggle, failTitle , NotFound } from "../ui";
import { CreatePanel } from "./create";

const MENU = [
  { key: "overview", label: "Overview" },
  { key: "peers", label: "Peers", group: "Settings" },
  { key: "configuration", label: "Configuration", group: "Settings" },
  { key: "learned", label: "Learned routes", group: "Monitoring" },
  { key: "advertised", label: "Advertised routes", group: "Monitoring" },
];

export function RouteServerPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const rs = (t.routeServers ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  if (!rs) return <NotFound>Route Server not found.</NotFound>;
  const edit = (fn: (x: RouteServer) => void) => {
    const errs = tryUpdate((d) => fn(d.routeServers!.find((x) => x.id === id)!));
    setErrors(errs);
    return errs;
  };
  const loc = findSubnet(t, rs.subnetId);
  const ips = routeServerIps(t, rs);
  const statuses = peerStatuses(t, rs);
  const exchange = routeExchange(t, rs);
  const banner = errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>;
  const vmLink = (ip: string) => { const vm = vmByIp(t, ip); return vm ? <a href={href("vms", vm.id, "networking")}>{vm.name}</a> : <span className="hint">no VM</span>; };

  return (
    <Blade crumbs={[{ label: "Route Servers", to: href("routeservers") }, { label: rs.name }]} title={rs.name} type="Route Server" icon="i-rs" menu={MENU} active={tab} base={["routeservers", id]}
      commands={<DeleteCmd what={rs.name} back={href("routeservers")} blocker={() => null}
        onDelete={() => update((d) => { d.routeServers = (d.routeServers ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Virtual network", loc ? <a href={href("vnets", loc.vnet.id)}>{loc.vnet.name}</a> : "—"],
            ["Subnet", loc ? `${loc.subnet.name} (${loc.subnet.prefix})` : "—"],
            ["ASN", ROUTE_SERVER_ASN],
            ["Route Server IP addresses (BGP peer IPs)", <span className="mono">{ips.join(", ") || "—"}</span>],
            ["Public IP address", <span className="mono">{rs.publicIp}</span>],
            ["Branch-to-branch", rs.branchToBranch ? "Enabled" : "Disabled"],
            ["Route exchange with VPN gateway", exchange.gateway ? (exchange.active ? <>On with <a href={href("vpngateways", exchange.gateway.id)}>{exchange.gateway.name}</a></> : `Off (${exchange.gateway.name})`) : "No VPN gateway in this VNet"],
            ["Routing preference", "ExpressRoute"],
            ["BGP peers", `${statuses.filter((p) => p.up).length} of ${rs.peers.length} up`],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">Route Server learns routes from network virtual appliances over BGP and programs them into every VM in {loc?.vnet.name ?? "its virtual network"}, and in peered VNets that use it as their remote gateway ("Use the remote virtual network's gateway or Route Server" on the spoke's peering, with gateway transit allowed on the hub's side). It's control plane only: traffic goes straight to the NVA. A route table with "Propagate gateway routes" off keeps the routes out of its subnets.</p>
          <p className="hint">On the NVA, peer with <strong>both</strong> IPs ({ips.join(" and ")}) using remote AS {ROUTE_SERVER_ASN}. Set that up on the VM's Networking tab, under "BGP router". The NVA's Terminal tab shows its side: <code>vtysh -c "show ip bgp summary"</code>.</p>
        </>
      )}
      {tab === "peers" && (
        <>
          {banner}
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>ASN</th><th>IPv4 address</th><th>VM</th>{ips.map((ip) => <th key={ip}>Session with {ip}</th>)}<th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{statuses.map((p) => (
              <tr key={p.peer.name}>
                <td>{p.peer.name}</td><td>{p.peer.peerAsn}</td><td className="mono">{p.peer.peerIp}</td><td>{vmLink(p.peer.peerIp)}</td>
                {p.sessions.map((s) => <td key={s.ip}><Status value={s.state === "Established" ? "Connected" : "Connecting"} />{s.reason && <div className="hint">{s.reason}</div>}</td>)}
                <td className="row-actions"><button type="button" className="link" onClick={() => edit((x) => { x.peers = x.peers.filter((y) => y.name !== p.peer.name); })}>Delete</button></td>
              </tr>
            ))}</tbody>
          </table></div>
          {!rs.peers.length && <p className="hint">No BGP peers yet.</p>}
          {rs.peers.length < ROUTE_SERVER_LIMITS.peers && <AddPeer key={rs.peers.length} onAdd={(p) => edit((x) => { x.peers.push(p); })} />}
          <p className="hint">Up to {ROUTE_SERVER_LIMITS.peers} peers. The NVA can be in this VNet or a peered one. Its ASN must be 16-bit and not reserved (Azure: 65515, 65517-65520, 8074, 8075, 12076; IANA: 23456, 64496-64511, 65535). A session needs the NVA's BGP router to list this IP as a neighbor with remote AS {ROUTE_SERVER_ASN}, its NSGs to allow TCP 179, and no UDR on its subnet that sends the RouteServerSubnet range away.</p>
        </>
      )}
      {tab === "configuration" && (
        <>
          {banner}
          <div className="panel">
            <Toggle label="Branch-to-branch" checked={!!rs.branchToBranch} onChange={(v) => edit((x) => { x.branchToBranch = v || undefined; })} />
            <p className="hint">By default Route Server doesn't pass routes between its NVAs and the virtual network gateway in {loc?.vnet.name ?? "its VNet"}. With branch-to-branch on, the VPN gateway re-advertises NVA routes over its BGP connections (so branches learn them), and NVAs learn the gateway's routes. The VPN gateway must be active-active with ASN {ROUTE_SERVER_ASN}; BGP on the gateway itself isn't required. ExpressRoute isn't simulated.</p>
          </div>
          <div className="panel">
            <h3>Route exchange</h3>
            {exchange.active
              ? <p><Status value="Connected" /> Exchanging routes with <a href={href("vpngateways", exchange.gateway!.id, "bgp")}>{exchange.gateway!.name}</a>.</p>
              : <p><Status value="Off" /> {exchange.reason}</p>}
          </div>
        </>
      )}
      {tab === "learned" && (
        <>
          <p className="hint">What each peer advertises, as Get-AzRouteServerPeerLearnedRoute shows it (once per Route Server instance in Azure; once here). Rejected routes aren't programmed.</p>
          {statuses.map((p) => (
            <div key={p.peer.name} className="panel">
              <h3>{p.peer.name} ({p.peer.peerIp}, AS {p.peer.peerAsn}) {!p.up && <Status value="Down" />}</h3>
              {p.up ? (
                <div className="grid-wrap"><table className="grid">
                  <thead><tr><th>Network</th><th>Next hop</th><th>AS path</th><th>Status</th></tr></thead>
                  <tbody>{p.routes.map((r, i) => <tr key={i} className={r.rejected ? "dim" : ""}><td className="mono">{r.prefix}</td><td className="mono">{r.nextHop}</td><td className="mono">{r.asPath.join(" ")}</td><td>{r.rejected ? `Rejected: ${r.rejected}` : "Valid"}</td></tr>)}</tbody>
                </table></div>
              ) : <p className="hint">No BGP session is up, so nothing is learned from this peer.</p>}
              {p.up && !p.routes.length && <p className="hint">The peer advertises nothing.</p>}
            </div>
          ))}
          <h3>Programmed into VMs</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Prefix</th><th>Next hop</th><th>AS path</th><th>From</th></tr></thead>
            <tbody>{programmedRoutes(t, rs).map((r, i) => <tr key={i}><td className="mono">{r.prefix}</td><td className="mono">{r.nextHop}</td><td className="mono">{r.asPath.join(" ")}</td><td>{r.peer}</td></tr>)}</tbody>
          </table></div>
          <p className="hint">Best AS path per prefix; equal AS paths from different NVAs are all programmed (ECMP). Programmed into: {routeServerVnets(t, rs).map((v) => v.name).join(", ") || "nothing"}. VNet and peering routes still win even when a BGP route is more specific, and a user route with the same prefix beats a BGP route.</p>
        </>
      )}
      {tab === "advertised" && (
        <>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Network</th><th>From</th><th>AS path</th></tr></thead>
            <tbody>{routeServerAdvertised(t, rs).map((r) => <tr key={r.prefix}><td className="mono">{r.prefix}</td><td>{r.from}</td><td className="mono">{r.asPath.join(" ")}</td></tr>)}</tbody>
          </table></div>
          <p className="hint">Route Server advertises {routeServerVnet(t, rs)?.name ?? "its VNet"}'s address space and those of peered VNets that use it as their remote gateway, to every BGP peer with an established session. With branch-to-branch exchange on, it adds the VPN gateway's routes (local network gateway prefixes and BGP-learned branch routes).{!exchange.active && exchange.gateway ? ` Not now: ${exchange.reason}` : ""}</p>
        </>
      )}
    </Blade>
  );
}

function AddPeer({ onAdd }: { onAdd: (p: RouteServerPeer) => string[] }) {
  const [p, setP] = useState({ name: "", peerIp: "", peerAsn: "65001" });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onAdd({ name: p.name.trim(), peerIp: p.peerIp.trim(), peerAsn: Number(p.peerAsn) }); }}>
      <h3>Add peer</h3>
      <div className="form-grid">
        <label>Name<input value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} required placeholder="nva01" /></label>
        <label>ASN<input type="number" value={p.peerAsn} onChange={(e) => setP({ ...p, peerAsn: e.target.value })} required /></label>
        <label>IPv4 address<input className="mono" value={p.peerIp} onChange={(e) => setP({ ...p, peerIp: e.target.value })} required placeholder="10.0.2.4" /></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Add</button></div>
    </form>
  );
}

export function CreateRouteServer({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState(`rs-${(t.routeServers?.length ?? 0) + 1}`);
  const [vnetId, setVnetId] = useState(t.vnets[0]?.id ?? "");
  const [prefix, setPrefix] = useState("");
  const vnet = t.vnets.find((v) => v.id === vnetId);
  const existing = vnet?.subnets.find((s) => s.name === "RouteServerSubnet");
  return (
    <CreatePanel title="Create Route Server" onClose={onClose} apply={() => tryUpdate((d) => {
      const v = d.vnets.find((x) => x.id === vnetId);
      if (!v) return;
      let s = v.subnets.find((x) => x.name === "RouteServerSubnet");
      if (!s) { s = { id: newId("snet"), name: "RouteServerSubnet", prefix: prefix.trim() }; v.subnets.push(s); }
      (d.routeServers ??= []).push({ id: newId("rs"), name: name.trim(), ...placementLike(v), subnetId: s.id, publicIp: nextRouteServerPublicIp(usedPublicIps(d)), peers: [] });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Virtual network
        <select value={vnetId} onChange={(e) => setVnetId(e.target.value)}>{t.vnets.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
      </label>
      {existing ? <p className="hint">Uses {vnet!.name}/RouteServerSubnet ({existing.prefix}).</p> : (
        <label>RouteServerSubnet address range<input className="mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} required placeholder="10.0.1.0/26" /></label>
      )}
      <p className="hint">Route Server needs a dedicated subnet called RouteServerSubnet, /26 or larger, with no NSG and no route table, and a Standard public IP (simulated from 203.0.113.0/24). One Route Server per virtual network; it goes in the virtual network's subscription, resource group and region. In Azure, deployment takes up to 30 minutes; here it's instant.</p>
    </CreatePanel>
  );
}
