import { walk, type Protocol, type Trace } from "@packetwalk/engine";
import { useState } from "react";
import { useStore } from "../store";
import { Blade } from "../ui";

/** Network Watcher-style connection troubleshoot: pick source, destination, protocol and port. */
export function Troubleshoot({ fixedSource }: { fixedSource?: string }) {
  const { topology: t, setLastTest, markVisited } = useStore();
  // Default to two ordinary machines (not appliances), so the first test is a meaningful one.
  const applianceIps = new Set(t.routeTables.flatMap((r) => r.routes.map((x) => x.nextHopIp)).filter(Boolean));
  const hosts = t.vms.filter((v) => !v.ipForwarding && !applianceIps.has(v.privateIp));
  const initialSrc = fixedSource ?? hosts[0]?.id ?? t.vms[0]?.id ?? "";
  const [src, setSrc] = useState(initialSrc);
  const [dst, setDst] = useState((hosts.find((v) => v.id !== initialSrc) ?? t.vms.find((v) => v.id !== initialSrc))?.privateIp ?? "");
  const [protocol, setProtocol] = useState<Protocol>("Tcp");
  const [port, setPort] = useState(443);
  const [trace, setTrace] = useState<Trace | null>(null);
  const run = () => {
    const result = walk(t, { sourceVmId: src, destinationIp: dst, protocol, port: protocol === "Icmp" ? undefined : port });
    setTrace(result);
    markVisited(`test:${src}:${dst}`);
    const name = t.vms.find((v) => v.id === src)?.name ?? src;
    setLastTest({ sourceVmId: src, destinationIp: dst, label: `${name} → ${dst} ${protocol === "Icmp" ? "ICMP" : `TCP ${port}`}`, trace: result });
  };

  return (
    <div className="stack">
      <form className="panel" onSubmit={(e) => { e.preventDefault(); run(); }}>
        <h3>Connection troubleshoot</h3>
        <p className="hint">Tests one connection hop by hop and names the rule or route that decides it.</p>
        <div className="form-grid">
          {!fixedSource && (
            <label>Source virtual machine
              <select value={src} onChange={(e) => setSrc(e.target.value)}>{t.vms.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.privateIp})</option>)}</select>
            </label>
          )}
          <label>Destination (IP address)
            <input className="mono" list="vm-ips" value={dst} onChange={(e) => setDst(e.target.value)} required />
            <datalist id="vm-ips">{t.vms.map((v) => <option key={v.id} value={v.privateIp}>{v.name}</option>)}</datalist>
          </label>
          <label>Protocol
            <select value={protocol} onChange={(e) => setProtocol(e.target.value as Protocol)}><option value="Tcp">TCP</option><option value="Icmp">ICMP</option></select>
          </label>
          {protocol === "Tcp" && <label>Destination port<input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(Number(e.target.value))} /></label>}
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
