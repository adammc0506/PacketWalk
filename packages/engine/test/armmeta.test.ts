import { describe, expect, it } from "vitest";
import {
  commitFiles, defaultDirectory, deployTemplate, formatWhatIf, parseBicep, parseTerraform, repoFile, RG_SCOPE, runPipeline, SUBSCRIPTION_ID,
  toBicep, toTerraform, withDevOpsProject, type PolicyAssignment, type Topology,
} from "../src/index";
import { hubAndSpoke } from "./fixtures";

/** hub-and-spoke with tags on the hub VNet and a VM in another region. */
function tagged(): Topology {
  const t = hubAndSpoke();
  t.vnets[0].tags = { env: "lab", "cost centre": "net-01" };
  t.vms[0].location = "westeurope";
  t.vms[0].tags = { owner: "nora" };
  return t;
}

describe("tags and regions in exported templates", () => {
  it("Bicep writes them and reads them back", () => {
    const t = tagged();
    const bicep = toBicep(t);
    expect(bicep).toContain("  tags: {\n    env: 'lab'\n    'cost centre': 'net-01'\n  }");
    expect(bicep).toMatch(new RegExp(`name: '${t.vms[0].name}'\\n  location: 'westeurope'\\n  tags: \\{\\n    owner: 'nora'`));
    // The VM's NIC is created with it, so it carries the same region and tags.
    expect(bicep).toMatch(new RegExp(`name: '${t.vms[0].name}-nic'\\n  location: 'westeurope'`));
    // Untagged lab-region resources keep the file's location parameter.
    expect(bicep).toContain(`name: '${t.vnets[1].name}'\n  location: location\n`);
    const back = parseBicep(bicep);
    expect(back.errors).toEqual([]);
    expect(back.topology.vnets.find((v) => v.name === t.vnets[0].name)!.tags).toEqual({ env: "lab", "cost centre": "net-01" });
    const vm = back.topology.vms.find((v) => v.name === t.vms[0].name)!;
    expect(vm.location).toBe("westeurope");
    expect(vm.tags).toEqual({ owner: "nora" });
    expect(back.topology.vnets.find((v) => v.name === t.vnets[1].name)!.location).toBeUndefined();
  });

  it("Terraform writes them and reads them back", () => {
    const t = tagged();
    const tf = toTerraform(t);
    expect(tf).toMatch(/ {2}tags {16}= \{\n {4}"env" = "lab"\n {4}"cost centre" = "net-01"\n {2}\}/);
    expect(tf).toContain('location              = "westeurope"');
    const back = parseTerraform(tf);
    expect(back.errors).toEqual([]);
    expect(back.topology.vnets.find((v) => v.name === t.vnets[0].name)!.tags).toEqual({ env: "lab", "cost centre": "net-01" });
    expect(back.topology.vms.find((v) => v.name === t.vms[0].name)!.location).toBe("westeurope");
  });

  it("hand-written literal regions are normalised; non-literal tags are notes", () => {
    const r = parseBicep(`param team string
resource v 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-x'
  location: 'UK West'
  tags: { team: team, env: 'dev' }
  properties: { addressSpace: { addressPrefixes: ['10.9.0.0/16'] } }
}`);
    expect(r.errors).toEqual([]);
    expect(r.topology.vnets[0].location).toBe("ukwest");
    expect(r.topology.vnets[0].tags).toEqual({ env: "dev" });
    expect(r.notes.some((n) => n.includes("tag team isn't a plain string"))).toBe(true);
  });
});

describe("tags and regions in deployments", () => {
  it("what-if shows a tag change as Modify and the deployment applies it", () => {
    const t = hubAndSpoke();
    const tpl = structuredClone(t);
    tpl.vnets[0].tags = { env: "prod" };
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    const ch = r.changes.find((c) => c.name === t.vnets[0].name)!;
    expect(ch.change).toBe("Modify");
    expect(ch.props).toContainEqual(expect.objectContaining({ path: "tags.env", kind: "add", after: "prod" }));
    expect(formatWhatIf(r.changes).join("\n")).toContain("tags.env");
    expect(r.after.vnets[0].tags).toEqual({ env: "prod" });
    // Redeploying without tags removes them (all properties are reapplied).
    const back = deployTemplate(r.after, t);
    expect(back.after.vnets[0].tags).toBeUndefined();
  });

  it("refuses to move a resource to another region (InvalidResourceLocation)", () => {
    const t = hubAndSpoke();
    const tpl = structuredClone(t);
    tpl.vnets[1].location = "westeurope";
    const r = deployTemplate(t, tpl);
    expect(r.errors[0]).toBe(`InvalidResourceLocation: The resource '${t.vnets[1].name}' already exists in location 'uksouth' in resource group 'rg-packetwalk'. A resource with the same name cannot be created in location 'westeurope'. Please select a new resource name.`);
    expect(r.after).toBe(t);
  });
});

const logOf = (r: ReturnType<typeof runPipeline>) => r.run.stages.flatMap((s) => s.jobs.flatMap((j) => j.steps.flatMap((x) => x.log))).join("\n");

function governed(assignments: PolicyAssignment[], format: "bicep" | "terraform"): Topology {
  const t = hubAndSpoke();
  t.directory = defaultDirectory();
  t.governance = { managementGroups: [], subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab" }], policyAssignments: assignments };
  return withDevOpsProject(t, format);
}
const requireTag: PolicyAssignment = { id: "require-env", displayName: "Require env tag", definitionId: "871b6d14-10aa-478d-b590-94f262ecfa99", scope: RG_SCOPE, parameters: { tagName: "env" } };
const addTag: PolicyAssignment = { id: "add-owner", displayName: "Add owner tag", definitionId: "4f9dc7db-30c1-420c-b61a-e1d640128d26", scope: RG_SCOPE, parameters: { tagName: "owner", tagValue: "platform" } };
const newVnetTf = (tags: string) => `\nresource "azurerm_virtual_network" "extra" {\n  name                = "vnet-extra"\n  resource_group_name = azurerm_resource_group.lab.name\n  location            = azurerm_resource_group.lab.location\n  address_space       = ["10.50.0.0/16"]\n${tags}}\n`;

describe("Azure Policy on Terraform apply", () => {
  it("refuses a create a Deny policy matches, with the provider's 403", () => {
    let t = governed([requireTag], "terraform");
    t = { ...t, devops: commitFiles(t.devops!, { "main.tf": repoFile(t.devops!, "main.tf")!.content + newVnetTf("") }, "add vnet", "Lab Admin") };
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("failed");
    expect(logOf(r)).toMatch(/Error: unexpected status 403 \(403 Forbidden\) with error: RequestDisallowedByPolicy: Resource 'vnet-extra' was disallowed by policy/);
    expect(r.run.denied).toContain("RequestDisallowedByPolicy:require-env");
    expect(r.topology.vnets.some((v) => v.name === "vnet-extra")).toBe(false);
    // With the tag in the configuration the same apply succeeds.
    let u = governed([requireTag], "terraform");
    u = { ...u, devops: commitFiles(u.devops!, { "main.tf": repoFile(u.devops!, "main.tf")!.content + newVnetTf('  tags = { env = "dev" }\n') }, "add vnet", "Lab Admin") };
    const ok = runPipeline(u, "1", "Lab Admin", "user-admin");
    expect(ok.run.result).toBe("succeeded");
    expect(ok.topology.vnets.find((v) => v.name === "vnet-extra")!.tags).toEqual({ env: "dev" });
  });

  it("Modify adds its tag on apply (and on a Bicep deployment)", () => {
    let t = governed([addTag], "terraform");
    t = { ...t, devops: commitFiles(t.devops!, { "main.tf": repoFile(t.devops!, "main.tf")!.content + newVnetTf("") }, "add vnet", "Lab Admin") };
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("succeeded");
    expect(logOf(r)).toContain("Azure Policy (Modify) added a tag: vnet-extra: owner=platform");
    expect(r.topology.vnets.find((v) => v.name === "vnet-extra")!.tags).toEqual({ owner: "platform" });
    const b = governed([addTag], "bicep");
    const rb = runPipeline(b, "1", "Lab Admin", "user-admin");
    expect(rb.run.result).toBe("succeeded");
    expect(rb.topology.vnets.every((v) => v.tags?.owner === "platform")).toBe(true);
  });
});
