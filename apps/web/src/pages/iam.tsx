// Identity: the lab tenant (users and groups), the subscription and resource group blades, and the
// "Access control (IAM)" panel every resource gets. Every edit runs as the signed-in user and is
// checked against their Azure RBAC role assignments (see identity.ts in the engine).

import {
  allScopes, assignmentsAtScope, BUILT_IN_ROLES, checkAccess, directoryOf, effectiveAssignments, devicesOf, findPrincipal, principalName, RESOURCE_GROUP, RG_SCOPE,
  roleById, scopeLevel, scopeName, SUBSCRIPTION_ID, SUBSCRIPTION_NAME, SUBSCRIPTION_SCOPE, type Directory,
  directoryRolesOf, mgDisplayName, subscriptionParent,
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
            <thead><tr><th>Name</th><th>Type</th><th>Role</th><th>Scope</th><th /></tr></thead>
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

export function SubscriptionPage({ tab = "overview" }: { tab?: string }) {
  const { topology: t } = useStore();
  const [moving, setMoving] = useState(false);
  const parent = subscriptionParent(t, SUBSCRIPTION_ID);
  return (
    <Blade crumbs={[{ label: "Subscriptions" }, { label: SUBSCRIPTION_NAME }]} title={SUBSCRIPTION_NAME} type="Subscription (simulated)" icon="i-sub" menu={SCOPE_MENU} active={tab} base={["subscription"]}>
      {tab === "overview" && <>
        {moving && <MoveSubscription id={SUBSCRIPTION_ID} onClose={() => setMoving(false)} />}
        <Essentials rows={[["Subscription ID", <span className="mono">{SUBSCRIPTION_ID}</span>], ["Management group", <><a href={href("managementgroups", encodeURIComponent(parent))}>{mgDisplayName(t, parent)}</a> <button type="button" className="link" onClick={() => setMoving(true)}>Move</button></>], ["Resource groups", <a href={href("resourcegroup")}>{RESOURCE_GROUP}</a>], ["Your role", <YourRoles scope={SUBSCRIPTION_SCOPE} />]]} />
        <p className="hint">Role assignments made here are inherited by the resource group and every resource in it. Assignments on its management group and the groups above it are inherited too.</p>
      </>}
      {tab === "iam" && <IamPanel scope={SUBSCRIPTION_SCOPE} />}
      {tab === "policies" && <ScopePolicies scope={SUBSCRIPTION_SCOPE} />}
    </Blade>
  );
}

export function ResourceGroupPage({ tab = "overview" }: { tab?: string }) {
  const { topology: t } = useStore();
  const resources = allScopes(t).filter((s) => s.kind);
  return (
    <Blade crumbs={[{ label: SUBSCRIPTION_NAME, to: href("subscription") }, { label: RESOURCE_GROUP }]} title={RESOURCE_GROUP} type="Resource group" icon="i-rg" menu={SCOPE_MENU} active={tab} base={["resourcegroup"]}>
      {tab === "overview" && <>
        <Essentials rows={[["Subscription", <a href={href("subscription")}>{SUBSCRIPTION_NAME}</a>], ["Resources", resources.length], ["Your role", <YourRoles scope={RG_SCOPE} />]]} />
        <p className="hint">Every resource in this lab lives in this one resource group.</p>
      </>}
      {tab === "iam" && <IamPanel scope={RG_SCOPE} />}
      {tab === "policies" && <ScopePolicies scope={RG_SCOPE} />}
    </Blade>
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
        <thead><tr><th>Display name</th><th>User principal name</th><th>Groups</th><th>Microsoft Entra roles</th><th>Direct Azure role assignments</th><th /></tr></thead>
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
