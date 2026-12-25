// Site-to-Site VPN: virtual private gateways, customer gateways and connections, which can end at a transit gateway too. Names and steps follow https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html
// What's on premises is simulated and says so: the network behind a customer gateway, and what its device does.
import { useState, type ReactNode } from "react";
import { aws } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

/** One block a line, or with commas. */
const blocks = (text: string) => text.split(/[\s,]+/).filter(Boolean);
const badPorts: aws.AwsError = { code: "InvalidParameterValue", message: "Write TCP port numbers separated by commas, and add /udp for UDP, such as 53/udp." };
const Links = ({ page, of, none }: { page: string; of: aws.Resource[]; none: string }) => <>{of.length ? of.map((r, i) => <span key={r.id}>{i > 0 && ", "}<ResourceLink page={page} of={r} /></span>) : none}</>;
const statusOf = (c: aws.VpnConnection) => { const up = c.tunnels.filter((n) => n.up).length; return up === 2 ? "Up, both tunnels" : up ? "Up, one tunnel" : "Down"; };
const routing = (c: aws.VpnConnection) => (c.staticRoutesOnly ? "Static" : "Dynamic (BGP)");

// ---- Virtual private gateways

export function VpnGatewaysPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Virtual private gateways" }]} title="Virtual private gateways" type="A VPC's end of its VPN connections" icon="i-vgw"
      commands={<Cmd onClick={() => setCreating(true)}>Create virtual private gateway</Cmd>}>
      <Equivalent cloud="aws" page="vpngateways" />
      {creating && <CreateVpnGateway onClose={() => setCreating(false)} />}
      {t.vpnGateways.length === 0 ? <Empty>No virtual private gateways yet. Create one and attach it to a VPC, then <a href={awsHref("customergateways")}>create a customer gateway</a> for your own site.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Virtual private gateway ID</th><th>State</th><th>VPC</th><th>Amazon ASN</th></tr></thead>
            <tbody>
              {t.vpnGateways.map((g) => (
                <tr key={g.id}>
                  <td><Name of={g} /></td>
                  <td className="mono"><a href={awsHref("vpngateways", g.id)}>{g.id}</a></td>
                  <td>{g.vpcId ? "Attached" : "Detached"}</td>
                  <td><ResourceLink page="vpcs" of={t.vpcs.find((v) => v.id === g.vpcId)} /></td>
                  <td>{g.amazonSideAsn}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateVpnGateway({ onClose }: { onClose: () => void }) {
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [asn, setAsn] = useState(String(aws.DEFAULT_AMAZON_ASN));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((t) => aws.createVpnGateway(t, { name, amazonSideAsn: Number(asn) })); if (id) window.location.hash = awsHref("vpngateways", String(id)); }}>
      <h2>Create virtual private gateway</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-virtual-private-gateway-01" /></label>
        <label>Autonomous System Number (ASN)<input className="mono" inputMode="numeric" value={asn} onChange={(e) => setAsn(e.target.value)} required /></label>
      </div>
      <p className="hint">{aws.DEFAULT_AMAZON_ASN} is the Amazon default. It only matters with BGP, where it has to differ from the customer gateway's, and it can't be changed later. The gateway starts detached: attaching it to a VPC is the next step.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create virtual private gateway</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

export function VpnGatewayPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const [vpcId, setVpc] = useState("");
  const g = t.vpnGateways.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="virtual private gateway" page="vpngateways" list="Virtual private gateways" />;
  const vpc = t.vpcs.find((v) => v.id === g.vpcId);
  const free = t.vpcs.filter((v) => !aws.vpnGatewayOf(t, v.id));
  const chosen = free.some((v) => v.id === vpcId) ? vpcId : free[0]?.id;
  const connections = aws.connectionsOfGateway(t, id);
  const vifs = aws.vifsOfVpnGateway(t, id), dxg = aws.dxGatewayOfVpnGateway(t, id);
  const known = aws.vpnGatewayRoutes(t, id);
  const into = t.routeTables.filter((r) => r.propagatingVgwIds?.includes(id));
  return (
    <AwsBlade page="vpngateways" list="Virtual private gateways" resource={g} type="Virtual private gateway" icon="i-vgw" tabs={[{ key: "details", label: "Details" }]} tab={tab}
      actions={<>
        {vpc && <Cmd onClick={() => { if (confirm(`Detach ${aws.labelOf(g)} from ${aws.labelOf(vpc)}? Route propagation from it ends, and routes you added to it become blackholes.`)) run((d) => aws.detachVpnGateway(d, id)); }}>Detach from VPC</Cmd>}
        <DeleteButton label="Delete virtual private gateway" back={awsHref("vpngateways")} run={run} action={(d) => aws.deleteVpnGateway(d, id)} confirmText={`Delete ${aws.labelOf(g)}?`} />
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Virtual private gateway ID", <span className="mono">{g.id}</span>],
            ["State", vpc ? "Attached" : "Detached"],
            ["VPC", vpc ? <ResourceLink page="vpcs" of={vpc} /> : "–"],
            ["Amazon ASN", g.amazonSideAsn],
            ["VPN connections", <Links page="vpnconnections" of={connections} none="None" />],
            ["Direct Connect gateway", <ResourceLink page="dxgateways" of={dxg} />],
            ["Virtual interfaces", <Links page="virtualinterfaces" of={vifs} none="None" />],
            ["Propagates routes to", <Links page="routetables" of={into} none="No route table" />],
          ]} />
          {!vpc && (chosen ? (
            <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); run((d) => aws.attachVpnGateway(d, id, chosen)); }}>
              <h2>Attach to VPC</h2>
              <label>Available VPCs<select value={chosen} onChange={(e) => setVpc(e.target.value)}>{free.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
              <p className="hint">A VPC can have one virtual private gateway at a time, so only VPCs without one are listed.</p>
              <div className="actions"><button className="cmd primary" type="submit">Attach to VPC</button></div>
            </form>
          ) : <Empty>There's no VPC without a virtual private gateway. <a href={awsHref("vpcs")}>Create a VPC</a></Empty>)}
          {vpc && !connections.length && !vifs.length && <p className="aws-after">Attached, but nothing is at the other end yet. <a href={awsHref("vpnconnections")}>Create a VPN connection</a>, or use it with <a href={awsHref("dxgateways")}>a Direct Connect gateway</a></p>}
          {vpc && connections.length + vifs.length > 0 && !into.length && !t.routeTables.some((r) => r.routes.some((x) => x.target.type !== "local" && x.target.id === id)) && (
            <div className="banner aws-after">No route table of the VPC leads to this gateway yet. Turn on route propagation in <a href={awsHref("routetables", vpc.mainRouteTableId, "propagation")}>the route tables</a> of the subnets that should use it, or add routes by hand.</div>
          )}
          <h2 className="section-title">Prefixes it knows</h2>
          {known.length === 0 ? <Empty>None. It learns them from VPN connections that are up: their static routes, or what the other side advertises with BGP. The same goes for virtual interfaces of Direct Connect.</Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Destination</th><th>Over</th><th>Learned from</th></tr></thead>
                <tbody>{known.map((r) => <tr key={`${r.destination} ${r.connection.id}`}><td className="mono">{r.destination}</td><td><ResourceLink page={aws.isVif(r.connection) ? "virtualinterfaces" : "vpnconnections"} of={r.connection} /></td><td>{aws.isVif(r.connection) ? "BGP, Direct Connect" : r.connection.staticRoutesOnly ? "Static route" : "BGP"}</td></tr>)}</tbody>
              </table>
            </div>
          )}
          <p className="hint aws-after">The gateway only sends on what's for a prefix it knows, whatever the VPC's route tables say. The most specific one wins, and between equal ones Direct Connect comes first, then a static route, then BGP over a VPN. Coming in, it only lets traffic through to the private address of a network interface in its own VPC: not to a peer VPC, not to the internet, and not to the Amazon DNS server.</p>
        </>
      )}
    </AwsBlade>
  );
}

// ---- Customer gateways

export function CustomerGatewaysPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Customer gateways" }]} title="Customer gateways" type="Your own sites' VPN devices, as AWS knows them" icon="i-cgw"
      commands={<Cmd onClick={() => setCreating(true)}>Create customer gateway</Cmd>}>
      <Equivalent cloud="aws" page="customergateways" />
      {creating && <CreateCustomerGateway onClose={() => setCreating(false)} />}
      {t.customerGateways.length === 0 ? <Empty>No customer gateways yet. Create one for the VPN device of an office or data centre.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Customer gateway ID</th><th>IP address</th><th>BGP ASN</th><th>On-premises network (simulated)</th></tr></thead>
            <tbody>
              {t.customerGateways.map((g) => (
                <tr key={g.id}>
                  <td><Name of={g} /></td>
                  <td className="mono"><a href={awsHref("customergateways", g.id)}>{g.id}</a></td>
                  <td className="mono">{g.ipAddress}</td>
                  <td>{g.bgpAsn}</td>
                  <td className="mono">{g.site.cidrs.join(", ") || "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateCustomerGateway({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  const [asn, setAsn] = useState(String(aws.DEFAULT_CUSTOMER_ASN));
  const [ip, setIp] = useState(() => { let n = 77; while (t.customerGateways.some((g) => g.ipAddress === `198.51.100.${n}`)) n++; return `198.51.100.${n}`; });
  const [device, setDevice] = useState("");
  const [cidrs, setCidrs] = useState("192.168.0.0/16");
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createCustomerGateway(d, { name, ipAddress: ip, bgpAsn: Number(asn), deviceName: device, siteCidrs: blocks(cidrs) })); if (id) window.location.hash = awsHref("customergateways", String(id), "site"); }}>
      <h2>Create customer gateway</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-customer-gateway-01" /></label>
        <label>BGP ASN<input className="mono" inputMode="numeric" value={asn} onChange={(e) => setAsn(e.target.value)} required /></label>
        <label>IP address<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} required /></label>
        <label>Device (optional)<input value={device} onChange={(e) => setDevice(e.target.value)} /></label>
        <label>On-premises network (simulated)<input className="mono" value={cidrs} onChange={(e) => setCidrs(e.target.value)} placeholder="192.168.0.0/16" /></label>
      </div>
      <p className="hint">The IP address is the static public address of your VPN device, or of the NAT device in front of it. The on-premises network isn't part of the AWS form: PacketWalk simulates a small one behind the device, so there's something to connect to.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create customer gateway</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const CGW_TABS = [{ key: "details", label: "Details" }, { key: "site", label: "On-premises network" }, { key: "test", label: "Test from on premises" }];

export function CustomerGatewayPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const g = t.customerGateways.find((x) => x.id === id);
  if (!g) return <AwsNotFound what="customer gateway" page="customergateways" list="Customer gateways" />;
  return (
    <AwsBlade page="customergateways" list="Customer gateways" resource={g} type="Customer gateway" icon="i-cgw" tabs={CGW_TABS} tab={tab}
      actions={<DeleteButton label="Delete customer gateway" back={awsHref("customergateways")} run={run} action={(d) => aws.deleteCustomerGateway(d, id)} confirmText={`Delete ${aws.labelOf(g)}? The simulated network behind it goes too.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["Customer gateway ID", <span className="mono">{g.id}</span>],
            ["IP address", <span className="mono">{g.ipAddress}</span>],
            ["BGP ASN", g.bgpAsn],
            ["Type", "ipsec.1"],
            ["Device", g.deviceName ?? "–"],
            ["VPN connections", <Links page="vpnconnections" of={aws.connectionsOfCustomer(t, id)} none="None" />],
            ["Virtual interfaces to its network", <Links page="virtualinterfaces" of={aws.vifsOfCustomer(t, id)} none="None" />],
            ["On-premises network (simulated)", <a className="mono" href={awsHref("customergateways", id, "site")}>{g.site.cidrs.join(", ") || "No CIDR blocks"}</a>],
          ]} />
          <p className="hint aws-after">A customer gateway is only AWS's record of your device. It can't be changed: to use another address or ASN, create another one.</p>
        </>
      )}
      {tab === "site" && <Site key={g.site.cidrs.join()} gateway={g} />}
      {tab === "test" && <SiteTest gateway={g} />}
    </AwsBlade>
  );
}

function Site({ gateway: g }: { gateway: aws.CustomerGateway }) {
  const { error, run, clear } = useAction();
  const [cidrs, setCidrs] = useState(g.site.cidrs.join("\n"));
  const [name, setName] = useState("");
  const [ip, setIp] = useState("");
  const [ports, setPorts] = useState("443");
  const [wrong, setWrong] = useState(false);
  const add = () => {
    const listening = aws.parseListening(ports);
    setWrong(!listening);
    if (listening && run((d) => aws.addSiteHost(d, g.id, { name, ip, listening }))) { setName(""); setIp(""); }
  };
  return (
    <>
      <p>PacketWalk's stand-in for your own network. AWS knows nothing about it, and it isn't exported.</p>
      <Refusal error={wrong ? badPorts : error} onDismiss={() => { setWrong(false); clear(); }} />
      <h2 className="section-title">Hosts</h2>
      {g.site.hosts.length === 0 ? <Empty>No hosts yet. Add one, so there's something to reach.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>IP address</th><th>Listens on</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{g.site.hosts.map((h) => <tr key={h.id}><td>{h.name}</td><td className="mono">{h.ip}</td><td className="mono">{aws.listeningText(h.listening) || "Nothing"}</td><td><button type="button" className="link" aria-label={`Remove ${h.name}`} onClick={() => run((d) => aws.removeSiteHost(d, g.id, h.id))}>Remove</button></td></tr>)}</tbody>
          </table>
        </div>
      )}
      <form className="panel aws-after" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <h2>Add host</h2>
        <div className="form-grid">
          <label>Host name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="files-1" required /></label>
          <label>Host IP address<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="192.168.1.20" required /></label>
          <label>Ports it answers on<input className="mono" value={ports} onChange={(e) => setPorts(e.target.value)} placeholder="None" /></label>
        </div>
        <p className="hint">TCP port numbers separated by commas. Add /udp for UDP, such as 53/udp.</p>
        <div className="actions"><button className="cmd primary" type="submit">Add host</button></div>
      </form>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => aws.setSiteCidrs(d, g.id, blocks(cidrs))); }}>
        <h2>CIDR blocks</h2>
        <label>One on each line<textarea className="mono" rows={3} value={cidrs} onChange={(e) => setCidrs(e.target.value)} /></label>
        <p className="hint">With dynamic routing the device advertises these with BGP. Over Direct Connect too. With static routing they also have to be in the connection's static routes.</p>
        <div className="actions"><button className="cmd primary" type="submit">Save CIDR blocks</button></div>
      </form>
    </>
  );
}

const Steps = ({ trace }: { trace: aws.AwsTrace }) => <ol className="hops">{trace.steps.map((s, n) => <li key={n} className={s.verdict}><span className="dot" aria-hidden /><div>{s.resource}<div className="detail">{s.detail}</div></div></li>)}</ol>;

function SiteTest({ gateway: g }: { gateway: aws.CustomerGateway }) {
  const { topology: t, recordTest } = useAwsStore();
  const { hosts } = g.site;
  const [picked, setSource] = useState("");
  // Something in a VPC that a connection or virtual interface of this gateway leads to, if there is anything.
  const vpcs = aws.linksOfCustomer(t, g.id).flatMap((c) => aws.vpcsBehindLink(t, c));
  const near = t.instances.find((i) => vpcs.includes(aws.subnetOf(t, i)?.vpcId ?? "")) ?? t.instances[0];
  const [destination, setDestination] = useState(near?.networkInterface.privateIp ?? "");
  const [protocol, setProtocol] = useState<"tcp" | "udp" | "icmp">("tcp");
  const [port, setPort] = useState(String(near?.listening[0]?.port ?? 443));
  const [trace, setTrace] = useState<aws.AwsTrace>();
  if (!hosts.length) return <Empty>There's no host to test from. <a href={awsHref("customergateways", g.id, "site")}>Add one to the on-premises network</a></Empty>;
  const source = hosts.find((h) => h.id === picked) ?? hosts[0];
  const send = () => {
    const request: aws.AwsWalkRequest = { source: source.id, destinationIp: destination.trim(), ...(protocol === "icmp" ? { protocol } : { protocol, port: Number(port) }) };
    const result = aws.walk(t, request);
    recordTest({ label: `${source.name} to ${request.destinationIp}, ${protocol === "icmp" ? "ping" : `${protocol.toUpperCase()} ${Number(port)}`}`, request, trace: result });
    setTrace(result);
  };
  return (
    <>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <h2>Connect from on premises (simulated)</h2>
        <div className="form-grid">
          <label>From<select value={source.id} onChange={(e) => setSource(e.target.value)}>{hosts.map((h) => <option key={h.id} value={h.id}>{h.name} ({h.ip})</option>)}</select></label>
          <label>To IP address<input className="mono" value={destination} onChange={(e) => setDestination(e.target.value)} placeholder="10.0.1.10" required /></label>
          <label>Protocol<select value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)}><option value="tcp">TCP</option><option value="udp">UDP</option><option value="icmp">Ping (ICMP)</option></select></label>
          {protocol !== "icmp" && <label>Port<input className="mono" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} required /></label>}
        </div>
        <div className="actions"><button className="cmd primary" type="submit">Test connection</button></div>
      </form>
      {trace && (
        <section className="panel" aria-label="Result">
          <div role="status" className={`banner ${trace.ok ? "ok" : "bad"}`}><strong>{trace.ok ? "Reachable" : trace.symptom === "refused" ? "Refused" : "No answer"}</strong>: {trace.summary}</div>
          <h3>Step by step</h3>
          <Steps trace={trace} />
          <p className="hint">To test the other way, use the terminal of an instance. <a href={awsHref("map")}>See this on the network map</a></p>
        </section>
      )}
    </>
  );
}

// ---- Connections

export function VpnConnectionsPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Site-to-Site VPN connections" }]} title="Site-to-Site VPN connections" type="Encrypted tunnels between AWS and your own site" icon="i-vpn"
      commands={<Cmd onClick={() => setCreating(true)}>Create VPN connection</Cmd>}>
      <Equivalent cloud="aws" page="vpnconnections" />
      {creating && <CreateVpnConnection onClose={() => setCreating(false)} />}
      {t.vpnConnections.length === 0 ? <Empty>No VPN connections yet. One needs a <a href={awsHref("customergateways")}>customer gateway</a> for your side and a <a href={awsHref("vpngateways")}>virtual private gateway</a> for the VPC's, or a <a href={awsHref("transitgateways")}>transit gateway</a> for many VPCs.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>VPN ID</th><th>Status</th><th>Virtual private gateway</th><th>Transit gateway</th><th>Customer gateway</th><th>Routing</th></tr></thead>
            <tbody>
              {t.vpnConnections.map((c) => (
                <tr key={c.id}>
                  <td><Name of={c} /></td>
                  <td className="mono"><a href={awsHref("vpnconnections", c.id)}>{c.id}</a></td>
                  <td>{statusOf(c)}</td>
                  <td><ResourceLink page="vpngateways" of={t.vpnGateways.find((g) => g.id === c.vpnGatewayId)} /></td>
                  <td><ResourceLink page="transitgateways" of={t.transitGateways.find((g) => g.id === c.transitGatewayId)} /></td>
                  <td><ResourceLink page="customergateways" of={aws.customerGatewayOf(t, c)} /></td>
                  <td>{routing(c)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateVpnConnection({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [name, setName] = useState("");
  // "For Target gateway type, choose either Virtual private gateway or Transit gateway": SetUpVPNConnections.html and the pages after it.
  const [onTransit, setOnTransit] = useState(!t.vpnGateways.length && t.transitGateways.length > 0);
  const [vgw, setVgw] = useState(t.vpnGateways[0]?.id ?? "");
  const [tgw, setTgw] = useState(t.transitGateways[0]?.id ?? "");
  const [cgw, setCgw] = useState(t.customerGateways[0]?.id ?? "");
  const [fixed, setFixed] = useState(false);
  const [typed, setRoutes] = useState<string>();
  const noEnd = !t.vpnGateways.length && !t.transitGateways.length;
  if (noEnd || !t.customerGateways.length) return (
    <div className="panel">
      <p>A VPN connection joins two gateways. {noEnd && <><a href={awsHref("vpngateways")}>Create a virtual private gateway</a> for the VPC first, or a <a href={awsHref("transitgateways")}>transit gateway</a> for many VPCs. </>}{!t.customerGateways.length && <><a href={awsHref("customergateways")}>Create a customer gateway</a> for your own site first.</>}</p>
      <button className="cmd" type="button" onClick={onClose}>Close</button>
    </div>
  );
  const routes = typed ?? t.customerGateways.find((g) => g.id === cgw)?.site.cidrs.join(", ") ?? "";
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createVpnConnection(d, { name, ...(onTransit ? { transitGatewayId: tgw } : { vpnGatewayId: vgw }), customerGatewayId: cgw, staticRoutesOnly: fixed, ...(fixed && !onTransit ? { staticRoutes: blocks(routes) } : {}) })); if (id) window.location.hash = awsHref("vpnconnections", String(id), "tunnels"); }}>
      <h2>Create VPN connection</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name tag (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-vpn-connection-01" /></label>
        <label>Target gateway type<select value={onTransit ? "tgw" : "vgw"} onChange={(e) => setOnTransit(e.target.value === "tgw")}><option value="vgw" disabled={!t.vpnGateways.length}>Virtual private gateway</option><option value="tgw" disabled={!t.transitGateways.length}>Transit gateway</option></select></label>
        {onTransit ? <label>Transit gateway<select value={tgw} onChange={(e) => setTgw(e.target.value)}>{t.transitGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</select></label> : <label>Virtual private gateway<select value={vgw} onChange={(e) => setVgw(e.target.value)}>{t.vpnGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</select></label>}
        <label>Customer gateway ID<select value={cgw} onChange={(e) => setCgw(e.target.value)}>{t.customerGateways.map((g) => <option key={g.id} value={g.id}>{aws.labelOf(g)}</option>)}</select></label>
        <label>Routing options<select value={fixed ? "static" : "dynamic"} onChange={(e) => setFixed(e.target.value === "static")}><option value="dynamic">Dynamic (requires BGP)</option><option value="static">Static</option></select></label>
        {fixed && !onTransit && <label>Static IP prefixes<input className="mono" value={routes} onChange={(e) => setRoutes(e.target.value)} placeholder="192.168.0.0/16" /></label>}
      </div>
      <p className="hint">{onTransit ? (fixed ? "The connection gets an attachment to the transit gateway. With static routing nothing is propagated: add a static route for your own network to the transit gateway's route tables afterwards." : "The connection gets an attachment to the transit gateway. The customer gateway device tells AWS its CIDR blocks with BGP, and learns what's in the route table that the attachment is associated with.")
        : fixed ? "The CIDR blocks of your own network. The virtual private gateway sends on nothing else." : "The customer gateway device tells AWS its CIDR blocks with BGP, and learns the VPC's. Use this when your device supports it."} IPv6, acceleration, certificates, tunnel options, connections without a gateway, and traffic between two sites (VPN CloudHub) aren't simulated.</p>
      <div className="actions"><button className="cmd primary" type="submit">Create VPN connection</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

const VPN_TABS = [{ key: "details", label: "Details" }, { key: "tunnels", label: "Tunnel details" }, { key: "routes", label: "Static routes" }, { key: "device", label: "Customer gateway device" }];

export function VpnConnectionPage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const c = t.vpnConnections.find((x) => x.id === id);
  if (!c) return <AwsNotFound what="VPN connection" page="vpnconnections" list="Site-to-Site VPN connections" />;
  const vgw = t.vpnGateways.find((g) => g.id === c.vpnGatewayId);
  const cgw = aws.customerGatewayOf(t, c);
  const vpc = t.vpcs.find((v) => v.id === vgw?.vpcId);
  const tgw = t.transitGateways.find((g) => g.id === c.transitGatewayId);
  const attachment = aws.vpnAttachmentOf(t, c);
  const up = aws.connectionUp(c);
  const learned = cgw ? aws.deviceRoutesOf(t, cgw).filter((r) => r.connection.id === c.id).map((r) => r.destination) : [];
  return (
    <AwsBlade page="vpnconnections" list="Site-to-Site VPN connections" resource={c} type="VPN connection" icon="i-vpn" tabs={VPN_TABS} tab={tab}
      actions={<DeleteButton label="Delete VPN connection" back={awsHref("vpnconnections")} run={run} action={(d) => aws.deleteVpnConnection(d, id)} confirmText={`Delete ${aws.labelOf(c)}? A new connection gets other tunnel addresses, so the customer gateway device would have to be configured again.`} />}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <>
          <Essentials rows={[
            ["VPN ID", <span className="mono">{c.id}</span>],
            ["Status", statusOf(c)],
            ...(tgw ? [["Transit gateway", <ResourceLink page="transitgateways" of={tgw} />], ["Transit gateway attachment", <ResourceLink page="tgwattachments" of={attachment} />]] as [string, ReactNode][] : [["Virtual private gateway", <ResourceLink page="vpngateways" of={vgw} />]] as [string, ReactNode][]),
            ["Customer gateway", <ResourceLink page="customergateways" of={cgw} />],
            ["Customer gateway address", <span className="mono">{cgw?.ipAddress}</span>],
            ...(tgw ? [] : [["VPC", <ResourceLink page="vpcs" of={vpc} />]] as [string, ReactNode][]),
            ["Routing", routing(c)],
            ["Type", "ipsec.1"],
          ]} />
          {!up && <div className="banner aws-after">Both tunnels are down. By default the customer gateway device brings them up, and it isn't configured yet. <a href={awsHref("vpnconnections", id, "tunnels")}>Go to the tunnels</a></div>}
          {!tgw && !vpc && <div className="banner aws-after">The virtual private gateway isn't attached to a VPC, so there's nothing at AWS's end. <a href={awsHref("vpngateways", c.vpnGatewayId!)}>Attach it</a></div>}
          {tgw && attachment && !attachment.routeTableId && <div className="banner aws-after">The attachment isn't associated with a transit gateway route table, so whatever comes from on premises is dropped. <a href={awsHref("tgwroutetables")}>Associate it with one</a></div>}
        </>
      )}
      {tab === "tunnels" && (
        <>
          <p>Every VPN connection has two tunnels, so that one can take over when the other is down. Configure both on your device.</p>
          <div className="grid-wrap">
            <table className="grid">
              <thead><tr><th>Tunnel</th><th>Outside IP address</th><th>Inside IPv4 CIDR</th><th>Status</th><th>Configured on the device (simulated)</th></tr></thead>
              <tbody>
                {c.tunnels.map((n, k) => (
                  <tr key={n.outsideIp}>
                    <td>Tunnel {k + 1}</td><td className="mono">{n.outsideIp}</td><td className="mono">{n.insideCidr}</td><td>{n.up ? "Up" : "Down"}</td>
                    <td><input type="checkbox" className="aws-check" aria-label={`Tunnel ${k + 1} is configured`} checked={n.up} onChange={(e) => run((d) => aws.setTunnels(d, id, k === 0 ? [e.target.checked, c.tunnels[1].up] : [c.tunnels[0].up, e.target.checked]))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!(c.tunnels[0].up && c.tunnels[1].up) && <div className="actions"><button type="button" className="cmd primary" onClick={() => run((d) => aws.setTunnels(d, id, [true, true]))}>Configure the device for both tunnels</button></div>}
          <p className="hint aws-after">On AWS you download a configuration file here and set up your own device with it. In PacketWalk ticking a tunnel stands for that, and clearing it for an outage. AWS picks the tunnel it sends through: here it's the first that's up.{tgw && !c.staticRoutesOnly && tgw.vpnEcmp !== false ? " With ECMP a transit gateway spreads its connections over both, so your device has to allow asymmetric routing." : ""} IKE, pre-shared keys and encryption settings aren't simulated.</p>
        </>
      )}
      {tab === "routes" && (tgw ? <Empty>{c.staticRoutesOnly ? <>On a transit gateway the static routes aren't here. Add one for {cgw?.site.cidrs.join(", ") || "your own network"}, to this attachment, in each <a href={awsHref("transitgateways", tgw.id, "routetables")}>route table of the transit gateway</a> that should lead on premises.</> : <>This connection uses dynamic routing. The customer gateway device advertises its blocks with BGP: {aws.remoteCidrs(t, c).join(", ") || "none"}. They appear in the <a href={awsHref("transitgateways", tgw.id, "routetables")}>route tables of the transit gateway</a> that the attachment propagates to.</>}</Empty>
        : c.staticRoutesOnly
        ? <Cidrs key={c.staticRoutes.join()} title="Edit static routes" label="Static IP prefixes, one on each line" value={c.staticRoutes} run={(cidrs) => run((d) => aws.setVpnStaticRoutes(d, id, cidrs))} hint="The CIDR blocks of your own network. The virtual private gateway sends on nothing else, and route propagation puts them in the VPC's route tables while the connection is up." />
        : <Empty>This connection uses dynamic routing. The customer gateway device advertises its blocks with BGP: {aws.remoteCidrs(t, c).join(", ") || "none"}.</Empty>)}
      {tab === "device" && (c.staticRoutesOnly
        ? <Cidrs key={c.deviceRoutes.join()} title="Routes on the device (simulated)" label="CIDR blocks it sends into the tunnels, one on each line" value={c.deviceRoutes} run={(cidrs) => run((d) => aws.setDeviceRoutes(d, id, cidrs))} hint="With static routing somebody has to tell the device what's in AWS, or nothing from your side, not even a reply, finds its way into a tunnel. AWS can't see or change this." />
        : tgw ? <Empty>{up ? <>With BGP the device learns what's in the transit gateway route table that this attachment is associated with: {learned.join(", ") || "nothing at the moment"}.</> : "With BGP the device learns its routes from the transit gateway, once a tunnel is up."}</Empty>
        : <Empty>With BGP the device learns the VPC's blocks from the virtual private gateway: {vpc?.cidrs.join(", ") ?? "none, because the gateway isn't attached to a VPC"}.</Empty>)}
    </AwsBlade>
  );
}

function Cidrs({ title, label, value, hint, run }: { title: string; label: string; value: string[]; hint: string; run: (cidrs: string[]) => void }) {
  const [text, setText] = useState(value.join("\n"));
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run(blocks(text)); }}>
      <h2>{title}</h2>
      <label>{label}<textarea className="mono" rows={4} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <p className="hint">{hint}</p>
      <div className="actions"><button className="cmd primary" type="submit">Save changes</button></div>
    </form>
  );
}
