// Azure | AWS in the top bar. Each side of the switch links to the last page opened in that cloud.
import { useEffect, useState, type MouseEvent } from "react";
import { CLOUD_NAMES, CLOUDS, type Cloud, isShared, parseLastPages, withLastPage } from "./nav";

const KEY = "packetwalk.lastpages.v1";

export function CloudSwitch({ cloud, address, onPick }: { cloud: Cloud; /** The current address (location.hash). */ address: string; onPick: (cloud: Cloud) => void }) {
  const [last, setLast] = useState(() => {
    try { return parseLastPages(localStorage.getItem(KEY)); } catch { return parseLastPages(null); }
  });
  const now = withLastPage(last, cloud, address);
  useEffect(() => {
    if (now[cloud] === last[cloud]) return;
    setLast(now);
    try { localStorage.setItem(KEY, JSON.stringify(now)); } catch { /* storage unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloud, address]);
  // A shared page's address doesn't say which cloud it's shown in, and may be the one already open: say so, then go there.
  const pick = (c: Cloud) => (e: MouseEvent) => {
    if (!isShared(now[c]) || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    onPick(c);
    window.location.hash = now[c];
  };
  return (
    <nav className="cloud-switch" aria-label="Cloud">
      {CLOUDS.map((c) => (
        <a key={c} href={now[c]} onClick={pick(c)} aria-current={c === cloud ? "true" : undefined}>{CLOUD_NAMES[c]}{c === "aws" && <> <span className="pill">Preview</span></>}</a>
      ))}
    </nav>
  );
}
