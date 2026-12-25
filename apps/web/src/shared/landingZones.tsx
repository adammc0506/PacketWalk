// The parts of the "Landing zones explained" pages, one per cloud. Each cloud brings its own facts: azure/landingZoneMap.ts and aws/landingZoneMap.ts.
import { Fragment, useState, type CSSProperties, type ReactNode } from "react";
import type { LzJourney, LzLevel, LzMap, LzNode, LzStep } from "./landingZoneMap";

/** What the tree calls things. */
export interface LzWords {
  title: string;
  kinds: Record<LzNode["kind"], string>;
  inheritHint: string;
  placeHint: string;
  /** Shown before a guess. */
  think: string;
  /** For a guess that's right but one level too high. */
  deeper: string;
}
export interface LzSpot { x: number; y: number; w: number; name: string; sub: string }
type Lens = "explore" | "inherit" | "place";

/** The levels, as nested steps. */
export function LzLevels({ levels, title, children }: { levels: LzLevel[]; title: string; children: ReactNode }) {
  const [i, setI] = useState(1);
  const l = levels[i];
  return (
    <section className="panel" aria-labelledby="lz-levels">
      <h2 id="lz-levels">{title}</h2>
      <div className="lz-levels">
        <ol>
          {levels.map((x, n) => (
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
      <p className="hint">{children}</p>
    </section>
  );
}

export function LzHierarchy({ map, trunk, first, words, children }: { map: LzMap; /** The boxes at the top, one under the other. The areas are the children of the last. */ trunk: string[]; /** Selected to begin with. */ first: string; words: LzWords; children: ReactNode }) {
  const LENSES: { id: Lens; label: string; hint: string }[] = [
    { id: "explore", label: "Look around", hint: "Pick any box to see what it's for and what it inherits." },
    { id: "inherit", label: "Follow a rule", hint: words.inheritHint },
    { id: "place", label: "Where does it go?", hint: words.placeHint },
  ];
  const { node, childrenOf, ancestors, reaches, applies, assignments, scenarios } = map;
  const areas = childrenOf(trunk[trunk.length - 1]);
  const [lens, setLens] = useState<Lens>("explore");
  const [sel, setSel] = useState(first);
  const [ruleId, setRuleId] = useState(assignments[0].id);
  const [q, setQ] = useState(0);
  const [guess, setGuess] = useState<string | null>(null);
  const [score, setScore] = useState(0);
  const rule = assignments.find((r) => r.id === ruleId)!;
  const scenario = scenarios[q];
  const right = guess === scenario?.answer;
  const finished = q >= scenarios.length;

  const pick = (n: LzNode) => {
    if (lens === "place") {
      if (finished || right) return;
      if (n.id === scenario.answer && guess === null) setScore(score + 1);
      setGuess(n.id);
    } else { setSel(n.id); if (lens === "inherit") setLens("explore"); }
  };
  const look = (n: LzNode): string => {
    if (lens === "inherit") return rule.scopes.includes(n.id) ? "origin" : applies(rule, n.id) ? "reached" : "dim";
    if (lens === "place") return guess === n.id ? (right ? "right" : "wrong") : "";
    return n.id === sel ? "selected" : ancestors(sel).includes(n.id) ? "above" : reaches(sel, n.id) ? "below" : "";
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
    const kids = childrenOf(n.id);
    return (
      <li key={n.id}>
        {box(n)}
        {kids.length > 0 && <ul>{kids.map(branch)}</ul>}
      </li>
    );
  };

  return (
    <section className="panel" aria-labelledby="lz-tree">
      <h2 id="lz-tree">{words.title}</h2>
      <p>{children}</p>
      <div className="segmented lz-lens" role="group" aria-label="What to do with the diagram">
        {LENSES.map((l) => <button key={l.id} type="button" aria-pressed={lens === l.id} onClick={() => setLens(l.id)}>{l.label}</button>)}
      </div>
      <p className="hint">{LENSES.find((l) => l.id === lens)!.hint}</p>

      {lens === "inherit" && (
        <div className="lz-rules" role="group" aria-label="Rules">
          {assignments.map((r) => <button key={r.id} type="button" className="lz-rule" aria-pressed={r.id === ruleId} onClick={() => setRuleId(r.id)}><small>{r.kind}</small>{r.label}</button>)}
        </div>
      )}
      {lens === "place" && !finished && <p className="lz-request"><small>Request {q + 1} of {scenarios.length}</small>{scenario.text}</p>}

      <div className="lz-split">
        <div className="lz-tree">
          <div className="lz-trunk">{trunk.map((x) => <Fragment key={x}>{box(node(x))}</Fragment>)}</div>
          <ul className="lz-areas" style={areas.length === 4 ? undefined : { "--lz-areas": areas.length } as CSSProperties}>{areas.map((n) => <li key={n.id} className={`lz-area ${n.id}`}>{box(n)}<ul>{childrenOf(n.id).map(branch)}</ul></li>)}</ul>
          <p className="lz-key" aria-hidden><span className="lz-node group">{words.kinds.group}</span><span className="lz-node subscription">{words.kinds.subscription}</span></p>
        </div>

        <div className="lz-detail" aria-live="polite">
          {lens === "explore" && <NodeDetail map={map} id={sel} words={words} />}
          {lens === "inherit" && <>
            <h3>{rule.label}</h3>
            <p>{rule.effect}</p>
            <p>{rule.why}</p>
            <dl><dt>Assigned at</dt><dd>{rule.scopes.map((s) => node(s).name).join(" and ")}</dd></dl>
          </>}
          {lens === "place" && (finished ? <>
            <h3>{score} of {scenarios.length} right first time</h3>
            <p>The question to ask is always the same: what does this workload need, and who else shares those rules?</p>
            <button type="button" className="cmd primary" onClick={() => { setQ(0); setGuess(null); setScore(0); }}>Go again</button>
          </> : guess === null ? <>
            <h3>Your call</h3>
            <p>{words.think}</p>
          </> : right ? <>
            <h3 className="good-text">Yes, {node(guess).name}</h3>
            <p>{scenario.why}</p>
            <button type="button" className="cmd primary" onClick={() => { setQ(q + 1); setGuess(null); }}>{q + 1 < scenarios.length ? "Next request" : "See your score"}</button>
          </> : <>
            <h3 className="bad-text">Not {node(guess).name}</h3>
            <p>{reaches(guess, scenario.answer) ? words.deeper : node(guess).what}</p>
            <p>Try another.</p>
          </>)}
        </div>
      </div>
    </section>
  );
}

function NodeDetail({ map, id, words }: { map: LzMap; id: string; words: LzWords }) {
  const n = map.node(id);
  const rules = map.rulesAt(id);
  return (
    <>
      <span className="eyebrow">{words.kinds[n.kind]}</span>
      <h3>{n.name}</h3>
      <p>{n.what}</p>
      <dl>
        <dt>Run by</dt><dd>{n.owner}</dd>
        <dt>Holds</dt><dd><ul>{n.holds.map((h) => <li key={h}>{h}</li>)}</ul></dd>
        <dt>What applies</dt>
        <dd>{rules.length ? <ul>{rules.map((r) => <li key={r.assignment.id}>{r.assignment.label} <span className="hint">({r.from === id ? "assigned here" : `from ${map.node(r.from).name}`})</span></li>)}</ul> : "None of our examples"}</dd>
      </dl>
      {n.tip && <p className="lz-tip">{n.tip}</p>}
    </>
  );
}

const H = 58;
/** From the edge of one box to the edge of the next: sideways, or straight up when they share a column. */
function road(p: LzSpot, r: LzSpot) {
  if (p.x === r.x) { const up = p.y > r.y; return `M${p.x + p.w / 2} ${up ? p.y : p.y + H} V${up ? r.y + H : r.y}`; }
  const right = r.x > p.x;
  const x1 = right ? p.x + p.w : p.x, x2 = right ? r.x : r.x + r.w, y1 = p.y + H / 2, y2 = r.y + H / 2, m = (x1 + x2) / 2;
  return `M${x1} ${y1} C${m} ${y1} ${m} ${y2} ${x2} ${y2}`;
}

/** Boxes joined by roads, and one journey at a time along them. The drawing is 420 by 376. */
export function LzJourneys({ journeys, places, roads, stop, start, title, children }: { journeys: LzJourney[]; places: Record<string, LzSpot>; roads: [string, string][]; /** Where the cross goes on a journey that's refused, unless it says so itself. */ stop: [number, number]; start: (labId: string) => void; title: string; children: ReactNode }) {
  const [id, setId] = useState(journeys[0].id);
  const j = journeys.find((x) => x.id === id)!;
  const [sx, sy] = j.stop ?? stop;
  const legs = j.path.slice(1).map((b, i) => road(places[j.path[i]], places[b]));
  return (
    <section className="panel" aria-labelledby="lz-net">
      <h2 id="lz-net">{title}</h2>
      <p>{children}</p>
      <div className="lz-rules" role="group" aria-label="Journeys">
        {journeys.map((x) => <button key={x.id} type="button" className="lz-rule" aria-pressed={x.id === id} onClick={() => setId(x.id)}>{x.label}</button>)}
      </div>
      <div className="lz-split net">
        <svg className="lz-net" viewBox="0 0 420 376" role="img" aria-label={`${j.path.map((p) => places[p].name).join(" to ")}${j.blocked ? ", refused" : ""}`}>
          {roads.map(([a, b]) => <path key={a + b} className="lz-road" d={road(places[a], places[b])} />)}
          {legs.map((d) => <path key={id + d} className={j.blocked ? "lz-leg blocked" : "lz-leg"} d={d} />)}
          {Object.keys(places).map((k) => {
            const p = places[k];
            return <g key={k} className={j.path.includes(k) ? "lz-place on" : "lz-place"}><rect x={p.x} y={p.y} width={p.w} height={H} rx={8} /><text x={p.x + p.w / 2} y={p.y + 25}>{p.name}</text><text className="sub" x={p.x + p.w / 2} y={p.y + 43}>{p.sub}</text></g>;
          })}
          {j.blocked && <g className="lz-stop"><circle cx={sx} cy={sy} r={13} /><path d={`M${sx - 5} ${sy - 5} l10 10 M${sx + 5} ${sy - 5} l-10 10`} /></g>}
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

export function LzBuild({ steps, children }: { steps: LzStep[]; children: ReactNode }) {
  return (
    <section className="panel" aria-labelledby="lz-build">
      <h2 id="lz-build">The order it gets built in</h2>
      <ol className="lz-build">
        {steps.map((b) => <li key={b.title}><small>{b.who}</small><h3>{b.title}</h3><p>{b.text}</p></li>)}
      </ol>
      <p className="hint">{children}</p>
    </section>
  );
}
