import {
  circuitEdge, circuitRoutes, circuitServiceKey, edgeRoutes, erCircuits, erConnections, erConnectionStatus, erGatewayRoutes, erGatewayVnet, erGatewayVnets,
  ER_BANDWIDTHS, ER_GATEWAY_SKUS, ER_PEERING_LOCATIONS, ER_PREFIX_LIMIT, ER_PROVIDERS, gatewaySubnet, MICROSOFT_ASN, NEW_ER_SKUS, peeringAddresses,
  type ErCircuitFamily, type ErCircuitTier, type ErConnection, type ErGatewaySku, type ExpressRouteCircuit, type Topology,
  placementLike,
} from "@packetwalk/engine";
import { useState, type ReactNode } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, DeleteCmd, Empty, Essentials, Status, failTitle , NotFound } from "../ui";
import { CreatePanel, usePlacement, useRegionAndTag } from "./create";

const Banner = ({ errors }: { errors: string[] }) => errors.length > 0 ? <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div> : null;
const mbps = (n: number) => (n >= 1000 ? `${n / 1000} Gbps` : `${n} Mbps`);
const circuitName = (t: Topology, id: string) => erCircuits(t).find((c) => c.id === id)?.name ?? "(deleted)";
const erGwName = (t: Topology, id: string) => (t.erGateways ?? []).find((g) => g.id === id)?.name ?? "(deleted)";

function ErConnState({ t, c }: { t: Topology; c: ErConnection }) {
  const st = erConnectionStatus(t, c);
  return <><Status value={st.state === "Connected" ? "Connected" : "Not connected"} />{st.reason && <div className="hint">{st.reason}</div>}</>;
}

export function ErConnectionsTable({ t, list }: { t: Topology; list: ErConnection[] }) {
  if (!list.length) return <p className="hint">No connections.</p>;
  return (
    <div className="grid-wrap"><table className="grid">
      <thead><tr><th>Name</th><th>Virtual network gateway</th><th>Circuit</th><th>Status</th></tr></thead>
      <tbody>{list.map((c) => (
        <tr key={c.id}>
          <td><a href={href("connections", c.id)}>{c.name}</a></td>
          <td><a href={href("vpngateways", c.erGatewayId)}>{erGwName(t, c.erGatewayId)}</a></td>
          <td><a href={href("ercircuits", c.circuitId)}>{circuitName(t, c.circuitId)}</a></td>
          <td><ErConnState t={t} c={c} /></td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function EdgeSessions({ t, c }: { t: Topology; c: ExpressRouteCircuit }) {
  const e = circuitEdge(t, c);
  if (!e.sessions.length) return <p className="hint"><Status value="Not connected" /> {e.reason}</p>;
  return (
    <>
      <p>Edge router: {e.vm ? <a href={href("vms", e.vm.id, "networking")}>{e.vm.name}</a> : "none"} (AS {e.vm?.bgp?.asn})</p>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Link</th><th>Your router</th><th>Microsoft (MSEE)</th><th>BGP session</th></tr></thead>
        <tbody>{peeringAddresses(c).map((a) => {
          const s = e.sessions.find((x) => x.link === a.link);
          return <tr key={a.link}><td>{a.link}</td><td className="mono">{a.customer}</td><td className="mono">{a.microsoft} (AS {MICROSOFT_ASN})</td><td><Status value={s?.state === "Established" ? "Established" : "Idle"} />{s?.reason && <div className="hint">{s.reason}</div>}</td></tr>;
        })}</tbody>
      </table></div>
    </>
  );
}

const CKT_MENU = [
  { key: "overview", label: "Overview" },
  { key: "peerings", label: "Peerings", group: "Settings" },
  { key: "connections", label: "Connections", group: "Settings" },
  { key: "routes", label: "Route table", group: "Monitoring" },
];

export function ErCircuitPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const c = erCircuits(t).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  if (!c) return <NotFound>ExpressRoute circuit not found.</NotFound>;
  const edit = (fn: (x: ExpressRouteCircuit) => void) => { const e = tryUpdate((d) => fn(d.erCircuits!.find((x) => x.id === id)!)); setErrors(e); return e; };
  const conns = erConnections(t).filter((x) => x.circuitId === id);
  const p = c.privatePeering;
  return (
    <Blade crumbs={[{ label: "ExpressRoute circuits", to: href("ercircuits") }, { label: c.name }]} title={c.name} type="ExpressRoute circuit" icon="i-erc" menu={CKT_MENU} active={tab} base={["ercircuits", id]}
      commands={<DeleteCmd what={c.name} back={href("ercircuits")}
        blocker={() => conns.length ? `Delete its connections first (${conns.map((x) => x.name).join(", ")}).` : null}
        onDelete={() => update((d) => { d.erCircuits = (d.erCircuits ?? []).filter((x) => x.id !== id); })} />}>
      <Banner errors={errors} />
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Provider", c.serviceProvider],
            ["Peering location", c.peeringLocation],
            ["Bandwidth", mbps(c.bandwidthMbps)],
            ["SKU", `${c.tier}, ${c.family === "MeteredData" ? "Metered" : "Unlimited"} (up to ${ER_PREFIX_LIMIT[c.tier].toLocaleString()} private peering prefixes)`],
            ["Service key", <span className="mono">{c.serviceKey}</span>],
            ["Provider status", <><Status value={c.providerState === "Provisioned" ? "Provisioned" : "Not provisioned"} /> </>],
            ["Circuit status", <Status value="Enabled" />],
            ["Azure private peering", p ? `${p.primaryPrefix}, ${p.secondaryPrefix} · VLAN ${p.vlanId} · peer AS ${p.peerAsn}${p.state === "Disabled" ? " · disabled" : ""}` : "Not configured"],
            ["Connections", `${conns.length}`],
          ]} />
          <div className="commandbar">
            {c.providerState === "Provisioned"
              ? <Cmd onClick={() => edit((x) => { x.providerState = "NotProvisioned"; })}>Deprovision (simulated provider)</Cmd>
              : <Cmd primary onClick={() => edit((x) => { x.providerState = "Provisioned"; })}>Provision (simulated provider)</Cmd>}
          </div>
          <p className="hint">In Azure you give the service key to your connectivity provider, who sets up the circuit and changes the provider status to Provisioned. Only then can you configure Azure private peering and link virtual networks. PacketWalk has no provider, so the button above plays its part (it's refused while private peering is configured: remove the peering first).</p>
          <p className="hint">On-premises is simulated: a VM running BGP (VM Networking, "BGP router") stands in for your edge router. It peers with the two Microsoft edge (MSEE) addresses of the private peering, remote AS {MICROSOFT_ASN}, and needs IP forwarding to route between the circuit and the other on-premises subnets.</p>
        </>
      )}
      {tab === "peerings" && (
        <>
          <PrivatePeeringForm key={JSON.stringify(p ?? {})} c={c} onSave={(np) => edit((x) => { x.privatePeering = np; })} onDelete={() => edit((x) => { delete x.privatePeering; })} />
          {p && <><h3>BGP sessions</h3><EdgeSessions t={t} c={c} /></>}
          <p className="hint">Microsoft peering isn't simulated.</p>
        </>
      )}
      {tab === "connections" && (
        <>
          <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ Add</Cmd></div>
          {adding && <CreateErConnection circuitId={id} onClose={() => setAdding(false)} />}
          <ErConnectionsTable t={t} list={conns} />
          <p className="hint">Each connection links an ExpressRoute gateway (and so its virtual network, plus spokes that use it through gateway transit) to this circuit. VNets linked to the same circuit don't reach each other through it: VNet-to-VNet over a circuit is off by default, and peering is the recommended way.</p>
        </>
      )}
      {tab === "routes" && (
        <>
          <h3>Learned from your edge router (private peering)</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Network</th><th>Next hop</th><th>AS path</th><th>Status</th></tr></thead>
            <tbody>{circuitRoutes(t, c).map((r, i) => <tr key={i} className={r.rejected ? "dim" : ""}><td className="mono">{r.prefix}</td><td className="mono">{r.nextHop}</td><td className="mono">{r.asPath.join(" ")}</td><td>{r.rejected ? `Rejected: ${r.rejected}` : "Valid"}</td></tr>)}</tbody>
          </table></div>
          {!circuitRoutes(t, c).length && <p className="hint">Nothing learned: {circuitEdge(t, c).reason ?? "the BGP sessions are down"}.</p>}
          <h3>Advertised to your edge router</h3>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Network</th><th>Next hop (MSEE)</th><th>From gateway</th></tr></thead>
            <tbody>{edgeRoutes(t, c).map((r) => <tr key={r.prefix}><td className="mono">{r.prefix}</td><td className="mono">{r.nextHop}</td><td><a href={href("vpngateways", r.gateway.id)}>{r.gateway.name}</a></td></tr>)}</tbody>
          </table></div>
          <p className="hint">Microsoft advertises the address spaces of the linked virtual networks. On-premises routes reach the linked VNets' subnets as "Virtual network gateway" routes.</p>
        </>
      )}
    </Blade>
  );
}

function PrivatePeeringForm({ c, onSave, onDelete }: { c: ExpressRouteCircuit; onSave: (p: NonNullable<ExpressRouteCircuit["privatePeering"]>) => string[]; onDelete: () => void }) {
  const p = c.privatePeering;
  const [asn, setAsn] = useState(String(p?.peerAsn ?? 65020));
  const [primary, setPrimary] = useState(p?.primaryPrefix ?? "");
  const [secondary, setSecondary] = useState(p?.secondaryPrefix ?? "");
  const [vlan, setVlan] = useState(String(p?.vlanId ?? 100));
  const [enabled, setEnabled] = useState(p?.state !== "Disabled");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); onSave({ peerAsn: Number(asn), primaryPrefix: primary.trim(), secondaryPrefix: secondary.trim(), vlanId: Number(vlan), ...(enabled ? {} : { state: "Disabled" as const }) }); }}>
      <h3>Azure private peering {p ? <Status value={p.state === "Disabled" ? "Disabled" : "Provisioned"} /> : null}</h3>
      {c.providerState !== "Provisioned" && <p className="hint">The provider hasn't provisioned this circuit yet, so peering can't be configured (Overview: "Provision (simulated provider)").</p>}
      <label>Peer ASN (your edge router)<input type="number" value={asn} onChange={(e) => setAsn(e.target.value)} required /></label>
      <label>Primary subnet (/30)<input className="mono" value={primary} onChange={(e) => setPrimary(e.target.value)} placeholder="172.16.0.0/30" required /></label>
      <label>Secondary subnet (/30)<input className="mono" value={secondary} onChange={(e) => setSecondary(e.target.value)} placeholder="172.16.0.4/30" required /></label>
      <label>VLAN ID<input type="number" value={vlan} onChange={(e) => setVlan(e.target.value)} required /></label>
      <label className="inline-check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enable IPv4 peering</label>
      <div className="actions"><button className="cmd primary" type="submit">Save</button>{p && <button className="cmd" type="button" onClick={onDelete}>Delete peering</button>}</div>
      <p className="hint">Two /30 subnets that don't overlap any virtual network: in each, the first address is your router and the second is Microsoft's (so 172.16.0.0/30 gives you .1 and Microsoft .2). Microsoft is AS {MICROSOFT_ASN}; ASNs 65515-65520 are reserved. 16-bit and 32-bit ASNs work.</p>
    </form>
  );
}

const ERGW_MENU = [
  { key: "overview", label: "Overview" },
  { key: "configuration", label: "Configuration", group: "Settings" },
  { key: "connections", label: "Connections", group: "Settings" },
  { key: "routes", label: "Learned routes", group: "Monitoring" },
];

export function ErGatewayPage({ id, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, update, tryUpdate } = useStore();
  const gw = (t.erGateways ?? []).find((x) => x.id === id);
  const [errors, setErrors] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  if (!gw) return <NotFound>Virtual network gateway not found.</NotFound>;
  const vnet = erGatewayVnet(t, gw);
  const sub = gatewaySubnet(t, gw.vnetId);
  const spec = ER_GATEWAY_SKUS[gw.sku];
  const conns = erConnections(t).filter((c) => c.erGatewayId === id);
  const up = conns.filter((c) => erConnectionStatus(t, c).state === "Connected").length;
  const routes = erGatewayRoutes(t, gw);
  return (
    <Blade crumbs={[{ label: "Virtual network gateways", to: href("vpngateways") }, { label: gw.name }]} title={gw.name} type="Virtual network gateway" icon="i-vgw" menu={ERGW_MENU} active={tab} base={["vpngateways", id]}
      commands={<DeleteCmd what={gw.name} back={href("vpngateways")}
        blocker={() => conns.length ? `Delete its connections first (${conns.map((c) => c.name).join(", ")}).` : null}
        onDelete={() => update((d) => { d.erGateways = (d.erGateways ?? []).filter((x) => x.id !== id); })} />}>
      <Banner errors={errors} />
      {tab === "overview" && (
        <>
          <Essentials rows={[
            ["Virtual network", vnet ? <a href={href("vnets", vnet.id)}>{vnet.name}</a> : "—"],
            ["Gateway subnet", sub ? `GatewaySubnet (${sub.prefix})` : "missing"],
            ["Gateway type", "ExpressRoute"],
            ["SKU", spec ? `${gw.sku} (up to ${spec.connections} circuit connections, ${mbps(spec.mbps)}, ${spec.routes.toLocaleString()} learned routes${spec.fastPath ? ", FastPath" : ""})` : gw.sku],
            ["Public IP address", "Auto-assigned (managed by Microsoft)"],
            ["Connections", `${up} of ${conns.length} connected`],
            ["Provisioning state", <Status value="Succeeded" />],
          ]} />
          <p className="hint">Subnets in {erGatewayVnets(t, gw).map((v) => v.name).join(", ") || "its VNet"} get a "Virtual network gateway" route for every on-premises prefix learned over a connected circuit. A user-defined route can't send traffic to an ExpressRoute gateway: with ExpressRoute, routes come from BGP. When a VPN gateway in the same VNet learns the same prefix, the ExpressRoute path wins (longest prefix still comes first).</p>
        </>
      )}
      {tab === "configuration" && (
        <div className="panel">
          <label>SKU
            <select value={gw.sku} onChange={(e) => setErrors(tryUpdate((d) => { d.erGateways!.find((x) => x.id === id)!.sku = e.target.value as ErGatewaySku; }))}>
              {(Object.keys(ER_GATEWAY_SKUS) as ErGatewaySku[]).filter((s) => ER_GATEWAY_SKUS[s].az === spec?.az).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          <p className="hint">You can resize within the same family (availability-zone SKUs, or the older Standard / HighPerformance / UltraPerformance). Moving between families needs Azure's gateway migration or a new gateway.</p>
        </div>
      )}
      {tab === "connections" && (
        <>
          <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ Add</Cmd></div>
          {adding && <CreateErConnection gatewayId={id} onClose={() => setAdding(false)} />}
          <ErConnectionsTable t={t} list={conns} />
        </>
      )}
      {tab === "routes" && (
        <>
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Network</th><th>Circuit</th><th>Connection</th><th>AS path</th></tr></thead>
            <tbody>{routes.map((r) => <tr key={r.prefix}><td className="mono">{r.prefix}</td><td><a href={href("ercircuits", r.circuit.id)}>{r.circuit.name}</a></td><td>{r.connection.name}</td><td className="mono">{r.asPath.join(" ")}</td></tr>)}</tbody>
          </table></div>
          {!routes.length && <p className="hint">No routes: no connected circuit has a BGP session with an edge router advertising prefixes.</p>}
        </>
      )}
    </Blade>
  );
}

export function ErConnectionPage({ id }: { id: string; tab?: string }) {
  const { topology: t, update } = useStore();
  const c = erConnections(t).find((x) => x.id === id);
  if (!c) return <NotFound>Connection not found.</NotFound>;
  return (
    <Blade crumbs={[{ label: "Connections", to: href("connections") }, { label: c.name }]} title={c.name} type="Connection" icon="i-cn" menu={[{ key: "overview", label: "Overview" }]} active="overview" base={["connections", id]}
      commands={<DeleteCmd what={c.name} back={href("connections")} blocker={() => null}
        onDelete={() => update((d) => { d.erConnections = (d.erConnections ?? []).filter((x) => x.id !== id); })} />}>
      <Essentials rows={[
        ["Connection type", "ExpressRoute"],
        ["Virtual network gateway", <a href={href("vpngateways", c.erGatewayId)}>{erGwName(t, c.erGatewayId)}</a>],
        ["ExpressRoute circuit", <a href={href("ercircuits", c.circuitId)}>{circuitName(t, c.circuitId)}</a>],
        ["Status", <ErConnState t={t} c={c} />],
      ]} />
      <p className="hint">The link works once the circuit is provisioned by the provider and has Azure private peering. Routes then flow when the edge router's BGP sessions are up.</p>
    </Blade>
  );
}

export function CreateErCircuit({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [name, setName] = useState(`er-${(t.erCircuits?.length ?? 0) + 1}`);
  const [loc, setLoc] = useState(ER_PEERING_LOCATIONS[0]);
  const [bw, setBw] = useState(1000);
  const [tier, setTier] = useState<ErCircuitTier>("Standard");
  const [family, setFamily] = useState<ErCircuitFamily>("MeteredData");
  const rt = useRegionAndTag();
  return (
    <CreatePanel title="Create ExpressRoute circuit" onClose={onClose} apply={() => tryUpdate((d) => {
      const cid = newId("erc");
      (d.erCircuits ??= []).push({ id: cid, name: name.trim(), ...rt.meta, serviceProvider: ER_PROVIDERS[0], peeringLocation: loc, bandwidthMbps: bw, tier, family, serviceKey: circuitServiceKey(cid), providerState: "NotProvisioned" });
    })}>
      <label>Circuit name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <label>Provider<select disabled><option>{ER_PROVIDERS[0]}</option></select></label>
      <label>Peering location<select value={loc} onChange={(e) => setLoc(e.target.value)}>{ER_PEERING_LOCATIONS.map((l) => <option key={l}>{l}</option>)}</select></label>
      <label>Bandwidth<select value={bw} onChange={(e) => setBw(Number(e.target.value))}>{ER_BANDWIDTHS.map((b) => <option key={b} value={b}>{mbps(b)}</option>)}</select></label>
      <label>SKU<select value={tier} onChange={(e) => setTier(e.target.value as ErCircuitTier)}>{(["Local", "Standard", "Premium"] as ErCircuitTier[]).map((s) => <option key={s}>{s}</option>)}</select></label>
      <label>Billing model<select value={family} onChange={(e) => setFamily(e.target.value as ErCircuitFamily)}><option value="MeteredData">Metered</option><option value="UnlimitedData">Unlimited</option></select></label>
      <p className="hint">The circuit starts "Not provisioned": the (simulated) provider provisions it from its Overview, then you configure Azure private peering.</p>
      {rt.fields}
    </CreatePanel>
  );
}

export function CreateErGateway({ onClose, typePicker }: { onClose: () => void; typePicker?: ReactNode }) {
  const { topology: t, tryUpdate } = useStore();
  const free = t.vnets.filter((v) => !(t.erGateways ?? []).some((g) => g.vnetId === v.id));
  const [name, setName] = useState(`ergw-${(t.erGateways?.length ?? 0) + 1}`);
  const [vnetId, setVnetId] = useState(free[0]?.id ?? "");
  const [sku, setSku] = useState<ErGatewaySku>("ErGw1AZ");
  const [prefix, setPrefix] = useState("");
  const vnet = t.vnets.find((v) => v.id === vnetId);
  const existing = vnet?.subnets.find((s) => s.name === "GatewaySubnet");
  return (
    <CreatePanel title="Create virtual network gateway" onClose={onClose} apply={() => tryUpdate((d) => {
      const v = d.vnets.find((x) => x.id === vnetId);
      if (!v) return;
      if (!v.subnets.some((x) => x.name === "GatewaySubnet")) v.subnets.push({ id: newId("snet"), name: "GatewaySubnet", prefix: prefix.trim() });
      (d.erGateways ??= []).push({ id: newId("ergw"), name: name.trim(), ...placementLike(v), vnetId, sku });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      {typePicker}
      <label>SKU<select value={sku} onChange={(e) => setSku(e.target.value as ErGatewaySku)}>{NEW_ER_SKUS.map((s) => <option key={s} value={s}>{s} ({ER_GATEWAY_SKUS[s].connections} circuits, {mbps(ER_GATEWAY_SKUS[s].mbps)})</option>)}</select></label>
      <label>Virtual network
        <select value={vnetId} onChange={(e) => setVnetId(e.target.value)}>{free.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
      </label>
      {existing ? <p className="hint">Uses {vnet!.name}/GatewaySubnet ({existing.prefix}).</p> : (
        <label>GatewaySubnet address range<input className="mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} required placeholder="10.0.255.0/27" /></label>
      )}
      <p className="hint">GatewaySubnet should be /27 or larger (it must be, to share it with a VPN gateway), with no NSG and no 0.0.0.0/0 route. One ExpressRoute gateway per virtual network; the public IP is auto-assigned and managed by Microsoft.</p>
    </CreatePanel>
  );
}

export function CreateErConnection({ onClose, gatewayId, circuitId, typePicker }: { onClose: () => void; gatewayId?: string; circuitId?: string; typePicker?: ReactNode }) {
  const { topology: t, tryUpdate } = useStore();
  const gws = t.erGateways ?? [];
  const ckts = erCircuits(t);
  const [name, setName] = useState(`cn-er-${(t.erConnections?.length ?? 0) + 1}`);
  const [gw, setGw] = useState(gatewayId ?? gws[0]?.id ?? "");
  const [ckt, setCkt] = useState(circuitId ?? ckts[0]?.id ?? "");
  const place = usePlacement();
  const gwRegion = (gws.find((g) => g.id === gw) as { location?: string } | undefined)?.location;
  return (
    <CreatePanel title="Create connection" onClose={onClose} apply={() => tryUpdate((d) => {
      (d.erConnections ??= []).push({ id: newId("cn"), name: name.trim(), ...place.meta, ...(gwRegion ? { location: gwRegion } : {}), erGatewayId: gw, circuitId: ckt });
    })}>
      <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      {typePicker ?? <label>Connection type<select disabled><option>ExpressRoute</option></select></label>}
      <label>Virtual network gateway<select value={gw} onChange={(e) => setGw(e.target.value)} disabled={!!gatewayId}>{gws.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
      <label>ExpressRoute circuit<select value={ckt} onChange={(e) => setCkt(e.target.value)} disabled={!!circuitId}>{ckts.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.peeringLocation})</option>)}</select></label>
      {!gws.length && <p className="hint">Create an ExpressRoute virtual network gateway first.</p>}
      {!ckts.length && <p className="hint">Create an ExpressRoute circuit first.</p>}
      {place.field}
    </CreatePanel>
  );
}
