// The Labs page: every lab grouped by topic, in a suggested order, with level, length and what's been finished.

import { useState } from "react";
import { useStartLab, useProgress } from "../guide";
import { catalogueEntry, groupOfLab, LAB_GROUPS, LAB_LEVELS, LAB_ORDER, nextLab, type LabLevel } from "../../shared/labCatalogue";
import { LABS } from "../labs";
import { href, sharedHref, useStore } from "../store";
import { Blade, Empty } from "../ui";

const lab = (id: string) => LABS.find((l) => l.id === id)!;

export function LabsPage() {
  const { labId, labsDone } = useStore();
  const start = useStartLab();
  const p = useProgress();
  const [q, setQ] = useState("");
  const [level, setLevel] = useState<LabLevel | "All">("All");
  const [todoOnly, setTodoOnly] = useState(false);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const groups = LAB_GROUPS.map((g) => ({
    ...g,
    shown: g.labs.filter((e) => {
      const text = `${g.title} ${lab(e.id).title} ${e.skill} ${lab(e.id).goal}`.toLowerCase();
      return (level === "All" || e.level === level) && (!todoOnly || !labsDone.includes(e.id)) && words.every((w) => text.includes(w));
    }),
  })).filter((g) => g.shown.length);
  const done = LAB_ORDER.filter((id) => labsDone.includes(id)).length;
  const next = p.complete ? nextLab(labId, labsDone) : undefined;
  return (
    <Blade crumbs={[{ label: "Labs" }]} title="Labs" type="Each one starts with a network that needs fixing or finishing" icon="i-lab">
      <section className="labs-now" aria-label="Your progress">
        <div className="labs-now-text">
          <span className="eyebrow">{p.complete ? "Finished" : p.count ? "In progress" : "Ready to start"} · {groupOfLab(labId)?.title}</span>
          <h2>{lab(labId).title}</h2>
          <div className="progress" role="img" aria-label={`${p.count} of ${lab(labId).steps.length} steps done`}><div className="bar" style={{ width: `${(p.count / lab(labId).steps.length) * 100}%` }} /></div>
          <p className="hint">{p.count} of {lab(labId).steps.length} steps</p>
        </div>
        <div className="labs-now-go">
          {next
            ? <><button type="button" className="cmd primary" onClick={() => start(next)}>Next: {lab(next).title}</button><a className="cmd" href={href()}>Back to this lab</a></>
            : <button type="button" className="cmd primary" onClick={() => start(labId)}>{p.count ? "Continue" : "Start"}</button>}
          <p className="hint">{done} of {LAB_ORDER.length} labs finished</p>
        </div>
      </section>

      <div className="labs-filter" role="search">
        <input type="search" aria-label="Search labs" placeholder="Search labs, e.g. DNS or firewall" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="segmented" role="group" aria-label="Level">
          {(["All", ...LAB_LEVELS] as const).map((l) => <button key={l} type="button" aria-pressed={level === l} onClick={() => setLevel(l)}>{l}</button>)}
        </div>
        <label className="inline-check"><input type="checkbox" checked={todoOnly} onChange={(e) => setTodoOnly(e.target.checked)} /> Hide finished</label>
      </div>

      {groups.map((g) => (
        <section key={g.id} className="lab-group" aria-labelledby={`lg-${g.id}`}>
          <header>
            <span className={`res-icon ${g.icon}`} aria-hidden />
            <div>
              <h2 id={`lg-${g.id}`}>{g.title}</h2>
              <p className="hint">{g.blurb}</p>
            </div>
            <span className="lab-group-count">{g.labs.filter((e) => labsDone.includes(e.id)).length} of {g.labs.length} finished</span>
          </header>
          <ul className="lab-cards">
            {g.shown.map((e) => {
              const l = lab(e.id);
              const isDone = labsDone.includes(e.id);
              const current = e.id === labId;
              return (
                <li key={e.id}>
                  <button type="button" className={current ? "lab-card current" : "lab-card"} aria-current={current || undefined} onClick={() => start(e.id)}>
                    <span className="lab-card-top"><LevelTag level={e.level} />{isDone ? <span className="lab-done">✓ Finished</span> : current && p.count > 0 ? <span className="lab-doing">Step {p.current + 1} of {l.steps.length}</span> : null}</span>
                    <strong>{l.title}</strong>
                    <span className="lab-card-skill">{e.skill}</span>
                    <span className="lab-card-foot">{l.steps.length} steps</span>
                  </button>
                </li>
              );
            })}
            {g.id === "governance" && !words.length && (
              <li><a className="lab-card explain" href={href("landingzones")}>
                <span className="lab-card-top"><span className="lab-level">Interactive guide</span></span>
                <strong>Landing zones explained</strong>
                <span className="lab-card-skill">The big picture first: how an organisation lays out Azure</span>
                <span className="lab-card-foot">Nothing to set up</span>
              </a></li>
            )}
          </ul>
        </section>
      ))}
      {!groups.length && <Empty>No labs match. Clear the search or pick another level.</Empty>}
    </Blade>
  );
}

export function LevelTag({ level }: { level: LabLevel }) {
  const n = LAB_LEVELS.indexOf(level) + 1;
  return <span className="lab-level"><span className="lab-dots" aria-hidden>{LAB_LEVELS.map((l, i) => <i key={l} className={i < n ? "on" : ""} />)}</span>{level}</span>;
}

/** On Home: which lab this is and the way to the rest (replaces a wall of 27 buttons). */
export function LabStrip() {
  const { labId, labsDone } = useStore();
  const g = groupOfLab(labId);
  const e = catalogueEntry(labId);
  return (
    <div className="lab-strip">
      {g && <span className="lab-strip-where"><span className={`res-icon small ${g.icon}`} aria-hidden />{g.title}, lab {g.labs.findIndex((l) => l.id === labId) + 1} of {g.labs.length}</span>}
      {e && <LevelTag level={e.level} />}
      <a className="cmd lab-strip-all" href={sharedHref("labs")}>All {LABS.length} labs{labsDone.length ? ` (${labsDone.length} finished)` : ""}</a>
    </div>
  );
}
