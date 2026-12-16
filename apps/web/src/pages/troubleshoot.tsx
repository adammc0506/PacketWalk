import { DEFAULT_INTERNET_IP, INTERNET_SOURCE, walk, type Protocol, type Trace } from "@packetwalk/engine";
import { useState } from "react";
import { useStore } from "../store";
import { Blade } from "../ui";

/** Network Watcher-style connection troubleshoot: pick source, destination, protocol and port. */
export function Troubleshoot({ fixedSource }: { fixedSource?: string }) {
  const { topology: t, setLastTest, markVisited, addFwLog } = useStore();
  // Default to two ordinary machines (not appliances), so the first test is a meaningful one.
  const applianceIps = new Set(t.routeTables.flatMap((r) => r.routes.map((x) => x.nextHopIp)).filter(Boolean));
  const hosts = t.vms.filter((v) => !v.ipForwarding && !applianceIps.has(v.privateIp));
  const initialSrc = fixedSource ?? hosts[0]?.id ?? t.vms[0]?.id ?? "";
  const [src, setSrc] = useState(initialSrc);
  const [dst, setDst] = useState((hosts.find((v) => v.id !== initialSrc) ?? t.vms.find((v) => v.id !== initialSrc))?.privateIp ?? "");
  const [protocol, setProtocol] = useState<Protocol>("Tcp");
  const [port, setPort] = useState(443);
  const [fqdn, setFqdn] = useState("");
  const [trace, setTrace] = useState<Trace | null>(null);
  const fromInternet = src === INTERNET_SOURCE;
  const pips = (t.firewalls ?? []).map((f) => ({ ip: f.publicIp, name: f.name }));
  const run = () => {
    const d = dst.trim();
    const result = walk(t, { sourceVmId: src, destinationIp: d, protocol, port: protocol === "Icmp" ? undefined : port, fqdn: fqdn.trim() || undefined });
    setTrace(result);
    markVisited(`test:${src}:${d}`);
    // Outcomes are recorded too, so lab steps stay ticked after later edits clear the last test.
    if (result.ok) {
      markVisited(`pass:${src}:${d}`);
      result.hops.forEach((h) => markVisited(`pass-via:${h}:${src}:${d}`));
    } else {
      const failed = [...result.steps].reverse().find((x) => x.verdict === "fail");
      if (failed) markVisited(`fail-at:${failed.kind}:${src}:${d}`);
    }
    const fws = new Set((t.firewalls ?? []).map((f) => f.name));
    addFwLog(result.steps.filter((x) => x.kind === "firewall" && fws.has(x.resource) && x.detail.startsWith("AZFW")).map((x) => ({ firewall: x.resource, line: x.detail, allowed: x.verdict === "pass" })));
    const name = fromInternet ? "Internet" : t.vms.find((v) => v.id === src)?.name ?? src;
    setLastTest({ sourceVmId: src, destinationIp: d, label: `${name} → ${d} ${protocol === "Icmp" ? "ICMP" : `${protocol.toUpperCase()} ${port}`}`, trace: result });
  };

  return (
    <div className="stack">
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <h3>Connection troubleshoot</h3>
        <p className="hint">Tests one connection hop by hop and names the rule or route that decides it.{fromInternet ? " From the internet, test a firewall's public IP: only DNAT rules let traffic in." : ""}</p>
        <div className="form-grid">
          {!fixedSource && (
            <label>Source virtual machine
              <select value={src} onChange={(e) => { setSrc(e.target.value); if (e.target.value === INTERNET_SOURCE && pips[0]) setDst(pips[0].ip); }}>
                {t.vms.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.privateIp})</option>)}
                <option value={INTERNET_SOURCE}>Internet client ({DEFAULT_INTERNET_IP})</option>
              </select>
            </label>
          )}
          <label>Destination (IP address)
            <input className="mono" list="vm-ips" value={dst} onChange={(e) => setDst(e.target.value)} required />
            <datalist id="vm-ips">
              {t.vms.map((v) => <option key={v.id} value={v.privateIp}>{v.name}</option>)}
              {pips.map((p) => <option key={p.ip} value={p.ip}>{p.name} public IP</option>)}
            </datalist>
          </label>
          <label>Protocol
            <select value={protocol} onChange={(e) => setProtocol(e.target.value as Protocol)}><option value="Tcp">TCP</option><option value="Udp">UDP</option><option value="Icmp">ICMP</option></select>
          </label>
          {protocol !== "Icmp" && <label>Destination port<input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(Number(e.target.value))} /></label>}
          {protocol === "Tcp" && (port === 80 || port === 443) && (
            <label>Host name (optional)<input className="mono" value={fqdn} onChange={(e) => setFqdn(e.target.value)} placeholder="www.example.com" /></label>
          )}
        </div>
        <div className="actions"><button className="cmd primary" type="submit">Run diagnostic test</button></div>
      </form>
      {trace && <TraceView trace={trace} />}
      {trace && <p className="hint"><a href="#/topology">See this path on the topology map</a></p>}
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
