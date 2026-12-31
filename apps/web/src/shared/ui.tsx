// Page parts both clouds use.
import { useEffect, useState, type ReactNode } from "react";

export interface Crumb { label: string; to?: string }

export function Breadcrumbs({ home, items }: { /** The cloud's home page. */ home: string; items: Crumb[] }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      <a href={home}>Home</a>
      {items.map((c, i) => (
        <span key={i}>
          <span className="sep" aria-hidden>›</span>
          {c.to ? <a href={c.to}>{c.label}</a> : <span>{c.label}</span>}
        </span>
      ))}
    </nav>
  );
}

export interface MenuItem { key: string; label: string; group?: string }

/** A page's layout, without anything that belongs to one cloud: title, type, command bar, its own left menu and content. */
export function BladeLayout(props: {
  home: string;
  crumbs: Crumb[];
  title: string;
  type: string;
  icon: string;
  commands?: ReactNode;
  menu?: MenuItem[];
  active?: string;
  /** Link to one of the page's own tabs. Needed with `menu`. */
  tabHref?: (tab: string) => string;
  children: ReactNode;
}) {
  const tab = props.menu?.find((m) => m.key === props.active)?.label;
  useTitle(pageTitle(props.title, tab));
  const groups = [...new Set((props.menu ?? []).map((m) => m.group ?? ""))];
  return (
    <div className="blade">
      <Breadcrumbs home={props.home} items={props.crumbs} />
      <header className="blade-head">
        <span className={`res-icon ${props.icon}`} aria-hidden />
        <div>
          <h1>{props.title}{props.active && props.menu ? <span className="thin"> | {props.menu.find((m) => m.key === props.active)?.label}</span> : null}</h1>
          <div className="subtitle">{props.type}</div>
        </div>
      </header>
      <div className={props.menu ? "blade-body with-menu" : "blade-body"}>
        {props.menu && (
          <nav className="res-menu" aria-label={`${props.title} menu`}>
            {groups.map((g) => (
              <div key={g}>
                {g && <div className="menu-group">{g}</div>}
                {props.menu!.filter((m) => (m.group ?? "") === g).map((m) => (
                  <a key={m.key} href={props.tabHref!(m.key)} className={m.key === props.active ? "active" : ""} aria-current={m.key === props.active ? "page" : undefined}>{m.label}</a>
                ))}
              </div>
            ))}
          </nav>
        )}
        <section className="blade-content">
          {props.commands && <div className="commandbar">{props.commands}</div>}
          {props.children}
        </section>
      </div>
    </div>
  );
}

export function Essentials({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <div className="essentials">
      <h2 className="section-title">Essentials</h2>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
        ))}
      </dl>
    </div>
  );
}

export function Status({ value }: { value: string }) {
  const good = ["Succeeded", "Connected", "Active", "Allow", "Enabled", "Up", "Healthy", "Running"].includes(value);
  const bad = ["Deny", "Disconnected", "Failed", "Disabled", "Down", "Unhealthy"].includes(value);
  return <span className={`status ${good ? "good" : bad ? "bad" : "neutral"}`}>{value}</span>;
}

export function Toggle({ checked, onChange, label, ariaLabel }: { checked: boolean; onChange: (v: boolean) => void; label: string; ariaLabel?: string }) {
  return (
    <label className="toggle">
      <input type="checkbox" role="switch" aria-label={ariaLabel ?? label} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="track" aria-hidden><span className="thumb" /></span>
      <span>{label}</span>
      <span className="state">{checked ? "Enabled" : "Disabled"}</span>
    </label>
  );
}

export function Cmd({ onClick, children, primary }: { onClick: () => void; children: ReactNode; primary?: boolean }) {
  return <button type="button" className={primary ? "cmd primary" : "cmd"} onClick={onClick}>{children}</button>;
}

/** A page's title in the browser tab, in history and as a screen reader says it: what the page is first (WCAG 2.4.2). */
export const pageTitle = (title: string, tab?: string): string => [title + (tab ? ` | ${tab}` : ""), ...(title.includes("PacketWalk") ? [] : ["PacketWalk"])].join(" - ");

/** The browser tab's title while a page is open; the one before it comes back afterwards. */
export function useTitle(title: string) {
  useEffect(() => {
    const before = document.title;
    document.title = title;
    return () => { document.title = before; };
  }, [title]);
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/** True when the visitor's device asks for reduced motion; SVG animations are left out then. */
export function useReducedMotion() {
  const q = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const [reduced, setReduced] = useState(!!q?.matches);
  useEffect(() => {
    if (!q) return;
    const on = () => setReduced(q.matches);
    q.addEventListener?.("change", on);
    return () => q.removeEventListener?.("change", on);
  }, [q]);
  return reduced;
}
