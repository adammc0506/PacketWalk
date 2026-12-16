import { HUB_AND_SPOKE_LAB as LAB, progress } from "./labs";
import { href, useStore } from "./store";

function useProgress() {
  const { topology: t, lastTest, visited } = useStore();
  return progress(LAB, { t, lastTest, visited });
}

/** The lab card on Home: Challenge (goal only) or Guided (step list). */
export function LabCard() {
  const { guided, setGuided } = useStore();
  const p = useProgress();
  return (
    <div className="panel challenge">
      <div className="lab-head">
        <h3>Lab: {LAB.title}</h3>
        <div className="segmented" role="group" aria-label="Lab mode">
          <button type="button" aria-pressed={!guided} onClick={() => setGuided(false)}>Challenge</button>
          <button type="button" aria-pressed={guided} onClick={() => setGuided(true)}>Guided</button>
        </div>
      </div>
      <p>{LAB.goal}</p>
      {!guided && (
        <>
          <p className="hint">Hint: {LAB.hint}</p>
          <p className="hint">Stuck? Switch to Guided for a step-by-step walkthrough.</p>
          <a className="cmd primary" href={href("troubleshoot")}>Open Connection troubleshoot</a>
        </>
      )}
      {guided && (
        <>
          <div className="progress" aria-label={`${p.count} of ${LAB.steps.length} steps done`}>
            <div className="bar" style={{ width: `${(p.count / LAB.steps.length) * 100}%` }} />
          </div>
          {p.complete && <div className="banner ok"><strong>Lab complete.</strong> web01 reaches app02 through the hub appliance, and back.</div>}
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
export function GuideBar({ onHome }: { onHome: boolean }) {
  const { guided, setGuided } = useStore();
  const p = useProgress();
  if (!guided || onHome) return null;
  const step = p.complete ? null : LAB.steps[p.current];
  return (
    <div className="guidebar" role="region" aria-label="Lab guide">
      <span className="guide-count">{p.complete ? "Lab complete" : `Step ${p.current + 1} of ${LAB.steps.length}`}</span>
      {step ? (
        <span className="guide-text"><strong>{step.title}:</strong> {step.todo}</span>
      ) : (
        <span className="guide-text">web01 reaches app02 through the hub appliance. Well done.</span>
      )}
      <span className="guide-actions">
        {step && !window.location.hash.endsWith(step.link.replace(/^#/, "")) && <a href={step.link}>Go there</a>}
        <a href={href()}>Open guide</a>
        <button type="button" className="link" onClick={() => setGuided(false)}>Hide</button>
      </span>
    </div>
  );
}
