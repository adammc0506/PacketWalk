// Azure | AWS in the top bar. Each side of the switch links to the last page opened in that cloud.
import { useEffect, useState } from "react";
import { CLOUDS, type Cloud, parseLastPages, withLastPage } from "./nav";

const KEY = "packetwalk.lastpages.v1";
const NAMES: Record<Cloud, string> = { azure: "Azure", aws: "AWS" };

export function CloudSwitch({ cloud, address }: { cloud: Cloud; /** The current address (location.hash). */ address: string }) {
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
  return (
    <nav className="cloud-switch" aria-label="Cloud">
      {CLOUDS.map((c) => (
        <a key={c} href={now[c]} aria-current={c === cloud ? "true" : undefined}>{NAMES[c]}{c === "aws" && <> <span className="pill">Preview</span></>}</a>
      ))}
    </nav>
  );
}
