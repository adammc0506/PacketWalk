// Azure and AWS side by side, page by page, with the difference that matters. The rows are in crosswalk.ts.
import { useEffect, useRef, useState } from "react";
import { CROSSWALK, pageHref, stateOf, type CrossRow } from "../crosswalk";
import { CLOUD_NAMES, CLOUDS, type Cloud } from "../nav";
import { BladeLayout, Empty, useTitle } from "../ui";

function Side({ row, cloud }: { row: CrossRow; cloud: Cloud }) {
  const to = pageHref(row, cloud);
  const state = stateOf(row, cloud);
  return (
    <div className="cross-side">
      <span className="cross-cloud">{CLOUD_NAMES[cloud]}</span>
      {to ? <a href={to}>{row[cloud].name}</a> : <span>{row[cloud].name}</span>}
      {state === "coming" && <>{" "}<span className="cross-state">Coming</span></>}
    </div>
  );
}

/** A source's page name, from its address: "vpc-peering-basics". */
const sourceName = (url: string) => url.split("/").pop()!.replace(/\.html$/, "");

export function ComparePage({ home, row }: { home: string; /** The row an "Equivalent in ..." link asked for. */ row?: string }) {
  useTitle("PacketWalk: Azure and AWS networking compared");
  const [q, setQ] = useState("");
  const asked = useRef<HTMLElement>(null);
  useEffect(() => { asked.current?.focus(); asked.current?.scrollIntoView({ block: "center" }); }, [row]);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const topics = CROSSWALK.map((t) => ({
    ...t, rows: t.rows.filter((r) => { const text = `${t.title} ${r.azure.name} ${r.aws.name} ${r.difference}`.toLowerCase(); return words.every((w) => text.includes(w)); }),
  })).filter((t) => t.rows.length);
  return (
    <BladeLayout home={home} crumbs={[{ label: "Compare Azure and AWS" }]} title="Compare Azure and AWS" type="The same job in each cloud, and the difference that matters" icon="i-compare">
      <p>Know one cloud? Find what you know, and see what it's called in the other and what will surprise you. AWS pages marked "Coming" aren't built in PacketWalk yet.</p>
      <div className="labs-filter" role="search">
        <input type="search" aria-label="Search the comparison" placeholder="Search, e.g. NAT or firewall" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {topics.map((t) => (
        <section key={t.id} aria-labelledby={`cross-${t.id}`}>
          <h2 className="section-title" id={`cross-${t.id}`}>{t.title}</h2>
          <ul className="cross-list">
            {t.rows.map((r) => (
              <li key={r.id}>
                <article className={r.id === row ? "cross-row asked" : "cross-row"} ref={r.id === row ? asked : undefined} tabIndex={r.id === row ? -1 : undefined} aria-label={`${r.azure.name} and ${r.aws.name}`}>
                  {CLOUDS.map((c) => <Side key={c} row={r} cloud={c} />)}
                  <div className="cross-diff">
                    <p>{r.difference}</p>
                    <p className="hint">Sources: {r.sources.map((s, i) => <span key={s}>{i > 0 && ", "}<a href={s} target="_blank" rel="noreferrer">{sourceName(s)}</a></span>)}</p>
                  </div>
                </article>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!topics.length && <Empty>Nothing matches. Try another word.</Empty>}
    </BladeLayout>
  );
}
