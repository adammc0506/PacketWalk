import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { effectiveRoutes, validate, walk, type Protocol } from "@packetwalk/engine";
import { demoTopology, type DemoOptions } from "./demo";
import "./styles.css";

const TOGGLES: { key: keyof DemoOptions; label: string }[] = [
  { key: "udrs", label: "Route tables send spoke-to-spoke traffic to the NVA" },
  { key: "forwardedTraffic", label: "Peerings allow forwarded traffic" },
  { key: "ipForwarding", label: "IP forwarding on the NVA's NIC" },
  { key: "denyHttpsToApp", label: "NSG on app02's subnet denies HTTPS from spoke 1" },
];

const TESTS: { label: string; src: string; dst: string; protocol: Protocol; port?: number }[] = [
  { label: "web01 → app02: ping", src: "web", dst: "10.2.1.4", protocol: "Icmp" },
  { label: "web01 → app02: TCP 443", src: "web", dst: "10.2.1.4", protocol: "Tcp", port: 443 },
  { label: "web01 → app02: TCP 22", src: "web", dst: "10.2.1.4", protocol: "Tcp", port: 22 },
  { label: "web01 → nva01 (hub): ping", src: "web", dst: "10.0.1.4", protocol: "Icmp" },
  { label: "app02 → web01: TCP 80", src: "app", dst: "10.1.1.4", protocol: "Tcp", port: 80 },
  { label: "web01 → internet 8.8.8.8: ping", src: "web", dst: "8.8.8.8", protocol: "Icmp" },
];

function Demo() {
  const [opts, setOpts] = useState<DemoOptions>({ udrs: false, forwardedTraffic: false, ipForwarding: true, denyHttpsToApp: false });
  const [testIndex, setTestIndex] = useState(0);
  const topology = useMemo(() => demoTopology(opts), [opts]);
  const test = TESTS[testIndex];
  const trace = walk(topology, { sourceVmId: test.src, destinationIp: test.dst, protocol: test.protocol, port: test.port });
  const srcSubnet = topology.vms.find((v) => v.id === test.src)!.subnetId;
  const routes = effectiveRoutes(topology, srcSubnet);
  const issues = validate(topology);

  return (
    <>
      <section className="card">
        <h2>Try the engine: hub and spoke</h2>
        <p className="muted">
          vnet-hub 10.0.0.0/16 with nva01 (10.0.1.4) · vnet-spoke1 10.1.0.0/16 with web01 (10.1.1.4, port 80) · vnet-spoke2 10.2.0.0/16 with
          app02 (10.2.1.4, port 443). Both spokes are peered to the hub only.
        </p>
        <fieldset>
          <legend>Configuration</legend>
          {TOGGLES.map((t) => (
            <label key={t.key} className="check">
              <input type="checkbox" checked={opts[t.key]} onChange={(e) => setOpts({ ...opts, [t.key]: e.target.checked })} />
              {t.label}
            </label>
          ))}
        </fieldset>
        <label htmlFor="test">Test</label>
        <select id="test" value={testIndex} onChange={(e) => setTestIndex(Number(e.target.value))}>
          {TESTS.map((t, i) => (
            <option key={t.label} value={i}>
              {t.label}
            </option>
          ))}
        </select>
        <div className={`result ${trace.ok ? "ok" : "bad"}`} role="status">
          <strong>{trace.ok ? "Success" : trace.symptom === "refused" ? "Refused" : "Timed out"}</strong>: {trace.summary}
        </div>
        <ol className="trace">
          {trace.steps.map((s, i) => (
            <li key={i} className={s.verdict}>
              <span className="kind">{s.kind}</span> <strong>{s.resource}</strong>
              <br />
              {s.detail}
            </li>
          ))}
        </ol>
      </section>

      <section className="card">
        <h2>Effective routes on {test.src === "web" ? "web01" : "app02"}'s subnet</h2>
        <div className="scroll">
          <table>
            <thead>
              <tr><th>Source</th><th>State</th><th>Prefix</th><th>Next hop</th></tr>
            </thead>
            <tbody>
              {routes.map((r, i) => (
                <tr key={i} className={r.state === "Invalid" ? "invalid" : ""}>
                  <td>{r.source}</td>
                  <td>{r.state}</td>
                  <td>{r.prefix}</td>
                  <td>{r.nextHopType}{r.nextHopIp ? ` ${r.nextHopIp}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {issues.length > 0 && (
          <ul className="issues">
            {issues.map((i, k) => (
              <li key={k}>{i.severity}: {i.resource}: {i.message}</li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function App() {
  return (
    <main>
      <header>
        <h1>PacketWalk</h1>
        <p className="tagline">Free hands-on labs for Azure networking.</p>
      </header>
      <p>
        Build Azure networks by click-ops or code, then test them and see why every packet is allowed, dropped or misrouted. Everything runs in
        your browser. This is an early preview of the engine.
      </p>
      <Demo />
      <footer>Open source. Not affiliated with or endorsed by Microsoft. Azure is a trademark of Microsoft.</footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
