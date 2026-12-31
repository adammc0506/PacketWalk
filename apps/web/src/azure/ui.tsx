import { useState, type ReactNode } from "react";
import { readDeniedMessage, RESOURCE_TYPES, resourceScope, type ResourceKind } from "@packetwalk/engine";
import { BladeLayout, Breadcrumbs, Cmd, Empty, pageTitle, useTitle, type Crumb, type MenuItem } from "../shared/ui";
import { href, useStore } from "./store";
import { IamPanel } from "./pages/iam";
import { TagsPanel } from "./pages/policy";

export { Cmd, Empty, Essentials, Status, Toggle, useReducedMotion, type Crumb, type MenuItem } from "../shared/ui";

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
  return <BladeLayout {...props} home={href()} tabHref={(tab) => href(...props.base!, tab)} />;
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

/** A resource page whose id no longer exists (stale link, deleted resource): breadcrumb, heading and message. */
export function NotFound({ children }: { children: ReactNode }) {
  useTitle(pageTitle("Not found"));
  return (
    <div className="blade">
      <Breadcrumbs home={href()} items={[]} />
      <div className="blade-head"><h1>Not found</h1></div>
      <Empty>{children}</Empty>
    </div>
  );
}
