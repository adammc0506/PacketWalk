// Identity part 2f: Microsoft Entra directory roles (tenant-wide admin roles), separate from Azure
// RBAC. Azure RBAC (identity.ts) gates ARM resources; Entra roles gate the directory itself: users,
// groups, devices, Intune compliance, Conditional Access and role assignments.
//
// Rules, from Learn:
// - Role template ids, descriptions and permission strings: entra/identity/role-based-access-control/
//   permissions-reference (only the permissions this simulator uses are copied).
// - Which role does which task: delegate-by-task (users: User Administrator; groups: Groups
//   Administrator or User Administrator; Conditional Access policies and named locations: Conditional
//   Access Administrator or Security Administrator; delete/enable/disable devices: Cloud Device
//   Administrator or Intune Administrator; manage role assignments: Privileged Role Administrator).
// - Role-assignable groups (groups-concept): only role-assignable groups can be assigned roles; you
//   need at least Privileged Role Administrator to create one or manage its membership
//   (groupsAssignableToRoles/*); "The isAssignableToRole property is immutable"; "Group nesting isn't
//   supported. A group can't be added as a member of a role-assignable group"; at most 500 per tenant.
// - Sensitive actions (privileged-roles-permissions, "Who can perform sensitive actions"): a User
//   Administrator can delete users or change their user principal name only when the target holds no
//   admin role or only a limited one (Groups Admin, Helpdesk Admin, User Admin and a few others not
//   simulated here), and isn't a member or owner of a role-assignable group. Global Administrator can.
// - Lockout: Microsoft Graph refuses "Removing self from Global Administrator built-in role is not
//   allowed", so a tenant can't be left with zero Global Administrators by its last one.
// - Errors: Microsoft Graph answers a call without the permission with 403
//   "Authorization_RequestDenied: Insufficient privileges to complete the operation."
//
// Simplifications: all assignments are active and tenant-scoped ("/"); no PIM eligibility,
// administrative units, custom roles or group owners. Reading the directory isn't gated (the default
// user role can read most of it), except Conditional Access: see canReadCaPolicies below. Registering a device from the portal is treated as an admin
// action (devices/create); self-registration from the device isn't modelled. What a device reports
// to Intune (OS version, BitLocker, firewall...) and enrolling it (done by its user on the device)
// are the device's own state and need no role, like in-guest VM settings.

import type { Directory, DirectoryGroup } from "./identity";
import type { Issue } from "./validate";

export interface DirectoryRoleDefinition {
  /** Role template id, as in permissions-reference. */
  id: string;
  name: string;
  description: string;
  /** The role's resource actions (a subset: the ones PacketWalk checks). */
  permissions: string[];
}

export interface DirectoryRoleAssignment {
  id: string;
  /** A user id, or a role-assignable group id. */
  principalId: string;
  roleDefinitionId: string;
}

const P = "microsoft.directory/";
export const GLOBAL_ADMIN_ID = "62e90394-69f5-4237-9190-012177145e10";

export const DIRECTORY_ROLES: DirectoryRoleDefinition[] = [
  {
    id: GLOBAL_ADMIN_ID, name: "Global Administrator",
    description: "Can manage all aspects of Microsoft Entra ID and Microsoft services that use Microsoft Entra identities.",
    permissions: [
      `${P}conditionalAccessPolicies/allProperties/allTasks`, `${P}devices/allProperties/allTasks`, `${P}groups/allProperties/allTasks`,
      `${P}groupsAssignableToRoles/allProperties/update`, `${P}groupsAssignableToRoles/create`, `${P}groupsAssignableToRoles/delete`,
      `${P}namedLocations/basic/update`, `${P}namedLocations/create`, `${P}namedLocations/delete`,
      `${P}roleAssignments/allProperties/allTasks`, `${P}users/allProperties/allTasks`, "microsoft.intune/allEntities/allTasks",
    ],
  },
  {
    id: "f2ef992c-3afb-46b9-b7cf-a126ee74c451", name: "Global Reader",
    description: "Can read everything that a Global Administrator can, but not update anything.",
    permissions: [`${P}devices/allProperties/read`, `${P}groups/allProperties/read`, `${P}users/allProperties/read`, `${P}conditionalAccessPolicies/allProperties/read`, `${P}namedLocations/standard/read`, `${P}roleAssignments/allProperties/read`],
  },
  {
    id: "e8611ab8-c189-46e8-94e1-60213ab1f814", name: "Privileged Role Administrator",
    description: "Can manage role assignments in Microsoft Entra ID, and all aspects of Privileged Identity Management.",
    permissions: [`${P}groupsAssignableToRoles/allProperties/update`, `${P}groupsAssignableToRoles/create`, `${P}groupsAssignableToRoles/delete`, `${P}roleAssignments/allProperties/allTasks`],
  },
  {
    id: "fe930be7-5e62-47db-91af-98c3a49a38b1", name: "User Administrator",
    description: "Can manage all aspects of users and groups, including resetting passwords for limited admins.",
    permissions: [
      `${P}users/basic/update`, `${P}users/create`, `${P}users/delete`, `${P}users/userPrincipalName/update`,
      `${P}groups/basic/update`, `${P}groups/create`, `${P}groups/delete`, `${P}groups/members/update`,
    ],
  },
  {
    id: "fdd7a751-b60b-444a-984c-02652fe8fa1c", name: "Groups Administrator",
    description: "Members of this role can create/manage groups, create/manage groups settings like naming and expiration policies, and view groups activity and audit reports.",
    permissions: [`${P}groups/basic/update`, `${P}groups/create`, `${P}groups/delete`, `${P}groups/members/update`],
  },
  {
    id: "b1be1c3e-b65d-4f19-8427-f6fa0d97feb9", name: "Conditional Access Administrator",
    description: "Can manage Conditional Access capabilities.",
    permissions: [
      `${P}conditionalAccessPolicies/basic/update`, `${P}conditionalAccessPolicies/create`, `${P}conditionalAccessPolicies/delete`, `${P}conditionalAccessPolicies/standard/read`,
      `${P}namedLocations/basic/update`, `${P}namedLocations/create`, `${P}namedLocations/delete`, `${P}namedLocations/standard/read`,
    ],
  },
  {
    id: "194ae4cb-b126-40b2-bd5b-6091b380977d", name: "Security Administrator",
    description: "Can read security information and reports, and manage configuration in Microsoft Entra ID and Office 365.",
    permissions: [
      `${P}conditionalAccessPolicies/basic/update`, `${P}conditionalAccessPolicies/create`, `${P}conditionalAccessPolicies/delete`, `${P}conditionalAccessPolicies/standard/read`,
      `${P}namedLocations/basic/update`, `${P}namedLocations/create`, `${P}namedLocations/delete`, `${P}namedLocations/standard/read`,
    ],
  },
  {
    id: "5d6b6bb7-de71-4623-b4af-96380a352509", name: "Security Reader",
    description: "Can read security information and reports in Microsoft Entra ID and Office 365.",
    permissions: [`${P}conditionalAccessPolicies/standard/read`, `${P}namedLocations/standard/read`],
  },
  {
    id: "3a2c62db-5318-420d-8d74-23affee5d9d5", name: "Intune Administrator",
    description: "Can manage all aspects of the Intune product.",
    permissions: [
      `${P}devices/basic/update`, `${P}devices/create`, `${P}devices/delete`, `${P}devices/disable`, `${P}devices/enable`, `${P}devices/registeredOwners/update`,
      `${P}groups.security/basic/update`, `${P}groups.security/create`, `${P}groups.security/delete`, `${P}groups.security/members/update`,
      `${P}users/basic/update`, "microsoft.intune/allEntities/allTasks",
    ],
  },
  {
    id: "7698a772-787b-4ac8-901f-60d6b08affd2", name: "Cloud Device Administrator",
    description: "Limited access to manage devices in Microsoft Entra ID.",
    permissions: [`${P}devices/delete`, `${P}devices/disable`, `${P}devices/enable`],
  },
];

export const directoryRoleById = (id: string) => DIRECTORY_ROLES.find((r) => r.id === id);
export const directoryRoleByName = (name: string) => DIRECTORY_ROLES.find((r) => r.name === name)!;

/** Roles whose holders a User Administrator may still delete or rename (privileged-roles-permissions). */
const LIMITED_ADMIN_ROLES = new Set(["Groups Administrator", "User Administrator"]);

/** Absent = the default tenant's: Lab Admin is Global Administrator (whoever created a tenant is). */
export function directoryRoleAssignmentsOf(d: Directory): DirectoryRoleAssignment[] {
  if (d.directoryRoleAssignments) return d.directoryRoleAssignments;
  return d.users.some((u) => u.id === "user-admin") ? [{ id: "dra-admin-ga", principalId: "user-admin", roleDefinitionId: GLOBAL_ADMIN_ID }] : [];
}

export const isRoleAssignable = (g: DirectoryGroup) => !!g.isAssignableToRole;

export interface EffectiveDirectoryRole {
  role: DirectoryRoleDefinition;
  assignment: DirectoryRoleAssignment;
  /** Held through this role-assignable group (direct members only: nesting isn't supported). */
  viaGroupId?: string;
}

/** The Entra roles a user holds, directly or through role-assignable groups they're a direct member of. */
export function directoryRolesOf(d: Directory, userId: string): EffectiveDirectoryRole[] {
  const groups = d.groups.filter((g) => isRoleAssignable(g) && g.members.includes(userId)).map((g) => g.id);
  const out: EffectiveDirectoryRole[] = [];
  for (const a of directoryRoleAssignmentsOf(d)) {
    const role = directoryRoleById(a.roleDefinitionId);
    if (!role) continue;
    if (a.principalId === userId) out.push({ role, assignment: a });
    else if (groups.includes(a.principalId)) out.push({ role, assignment: a, viaGroupId: a.principalId });
  }
  return out;
}

/**
 * Does a granted permission cover a needed one? allProperties/allTasks covers every action on the
 * entity, allProperties/update every update, allProperties/read every read, and
 * microsoft.intune/allEntities/allTasks all of Intune.
 */
export function permissionCovers(granted: string, needed: string): boolean {
  const g = granted.toLowerCase();
  const n = needed.toLowerCase();
  if (g === n) return true;
  const m = /^(.*)\/(allproperties|allentities)\/(alltasks|update|read)$/.exec(g);
  if (!m) return false;
  const [, entity, , verb] = m;
  if (!n.startsWith(`${entity}/`)) return false;
  return verb === "alltasks" || n.endsWith(`/${verb}`);
}

export function hasDirectoryPermission(d: Directory, userId: string, permission: string): boolean {
  return directoryRolesOf(d, userId).some((r) => r.role.permissions.some((p) => permissionCovers(p, permission)));
}

/** Roles that include a permission, for error hints and the roles blade. */
export const rolesWithPermission = (permission: string) => DIRECTORY_ROLES.filter((r) => r.permissions.some((p) => permissionCovers(p, permission)));

// ---- Reading Conditional Access ----
//
// Unlike users and groups, Conditional Access policies and named locations aren't readable by the
// default user role. Microsoft Graph "List policies" (graph/api/conditionalaccessroot-list-policies)
// needs Policy.Read.All and, for a signed-in user, one of: Global Secure Access Administrator
// (not simulated), Security Reader, Security Administrator, Global Reader, Conditional Access
// Administrator (and Global Administrator). Named locations use the same roles
// (namedLocations/standard/read in permissions-reference). The What If tool sits under
// Conditional Access > Policies (conditional-access/what-if-tool) and evaluates those policies, so
// it needs the same read.

export const CA_POLICY_READ = `${P}conditionalAccessPolicies/standard/read`;
export const NAMED_LOCATION_READ = `${P}namedLocations/standard/read`;

export const canReadCaPolicies = (d: Directory, userId: string | undefined) => !!userId && hasDirectoryPermission(d, userId, CA_POLICY_READ);
export const canReadNamedLocations = (d: Directory, userId: string | undefined) => !!userId && hasDirectoryPermission(d, userId, NAMED_LOCATION_READ);

/** What the portal shows a user who can't read a Conditional Access page. */
export function caReadDeniedMessage(d: Directory, userId: string | undefined, permission: string): string {
  const user = d.users.find((u) => u.id === userId);
  const roles = rolesWithPermission(permission).map((r) => r.name);
  return `Authorization_RequestDenied: Insufficient privileges to complete the operation. '${user?.userPrincipalName ?? "unknown"}' needs '${permission}'; roles that include it: ${roles.join(", ")}.`;
}

// ---- What a directory change needs ----

export interface DirectoryOperation {
  /** Any one of these permissions is enough (e.g. groups/* or groups.security/* for a security group). */
  anyOf: string[];
  /** What the change is, for messages ("delete user Nora Network"). */
  task: string;
  /** For sensitive user actions: the user acted on. */
  targetUserId?: string;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const groupOp = (g: DirectoryGroup, op: "create" | "delete" | "members/update" | "basic/update"): string[] => {
  if (isRoleAssignable(g)) return [`${P}groupsAssignableToRoles/${op === "create" || op === "delete" ? op : "allProperties/update"}`];
  return [`${P}groups/${op}`, `${P}groups.security/${op}`];
};

/** The Entra permissions a change to the directory needs. In-device state needs none. */
export function directoryOperations(before: Directory, after: Directory): DirectoryOperation[] {
  const out: DirectoryOperation[] = [];
  const need = (anyOf: string[], task: string, targetUserId?: string) => out.push({ anyOf, task, targetUserId });

  for (const u of before.users) {
    const v = after.users.find((x) => x.id === u.id);
    if (!v) { need([`${P}users/delete`], `delete user ${u.displayName}`, u.id); continue; }
    if (v.userPrincipalName !== u.userPrincipalName) need([`${P}users/userPrincipalName/update`], `change the user principal name of ${u.displayName}`, u.id);
    if (v.displayName !== u.displayName) need([`${P}users/basic/update`], `update user ${u.displayName}`);
  }
  for (const v of after.users) if (!before.users.some((x) => x.id === v.id)) need([`${P}users/create`], `create user ${v.displayName}`);

  // Deleting a user, device or group drops it from every group without needing group permissions.
  const exists = new Set([...after.users.map((x) => x.id), ...after.groups.map((x) => x.id), ...(after.devices ?? []).map((x) => x.id)]);
  for (const g of before.groups) {
    const h = after.groups.find((x) => x.id === g.id);
    if (!h) { need(groupOp(g, "delete"), `delete group ${g.displayName}`); continue; }
    if (!same(g.members.filter((m) => exists.has(m)).sort(), [...h.members].sort())) need(groupOp(g, "members/update"), `change the members of ${g.displayName}`);
    if (h.displayName !== g.displayName) need(groupOp(g, "basic/update"), `rename group ${g.displayName}`);
  }
  for (const h of after.groups) if (!before.groups.some((x) => x.id === h.id)) {
    need(groupOp(h, "create"), `create ${isRoleAssignable(h) ? "role-assignable " : ""}group ${h.displayName}`);
    if (h.members.length) need(groupOp(h, "members/update"), `add members to ${h.displayName}`);
  }

  const ra = directoryRoleAssignmentsOf(before);
  const rb = directoryRoleAssignmentsOf(after);
  if (!same(ra, rb)) need([`${P}roleAssignments/allProperties/allTasks`], "manage Microsoft Entra role assignments");

  const devB = before.devices ?? [];
  const devA = after.devices ?? [];
  for (const x of devB) {
    const y = devA.find((z) => z.id === x.id);
    if (!y) { need([`${P}devices/delete`], `delete device ${x.displayName}`); continue; }
    if (x.displayName !== y.displayName || x.platform !== y.platform || x.joinType !== y.joinType) need([`${P}devices/basic/update`], `update device ${x.displayName}`);
    if (x.ownerId !== y.ownerId) need([`${P}devices/registeredOwners/update`], `change the owner of ${x.displayName}`);
  }
  for (const y of devA) if (!devB.some((x) => x.id === y.id)) need([`${P}devices/create`], `register device ${y.displayName}`);

  if (!same(before.compliancePolicies, after.compliancePolicies) || (before.noPolicyMarkedAs ?? "Compliant") !== (after.noPolicyMarkedAs ?? "Compliant")) {
    need(["microsoft.intune/allEntities/allTasks"], "manage Intune device compliance");
  }

  const crud = (entity: string, label: string, a: { id: string; name: string }[], b: { id: string; name: string }[]) => {
    for (const x of a) {
      const y = b.find((z) => z.id === x.id);
      if (!y) need([`${P}${entity}/delete`], `delete ${label} ${x.name}`);
      else if (!same(x, y)) need([`${P}${entity}/basic/update`], `update ${label} ${x.name}`);
    }
    for (const y of b) if (!a.some((x) => x.id === y.id)) need([`${P}${entity}/create`], `create ${label} ${y.name}`);
  };
  crud("conditionalAccessPolicies", "Conditional Access policy", before.caPolicies ?? [], after.caPolicies ?? []);
  crud("namedLocations", "named location", before.namedLocations ?? [], after.namedLocations ?? []);
  return out;
}

/** May the actor delete or rename this user? Sensitive actions, privileged-roles-permissions. */
function sensitiveTargetAllowed(d: Directory, actorId: string, targetId: string): boolean {
  const actor = directoryRolesOf(d, actorId).map((r) => r.role.name);
  if (actor.includes("Global Administrator")) return true;
  if (!actor.includes("User Administrator")) return false;
  const targetRoles = directoryRolesOf(d, targetId).map((r) => r.role.name);
  const inRoleGroup = d.groups.some((g) => isRoleAssignable(g) && g.members.includes(targetId));
  return !inRoleGroup && targetRoles.every((n) => LIMITED_ADMIN_ROLES.has(n));
}

/**
 * Why Microsoft Entra would refuse a directory change made by `userId` (empty = allowed): missing
 * permissions (Authorization_RequestDenied), sensitive actions on admins, immutable properties and
 * the self-removal lockout guard.
 */
export function directoryChangeErrors(before: Directory, after: Directory, userId: string): string[] {
  const user = before.users.find((u) => u.id === userId);
  if (!user) return [];
  const errors: string[] = [];
  for (const g of before.groups) {
    const h = after.groups.find((x) => x.id === g.id);
    if (h && isRoleAssignable(g) !== isRoleAssignable(h)) errors.push(`Request_BadRequest: The isAssignableToRole property of ${g.displayName} is immutable. Create a new group instead.`);
  }
  for (const op of directoryOperations(before, after)) {
    if (!op.anyOf.some((p) => hasDirectoryPermission(before, userId, p))) {
      const roles = [...new Set(op.anyOf.flatMap((p) => rolesWithPermission(p).map((r) => r.name)))];
      errors.push(`Authorization_RequestDenied: Insufficient privileges to complete the operation. '${user.userPrincipalName}' needs '${op.anyOf[0]}' to ${op.task}${roles.length ? `; roles that include it: ${roles.join(", ")}` : ""}.`);
    } else if (op.targetUserId && op.targetUserId !== userId && !sensitiveTargetAllowed(before, userId, op.targetUserId)) {
      errors.push(`Authorization_RequestDenied: Insufficient privileges to complete the operation. A User Administrator can't ${op.task}: the user holds a privileged admin role or is in a role-assignable group. Ask a Global Administrator.`);
    }
  }
  const selfGa = (d: Directory) => directoryRoleAssignmentsOf(d).filter((a) => a.principalId === userId && a.roleDefinitionId === GLOBAL_ADMIN_ID).length;
  if (selfGa(before) > 0 && selfGa(after) === 0 && after.users.some((u) => u.id === userId)) errors.push("Removing self from Global Administrator built-in role is not allowed.");
  return [...new Set(errors)];
}

// ---- Validation ----

/** Microsoft Graph's checks on directory role assignments and role-assignable groups. */
export function directoryRoleIssues(d: Directory): Issue[] {
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });
  const assignments = directoryRoleAssignmentsOf(d);
  const keys = new Set<string>();
  for (const a of assignments) {
    const role = directoryRoleById(a.roleDefinitionId);
    const user = d.users.find((u) => u.id === a.principalId);
    const group = d.groups.find((g) => g.id === a.principalId);
    const label = `Entra role ${role?.name ?? a.roleDefinitionId} for ${user?.displayName ?? group?.displayName ?? "Identity not found"}`;
    if (!role) err(label, `Role definition ${a.roleDefinitionId} doesn't exist.`);
    if (group && !isRoleAssignable(group)) err(label, `${group.displayName} isn't a role-assignable group. Only groups created with "Microsoft Entra roles can be assigned to the group" can hold roles.`);
    if (!user && !group) warn(label, "The user or group was deleted, so the assignment grants nothing. Remove it.");
    const key = `${a.principalId}|${a.roleDefinitionId}`;
    if (keys.has(key)) err(label, "A conflicting object with one or more of the specified property values is present in the directory.");
    keys.add(key);
  }
  const roleGroups = d.groups.filter(isRoleAssignable);
  for (const g of roleGroups) {
    if (g.members.some((m) => d.groups.some((x) => x.id === m))) err(g.displayName, "Group nesting isn't supported. A group can't be added as a member of a role-assignable group.");
  }
  if (roleGroups.length > 500) err("Groups", "A tenant can have at most 500 role-assignable groups.");
  const hasGa = d.users.some((u) => directoryRolesOf(d, u.id).some((r) => r.role.id === GLOBAL_ADMIN_ID));
  if (!hasGa) warn("Roles and administrators", "Nobody holds Global Administrator, so parts of the tenant can't be managed. Reset the lab to get Lab Admin back as Global Administrator.");
  return issues;
}
