// The welcome page first-time visitors see before the portal. Also reachable at #/welcome.
// PacketWalk's own branding only: no Microsoft logos or claims of affiliation.

import { useEffect } from "react";
import { href, sharedHref, useStore } from "../store";
import { LAB_GROUPS } from "../../shared/labCatalogue";
import { LABS } from "../labs";
import { useReducedMotion } from "../ui";

const WELCOMED_KEY = "packetwalk.welcomed.v1";

/**
 * True for someone who hasn't been here before: no welcome flag and no saved lab or sandbox
 * (people who used PacketWalk before the landing page existed go straight to the portal).
 * Read once at start-up, before the store writes its own keys.
 */
export const FIRST_VISIT = (() => {
  try {
    return !["packetwalk.welcomed.v1", "packetwalk.topology.v1", "packetwalk.guide.v1", "packetwalk.sandbox.v1"].some((k) => localStorage.getItem(k));
  } catch {
    return false;
  }
})();

export function markWelcomed() {
  try { localStorage.setItem(WELCOMED_KEY, "1"); } catch { /* storage unavailable */ }
}


/** Hub and spoke with packets walking spoke → hub firewall → spoke, and one dropped at an NSG. */
function HeroDiagram() {
  const reduced = useReducedMotion();
  const pathA = "M70 70 C 150 70, 170 160, 240 160 C 310 160, 330 70, 410 70";
  const pathB = "M410 250 C 330 250, 310 160, 240 160 C 170 160, 150 250, 70 250";
  const pathDrop = "M70 250 C 120 250, 150 215, 180 200";
  return (
    <svg className="lp-diagram" viewBox="0 0 480 320" role="img" aria-label="Diagram: a hub network with a firewall connecting two spoke networks, with packets travelling between them">
      <defs>
        <linearGradient id="lp-g1" x1="0" x2="1"><stop offset="0" stopColor="#38bdf8" /><stop offset="1" stopColor="#818cf8" /></linearGradient>
        <radialGradient id="lp-glow"><stop offset="0" stopColor="#38bdf8" stopOpacity="0.55" /><stop offset="1" stopColor="#38bdf8" stopOpacity="0" /></radialGradient>
      </defs>
      <path d={pathA} className="lp-wire" />
      <path d={pathB} className="lp-wire" />
      <path d={pathDrop} className="lp-wire lp-wire-dim" />
      <circle cx="240" cy="160" r="70" fill="url(#lp-glow)" />
      {/* hub */}
      <g>
        <rect x="172" y="125" width="136" height="70" rx="14" className="lp-node lp-hub" />
        <text x="240" y="152" className="lp-label">vnet-hub</text>
        <text x="240" y="172" className="lp-sub">firewall 10.0.2.4</text>
      </g>
      {/* spokes */}
      {[
        { x: 20, y: 40, n: "spoke1", ip: "10.1.1.4" },
        { x: 360, y: 40, n: "spoke2", ip: "10.2.1.4" },
        { x: 20, y: 220, n: "spoke3", ip: "10.3.1.4" },
        { x: 360, y: 220, n: "onprem", ip: "192.168.1.10" },
      ].map((s) => (
        <g key={s.n}>
          <rect x={s.x} y={s.y} width="100" height="60" rx="12" className="lp-node" />
          <text x={s.x + 50} y={s.y + 27} className="lp-label">{s.n}</text>
          <text x={s.x + 50} y={s.y + 45} className="lp-sub">{s.ip}</text>
        </g>
      ))}
      {/* NSG drop marker */}
      <g transform="translate(183 196)">
        <circle r="11" className="lp-deny" />
        <path d="M-4 -4 L4 4 M4 -4 L-4 4" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
      </g>
      {!reduced && (
        <>
          <circle r="5" fill="url(#lp-g1)" className="lp-packet">
            <animateMotion dur="3.2s" repeatCount="indefinite" path={pathA} />
          </circle>
          <circle r="5" fill="url(#lp-g1)" className="lp-packet" visibility="hidden">
            <set attributeName="visibility" to="visible" begin="1.6s" />
            <animateMotion dur="3.2s" begin="1.6s" repeatCount="indefinite" path={pathB} />
          </circle>
          <circle r="5" className="lp-packet lp-packet-bad" visibility="hidden">
            <set attributeName="visibility" to="visible" begin="0.8s" />
            <animateMotion dur="2.4s" begin="0.8s" repeatCount="indefinite" path={pathDrop} />
          </circle>
        </>
      )}
    </svg>
  );
}

const FEATURES: { icon: string; title: string; text: string }[] = [
  { icon: "M4 12h4l3-8 4 16 3-8h2", title: "Trace every packet", text: "See each hop a packet takes: effective routes, NSG rules, peerings, firewalls and appliances, and exactly which one dropped it." },
  { icon: "M4 6h16v12H4z M7 10l3 2-3 2 M12 15h5", title: "A terminal on every VM", text: "ping, curl, nslookup, Test-NetConnection, traceroute and more, on Windows and Linux VMs, answered by the simulated network." },
  { icon: "M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z", title: "Azure's real rules", text: "Longest-prefix routing, non-transitive peering, private DNS zones, Azure Firewall, RBAC and Conditional Access, checked against Microsoft Learn." },
  { icon: "M5 4h14v16H5z M9 8h6 M9 12h6 M9 16h3", title: "Guided labs and a sandbox", text: "Follow step-by-step labs with hints, take them as challenges, or build your own network from a template or a few lines of text." },
  { icon: "M8 7l-5 5 5 5 M16 7l5 5-5 5 M13 5l-2 14", title: "Export to Bicep or Terraform", text: "Turn what you built into infrastructure as code, ready to compare with your own templates or deploy for real." },
  { icon: "M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M12 3c3 3 3 15 0 18 M12 3c-3 3-3 15 0 18", title: "Free, private, instant", text: "Runs entirely in your browser. No Azure subscription, no sign-up, no bill, nothing to install. Your work is saved on your device." },
];

function Icon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {d.split(" M").map((p, i) => <path key={i} d={(i ? "M" : "") + p} />)}
    </svg>
  );
}

export function LandingPage({ onEnter }: { onEnter: () => void }) {
  const { startLab, setMode } = useStore();
  useEffect(() => { document.title = "PacketWalk: learn Azure networking hands-on"; return () => { document.title = "PacketWalk: learn Azure networking hands-on"; }; }, []);
  const go = (to: string) => { markWelcomed(); onEnter(); window.location.hash = to; };
  const startFirstLab = () => { markWelcomed(); startLab(LABS[0].id); onEnter(); window.location.hash = href(); };
  const openSandbox = () => { markWelcomed(); setMode("sandbox"); onEnter(); window.location.hash = href(); };

  return (
    <div className="lp">
      <header className="lp-nav">
        <a className="lp-brand" href={sharedHref("welcome")}><span className="logo" aria-hidden />PacketWalk</a>
        <nav aria-label="Welcome page">
          <a href="#lp-features" onClick={(e) => { e.preventDefault(); document.getElementById("lp-features")?.scrollIntoView({ behavior: "smooth" }); }}>Features</a>
          <a href="#lp-labs" onClick={(e) => { e.preventDefault(); document.getElementById("lp-labs")?.scrollIntoView({ behavior: "smooth" }); }}>Labs</a>
          <button type="button" className="lp-btn lp-btn-small" onClick={() => go(href())}>Open the portal</button>
        </nav>
      </header>

      <main className="lp-main">
      <section className="lp-hero">
        <div className="lp-hero-text">
          <p className="lp-eyebrow"><span className="lp-dot" aria-hidden />Free · runs in your browser</p>
          <h1>Learn Azure networking <span className="lp-grad">by breaking it.</span></h1>
          <p className="lp-lede">
            PacketWalk is a hands-on simulator for Azure virtual networks. Build hub-and-spoke designs, peer VNets,
            add firewalls and private endpoints, then follow every packet to see why it got through, or why it didn't.
          </p>
          <div className="lp-cta">
            <button type="button" className="lp-btn" onClick={startFirstLab}>Start the first lab <span aria-hidden>→</span></button>
            <button type="button" className="lp-btn lp-btn-ghost" onClick={openSandbox}>Open the sandbox</button>
          </div>
          <p className="lp-small">No account, no Azure subscription, no cost.</p>
        </div>
        <div className="lp-hero-art">
          <HeroDiagram />
          <div className="lp-card lp-terminal" aria-hidden>
            <div className="lp-term-bar"><span /><span /><span /><em>a01 — Terminal</em></div>
            <pre>
              <span className="lp-c-dim">labadmin@a01:~$</span> ping 10.20.1.4{"\n"}
              <span className="lp-c-bad">Request timed out.</span>{"\n"}
              <span className="lp-c-dim"># route 10.0.0.0/8 → None</span>{"\n"}
              <span className="lp-c-dim">labadmin@a01:~$</span> ping 10.20.1.4{"\n"}
              <span className="lp-c-good">64 bytes from 10.20.1.4: time=1.01 ms</span>
            </pre>
          </div>
        </div>
      </section>

      <section className="lp-strip" aria-label="What's inside">
        <div><strong>{LABS.length}</strong><span>guided labs</span></div>
        <div><strong>100%</strong><span>in your browser</span></div>
        <div><strong>0</strong><span>sign-ups or bills</span></div>
        <div><strong>Bicep + TF</strong><span>export</span></div>
      </section>

      <section className="lp-section" id="lp-features">
        <h2>Everything you'd do in the portal. None of the waiting.</h2>
        <p className="lp-section-lede">A portal-style workspace that behaves like Azure, with an engine that explains itself.</p>
        <div className="lp-grid">
          {FEATURES.map((f) => (
            <article key={f.title} className="lp-card lp-feature">
              <div className="lp-icon"><Icon d={f.icon} /></div>
              <h3>{f.title}</h3>
              <p>{f.text}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="lp-section" id="lp-how">
        <h2>How it works</h2>
        <ol className="lp-steps">
          <li><span>1</span><div><h3>Pick a lab</h3><p>Each one starts with a network that's broken in a realistic way.</p></div></li>
          <li><span>2</span><div><h3>Investigate</h3><p>Run commands, read effective routes and trace the path to find the cause.</p></div></li>
          <li><span>3</span><div><h3>Fix it and prove it</h3><p>Change the network like you would in Azure and watch the steps tick off.</p></div></li>
        </ol>
      </section>

      <section className="lp-section" id="lp-labs">
        <h2>The labs</h2>
        <p className="lp-section-lede">From your first peering to a landing zone. Take a topic in order or jump in anywhere.</p>
        <div className="lp-lab-groups">
          {LAB_GROUPS.map((g) => (
            <section key={g.id} className="lp-lab-group">
              <h3>{g.title}</h3>
              <p>{g.blurb}</p>
              <ol className="lp-labs">
                {g.labs.map((e) => (
                  <li key={e.id}>
                    <button type="button" className="lp-lab" onClick={() => { markWelcomed(); startLab(e.id); onEnter(); window.location.hash = href(); }}>
                      <span className="lp-lab-text"><strong>{LABS.find((l) => l.id === e.id)!.title}</strong><span>{e.skill}</span></span>
                      <span className="lp-lab-level">{e.level}</span>
                    </button>
                  </li>
                ))}
                {g.id === "governance" && (
                  <li>
                    <button type="button" className="lp-lab" onClick={() => go(href("landingzones"))}>
                      <span className="lp-lab-text"><strong>Landing zones explained</strong><span>How an organisation lays out Azure, in one interactive page</span></span>
                      <span className="lp-lab-level">Guide</span>
                    </button>
                  </li>
                )}
              </ol>
            </section>
          ))}
        </div>
      </section>

      <section className="lp-final">
        <h2>Ready to walk your first packet?</h2>
        <div className="lp-cta">
          <button type="button" className="lp-btn" onClick={startFirstLab}>Start the first lab <span aria-hidden>→</span></button>
        </div>
      </section>
      </main>

      <footer className="lp-footer">
        <p>PacketWalk is an independent learning tool. Everything is simulated in your browser. Not affiliated with or endorsed by Microsoft; Azure is a trademark of Microsoft.</p>
      </footer>
    </div>
  );
}
