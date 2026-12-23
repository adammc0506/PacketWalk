import { describe, expect, it } from "vitest";
import {
  allScopes, authorizationErrors, defaultDirectory, deployTemplate, evaluateRequest, mgScope, newSubscriptionId, placementOf, requiredActions,
  resourceGroupsOf, resourceScope, resourcesInGroup, rgNameProblem, rgScope, RG_SCOPE, roleByName, SUBSCRIPTION_ID, validate, vnetByResourceId,
  type Topology,
} from "../src/index";
import { hubAndSpoke } from "./fixtures";

const SUB_B = "11111111-2222-4333-a444-555555555555";
const RG_B = rgScope(SUB_B, "rg-corp-network");

/** The lab subscription under the root; a second subscription "Corp" under mg-corp with rg-corp-network. */
function lab(): Topology {
  const t = hubAndSpoke();
  t.directory = defaultDirectory();
  t.governance = {
    managementGroups: [{ id: "mg-corp", displayName: "Corp" }],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab" }, { id: SUB_B, name: "Corp", parentId: "mg-corp" }],
    resourceGroups: [{ subscriptionId: SUBSCRIPTION_ID, name: "rg-packetwalk" }, { subscriptionId: SUB_B, name: "rg-corp-network" }],
  };
  // vnet-spoke2 and app02 live in the Corp subscription.
  Object.assign(t.vnets[2], { subscriptionId: SUB_B, resourceGroup: "rg-corp-network" });
  Object.assign(t.vms.find((v) => v.id === "app")!, { subscriptionId: SUB_B, resourceGroup: "rg-corp-network" });
  t.peerings = [];
  return t;
}
const edit = (t: Topology, fn: (x: Topology) => void) => { const x = structuredClone(t); fn(x); return x; };
const assign = (t: Topology, principalId: string, role: string, scope: string) => t.directory!.roleAssignments.push({ id: `ra-${principalId}-${role}-${scope.length}`, principalId, roleDefinitionId: roleByName(role).id, scope });
const peer = (x: Topology) => x.peerings.push({ id: "p1", name: "spoke1-to-spoke2", localVnetId: "spoke1", remoteVnetId: "spoke2", allowForwardedTraffic: false });

describe("subscriptions and resource groups", () => {
  it("keeps every resource in rg-packetwalk by default", () => {
    const t = hubAndSpoke();
    expect(resourceGroupsOf(t)).toEqual([{ subscriptionId: SUBSCRIPTION_ID, name: "rg-packetwalk" }]);
    expect(placementOf(t.vnets[0])).toEqual({ subscriptionId: SUBSCRIPTION_ID, resourceGroup: "rg-packetwalk" });
    expect(resourceScope(t, "vnets", "hub")).toBe(`${RG_SCOPE}/providers/Microsoft.Network/virtualNetworks/vnet-hub`);
  });

  it("builds ARM ids from a resource's own subscription and resource group", () => {
    const t = lab();
    expect(resourceScope(t, "vnets", "spoke2")).toBe(`${RG_B}/providers/Microsoft.Network/virtualNetworks/vnet-spoke2`);
    expect(vnetByResourceId(t, `${RG_B}/providers/Microsoft.Network/virtualNetworks/VNET-SPOKE2`)?.id).toBe("spoke2");
    expect(resourcesInGroup(t, SUB_B, "RG-CORP-NETWORK").map((r) => r.name)).toEqual(["vnet-spoke2", "app02"]);
    expect(allScopes(t).map((s) => s.label)).toContain("Resource group: rg-corp-network (Corp)");
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
  });

  it("validates resource group names (Learn resource-name-rules) and uniqueness per subscription", () => {
    expect(rgNameProblem("rg-Corp_(eu).1")).toBeUndefined();
    expect(rgNameProblem("rg-ünïcode")).toBeUndefined();
    expect(rgNameProblem("rg.")).toMatch(/period/);
    expect(rgNameProblem("rg corp")).toMatch(/only contain/);
    expect(rgNameProblem("a".repeat(91))).toMatch(/90/);
    const t = edit(lab(), (x) => x.governance!.resourceGroups!.push({ subscriptionId: SUB_B, name: "RG-CORP-NETWORK" }, { subscriptionId: "nope", name: "rg-x" }));
    const msgs = validate(t).map((i) => i.message);
    expect(msgs).toContain("A resource group named RG-CORP-NETWORK already exists in subscription Corp.");
    expect(msgs).toContain("Its subscription nope doesn't exist.");
  });

  it("refuses resources in a missing group, and NICs or private endpoints outside their VNet's subscription or region (Learn)", () => {
    const missing = edit(lab(), (x) => x.routeTables.push({ id: "rt9", name: "rt-nope", routes: [], resourceGroup: "rg-nope" }));
    expect(validate(missing).map((i) => i.message)).toContain("ResourceGroupNotFound: Resource group 'rg-nope' could not be found in subscription PacketWalk Lab.");
    const crossSub = edit(lab(), (x) => Object.assign(x.vms.find((v) => v.id === "web")!, { subscriptionId: SUB_B, resourceGroup: "rg-corp-network" }));
    expect(validate(crossSub).find((i) => i.resource === "web01")?.message).toMatch(/must be in the same subscription as its virtual network vnet-spoke1/);
    // A different resource group in the same subscription is fine.
    const otherRg = edit(lab(), (x) => { x.governance!.resourceGroups!.push({ subscriptionId: SUBSCRIPTION_ID, name: "rg-vms" }); x.vms[0].resourceGroup = "rg-vms"; });
    expect(validate(otherRg).filter((i) => i.severity === "error")).toEqual([]);
    const region = edit(lab(), (x) => { x.vms[0].location = "westeurope"; });
    expect(validate(region).find((i) => i.resource === "nva01")?.message).toMatch(/same region as its virtual network vnet-hub \(uksouth\)/);
  });

  it("checks rights per subscription: Owner of Corp can build there but not in the lab subscription", () => {
    const t = lab();
    t.directory!.users.push({ id: "user-cara", displayName: "Cara Corp", userPrincipalName: "cara@packetwalklab.onmicrosoft.com" });
    assign(t, "user-cara", "Owner", `/subscriptions/${SUB_B}`);
    const inCorp = edit(t, (x) => x.nsgs.push({ id: "n9", name: "nsg-corp", rules: [], subscriptionId: SUB_B, resourceGroup: "rg-corp-network" }));
    expect(authorizationErrors(t, inCorp, "user-cara")).toEqual([]);
    const inLab = edit(t, (x) => x.nsgs.push({ id: "n9", name: "nsg-corp", rules: [] }));
    expect(authorizationErrors(t, inLab, "user-cara")[0]).toContain(`over scope '${RG_SCOPE}/providers/Microsoft.Network/networkSecurityGroups/nsg-corp'`);
  });

  it("needs resourceGroups/write to create a group: Network Contributor can't, Contributor can", () => {
    const t = lab();
    const addTo = (x: Topology) => edit(x, (y) => y.governance!.resourceGroups!.push({ subscriptionId: SUB_B, name: "rg-new" }));
    expect(requiredActions(t, addTo(t))).toContainEqual({ action: "Microsoft.Resources/subscriptions/resourceGroups/write", scope: rgScope(SUB_B, "rg-new") });
    assign(t, "grp-network", "Network Contributor", `/subscriptions/${SUB_B}`);
    expect(authorizationErrors(t, addTo(t), "user-nora")[0]).toContain("Microsoft.Resources/subscriptions/resourceGroups/write");
    assign(t, "user-nora", "Contributor", `/subscriptions/${SUB_B}`);
    expect(authorizationErrors(t, addTo(t), "user-nora")).toEqual([]);
    const del = edit(t, (x) => { x.governance!.resourceGroups = x.governance!.resourceGroups!.filter((g) => g.name !== "rg-corp-network"); });
    expect(requiredActions(t, del)).toContainEqual({ action: "Microsoft.Resources/subscriptions/resourceGroups/delete", scope: RG_B });
  });

  it("cross-subscription peering needs peer/action on the remote VNet in its own subscription", () => {
    const t = lab();
    // The Network Team's Network Contributor is on rg-packetwalk only (defaultDirectory).
    const after = edit(t, peer);
    const errs = authorizationErrors(t, after, "user-nora");
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain(`'Microsoft.Network/virtualNetworks/peer/action' over scope '${RG_B}/providers/Microsoft.Network/virtualNetworks/vnet-spoke2'`);
    assign(t, "grp-network", "Network Contributor", resourceScope(t, "vnets", "spoke2")!);
    expect(authorizationErrors(t, edit(t, peer), "user-nora")).toEqual([]);
  });

  it("applies a management group's policy only to the subscriptions under it", () => {
    const t = lab();
    t.governance!.policyAssignments = [{ id: "allowed-eu", displayName: "Allowed locations", definitionId: "e56962a6-4747-49cd-b67b-bf8b01975c4c", scope: mgScope("mg-corp"), parameters: { listOfAllowedLocations: ["westeurope"] } }];
    const vnet = (sub?: string) => edit(t, (x) => x.vnets.push({ id: "v9", name: "vnet-new", addressSpaces: ["10.9.0.0/16"], subnets: [], ...(sub ? { subscriptionId: sub, resourceGroup: "rg-corp-network" } : {}) }));
    expect(evaluateRequest(t, vnet(SUB_B)).errors[0]).toMatch(/^RequestDisallowedByPolicy: Resource 'vnet-new'/);
    expect(evaluateRequest(t, vnet()).errors).toEqual([]);
  });

  it("complete-mode pipeline deploys to rg-packetwalk leave other resource groups alone", () => {
    const t = lab();
    const template = edit(t, (x) => { x.vnets = x.vnets.filter((v) => v.id !== "spoke2"); x.vms = x.vms.filter((v) => v.id !== "app"); });
    const r = deployTemplate(t, template, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.changes.filter((c) => c.change === "Delete")).toEqual([]);
  });

  it("makes new subscription ids in GUID shape, never reused", () => {
    const t = lab();
    const id = newSubscriptionId(t, "Corp");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id).not.toBe(SUB_B);
  });
});

describe("adding a subscription", () => {
  it("gives the creator Owner without needing roleAssignments/write (the platform makes it)", () => {
    const t = lab();
    const id = newSubscriptionId(t, "New");
    const after = edit(t, (x) => {
      x.governance!.subscriptions!.push({ id, name: "New" });
      x.directory!.roleAssignments.push({ id: "ra-new-owner", principalId: "user-riley", roleDefinitionId: roleByName("Owner").id, scope: `/subscriptions/${id}` });
    });
    expect(authorizationErrors(t, after, "user-riley")).toEqual([]);
    // Granting Owner on an existing subscription still needs roleAssignments/write.
    const grab = edit(t, (x) => x.directory!.roleAssignments.push({ id: "ra-grab", principalId: "user-riley", roleDefinitionId: roleByName("Owner").id, scope: `/subscriptions/${SUB_B}` }));
    expect(authorizationErrors(t, grab, "user-riley")[0]).toContain("roleAssignments/write");
  });
});
