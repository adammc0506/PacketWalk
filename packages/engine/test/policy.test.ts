import { describe, expect, it } from "vitest";
import {
  assignmentCompliance, authorizationErrors, defaultDirectory, evaluateRequest, mgScope, policyResources, requestedResources, RG_SCOPE, roleByName,
  runPipeline, scopeCompliance, SUBSCRIPTION_ID, SUBSCRIPTION_SCOPE, TENANT_ID, validate, withDevOpsProject, type PolicyAssignment, type Topology,
} from "../src/index";
import { hubAndSpoke } from "./fixtures";

const vnetId = (name: string) => `${RG_SCOPE}/providers/Microsoft.Network/virtualNetworks/${name}`;

function lab(assignments: PolicyAssignment[]): Topology {
  const t = hubAndSpoke();
  t.directory = defaultDirectory();
  t.governance = {
    managementGroups: [{ id: "mg-landingzones", displayName: "Landing zones" }, { id: "mg-corp", displayName: "Corp", parentId: "mg-landingzones" }],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab", parentId: "mg-corp" }],
    policyAssignments: assignments,
  };
  return t;
}
const nsgDeny = (extra: Partial<PolicyAssignment> = {}): PolicyAssignment => ({ id: "deny-subnet-nsg", displayName: "Subnets must have an NSG", definitionId: "Deny-Subnet-Without-Nsg", scope: mgScope("mg-landingzones"), parameters: {}, ...extra });
const edit = (t: Topology, fn: (x: Topology) => void) => { const x = structuredClone(t); fn(x); return x; };
const addSubnet = (x: Topology, nsgId?: string) => x.vnets[1].subnets.push({ id: "s1-new", name: "snet-new", prefix: "10.1.9.0/24", nsgId });

describe("Azure Policy requests", () => {
  it("denies a new subnet without an NSG, inherited from a management group, with ARM's error", () => {
    const t = lab([nsgDeny()]);
    const r = evaluateRequest(t, edit(t, (x) => addSubnet(x)));
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^RequestDisallowedByPolicy: Resource 'snet-new' was disallowed by policy\. Policy identifiers: /);
    expect(r.errors[0]).toContain(`"id":"${mgScope("mg-landingzones")}/providers/Microsoft.Authorization/policyAssignments/deny-subnet-nsg"`);
    expect(r.errors[0]).toContain(`policyDefinitions/Deny-Subnet-Without-Nsg`);
    expect(r.deniedBy).toEqual(["deny-subnet-nsg"]);
  });

  it("lets the subnet in with an NSG, and doesn't re-evaluate untouched non-compliant resources", () => {
    const t = lab([nsgDeny()]);
    t.nsgs.push({ id: "n1", name: "nsg-new", rules: [] });
    expect(evaluateRequest(t, edit(t, (x) => addSubnet(x, "n1"))).errors).toEqual([]);
    // Existing subnets have no NSG, but a VM edit doesn't PUT them.
    expect(evaluateRequest(t, edit(t, (x) => { x.vms[0].os = "Windows"; })).errors).toEqual([]);
  });

  it("excludes the default special subnets, and respects notScopes and DoNotEnforce", () => {
    const t = lab([nsgDeny()]);
    expect(evaluateRequest(t, edit(t, (x) => x.vnets[0].subnets.push({ id: "gw", name: "GatewaySubnet", prefix: "10.0.255.0/27" }))).errors).toEqual([]);
    const excluded = lab([nsgDeny({ notScopes: [vnetId("vnet-spoke1")] })]);
    expect(evaluateRequest(excluded, edit(excluded, (x) => addSubnet(x))).errors).toEqual([]);
    const audit = lab([nsgDeny({ enforcementMode: "DoNotEnforce" })]);
    expect(evaluateRequest(audit, edit(audit, (x) => addSubnet(x))).errors).toEqual([]);
  });

  it("denies a new VNet whose subnets lack NSGs (the VNet PUT carries its subnets)", () => {
    const t = lab([nsgDeny()]);
    const r = evaluateRequest(t, edit(t, (x) => x.vnets.push({ id: "v4", name: "vnet-4", addressSpaces: ["10.4.0.0/16"], subnets: [{ id: "v4s", name: "snet-default", prefix: "10.4.1.0/24" }] })));
    expect(r.errors[0]).toContain("Resource 'vnet-4'");
  });

  it("Audit lets the request through and reports it", () => {
    const t = lab([nsgDeny({ parameters: { effect: "Audit" } })]);
    const r = evaluateRequest(t, edit(t, (x) => addSubnet(x)));
    expect(r.errors).toEqual([]);
    expect(r.audits[0]).toMatch(/snet-new: Subnets must have an NSG/);
  });

  it("Modify adds the tag before Deny is checked, so 'add' + 'require' passes", () => {
    const require: PolicyAssignment = { id: "req-cc", displayName: "Require costCenter", definitionId: "871b6d14-10aa-478d-b590-94f262ecfa99", scope: SUBSCRIPTION_SCOPE, parameters: { tagName: "costCenter" } };
    const add: PolicyAssignment = { id: "add-cc", displayName: "Add costCenter", definitionId: "4f9dc7db-30c1-420c-b61a-e1d640128d26", scope: SUBSCRIPTION_SCOPE, parameters: { tagName: "costCenter", tagValue: "1234" } };
    const newVm = (x: Topology) => x.vms.push({ id: "vm9", name: "vm09", subnetId: "s1-app" });
    const onlyRequire = lab([require]);
    expect(evaluateRequest(onlyRequire, edit(onlyRequire, newVm)).errors.map((e) => /Resource '([^']+)'/.exec(e)![1])).toEqual(["vm09", "vm09-nic"]);
    const both = lab([require, add]);
    const r = evaluateRequest(both, edit(both, newVm));
    expect(r.errors).toEqual([]);
    expect(r.topology.vms.find((v) => v.id === "vm9")!.tags).toEqual({ costCenter: "1234" });
    // Tags are case-insensitive names; an existing tag isn't overwritten.
    const tagged = evaluateRequest(both, edit(both, (x) => { newVm(x); x.vms[3].tags = { COSTCENTER: "9" }; }));
    expect(tagged.topology.vms[3].tags).toEqual({ COSTCENTER: "9" });
  });

  it("Allowed locations: a VNet in another region is denied; Front Door ('global') isn't", () => {
    const t = lab([{ id: "locs", displayName: "UK only", definitionId: "e56962a6-4747-49cd-b67b-bf8b01975c4c", scope: mgScope(TENANT_ID), parameters: { listOfAllowedLocations: ["uksouth", "ukwest"] } }]);
    expect(evaluateRequest(t, edit(t, (x) => x.vnets.push({ id: "v4", name: "vnet-us", location: "eastus", addressSpaces: ["10.4.0.0/16"], subnets: [] }))).errors[0]).toContain("Resource 'vnet-us'");
    expect(evaluateRequest(t, edit(t, (x) => x.vnets.push({ id: "v4", name: "vnet-uk", addressSpaces: ["10.4.0.0/16"], subnets: [] }))).errors).toEqual([]);
    expect(evaluateRequest(t, edit(t, (x) => { x.frontDoors = [{ id: "fd", name: "afd-x", sku: "Standard_AzureFrontDoor", endpoints: [], originGroups: [], routes: [] }]; })).errors).toEqual([]);
  });

  it("Not allowed resource types blocks the public IP an Azure Firewall needs", () => {
    const t = lab([{ id: "deny-pip", displayName: "Deny public IPs", definitionId: "6c112d4e-5bc7-47ae-a041-ea2d9dccd749", scope: mgScope("mg-corp"), parameters: { listOfResourceTypesNotAllowed: ["Microsoft.Network/publicIPAddresses"] } }]);
    const after = edit(t, (x) => {
      x.vnets[0].subnets.push({ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.2.0/26" });
      x.firewallPolicies = [{ id: "pol", name: "afwp", ruleCollectionGroups: [] } as never];
      x.firewalls = [{ id: "fw", name: "afw-hub", subnetId: "afw", policyId: "pol", privateIp: "10.0.2.4", publicIp: "203.0.113.20" } as never];
    });
    expect(requestedResources(t, after).map((r) => r.name)).toContain("afw-hub-pip");
    expect(evaluateRequest(t, after).errors[0]).toContain("Resource 'afw-hub-pip'");
  });

  it("denies peering to a VNet that isn't approved", () => {
    const t = lab([{ id: "hub-only", displayName: "Peer to the hub only", definitionId: "Deny-VNET-Peering-To-Non-Approved-VNETs", scope: SUBSCRIPTION_SCOPE, parameters: { allowedVnets: [vnetId("vnet-hub")] } }]);
    const peerTo = (remote: string) => edit(t, (x) => x.peerings.push({ id: "p-new", name: "spoke2-to-x", localVnetId: "spoke2", remoteVnetId: remote }));
    expect(evaluateRequest(t, peerTo("spoke1")).errors[0]).toContain("Resource 'spoke2-to-x'");
    expect(evaluateRequest(t, peerTo("hub")).errors).toEqual([]);
  });
});

describe("compliance", () => {
  it("marks existing resources non-compliant without changing them", () => {
    const t = lab([{ id: "audit-nsg", displayName: "Subnets should have NSGs", definitionId: "e71308d3-144b-4262-b144-efdc3cc90517", scope: SUBSCRIPTION_SCOPE, parameters: {} }]);
    t.nsgs.push({ id: "n1", name: "nsg-app", rules: [] });
    t.vnets[1].subnets[0].nsgId = "n1";
    const rows = assignmentCompliance(t, t.governance!.policyAssignments![0]);
    expect(rows.map((r) => `${r.resource.name}:${r.state}`).sort()).toEqual(["snet-app:Compliant", "snet-app:Non-compliant", "snet-nva:Non-compliant"]);
    expect(scopeCompliance(t, RG_SCOPE)).toMatchObject({ nonCompliant: 2, total: 3 });
    expect(scopeCompliance(t, vnetId("vnet-spoke1")).nonCompliant).toBe(0);
  });

  it("lists public IPs and NICs as resources", () => {
    const names = policyResources(hubAndSpoke()).map((r) => r.name);
    expect(names).toContain("web01-nic");
    expect(names).toContain("hub-to-spoke1");
  });
});

describe("permissions and validation", () => {
  it("needs policyAssignments/write: Contributor can't assign, Resource Policy Contributor can", () => {
    const t = lab([]);
    t.directory!.roleAssignments.push({ id: "ra-rpc", principalId: "user-riley", roleDefinitionId: roleByName("Resource Policy Contributor").id, scope: SUBSCRIPTION_SCOPE });
    t.directory!.roleAssignments.push({ id: "ra-c", principalId: "user-victor", roleDefinitionId: roleByName("Contributor").id, scope: SUBSCRIPTION_SCOPE });
    const after = edit(t, (x) => x.governance!.policyAssignments!.push(nsgDeny({ scope: SUBSCRIPTION_SCOPE })));
    expect(authorizationErrors(t, after, "user-riley")).toEqual([]);
    expect(authorizationErrors(t, after, "user-victor")[0]).toContain("Microsoft.Authorization/policyAssignments/write");
  });

  it("validates parameters, effects and scopes", () => {
    const t = lab([
      { id: "a1", displayName: "Locs", definitionId: "e56962a6-4747-49cd-b67b-bf8b01975c4c", scope: SUBSCRIPTION_SCOPE, parameters: { listOfAllowedLocations: [] } },
      { id: "a2", displayName: "Tag", definitionId: "871b6d14-10aa-478d-b590-94f262ecfa99", scope: SUBSCRIPTION_SCOPE, parameters: { tagName: "x", effect: "Audit" } },
      { id: "a3", displayName: "Bad scope", definitionId: "Deny-Subnet-Without-Nsg", scope: mgScope("mg-nope"), parameters: {} },
    ]);
    const msgs = validate(t).filter((i) => i.severity === "error" && i.resource.startsWith("Policy assignment")).map((i) => i.message);
    expect(msgs).toEqual(expect.arrayContaining([
      "The parameter 'Allowed locations' is required.",
      expect.stringContaining("The effect 'Audit' isn't allowed"),
      expect.stringContaining("doesn't exist"),
    ]));
  });

  it("a pipeline deployment is refused with RequestDisallowedByPolicy", () => {
    const t = withDevOpsProject(lab([nsgDeny({ scope: SUBSCRIPTION_SCOPE })]));
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    const log = r.run.stages.flatMap((s) => s.jobs.flatMap((j) => j.steps.flatMap((x) => x.log))).join("\n");
    expect(r.run.result).toBe("failed");
    expect(log).toContain("The template deployment failed because of policy violation");
    expect(r.run.denied).toContain("RequestDisallowedByPolicy:deny-subnet-nsg");
  });
});

describe("compliance at a parent scope", () => {
  it("includes assignments made below the selected scope", () => {
    const t = lab([{ id: "rg-audit", displayName: "RG audit", definitionId: "e71308d3-144b-4262-b144-efdc3cc90517", scope: RG_SCOPE, parameters: {} }]);
    expect(scopeCompliance(t, mgScope(TENANT_ID)).byAssignment).toHaveLength(1);
    expect(scopeCompliance(t, mgScope(TENANT_ID)).nonCompliant).toBe(3);
  });
});
