import { useState } from "react";
import type { SearchHit } from "./search";

/** The top bar's search. `noMatches` is shown when nothing is found; without it the list just stays away. */
export function SearchBox({ find, label, noMatches }: { find: (q: string) => SearchHit[]; label: string; noMatches?: string }) {
  const [q, setQ] = useState("");
  const hits = q ? find(q).slice(0, 8) : [];
  return (
    <div className="search">
      <input type="search" placeholder={label} aria-label={label} value={q} onChange={(e) => setQ(e.target.value)} />
      {hits.length > 0 && (
        <ul className="search-results">
          {hits.map((h) => <li key={h.to}><a href={h.to} onClick={() => setQ("")}>{h.name}<span>{h.type}</span></a></li>)}
        </ul>
      )}
      {noMatches && q.trim() && hits.length === 0 && <p className="search-results search-none" role="status">{noMatches}</p>}
    </div>
  );
}
