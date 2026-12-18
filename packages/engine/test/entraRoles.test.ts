import { describe, expect, it } from "vitest";
import {
  defaultDirectory, directoryChangeErrors, directoryOperations, directoryRoleByName, directoryRoleIssues, directoryRolesOf, directoryRoleAssignmentsOf,
  canReadCaPolicies, canReadNamedLocations, caReadDeniedMessage, CA_POLICY_READ, GLOBAL_ADMIN_ID, hasDirectoryPermission, newCaPolicy, permissionCovers, type Directory,
} from "../src/index";

const clone = (d: Directory) => structuredClone(d);
const assign = (d: Directory, principalId: string, role: string) => {
  d.directoryRoleAssignments = [...directoryRoleAssignmentsOf(d), { id: `dra-${principalId}-${role}`, principalId, roleDefinitionId: directoryRoleByName(role).id }];
};
const change = (d: Directory, actor: string, fn: (x: Directory) => void) => { const after = clone(d); fn(after); return directoryChangeErrors(d, after, actor); };

describe("Entra role permissions", () => {
  it("allProperties wildcards cover the entity's actions", () => {
    expect(permissionCovers("microsoft.directory/users/allProperties/allTasks", "microsoft.directory/users/delete")).toBe(true);
    expect(permissionCovers("microsoft.directory/groupsAssignableToRoles/allProperties/update", "microsoft.directory/groupsAssignableToRoles/allProperties/update")).toBe(true);
    expect(permissionCovers("microsoft.directory/devices/allProperties/read", "microsoft.directory/devices/delete")).toBe(false);
    expect(permissionCovers("microsoft.directory/groups/allProperties/allTasks", "microsoft.directory/groupsAssignableToRoles/create")).toBe(false);
    expect(permissionCovers("microsoft.intune/allEntities/allTasks", "microsoft.intune/allEntities/allTasks")).toBe(true);
  });

  it("the default tenant makes Lab Admin Global Administrator, also for directories saved before roles existed", () => {
    const d = defaultDirectory();
    expect(directoryRolesOf(d, "user-admin").map((r) => r.role.name)).toEqual(["Global Administrator"]);
    delete d.directoryRoleAssignments;
    expect(directoryRolesOf(d, "user-admin")[0].role.id).toBe(GLOBAL_ADMIN_ID);
    expect(directoryRolesOf(d, "user-nora")).toEqual([]);
  });

  it("roles flow through role-assignable groups (direct members only)", () => {
    const d = defaultDirectory();
    d.groups.push({ id: "grp-ca", displayName: "CA admins", members: ["user-nora"], isAssignableToRole: true });
    assign(d, "grp-ca", "Conditional Access Administrator");
    expect(hasDirectoryPermission(d, "user-nora", "microsoft.directory/conditionalAccessPolicies/create")).toBe(true);
    expect(hasDirectoryPermission(d, "user-nora", "microsoft.directory/users/create")).toBe(false);
  });
});

describe("Directory changes are gated by Entra roles", () => {
  it("users without a role can't edit Conditional Access; a CA Administrator can", () => {
    const d = defaultDirectory();
    const addPolicy = (x: Directory) => { x.caPolicies!.push(newCaPolicy("ca-new", "New policy")); };
    const errs = change(d, "user-nora", addPolicy);
    expect(errs[0]).toMatch(/^Authorization_RequestDenied: Insufficient privileges/);
    expect(errs[0]).toContain("conditionalAccessPolicies/create");
    expect(errs[0]).toContain("Conditional Access Administrator");
    assign(d, "user-nora", "Conditional Access Administrator");
    expect(change(d, "user-nora", addPolicy)).toEqual([]);
    expect(change(d, "user-admin", addPolicy)).toEqual([]);
  });

  it("compliance policies need Intune; device state reported by the device needs no role", () => {
    const d = defaultDirectory();
    expect(change(d, "user-victor", (x) => { x.compliancePolicies![0].graceDays = 3; }).length).toBe(1);
    expect(change(d, "user-victor", (x) => { x.devices!.find((v) => v.id === "dev-victor-pc")!.state.encrypted = true; })).toEqual([]);
    expect(change(d, "user-victor", (x) => { x.devices = x.devices!.filter((v) => v.id !== "dev-victor-pc"); })[0]).toContain("devices/delete");
    assign(d, "user-victor", "Cloud Device Administrator");
    expect(change(d, "user-victor", (x) => { x.devices = x.devices!.filter((v) => v.id !== "dev-victor-pc"); })).toEqual([]);
    expect(change(d, "user-victor", (x) => { x.compliancePolicies![0].graceDays = 3; }).length).toBe(1);
    assign(d, "user-victor", "Intune Administrator");
    expect(change(d, "user-victor", (x) => { x.compliancePolicies![0].graceDays = 3; })).toEqual([]);
  });

  it("User Administrator manages users and groups but not role-assignable groups or role assignments", () => {
    const d = defaultDirectory();
    assign(d, "user-nora", "User Administrator");
    expect(change(d, "user-nora", (x) => { x.users.push({ id: "u-sam", displayName: "Sam", userPrincipalName: `sam@${x.domain}` }); })).toEqual([]);
    expect(change(d, "user-nora", (x) => { x.groups[0].members.push("user-riley"); })).toEqual([]);
    expect(change(d, "user-nora", (x) => { x.groups.push({ id: "g", displayName: "Admins", members: [], isAssignableToRole: true }); })[0]).toContain("groupsAssignableToRoles/create");
    expect(change(d, "user-nora", (x) => { assign(x, "user-riley", "Global Reader"); })[0]).toContain("Privileged Role Administrator");
  });

  it("a User Administrator can't delete a Global Administrator (sensitive actions)", () => {
    const d = defaultDirectory();
    assign(d, "user-nora", "User Administrator");
    expect(change(d, "user-nora", (x) => { x.users = x.users.filter((u) => u.id !== "user-riley"); })).toEqual([]);
    const errs = change(d, "user-nora", (x) => { x.users = x.users.filter((u) => u.id !== "user-admin"); });
    expect(errs[0]).toMatch(/User Administrator can't delete user Lab Admin/);
    assign(d, "user-riley", "Groups Administrator");
    expect(change(d, "user-nora", (x) => { x.users = x.users.filter((u) => u.id !== "user-riley"); })).toEqual([]);
  });

  it("Privileged Role Administrator manages role-assignable groups; isAssignableToRole is immutable", () => {
    const d = defaultDirectory();
    assign(d, "user-riley", "Privileged Role Administrator");
    expect(change(d, "user-riley", (x) => { x.groups.push({ id: "g", displayName: "Admins", members: ["user-nora"], isAssignableToRole: true }); assign(x, "g", "Intune Administrator"); })).toEqual([]);
    expect(change(d, "user-admin", (x) => { x.groups[0].isAssignableToRole = true; })[0]).toMatch(/immutable/);
  });

  it("nobody can remove their own Global Administrator role (lockout guard), but another GA can", () => {
    const d = defaultDirectory();
    const dropAdminGa = (x: Directory) => { x.directoryRoleAssignments = directoryRoleAssignmentsOf(x).filter((a) => a.principalId !== "user-admin"); };
    expect(change(d, "user-admin", dropAdminGa)).toEqual(["Removing self from Global Administrator built-in role is not allowed."]);
    assign(d, "user-riley", "Global Administrator");
    expect(change(d, "user-riley", dropAdminGa)).toEqual([]);
  });

  it("lists the operations of a change", () => {
    const d = defaultDirectory();
    const after = clone(d);
    after.namedLocations![0].trusted = false;
    after.users[1].displayName = "Nora N";
    expect(directoryOperations(d, after).map((o) => o.anyOf[0])).toEqual(["microsoft.directory/users/basic/update", "microsoft.directory/namedLocations/basic/update"]);
  });
});

describe("Entra role validation", () => {
  it("only role-assignable groups hold roles, no nesting, no duplicates, warns without a Global Administrator", () => {
    const d = defaultDirectory();
    expect(directoryRoleIssues(d)).toEqual([]);
    assign(d, "grp-network", "Intune Administrator");
    d.groups.push({ id: "g2", displayName: "Admins", members: ["grp-network"], isAssignableToRole: true });
    assign(d, "user-riley", "Global Reader");
    assign(d, "user-riley", "Global Reader");
    const msgs = directoryRoleIssues(d).map((i) => i.message).join("\n");
    expect(msgs).toMatch(/isn't a role-assignable group/);
    expect(msgs).toMatch(/Group nesting isn't supported/);
    expect(msgs).toMatch(/conflicting object/);
    d.directoryRoleAssignments = [];
    expect(directoryRoleIssues(d).some((i) => i.severity === "warning" && /Global Administrator/.test(i.message))).toBe(true);
  });
});

describe("Deleting objects", () => {
  it("drops them from groups without needing group permissions", () => {
    const d = defaultDirectory();
    d.groups[0].members.push("dev-victor-pc");
    assign(d, "user-riley", "Cloud Device Administrator");
    expect(change(d, "user-riley", (x) => { x.devices = x.devices!.filter((v) => v.id !== "dev-victor-pc"); x.groups.forEach((g) => { g.members = g.members.filter((m) => m !== "dev-victor-pc"); }); })).toEqual([]);
  });
});

// Lab 7 "The helpdesk can't add a trusted location": a User Administrator can't create named
// locations; Conditional Access Administrator through a role-assignable group can.
describe("delegating named locations to the helpdesk", () => {
  const branch = { id: "loc-branch", name: "Branch office", ipRanges: ["198.51.100.0/24"], trusted: true };
  const start = () => { const d = defaultDirectory(); assign(d, "user-riley", "User Administrator"); return d; };

  it("refuses a User Administrator with the permission and the roles that include it", () => {
    const errs = change(start(), "user-riley", (x) => { x.namedLocations = [...(x.namedLocations ?? []), branch]; });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("Authorization_RequestDenied");
    expect(errs[0]).toContain("needs 'microsoft.directory/namedLocations/create'");
    expect(errs[0]).toContain("Conditional Access Administrator");
  });

  it("doesn't let the User Administrator make or join a role-assignable group herself", () => {
    const errs = change(start(), "user-riley", (x) => { x.groups.push({ id: "grp-ca", displayName: "CA Admins", members: ["user-riley"], isAssignableToRole: true }); });
    expect(errs.some((e) => e.includes("groupsAssignableToRoles/create"))).toBe(true);
  });

  it("allows it once Lab Admin grants Conditional Access Administrator through a role-assignable group", () => {
    const d = start();
    const granted = clone(d);
    granted.groups.push({ id: "grp-ca", displayName: "CA Admins", members: ["user-riley"], isAssignableToRole: true });
    assign(granted, "grp-ca", "Conditional Access Administrator");
    expect(directoryChangeErrors(d, granted, "user-admin")).toEqual([]);
    expect(directoryRolesOf(granted, "user-riley").find((r) => r.role.name === "Conditional Access Administrator")?.viaGroupId).toBe("grp-ca");
    expect(change(granted, "user-riley", (x) => { x.namedLocations = [...(x.namedLocations ?? []), branch]; })).toEqual([]);
    // A group that isn't role-assignable can't hold the role (Learn groups-concept).
    const plain = clone(d);
    plain.groups.push({ id: "grp-plain", displayName: "Plain", members: ["user-riley"] });
    assign(plain, "grp-plain", "Conditional Access Administrator");
    expect(directoryRoleIssues(plain).some((i) => i.severity === "error" && i.message.includes("isn't a role-assignable group"))).toBe(true);
  });
});

describe("reading Conditional Access", () => {
  it("needs a CA-capable role (Graph List policies); the default user role can't read it", () => {
    const d = defaultDirectory();
    expect(canReadCaPolicies(d, "user-admin")).toBe(true); // Global Administrator
    expect(canReadCaPolicies(d, "user-nora")).toBe(false);
    expect(canReadNamedLocations(d, "user-nora")).toBe(false);
    expect(canReadCaPolicies(d, undefined)).toBe(false);
    for (const role of ["Global Reader", "Security Reader", "Security Administrator", "Conditional Access Administrator"]) {
      const x = clone(d);
      assign(x, "user-nora", role);
      expect(canReadCaPolicies(x, "user-nora"), role).toBe(true);
      expect(canReadNamedLocations(x, "user-nora"), role).toBe(true);
    }
    for (const role of ["User Administrator", "Groups Administrator", "Intune Administrator", "Cloud Device Administrator", "Privileged Role Administrator"]) {
      const x = clone(d);
      assign(x, "user-nora", role);
      expect(canReadCaPolicies(x, "user-nora"), role).toBe(false);
    }
  });

  it("explains the denial with the roles that include the read", () => {
    const m = caReadDeniedMessage(defaultDirectory(), "user-nora", CA_POLICY_READ);
    expect(m).toContain("Authorization_RequestDenied");
    expect(m).toContain("conditionalAccessPolicies/standard/read");
    expect(m).toContain("Security Reader");
    expect(m).toContain("Global Reader");
  });
});
