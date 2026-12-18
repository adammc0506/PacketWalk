import { describe, expect, it } from "vitest";
import { checkPipeline, commitFiles, defaultDevOpsProject, parsePipeline, parseScriptCommands, parseYaml, pipelineYaml, stageOrder, yamlToJs, YamlError, PIPELINE_FILE } from "../src/index";
import { hubAndSpoke } from "./fixtures";

describe("YAML subset", () => {
  it("reads mappings, sequences, flow values, quotes, comments and block scalars", () => {
    const doc = `# comment
trigger:
  branches:
    include: [main, 'release/*']
pool: { vmImage: ubuntu-latest }
steps:
- script: 'echo a # not a comment'   # a comment
  displayName: 'It''s quoted'
- bash: |
    line one
    line two
  env:
    A: "x\\ny"
- task: AzureCLI@2
  inputs:
    folded: >-
      one
      two
`;
    expect(yamlToJs(parseYaml(doc))).toEqual({
      trigger: { branches: { include: ["main", "release/*"] } },
      pool: { vmImage: "ubuntu-latest" },
      steps: [
        { script: "echo a # not a comment", displayName: "It's quoted" },
        { bash: "line one\nline two\n", env: { A: "x\ny" } },
        { task: "AzureCLI@2", inputs: { folded: "one two" } },
      ],
    });
  });

  it("allows sequences indented under their key and empty values", () => {
    expect(yamlToJs(parseYaml("jobs:\n  - job: A\n    steps:\n      - script: x\nvariables:\n"))).toEqual({ jobs: [{ job: "A", steps: [{ script: "x" }] }], variables: "" });
  });

  it("refuses tabs, duplicate keys and aliases with line numbers", () => {
    const fail = (s: string) => { try { parseYaml(s); } catch (e) { return e as YamlError; } return undefined; };
    expect(fail("a: 1\n\tb: 2")?.line).toBe(2);
    expect(fail("a: 1\nb: 2\na: 3")?.message).toMatch(/Duplicate key 'a'/);
    expect(fail("a: *ref")?.message).toMatch(/Anchors/);
    expect(fail("a: 1\n   b: 2")?.message).toMatch(/indentation/);
  });
});

describe("pipeline schema", () => {
  it("parses the generated Bicep pipeline into two stages with an environment", () => {
    const r = parsePipeline(pipelineYaml("bicep"));
    expect(r.errors).toEqual([]);
    const p = r.pipeline!;
    expect(p.trigger).toEqual(["main"]);
    expect(p.pool).toBe("ubuntu-latest");
    expect(p.stages.map((s) => [s.name, s.dependsOn])).toEqual([["Validate", []], ["Deploy", ["Validate"]]]);
    const deploy = p.stages[1].jobs[0];
    expect(deploy).toMatchObject({ name: "DeployNetwork", kind: "deployment", environment: "packetwalk-prod" });
    const cmds = deploy.steps[1].commands;
    expect(cmds[0]).toMatchObject({ kind: "az-deployment-group", action: "create", resourceGroup: "$(resourceGroup)", templateFile: "$(templateFile)", mode: "Incremental" });
    expect(p.stages[0].jobs[0].steps[1].commands.map((c) => c.kind)).toEqual(["az-bicep-build", "az-deployment-group"]);
    expect(deploy.steps[1].serviceConnection).toBe("$(serviceConnection)");
  });

  it("parses the generated Terraform pipeline", () => {
    const r = parsePipeline(pipelineYaml("terraform"));
    expect(r.errors).toEqual([]);
    const apply = r.pipeline!.stages[1].jobs[0].steps[1].commands;
    expect(apply.map((c) => (c.kind === "terraform" ? c.action : c.kind))).toEqual(["init", "plan", "apply"]);
    expect(apply[2]).toMatchObject({ autoApprove: true, planFile: "tfplan" });
    expect(apply[1]).toMatchObject({ planFile: "tfplan" });
  });

  it("puts jobs-only and steps-only pipelines in an implicit stage", () => {
    expect(parsePipeline("steps:\n- script: echo hi").pipeline!.stages[0]).toMatchObject({ implicit: true, jobs: [{ name: "Job", steps: [{ kind: "script", script: "echo hi" }] }] });
    expect(parsePipeline("jobs:\n- job: A\n  steps:\n  - bash: ls").pipeline!.stages[0].jobs[0].name).toBe("A");
  });

  it("applies Learn's rules: one shape, first property, names, deploy keyword, required inputs", () => {
    const errs = (s: string) => parsePipeline(s).errors.map((e) => e.message);
    expect(errs("stages: []\nsteps:\n- script: x")).toContain("'steps' can't be used together with 'stages'");
    expect(errs("trigger: none")).toContain("A pipeline needs 'stages', 'jobs' or 'steps'");
    expect(errs("foo: 1\nsteps:\n- script: x")).toContain("Unexpected value 'foo'");
    expect(errs("jobs:\n- displayName: A\n  job: A")).toContain("'job' is required as the first property");
    expect(errs("jobs:\n- job: 1build\n  steps: []")[0]).toMatch(/may not start with a number/);
    expect(errs("jobs:\n- deployment: deploy\n  environment: dev\n  strategy:\n    runOnce:\n      deploy:\n        steps: []")).toContain("The word deploy is a keyword and is unsupported as the deployment name.");
    expect(errs("steps:\n- task: AzureCLI@2\n  inputs:\n    scriptLocation: inlineScript")).toEqual(expect.arrayContaining(["Input required: azureSubscription", "Input required: scriptType", "Input required: inlineScript"]));
    expect(errs("steps:\n- task: AzureCLI@2\n  inputs:\n    azureSubscription: sc\n    scriptType: bash")).toContain("Input required: scriptPath");
  });

  it("checks the stage graph", () => {
    const errs = (s: string) => parsePipeline(s).errors.map((e) => e.message);
    expect(errs("stages:\n- stage: A\n- stage: A")).toContain("Stage A appears more than once. Stage names must be unique.");
    expect(errs("stages:\n- stage: A\n  dependsOn: B")).toEqual(expect.arrayContaining(["Stage A depends on unknown stage B."]));
    expect(errs("stages:\n- stage: A\n  dependsOn: B\n- stage: B\n  dependsOn: A")).toContain("Pipelines must contain at least one stage with no dependencies.");
    const ok = parsePipeline("stages:\n- stage: A\n- stage: B\n  dependsOn: []\n- stage: C\n  dependsOn: [A, B]").pipeline!;
    expect(ok.stages.map((s) => s.dependsOn)).toEqual([[], [], ["A", "B"]]);
    expect(stageOrder(ok.stages).map((s) => s.name)).toEqual(["A", "B", "C"]);
  });

  it("reports YAML errors with their line", () => {
    expect(parsePipeline("steps:\n- script: x\n\t- script: y").errors[0]).toMatchObject({ line: 3 });
  });

  it("reads az and terraform commands with continuations", () => {
    const c = parseScriptCommands("az deployment group create \\\n  -g rg-packetwalk \\\n  -f main.bicep --mode Complete\necho done", 10);
    expect(c[0]).toMatchObject({ kind: "az-deployment-group", resourceGroup: "rg-packetwalk", templateFile: "main.bicep", mode: "Complete", line: 10 });
    expect(c[1]).toMatchObject({ kind: "other", text: "echo done", line: 13 });
  });
});

describe("DevOps project", () => {
  it("seeds a repo with the template and a valid pipeline", () => {
    const p = defaultDevOpsProject(hubAndSpoke());
    expect(p.repo.files.map((f) => f.path)).toEqual(["README.md", PIPELINE_FILE, "main.bicep"]);
    const r = checkPipeline(p, p.pipelines[0]);
    expect(r.errors).toEqual([]);
    expect(r.resourceErrors).toEqual([]);
    const tf = defaultDevOpsProject(hubAndSpoke(), "terraform");
    expect(checkPipeline(tf, tf.pipelines[0]).resourceErrors).toEqual([]);
  });

  it("commits changes, skips empty commits and finds broken references", () => {
    const p = defaultDevOpsProject(hubAndSpoke());
    expect(commitFiles(p, { "main.bicep": p.repo.files[2].content }, "noop", "Lab Admin")).toBe(p);
    const yaml = p.repo.files[1].content.replace(/serviceConnection: sc-packetwalk/, "serviceConnection: sc-missing").replace("templateFile: main.bicep", "templateFile: network.bicep");
    const q = commitFiles(p, { [PIPELINE_FILE]: yaml }, "Rename things", "Nora");
    expect(q.repo.commits).toHaveLength(2);
    expect(q.repo.commits[0]).toMatchObject({ message: "Rename things", author: "Nora", changed: [PIPELINE_FILE] });
    expect(q.repo.commits[0].id).toMatch(/^[0-9a-f]{7}$/);
    const msgs = checkPipeline(q, q.pipelines[0]).resourceErrors.map((e) => e.message);
    expect(msgs.some((m) => m.includes("service connection sc-missing which could not be found"))).toBe(true);
    expect(msgs).toContain("network.bicep isn't in the repository");
    const gone = commitFiles(q, { [PIPELINE_FILE]: null }, "Delete pipeline", "Nora");
    expect(checkPipeline(gone, gone.pipelines[0]).errors[0].message).toMatch(/not found in repository/);
  });

  it("refuses a resource group that doesn't exist", () => {
    const p = defaultDevOpsProject(hubAndSpoke());
    const q = commitFiles(p, { [PIPELINE_FILE]: p.repo.files[1].content.replace("resourceGroup: rg-packetwalk", "resourceGroup: rg-other") }, "x", "y");
    expect(checkPipeline(q, q.pipelines[0]).resourceErrors.map((e) => e.message).join()).toMatch(/ResourceGroupNotFound.*rg-other/);
  });
});
