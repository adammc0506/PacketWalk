// Direct Connect: connections, private and transit virtual interfaces and Direct Connect gateways. Names and steps follow https://docs.aws.amazon.com/directconnect/latest/UserGuide/ (create-private-vif.html, create-transit-vif-for-gateway.html, virtualgateways.html, direct-connect-transit-gateways.html and the pages they link to).
// What's outside AWS is simulated and says so: the cross connect, the router on premises, and the network behind it, which is the one of a customer gateway.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Refusal, ResourceLink, useAction } from "../ui";

const blocks = (text: string) => text.split(/[\s,]+/).filter(Boolean);
const speed = (b: string) => b.replace("Gbps", " Gbps");
const Links = ({ page, of, none }: { page: string; of: aws.Resource[]; none: string }) => <>{of.length ? of.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page={page} of={r} /></span>) : none}</>;
const vifState = (t: aws.AwsTopology, v: aws.VirtualInterface) => (aws.vifUp(t, v) ? "available" : "down");
/** The gateway a virtual interface ends at. */
const End = ({ of: v }: { of: aws.VirtualInterface }) => {
  const { topology: t } = useAwsStore();
  return v.dxGatewayId ? <ResourceLink page="dxgateways" of={t.dxGateways.find((g) => g.id === v.dxGatewayId)} /> : <ResourceLink page="vpngateways" of={t.vpnGateways.find((g) => g.id === v.vpnGatewayId)} />;
};

// ---- Connections

export function DxConnectionsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Direct Connect connections" }]} title="Direct Connect connections" type="Your own line to AWS, past the internet" icon="i-dx"
      commands={<Cmd onClick={() => setCreating(true)}>Create connection</Cmd>}>
      <Equivalent cloud="aws" page="directconnect" />
      {creating && <CreateConnection onClose={() => setCreating(false)} />}
      {t.dxConnections.length === 0 ? <Empty>No connections yet. A connection is a port on an AWS router in a Direct Connect location. <a href={awsHref("virtualinterfaces")}>Virtual interfaces</a> on it then lead to your VPCs.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>ID</th><th>State</th><th>Location</th><th>Port speed</th><th>Virtual interfaces</th></tr></thead>
            <tbody>
              {t.dxConnections.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td className="mono"><a href={awsHref("directconnect", c.id)}>{c.id}</a></td>
                  <td>{aws.dxConnectionState(c)}</td>
                  <td className="mono">{c.location}</td>
                  <td>{speed(c.bandwidth)}</td>
                  <td>{aws.vifsOfConnection(t, c.id).length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateConnection({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [location, setLocation] = useState(aws.DX_LOCATION);
  const [bandwidth, setBandwidth] = useState<aws.DxConnection["bandwidth"]>("1Gbps");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((t) => aws.createDxConnection(t, { name, location, bandwidth })); if (id) window.location.hash = awsHref("directconnect", String(id)); }}>
      <h2>Create connection</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Connection name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="london-1" required /></label>
        <label>Location code<input className="mono" value={location} onChange={(e) => setLocation(e.target.value)} required /></label>
        <label>Port speed<select value={bandwidth} onChange={(e) => setBandwidth(e.target.value as typeof bandwidth)}>{aws.DX_BANDWIDTHS.map((b) => <option key={b} value={b}>{speed(b)}</option>)}</select></label>
      </div>
      <p className="hint">{aws.DX_LOCATION} is Equinix LD5 in Slough, near London. This is a dedicated connection, a whole port. Neither the location nor the speed can be changed later. Hosted connections, link aggregation groups and MACsec aren't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create connection</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function DxConnectionPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const c = t.dxConnections.find((x) => x.id === id);
  if (!c) return <AwsNotFound what="connection" page="directconnect" list="Direct Connect connections" />;
  const vifs = aws.vifsOfConnection(t, id);
  return (
    <AwsBlade page="directconnect" list="Direct Connect connections" resource={c} type="Connection" icon="i-dx" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<DeleteButton label="Delete connection" back={awsHref("directconnect")} run={run} action={(d) => aws.deleteDxConnection(d, id)} confirmText={`Delete ${aws.labelOf(c)}? What a carrier or the data centre charges for the line and the cross connect is a separate matter.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Connection ID", <span className="mono">{c.id}</span>],
            ["State", aws.dxConnectionState(c)],
            ["Location", <span className="mono">{c.location}</span>],
            ["Port speed", speed(c.bandwidth)],
            ["Virtual interfaces", <Links page="virtualinterfaces" of={vifs} none="None" />],
          ]} />
          <section className="panel aws-after">
            <h2>Cross connect (simulated)</h2>
            <label className="aws-tick"><input type="checkbox" className="aws-check" checked={c.linkUp} onChange={(e) => run((d) => aws.setDxLink(d, id, e.target.checked))} /> The cross connect is in place and the link is up</label>
            <p className="hint">On AWS it can take 72 business hours before the port is there. You then download a letter of authorization (LOA-CFA), with which the data centre runs a cable from your router, or your carrier's, to AWS's. Ticking the box stands for all of that, and clearing it for a failure of the line.</p>
          </section>
          {c.linkUp && !vifs.length && <p>The link is up, but nothing can use it yet. <a href={awsHref("virtualinterfaces")}>Create a virtual interface</a></p>}
          <p className="hint">One connection is one cable to one AWS router, so when it fails, everything on it is down. A second connection or a Site-to-Site VPN can take over: AWS prefers Direct Connect while it works.</p>
        </>
      )}
    </AwsBlade>
  );
}

// ---- Virtual interfaces

export function VirtualInterfacesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Virtual interfaces" }]} title="Virtual interfaces" type="What a Direct Connect connection carries" icon="i-dx"
      commands={<Cmd onClick={() => setCreating(true)}>Create virtual interface</Cmd>}>
      {creating && <CreateVif onClose={() => setCreating(false)} />}
      {t.virtualInterfaces.length === 0 ? <Empty>No virtual interfaces yet. A private one leads from a <a href={awsHref("directconnect")}>connection</a> to one VPC's <a href={awsHref("vpngateways")}>virtual private gateway</a>, or through a <a href={awsHref("dxgateways")}>Direct Connect gateway</a> to those of up to 20. A transit one leads through a Direct Connect gateway to <a href={awsHref("transitgateways")}>transit gateways</a>.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>ID</th><th>Type</th><th>State</th><th>VLAN</th><th>Connection</th><th>Gateway</th></tr></thead>
            <tbody>
              {t.virtualInterfaces.map((v) => (
                <tr key={v.id}>
                  <td>{v.name}</td>
                  <td className="mono"><a href={awsHref("virtualinterfaces", v.id)}>{v.id}</a></td>
                  <td>{v.type ?? "private"}</td>
                  <td>{vifState(t, v)}</td>
                  <td>{v.vlan}</td>
                  <td><ResourceLink page="directconnect" of={aws.dxConnectionOf(t, v)} /></td>
                  <td><End of={v} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateVif({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [connection, setConnection] = useState(t.dxConnections[0]?.id ?? "");
  const [transit, setTransit] = useState(aws.dxAssociationsOf(t, t.dxGateways[0]?.id).length > 0);
  const [end, setEnd] = useState((t.dxGateways[0] ?? t.vpnGateways[0])?.id ?? "");
  const [typed, setVlan] = useState<string>();
  const [asn, setAsn] = useState(String(aws.DEFAULT_CUSTOMER_ASN));
  const [site, setSite] = useState(t.customerGateways[0]?.id ?? "");
  const missing: ReactNode[] = [
    ...(t.dxConnections.length ? [] : [<a href={awsHref("directconnect")}>a connection</a>]),
    ...(t.dxGateways.length || t.vpnGateways.length ? [] : [<><a href={awsHref("dxgateways")}>a Direct Connect gateway</a> or <a href={awsHref("vpngateways")}>a virtual private gateway</a></>]),
    ...(t.customerGateways.length ? [] : [<><a href={awsHref("customergateways")}>a customer gateway</a>, for the simulated network behind it (AWS itself doesn't need one here)</>]),
  ];
  if (missing.length) return (
    <div className="panel">
      <p>A virtual interface joins your router to a gateway. First create:</p>
      <ul>{missing.map((m, i) => <li key={i}>{m}</li>)}</ul>
      <button className="cmd" type="button" onClick={onClose}>Close</button>
    </div>
  );
  let free = 101;
  while (aws.vifsOfConnection(t, connection).some((v) => v.vlan === free)) free++;
  const vlan = typed ?? String(free);
  // A transit one can't end at a virtual private gateway.
  const to = transit && end.startsWith("vgw-") ? t.dxGateways[0]?.id ?? "" : end;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const base = { name, connectionId: connection, vlan: Number(vlan), bgpAsn: Number(asn), customerGatewayId: site }; const id = run((d) => (transit ? aws.createTransitVif(d, { ...base, dxGatewayId: to }) : aws.createPrivateVif(d, { ...base, ...(to.startsWith("vgw-") ? { vpnGatewayId: to } : { dxGatewayId: to }) }))); if (id) window.location.hash = awsHref("virtualinterfaces", String(id)); }}>
      <h2>Create {transit ? "transit" : "private"} virtual interface</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Type<select value={transit ? "transit" : "private"} onChange={(e) => setTransit(e.target.value === "transit")}><option value="private">Private</option><option value="transit" disabled={!t.dxGateways.length}>Transit</option></select></label>
        <label>Virtual interface name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="to-vpcs" required /></label>
        <label>Connection<select value={connection} onChange={(e) => setConnection(e.target.value)}>{t.dxConnections.map((c) => <option key={c.id} value={c.id}>{aws.labelOf(c)}</option>)}</select></label>
        <label>Gateway<select value={to} onChange={(e) => setEnd(e.target.value)}>
          {t.dxGateways.length > 0 && <optgroup label="Direct Connect gateway">{t.dxGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</optgroup>}
          {!transit && t.vpnGateways.length > 0 && <optgroup label="Virtual private gateway">{t.vpnGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</optgroup>}
        </select></label>
        <label>VLAN<input className="mono" inputMode="numeric" value={vlan} onChange={(e) => setVlan(e.target.value)} required /></label>
        <label>BGP ASN<input className="mono" inputMode="numeric" value={asn} onChange={(e) => setAsn(e.target.value)} required /></label>
        <label>Network on premises (simulated)<select value={site} onChange={(e) => setSite(e.target.value)}>{t.customerGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</select></label>
      </div>
      <p className="hint">{transit ? "A transit virtual interface leads to the transit gateways of its Direct Connect gateway, and so to every VPC they attach." : "A private virtual interface leads to virtual private gateways, each with one VPC."} One Direct Connect gateway can't have both kinds.</p>
      <p className="hint">The VLAN separates this virtual interface from others on the same connection. The ASN is your router's, and has to differ from the gateway's. The last field isn't on the AWS form: it says which of PacketWalk's simulated networks your router belongs to. Public virtual interfaces aren't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create virtual interface</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const VIF_TABS = [{ key: "details", label: "Details" }, { key: "routes", label: "Routes" }];

export function VirtualInterfacePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const v = t.virtualInterfaces.find((x) => x.id === id);
  if (!v) return <AwsNotFound what="virtual interface" page="virtualinterfaces" list="Virtual interfaces" />;
  const line = aws.dxConnectionOf(t, v), site = aws.siteOf(t, v), up = aws.vifUp(t, v), sent = aws.advertisedOver(t, v);
  const vpcOf = (gatewayId?: string) => t.vpcs.find((x) => x.id === t.vpnGateways.find((g) => g.id === gatewayId)?.vpcId);
  return (
    <AwsBlade page="virtualinterfaces" list="Virtual interfaces" resource={v} type={v.type === "transit" ? "Transit virtual interface" : "Private virtual interface"} icon="i-dx" tabs={VIF_TABS} tab={tab}
      actions={<DeleteButton label="Delete virtual interface" back={awsHref("virtualinterfaces")} run={run} action={(d) => aws.deleteVif(d, id)} confirmText={`Delete ${aws.labelOf(v)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Virtual interface ID", <span className="mono">{v.id}</span>],
            ["State", vifState(t, v)],
            ["Connection", <ResourceLink page="directconnect" of={line} />],
            [v.dxGatewayId ? "Direct Connect gateway" : "Virtual private gateway", <End of={v} />],
            ["VLAN", v.vlan],
            ["BGP ASN", v.bgpAsn],
            ["Your router peer IP", <span className="mono">{v.customerAddress}</span>],
            ["Amazon router peer IP", <span className="mono">{v.amazonAddress}</span>],
            ["Network on premises (simulated)", <ResourceLink page="customergateways" of={site} />],
          ]} />
          <section className="panel aws-after">
            <h2>Your router (simulated)</h2>
            <label className="aws-tick"><input type="checkbox" className="aws-check" checked={v.bgpUp} onChange={(e) => run((d) => aws.setVifBgp(d, id, e.target.checked))} /> The router is configured for the VLAN and the BGP session</label>
            <p className="hint">On AWS you download a sample configuration for your router here. Ticking the box stands for having done that.</p>
          </section>
          {!line?.linkUp && <div className="banner">The connection has no link, so there's no BGP session either. <a href={awsHref("directconnect", v.connectionId)}>Go to the connection</a></div>}
          {up && <p>The virtual interface can carry traffic. <a href={awsHref("customergateways", v.customerGatewayId, "test")}>Test it from on premises</a></p>}
        </>
      )}
      {tab === "routes" && (
        <>
          {!up && <div className="banner">The virtual interface is down, so nothing is advertised at the moment. This is what will be.</div>}
          <h2 className="section-title">AWS to your router</h2>
          {sent.length === 0 ? <Empty>Nothing. {v.dxGatewayId ? <>No VPC is behind the Direct Connect gateway yet. <a href={awsHref("dxgateways", v.dxGatewayId, "associations")}>Associate a {v.type === "transit" ? "transit" : "virtual private"} gateway</a></> : "The virtual private gateway isn't attached to a VPC."}</Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Prefix</th><th>{v.type === "transit" ? "Transit gateway" : "VPC"}</th><th>Advertised</th></tr></thead>
                <tbody>{sent.map((r) => <tr key={`${r.vpnGatewayId ?? r.transitGatewayId} ${r.destination}`}><td className="mono">{r.destination}</td><td>{r.transitGatewayId ? <ResourceLink page="transitgateways" of={t.transitGateways.find((g) => g.id === r.transitGatewayId)} /> : <ResourceLink page="vpcs" of={vpcOf(r.vpnGatewayId)} />}</td><td>{r.filtered ? "No: not in the allowed prefixes" : "Yes"}</td></tr>)}</tbody>
              </table>
            </div>
          )}
          <h2 className="section-title">Your router to AWS</h2>
          <p className="mono">{aws.siteCidrsOf(t, v).join(", ") || "Nothing: the network on premises has no CIDR blocks"}</p>
          <p className="hint">All of this is by BGP. {v.type === "transit" ? "What AWS sends are the allowed prefixes of the Direct Connect gateway, exactly as they're written there. The transit gateway's route tables get your router's prefixes from its attachment, with propagation." : "The VPC's route tables get your router's prefixes with route propagation from the virtual private gateway."} For the same prefix, AWS prefers Direct Connect over a VPN connection, and PacketWalk's router is set to do so too. A more specific prefix always wins.</p>
        </>
      )}
    </AwsBlade>
  );
}

// ---- Direct Connect gateways

export function DxGatewaysPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Direct Connect gateways" }]} title="Direct Connect gateways" type="One virtual interface for many VPCs, in any Region" icon="i-dxg"
      commands={<Cmd onClick={() => setCreating(true)}>Create Direct Connect gateway</Cmd>}>
      {creating && <CreateDxGateway onClose={() => setCreating(false)} />}
      {t.dxGateways.length === 0 ? <Empty>No Direct Connect gateways yet. One joins private virtual interfaces to the virtual private gateways of several VPCs, or transit virtual interfaces to transit gateways.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>ID</th><th>Amazon side ASN</th><th>Virtual interfaces</th><th>Associated gateways</th></tr></thead>
            <tbody>
              {t.dxGateways.map((g) => (
                <tr key={g.id}>
                  <td>{g.name}</td>
                  <td className="mono"><a href={awsHref("dxgateways", g.id)}>{g.id}</a></td>
                  <td>{g.amazonSideAsn}</td>
                  <td>{aws.vifsOfDxGateway(t, g.id).length}</td>
                  <td>{g.associations.length + aws.dxAssociationsOf(t, g.id).length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateDxGateway({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [asn, setAsn] = useState(String(aws.DEFAULT_AMAZON_ASN));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((t) => aws.createDxGateway(t, { name, amazonSideAsn: Number(asn) })); if (id) window.location.hash = awsHref("dxgateways", String(id)); }}>
      <h2>Create Direct Connect gateway</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="to-all-vpcs" required /></label>
        <label>Amazon side ASN<input className="mono" inputMode="numeric" value={asn} onChange={(e) => setAsn(e.target.value)} required /></label>
      </div>
      <p className="hint">64512 to 65534, or 4200000000 to 4294967294, and not your router's own. For transit gateways, not {aws.TGW_ASN} either: that's the default of a transit gateway, the one PacketWalk's always have, and the two have to differ. It can't be changed later. A Direct Connect gateway belongs to no Region.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create Direct Connect gateway</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const DXG_TABS = [{ key: "details", label: "Details" }, { key: "associations", label: "Gateway associations" }];

export function DxGatewayPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const g = t.dxGateways.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="Direct Connect gateway" page="dxgateways" list="Direct Connect gateways" />;
  const vgws = t.vpnGateways.filter((x) => g.associations.some((a) => a.vpnGatewayId === x.id));
  const hubs = aws.dxAssociationsOf(t, id);
  return (
    <AwsBlade page="dxgateways" list="Direct Connect gateways" resource={g} type="Direct Connect gateway" icon="i-dxg" tabs={DXG_TABS} tab={tab}
      actions={<DeleteButton label="Delete Direct Connect gateway" back={awsHref("dxgateways")} run={run} action={(d) => aws.deleteDxGateway(d, id)} confirmText={`Delete ${aws.labelOf(g)}?`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab !== "tags" && aws.dxGatewayWarnings(t, g).map((w) => <div key={w} className="banner warn">{w}</div>)}
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["ID", <span className="mono">{g.id}</span>],
            ["Amazon side ASN", g.amazonSideAsn],
            ["Virtual interfaces", <Links page="virtualinterfaces" of={aws.vifsOfDxGateway(t, id)} none="None" />],
            ["Virtual private gateways", <Links page="vpngateways" of={vgws} none="None" />],
            ["Transit gateways", <Links page="transitgateways" of={t.transitGateways.filter((x) => hubs.some((a) => a.transitGatewayId === x.id))} none="None" />],
          ]} />
          {!vgws.length && !hubs.length && <p className="aws-after">No VPC is behind it yet. <a href={awsHref("dxgateways", id, "associations")}>Associate a virtual private gateway or a transit gateway</a></p>}
          <p className="hint aws-after">It carries traffic between virtual interfaces and the gateways associated with it, not from one virtual interface to another. VPCs behind it can't reach each other through it either, unless the network on premises advertises a wide block that includes them. It's for virtual private gateways or for transit gateways, not both.</p>
        </>
      )}
      {tab === "associations" && (
        <>
          {g.associations.length + hubs.length === 0 ? <Empty>No gateways associated yet.</Empty> : g.associations.map((a) => {
            const vgw = t.vpnGateways.find((x) => x.id === a.vpnGatewayId);
            return <Association key={`${a.vpnGatewayId} ${a.allowedPrefixes.join()}`} name={vgw ? aws.labelOf(vgw) : a.vpnGatewayId} vpc={t.vpcs.find((v) => v.id === vgw?.vpcId)} allowed={a.allowedPrefixes}
              save={(prefixes) => run((d) => aws.setAllowedPrefixes(d, id, a.vpnGatewayId, prefixes))} remove={() => run((d) => aws.disassociateDxGateway(d, id, a.vpnGatewayId))} />;
          })}
          {hubs.map((a) => {
            const hub = t.transitGateways.find((x) => x.id === a.transitGatewayId);
            return <HubAssociation key={`${a.id} ${a.allowedPrefixes.join()}`} attachment={a} name={hub ? aws.labelOf(hub) : a.transitGatewayId}
              save={(prefixes) => run((d) => aws.setAllowedPrefixes(d, id, a.transitGatewayId, prefixes))} remove={() => run((d) => aws.disassociateDxGateway(d, id, a.transitGatewayId))} />;
          })}
          <Associate key={g.associations.length + hubs.length} gateway={g} run={run} />
        </>
      )}
    </AwsBlade>
  );
}

function Association({ name, vpc, allowed, save, remove }: { name: string; vpc?: aws.Vpc; allowed: string[]; save: (prefixes: string[]) => void; remove: () => void }) {
  const [text, setText] = useState(allowed.join("\n"));
  const kept = vpc?.cidrs.filter((c) => !allowed.some((p) => aws.cidrCovers(p, c))) ?? [];
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); save(blocks(text)); }}>
      <h2>{name}</h2>
      <p>VPC <ResourceLink page="vpcs" of={vpc} />, {vpc?.cidrs.join(", ")}</p>
      {kept.length > 0 && <div className="banner">{kept.join(", ")} isn't advertised on premises: no allowed prefix is the same or wider. Nothing there knows a way to it, so replies are lost too.</div>}
      <label>Allowed prefixes, one on each line<textarea className="mono" rows={2} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <div className="actions"><button className="cmd primary" type="submit" aria-label={`Save the allowed prefixes of ${name}`}>Save prefixes</button><button className="cmd" type="button" aria-label={`Disassociate ${name}`} onClick={() => { if (confirm(`Disassociate ${name}? Its VPC can't be reached over Direct Connect any more.`)) remove(); }}>Disassociate</button></div>
    </form>
  );
}

/** With a transit gateway: "you provision the allowed prefixes list on the Direct Connect gateway" (direct-connect-transit-gateways.html). */
function HubAssociation({ attachment: a, name, save, remove }: { attachment: aws.TransitGatewayDxAttachment; name: string; save: (prefixes: string[]) => void; remove: () => void }) {
  const { topology: t } = useAwsStore();
  const [text, setText] = useState(a.allowedPrefixes.join("\n"));
  const left = blocksBehind(t, a.transitGatewayId).filter((c) => !a.allowedPrefixes.some((p) => aws.cidrCovers(p, c)));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); save(blocks(text)); }}>
      <h2>{name}</h2>
      <p>Transit gateway attachment <ResourceLink page="tgwattachments" of={a} />. VPCs attached: {blocksBehind(t, a.transitGatewayId).join(", ") || "none yet"}</p>
      {left.length > 0 && <div className="banner">No allowed prefix covers {left.join(" and ")} completely, so on premises there's no route to all of it. Replies are lost too.</div>}
      <label>Allowed prefixes, one on each line<textarea className="mono" rows={2} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <p className="hint">These are advertised on premises exactly as they're written here, whether or not a VPC has them.</p>
      <div className="actions"><button className="cmd primary" type="submit" aria-label={`Save the allowed prefixes of ${name}`}>Save prefixes</button><button className="cmd" type="button" aria-label={`Disassociate ${name}`} onClick={() => { if (confirm(`Disassociate ${name}? Its VPCs can't be reached over this Direct Connect gateway any more, and static routes to its attachment become blackholes.`)) remove(); }}>Disassociate</button></div>
    </form>
  );
}
const blocksBehind = (t: aws.AwsTopology, tgwId: string) => aws.attachmentsOf(t, tgwId).flatMap((x) => t.vpcs.find((v) => v.id === x.vpcId)?.cidrs ?? []);

function Associate({ gateway: g, run }: { gateway: aws.DxGateway; run: ReturnType<typeof useAction>["run"] }) {
  const { topology: t } = useAwsStore();
  const [picked, setPicked] = useState("");
  const [typed, setPrefixes] = useState<string>();
  const vifs = aws.vifsOfDxGateway(t, g.id), hubs = aws.dxAssociationsOf(t, g.id);
  // One kind only, once there's something of that kind.
  const forHubs = !g.associations.length && !vifs.some((v) => v.type !== "transit"), forVgws = !hubs.length && !vifs.some((v) => v.type === "transit");
  const vgws = forVgws ? t.vpnGateways.filter((x) => x.vpcId && !aws.dxGatewayOfVpnGateway(t, x.id)) : [];
  const tgws = forHubs ? t.transitGateways.filter((x) => !hubs.some((a) => a.transitGatewayId === x.id)) : [];
  const gateway = [...vgws, ...tgws].find((x) => x.id === picked) ?? vgws[0] ?? tgws[0];
  if (!gateway) return forVgws ? <p className="hint">To associate another VPC, attach a virtual private gateway to it that has no Direct Connect gateway yet. <a href={awsHref("vpngateways")}>Go to virtual private gateways</a>{forHubs && <>. For many VPCs at once, use a <a href={awsHref("transitgateways")}>transit gateway</a></>}</p>
    : <p className="hint">{hubs.length ? "Every transit gateway is associated with it already." : "This Direct Connect gateway has a transit virtual interface, so it's for transit gateways."} <a href={awsHref("transitgateways")}>Go to transit gateways</a></p>;
  const transit = tgws.some((x) => x.id === gateway.id), vgw = vgws.find((x) => x.id === gateway.id);
  const prefixes = typed ?? (transit ? blocksBehind(t, gateway.id) : t.vpcs.find((v) => v.id === vgw?.vpcId)?.cidrs ?? []).join(", ");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.associateDxGateway(d, g.id, gateway.id, blocks(prefixes))); }}>
      <h2>Associate gateway</h2>
      <div className="form-grid">
        <label>Gateway to associate<select value={gateway.id} onChange={(e) => { setPicked(e.target.value); setPrefixes(undefined); }}>
          {vgws.length > 0 && <optgroup label="Virtual private gateway">{vgws.map((x) => <option key={x.id} value={x.id}>{aws.labelOf(x)}</option>)}</optgroup>}
          {tgws.length > 0 && <optgroup label="Transit gateway">{tgws.map((x) => <option key={x.id} value={x.id}>{aws.labelOf(x)}</option>)}</optgroup>}
        </select></label>
        <label>Allowed prefixes<input className="mono" value={prefixes} onChange={(e) => setPrefixes(e.target.value)} required /></label>
      </div>
      <p className="hint">{transit ? "Not a filter here: exactly these prefixes are advertised on premises, whether or not a VPC has them. One wide block can cover many VPCs. They can't overlap with those of another transit gateway on this Direct Connect gateway." : "A filter: a block of the VPC is advertised on premises only if it's the same as an allowed prefix, or inside one. What's advertised is always the VPC's own block. The VPCs behind one Direct Connect gateway can't overlap."}</p>
      <div className="actions"><button className="cmd primary" type="submit">Associate gateway</button></div>
    </form>
  );
}
