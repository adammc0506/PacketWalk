import { describe, expect, it } from "vitest";
import {
  allScopes, authorizationErrors, checkAccess, defaultDirectory, defaultGovernance, effectiveAssignments, exportedRoleAssignments, governanceActions,
  hasElevatedAccess, hierarchyRows, mgAncestors, mgDeleteProblem, mgIdProblem, mgMoveProblem, mgScope, RG_SCOPE, roleByName, ROOT_SCOPE,
  rootMgScope, scopeInherits, scopeLevel, scopeName, SUBSCRIPTION_ID, SUBSCRIPTION_SCOPE, TENANT_ID, validate, type Topology,
} from "../src/index";
import { hubAndSpoke } from "./fixtures";

const owner = roleByName("Owner").id;
const VNET_WRITE = "Microsoft.Network/virtualNetworks/write";

/** Root > Platform > Connectivity, Root > Landing zones > Corp; the lab subscription under Corp. */
function lab(): Topology {
  const t = hubAndSpoke();
  t.directory = defaultDirectory();
  t.governance = {
    managementGroups: [
      { id: "mg-platform", displayName: "Platform" },
      { id: "mg-connectivity", displayName: "Connectivity", parentId: "mg-platform" },
      { id: "mg-landingzones", displayName: "Landing zones" },
      { id: "mg-corp", displayName: "Corp", parentId: "mg-landingzones" },
    ],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab", parentId: "mg-corp" }],
  };
  return t;
}
const clone = (t: Topology) => structuredClone(t);
const moveSub = (t: Topology, parentId: string | undefined) => { const x = clone(t); x.governance!.subscriptions![0].parentId = parentId; return x; };

describe("hierarchy", () => {
  it("defaults to the lab subscription under the tenant root group", () => {
    const t = hubAndSpoke();
    expect(defaultGovernance().managementGroups).toEqual([]);
    expect(hierarchyRows(t).map((r) => `${r.depth}:${r.name}`)).toEqual(["0:Tenant Root Group", "1:PacketWalk Lab"]);
    expect(mgAncestors(t, RG_SCOPE)).toEqual([TENANT_ID]);
  });

  it("walks a resource up through its subscription to the root", () => {
    const t = lab();
    expect(mgAncestors(t, `${RG_SCOPE}/providers/Microsoft.Network/virtualNetworks/vnet-hub`)).toEqual(["mg-corp", "mg-landingzones", TENANT_ID]);
    expect(scopeInherits(t, mgScope("mg-landingzones"), RG_SCOPE)).toBe(true);
    expect(scopeInherits(t, mgScope("mg-platform"), RG_SCOPE)).toBe(false);
    expect(scopeInherits(t, mgScope("mg-platform"), mgScope("mg-connectivity"))).toBe(true);
    expect(scopeInherits(t, mgScope("mg-connectivity"), mgScope("mg-platform"))).toBe(false);
    expect(scopeInherits(t, ROOT_SCOPE, RG_SCOPE)).toBe(true);
    expect(scopeLevel(mgScope("mg-corp"))).toBe("Management group");
    expect(scopeLevel(ROOT_SCOPE)).toBe("Root");
    expect(scopeName(mgScope("mg-corp"), t)).toBe("Corp");
    expect(scopeName(rootMgScope(), t)).toBe("Tenant Root Group");
    expect(allScopes(t).slice(0, 6).map((s) => s.label)).toEqual([
      "Management group: Tenant Root Group", "Management group: Landing zones", "Management group: Corp", "Subscription: PacketWalk Lab", "Management group: Platform", "Management group: Connectivity",
    ]);
  });

  it("validates ids, parents, loops and the six-level depth limit (Learn)", () => {
    expect(mgIdProblem("Corp-1_(eu).x")).toBeUndefined();
    expect(mgIdProblem("-corp")).toMatch(/start with a letter or number/);
    expect(mgIdProblem("corp.")).toMatch(/end with a period/);
    expect(mgIdProblem("a".repeat(91))).toMatch(/90/);
    const t = lab();
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    const loop = clone(t);
    loop.governance!.managementGroups[0].parentId = "mg-connectivity";
    expect(validate(loop).some((i) => /loop/.test(i.message))).toBe(true);
    const deep = clone(t);
    for (let i = 1; i <= 7; i++) deep.governance!.managementGroups.push({ id: `l${i}`, displayName: `L${i}`, parentId: i > 1 ? `l${i - 1}` : undefined });
    expect(validate(deep).some((i) => /six|6 levels/.test(i.message) && i.resource.includes("L7"))).toBe(true);
    expect(mgMoveProblem(t, "mg-platform", "mg-connectivity")).toMatch(/itself or one of its descendants/);
    expect(mgMoveProblem(t, TENANT_ID, "mg-corp")).toMatch(/root/);
    expect(mgDeleteProblem(t, "mg-corp")).toMatch(/child/);
    expect(mgDeleteProblem(t, "mg-connectivity")).toBeUndefined();
  });
});

describe("RBAC through management groups", () => {
  it("an assignment at a management group flows down to every resource under it", () => {
    const t = lab();
    t.directory!.roleAssignments.push({ id: "ra-mg", principalId: "user-riley", roleDefinitionId: roleByName("Network Contributor").id, scope: mgScope("mg-landingzones") });
    const vnet = `${RG_SCOPE}/providers/Microsoft.Network/virtualNetworks/vnet-hub`;
    expect(checkAccess(t, "user-riley", VNET_WRITE, vnet).allowed).toBe(true);
    expect(effectiveAssignments(t, "user-riley", vnet).find((e) => e.assignment.id === "ra-mg")?.inherited).toBe(true);
    // Moving the subscription out from under Landing zones takes the role away.
    const moved = moveSub(t, "mg-connectivity");
    expect(checkAccess(moved, "user-riley", VNET_WRITE, vnet).allowed).toBe(false);
    // Management group assignments aren't exported (a resource group deployment can't make them).
    expect(exportedRoleAssignments(t).skipped.some((s) => /management group/.test(s))).toBe(true);
  });

  it("anyone can create a management group and becomes its Owner", () => {
    const t = lab();
    const after = clone(t);
    after.governance!.managementGroups.push({ id: "mg-sandbox", displayName: "Sandbox" });
    after.directory!.roleAssignments.push({ id: "ra-new", principalId: "user-riley", roleDefinitionId: owner, scope: mgScope("mg-sandbox") });
    expect(authorizationErrors(t, after, "user-riley")).toEqual([]);
    // But adding someone else as Contributor there in the same change still needs roleAssignments/write.
    after.directory!.roleAssignments.push({ id: "ra-other", principalId: "user-nora", roleDefinitionId: roleByName("Contributor").id, scope: mgScope("mg-sandbox") });
    expect(authorizationErrors(t, after, "user-riley").join()).toMatch(/roleAssignments\/write/);
  });

  it("moving a subscription needs Owner-like rights on it and managementGroups/write on both parents (Learn)", () => {
    const t = lab();
    // Lab Admin owns the subscription but has nothing on the management groups.
    const errs = authorizationErrors(t, moveSub(t, "mg-connectivity"), "user-admin");
    expect(errs.join("\n")).toMatch(/managementGroups\/write' over scope '\/providers\/Microsoft.Management\/managementGroups\/mg-connectivity'/);
    expect(errs.join("\n")).toMatch(/mg-corp/);
    // To or from the root group no parent permission is needed.
    const fromRoot = moveSub(t, undefined);
    expect(governanceActions(t, fromRoot).some((r) => r.scope === rootMgScope())).toBe(false);
    expect(authorizationErrors(t, moveSub(t, undefined), "user-admin").join("\n")).toMatch(/mg-corp/);
    t.directory!.roleAssignments.push(
      { id: "a1", principalId: "user-admin", roleDefinitionId: roleByName("Management Group Contributor").id, scope: mgScope("mg-corp") },
      { id: "a2", principalId: "user-admin", roleDefinitionId: roleByName("Management Group Contributor").id, scope: mgScope("mg-connectivity") },
    );
    expect(authorizationErrors(t, moveSub(t, "mg-connectivity"), "user-admin")).toEqual([]);
    // Management Group Contributor alone can't move the subscription: no roleAssignments/write on it.
    t.directory!.roleAssignments.push(
      { id: "a3", principalId: "user-nora", roleDefinitionId: roleByName("Management Group Contributor").id, scope: rootMgScope() },
    );
    expect(authorizationErrors(t, moveSub(t, "mg-connectivity"), "user-nora").join()).toMatch(/roleAssignments\/write' over scope '\/subscriptions/);
  });

  it("an Owner inherited from the current parent can't move to where they'd lose it (Learn)", () => {
    const t = lab();
    t.directory!.roleAssignments = t.directory!.roleAssignments.filter((a) => a.scope !== SUBSCRIPTION_SCOPE || a.principalId !== "user-admin");
    t.directory!.roleAssignments.push(
      { id: "o1", principalId: "user-admin", roleDefinitionId: owner, scope: mgScope("mg-corp") },
      { id: "o2", principalId: "user-admin", roleDefinitionId: roleByName("Contributor").id, scope: mgScope("mg-connectivity") },
    );
    expect(authorizationErrors(t, moveSub(t, "mg-connectivity"), "user-admin").join()).toMatch(/no longer hold it/);
    t.directory!.roleAssignments.push({ id: "o3", principalId: "user-admin", roleDefinitionId: owner, scope: mgScope("mg-connectivity") });
    expect(authorizationErrors(t, moveSub(t, "mg-connectivity"), "user-admin")).toEqual([]);
  });

  it("only a Global Administrator can elevate access to User Access Administrator at root scope", () => {
    const t = lab();
    const elevate = (x: Topology, who: string) => { const y = clone(x); y.directory!.roleAssignments.push({ id: `elev-${who}`, principalId: who, roleDefinitionId: roleByName("User Access Administrator").id, scope: ROOT_SCOPE }); return y; };
    expect(authorizationErrors(t, elevate(t, "user-admin"), "user-admin")).toEqual([]);
    expect(authorizationErrors(t, elevate(t, "user-riley"), "user-riley").join()).toMatch(/Global Administrator/);
    const up = elevate(t, "user-admin");
    expect(hasElevatedAccess(up, "user-admin")).toBe(true);
    expect(checkAccess(up, "user-admin", "Microsoft.Authorization/roleAssignments/write", rootMgScope()).allowed).toBe(true);
    expect(checkAccess(up, "user-admin", "Microsoft.Management/managementGroups/write", rootMgScope()).allowed).toBe(false);
    expect(validate(up).some((i) => /no longer exists/.test(i.message))).toBe(false);
  });

  it("renaming and deleting need managementGroups write/delete on the group", () => {
    const t = lab();
    const after = clone(t);
    after.governance!.managementGroups = after.governance!.managementGroups.filter((g) => g.id !== "mg-connectivity");
    expect(authorizationErrors(t, after, "user-admin").join()).toMatch(/managementGroups\/delete/);
    t.directory!.roleAssignments.push({ id: "x", principalId: "user-admin", roleDefinitionId: owner, scope: mgScope("mg-platform") });
    expect(authorizationErrors(t, after, "user-admin")).toEqual([]);
  });
});
