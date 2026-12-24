// "Landing zones explained": an interactive overview of how an organisation lays out Azure. It's a guide, not a
// blade over the lab's own network; the facts and their Learn sources are in landingZoneMap.ts.

import { useState } from "react";
import { useStartLab } from "../guide";
import {
  lzAncestors, lzChildren, lzNode, lzReaches, lzRulesAt, LZ_ASSIGNMENTS, LZ_BUILD, LZ_JOURNEYS, LZ_LEVELS, LZ_SCENARIOS,
  type LzNode, type LzPlace,
} from "../landingZoneMap";
import { href, useStore } from "../store";
import { Blade } from "../ui";

type Lens = "explore" | "inherit" | "place";
const LENSES: { id: Lens; label: string; hint: string }[] = [
  { id: "explore", label: "Look around", hint: "Pick any box to see what it's for and what it inherits." },
  { id: "inherit", label: "Follow a rule", hint: "Pick a rule and watch where it reaches. It applies where it's assigned, and to everything below." },
  { id: "place", label: "Where does it go?", hint: "Read the request, then pick the management group you'd put it in." },
];

export function LandingZonesPage() {
  return (
    <Blade crumbs={[{ label: "Landing zones explained" }]} title="Landing zones explained" type="An interactive guide to how an organisation lays out Azure" icon="i-lz">
      <p className="lz-lede">
        One person can put everything in a single subscription. A company with dozens of teams can't. An <strong>Azure landing zone</strong> is
        the usual answer: a shared foundation run by one platform team, plus separate, ready-made spaces where each workload team builds.
      </p>
      <Levels />
      <Hierarchy />
      <Journeys />
      <Build />
      <TryIt />
      <p className="hint">Based on Microsoft's Azure landing zone reference architecture (Cloud Adoption Framework, checked December 2026). Contoso and its subscriptions are made up.</p>
    </Blade>
  );
}

/** The five levels, as nested steps. */
function Levels() {
  const [i, setI] = useState(1);
  const l = LZ_LEVELS[i];
  return (
    <section className="panel" aria-labelledby="lz-levels">
      <h2 id="lz-levels">Everything in Azure sits at one of five levels</h2>
      <div className="lz-levels">
        <ol>
          {LZ_LEVELS.map((x, n) => (
            <li key={x.name} style={{ marginLeft: `${n * 7}%` }}>
              <button type="button" aria-pressed={n === i} onClick={() => setI(n)}><strong>{x.name}</strong><span>{x.example}</span></button>
            </li>
          ))}
        </ol>
        <div className="lz-detail" aria-live="polite">
          <h3>{l.name}</h3>
          <p>{l.what}</p>
          <dl><dt>Used for</dt><dd>{l.use}</dd><dt>Remember</dt><dd>{l.remember}</dd></dl>
        </div>
      </div>
      <p className="hint">Policies and access flow downwards. Set something at one level and every level below it gets it too.</p>
    </section>
  );
}

function Hierarchy() {
  const [lens, setLens] = useState<Lens>("explore");
  const [sel, setSel] = useState("corp");
  const [ruleId, setRuleId] = useState(LZ_ASSIGNMENTS[0].id);
  const [q, setQ] = useState(0);
  const [guess, setGuess] = useState<string | null>(null);
  const [score, setScore] = useState(0);
  const rule = LZ_ASSIGNMENTS.find((r) => r.id === ruleId)!;
  const scenario = LZ_SCENARIOS[q];
  const right = guess === scenario?.answer;
  const finished = q >= LZ_SCENARIOS.length;

  const pick = (n: LzNode) => {
    if (lens === "place") {
      if (finished || right) return;
      if (n.id === scenario.answer && guess === null) setScore(score + 1);
      setGuess(n.id);
    } else { setSel(n.id); if (lens === "inherit") setLens("explore"); }
  };
  const look = (n: LzNode): string => {
    if (lens === "inherit") return rule.scopes.includes(n.id) ? "origin" : rule.scopes.some((s) => lzReaches(s, n.id)) ? "reached" : "dim";
    if (lens === "place") return guess === n.id ? (right ? "right" : "wrong") : "";
    return n.id === sel ? "selected" : lzAncestors(sel).includes(n.id) ? "above" : lzReaches(sel, n.id) ? "below" : "";
  };
  const box = (n: LzNode) => {
    const s = look(n);
    const said = { origin: ", rule assigned here", reached: ", inherits the rule", above: ", parent of the selection", right: ", correct", wrong: ", not this one" }[s];
    return (
      <button type="button" className={`lz-node ${n.kind} ${s}`} aria-pressed={lens === "explore" ? n.id === sel : undefined}
        disabled={lens === "place" && n.kind !== "group"} onClick={() => pick(n)}>
        {n.name}{said && <span className="sr-only">{said}</span>}
      </button>
    );
  };
  const branch = (n: LzNode) => {
    const kids = lzChildren(n.id);
    return (
      <li key={n.id}>
        {box(n)}
        {kids.length > 0 && <ul>{kids.map(branch)}</ul>}
      </li>
    );
  };

  return (
    <section className="panel" aria-labelledby="lz-tree">
      <h2 id="lz-tree">The landing zone hierarchy</h2>
      <p>Management groups split what the <strong>platform team</strong> runs for everyone from what <strong>workload teams</strong> build.</p>
      <div className="segmented lz-lens" role="group" aria-label="What to do with the diagram">
        {LENSES.map((l) => <button key={l.id} type="button" aria-pressed={lens === l.id} onClick={() => setLens(l.id)}>{l.label}</button>)}
      </div>
      <p className="hint">{LENSES.find((l) => l.id === lens)!.hint}</p>

      {lens === "inherit" && (
        <div className="lz-rules" role="group" aria-label="Rules">
          {LZ_ASSIGNMENTS.map((r) => <button key={r.id} type="button" className="lz-rule" aria-pressed={r.id === ruleId} onClick={() => setRuleId(r.id)}><small>{r.kind}</small>{r.label}</button>)}
        </div>
      )}
      {lens === "place" && !finished && <p className="lz-request"><small>Request {q + 1} of {LZ_SCENARIOS.length}</small>{scenario.text}</p>}

      <div className="lz-split">
        <div className="lz-tree">
          <div className="lz-trunk">{box(lzNode("tenant"))}{box(lzNode("org"))}</div>
          <ul className="lz-areas">{lzChildren("org").map((n) => <li key={n.id} className={`lz-area ${n.id}`}>{box(n)}<ul>{lzChildren(n.id).map(branch)}</ul></li>)}</ul>
          <p className="lz-key" aria-hidden><span className="lz-node group">Management group</span><span className="lz-node subscription">Subscription</span></p>
        </div>

        <div className="lz-detail" aria-live="polite">
          {lens === "explore" && <NodeDetail id={sel} />}
          {lens === "inherit" && <>
            <h3>{rule.label}</h3>
            <p>{rule.effect}</p>
            <p>{rule.why}</p>
            <dl><dt>Assigned at</dt><dd>{rule.scopes.map((s) => lzNode(s).name).join(" and ")}</dd></dl>
          </>}
          {lens === "place" && (finished ? <>
            <h3>{score} of {LZ_SCENARIOS.length} right first time</h3>
            <p>The question to ask is always the same: what does this workload need, and who else shares those rules?</p>
            <button type="button" className="cmd primary" onClick={() => { setQ(0); setGuess(null); setScore(0); }}>Go again</button>
          </> : guess === null ? <>
            <h3>Your call</h3>
            <p>Think about who uses it, and whether it needs the corporate network.</p>
          </> : right ? <>
            <h3 className="good-text">Yes, {lzNode(guess).name}</h3>
            <p>{scenario.why}</p>
            <button type="button" className="cmd primary" onClick={() => { setQ(q + 1); setGuess(null); }}>{q + 1 < LZ_SCENARIOS.length ? "Next request" : "See your score"}</button>
          </> : <>
            <h3 className="bad-text">Not {lzNode(guess).name}</h3>
            <p>{lzReaches(guess, scenario.answer) ? "You're in the right area. That group only holds other groups, so go one level further down." : lzNode(guess).what}</p>
            <p>Try another.</p>
          </>)}
        </div>
      </div>
    </section>
  );
}

function NodeDetail({ id }: { id: string }) {
  const n = lzNode(id);
  const rules = lzRulesAt(id);
  return (
    <>
      <span className="eyebrow">{n.kind === "subscription" ? "Subscription" : "Management group"}</span>
      <h3>{n.name}</h3>
      <p>{n.what}</p>
      <dl>
        <dt>Run by</dt><dd>{n.owner}</dd>
        <dt>Holds</dt><dd><ul>{n.holds.map((h) => <li key={h}>{h}</li>)}</ul></dd>
        <dt>What applies</dt>
        <dd>{rules.length ? <ul>{rules.map((r) => <li key={r.assignment.id}>{r.assignment.label} <span className="hint">({r.from === id ? "assigned here" : `from ${lzNode(r.from).name}`})</span></li>)}</ul> : "None of our examples"}</dd>
      </dl>
      {n.tip && <p className="lz-tip">{n.tip}</p>}
    </>
  );
}

const PLACES: Record<LzPlace, { x: number; y: number; w: number; name: string; sub: string }> = {
  onprem: { x: 8, y: 92, w: 104, name: "Office", sub: "on-premises" },
  hub: { x: 152, y: 92, w: 116, name: "Hub", sub: "firewall, gateway" },
  identity: { x: 308, y: 18, w: 104, name: "Identity", sub: "sign-in servers" },
  corp: { x: 308, y: 166, w: 104, name: "Corp app", sub: "spoke network" },
  internet: { x: 8, y: 300, w: 104, name: "Internet", sub: "customers" },
  online: { x: 152, y: 300, w: 116, name: "Online app", sub: "web shop" },
  sandbox: { x: 308, y: 300, w: 104, name: "Sandbox", sub: "experiments" },
};
const H = 58;
const ROADS: [LzPlace, LzPlace][] = [["onprem", "hub"], ["hub", "identity"], ["hub", "corp"], ["internet", "online"]];
/** From the edge of one box to the edge of the next: sideways, or straight up when they share a column. */
function road(a: LzPlace, b: LzPlace) {
  const p = PLACES[a], r = PLACES[b];
  if (p.x === r.x) { const up = p.y > r.y; return `M${p.x + p.w / 2} ${up ? p.y : p.y + H} V${up ? r.y + H : r.y}`; }
  const right = r.x > p.x;
  const x1 = right ? p.x + p.w : p.x, x2 = right ? r.x : r.x + r.w, y1 = p.y + H / 2, y2 = r.y + H / 2, m = (x1 + x2) / 2;
  return `M${x1} ${y1} C${m} ${y1} ${m} ${y2} ${x2} ${y2}`;
}

function Journeys() {
  const start = useStartLab();
  const [id, setId] = useState(LZ_JOURNEYS[0].id);
  const j = LZ_JOURNEYS.find((x) => x.id === id)!;
  const legs = j.path.slice(1).map((b, i) => road(j.path[i], b));
  return (
    <section className="panel" aria-labelledby="lz-net">
      <h2 id="lz-net">How the networks join up</h2>
      <p>Internal traffic goes through one hub. Public sites don't touch it, and sandboxes aren't connected at all.</p>
      <div className="lz-rules" role="group" aria-label="Journeys">
        {LZ_JOURNEYS.map((x) => <button key={x.id} type="button" className="lz-rule" aria-pressed={x.id === id} onClick={() => setId(x.id)}>{x.label}</button>)}
      </div>
      <div className="lz-split net">
        <svg className="lz-net" viewBox="0 0 420 376" role="img" aria-label={`${j.path.map((p) => PLACES[p].name).join(" to ")}${j.blocked ? ", refused" : ""}`}>
          {ROADS.map(([a, b]) => <path key={a + b} className="lz-road" d={road(a, b)} />)}
          {legs.map((d) => <path key={id + d} className={j.blocked ? "lz-leg blocked" : "lz-leg"} d={d} />)}
          {(Object.keys(PLACES) as LzPlace[]).map((k) => {
            const p = PLACES[k];
            return <g key={k} className={j.path.includes(k) ? "lz-place on" : "lz-place"}><rect x={p.x} y={p.y} width={p.w} height={H} rx={8} /><text x={p.x + p.w / 2} y={p.y + 25}>{p.name}</text><text className="sub" x={p.x + p.w / 2} y={p.y + 43}>{p.sub}</text></g>;
          })}
          {j.blocked && <g className="lz-stop"><circle cx={360} cy={262} r={13} /><path d="M355 257 l10 10 M365 257 l-10 10" /></g>}
        </svg>
        <div className="lz-detail" aria-live="polite">
          <h3>{j.label}{j.blocked ? ": refused" : ""}</h3>
          <ol>{j.steps.map((s) => <li key={s}>{s}</li>)}</ol>
          {j.lab && <button type="button" className="cmd" onClick={() => start(j.lab!.id)}>{j.lab.label}</button>}
        </div>
      </div>
    </section>
  );
}

function Build() {
  return (
    <section className="panel" aria-labelledby="lz-build">
      <h2 id="lz-build">The order it gets built in</h2>
      <ol className="lz-build">
        {LZ_BUILD.map((b) => <li key={b.title}><small>{b.who}</small><h3>{b.title}</h3><p>{b.text}</p></li>)}
      </ol>
      <p className="hint">Steps 1 to 3 happen once. Step 4 repeats for every workload.</p>
    </section>
  );
}

function TryIt() {
  const { startSandbox } = useStore();
  const start = useStartLab();
  const open = () => {
    if (!confirm("Open the landing zone starter in the sandbox? This replaces your current sandbox network. Labs aren't affected.")) return;
    startSandbox("landing-zone");
    location.hash = href("managementgroups");
  };
  return (
    <section className="panel" aria-labelledby="lz-try">
      <h2 id="lz-try">Try it for real</h2>
      <p>The starter is a working version of this tree with a subscription in each main area, a hub firewall and the policies above. It's slightly smaller: no Security or Local groups.</p>
      <div className="actions">
        <button type="button" className="cmd primary" onClick={() => start("landing-zone-corp")}>Lab: build a spoke in Corp</button>
        <button type="button" className="cmd" onClick={open}>Open the starter in the sandbox</button>
      </div>
    </section>
  );
}
