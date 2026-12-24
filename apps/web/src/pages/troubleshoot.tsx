import { agwFrontendAt, defaultRequest, DEFAULT_INTERNET_IP, fdEndpointHost, FRONT_DOOR_IP, frontDoorEndpointByHost, INTERNET_SOURCE, walk, type Protocol, type Trace } from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { Blade } from "../ui";

/** Network Watcher-style connection troubleshoot: pick source, destination, protocol and port. */
export function Troubleshoot({ fixedSource }: { fixedSource?: string }) {
  const { topology: t, recordTest, canSee } = useStore();
  // The source is a VM resource, so only VMs the signed-in user can read are offered.
  const sources = t.vms.filter((v) => canSee("vms", v.id));
  // Default to two ordinary machines (not appliances), so the first test is a meaningful one.
  const applianceIps = new Set(t.routeTables.flatMap((r) => r.routes.map((x) => x.nextHopIp)).filter(Boolean));
  const hosts = sources.filter((v) => !v.ipForwarding && !applianceIps.has(v.privateIp));
  const initialSrc = fixedSource ?? hosts[0]?.id ?? sources[0]?.id ?? INTERNET_SOURCE;
  const [src, setSrc] = useState(initialSrc);
  const [dst, setDst] = useState((hosts.find((v) => v.id !== initialSrc) ?? t.vms.find((v) => v.id !== initialSrc))?.privateIp ?? "");
  const [protocol, setProtocol] = useState<Protocol>("Tcp");
  const [port, setPort] = useState(443);
  const [fqdn, setFqdn] = useState("");
  const [path, setPath] = useState("/");
  const [trace, setTrace] = useState<Trace | null>(null);
  const fromInternet = src === INTERNET_SOURCE;
  const pips = [
    ...(t.firewalls ?? []).map((f) => ({ ip: f.publicIp, name: f.name })),
    ...(t.loadBalancers ?? []).filter((l) => canSee("loadbalancers", l.id)).flatMap((l) => l.frontends.filter((f) => f.publicIp).map((f) => ({ ip: f.publicIp!, name: `${l.name} frontend ${f.name}` }))),
    ...(t.appGateways ?? []).filter((g) => g.publicIp && canSee("appgateways", g.id)).map((g) => ({ ip: g.publicIp!, name: `${g.name} (application gateway)` })),
  ];
  const run = () => {
    let d = dst.trim();
    let host = fqdn.trim();
    // A Front Door endpoint host name resolves to the anycast address and becomes the request's host.
    if (frontDoorEndpointByHost(t, d)) { host = d; d = FRONT_DOOR_IP; }
    // An application gateway or Front Door gets an HTTP GET for the path, so routes and WAF policies can inspect it.
    const http = protocol === "Tcp" && (agwFrontendAt(t, d) || d === FRONT_DOOR_IP) ? defaultRequest(host || d, (path.trim() || "/").replace(/ /g, "%20")) : undefined;
    const result = walk(t, { sourceVmId: src, destinationIp: d, protocol, port: protocol === "Icmp" ? undefined : port, fqdn: host || undefined, http });
    setTrace(result);
    const name = fromInternet ? "Internet" : t.vms.find((v) => v.id === src)?.name ?? src;
    recordTest(src, d, `${name} → ${d} ${protocol === "Icmp" ? "ICMP" : `${protocol.toUpperCase()} ${port}`}`, result);
  };

  return (
    <div className="stack">
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <h2>Connection troubleshoot</h2>
        <p className="hint">Tests one connection hop by hop and names the rule or route that decides it.{fromInternet ? " From the internet, test a firewall's public IP: only DNAT rules let traffic in." : ""}</p>
        <div className="form-grid">
          {!fixedSource && (
            <label>Source virtual machine
              <select value={src} onChange={(e) => { setSrc(e.target.value); if (e.target.value === INTERNET_SOURCE && pips[0]) setDst(pips[0].ip); }}>
                {sources.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.privateIp})</option>)}
                <option value={INTERNET_SOURCE}>Internet client ({DEFAULT_INTERNET_IP})</option>
              </select>
            </label>
          )}
          <label>Destination (IP address or Front Door host name)
            <input className="mono" list="vm-ips" value={dst} onChange={(e) => setDst(e.target.value)} required />
            <datalist id="vm-ips">
              {t.vms.filter((v) => canSee("vms", v.id)).map((v) => <option key={v.id} value={v.privateIp}>{v.name}</option>)}
              {pips.map((p) => <option key={p.ip} value={p.ip}>{p.name} public IP</option>)}
              {(t.frontDoors ?? []).filter((f) => canSee("frontdoors", f.id)).flatMap((f) => f.endpoints.map((e) => <option key={`${f.id}-${e.name}`} value={fdEndpointHost(e.name)}>{f.name} endpoint {e.name} (Front Door)</option>))}
              {(t.privateEndpoints ?? []).filter((p) => p.privateIp).map((p) => <option key={p.id} value={p.privateIp}>{p.name} (private endpoint)</option>)}
              {(t.loadBalancers ?? []).filter((l) => canSee("loadbalancers", l.id)).flatMap((l) => l.frontends.filter((f) => f.privateIp).map((f) => <option key={`${l.id}-${f.name}`} value={f.privateIp}>{l.name} frontend {f.name} (load balancer)</option>))}
              {(t.appGateways ?? []).filter((g) => g.privateIp && canSee("appgateways", g.id)).map((g) => <option key={g.id} value={g.privateIp}>{g.name} private frontend (application gateway)</option>)}
            </datalist>
          </label>
          <label>Protocol
            <select value={protocol} onChange={(e) => setProtocol(e.target.value as Protocol)}><option value="Tcp">TCP</option><option value="Udp">UDP</option><option value="Icmp">ICMP</option></select>
          </label>
          {protocol !== "Icmp" && <label>Destination port<input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(Number(e.target.value))} /></label>}
          {protocol === "Tcp" && (port === 80 || port === 443) && !frontDoorEndpointByHost(t, dst.trim()) && (
            <label>Host name (optional)<input className="mono" value={fqdn} onChange={(e) => setFqdn(e.target.value)} placeholder="www.example.com" /></label>
          )}
          {protocol === "Tcp" && (agwFrontendAt(t, dst.trim()) || frontDoorEndpointByHost(t, dst.trim())) && (
            <label>HTTP path and query<input className="mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/products?id=42" /></label>
          )}
        </div>
        <div className="actions"><button className="cmd primary" type="submit">Run diagnostic test</button></div>
      </form>
      {trace && <TraceView trace={trace} />}
      {trace && <p className="hint"><a href={href("topology")}>See this path on the topology map</a></p>}
    </div>
  );
}

export function TraceView({ trace }: { trace: Trace }) {
  const label = trace.ok ? "Reachable" : trace.symptom === "refused" ? "Connection refused" : "Unreachable";
  return (
    <div className="panel" role="status">
      <div className={`banner ${trace.ok ? "ok" : "bad"}`}><strong>{label}</strong>: {trace.summary}</div>
      <ol className="hops">
        {trace.steps.map((s, i) => (
          <li key={i} className={s.verdict}>
            <span className="dot" aria-hidden />
            <div><span className="kind">{s.kind}</span> <strong>{s.resource}</strong><div className="detail">{s.detail}</div></div>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function TroubleshootPage() {
  return (
    <Blade crumbs={[{ label: "Connection troubleshoot" }]} title="Connection troubleshoot" type="Network diagnostics" icon="i-watch">
      <Troubleshoot />
    </Blade>
  );
}
