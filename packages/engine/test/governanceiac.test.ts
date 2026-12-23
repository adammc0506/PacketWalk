import { describe, expect, it } from "vitest";
import {
  emptyTopology, mgScope, parseBicep, parseTerraform, parseNetworkText, RG_SCOPE, SUBSCRIPTION_ID, SUBSCRIPTION_SCOPE, TENANT_ID, toGovernanceBicep, toGovernanceTerraform,
  validate, type Topology,
} from "../src/index";

function governed(): Topology {
  const t = emptyTopology();
  t.governance = {
    managementGroups: [
      { id: "mg-corp", displayName: "Corp", parentId: "mg-landingzones" },
      { id: "mg-landingzones", displayName: "Landing zones" },
    ],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab", parentId: "mg-corp" }],
    policyAssignments: [
      { id: "allowed-locations", displayName: "Allowed locations", definitionId: "e56962a6-4747-49cd-b67b-bf8b01975c4c", scope: mgScope("mg-landingzones"), parameters: { listOfAllowedLocations: ["uksouth", "ukwest"] }, notScopes: [RG_SCOPE] },
      { id: "add-owner", displayName: "Add owner tag", definitionId: "4f9dc7db-30c1-420c-b61a-e1d640128d26", scope: mgScope("mg-corp"), parameters: { tagName: "owner", tagValue: "platform" }, enforcementMode: "DoNotEnforce" },
      { id: "root-nsg-audit", displayName: "Audit subnets without NSG", definitionId: "e71308d3-144b-4262-b144-efdc3cc90517", scope: mgScope(TENANT_ID), parameters: { effect: "Disabled" } },
      { id: "sub-require-env", displayName: "Require env", definitionId: "871b6d14-10aa-478d-b590-94f262ecfa99", scope: SUBSCRIPTION_SCOPE, parameters: { tagName: "env" } },
      { id: "rg-deny-nsg", displayName: "Subnets need an NSG", definitionId: "Deny-Subnet-Without-Nsg", scope: RG_SCOPE, parameters: { effect: "Audit" } },
    ],
  };
  return t;
}

describe("governance as Bicep", () => {
  const bicep = toGovernanceBicep(governed());

  it("writes a tenant-scope file: groups parent-first, subscription placement, management group assignments", () => {
    expect(bicep).toContain("targetScope = 'tenant'");
    expect(bicep.indexOf("name: 'mg-landingzones'")).toBeLessThan(bicep.indexOf("name: 'mg-corp'"));
    expect(bicep).toContain("details: {\n      parent: { id: mg_mg_landingzones.id }");
    expect(bicep).toContain(`resource sub_${SUBSCRIPTION_ID.replace(/-/g, "_")} 'Microsoft.Management/managementGroups/subscriptions@2023-04-01' = {\n  parent: mg_mg_corp\n  name: '${SUBSCRIPTION_ID}'`);
    expect(bicep).toContain("policyDefinitionId: '/providers/Microsoft.Authorization/policyDefinitions/e56962a6-4747-49cd-b67b-bf8b01975c4c'");
    expect(bicep).toContain("listOfAllowedLocations: { value: ['uksouth', 'ukwest'] }");
    // Modify needs a managed identity and a location.
    expect(bicep).toMatch(/name: 'add-owner'\n {2}scope: mg_mg_corp\n {2}location: 'uksouth'\n {2}identity: \{ type: 'SystemAssigned' \}/);
    expect(bicep).toContain("enforcementMode: 'DoNotEnforce'");
    // The root group is referenced as an existing resource.
    expect(bicep).toContain(`resource mg_${TENANT_ID.replace(/-/g, "_")} 'Microsoft.Management/managementGroups@2023-04-01' existing`);
    // Subscription and resource group assignments are CLI commands.
    expect(bicep).toContain(`// az policy assignment create --name "sub-require-env" --display-name "Require env" --scope "${SUBSCRIPTION_SCOPE}"`);
    expect(bicep).toContain(`--params '{"effect":{"value":"Audit"}}'`);
  });

  it("reads back groups, placement and management group assignments", () => {
    const r = parseBicep(bicep);
    expect(r.errors).toEqual([]);
    const g = r.topology.governance!;
    expect(g.managementGroups).toEqual([{ id: "mg-landingzones", displayName: "Landing zones" }, { id: "mg-corp", displayName: "Corp", parentId: "mg-landingzones" }]);
    expect(g.subscriptions!.find((s) => s.id === SUBSCRIPTION_ID)!.parentId).toBe("mg-corp");
    const orig = governed().governance!.policyAssignments!;
    expect(g.policyAssignments).toEqual(orig.slice(0, 3));
    expect(validate(r.topology).filter((i) => i.severity === "error")).toEqual([]);
    expect(parseNetworkText(bicep).format).toBe("bicep");
  });

  it("says when there's nothing to export", () => {
    expect(toGovernanceBicep(emptyTopology())).toContain("No management groups or policy assignments yet");
  });
});

describe("governance as Terraform", () => {
  const tf = toGovernanceTerraform(governed());

  it("writes azurerm_management_group and policy assignments at every scope", () => {
    expect(tf).toContain('parent_management_group_id = azurerm_management_group.mg_mg_landingzones.id');
    expect(tf).toContain(`subscription_ids           = ["${SUBSCRIPTION_ID}"]`);
    expect(tf).toContain('resource "azurerm_management_group_policy_assignment" "pa_allowed_locations"');
    expect(tf).toContain(`management_group_id  = "/providers/Microsoft.Management/managementGroups/${TENANT_ID}"`);
    expect(tf).toContain(`resource "azurerm_subscription_policy_assignment" "pa_sub_require_env" {\n  name                 = "sub-require-env"\n  subscription_id      = "${SUBSCRIPTION_SCOPE}"`);
    expect(tf).toContain(`resource_group_id    = "${RG_SCOPE}"`);
    expect(tf).toContain("enforce              = false");
    expect(tf).toContain('    listOfAllowedLocations = { value = ["uksouth", "ukwest"] }');
    expect(tf).toMatch(/identity \{\n {4}type = "SystemAssigned"/);
  });

  it("reads everything back", () => {
    const r = parseTerraform(tf);
    expect(r.errors).toEqual([]);
    const g = r.topology.governance!;
    expect(g.managementGroups.map((m) => m.id).sort()).toEqual(["mg-corp", "mg-landingzones"]);
    expect(g.subscriptions!.find((s) => s.id === SUBSCRIPTION_ID)!.parentId).toBe("mg-corp");
    expect(g.policyAssignments).toEqual(governed().governance!.policyAssignments);
    expect(r.notes.filter((n) => n.includes("isn't simulated"))).toEqual([]);
  });

  it("refuses definitions PacketWalk doesn't simulate", () => {
    const r = parseTerraform(`resource "azurerm_subscription_policy_assignment" "x" {
  name                 = "x"
  subscription_id      = "${SUBSCRIPTION_SCOPE}"
  policy_definition_id = "/providers/Microsoft.Authorization/policyDefinitions/00000000-1111-2222-3333-444444444444"
}`);
    expect(r.errors[0].message).toMatch(/isn't simulated/);
  });
});
