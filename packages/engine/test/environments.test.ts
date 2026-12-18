import { describe, expect, it } from "vitest";
import { checkPipeline, commitFiles, decideApproval, projectEnvironments, repoFile, runPipeline, withDevOpsProject, type ApprovalCheck, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

const admin = { id: "user-admin", displayName: "Lab Admin" };
const nora = { id: "user-nora", displayName: "Nora Network" };

function gated(approval: ApprovalCheck, format: "bicep" | "terraform" = "bicep"): Topology {
  const t = withDevOpsProject(hubAndSpoke(), format);
  return { ...t, devops: { ...t.devops!, environments: [{ id: "env-1", name: "packetwalk-prod", approval }] } };
}
const addSpace = (t: Topology, msg = "add space"): Topology => ({ ...t, devops: commitFiles(t.devops!, { "main.bicep": repoFile(t.devops!, "main.bicep")!.content.replace("'10.1.0.0/16'", "'10.1.0.0/16'\n        '10.11.0.0/16'") }, msg, "Lab Admin") });
const spaces = (t: Topology) => t.vnets.find((v) => v.name === "vnet-spoke1")!.addressSpaces;

describe("environments", () => {
  it("a new project has packetwalk-prod with no checks, so runs go straight through", () => {
    const t = withDevOpsProject(hubAndSpoke());
    expect(projectEnvironments(t.devops!).map((e) => [e.name, !!e.approval])).toEqual([["packetwalk-prod", false]]);
    expect(runPipeline(addSpace(t), "1", "Lab Admin").run.result).toBe("succeeded");
  });

  it("a run targeting a missing environment fails before it starts (Learn's error text)", () => {
    const t = withDevOpsProject(hubAndSpoke());
    const p = { ...t.devops!, environments: [] };
    expect(checkPipeline(p, p.pipelines[0]).resourceErrors[0].message).toBe("Job DeployNetwork: Environment packetwalk-prod could not be found. The environment does not exist or has not been authorized for use.");
    const r = runPipeline({ ...t, devops: p }, "1", "Lab Admin");
    expect(r.run.result).toBe("failed");
    expect(r.run.stages).toEqual([]);
    expect(r.run.errors[0]).toMatch(/Environment packetwalk-prod could not be found/);
  });
});

describe("approval checks", () => {
  it("pauses before the deployment stage, then deploys once approved", () => {
    let t = addSpace(gated({ approvers: ["user-admin"], allowSelfApproval: true, instructions: "Check the what-if" }));
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("waiting");
    expect(r.run.stages.map((s) => [s.name, s.result])).toEqual([["Validate", "succeeded"], ["Deploy", "waiting"]]);
    expect(r.run.approvals).toEqual([{ stage: "Deploy", environment: "packetwalk-prod", approvers: ["user-admin"], instructions: "Check the what-if", allowSelfApproval: true, status: "pending" }]);
    expect(spaces(r.topology)).toEqual(["10.1.0.0/16"]);
    // A commit while waiting doesn't change what the run deploys.
    t = { ...r.topology, devops: commitFiles(r.topology.devops!, { "README.md": "changed" }, "later", "Lab Admin") };
    const a = decideApproval(t, r.run.id, "packetwalk-prod", "approve", admin, "looks fine");
    expect(a.error).toBeUndefined();
    expect(a.run!.result).toBe("succeeded");
    expect(a.run!.stages.map((s) => [s.name, s.result])).toEqual([["Validate", "succeeded"], ["Deploy", "succeeded"]]);
    expect(a.run!.approvals![0]).toMatchObject({ status: "approved", by: "Lab Admin", comment: "looks fine" });
    expect(a.run!.snapshot).toBeUndefined();
    expect(a.run!.changed.modify).toBe(1);
    expect(spaces(a.topology)).toEqual(["10.1.0.0/16", "10.11.0.0/16"]);
    expect(a.topology.devops!.runs!.length).toBe(1);
    expect(a.topology.devops!.repo.commits[0].message).toBe("later");
  });

  it("a rejection fails the stage and deploys nothing", () => {
    const t = addSpace(gated({ approvers: ["user-admin"], allowSelfApproval: true }));
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    const a = decideApproval(r.topology, r.run.id, "packetwalk-prod", "reject", admin);
    expect(a.run!.result).toBe("failed");
    expect(a.run!.stages[1].result).toBe("failed");
    expect(a.run!.stages[1].jobs[0].steps.every((s) => s.result === "skipped")).toBe(true);
    expect(spaces(a.topology)).toEqual(["10.1.0.0/16"]);
    expect(decideApproval(a.topology, r.run.id, "packetwalk-prod", "approve", admin).error).toMatch(/isn't waiting/);
  });

  it("only approvers (directly or through a group) can decide, and self-approval can be turned off", () => {
    const t = addSpace(gated({ approvers: ["grp-network"], allowSelfApproval: false }));
    const r = runPipeline(t, "1", "Nora Network", "user-nora");
    expect(decideApproval(r.topology, r.run.id, "packetwalk-prod", "approve", admin).error).toBe("You aren't one of the approvers for this check.");
    expect(decideApproval(r.topology, r.run.id, "packetwalk-prod", "approve", nora).error).toMatch(/approve their own runs/);
    // Rejecting your own run is fine.
    expect(decideApproval(r.topology, r.run.id, "packetwalk-prod", "reject", nora).run!.result).toBe("failed");
    // Someone else in the group can approve it.
    const d = r.topology.directory!;
    const t2 = { ...r.topology, directory: { ...d, groups: d.groups.map((g) => (g.id === "grp-network" ? { ...g, members: [...g.members, "user-victor"] } : g)) } };
    expect(decideApproval(t2, r.run.id, "packetwalk-prod", "approve", { id: "user-victor", displayName: "Victor VM" }).run!.result).toBe("succeeded");
  });

  it("a stage that would be skipped never asks for approval", () => {
    let t = gated({ approvers: ["user-admin"], allowSelfApproval: true });
    t = { ...t, devops: commitFiles(t.devops!, { "main.bicep": "resource broken" }, "break it", "Lab Admin") };
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.result).toBe("failed");
    expect(r.run.stages.map((s) => s.result)).toEqual(["failed", "skipped"]);
    expect(r.run.approvals).toBeUndefined();
  });

  it("Terraform applies after approval", () => {
    const base = gated({ approvers: ["user-admin"], allowSelfApproval: true }, "terraform");
    const t = { ...base, devops: commitFiles(base.devops!, { "main.tf": repoFile(base.devops!, "main.tf")!.content.replace(`"10.1.0.0/16"`, `"10.1.0.0/16", "10.11.0.0/16"`) }, "space", "Lab Admin") };
    const r = runPipeline(t, "1", "Lab Admin", "user-admin");
    expect(r.run.stages.map((s) => s.result)).toEqual(["succeeded", "waiting"]);
    const a = decideApproval(r.topology, r.run.id, "packetwalk-prod", "approve", admin);
    expect(a.run!.result).toBe("succeeded");
    expect(spaces(a.topology)).toEqual(["10.1.0.0/16", "10.11.0.0/16"]);
  });
});
