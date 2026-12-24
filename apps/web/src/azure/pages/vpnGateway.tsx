import {
  advertisedRoutes, connectionStatus, exchangeForGateway, gatewaySubnet, localNetworkGateways, NEW_VPN_SKUS, nextVpnPublicIp, sharedKeyProblem, tunnelRoutes, usedPublicIps,
  vpnConnections, vpnGatewayAsn, vpnGatewayBgpIps, vpnGatewayVnet, vpnGatewayVnets, vpnLearnedRoutes, VPN_GATEWAY_ASN, VPN_SKUS,
  type LocalNetworkGateway, type Topology, type VpnConnection, type VpnGateway, type VpnGatewaySku,
  placementLike,
} from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, Toggle, failTitle , NotFound } from "../ui";
import { CreatePanel, usePlacement, useRegionAndTag } from "./create";
import { CreateErConnection, CreateErGateway, ErConnectionPage, ErGatewayPage } from "./expressRoute";

const Banner = ({ errors }: { errors: string[] }) => errors.length > 0 ? <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div> : null;
const splitList = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const gwName = (t: Topology, id: string) => (t.vpnGateways ?? []).find((g) => g.id === id)?.name ?? "(deleted)";
const lngName = (t: Topology, id: string) => localNetworkGateways(t).find((l) => l.id === id)?.name ?? "(deleted)";

function ConnState({ t, c }: { t: Topology; c: VpnConnection }) {
  const st = connectionStatus(t, c);
  return (
    <>
      <Status value={st.state === "Connected" ? "Connected" : "Not connected"} />
      {st.reason && <div className="hint">{st.reason}</div>}
      {st.bgp && <div className="hint">BGP: {st.bgp.state === "Connected" ? "Connected" : `Not connected. ${st.bgp.reason}`}</div>}
    </>
  );
}

function ConnectionsTable({ t, list }: { t: Topology; list: VpnConnection[] }) {
  if (!list.length) return <p className="hint">No connections.</p>;
  return (
    <div className="grid-wrap"><table className="grid">
      <thead><tr><th>Name</th><th>Virtual network gateway</th><th>Local network gateway</th><th>BGP</th><th>Status</th></tr></thead>
      <tbody>{list.map((c) => (
        <tr key={c.id}>
          <td><a href={href("connections", c.id)}>{c.name}</a></td>
          <td><a href={href("vpngateways", c.vpnGatewayId)}>{gwName(t, c.vpnGatewayId)}</a></td>
          <td><a href={href("localgateways", c.localNetworkGatewayId)}>{lngName(t, c.localNetworkGatewayId)}</a></td>
          <td>{c.enableBgp ? "Enabled" : "Disabled"}</td>
          <td><ConnState t={t} c={c} /></td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

const GW_MENU = [
  { key: "overview", label: "Overview" },
  { key: "configuration", label: "Configuration", group: "Settings" },
  { key: "connections", label: "Connections", group: "Settings" },
  { key: "routes", label: "Gateway routes", group: "Monitoring" },
  { key: "bgp", label: "BGP peers", group: "Monitoring" },
];

export function VpnGatewayPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const gw = (t.vpnGateways ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  if (!gw && (t.erGateways ?? []).some((x) => x.id === id)) return <ErGatewayPage id={id} tab={tab} />;
  if (!gw) return <NotFound>VPN gateway not found.</NotFound>;
  const edit = (fn: (x: VpnGateway, d: Topology) => void) => {
    const errs = tryUpdate((d) => fn(d.vpnGateways!.find((x) => x.id === id)!, d));
    setErrors(errs);
    return errs;
  };
  const vnet = vpnGatewayVnet(t, gw);
  const sub = gatewaySubnet(t, gw.vnetId);
  const spec = VPN_SKUS[gw.sku];
  const conns = vpnConnections(t).filter((c) => c.vpnGatewayId === id);
  const up = conns.filter((c) => connectionStatus(t, c).state === "Connected").length;
  const bgpIps = vpnGatewayBgpIps(t, gw);

  return (
    <Blade crumbs={[{ label: "Virtual network gateways", to: href("vpngateways") }, { label: gw.name }]} title={gw.name} type="Virtual network gateway" icon="i-vgw" menu={GW_MENU} active={tab} base={["vpngateways", id]}
      commands={<DeleteCmd what={gw.name} back={href("vpngateways")}
        blocker={() => conns.length ? `Delete its connections first (${conns.map((c) => c.name).join(", ")}).` : null}
        onDelete={() => update((d) => { d.vpnGateways = (d.vpnGateways ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Virtual network", vnet ? <a href={href("vnets", vnet.id)}>{vnet.name}</a> : "—"],
            ["Gateway subnet", sub ? `GatewaySubnet (${sub.prefix})` : "missing"],
            ["Gateway type", "VPN"],
            ["VPN type", "Route-based"],
            ["SKU", `${gw.sku} (up to ${spec?.tunnels ?? "?"} S2S tunnels, ${spec?.throughput ?? "?"})`],
            ["Active-active mode", gw.activeActive ? "Enabled" : "Disabled"],
            ["Public IP address", <span className="mono">{gw.publicIps.join(", ")}</span>],
            ["BGP", gw.enableBgp ? `Enabled, ASN ${vpnGatewayAsn(gw)}` : `Disabled (ASN ${vpnGatewayAsn(gw)})`],
            ["BGP peer IP address", <span className="mono">{bgpIps.join(", ") || "—"}</span>],
            ["Connections", `${up} of ${conns.length} connected`],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">Subnets in {vpnGatewayVnets(t, gw).map((v) => v.name).join(", ") || "its VNet"} get a route (source and next hop "Virtual network gateway") for every prefix the gateway can reach through a connected tunnel. Peered VNets get them when they use this VNet's gateway (gateway transit on the hub's peering, "Use the remote virtual network's gateway" on theirs).</p>
          <p className="hint">In PacketWalk the on-premises side is simulated by another VNet with its own VPN gateway: a local network gateway points at that gateway's public IP, and each side needs a connection with the same shared key. In Azure, creating a gateway takes 30 to 45 minutes; here it's instant.</p>
        </>
      )}
      {tab === "configuration" && (
        <>
          <Banner errors={errors} />
          <div className="panel">
            <label>SKU
              <select value={gw.sku} onChange={(e) => edit((x) => { x.sku = e.target.value as VpnGatewaySku; })}>
                {(Object.keys(VPN_SKUS) as VpnGatewaySku[]).map((s) => <option key={s} value={s}>{s}{VPN_SKUS[s].legacy ? " (legacy)" : ""}</option>)}
              </select>
            </label>
            <Toggle label="Active-active mode" checked={!!gw.activeActive} onChange={(v) => edit((x, d) => {
              x.activeActive = v || undefined;
              x.publicIps = v ? [x.publicIps[0], nextVpnPublicIp(usedPublicIps(d))] : [x.publicIps[0]];
            })} />
            <Toggle label="Configure BGP" checked={!!gw.enableBgp} onChange={(v) => edit((x) => { x.enableBgp = v || undefined; })} />
            <AsnField value={vpnGatewayAsn(gw)} onSave={(n) => edit((x) => { x.asn = n === VPN_GATEWAY_ASN ? undefined : n; })} />
            <p className="hint">Basic has no BGP and no active-active. The AZ SKUs are the ones to use for new gateways; VpnGw1-5 are slated for migration. Active-active gives each instance its own public IP and BGP address (the first two in GatewaySubnet); active-standby uses one public IP and the subnet's last usable address. Default ASN {VPN_GATEWAY_ASN}; gateways connected over BGP need different ASNs.</p>
          </div>
        </>
      )}
      {tab === "connections" && (
        <>
          <Banner errors={errors} />
          <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ Add</Cmd></div>
          {adding && <CreateConnection gatewayId={id} onClose={() => setAdding(false)} />}
          <ConnectionsTable t={t} list={conns} />
        </>
      )}
      {tab === "routes" && (
        <>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Prefix</th><th>Source</th><th>Connection</th><th>Remote gateway</th><th>AS path</th></tr></thead>
            <tbody>{tunnelRoutes(t, gw).map((r) => <tr key={r.prefix}><td className="mono">{r.prefix}</td><td>{r.source === "Static" ? "Local network gateway" : "BGP"}</td><td>{r.connection.name}</td><td>{r.remoteGateway.name}</td><td className="mono">{r.asPath?.join(" ") ?? ""}</td></tr>)}</tbody>
          </table></div>
          {!tunnelRoutes(t, gw).length && <p className="hint">No connected tunnel, so no routes.</p>}
          <p className="hint">Where the gateway sends traffic: each connected connection's local network gateway prefixes (static), plus the best BGP route per prefix when BGP is up. These become "Virtual network gateway" routes in the subnets' effective routes.</p>
        </>
      )}
      {tab === "bgp" && (
        <>
          {!gw.enableBgp && <p className="hint">BGP is off on this gateway (Configuration).</p>}
          <h3>Learned routes</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Network</th><th>Connection</th><th>AS path</th><th>Status</th></tr></thead>
            <tbody>{vpnLearnedRoutes(t, gw).map((r, i) => <tr key={i} className={r.rejected ? "dim" : ""}><td className="mono">{r.prefix}</td><td>{r.connection}</td><td className="mono">{r.asPath.join(" ")}</td><td>{r.rejected ? `Rejected: ${r.rejected}` : "Valid"}</td></tr>)}</tbody>
          </table></div>
          <h3>Advertised routes</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Network</th><th>AS path</th><th>Origin</th></tr></thead>
            <tbody>{advertisedRoutes(t, gw).map((r, i) => <tr key={i}><td className="mono">{r.prefix}</td><td className="mono">{r.asPath.join(" ")}</td><td>{r.fromRouteServer ? `Route Server (from ${r.fromRouteServer}, branch-to-branch)` : ""}</td></tr>)}</tbody>
          </table></div>
          {(() => {
            const x = exchangeForGateway(t, gw);
            if (!x) return null;
            return <p className="hint">Route Server <a href={href("routeservers", x.rs.id, "configuration")}>{x.rs.name}</a> is in this VNet. {x.exchange.active ? "Branch-to-branch is on, so NVA routes it learns are re-advertised here." : `Its NVA routes aren't re-advertised: ${x.exchange.reason}`}</p>;
          })()}
          <p className="hint">The gateway advertises its VNet's prefixes (and those of spokes using it through gateway transit), the prefixes of every connected local network gateway, and routes learned from other BGP sessions, except the default route and routes that overlap a VNet prefix. It rejects learned routes whose AS path contains its own ASN, or that are identical to a VNet prefix behind it.</p>
        </>
      )}
    </Blade>
  );
}

function AsnField({ value, onSave }: { value: number; onSave: (n: number) => string[] }) {
  const [v, setV] = useState(String(value));
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSave(Number(v)); }}>
      <label>Autonomous system number (ASN)<input type="number" value={v} onChange={(e) => setV(e.target.value)} /></label>
      <button className="cmd" type="submit">Save ASN</button>
    </form>
  );
}

const LNG_MENU = [
  { key: "overview", label: "Overview" },
  { key: "configuration", label: "Configuration", group: "Settings" },
  { key: "connections", label: "Connections", group: "Settings" },
];

export function LocalGatewayPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const lng = localNetworkGateways(t).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  if (!lng) return <NotFound>Local network gateway not found.</NotFound>;
  const conns = vpnConnections(t).filter((c) => c.localNetworkGatewayId === id);
  const device = (t.vpnGateways ?? []).find((g) => g.publicIps.includes(lng.gatewayIp));
  return (
    <Blade crumbs={[{ label: "Local network gateways", to: href("localgateways") }, { label: lng.name }]} title={lng.name} type="Local network gateway" icon="i-lgw" menu={LNG_MENU} active={tab} base={["localgateways", id]}
      commands={<DeleteCmd what={lng.name} back={href("localgateways")}
        blocker={() => conns.length ? `Delete its connections first (${conns.map((c) => c.name).join(", ")}).` : null}
        onDelete={() => update((d) => { d.localNetworkGateways = (d.localNetworkGateways ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["IP address", <span className="mono">{lng.gatewayIp}</span>],
            ["Simulated VPN device at that IP", device ? <a href={href("vpngateways", device.id)}>{device.name}</a> : "none"],
            ["Address space", <span className="mono">{lng.addressPrefixes.join(", ") || "—"}</span>],
            ["BGP", lng.bgp ? `ASN ${lng.bgp.asn}, peer IP ${lng.bgp.peerIp}` : "Not configured"],
            ["Connections", conns.length],
          ]} />
          <p className="hint">A local network gateway describes the on-premises side: the public IP of its VPN device and the prefixes behind it. Its address space becomes static routes on every VPN gateway that connects to it.</p>
        </>
      )}
      {tab === "configuration" && (
        <>
          <Banner errors={errors} />
          <LngForm key={JSON.stringify(lng)} value={lng} submit="Save" onSubmit={(v) => { const e = tryUpdate((d) => { Object.assign(d.localNetworkGateways!.find((x) => x.id === id)!, v); }); setErrors(e); return e; }} />
        </>
      )}
      {tab === "connections" && <ConnectionsTable t={t} list={conns} />}
    </Blade>
  );
}

function LngForm({ value, submit, onSubmit }: { value: Omit<LocalNetworkGateway, "id">; submit: string; onSubmit: (v: Omit<LocalNetworkGateway, "id">) => string[] }) {
  const [name, setName] = useState(value.name);
  const [ip, setIp] = useState(value.gatewayIp);
  const [prefixes, setPrefixes] = useState(value.addressPrefixes.join(", "));
  const [bgp, setBgp] = useState(!!value.bgp);
  const [asn, setAsn] = useState(String(value.bgp?.asn ?? 65020));
  const [peerIp, setPeerIp] = useState(value.bgp?.peerIp ?? "");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSubmit({ name: name.trim(), gatewayIp: ip.trim(), addressPrefixes: splitList(prefixes), bgp: bgp ? { asn: Number(asn), peerIp: peerIp.trim() } : undefined }); }}>
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required disabled={submit === "Save"} /></label>
        <label>IP address (the VPN device's public IP)<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} required placeholder="203.0.113.221" /></label>
        <label>Address space(s)<input className="mono" value={prefixes} onChange={(e) => setPrefixes(e.target.value)} placeholder="192.168.0.0/16, 172.16.0.0/24" /></label>
        <Toggle label="Configure BGP settings" checked={bgp} onChange={setBgp} />
        {bgp && <label>Autonomous system number (ASN)<input type="number" value={asn} onChange={(e) => setAsn(e.target.value)} /></label>}
        {bgp && <label>BGP peer IP address<input className="mono" value={peerIp} onChange={(e) => setPeerIp(e.target.value)} placeholder="192.168.255.30" /></label>}
      </div>
      <p className="hint">With BGP you can leave the address space empty: the gateway adds a host route to the BGP peer IP itself, and anything else you list is added as static routes on top of what BGP learns. The ASN and peer IP must match the device (for a simulated site: the other VPN gateway's ASN and BGP peer IP).</p>
      <div className="actions"><button className="cmd primary" type="submit">{submit}</button></div>
    </form>
  );
}

const CN_MENU = [
  { key: "overview", label: "Overview" },
  { key: "configuration", label: "Configuration", group: "Settings" },
];

export function ConnectionPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const c = vpnConnections(t).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [key, setKey] = useState(c?.sharedKey ?? "");
  if (!c && (t.erConnections ?? []).some((x) => x.id === id)) return <ErConnectionPage id={id} tab={tab} />;
  if (!c) return <NotFound>Connection not found.</NotFound>;
  const st = connectionStatus(t, c);
  const edit = (fn: (x: VpnConnection) => void) => { const e = tryUpdate((d) => fn(d.vpnConnections!.find((x) => x.id === id)!)); setErrors(e); return e; };
  return (
    <Blade crumbs={[{ label: "Connections", to: href("connections") }, { label: c.name }]} title={c.name} type="Connection" icon="i-cn" menu={CN_MENU} active={tab} base={["connections", id]}
      commands={<DeleteCmd what={c.name} back={href("connections")} blocker={() => null}
        onDelete={() => update((d) => { d.vpnConnections = (d.vpnConnections ?? []).filter((x) => x.id !== id); })} />}>
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Connection type", "Site-to-site (IPsec)"],
            ["Virtual network gateway", <a href={href("vpngateways", c.vpnGatewayId)}>{gwName(t, c.vpnGatewayId)}</a>],
            ["Local network gateway", <a href={href("localgateways", c.localNetworkGatewayId)}>{lngName(t, c.localNetworkGatewayId)}</a>],
            ["Status", <ConnState t={t} c={c} />],
            ["Remote side", st.remoteGateway ? <><a href={href("vpngateways", st.remoteGateway.id)}>{st.remoteGateway.name}</a>{st.remoteConnection ? <> via <a href={href("connections", st.remoteConnection.id)}>{st.remoteConnection.name}</a></> : null}</> : "—"],
            ["BGP", c.enableBgp ? "Enabled" : "Disabled"],
            ["IKE protocol", "IKEv2"],
          ]} />
          <p className="hint">A tunnel comes up when the local network gateway points at a VPN device that has a connection back to this gateway's public IP with the same shared key. With BGP enabled on both connections (and both gateways, with different ASNs, and the local network gateways' BGP settings matching), the gateways exchange routes.</p>
        </>
      )}
      {tab === "configuration" && (
        <>
          <Banner errors={errors} />
          <form className="panel" onSubmit={(e) => { e.preventDefault(); edit((x) => { x.sharedKey = key; }); }}>
            <label>Shared key (PSK)<input className="mono" value={key} onChange={(e) => setKey(e.target.value)} /></label>
            <div className="actions"><button className="cmd primary" type="submit">Save</button></div>
          </form>
          <div className="panel">
            <Toggle label="BGP" checked={!!c.enableBgp} onChange={(v) => edit((x) => { x.enableBgp = v || undefined; })} />
          </div>
          <p className="hint">PacketWalk shows the shared key in plain text because it's a simulation: a real pre-shared key is a secret. Printable ASCII only, no spaces, hyphens or tildes.</p>
        </>
      )}
    </Blade>
  );
}

export function CreateVpnGateway({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const free = t.vnets.filter((v) => !(t.vpnGateways ?? []).some((g) => g.vnetId === v.id));
  const [name, setName] = useState(`vgw-${(t.vpnGateways?.length ?? 0) + 1}`);
  const [vnetId, setVnetId] = useState(free[0]?.id ?? "");
  const [sku, setSku] = useState<VpnGatewaySku>("VpnGw1AZ");
  const [prefix, setPrefix] = useState("");
  const [activeActive, setActiveActive] = useState(false);
  const [bgp, setBgp] = useState(false);
  const [asn, setAsn] = useState(String(VPN_GATEWAY_ASN));
  const [type, setType] = useState<"Vpn" | "ExpressRoute">("Vpn");
  const vnet = t.vnets.find((v) => v.id === vnetId);
  const existing = vnet?.subnets.find((s) => s.name === "GatewaySubnet");
  const picker = <label>Gateway type<select value={type} onChange={(e) => setType(e.target.value as "Vpn" | "ExpressRoute")}><option value="Vpn">VPN</option><option value="ExpressRoute">ExpressRoute</option></select></label>;
  if (type === "ExpressRoute") return <CreateErGateway onClose={onClose} typePicker={picker} />;
  return (
    <CreatePanel title="Create virtual network gateway" onClose={onClose} apply={() => tryUpdate((d) => {
      const v = d.vnets.find((x) => x.id === vnetId);
      if (!v) return;
      if (!v.subnets.some((x) => x.name === "GatewaySubnet")) v.subnets.push({ id: newId("snet"), name: "GatewaySubnet", prefix: prefix.trim() });
      const used = usedPublicIps(d);
      const ip1 = nextVpnPublicIp(used);
      used.add(ip1);
      const n = Number(asn);
      (d.vpnGateways ??= []).push({ id: newId("vgw"), name: name.trim(), ...placementLike(v), vnetId, sku, publicIps: activeActive ? [ip1, nextVpnPublicIp(used)] : [ip1], ...(activeActive ? { activeActive } : {}), ...(bgp ? { enableBgp: true } : {}), ...(n !== VPN_GATEWAY_ASN ? { asn: n } : {}) });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      {picker}
      <label>SKU<select value={sku} onChange={(e) => setSku(e.target.value as VpnGatewaySku)}>{NEW_VPN_SKUS.map((s) => <option key={s} value={s}>{s} ({VPN_SKUS[s].tunnels} tunnels, {VPN_SKUS[s].throughput})</option>)}</select></label>
      <label>Virtual network
        <select value={vnetId} onChange={(e) => setVnetId(e.target.value)}>{free.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
      </label>
      {existing ? <p className="hint">Uses {vnet!.name}/GatewaySubnet ({existing.prefix}).</p> : (
        <label>GatewaySubnet address range<input className="mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} required placeholder="10.0.255.0/27" /></label>
      )}
      <Toggle label="Enable active-active mode" checked={activeActive} onChange={setActiveActive} />
      <Toggle label="Configure BGP" checked={bgp} onChange={setBgp} />
      {bgp && <label>Autonomous system number (ASN)<input type="number" value={asn} onChange={(e) => setAsn(e.target.value)} /></label>}
      <p className="hint">Route-based VPN. GatewaySubnet must be /27 or larger, with no NSG and no 0.0.0.0/0 route. Public IPs are simulated from 203.0.113.220 up (two for active-active). One VPN gateway per virtual network.</p>
    </CreatePanel>
  );
}

export function CreateLocalGateway({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState(`lgw-${(t.localNetworkGateways?.length ?? 0) + 1}`);
  const [ip, setIp] = useState("");
  const [prefixes, setPrefixes] = useState("");
  const [bgp, setBgp] = useState(false);
  const [asn, setAsn] = useState("65020");
  const [peerIp, setPeerIp] = useState("");
  const rt = useRegionAndTag();
  return (
    <CreatePanel title="Create local network gateway" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.localNetworkGateways ??= []).push({ id: newId("lgw"), name: name.trim(), ...rt.meta, gatewayIp: ip.trim(), addressPrefixes: splitList(prefixes), ...(bgp ? { bgp: { asn: Number(asn), peerIp: peerIp.trim() } } : {}) });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>IP address (the VPN device's public IP)<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} required placeholder="203.0.113.221" /></label>
      <label>Address space(s)<input className="mono" value={prefixes} onChange={(e) => setPrefixes(e.target.value)} placeholder="192.168.0.0/16" /></label>
      <Toggle label="Configure BGP settings" checked={bgp} onChange={setBgp} />
      {bgp && <label>Autonomous system number (ASN)<input type="number" value={asn} onChange={(e) => setAsn(e.target.value)} /></label>}
      {bgp && <label>BGP peer IP address<input className="mono" value={peerIp} onChange={(e) => setPeerIp(e.target.value)} placeholder="192.168.255.30" /></label>}
      <p className="hint">To simulate an on-premises site, give another VNet a VPN gateway and use its public IP here; use its address space as this gateway's address space (or BGP).</p>
      {rt.fields}
    </CreatePanel>
  );
}

export function CreateConnection({ onClose, gatewayId }: { onClose: () => void; gatewayId?: string }) {
  const { topology: t, tryUpdate } = useStore();
  const gws = t.vpnGateways ?? [];
  const lngs = localNetworkGateways(t);
  const [name, setName] = useState(`cn-${(t.vpnConnections?.length ?? 0) + 1}`);
  const [gw, setGw] = useState(gatewayId ?? gws[0]?.id ?? "");
  const [lng, setLng] = useState(lngs[0]?.id ?? "");
  const [key, setKey] = useState("");
  const [bgp, setBgp] = useState(false);
  const [type, setType] = useState<"IPsec" | "ExpressRoute">("IPsec");
  const keyProblem = key ? sharedKeyProblem(key) : undefined;
  const place = usePlacement();
  const gwRegion = (gws.find((g) => g.id === gw) as { location?: string } | undefined)?.location;
  const picker = <label>Connection type<select value={type} onChange={(e) => setType(e.target.value as "IPsec" | "ExpressRoute")} disabled={!!gatewayId}><option value="IPsec">Site-to-site (IPsec)</option><option value="ExpressRoute">ExpressRoute</option></select></label>;
  if (type === "ExpressRoute") return <CreateErConnection onClose={onClose} typePicker={picker} />;
  return (
    <CreatePanel title="Create connection" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.vpnConnections ??= []).push({ id: newId("cn"), name: name.trim(), ...place.meta, ...(gwRegion ? { location: gwRegion } : {}), vpnGatewayId: gw, localNetworkGatewayId: lng, sharedKey: key, ...(bgp ? { enableBgp: true } : {}) });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      {picker}
      <label>Virtual network gateway<select value={gw} onChange={(e) => setGw(e.target.value)} disabled={!!gatewayId}>{gws.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
      <label>Local network gateway<select value={lng} onChange={(e) => setLng(e.target.value)}>{lngs.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.gatewayIp})</option>)}</select></label>
      <label>Shared key (PSK)<input className="mono" value={key} onChange={(e) => setKey(e.target.value)} required /></label>
      {keyProblem && <p className="hint">{keyProblem}</p>}
      <Toggle label="Enable BGP" checked={bgp} onChange={setBgp} />
      {!lngs.length && <p className="hint">Create a local network gateway first.</p>}
      {place.field}
    </CreatePanel>
  );
}
