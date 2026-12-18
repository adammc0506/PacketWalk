import { describe, expect, it } from "vitest";
import { armIds, deployTemplate, formatWhatIf, parseBicep, parseTerraform, terraformPlan, toBicep, toTerraform, formatTerraformPlan } from "../src/index";
import { hubAndSpoke, rich } from "./fixtures";

const notSame = (cs: { change: string }[]) => cs.filter((c) => c.change !== "NoChange");

describe("what-if round trip", () => {
  it("a template exported from the network changes nothing (Bicep)", () => {
    const t = rich();
    const r = deployTemplate(t, parseBicep(toBicep(t)).topology);
    expect(r.errors).toEqual([]);
    expect(notSame(r.changes)).toEqual([]);
  });
  it("a template exported from the network changes nothing (Terraform)", () => {
    const t = rich();
    const r = deployTemplate(t, parseTerraform(toTerraform(t)).topology);
    expect(r.errors).toEqual([]);
    expect(notSame(r.changes)).toEqual([]);
  });
  it("prints what-if and plan output", () => {
    const t = hubAndSpoke();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.vnets[0].addressSpaces.push("10.9.0.0/16");
    const r = deployTemplate(t, tpl);
    const w = formatWhatIf(r.changes).join("\n");
    expect(w).toContain(`~ Microsoft.Network/virtualNetworks/vnet-hub\n      ~ properties.addressSpace.addressPrefixes: ["10.0.0.0/16"] => ["10.0.0.0/16","10.9.0.0/16"]`);
    expect(w).toMatch(/Resource changes: 1 to modify, 12 no change\./);
    const p = formatTerraformPlan(terraformPlan(t, tpl, armIds(t))).join("\n");
    expect(p).toContain(`# azurerm_virtual_network.vnet-hub will be updated in-place`);
    expect(p).toContain("Plan: 0 to add, 1 to change, 0 to destroy.");
  });
});

import { commitFiles, defaultDevOpsProject, repoFile, runPipeline, PIPELINE_FILE, type Topology } from "../src/index";

function withProject(t: Topology, format: "bicep" | "terraform" = "bicep"): Topology {
  return { ...t, devops: defaultDevOpsProject(t, format) };
}
const edit = (t: Topology, path: string, fn: (s: string) => string, msg = "edit"): Topology => ({ ...t, devops: commitFiles(t.devops!, { [path]: fn(repoFile(t.devops!, path)!.content) }, msg, "Lab Admin") });
const logOf = (r: ReturnType<typeof runPipeline>) => r.run.stages.flatMap((s) => s.jobs.flatMap((j) => j.steps.flatMap((x) => x.log))).join("\n");

describe("pipeline runs (Bicep)", () => {
  it("runs what-if then deploy; nothing changes for an unchanged repo", () => {
    const t = withProject(rich());
    const r = runPipeline(t, "1", "Lab Admin");
    expect(r.run.result).toBe("succeeded");
    expect(r.run.stages.map((s) => [s.name, s.result])).toEqual([["Validate", "succeeded"], ["Deploy", "succeeded"]]);
    expect(logOf(r)).toMatch(/Resource changes: \d+ no change\./);
    expect(r.run.changed).toEqual({ create: 0, modify: 0, delete: 0 });
    expect(r.topology.vnets).toEqual(t.vnets);
    expect(r.topology.devops!.runs![0].id).toBe(1);
    expect(runPipeline(r.topology, "1", "x").run.id).toBe(2);
  });

  it("deploys a committed change and keeps portal-only resources in incremental mode", () => {
    let t = withProject(hubAndSpoke());
    t = { ...t, vnets: [...t.vnets, { id: "extra", name: "vnet-extra", addressSpaces: ["10.50.0.0/16"], subnets: [] }] };
    t = edit(t, "main.bicep", (s) => s.replace("'10.1.0.0/16'", "'10.1.0.0/16'\n        '10.11.0.0/16'"));
    const r = runPipeline(t, "1", "Lab Admin");
    const log = logOf(r);
    expect(log).toMatch(/~ Microsoft.Network\/virtualNetworks\/vnet-spoke1/);
    expect(log).toMatch(/\* Microsoft.Network\/virtualNetworks\/vnet-extra/);
    expect(r.run.result).toBe("succeeded");
    expect(r.topology.vnets.find((v) => v.name === "vnet-spoke1")!.addressSpaces).toEqual(["10.1.0.0/16", "10.11.0.0/16"]);
    expect(r.topology.vnets.some((v) => v.name === "vnet-extra")).toBe(true);
    // Guest settings survive the redeploy.
    expect(r.topology.vms.find((v) => v.name === "web01")!.listeners).toEqual([{ protocol: "Tcp", port: 80 }]);
  });

  it("complete mode deletes what the template doesn't have", () => {
    let t = withProject(hubAndSpoke());
    t = { ...t, vnets: [...t.vnets, { id: "extra", name: "vnet-extra", addressSpaces: ["10.50.0.0/16"], subnets: [] }] };
    t = edit(t, PIPELINE_FILE, (s) => s.replace(/--mode Incremental/g, "--mode Complete"));
    const r = runPipeline(t, "1", "Lab Admin");
    expect(logOf(r)).toMatch(/- Microsoft.Network\/virtualNetworks\/vnet-extra/);
    expect(r.run.result).toBe("succeeded");
    expect(r.topology.vnets.some((v) => v.name === "vnet-extra")).toBe(false);
    expect(r.run.changed.delete).toBe(1);
  });

  it("refuses to drop a portal-made subnet that has a VM in it (inline subnets are reapplied)", () => {
    let t = withProject(hubAndSpoke());
    // Drift: a subnet and a VM added in the portal after the repo was written.
    t = { ...t, vnets: t.vnets.map((v) => (v.name === "vnet-spoke2" ? { ...v, subnets: [...v.subnets, { id: "s2-new", name: "snet-new", prefix: "10.2.2.0/24" }] } : v)) };
    t = { ...t, vms: [...t.vms, { id: "new", name: "vm-new", subnetId: "s2-new", privateIp: "10.2.2.4" }] };
    const r = runPipeline(t, "1", "Lab Admin");
    expect(r.run.result).toBe("failed");
    expect(r.run.stages.map((s) => s.result)).toEqual(["failed", "skipped"]);
    expect(logOf(r)).toMatch(/InUseSubnetCannotBeDeleted.*Subnet snet-new is in use by .*vm-new-nic/);
    expect(r.topology.vnets).toEqual(t.vnets);
  });

  it("az outside AzureCLI@2 isn't signed in; bad YAML stops the run before it starts", () => {
    let t = withProject(hubAndSpoke());
    t = edit(t, PIPELINE_FILE, () => "steps:\n- script: az deployment group create -g rg-packetwalk -f main.bicep\n");
    let r = runPipeline(t, "1", "x");
    expect(logOf(r)).toMatch(/Please run 'az login'/);
    expect(r.run.result).toBe("failed");
    t = edit(t, PIPELINE_FILE, () => "stages:\n- stage: A\n  bogus: 1\n");
    r = runPipeline(t, "1", "x");
    expect(r.run.stages).toEqual([]);
    expect(r.run.errors[0]).toMatch(/Line: 3.*Unexpected value 'bogus'/);
  });
});

describe("pipeline runs (Terraform)", () => {
  it("plans no changes and applies for an unchanged repo", () => {
    const t = withProject(rich(), "terraform");
    const r = runPipeline(t, "1", "Lab Admin");
    expect(logOf(r)).toMatch(/No changes\. Your infrastructure matches the configuration\./);
    expect(r.run.result).toBe("succeeded");
    expect(logOf(r)).toMatch(/Apply complete! Resources: 0 added, 0 changed, 0 destroyed\./);
  });

  it("refuses to create a resource that exists outside its state, and destroys what leaves the config", () => {
    let t = withProject(hubAndSpoke(), "terraform");
    // A VNet made in the portal, then written into main.tf: Terraform doesn't manage it yet.
    t = { ...t, vnets: [...t.vnets, { id: "extra", name: "vnet-extra", addressSpaces: ["10.50.0.0/16"], subnets: [] }] };
    const { toTerraform: tf } = { toTerraform };
    t = edit(t, "main.tf", () => tf(t));
    let r = runPipeline(t, "1", "Lab Admin");
    expect(logOf(r)).toMatch(/A resource with the ID ".*virtualNetworks\/vnet-extra" already exists - to be managed via Terraform/);
    expect(r.run.result).toBe("failed");
    // Take spoke 2's VM out of the config: it's destroyed.
    let u = withProject(hubAndSpoke(), "terraform");
    const noApp = { ...u, vms: u.vms.filter((v) => v.name !== "app02") };
    u = edit(u, "main.tf", () => toTerraform(noApp));
    r = runPipeline(u, "1", "Lab Admin");
    expect(r.run.result).toBe("succeeded");
    expect(logOf(r)).toMatch(/Plan: 0 to add, 0 to change, 2 to destroy\./);
    expect(r.topology.vms.some((v) => v.name === "app02")).toBe(false);
    expect(r.topology.devops!.tfState!.some((id) => id.includes("app02"))).toBe(false);
  });
});
