// Governance part 1: the resource hierarchy. A "Management groups" blade with the tree (tenant root
// group, management groups, subscriptions), create, rename, move and delete, "Access control (IAM)" on
// every group, and elevated access for Global Administrators. Rules and permissions: governance.ts and
// identity.ts in the engine.

import { Equivalent } from "../../shared/equivalent";
import {
  directoryOf, directoryRolesOf, effectiveAssignments, findManagementGroup, GLOBAL_ADMIN_ID, hasElevatedAccess, hierarchyRows, isRootMg,
  mgChildren, mgDeleteProblem, mgDisplayName, mgIdProblem, mgMoveProblem, mgParent, mgScope, roleByName, ROOT_SCOPE, rootMgScope, subscriptionParent,
  subscriptionsOf, TENANT_ID, defaultGovernance, type Topology,
} from "@packetwalk/engine";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, Essentials, failTitle } from "../ui";
import { CreatePanel } from "./create";
import { IamPanel } from "./iam";
import { ScopePolicies } from "./policy";

/** Make sure the draft has a governance object to edit (older saves have none). */
const gov = (x: Topology) => (x.governance ??= defaultGovernance());

function YourRoles({ scope }: { scope: string }) {
  const { topology: t, user } = useStore();
  if (!user) return <>—</>;
  const names = [...new Set(effectiveAssignments(t, user.id, scope).map((e) => e.role?.name).filter(Boolean))];
  return <>{names.join(", ") || "No access"}</>;
}

/** Picker of management groups (root first, indented by depth). */
function ParentSelect({ value, onChange, exclude, label = "Parent management group" }: { value: string; onChange: (v: string) => void; exclude?: string; label?: string }) {
  const { topology: t } = useStore();
  const rows = hierarchyRows(t).filter((r) => r.kind === "mg" && (!exclude || !mgChainHas(t, r.id, exclude)));
  return (
    <label>{label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {rows.map((r) => <option key={r.id} value={r.id}>{`${"\u00a0\u00a0".repeat(r.depth)}${r.name}`}</option>)}
      </select>
    </label>
  );
}
const mgChainHas = (t: Topology, id: string, ancestor: string): boolean => {
  for (let cur: string | undefined = id, n = 0; cur !== undefined && n < 50; cur = mgParent(t, cur), n++) if (cur.toLowerCase() === ancestor.toLowerCase()) return true;
  return false;
};

function ElevateAccess() {
  const { topology: t, user, tryUpdate } = useStore();
  const [errors, setErrors] = useState<string[]>([]);
  if (!user) return null;
  const d = directoryOf(t);
  const isGa = directoryRolesOf(d, user.id).some((r) => r.role.id === GLOBAL_ADMIN_ID);
  const on = hasElevatedAccess(t, user.id);
  const toggle = () => setErrors(tryUpdate((x) => {
    const ras = x.directory!.roleAssignments;
    if (on) x.directory!.roleAssignments = ras.filter((a) => !(a.scope === ROOT_SCOPE && a.principalId === user.id));
    else ras.push({ id: newId("ra-elevated"), principalId: user.id, roleDefinitionId: roleByName("User Access Administrator").id, scope: ROOT_SCOPE });
  }));
  return (
    <div className="panel">
      <h2>Access management for Azure resources</h2>
      <p className="hint">
        No one has access to the tenant root group by default. A Global Administrator can elevate themselves to User Access Administrator at root scope (/),
        then assign roles on any management group or subscription. Turn it off again when you're done.
      </p>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      <p>{user.displayName} {on ? <strong>has elevated access.</strong> : "doesn't have elevated access."}{" "}
        {isGa || on ? <button type="button" className="cmd" onClick={toggle}>{on ? "No: remove elevated access" : "Yes: elevate my access"}</button> : <span className="hint">(only Global Administrators can elevate)</span>}
      </p>
    </div>
  );
}

function CreateManagementGroup({ onClose, parent }: { onClose: () => void; parent?: string }) {
  const { tryUpdate, user } = useStore();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState(parent ?? TENANT_ID);
  return (
    <CreatePanel title="Create management group" submit="Submit" onClose={onClose} apply={() => {
      const p = mgIdProblem(id.trim());
      if (p) return [p];
      return tryUpdate((x) => {
        gov(x).managementGroups.push({ id: id.trim(), displayName: name.trim() || id.trim(), parentId: isRootMg(parentId) ? undefined : parentId });
        // Learn (management-groups/create): "the creator is given an Owner role assignment".
        if (user) x.directory!.roleAssignments.push({ id: newId("ra-mg-owner"), principalId: user.id, roleDefinitionId: roleByName("Owner").id, scope: mgScope(id.trim()) });
      });
    }}>
      <label>Management group ID<input value={id} onChange={(e) => setId(e.target.value)} placeholder="mg-corp" required /></label>
      <label>Management group display name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="Corp" /></label>
      <ParentSelect value={parentId} onChange={setParentId} />
      <p className="hint">The ID can't be changed later. Anyone in the tenant can create a management group (hierarchy protection is off) and becomes its Owner.</p>
    </CreatePanel>
  );
}

export function MoveSubscription({ id, onClose }: { id: string; onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [parentId, setParentId] = useState(subscriptionParent(t, id));
  return (
    <CreatePanel title="Change parent management group" submit="Save" onClose={onClose} apply={() => tryUpdate((x) => {
      const g = gov(x);
      g.subscriptions = subscriptionsOf(x).map((s) => (s.id === id ? { ...s, parentId: isRootMg(parentId) ? undefined : parentId } : s));
    })}>
      <ParentSelect value={parentId} onChange={setParentId} label="New parent management group" />
      <p className="hint">You need Owner (management group write and role assignment write) on the subscription, and management group write on the current and the new parent, except where that parent is the tenant root group. The subscription then inherits the new parent's roles instead of the old one's.</p>
    </CreatePanel>
  );
}

export function ManagementGroupsPage() {
  const { topology: t } = useStore();
  const [creating, setCreating] = useState(false);
  const [moving, setMoving] = useState<string | null>(null);
  const rows = hierarchyRows(t);
  return (
    <Blade crumbs={[{ label: "Management groups" }]} title="Management groups" type="Resource hierarchy" icon="i-mg" commands={<Cmd onClick={() => setCreating(true)}>+ Create</Cmd>}>
      <Equivalent cloud="azure" page="managementgroups" />
      {creating && <CreateManagementGroup onClose={() => setCreating(false)} />}
      {moving && <MoveSubscription id={moving} onClose={() => setMoving(null)} />}
      <p className="hint">Management groups sit above subscriptions. Role assignments made on a group are inherited by every group, subscription, resource group and resource under it.</p>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Name</th><th>Type</th><th>ID</th><th>Your role</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.kind}:${r.id}`}>
              <td style={{ paddingLeft: `${0.5 + r.depth * 1.25}rem` }}>
                {r.depth > 0 && <span aria-hidden className="hint">└ </span>}
                <a href={r.kind === "mg" ? href("managementgroups", encodeURIComponent(r.id)) : href("subscription", r.id, "overview")}>{r.name}</a>
              </td>
              <td>{r.kind === "mg" ? (r.depth === 0 ? "Management group (root)" : "Management group") : "Subscription"}</td>
              <td className="mono">{r.id}</td>
              <td><YourRoles scope={r.kind === "mg" ? mgScope(r.id) : `/subscriptions/${r.id}`} /></td>
              <td>{r.kind === "subscription" && <button type="button" className="link" onClick={() => setMoving(r.id)}>Move</button>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <ElevateAccess />
    </Blade>
  );
}

const MG_MENU = [{ key: "overview", label: "Overview" }, { key: "iam", label: "Access control (IAM)" }, { key: "policies", label: "Policies" }, { key: "settings", label: "Settings" }];

export function ManagementGroupPage({ id: raw, tab = "overview" }: { id: string; tab?: string }) {
  const { topology: t, tryUpdate } = useStore();
  const id = decodeURIComponent(raw);
  const root = isRootMg(id);
  const mg = findManagementGroup(t, id);
  const [errors, setErrors] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(mgDisplayName(t, id));
  const [parentId, setParentId] = useState(mgParent(t, id) ?? TENANT_ID);
  if (!root && !mg) {
    return <Blade crumbs={[{ label: "Management groups", to: href("managementgroups") }, { label: id }]} title={id} type="Management group" icon="i-mg"><p>This management group doesn't exist (it may have been deleted).</p></Blade>;
  }
  const scope = root ? rootMgScope() : mgScope(id);
  const kids = mgChildren(t, id);
  const parent = mgParent(t, id);
  const show = (errs: string[]) => setErrors(errs);
  const rename = () => show(tryUpdate((x) => {
    if (root) gov(x).rootDisplayName = name.trim() || undefined;
    else gov(x).managementGroups = gov(x).managementGroups.map((g) => (g.id === id ? { ...g, displayName: name.trim() || g.id } : g));
  }));
  const move = () => {
    const p = mgMoveProblem(t, id, parentId);
    if (p) return show([p]);
    show(tryUpdate((x) => { gov(x).managementGroups = gov(x).managementGroups.map((g) => (g.id === id ? { ...g, parentId: isRootMg(parentId) ? undefined : parentId } : g)); }));
  };
  const remove = () => {
    const p = mgDeleteProblem(t, id);
    if (p) return show([p]);
    if (!confirm(`Delete management group ${mgDisplayName(t, id)}?`)) return;
    const errs = tryUpdate((x) => {
      gov(x).managementGroups = gov(x).managementGroups.filter((g) => g.id !== id);
      x.directory!.roleAssignments = x.directory!.roleAssignments.filter((a) => a.scope.toLowerCase() !== scope.toLowerCase());
    });
    show(errs);
    if (!errs.length) location.hash = href("managementgroups");
  };
  return (
    <Blade crumbs={[{ label: "Management groups", to: href("managementgroups") }, { label: mgDisplayName(t, id) }]} title={mgDisplayName(t, id)} type={root ? "Management group (tenant root)" : "Management group"} icon="i-mg" menu={MG_MENU} active={tab} base={["managementgroups", raw]}
      commands={tab === "overview" ? <Cmd onClick={() => setCreating(true)}>+ Create child group</Cmd> : undefined}>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was changed.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      {tab === "overview" && <>
        {creating && <CreateManagementGroup parent={id} onClose={() => setCreating(false)} />}
        <Essentials rows={[
          ["ID", <span className="mono">{id}</span>],
          ["Parent", parent ? <a href={href("managementgroups", encodeURIComponent(parent))}>{mgDisplayName(t, parent)}</a> : "None (tenant root)"],
          ["Child management groups", kids.groups.length ? kids.groups.map((g, i) => <span key={g.id}>{i > 0 && ", "}<a href={href("managementgroups", encodeURIComponent(g.id))}>{g.displayName || g.id}</a></span>) : "None"],
          ["Subscriptions", kids.subscriptions.length ? kids.subscriptions.map((s, i) => <span key={s.id}>{i > 0 && ", "}<a href={href("subscription", s.id, "overview")}>{s.name}</a></span>) : "None"],
          ["Your role", <YourRoles scope={scope} />],
        ]} />
        <p className="hint mono">{scope}</p>
        {root && <p className="hint">The root group's ID is the tenant ID. It can't be moved or deleted, and no one has access to it until a Global Administrator elevates their access (Management groups blade).</p>}
      </>}
      {tab === "iam" && <IamPanel scope={scope} />}
      {tab === "policies" && <ScopePolicies scope={scope} />}
      {tab === "settings" && <>
        <div className="panel">
          <h3>Display name</h3>
          <div className="form-grid"><label>Display name<input value={name} onChange={(e) => setName(e.target.value)} /></label></div>
          <div className="actions"><button type="button" className="cmd primary" onClick={rename}>Save</button></div>
        </div>
        {!root && <>
          <div className="panel">
            <h3>Move</h3>
            <div className="form-grid"><ParentSelect value={parentId} onChange={setParentId} exclude={id} label="New parent management group" /></div>
            <p className="hint">Needs management group write and role assignment write on this group, and management group write on the current and new parent (not needed for the tenant root group).</p>
            <div className="actions"><button type="button" className="cmd primary" onClick={move}>Move</button></div>
          </div>
          <div className="panel">
            <h3>Delete</h3>
            <p className="hint">A management group can only be deleted once it has no child groups or subscriptions.</p>
            <div className="actions"><button type="button" className="cmd" onClick={remove}>Delete management group</button></div>
          </div>
        </>}
      </>}
    </Blade>
  );
}

