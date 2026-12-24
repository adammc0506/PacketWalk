// The Labs page: every lab grouped by topic, in a suggested order, with level, length and what's been finished.

import { useState } from "react";
import { LAB_LEVELS, nextLab, pairedLab, type LabLevel } from "../labCatalogue";
import type { LabSource } from "../labSource";
import { LevelTag } from "../levelTag";
import { awsHref, CLOUD_NAMES, CLOUDS, href, sharedHref, type Cloud } from "../nav";
import { BladeLayout, Empty } from "../ui";

export function LabsPage({ home, cloud, labs }: { home: string; /** The cloud whose frame this is. */ cloud: Cloud; labs: Record<Cloud, LabSource> }) {
  const [show, setShow] = useState<Cloud | "both">("both");
  const [q, setQ] = useState("");
  const [level, setLevel] = useState<LabLevel | "All">("All");
  const [todoOnly, setTodoOnly] = useState(false);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const clouds = CLOUDS.filter((c) => show === "both" || show === c);
  const groups = clouds.flatMap((c) => labs[c].groups.map((g) => ({
    ...g, cloud: c,
    shown: g.labs.filter((e) => {
      const l = labs[c].lab(e.id);
      const text = `${g.title} ${l.title} ${e.skill} ${l.goal}`.toLowerCase();
      return (level === "All" || e.level === level) && (!todoOnly || !labs[c].finished.includes(e.id)) && words.every((w) => text.includes(w));
    }),
  }))).filter((g) => g.shown.length);
  // Progress is about the cloud being looked at, once it has labs.
  const mine = labs[cloud].now ? labs[cloud] : labs.azure;
  const bothHaveLabs = CLOUDS.every((c) => labs[c].groups.length > 0);
  return (
    <BladeLayout home={home} crumbs={[{ label: "Labs" }]} title="Labs" type="Each one starts with a network that needs fixing or finishing" icon="i-lab">
      <Progress labs={mine} />

      <div className="labs-filter" role="search">
        <input type="search" aria-label="Search labs" placeholder="Search labs, e.g. DNS or firewall" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="segmented" role="group" aria-label="Cloud">
          {(["both", ...CLOUDS] as const).map((c) => <button key={c} type="button" aria-pressed={show === c} onClick={() => setShow(c)}>{c === "both" ? "Both" : CLOUD_NAMES[c]}</button>)}
        </div>
        <div className="segmented" role="group" aria-label="Level">
          {(["All", ...LAB_LEVELS] as const).map((l) => <button key={l} type="button" aria-pressed={level === l} onClick={() => setLevel(l)}>{l}</button>)}
        </div>
        <label className="inline-check"><input type="checkbox" checked={todoOnly} onChange={(e) => setTodoOnly(e.target.checked)} /> Hide finished</label>
      </div>

      {groups.map((g) => (
        <section key={`${g.cloud}-${g.id}`} className="lab-group" aria-labelledby={`lg-${g.cloud}-${g.id}`}>
          <header>
            <span className={`res-icon ${g.icon}`} aria-hidden />
            <div>
              <h2 id={`lg-${g.cloud}-${g.id}`}>{g.title}{bothHaveLabs && <span className="cross-cloud"> {CLOUD_NAMES[g.cloud]}</span>}</h2>
              <p className="hint">{g.blurb}</p>
            </div>
            <span className="lab-group-count">{g.labs.filter((e) => labs[g.cloud].finished.includes(e.id)).length} of {g.labs.length} finished</span>
          </header>
          <ul className="lab-cards">
            {g.shown.map((e) => {
              const from = labs[g.cloud];
              const l = from.lab(e.id);
              const isDone = from.finished.includes(e.id);
              const current = e.id === from.now?.id;
              const pair = pairedLab(e.id);
              return (
                <li key={e.id}>
                  <button type="button" className={current ? "lab-card current" : "lab-card"} aria-current={current || undefined} onClick={() => from.start(e.id)}>
                    <span className="lab-card-top"><LevelTag level={e.level} />{isDone ? <span className="lab-done">✓ Finished</span> : current && from.now!.count > 0 ? <span className="lab-doing">Step {from.now!.current + 1} of {l.steps}</span> : null}</span>
                    <strong>{l.title}</strong>
                    <span className="lab-card-skill">{e.skill}</span>
                    <span className="lab-card-foot">{l.steps} steps</span>
                  </button>
                  {pair && <button type="button" className="link lab-pair" onClick={() => labs[pair.cloud].start(pair.id)}>Same idea in {CLOUD_NAMES[pair.cloud]}: {labs[pair.cloud].lab(pair.id).title}</button>}
                </li>
              );
            })}
            {g.cloud === "azure" && g.id === "governance" && !words.length && (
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
      {!groups.length && (show === "aws" && !labs.aws.groups.length
        ? <Empty>There are no AWS labs yet. They start once the AWS side can test a connection. Until then, <a href={sharedHref("compare")}>compare Azure and AWS</a>.</Empty>
        : <Empty>No labs match. Clear the search or pick another level.</Empty>)}
    </BladeLayout>
  );
}

/** The lab in hand, and the next one when it's finished. */
function Progress({ labs }: { labs: LabSource }) {
  const p = labs.now;
  if (!p) return null;
  const order = labs.groups.flatMap((g) => g.labs.map((l) => l.id));
  const group = labs.groups.find((g) => g.labs.some((l) => l.id === p.id));
  const { title, steps } = labs.lab(p.id);
  const next = p.complete ? nextLab(p.id, labs.finished, order) : undefined;
  return (
    <section className="labs-now" aria-label="Your progress">
      <div className="labs-now-text">
        <span className="eyebrow">{p.complete ? "Finished" : p.count ? "In progress" : "Ready to start"} · {group?.title}</span>
        <h2>{title}</h2>
        <div className="progress" role="img" aria-label={`${p.count} of ${steps} steps done`}><div className="bar" style={{ width: `${(p.count / steps) * 100}%` }} /></div>
        <p className="hint">{p.count} of {steps} steps</p>
      </div>
      <div className="labs-now-go">
        {next
          ? <><button type="button" className="cmd primary" onClick={() => labs.start(next)}>Next: {labs.lab(next).title}</button><a className="cmd" href={labs.cloud === "aws" ? awsHref() : href()}>Back to this lab</a></>
          : <button type="button" className="cmd primary" onClick={() => labs.start(p.id)}>{p.count ? "Continue" : "Start"}</button>}
        <p className="hint">{order.filter((id) => labs.finished.includes(id)).length} of {order.length} labs finished</p>
      </div>
    </section>
  );
}
