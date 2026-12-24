import { useEffect, useState, type ReactNode } from "react";
import { readDeniedMessage, RESOURCE_TYPES, resourceScope, type ResourceKind } from "@packetwalk/engine";
import { href, useStore } from "./store";
import { IamPanel } from "./pages/iam";
import { TagsPanel } from "./pages/policy";

export interface Crumb { label: string; to?: string }

export function Breadcrumbs({ items }: { items: Crumb[] }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      <a href={href()}>Home</a>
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

/** A resource page: title, type, command bar, its own left menu and content. */
export function Blade(props: {
  crumbs: Crumb[];
  title: string;
  type: string;
  icon: string;
  commands?: ReactNode;
  menu?: MenuItem[];
  active?: string;
  base?: string[];
  children: ReactNode;
}) {
  const { topology, canSee, user } = useStore();
  // Every resource blade gets "Access control (IAM)" after Overview, as in the portal.
  const kind = props.base?.length === 2 && props.base[0] in RESOURCE_TYPES ? (props.base[0] as ResourceKind) : undefined;
  const scope = kind ? resourceScope(topology, kind, props.base![1]) : undefined;
  // ... and "Tags" (tags and region; edits are evaluated by Azure Policy like any update).
  const menu = scope && props.menu ? [props.menu[0], { key: "iam", label: "Access control (IAM)" }, { key: "tags", label: "Tags" }, ...props.menu.slice(1)] : props.menu;
  const iam = scope && props.active === "iam";
  const tags = scope && props.active === "tags";
  props = { ...props, menu, commands: iam || tags ? undefined : props.commands, children: iam ? <IamPanel scope={scope} /> : tags ? <TagsPanel kind={kind!} id={props.base![1]} /> : props.children };
  // Without read access ARM returns AuthorizationFailed, and the portal shows "No access".
  if (kind && scope && user && !canSee(kind, props.base![1])) {
    props = {
      ...props, menu: undefined, commands: undefined, active: undefined, type: "No access",
      children: (
        <div className="banner bad" role="alert">
          <strong>You don't have access.</strong> {user.displayName} has no role that allows reading this resource. Ask someone with Owner or User Access Administrator to assign a role, or sign in as another user.
          <p className="mono">{readDeniedMessage(topology, user.id, kind, props.base![1])}</p>
        </div>
      ),
    };
  }
  const groups = [...new Set((props.menu ?? []).map((m) => m.group ?? ""))];
  return (
    <div className="blade">
      <Breadcrumbs items={props.crumbs} />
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
                  <a key={m.key} href={href(...props.base!, m.key)} className={m.key === props.active ? "active" : ""}>{m.label}</a>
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

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/**
 * "Delete" command. `blocker` returns why Azure would refuse (resource in use), or null.
 * Confirms first, then deletes and goes back to the list.
 */
export function DeleteCmd({ what, blocker, onDelete, back }: { what: string; blocker: () => string | null; onDelete: () => void; back: string }) {
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <>
      <Cmd onClick={() => {
        const why = blocker();
        if (why) { setMsg(why); return; }
        if (confirm(`Delete ${what}? This can't be undone (Reset lab restores the template).`)) { onDelete(); window.location.hash = back; }
      }}>Delete</Cmd>
      {msg && <div className="banner bad cmd-msg" role="alert">{msg} <button type="button" className="link" onClick={() => setMsg(null)}>Dismiss</button></div>}
    </>
  );
}

/** Banner title for refused edits: ARM checks authorization before it validates. */
export function failTitle(errors: string[]): string {
  if (errors.some((e) => e.startsWith("RequestDisallowedByPolicy"))) return "Disallowed by policy.";
  return errors.some((e) => e.startsWith("AuthorizationFailed") || e.startsWith("Authorization_RequestDenied") || e.startsWith("Removing self")) ? "Authorization failed." : "Validation failed.";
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

/** A resource page whose id no longer exists (stale link, deleted resource): breadcrumb, heading and message. */
export function NotFound({ children }: { children: ReactNode }) {
  return (
    <div className="blade">
      <Breadcrumbs items={[]} />
      <div className="blade-head"><h1>Not found</h1></div>
      <Empty>{children}</Empty>
    </div>
  );
}
