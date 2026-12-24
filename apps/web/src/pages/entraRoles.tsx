// Identity part 2f: the Directory blade's "Roles and administrators" tab. Microsoft Entra roles are
// tenant-wide and separate from Azure RBAC; the rules (permissions per role, role-assignable groups,
// sensitive actions, the self-removal guard) live in the engine's entraRoles.ts with Learn citations.

import { DIRECTORY_ROLES, directoryOf, directoryRoleAssignmentsOf, directoryRolesOf, principalName, type DirectoryRoleDefinition } from "@packetwalk/engine";
import { useState } from "react";
import { useStore } from "../store";
import { newId } from "../templates";
import { Empty, failTitle } from "../ui";

/** What each simulated role can change in PacketWalk, in plain words. */
const CAN_DO: Record<string, string> = {
  "Global Administrator": "Everything in the directory, including role assignments.",
  "Global Reader": "Read only.",
  "Privileged Role Administrator": "Microsoft Entra role assignments and role-assignable groups.",
  "User Administrator": "Users and groups (not role-assignable groups); can't delete or rename most admins.",
  "Groups Administrator": "Groups (not role-assignable groups).",
  "Conditional Access Administrator": "Conditional Access policies and named locations.",
  "Security Administrator": "Conditional Access policies and named locations.",
  "Security Reader": "Read only.",
  "Intune Administrator": "Devices, compliance policies and security groups.",
  "Cloud Device Administrator": "Delete, enable and disable devices.",
};

export function DirectoryRoles() {
  const { topology: t, tryUpdate, user } = useStore();
  const d = directoryOf(t);
  const assignments = directoryRoleAssignmentsOf(d);
  const [open, setOpen] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const mine = user ? new Set(directoryRolesOf(d, user.id).map((r) => r.role.id)) : new Set<string>();
  const edit = (fn: (list: typeof assignments) => typeof assignments) => setErrors(tryUpdate((x) => {
    const dd = x.directory!;
    dd.directoryRoleAssignments = fn(directoryRoleAssignmentsOf(dd));
  }));
  return (
    <>
      <p className="hint">
        Microsoft Entra roles control the directory itself: users, groups, devices, Intune compliance and Conditional Access. They're
        separate from Azure roles (Access control (IAM)), which control Azure resources. Assigning them needs Privileged Role Administrator
        or Global Administrator. Roles can go to users or to groups created as role-assignable.
      </p>
      {errors.length > 0 && <div className="banner bad" role="alert"><strong>{failTitle(errors)}</strong> Nothing was changed.<ul>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>}
      <div className="grid-wrap"><table className="grid">
        <thead><tr><th>Role</th><th>What it can change here</th><th>Assignments</th></tr></thead>
        <tbody>
          {DIRECTORY_ROLES.map((r) => {
            const n = assignments.filter((a) => a.roleDefinitionId === r.id).length;
            return (
              <tr key={r.id}>
                <td>
                  <button type="button" className="link" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>{r.name}</button>
                  {mine.has(r.id) && <span className="hint"> (you)</span>}
                </td>
                <td>{CAN_DO[r.name]}</td>
                <td>{n}</td>
              </tr>
            );
          })}
        </tbody>
      </table></div>
      {open && <RoleDetail role={DIRECTORY_ROLES.find((r) => r.id === open)!} onAdd={(principalId) => edit((l) => [...l, { id: newId("dra"), principalId, roleDefinitionId: open }])} onRemove={(id) => edit((l) => l.filter((a) => a.id !== id))} />}
    </>
  );
}

function RoleDetail({ role, onAdd, onRemove }: { role: DirectoryRoleDefinition; onAdd: (principalId: string) => void; onRemove: (assignmentId: string) => void }) {
  const { topology: t } = useStore();
  const d = directoryOf(t);
  const list = directoryRoleAssignmentsOf(d).filter((a) => a.roleDefinitionId === role.id);
  const candidates = [
    ...d.users.map((u) => ({ id: u.id, label: `${u.displayName} (${u.userPrincipalName})` })),
    ...d.groups.filter((g) => g.isAssignableToRole).map((g) => ({ id: g.id, label: `${g.displayName} (role-assignable group)` })),
  ].filter((c) => !list.some((a) => a.principalId === c.id));
  return (
    <section className="panel" aria-label={`${role.name} assignments`}>
      <h3>{role.name}</h3>
      <p>{role.description}</p>
      <p className="hint mono">Template ID {role.id}</p>
      {list.length === 0 && <Empty>No assignments.</Empty>}
      {list.length > 0 && (
        <div className="grid-wrap"><table className="grid">
          <thead><tr><th>Name</th><th>Type</th><th>Scope</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{list.map((a) => {
            const group = d.groups.find((g) => g.id === a.principalId);
            const isUser = d.users.some((u) => u.id === a.principalId);
            return (
              <tr key={a.id}>
                <td>{isUser || group ? principalName(d, a.principalId) : <em>Identity not found</em>}</td>
                <td>{isUser ? "User" : group ? `Group (${group.members.length} member${group.members.length === 1 ? "" : "s"})` : "Unknown"}</td>
                <td>Directory</td>
                <td><button type="button" className="link" aria-label={`Remove ${principalName(d, a.principalId)} from ${role.name}`} onClick={() => onRemove(a.id)}>Remove</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
      {candidates.length > 0 && (
        <label className="inline-label">Add assignment{" "}
          <select value="" onChange={(e) => { if (e.target.value) onAdd(e.target.value); }} aria-label={`Add assignment to ${role.name}`}>
            <option value="">Choose a user or role-assignable group…</option>
            {candidates.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
          </select>
        </label>
      )}
      <p className="hint">Permissions PacketWalk checks for this role:</p>
      <ul className="plain mono small">{role.permissions.map((p) => <li key={p}>{p}</li>)}</ul>
    </section>
  );
}
