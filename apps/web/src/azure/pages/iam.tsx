// Identity: the lab tenant (users and groups), the subscription and resource group blades, and the
// "Access control (IAM)" panel every resource gets. Every edit runs as the signed-in user and is
// checked against their Azure RBAC role assignments (see identity.ts in the engine).

import { Equivalent } from "../../shared/equivalent";
import {
  allScopes, assignmentsAtScope, BUILT_IN_ROLES, checkAccess, directoryOf, effectiveAssignments, devicesOf, findPrincipal, principalName, RESOURCE_GROUP, RG_SCOPE,
  roleById, scopeLevel, scopeName, SUBSCRIPTION_ID, type Directory, type Topology,
  directoryRolesOf, mgDisplayName, subscriptionParent, subscriptionsOf, subscriptionScope, resourceGroupsOf, defaultGovernance, newSubscriptionId,
  roleByName, subscriptionName, rgScope, resourcesInGroup, rgNameProblem, findResourceGroup, LAB_LOCATION, LOCATIONS, RESOURCE_TYPES,
  moveResources, MOVE_SUPPORT, type ResourceKind,
} from "@packetwalk/engine";
import { MoveSubscription } from "./governance";
import { useState } from "react";
import { href, useStore } from "../store";
import { newId } from "../templates";
import { Blade, Cmd, Empty, Essentials, failTitle } from "../ui";
import { CreatePanel } from "./create";
import { CompliancePolicies, Devices } from "./devices";
import { CaPolicies, NamedLocations, WhatIf } from "./conditionalAccess";
import { DirectoryRoles } from "./entraRoles";
import { ScopePolicies } from "./policy";

/** A few operations worth checking from the IAM blade, by the type of resource. */
const PROBES: Record<string, string[]> = {
  default: ["*/read", "Microsoft.Network/virtualNetworks/write", "Microsoft.Network/virtualNetworks/subnets/join/action", "Microsoft.Compute/virtualMachines/write", "Microsoft.Authorization/roleAssignments/write"],
  "Microsoft.Network/virtualNetworks": ["Microsoft.Network/virtualNetworks/read", "Microsoft.Network/virtualNetworks/write", "Microsoft.Network/virtualNetworks/subnets/write", "Microsoft.Network/virtualNetworks/subnets/join/action", "Microsoft.Network/virtualNetworks/peer/action", "Microsoft.Authorization/roleAssignments/write"],
  "Microsoft.Compute/virtualMachines": ["Microsoft.Compute/virtualMachines/read", "Microsoft.Compute/virtualMachines/write", "Microsoft.Compute/virtualMachines/delete", "Microsoft.Authorization/roleAssignments/write"],
  "Microsoft.Network/networkSecurityGroups": ["Microsoft.Network/networkSecurityGroups/read", "Microsoft.Network/networkSecurityGroups/write", "Microsoft.Network/networkSecurityGroups/join/action", "Microsoft.Authorization/roleAssignments/write"],
  "Microsoft.Network/routeTables": ["Microsoft.Network/routeTables/read", "Microsoft.Network/routeTables/write", "Microsoft.Network/routeTables/join/action", "Microsoft.Authorization/roleAssignments/write"],
  "Microsoft.Network/privateDnsZones": ["Microsoft.Network/privateDnsZones/read", "Microsoft.Network/privateDnsZones/A/write", "Microsoft.Network/privateDnsZones/virtualNetworkLinks/write", "Microsoft.Authorization/roleAssignments/write"],
};

function probesFor(scope: string): string[] {
  const m = /\/providers\/([^/]+\/[^/]+)\//i.exec(`${scope}/`);
  const type = m ? m[1] : "";
  const key = Object.keys(PROBES).find((k) => k.toLowerCase() === type.toLowerCase());
  return PROBES[key ?? "default"];
}

const principalLabel = (d: Directory, id: string) => {
  const p = findPrincipal(d, id);
  return !p ? "Unknown" : p.kind === "User" ? "User" : p.kind === "Group" ? "Group" : "Service principal";
};

function scopeCell(scope: string, at: string, t?: Parameters<typeof scopeName>[1]) {
  const level = scopeLevel(scope);
  if (scope.toLowerCase() === at.toLowerCase()) return level === "Resource" ? "This resource" : "This scope";
  return `${level === "Resource" ? scopeName(scope) : level === "Subscription" ? "Subscription" : level === "Root" ? "Root (/)" : level === "Management group" ? `Management group (${scopeName(scope, t)})` : `Resource group (${scopeName(scope)})`} (Inherited)`;
}

/** The "Access control (IAM)" tab: role assignments here and inherited, check access, roles. */
export function IamPanel({ scope }: { scope: string }) {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const [view, setView] = useState<"assignments" | "check" | "roles">("assignments");
  const [adding, setAdding] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const list = assignmentsAtScope(t, scope);
  const remove = (id: string) => {
    const errs = tryUpdate((x) => { x.directory!.roleAssignments = x.directory!.roleAssignments.filter((a) => a.id !== id); });
    setErrors(errs);
  };
  return (
    <>
      <div className="commandbar">
        <Cmd onClick={() => { setAdding(true); setView("assignments"); }}>+ Add role assignment</Cmd>
        <div className="segmented" role="tablist" aria-label="Access control views">
          {([["assignments", "Role assignments"], ["check", "Check access"], ["roles", "Roles"]] as const).map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={view === k} className={view === k ? "active" : ""} onClick={() => setView(k)}>{label}</button>
          ))}
        </div>
      </div>
      <p className="hint mono" title="Scope">{scope}</p>
      {adding && <AddAssignment scope={scope} onClose={() => setAdding(false)} />}
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      {view === "assignments" && (
        list.length ? (
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>Name</th><th>Type</th><th>Role</th><th>Scope</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id}>
                  <td>{findPrincipal(d, a.principalId) ? <a href={principalLabel(d, a.principalId) === "Service principal" ? href("devops", "connections") : href("directory", principalLabel(d, a.principalId) === "User" ? "users" : "groups")}>{principalName(d, a.principalId)}</a> : <em>Identity not found</em>}</td>
                  <td>{principalLabel(d, a.principalId)}</td>
                  <td>{roleById(a.roleDefinitionId)?.name ?? a.roleDefinitionId}</td>
                  <td>{scopeCell(a.scope, scope, t)}</td>
                  <td>{a.inherited ? <span className="hint">Remove at its scope</span> : <button type="button" className="link" onClick={() => { if (confirm("Remove this role assignment?")) remove(a.id); }}>Remove</button>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        ) : <Empty>No role assignments apply here.</Empty>
      )}
      {view === "check" && <CheckAccess scope={scope} />}
      {view === "roles" && <Roles />}
    </>
  );
}

function AddAssignment({ scope, onClose }: { scope: string; onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const [roleId, setRoleId] = useState(BUILT_IN_ROLES.find((r) => r.name === "Reader")!.id);
  const [principalId, setPrincipalId] = useState(d.users[0]?.id ?? "");
  const role = roleById(roleId);
  return (
    <CreatePanel title="Add role assignment" submit="Review + assign" onClose={onClose} apply={() => {
      if (!principalId) return ["Select a member."];
      return tryUpdate((x) => { x.directory!.roleAssignments.push({ id: newId("ra"), principalId, roleDefinitionId: roleId, scope }); });
    }}>
      <label>Role
        <select value={roleId} onChange={(e) => setRoleId(e.target.value)}>
          {BUILT_IN_ROLES.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      </label>
      <label>Member
        <select value={principalId} onChange={(e) => setPrincipalId(e.target.value)}>
          <optgroup label="Users">{d.users.map((u) => <option key={u.id} value={u.id}>{u.displayName} ({u.userPrincipalName})</option>)}</optgroup>
          {d.groups.length > 0 && <optgroup label="Groups">{d.groups.map((g) => <option key={g.id} value={g.id}>{g.displayName}</option>)}</optgroup>}
          {(d.servicePrincipals ?? []).length > 0 && <optgroup label="Service principals">{d.servicePrincipals!.map((x) => <option key={x.id} value={x.id}>{x.displayName}</option>)}</optgroup>}
        </select>
      </label>
      <p className="hint">{role?.description} Assigned at <strong>{scopeName(scope, t)}</strong> ({scopeLevel(scope).toLowerCase()}), so it's inherited by everything below it.</p>
    </CreatePanel>
  );
}

function CheckAccess({ scope }: { scope: string }) {
  const { topology: t } = useStore();
  const d = directoryOf(t);
  const [who, setWho] = useState(d.users[0]?.id ?? "");
  const eff = who ? effectiveAssignments(t, who, scope) : [];
  return (
    <div>
      <label className="inline-label">Check access for{" "}
        <select value={who} onChange={(e) => setWho(e.target.value)} aria-label="User or group to check">
          <optgroup label="Users">{d.users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}</optgroup>
          {d.groups.length > 0 && <optgroup label="Groups">{d.groups.map((g) => <option key={g.id} value={g.id}>{g.displayName}</option>)}</optgroup>}
          {(d.servicePrincipals ?? []).length > 0 && <optgroup label="Service principals">{d.servicePrincipals!.map((x) => <option key={x.id} value={x.id}>{x.displayName}</option>)}</optgroup>}
        </select>
      </label>
      <h2 className="section-title">Current role assignments at this scope</h2>
      {eff.length ? (
        <ul className="plain">
          {eff.map((e) => (
            <li key={e.assignment.id}>
              <strong>{e.role?.name ?? e.assignment.roleDefinitionId}</strong> at {scopeName(e.assignment.scope, t)}
              {e.inherited ? " (inherited)" : ""}{e.viaGroupId ? `, through group ${principalName(d, e.viaGroupId)}` : ""}
            </li>
          ))}
        </ul>
      ) : <Empty>No role assignments: no access here. Azure RBAC denies anything not granted.</Empty>}
      <h2 className="section-title">What they can do here</h2>
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Operation</th><th>Result</th><th>Granted by</th></tr></thead>
        <tbody>
          {probesFor(scope).map((a) => {
            const r = checkAccess(t, who, a, scope);
            return (
              <tr key={a}>
                <td className="mono">{a}</td>
                <td><span className={`status ${r.allowed ? "good" : "bad"}`}>{r.allowed ? "Allowed" : "Denied"}</span></td>
                <td>{r.grantedBy.map((g) => g.role?.name).filter((x, i, arr) => arr.indexOf(x) === i).join(", ") || "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
      <p className="hint">Effective permissions are the sum of every assignment at this scope and above, including groups (and nested groups) the member belongs to. Each role's allowed operations are its Actions minus its NotActions.</p>
    </div>
  );
}

function Roles() {
  return (
    <div className="grid-wrap"><table className="grid">
      <thead><tr><th>Role</th><th>Description</th><th>Actions / NotActions</th></tr></thead>
      <tbody>
        {BUILT_IN_ROLES.map((r) => (
          <tr key={r.id}>
            <td><strong>{r.name}</strong><div className="hint mono">{r.id}</div></td>
            <td>{r.description}</td>
            <td>
              <details><summary>{r.actions.length} actions{r.notActions.length ? `, ${r.notActions.length} not actions` : ""}</summary>
                <ul className="plain mono">{r.actions.map((a) => <li key={a}>{a}</li>)}</ul>
                {r.notActions.length > 0 && <><div className="menu-group">NotActions</div><ul className="plain mono">{r.notActions.map((a) => <li key={a}>{a}</li>)}</ul></>}
              </details>
            </td>
          </tr>
        ))}
      </tbody>
    </table></div>
  );
}

// ---- Subscription and resource group blades ----

const SCOPE_MENU = [{ key: "overview", label: "Overview" }, { key: "iam", label: "Access control (IAM)" }, { key: "policies", label: "Policies" }];

const SCOPE_TABS = new Set(SCOPE_MENU.map((m) => m.key));

/** `#/subscription/<id>/<tab>`, or the older `#/subscription/<tab>` for the lab subscription. */
export const subscriptionHref = (id: string, tab = "overview") => href("subscription", id, tab);
/** `#/resourcegroup/<sub>%2F<rg>/<tab>`, or the older `#/resourcegroup/<tab>` for rg-packetwalk. */
export const resourceGroupHref = (subscriptionId: string, name: string, tab = "overview") => href("resourcegroup", encodeURIComponent(`${subscriptionId}/${name}`), tab);

/** Governance state with the default subscription and resource group written out, ready to edit. */
function govForEdit(x: Topology) {
  const subs = subscriptionsOf(x);
  const rgs = resourceGroupsOf(x);
  const g = (x.governance ??= defaultGovernance());
  g.subscriptions = g.subscriptions?.length ? g.subscriptions : subs;
  g.resourceGroups ??= rgs;
  return g;
}

export function SubscriptionsPage() {
  const { topology: t } = useStore();
  const [creating, setCreating] = useState(false);
  return (
    <Blade crumbs={[{ label: "Subscriptions" }]} title="Subscriptions" type="Simulated subscriptions" icon="i-sub" commands={<Cmd onClick={() => setCreating(true)}>+ Add</Cmd>}>
      <Equivalent cloud="azure" page="subscription" />
      {creating && <CreateSubscription onClose={() => setCreating(false)} />}
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Subscription name</th><th>Subscription ID</th><th>Management group</th><th>Resource groups</th><th>Your role</th></tr></thead>
        <tbody>{subscriptionsOf(t).map((s) => {
          const parent = subscriptionParent(t, s.id);
          return (
            <tr key={s.id}>
              <td><a href={subscriptionHref(s.id)}>{s.name}</a></td>
              <td className="mono">{s.id}</td>
              <td><a href={href("managementgroups", encodeURIComponent(parent))}>{mgDisplayName(t, parent)}</a></td>
              <td>{resourceGroupsOf(t).filter((g) => g.subscriptionId.toLowerCase() === s.id.toLowerCase()).length}</td>
              <td><YourRoles scope={subscriptionScope(s.id)} /></td>
            </tr>
          );
        })}</tbody>
      </table></div>
      <p className="hint">Each subscription is its own boundary for access and policy: roles and policies given on one don't reach resources in another, unless they come from a management group above both.</p>
    </Blade>
  );
}

function CreateSubscription({ onClose }: { onClose: () => void }) {
  const { topology: t, tryUpdate, user } = useStore();
  const [name, setName] = useState(`Subscription ${subscriptionsOf(t).length + 1}`);
  return (
    <CreatePanel title="Add a subscription (simulated)" submit="Create" onClose={onClose} apply={() => {
      if (!name.trim()) return ["A subscription needs a name."];
      const id = newSubscriptionId(t, name.trim());
      return tryUpdate((x) => {
        govForEdit(x).subscriptions!.push({ id, name: name.trim() });
        // Learn (create-subscription-request): the person who accepts the subscription "becomes the subscription owner".
        if (user) x.directory!.roleAssignments.push({ id: newId("ra-sub-owner"), principalId: user.id, roleDefinitionId: roleByName("Owner").id, scope: subscriptionScope(id) });
      });
    }}>
      <label>Subscription name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
      <p className="hint">Real subscriptions need a billing role (for example invoice section owner or Azure subscription creator), which PacketWalk doesn't simulate. The new subscription goes under the tenant root group, and you become its Owner.</p>
    </CreatePanel>
  );
}

export function SubscriptionPage({ id, tab }: { id?: string; tab?: string }) {
  const { topology: t } = useStore();
  const [moving, setMoving] = useState(false);
  const [creating, setCreating] = useState(false);
  // Older links: #/subscription/<tab> is the lab subscription.
  if (!id || SCOPE_TABS.has(id)) { tab = id ?? tab; id = SUBSCRIPTION_ID; }
  tab ??= "overview";
  const sub = subscriptionsOf(t).find((s) => s.id.toLowerCase() === id!.toLowerCase());
  if (!sub) return <Blade crumbs={[{ label: "Subscriptions", to: href("subscription") }]} title="Subscription not found" type="Subscription" icon="i-sub"><Empty>There is no subscription {id} in this lab.</Empty></Blade>;
  const scope = subscriptionScope(sub.id);
  const parent = subscriptionParent(t, sub.id);
  const groups = resourceGroupsOf(t).filter((g) => g.subscriptionId.toLowerCase() === sub.id.toLowerCase());
  return (
    <Blade crumbs={[{ label: "Subscriptions", to: href("subscription") }, { label: sub.name }]} title={sub.name} type="Subscription (simulated)" icon="i-sub" menu={SCOPE_MENU} active={tab} base={["subscription", sub.id]}
      commands={tab === "overview" ? <Cmd onClick={() => setCreating(true)}>+ Create resource group</Cmd> : undefined}>
      {tab === "overview" && <>
        {moving && <MoveSubscription id={sub.id} onClose={() => setMoving(false)} />}
        {creating && <CreateResourceGroup subscriptionId={sub.id} onClose={() => setCreating(false)} />}
        <Essentials rows={[["Subscription ID", <span className="mono">{sub.id}</span>], ["Management group", <><a href={href("managementgroups", encodeURIComponent(parent))}>{mgDisplayName(t, parent)}</a> <button type="button" className="link" onClick={() => setMoving(true)}>Move</button></>], ["Resource groups", groups.length ? groups.map((g, i) => <span key={g.name}>{i > 0 && ", "}<a href={resourceGroupHref(sub.id, g.name)}>{g.name}</a></span>) : "None"], ["Your role", <YourRoles scope={scope} />]]} />
        <p className="hint">Role assignments made here are inherited by this subscription's resource groups and every resource in them. Assignments on its management group and the groups above it are inherited too.</p>
      </>}
      {tab === "iam" && <IamPanel scope={scope} />}
      {tab === "policies" && <ScopePolicies scope={scope} />}
    </Blade>
  );
}

export function ResourceGroupsPage() {
  const { topology: t } = useStore();
  const [creating, setCreating] = useState(false);
  const multi = subscriptionsOf(t).length > 1;
  return (
    <Blade crumbs={[{ label: "Resource groups" }]} title="Resource groups" type="Resource groups" icon="i-rg" commands={<Cmd onClick={() => setCreating(true)}>+ Create</Cmd>}>
      <Equivalent cloud="azure" page="resourcegroup" />
      {creating && <CreateResourceGroup onClose={() => setCreating(false)} />}
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Name</th><th>Subscription</th><th>Location</th><th>Resources</th><th>Your role</th></tr></thead>
        <tbody>{resourceGroupsOf(t).map((g) => (
          <tr key={`${g.subscriptionId}/${g.name}`}>
            <td><a href={resourceGroupHref(g.subscriptionId, g.name)}>{g.name}</a></td>
            <td><a href={subscriptionHref(g.subscriptionId)}>{subscriptionName(t, g.subscriptionId)}</a></td>
            <td>{g.location ?? LAB_LOCATION}</td>
            <td>{resourcesInGroup(t, g.subscriptionId, g.name).length}</td>
            <td><YourRoles scope={rgScope(g.subscriptionId, g.name)} /></td>
          </tr>
        ))}</tbody>
      </table></div>
      {multi && <p className="hint">Resource group names only need to be unique within their subscription.</p>}
    </Blade>
  );
}

function CreateResourceGroup({ subscriptionId, onClose }: { subscriptionId?: string; onClose: () => void }) {
  const { topology: t, tryUpdate } = useStore();
  const [sub, setSub] = useState(subscriptionId ?? subscriptionsOf(t)[0].id);
  const [name, setName] = useState("");
  const [location, setLocation] = useState(LAB_LOCATION);
  return (
    <CreatePanel title="Create a resource group" submit="Create" onClose={onClose} apply={() => {
      const p = rgNameProblem(name.trim());
      if (p) return [p];
      return tryUpdate((x) => { govForEdit(x).resourceGroups!.push({ subscriptionId: sub, name: name.trim(), ...(location !== LAB_LOCATION ? { location } : {}) }); });
    }}>
      <label>Subscription<select value={sub} onChange={(e) => setSub(e.target.value)}>{subscriptionsOf(t).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      <label>Resource group name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="rg-corp-network" required /></label>
      <label>Region<select value={location} onChange={(e) => setLocation(e.target.value)}>{LOCATIONS.map((l) => <option key={l}>{l}</option>)}</select></label>
      <p className="hint">Needs <code>Microsoft.Resources/subscriptions/resourceGroups/write</code> (Owner or Contributor on the subscription; Network Contributor isn't enough). The region is where the group's metadata lives; its resources can be in any region.</p>
    </CreatePanel>
  );
}

export function ResourceGroupPage({ id, tab }: { id?: string; tab?: string }) {
  const { topology: t, tryUpdate } = useStore();
  const [errors, setErrors] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState(false);
  const [notice, setNotice] = useState("");
  let subId = SUBSCRIPTION_ID, name = RESOURCE_GROUP;
  // Older links: #/resourcegroup/<tab> is rg-packetwalk.
  if (!id || SCOPE_TABS.has(id)) tab = id ?? tab;
  else { const d = decodeURIComponent(id); const i = d.indexOf("/"); subId = d.slice(0, i); name = d.slice(i + 1); }
  tab ??= "overview";
  const g = findResourceGroup(t, subId, name);
  if (!g) return <Blade crumbs={[{ label: "Resource groups", to: href("resourcegroup") }]} title="Resource group not found" type="Resource group" icon="i-rg"><Empty>Resource group {name} doesn't exist in this lab.</Empty></Blade>;
  const scope = rgScope(g.subscriptionId, g.name);
  const resources = resourcesInGroup(t, g.subscriptionId, g.name);
  const subName = subscriptionName(t, g.subscriptionId);
  const key = (r: { kind: ResourceKind; id: string }) => `${r.kind}:${r.id}`;
  const chosen = resources.filter((r) => selected.has(key(r)));
  const toggle = (k: string) => setSelected((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const del = () => {
    if (resources.length) { setErrors(["Delete or move the resources in this resource group first. (In Azure, deleting a resource group deletes everything in it; PacketWalk only lets you delete an empty one.)"]); return; }
    const errs = tryUpdate((x) => { govForEdit(x).resourceGroups = resourceGroupsOf(x).filter((r) => rgScope(r.subscriptionId, r.name).toLowerCase() !== scope.toLowerCase()); });
    setErrors(errs);
    if (!errs.length) window.location.hash = href("resourcegroup");
  };
  return (
    <Blade crumbs={[{ label: subName, to: subscriptionHref(g.subscriptionId) }, { label: g.name }]} title={g.name} type="Resource group" icon="i-rg" menu={SCOPE_MENU} active={tab} base={["resourcegroup", encodeURIComponent(`${g.subscriptionId}/${g.name}`)]}
      commands={tab === "overview" ? <><Cmd onClick={() => { setNotice(""); if (!chosen.length) setErrors(["Select the resources to move first (the boxes in the list below)."]); else { setErrors([]); setMoving(true); } }}>Move</Cmd><Cmd onClick={del}>Delete resource group</Cmd></> : undefined}>
      {tab === "overview" && <>
        {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
        {notice && <div className="banner ok" role="status">{notice}</div>}
        {moving && <MoveResources from={g} items={chosen} onClose={() => setMoving(false)} onMoved={(msg) => { setSelected(new Set()); setNotice(msg); }} />}
        <Essentials rows={[["Subscription", <a href={subscriptionHref(g.subscriptionId)}>{subName}</a>], ["Subscription ID", <span className="mono">{g.subscriptionId}</span>], ["Location", g.location ?? LAB_LOCATION], ["Resources", resources.length], ["Your role", <YourRoles scope={scope} />]]} />
        {resources.length === 0 ? <Empty>No resources in this group yet. Pick it under Subscription and resource group when you create a resource, or move resources here from another group. Resources that sit in a subnet (firewalls, gateways, load balancers, private endpoints...) go in their virtual network's group.</Empty> : (
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th><span className="sr-only">Select</span></th><th>Name</th><th>Type</th><th>Can move to</th></tr></thead>
            <tbody>{resources.map((r) => {
              const m = MOVE_SUPPORT[r.kind];
              return <tr key={key(r)}>
                <td><input type="checkbox" checked={selected.has(key(r))} onChange={() => toggle(key(r))} aria-label={`Select ${r.name}`} /></td>
                <td><a href={href(r.kind, r.id)}>{r.name}</a></td><td className="mono">{RESOURCE_TYPES[r.kind]}</td>
                <td>{m.subscription ? "Resource group or subscription" : m.resourceGroup ? "Resource group only" : "Not supported"}</td>
              </tr>;
            })}</tbody>
          </table></div>
        )}
      </>}
      {tab === "iam" && <IamPanel scope={scope} />}
      {tab === "policies" && <ScopePolicies scope={scope} />}
    </Blade>
  );
}

/**
 * The portal's Move > "Move to another resource group / subscription" (Learn move-resource-group-and-subscription):
 * checked with `moveResources` (Learn's move-support table and networking move limitations), then like any change
 * (RBAC: moveResources/action on the source group, resourceGroups/write on the destination; then validation).
 */
function MoveResources({ from, items, onClose, onMoved }: { from: { subscriptionId: string; name: string }; items: { kind: ResourceKind; id: string; name: string }[]; onClose: () => void; onMoved: (msg: string) => void }) {
  const { topology: t, tryUpdate } = useStore();
  const multi = subscriptionsOf(t).length > 1;
  const groups = resourceGroupsOf(t).filter((x) => rgScope(x.subscriptionId, x.name).toLowerCase() !== rgScope(from.subscriptionId, from.name).toLowerCase());
  const [dest, setDest] = useState(groups[0] ? `${groups[0].subscriptionId}/${groups[0].name}` : "");
  if (!groups.length) return <div className="panel"><p>There's no other resource group to move to. Create one first.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <CreatePanel title="Move resources" submit="Move" onClose={onClose} apply={() => {
      const i = dest.indexOf("/");
      const target = { subscriptionId: dest.slice(0, i), resourceGroup: dest.slice(i + 1) };
      const r = moveResources(t, items, target);
      if (r.errors.length) return r.errors;
      const errs = tryUpdate((x) => { Object.assign(x, structuredClone(r.topology)); });
      if (!errs.length) onMoved(`Moved ${items.length} resource${items.length === 1 ? "" : "s"} to ${target.resourceGroup}.${r.orphanedAssignments.length ? ` ${r.orphanedAssignments.length} role assignment${r.orphanedAssignments.length === 1 ? " was" : "s were"} on the moved resources and ${r.orphanedAssignments.length === 1 ? "was" : "were"} removed (assignments don't move); make them again in the new group if they're still needed.` : ""}`);
      return errs;
    }}>
      <p>Moving: {items.map((x) => x.name).join(", ")}</p>
      <label>{multi ? "Destination subscription / resource group" : "Destination resource group"}
        <select value={dest} onChange={(e) => setDest(e.target.value)}>
          {groups.map((x) => <option key={`${x.subscriptionId}/${x.name}`} value={`${x.subscriptionId}/${x.name}`}>{multi ? `${subscriptionName(t, x.subscriptionId)} / ${x.name}` : x.name}</option>)}
        </select>
      </label>
      <p className="hint">Resource IDs change and the region stays the same. Role assignments on the moved resources don't move with them. Needs <code>Microsoft.Resources/subscriptions/resourceGroups/moveResources/action</code> on this group and <code>resourceGroups/write</code> on the destination. A peered virtual network must have its peerings removed first, and across subscriptions a VM moves with its virtual network and every other VM in it.</p>
    </CreatePanel>
  );
}

function YourRoles({ scope }: { scope: string }) {
  const { topology: t, user } = useStore();
  if (!user) return <>—</>;
  const names = [...new Set(effectiveAssignments(t, user.id, scope).map((e) => e.role?.name).filter(Boolean))];
  return <>{names.join(", ") || "No access"}</>;
}

// ---- Directory (tenant) ----

const DIR_MENU = [
  { key: "overview", label: "Overview" },
  { key: "users", label: "Users", group: "Manage" },
  { key: "groups", label: "Groups", group: "Manage" },
  { key: "roles", label: "Roles and administrators", group: "Manage" },
  { key: "devices", label: "All devices", group: "Devices" },
  { key: "compliance", label: "Compliance policies", group: "Devices" },
  { key: "ca", label: "Policies", group: "Conditional Access" },
  { key: "locations", label: "Named locations", group: "Conditional Access" },
  { key: "whatif", label: "What If", group: "Conditional Access" },
];

export function DirectoryPage({ tab = "overview" }: { tab?: string }) {
  const { topology: t, user } = useStore();
  const d = directoryOf(t);
  return (
    <Blade crumbs={[{ label: "Directory" }]} title={d.tenantName} type="Tenant (simulated directory)" icon="i-dir" menu={DIR_MENU} active={tab} base={["directory"]}>
      {tab === "overview" && <>
        <Essentials rows={[["Tenant name", d.tenantName], ["Primary domain", <span className="mono">{d.domain}</span>], ["Users", d.users.length], ["Groups", d.groups.length], ["Devices", devicesOf(d).length], ["Signed in as", user ? `${user.displayName} (${user.userPrincipalName})` : "—"], ["Your Microsoft Entra roles", user ? <a href={href("directory", "roles")}>{[...new Set(directoryRolesOf(d, user.id).map((r) => r.role.name))].join(", ") || "None (default user)"}</a> : "—"]]} />
        <p className="hint">Switch who you're signed in as from the account menu at the top right. Changes to Azure resources are checked against that user's Azure RBAC role assignments, like a real deployment. Changes to this directory (users, groups, devices, Intune compliance, Conditional Access) are checked against their Microsoft Entra roles, like Microsoft Graph.</p>
      </>}
      {tab === "users" && <Users />}
      {tab === "groups" && <Groups />}
      {tab === "roles" && <DirectoryRoles />}
      {tab === "devices" && <Devices />}
      {tab === "compliance" && <CompliancePolicies />}
      {tab === "ca" && <CaPolicies />}
      {tab === "locations" && <NamedLocations />}
      {tab === "whatif" && <WhatIf />}
    </Blade>
  );
}

/** Directory edits are gated by the signed-in user's Microsoft Entra roles (entraRoles.ts), not Azure RBAC. */
function Users() {
  const { topology: t, tryUpdate, user: me } = useStore();
  const d = directoryOf(t);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [alias, setAlias] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const groupsOf = (id: string) => d.groups.filter((g) => g.members.includes(id)).map((g) => g.displayName);
  const entraRolesOf = (id: string) => [...new Set(directoryRolesOf(d, id).map((r) => r.role.name))];
  const rolesOf = (id: string) => d.roleAssignments.filter((a) => a.principalId === id).map((a) => `${roleById(a.roleDefinitionId)?.name} at ${scopeName(a.scope, t)}`);
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ New user</Cmd></div>
      {adding && (
        <CreatePanel title="Create new user" onClose={() => setAdding(false)} apply={() => tryUpdate((x) => {
          x.directory!.users.push({ id: newId("user"), displayName: name.trim(), userPrincipalName: `${alias.trim().toLowerCase()}@${d.domain}` });
        })}>
          <label>Display name<input value={name} onChange={(e) => { setName(e.target.value); if (!alias) setAlias(""); }} required /></label>
          <label>User principal name<span className="upn"><input className="mono" value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="sam" required /><span className="mono">@{d.domain}</span></span></label>
          <p className="hint">New users have no Azure access until someone assigns them a role.</p>
        </CreatePanel>
      )}
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Display name</th><th>User principal name</th><th>Groups</th><th>Microsoft Entra roles</th><th>Direct Azure role assignments</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {d.users.map((u) => (
            <tr key={u.id}>
              <td>{u.displayName}{me?.id === u.id && <span className="hint"> (you)</span>}</td>
              <td className="mono">{u.userPrincipalName}</td>
              <td>{groupsOf(u.id).join(", ") || "—"}</td>
              <td>{entraRolesOf(u.id).join(", ") || "—"}</td>
              <td>{rolesOf(u.id).join("; ") || "—"}</td>
              <td>{me?.id !== u.id && <button type="button" className="link" onClick={() => {
                if (confirm(`Delete ${u.displayName}? Their role assignments stay behind as "Identity not found", as in Azure.`)) {
                  setErrors(tryUpdate((x) => { const dd = x.directory!; dd.users = dd.users.filter((y) => y.id !== u.id); dd.groups.forEach((g) => { g.members = g.members.filter((m) => m !== u.id); }); }));
                }
              }}>Delete</button>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </>
  );
}

function Groups() {
  const { topology: t, tryUpdate } = useStore();
  const d = directoryOf(t);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [roleAssignable, setRoleAssignable] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const memberName = (id: string) => principalName(d, id);
  const edit = (fn: (dd: Directory) => void) => setErrors(tryUpdate((x) => fn(x.directory!)));
  return (
    <>
      <div className="commandbar"><Cmd onClick={() => setAdding(true)}>+ New group</Cmd></div>
      {adding && (
        <CreatePanel title="New group" onClose={() => setAdding(false)} apply={() => tryUpdate((x) => { x.directory!.groups.push({ id: newId("grp"), displayName: name.trim(), members: [], ...(roleAssignable ? { isAssignableToRole: true } : {}) }); })}>
          <label>Group name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
          <label><input type="checkbox" checked={roleAssignable} onChange={(e) => setRoleAssignable(e.target.checked)} /> Microsoft Entra roles can be assigned to the group</label>
          <p className="hint">Security group, assigned membership. Groups can contain users, devices and other groups; Azure role assignments flow through nested groups. A role-assignable group can hold Microsoft Entra roles, can't contain other groups, needs at least Privileged Role Administrator to create or change its members, and can't be switched back later.</p>
        </CreatePanel>
      )}
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong><ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      {d.groups.length === 0 && <Empty>No groups yet.</Empty>}
      {d.groups.map((g) => {
        const candidates = [...d.users.map((u) => ({ id: u.id, label: u.displayName })), ...d.groups.filter((x) => x.id !== g.id && !g.isAssignableToRole).map((x) => ({ id: x.id, label: `${x.displayName} (group)` })), ...devicesOf(d).map((x) => ({ id: x.id, label: `${x.displayName} (device)` }))].filter((c) => !g.members.includes(c.id));
        return (
          <section key={g.id} className="panel">
            <div className="lab-head">
              <h3>{g.displayName}{g.isAssignableToRole && <span className="hint"> · role-assignable</span>}</h3>
              <button type="button" className="link" onClick={() => { if (confirm(`Delete group ${g.displayName}?`)) edit((dd) => { dd.groups = dd.groups.filter((x) => x.id !== g.id); dd.groups.forEach((x) => { x.members = x.members.filter((m) => m !== g.id); }); }); }}>Delete group</button>
            </div>
            <ul className="plain">
              {g.members.length === 0 && <li className="hint">No members.</li>}
              {g.members.map((m) => (
                <li key={m}>{memberName(m)} <button type="button" className="link" aria-label={`Remove ${memberName(m)} from ${g.displayName}`} onClick={() => edit((dd) => { const x = dd.groups.find((y) => y.id === g.id)!; x.members = x.members.filter((y) => y !== m); })}>Remove</button></li>
              ))}
            </ul>
            {candidates.length > 0 && (
              <label className="inline-label">Add member{" "}
                <select value="" onChange={(e) => { const v = e.target.value; if (v) edit((dd) => { dd.groups.find((y) => y.id === g.id)!.members.push(v); }); }} aria-label={`Add member to ${g.displayName}`}>
                  <option value="">Choose…</option>
                  {candidates.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
              </label>
            )}
          </section>
        );
      })}
    </>
  );
}

/** Account menu in the top bar: who the portal is acting as. */
export function AccountSwitcher() {
  const { topology: t, user, signIn } = useStore();
  const d = directoryOf(t);
  return (
    <label className="account">
      <span className="sr-only">Signed in as</span>
      <select value={user?.id ?? ""} onChange={(e) => signIn(e.target.value)} title="Signed in as">
        {d.users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}
      </select>
    </label>
  );
}
