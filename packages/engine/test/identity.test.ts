import { describe, expect, it } from "vitest";
import {
  actionMatches, assignmentsAtScope, authorizationErrors, checkAccess, defaultDirectory, effectiveAssignments, principalIds, RG_SCOPE,
  requiredActions, resourceScope, roleByName, SUBSCRIPTION_SCOPE, validate, type Topology,
} from "../src/index";
import { hubAndSpoke } from "./fixtures";

function lab(): Topology {
  const t = hubAndSpoke();
  t.directory = defaultDirectory();
  return t;
}
const clone = (t: Topology) => structuredClone(t);

describe("RBAC role definitions", () => {
  it("match actions with wildcards, case-insensitively", () => {
    expect(actionMatches("Microsoft.Network/*", "Microsoft.Network/virtualNetworks/write")).toBe(true);
    expect(actionMatches("*/read", "microsoft.network/virtualnetworks/read")).toBe(true);
    expect(actionMatches("*/read", "Microsoft.Network/virtualNetworks/write")).toBe(false);
    expect(actionMatches("Microsoft.Authorization/*/Write", "Microsoft.Authorization/roleAssignments/write")).toBe(true);
  });

  it("Contributor can change resources but not assign roles (Actions minus NotActions)", () => {
    const t = lab();
    t.directory!.roleAssignments.push({ id: "c", principalId: "user-riley", roleDefinitionId: roleByName("Contributor").id, scope: RG_SCOPE });
    expect(checkAccess(t, "user-riley", "Microsoft.Network/virtualNetworks/write", RG_SCOPE).allowed).toBe(true);
    expect(checkAccess(t, "user-riley", "Microsoft.Authorization/roleAssignments/write", RG_SCOPE).allowed).toBe(false);
  });
});

describe("Access checks", () => {
  it("inherit from parent scopes and are additive", () => {
    const t = lab();
    const vnet = resourceScope(t, "vnets", "hub")!;
    // Riley is Reader at the subscription: reads anywhere, writes nowhere.
    expect(checkAccess(t, "user-riley", "Microsoft.Network/virtualNetworks/read", vnet).allowed).toBe(true);
    expect(checkAccess(t, "user-riley", "Microsoft.Network/virtualNetworks/write", vnet).allowed).toBe(false);
    // Add Network Contributor on just that VNet: now he can write it, but not another one.
    t.directory!.roleAssignments.push({ id: "x", principalId: "user-riley", roleDefinitionId: roleByName("Network Contributor").id, scope: vnet });
    expect(checkAccess(t, "user-riley", "Microsoft.Network/virtualNetworks/write", vnet).allowed).toBe(true);
    expect(checkAccess(t, "user-riley", "Microsoft.Network/virtualNetworks/write", resourceScope(t, "vnets", "spoke1")!).allowed).toBe(false);
    const eff = effectiveAssignments(t, "user-riley", vnet);
    expect(eff.map((e) => [e.role?.name, e.inherited])).toEqual([["Reader", true], ["Network Contributor", false]]);
  });

  it("flow through groups, including nested groups (transitive)", () => {
    const t = lab();
    const vnet = resourceScope(t, "vnets", "hub")!;
    expect(checkAccess(t, "user-nora", "Microsoft.Network/virtualNetworks/write", vnet).grantedBy[0].viaGroupId).toBe("grp-network");
    // Move Nora into a sub-team nested inside Network Team.
    const d = t.directory!;
    d.groups[0].members = ["grp-sub"];
    d.groups.push({ id: "grp-sub", displayName: "Network Sub-team", members: ["user-nora"] });
    expect(principalIds(d, "user-nora").sort()).toEqual(["grp-network", "grp-sub", "user-nora"]);
    expect(checkAccess(t, "user-nora", "Microsoft.Network/virtualNetworks/write", vnet).allowed).toBe(true);
  });

  it("lists assignments at a scope with inherited ones marked", () => {
    const t = lab();
    const vnet = resourceScope(t, "vnets", "hub")!;
    const list = assignmentsAtScope(t, vnet);
    expect(list.length).toBe(4);
    expect(list.every((a) => a.inherited)).toBe(true);
    expect(assignmentsAtScope(t, SUBSCRIPTION_SCOPE).map((a) => a.id)).toEqual(["ra-admin-owner", "ra-riley"]);
  });
});

describe("Operations an edit needs", () => {
  it("subnet changes need subnets/write and join on the NSG", () => {
    const before = lab();
    const after = clone(before);
    after.nsgs.push({ id: "nsg-new", name: "nsg-new", rules: [] });
    after.vnets[0].subnets[0].nsgId = "nsg-new";
    const ops = requiredActions(before, after).map((r) => r.action);
    expect(ops).toContain("Microsoft.Network/networkSecurityGroups/write");
    expect(ops).toContain("Microsoft.Network/virtualNetworks/subnets/write");
    expect(ops).toContain("Microsoft.Network/networkSecurityGroups/join/action");
    expect(ops).not.toContain("Microsoft.Network/virtualNetworks/write");
  });

  it("a new peering needs peerings/write locally and peer/action on the remote VNet", () => {
    const before = lab();
    const after = clone(before);
    after.peerings.push({ id: "p-new", name: "s1-to-s2", localVnetId: "spoke1", remoteVnetId: "spoke2" });
    expect(requiredActions(before, after)).toEqual([
      { action: "Microsoft.Network/virtualNetworks/virtualNetworkPeerings/write", scope: `${resourceScope(after, "vnets", "spoke1")}/virtualNetworkPeerings/s1-to-s2` },
      { action: "Microsoft.Network/virtualNetworks/peer/action", scope: resourceScope(after, "vnets", "spoke2") },
    ]);
  });

  it("in-guest VM settings need no role; NIC settings need networkInterfaces/write", () => {
    const before = lab();
    const after = clone(before);
    after.vms[0].listeners = [{ protocol: "Tcp", port: 8080 }];
    after.vms[0].blocksIcmp = true;
    expect(requiredActions(before, after)).toEqual([]);
    after.vms[0].ipForwarding = !after.vms[0].ipForwarding;
    expect(requiredActions(before, after).map((r) => r.action)).toEqual(["Microsoft.Network/networkInterfaces/write"]);
  });
});

describe("Authorization on edits", () => {
  it("Reader is refused with ARM's AuthorizationFailed wording", () => {
    const before = lab();
    const after = clone(before);
    after.routeTables.push({ id: "rt-x", name: "rt-x", routes: [] });
    const errs = authorizationErrors(before, after, "user-riley");
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("does not have authorization to perform action 'Microsoft.Network/routeTables/write'");
    expect(errs[0]).toContain("riley@packetwalklab.onmicrosoft.com");
    expect(authorizationErrors(before, after, "user-nora")).toEqual([]);
  });

  it("VM Contributor can create a VM in a subnet (subnets/join) but not change the subnet", () => {
    const before = lab();
    const after = clone(before);
    after.vms.push({ id: "vm-new", name: "vm-new", subnetId: before.vms[0].subnetId, privateIp: "10.1.1.50" });
    expect(authorizationErrors(before, after, "user-victor")).toEqual([]);
    const after2 = clone(before);
    after2.vnets[1].subnets[0].prefix = after2.vnets[1].subnets[0].prefix;
    after2.vnets[1].subnets[0].defaultOutboundAccess = true;
    expect(authorizationErrors(before, after2, "user-victor")[0]).toContain("subnets/write");
  });

  it("Network Contributor can't assign roles; Owner and User Access Administrator can", () => {
    const before = lab();
    const after = clone(before);
    after.directory!.roleAssignments.push({ id: "new", principalId: "user-riley", roleDefinitionId: roleByName("Network Contributor").id, scope: RG_SCOPE });
    expect(authorizationErrors(before, after, "user-nora")[0]).toContain("Microsoft.Authorization/roleAssignments/write");
    expect(authorizationErrors(before, after, "user-admin")).toEqual([]);
    before.directory!.roleAssignments.push({ id: "uaa", principalId: "user-riley", roleDefinitionId: roleByName("User Access Administrator").id, scope: RG_SCOPE });
    after.directory!.roleAssignments.push(before.directory!.roleAssignments.at(-1)!);
    expect(authorizationErrors(before, after, "user-riley")).toEqual([]);
  });
});

describe("Directory validation", () => {
  it("refuses duplicate assignments and foreign domains, warns on deleted identities", () => {
    const t = lab();
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    const d = t.directory!;
    d.roleAssignments.push({ ...d.roleAssignments[0], id: "dup" });
    d.users.push({ id: "u-x", displayName: "X", userPrincipalName: "x@contoso.com" });
    const msgs = validate(t).map((i) => i.message).join("\n");
    expect(msgs).toContain("RoleAssignmentExists");
    expect(msgs).toContain("domain portion");
    const t2 = lab();
    t2.directory!.users = t2.directory!.users.filter((u) => u.id !== "user-riley");
    expect(validate(t2).find((i) => i.message.startsWith("Identity not found"))?.severity).toBe("warning");
  });
});

describe("Visibility (read access)", () => {
  it("users only see resources whose read action one of their roles allows", async () => {
    const { canRead, visibleResources } = await import("../src/index");
    const t = lab();
    // Riley (Reader at the subscription) sees everything.
    expect(visibleResources(t, "user-riley").size).toBe(visibleResources(t, undefined).size);
    // Nora (Network Contributor via her group) sees networking but not VMs.
    expect(canRead(t, "user-nora", "vnets", "hub")).toBe(true);
    expect(canRead(t, "user-nora", "vms", t.vms[0].id)).toBe(false);
    // Victor (VM Contributor) sees VMs, VNets and NSGs but not route tables.
    expect(canRead(t, "user-victor", "vms", t.vms[0].id)).toBe(true);
    expect(canRead(t, "user-victor", "vnets", "hub")).toBe(true);
    t.routeTables.push({ id: "rtx", name: "rt-x", routes: [] });
    t.nsgs.push({ id: "nsgx", name: "nsg-x", rules: [] });
    expect(canRead(t, "user-victor", "nsgs", "nsgx")).toBe(true);
    expect(canRead(t, "user-victor", "routetables", "rtx")).toBe(false);
  });

  it("an assignment scoped to one VNet shows only that VNet", async () => {
    const { canRead, vnetByResourceId, readDeniedMessage } = await import("../src/index");
    const t = lab();
    const spoke = resourceScope(t, "vnets", "spoke1")!;
    t.directory!.roleAssignments = t.directory!.roleAssignments.filter((a) => a.id !== "ra-netteam");
    t.directory!.roleAssignments.push({ id: "s", principalId: "grp-network", roleDefinitionId: roleByName("Network Contributor").id, scope: spoke });
    expect(canRead(t, "user-nora", "vnets", "spoke1")).toBe(true);
    expect(canRead(t, "user-nora", "vnets", "hub")).toBe(false);
    expect(vnetByResourceId(t, resourceScope(t, "vnets", "hub")!.toUpperCase())?.id).toBe("hub");
    expect(readDeniedMessage(t, "user-nora", "vnets", "hub")).toContain("Microsoft.Network/virtualNetworks/read");
    // Peering to the hub is refused: peer/action on the remote VNet is missing.
    const after = clone(t);
    after.peerings.push({ id: "n1", name: "spoke1-to-hub2", localVnetId: "spoke1", remoteVnetId: "hub" });
    expect(authorizationErrors(t, after, "user-nora").join("\n")).toContain("virtualNetworks/peer/action");
  });
});
