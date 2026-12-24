import { describe, expect, it } from "vitest";
import {
  assignIps, assignmentCompliance, effectiveEffect, evaluateRequest, memberAssignments, mgScope, parseBicep, parseTerraform, policyAssignmentsOf,
  scopeCompliance, toGovernanceBicep, toGovernanceTerraform, validate, type PolicyAssignment, type Topology,
} from "../src/index";
// The web app's real template.
import { landingZoneTemplate, LZ_SUBS } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const sandbox = { subscriptionId: LZ_SUBS.sandbox, resourceGroup: "rg-sandbox" };
const sandboxAssignment = (t: Topology) => policyAssignmentsOf(t).find((a) => a.id === "Enforce-ALZ-Sandbox")!;

function request(before: Topology, fn: (d: Topology) => void) {
  const draft = structuredClone(before);
  fn(draft);
  const after = assignIps(draft);
  return { after, ...evaluateRequest(before, after) };
}

/** The landing zone starter with a VNet (subnet + NSG) in the sandbox subscription. */
function withSandboxVnet(): Topology {
  const t = landingZoneTemplate();
  const r = request(t, (d) => {
    d.nsgs.push({ id: "n-sbx", name: "nsg-sandbox", rules: [], ...sandbox });
    d.vnets.push({ id: "v-sbx", name: "vnet-sandbox", addressSpaces: ["10.90.0.0/16"], ...sandbox, subnets: [{ id: "s-sbx", name: "snet-test", prefix: "10.90.1.0/24", nsgId: "n-sbx" }] });
  });
  expect(r.errors).toEqual([]);
  return r.topology;
}

describe("initiative: Enforce-ALZ-Sandbox", () => {
  it("is assigned at the Sandbox management group and passes its parameters to both members", () => {
    const t = landingZoneTemplate();
    expect(errors(t)).toEqual([]);
    const a = sandboxAssignment(t);
    expect(a.scope).toBe(mgScope("sandbox"));
    const members = memberAssignments(a);
    expect(members.map((m) => m.referenceId)).toEqual(["SandboxNotAllowed", "SandboxDenyVnetPeering"]);
    // Initiative defaults: both effects Deny; the assignment sets the hybrid networking types.
    expect(members.map(effectiveEffect)).toEqual(["Deny", "Deny"]);
    expect(members[0].parameters.listOfResourceTypesNotAllowed).toContain("microsoft.network/virtualnetworkgateways");
    expect(scopeCompliance(t, mgScope("sandbox")).nonCompliant).toBe(0);
  });

  it("lets a sandbox VNet be built (the sandbox doesn't require NSGs)", () => {
    const t = landingZoneTemplate();
    const r = request(t, (d) => d.vnets.push({ id: "v-sbx", name: "vnet-sandbox", addressSpaces: ["10.90.0.0/16"], ...sandbox, subnets: [{ id: "s-sbx", name: "snet-test", prefix: "10.90.1.0/24" }] }));
    expect(r.errors).toEqual([]);
  });

  it("denies a VPN gateway in the sandbox through the SandboxNotAllowed member", () => {
    const t = withSandboxVnet();
    const r = request(t, (d) => {
      d.vnets.find((v) => v.id === "v-sbx")!.subnets.push({ id: "s-gw", name: "GatewaySubnet", prefix: "10.90.255.0/27" });
      (d.vpnGateways ??= []).push({ id: "vgw", name: "vgw-sandbox", vnetId: "v-sbx", sku: "VpnGw1AZ", publicIps: ["203.0.113.230"], ...sandbox });
    });
    expect(r.deniedBy).toEqual(["Enforce-ALZ-Sandbox"]);
    expect(r.errors[0]).toMatch(/RequestDisallowedByPolicy: Resource 'vgw-sandbox'/);
    expect(r.errors[0]).toContain('"policyDefinitionReferenceId":"SandboxNotAllowed"');
    expect(r.errors[0]).toContain("/policySetDefinitions/Enforce-ALZ-Sandbox");
  });

  it("denies peering a sandbox VNet with the hub in another subscription, allows one in the same subscription", () => {
    let t = withSandboxVnet();
    const cross = request(t, (d) => d.peerings.push({ id: "p1", name: "sandbox-to-hub", localVnetId: "v-sbx", remoteVnetId: "vnet-hub" }));
    expect(cross.deniedBy).toEqual(["Enforce-ALZ-Sandbox"]);
    expect(cross.errors[0]).toContain('"policyDefinitionReferenceId":"SandboxDenyVnetPeering"');
    // Same subscription is fine.
    t = request(t, (d) => d.vnets.push({ id: "v-sbx2", name: "vnet-sandbox2", addressSpaces: ["10.91.0.0/16"], ...sandbox, subnets: [{ id: "s-sbx2", name: "snet-b", prefix: "10.91.1.0/24" }] })).topology;
    const same = request(t, (d) => d.peerings.push({ id: "p2", name: "sbx-to-sbx2", localVnetId: "v-sbx", remoteVnetId: "v-sbx2" }));
    expect(same.errors).toEqual([]);
    // allowedVnets isn't an initiative parameter, so the hub can't be allowed through it: the effect can be relaxed instead.
    const audit = structuredClone(t);
    sandboxAssignment(audit).parameters.effectDenyVnetPeering = "Audit";
    const audited = request(audit, (d) => d.peerings.push({ id: "p1", name: "sandbox-to-hub", localVnetId: "v-sbx", remoteVnetId: "vnet-hub" }));
    expect(audited.errors).toEqual([]);
    expect(audited.audits[0]).toMatch(/sandbox-to-hub: Enforce ALZ Sandbox Guardrails \(SandboxDenyVnetPeering\): .*another subscription/);
  });

  it("reports existing resources that break any member as non-compliant", () => {
    const t = withSandboxVnet();
    // A cross-subscription peering that existed before the assignment (built with enforcement off).
    const before = structuredClone(t);
    sandboxAssignment(before).enforcementMode = "DoNotEnforce";
    const r = request(before, (d) => d.peerings.push({ id: "p1", name: "sandbox-to-hub", localVnetId: "v-sbx", remoteVnetId: "vnet-hub" }, { id: "p2", name: "hub-to-sandbox", localVnetId: "vnet-hub", remoteVnetId: "v-sbx" }));
    expect(r.errors).toEqual([]);
    const rows = assignmentCompliance(r.topology, sandboxAssignment(r.topology));
    const bad = rows.filter((x) => x.state === "Non-compliant");
    expect(bad.map((x) => x.resource.name)).toEqual(["sandbox-to-hub"]); // the hub's side is in Connectivity, out of scope
    expect(bad[0].reason).toMatch(/^SandboxDenyVnetPeering: /);
  });

  it("refuses an effect on the initiative and values outside allowedValues", () => {
    const t = structuredClone(landingZoneTemplate());
    sandboxAssignment(t).parameters.effect = "Audit";
    sandboxAssignment(t).parameters.effectNotAllowedResources = "Modify";
    const errs = errors(t).join("\n");
    expect(errs).toMatch(/is an initiative: it has no effect parameter/);
    expect(errs).toMatch(/'Modify' isn't allowed/);
  });

  it("disabling both members turns the assignment off", () => {
    const t = structuredClone(landingZoneTemplate());
    Object.assign(sandboxAssignment(t).parameters, { effectNotAllowedResources: "Disabled", effectDenyVnetPeering: "Disabled" });
    expect(effectiveEffect(sandboxAssignment(t))).toBe("Disabled");
    expect(assignmentCompliance(t, sandboxAssignment(t))).toEqual([]);
  });

  it("round-trips through governance Bicep and Terraform with the policySetDefinitions id", () => {
    const t = landingZoneTemplate();
    const want: PolicyAssignment = sandboxAssignment(t);
    const bicep = toGovernanceBicep(t);
    expect(bicep).toContain("/providers/Microsoft.Authorization/policySetDefinitions/Enforce-ALZ-Sandbox'");
    expect(bicep).toContain("custom initiative");
    const tf = toGovernanceTerraform(t);
    expect(tf).toContain('policy_definition_id = "/providers/Microsoft.Management/managementGroups/');
    for (const g of [parseBicep(bicep).topology.governance, parseTerraform(tf).topology.governance]) {
      const got = g!.policyAssignments!.find((a) => a.id === "Enforce-ALZ-Sandbox")!;
      expect(got.definitionId).toBe("Enforce-ALZ-Sandbox");
      expect(got.parameters).toEqual(want.parameters);
      expect(got.scope).toBe(want.scope);
    }
  });
});
