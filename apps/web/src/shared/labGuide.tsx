// The lab guide's parts, the same in both clouds. Each cloud passes in its own lab, progress and actions.
import { useEffect, useRef, useState } from "react";
import { groupIn, type LabGroup } from "./labCatalogue";
import type { LabProgress, LabText } from "./labSteps";
import { LevelTag } from "./levelTag";
import { sharedHref } from "./nav";

/** Labs (guided or challenge) or Sandbox (free building, saved separately). */
export function ModeSwitch({ mode, onPick }: { mode: "lab" | "sandbox"; onPick: (mode: "lab" | "sandbox") => void }) {
  return (
    <div className="segmented mode-switch" role="group" aria-label="Workspace">
      <button type="button" aria-pressed={mode === "lab"} onClick={() => onPick("lab")}>Labs</button>
      <button type="button" aria-pressed={mode === "sandbox"} onClick={() => onPick("sandbox")}>Sandbox</button>
    </div>
  );
}

/** Which lab this is, and the way to the rest. */
export function LabStrip({ groups, labId, finished }: { groups: LabGroup[]; labId: string; finished: string[] }) {
  const g = groupIn(groups, labId);
  const n = g ? g.labs.findIndex((l) => l.id === labId) : -1;
  return (
    <div className="lab-strip">
      {g && <span className="lab-strip-where"><span className={`res-icon small ${g.icon}`} aria-hidden />{g.title}, lab {n + 1} of {g.labs.length}</span>}
      {g && <LevelTag level={g.labs[n].level} />}
      <a className="cmd lab-strip-all" href={sharedHref("labs")}>All {groups.flatMap((x) => x.labs).length} labs{finished.length ? ` (${finished.length} finished)` : ""}</a>
    </div>
  );
}

/** The lab card on Home: Challenge (goal only) or Guided (step list). */
export function LabCard({ lab: LAB, progress: p, guided, setGuided, next, test }: {
  lab: LabText;
  progress: LabProgress;
  guided: boolean;
  setGuided: (on: boolean) => void;
  /** The lab to suggest once this one is finished. */
  next?: { title: string; start: () => void };
  /** Where a challenge is tested. */
  test: { link: string; label: string };
}) {
  return (
    <div className="panel challenge">
      <div className="lab-head">
        <h2>Lab: {LAB.title}</h2>
        <div className="segmented" role="group" aria-label="Lab mode">
          <button type="button" aria-pressed={!guided} onClick={() => setGuided(false)}>Challenge</button>
          <button type="button" aria-pressed={guided} onClick={() => setGuided(true)}>Guided</button>
        </div>
      </div>
      <p>{LAB.goal}</p>
      {p.complete && (
        <div className="banner ok">
          <strong>Lab complete.</strong> {LAB.doneText}
          {next && <p className="lab-next"><button type="button" className="cmd primary" onClick={next.start}>Next: {next.title}</button></p>}
        </div>
      )}
      {!guided && (
        <>
          <p className="hint">Hint: {LAB.hint}</p>
          <p className="hint">Stuck? Switch to Guided for a step-by-step walkthrough.</p>
          <a className="cmd primary" href={test.link}>{test.label}</a>
        </>
      )}
      {guided && (
        <>
          <div className="progress" role="progressbar" aria-label="Steps done" aria-valuemin={0} aria-valuemax={LAB.steps.length} aria-valuenow={p.count} aria-valuetext={`${p.count} of ${LAB.steps.length} steps done`}>
            <div className="bar" style={{ width: `${(p.count / LAB.steps.length) * 100}%` }} />
          </div>
          <ol className="steps">
            {LAB.steps.map((s, i) => {
              const state = p.done[i] ? "done" : i === p.current ? "current" : "todo";
              return (
                <li key={s.id} className={state}>
                  <span className="mark" aria-hidden>{p.done[i] ? "✓" : i + 1}</span>
                  <div>
                    <strong>{s.title}</strong>
                    {state === "done" && <span className="sr-only"> (done)</span>}
                    {state === "current" && (
                      <>
                        <p>{s.todo}</p>
                        <p className="why"><strong>Why: </strong>{s.why}</p>
                        <a className="cmd primary" href={s.link}>{s.linkLabel}</a>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          <p className="hint">Steps tick themselves off when PacketWalk sees the change. "Reset lab" on this page starts again.</p>
        </>
      )}
    </div>
  );
}

/** A slim bar on every other page showing the current guided step. */
export function GuideBar({ lab: LAB, progress: p, guided, setGuided, onHome, home, active, onFinished }: {
  lab: LabText;
  progress: LabProgress;
  guided: boolean;
  setGuided: (on: boolean) => void;
  onHome: boolean;
  /** The page with the whole guide. */
  home: string;
  /** Working in a lab, not in the sandbox. */
  active: boolean;
  onFinished: (labId: string) => void;
}) {
  // This bar is on every page, so it's also what remembers a finished lab (guided or not).
  useEffect(() => { if (active && p.complete) onFinished(LAB.id); }, [active, p.complete, LAB.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // When a step ticks, keep its "why" on screen so the learner sees what the change achieved.
  const [justDone, setJustDone] = useState<number | null>(null);
  const prev = useRef(p.count);
  useEffect(() => {
    if (p.count > prev.current) setJustDone(p.done.lastIndexOf(true));
    prev.current = p.count;
  }, [p.count]);
  if (!guided || onHome) return null;
  const step = p.complete ? null : LAB.steps[p.current];
  const done = justDone !== null ? LAB.steps[justDone] : null;
  return (
    <>
    {done && (
      <div className="guide-done" role="status">
        <strong>✓ {done.title}.</strong> {done.why}
        <button type="button" className="link" onClick={() => setJustDone(null)} aria-label="Dismiss">Dismiss</button>
      </div>
    )}
    <div className="guidebar" role="region" aria-label="Lab guide">
      <span className="guide-count">{p.complete ? "Lab complete" : `Step ${p.current + 1} of ${LAB.steps.length}`}</span>
      {step ? (
        <span className="guide-text"><strong>{step.title}:</strong> {step.todo}</span>
      ) : (
        <span className="guide-text">{LAB.doneText} Well done.</span>
      )}
      <span className="guide-actions">
        {step && !window.location.hash.endsWith(step.link.replace(/^#/, "")) && <a href={step.link}>Go there</a>}
        <a href={home}>Open guide</a>
        <button type="button" className="link" onClick={() => setGuided(false)}>Hide</button>
      </span>
    </div>
    </>
  );
}
