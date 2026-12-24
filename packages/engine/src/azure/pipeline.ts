// Azure Pipelines YAML, the subset PacketWalk's DevOps project uses: a pipeline of stages, jobs
// (ordinary and deployment jobs) and steps (script/bash/pwsh/powershell/checkout and tasks, with
// AzureCLI@2 understood in full). `parsePipeline` reads the file the way the service does before a
// run: YAML first, then the schema, and reports problems with line numbers in the service's own
// "(Line: n, Col: c): ..." shape.
//
// Schema rules, from Learn (yaml-schema/pipeline, stages-stage, jobs-job, jobs-deployment,
// tasks/reference/azure-cli-v2, process/stages):
// - A pipeline is one of four shapes, each with one required key: `stages`, `jobs`, `steps` or
//   `extends`. "If you have a single stage, you can omit the stages keyword and directly specify
//   the jobs keyword", and with a single job, `steps` alone. Only one of them can be used.
// - `stage` / `job` / `deployment` is "Required as first property" of its item.
// - Job ids: "Valid names may only contain alphanumeric characters and '_' and may not start with a
//   number." Deployment names: "A-Z, a-z, 0-9, and underscore. The word deploy is a keyword and is
//   unsupported as the deployment name."
// - Stages run in order unless `dependsOn` says otherwise; `dependsOn: []` removes the implicit
//   dependency. "Pipelines must contain at least one stage with no dependencies."
// - AzureCLI@2: `azureSubscription` (alias connectedServiceNameARM) and `scriptType` (ps, pscore,
//   batch, bash) are required; `scriptLocation` is inlineScript or scriptPath, default scriptPath;
//   `inlineScript` / `scriptPath` are required for their location.
// A deployment job's steps live under `strategy: runOnce: deploy: steps:` (Learn jobs-deployment).
// Templates (`template:` steps/jobs/stages, `extends`) aren't simulated: they're reported as errors
// so nothing is silently skipped.

import { parseYaml, YamlError, type YamlEntry, type YamlNode } from "../shared/yaml";

export interface PipelineIssue { line: number; col: number; message: string }

/** A command an inline script runs, as far as PacketWalk understands it. */
export type PipelineCommand =
  | { kind: "az-deployment-group"; action: "create" | "what-if" | "validate"; resourceGroup?: string; templateFile?: string; mode: "Incremental" | "Complete"; name?: string; line: number }
  | { kind: "az-bicep-build"; file?: string; line: number }
  | { kind: "terraform"; action: "init" | "validate" | "plan" | "apply" | "fmt" | "version"; autoApprove: boolean; planFile?: string; line: number }
  | { kind: "other"; text: string; line: number };

export type StepKind = "script" | "bash" | "pwsh" | "powershell" | "checkout" | "task";

export interface PipelineStep {
  kind: StepKind;
  /** e.g. "AzureCLI@2" for tasks. */
  task?: string;
  displayName: string;
  inputs: Record<string, string>;
  /** Script body (script/bash/pwsh/powershell, or AzureCLI@2 inlineScript). */
  script?: string;
  /** For AzureCLI@2: the service connection name. */
  serviceConnection?: string;
  commands: PipelineCommand[];
  line: number;
}

export interface PipelineJob {
  name: string;
  kind: "job" | "deployment";
  displayName: string;
  dependsOn: string[];
  /** Deployment jobs: the environment name (before any ".resource"). */
  environment?: string;
  steps: PipelineStep[];
  line: number;
}

export interface PipelineStage {
  name: string;
  displayName: string;
  /** Resolved: the previous stage unless `dependsOn` was given. */
  dependsOn: string[];
  jobs: PipelineJob[];
  line: number;
  /** True for the stage the service makes up when the file has only `jobs` or `steps`. */
  implicit?: boolean;
}

export interface Pipeline {
  /** Branches that trigger a run; "none" when CI is off. */
  trigger: string[] | "none";
  variables: Record<string, string>;
  pool?: string;
  stages: PipelineStage[];
}

export interface PipelineParseResult {
  pipeline?: Pipeline;
  errors: PipelineIssue[];
  warnings: PipelineIssue[];
}

const PIPELINE_KEYS = ["stages", "jobs", "steps", "extends", "pool", "name", "appendCommitMessageToRunName", "trigger", "parameters", "pr", "schedules", "resources", "variables", "lockBehavior"];
const STEPS_ONLY_KEYS = ["strategy", "continueOnError", "container", "services", "workspace"];
const STAGE_KEYS = ["stage", "group", "displayName", "pool", "dependsOn", "condition", "variables", "jobs", "lockBehavior", "trigger", "isSkippable", "templateContext"];
const JOB_KEYS = ["job", "displayName", "dependsOn", "condition", "continueOnError", "timeoutInMinutes", "cancelTimeoutInMinutes", "variables", "strategy", "pool", "container", "services", "workspace", "uses", "steps", "templateContext"];
const DEPLOYMENT_KEYS = ["deployment", "displayName", "dependsOn", "condition", "continueOnError", "container", "services", "timeoutInMinutes", "cancelTimeoutInMinutes", "variables", "pool", "environment", "strategy", "workspace", "uses", "templateContext"];
const STEP_COMMON = ["condition", "continueOnError", "displayName", "target", "enabled", "env", "name", "timeoutInMinutes", "retryCountOnTaskFailure"];
const SCRIPT_KEYS = [...STEP_COMMON, "workingDirectory", "failOnStderr"];
const CHECKOUT_KEYS = [...STEP_COMMON, "clean", "fetchDepth", "fetchFilter", "fetchTags", "lfs", "persistCredentials", "submodules", "path", "sparseCheckoutDirectories", "sparseCheckoutPatterns", "workspaceRepo"];
const TASK_KEYS = [...STEP_COMMON, "inputs"];

const JOB_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;

class Fail extends Error {
  constructor(message: string, public line: number, public col = 1) { super(message); }
}

const get = (m: YamlNode, key: string): YamlEntry | undefined => (m.kind === "map" ? m.entries.find((e) => e.key === key) : undefined);
const str = (n: YamlNode | undefined): string | undefined => (n?.kind === "scalar" ? n.value : undefined);

/** A scalar or a list of scalars (dependsOn, trigger branch lists). */
function strList(n: YamlNode): string[] {
  if (n.kind === "scalar") return n.value === "" ? [] : [n.value];
  if (n.kind === "seq") return n.items.map((i) => { if (i.kind !== "scalar") throw new Fail("A sequence of strings was expected", i.line, i.col); return i.value; });
  throw new Fail("A string or a sequence of strings was expected", n.line, n.col);
}

/**
 * Parse `az ...` and `terraform ...` lines of a script. Backslash/backtick continuations are joined
 * first. Anything else is kept as "other" so the run log can still echo it.
 */
export function parseScriptCommands(script: string, firstLine: number): PipelineCommand[] {
  const out: PipelineCommand[] = [];
  const raw = script.split("\n");
  for (let i = 0; i < raw.length; i++) {
    const line = firstLine + i;
    let text = raw[i].trim();
    while (/[\\`]$/.test(text) && i + 1 < raw.length) text = `${text.slice(0, -1).trim()} ${raw[++i].trim()}`;
    if (!text || text.startsWith("#")) continue;
    const words = text.match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^["']|["']$/g, "")) ?? [];
    const opt = (...names: string[]) => { const at = words.findIndex((w) => names.includes(w)); return at >= 0 ? words[at + 1] : undefined; };
    if (words[0] === "az" && words[1] === "deployment" && words[2] === "group" && ["create", "what-if", "validate"].includes(words[3])) {
      const mode = opt("--mode");
      out.push({ kind: "az-deployment-group", action: words[3] as "create", resourceGroup: opt("--resource-group", "-g"), templateFile: opt("--template-file", "-f"), mode: mode === "Complete" ? "Complete" : "Incremental", name: opt("--name", "-n"), line });
    } else if (words[0] === "az" && words[1] === "bicep" && words[2] === "build") {
      out.push({ kind: "az-bicep-build", file: opt("--file", "-f"), line });
    } else if (words[0] === "terraform" && ["init", "validate", "plan", "apply", "fmt", "version"].includes(words[1])) {
      const rest = words.slice(2);
      const planFile = words[1] === "plan" ? (/^-out=(.+)$/.exec(rest.find((w) => w.startsWith("-out=")) ?? "")?.[1]) : rest.find((w) => !w.startsWith("-"));
      out.push({ kind: "terraform", action: words[1] as "init", autoApprove: rest.includes("-auto-approve"), planFile, line });
    } else {
      out.push({ kind: "other", text, line });
    }
  }
  return out;
}

/** First line of a block scalar's body (the line after its `key: |`). */
const bodyLine = (n: YamlNode, keyLine: number) => (n.kind === "scalar" && n.line === keyLine && n.quoted && n.value.includes("\n") ? keyLine + 1 : n.line);

export function parsePipeline(text: string): PipelineParseResult {
  const errors: PipelineIssue[] = [];
  const warnings: PipelineIssue[] = [];
  const err = (line: number, col: number, message: string) => errors.push({ line, col, message });
  const warn = (line: number, col: number, message: string) => warnings.push({ line, col, message });
  let root: YamlNode | null;
  try {
    root = parseYaml(text);
  } catch (e) {
    if (e instanceof YamlError) return { errors: [{ line: e.line, col: e.col, message: e.message }], warnings };
    throw e;
  }
  if (!root || root.kind !== "map") return { errors: [{ line: root?.line ?? 1, col: 1, message: "A pipeline must be a YAML mapping with stages, jobs or steps" }], warnings };

  /** Keys outside the schema: the service rejects them as "Unexpected value". */
  const known = (m: YamlNode, keys: string[]) => {
    if (m.kind !== "map") return;
    for (const e of m.entries) if (!keys.includes(e.key)) err(e.line, e.col, `Unexpected value '${e.key}'`);
  };

  const step = (n: YamlNode): PipelineStep | undefined => {
    if (n.kind !== "map" || !n.entries.length) { err(n.line, n.col, "A step must be a mapping such as 'script: ...' or 'task: ...'"); return undefined; }
    const first = n.entries[0];
    const displayName = str(get(n, "displayName")?.value);
    if (first.key === "template") { err(first.line, first.col, "Step templates aren't simulated in PacketWalk"); return undefined; }
    if (["script", "bash", "pwsh", "powershell"].includes(first.key)) {
      known(n, [first.key, ...SCRIPT_KEYS]);
      const script = str(first.value) ?? "";
      if (!script.trim()) err(first.line, first.col, `'${first.key}' needs a script`);
      return { kind: first.key as StepKind, displayName: displayName ?? (first.key === "script" ? "CmdLine" : first.key === "bash" ? "Bash" : "PowerShell"), inputs: {}, script, commands: parseScriptCommands(script, bodyLine(first.value, first.line)), line: first.line };
    }
    if (first.key === "checkout") {
      known(n, ["checkout", ...CHECKOUT_KEYS]);
      const what = str(first.value) ?? "";
      if (what !== "self" && what !== "none") warn(first.line, first.col, `checkout: ${what} names another repository; only 'self' and 'none' are simulated`);
      return { kind: "checkout", displayName: displayName ?? `Checkout ${what}`, inputs: { repository: what }, commands: [], line: first.line };
    }
    if (first.key === "task") {
      known(n, ["task", ...TASK_KEYS]);
      const task = str(first.value) ?? "";
      if (!/^[\w.-]+@\d+$/.test(task)) err(first.line, first.col, `A task reference looks like 'Name@majorVersion', found '${task}'`);
      const inputsNode = get(n, "inputs")?.value;
      const inputs: Record<string, string> = {};
      if (inputsNode && inputsNode.kind === "map") for (const e of inputsNode.entries) inputs[e.key] = str(e.value) ?? "";
      else if (inputsNode && !(inputsNode.kind === "scalar" && inputsNode.value === "")) err(inputsNode.line, inputsNode.col, "'inputs' must be a mapping");
      const s: PipelineStep = { kind: "task", task, displayName: displayName ?? task, inputs, commands: [], line: first.line };
      if (task === "AzureCLI@2") {
        const conn = inputs.azureSubscription ?? inputs.connectedServiceNameARM;
        if (!conn) err(first.line, first.col, "Input required: azureSubscription");
        s.serviceConnection = conn;
        if (!inputs.scriptType) err(first.line, first.col, "Input required: scriptType");
        else if (!["ps", "pscore", "batch", "bash"].includes(inputs.scriptType)) err(first.line, first.col, `scriptType must be ps, pscore, batch or bash, not '${inputs.scriptType}'`);
        const location = inputs.scriptLocation ?? "scriptPath";
        if (location === "inlineScript") {
          if (!inputs.inlineScript?.trim()) err(first.line, first.col, "Input required: inlineScript");
          s.script = inputs.inlineScript ?? "";
          const scriptNode = inputsNode?.kind === "map" ? get(inputsNode, "inlineScript") : undefined;
          s.commands = parseScriptCommands(s.script, scriptNode ? bodyLine(scriptNode.value, scriptNode.line) : first.line);
        } else if (location === "scriptPath") {
          if (!inputs.scriptPath) err(first.line, first.col, "Input required: scriptPath");
          else warn(first.line, first.col, `Script files (${inputs.scriptPath}) aren't run in PacketWalk; use an inline script`);
        } else err(first.line, first.col, `scriptLocation must be inlineScript or scriptPath, not '${location}'`);
      } else {
        warn(first.line, first.col, `${task} isn't simulated; the run will skip it`);
      }
      return s;
    }
    err(first.line, first.col, `Unexpected value '${first.key}'`);
    return undefined;
  };

  const steps = (n: YamlNode | undefined): PipelineStep[] => {
    if (!n || (n.kind === "scalar" && n.value === "")) return [];
    if (n.kind !== "seq") { err(n.line, n.col, "'steps' must be a sequence"); return []; }
    return n.items.map(step).filter((s): s is PipelineStep => !!s);
  };

  const job = (n: YamlNode): PipelineJob | undefined => {
    if (n.kind !== "map" || !n.entries.length) { err(n.line, n.col, "A job must be a mapping that starts with 'job:' or 'deployment:'"); return undefined; }
    const first = n.entries[0];
    if (first.key === "template") { err(first.line, first.col, "Job templates aren't simulated in PacketWalk"); return undefined; }
    const has = (k: string) => n.entries.some((e) => e.key === k);
    if (first.key !== "job" && first.key !== "deployment") {
      err(first.line, first.col, has("job") || has("deployment") ? `'${has("job") ? "job" : "deployment"}' is required as the first property` : `Unexpected value '${first.key}'`);
      return undefined;
    }
    const name = str(first.value) ?? "";
    const dn = get(n, "dependsOn");
    let dependsOn: string[] = [];
    try { if (dn) dependsOn = strList(dn.value); } catch (e) { if (e instanceof Fail) err(e.line, e.col, e.message); }
    const displayName = str(get(n, "displayName")?.value) ?? name;
    if (first.key === "job") {
      known(n, JOB_KEYS);
      if (!JOB_ID.test(name)) err(first.line, first.col, `Job ${name}: Valid names may only contain alphanumeric characters and '_' and may not start with a number.`);
      return { name, kind: "job", displayName, dependsOn, steps: steps(get(n, "steps")?.value), line: first.line };
    }
    known(n, DEPLOYMENT_KEYS);
    if (!JOB_ID.test(name)) err(first.line, first.col, `Deployment ${name}: names may only contain A-Z, a-z, 0-9 and underscore, and may not start with a number.`);
    if (name.toLowerCase() === "deploy") err(first.line, first.col, "The word deploy is a keyword and is unsupported as the deployment name.");
    const envNode = get(n, "environment")?.value;
    const environment = envNode?.kind === "map" ? str(get(envNode, "name")?.value) : str(envNode);
    if (!environment) warn(first.line, first.col, `Deployment ${name} has no environment, so no approvals or deployment history apply`);
    const strategy = get(n, "strategy")?.value;
    const runOnce = strategy ? get(strategy, "runOnce")?.value : undefined;
    const deploy = runOnce ? get(runOnce, "deploy")?.value : undefined;
    if (!strategy) err(first.line, first.col, `Deployment ${name} needs a strategy, e.g. 'strategy: runOnce: deploy: steps:'`);
    else if (!runOnce) err(strategy.line, strategy.col, "Only the runOnce deployment strategy is simulated");
    else if (!deploy) err(runOnce.line, runOnce.col, "runOnce needs a 'deploy:' hook with steps");
    return { name, kind: "deployment", displayName, dependsOn, environment: environment?.split(".")[0], steps: deploy ? steps(get(deploy, "steps")?.value) : [], line: first.line };
  };

  const jobs = (n: YamlNode | undefined, where: string): PipelineJob[] => {
    if (!n || (n.kind === "scalar" && n.value === "")) return [];
    if (n.kind !== "seq") { err(n.line, n.col, "'jobs' must be a sequence"); return []; }
    const list = n.items.map(job).filter((j): j is PipelineJob => !!j);
    const seen = new Set<string>();
    for (const j of list) {
      if (seen.has(j.name)) err(j.line, 1, `${where}: job name ${j.name} appears more than once. Job names must be unique within a stage.`);
      seen.add(j.name);
    }
    for (const j of list) for (const d of j.dependsOn) if (!seen.has(d)) err(j.line, 1, `Job ${j.name} depends on unknown job ${d}.`);
    return list;
  };

  known(root, [...PIPELINE_KEYS, ...(get(root, "steps") ? STEPS_ONLY_KEYS : [])]);
  const shapes = ["stages", "jobs", "steps", "extends"].filter((k) => get(root!, k));
  if (shapes.length === 0) err(1, 1, "A pipeline needs 'stages', 'jobs' or 'steps'");
  if (shapes.length > 1) { const e = get(root, shapes[1])!; err(e.line, e.col, `'${shapes[1]}' can't be used together with '${shapes[0]}'`); }
  const ext = get(root, "extends");
  if (ext) err(ext.line, ext.col, "Templates ('extends') aren't simulated in PacketWalk");

  let stages: PipelineStage[] = [];
  const stagesEntry = get(root, "stages");
  if (stagesEntry) {
    const n = stagesEntry.value;
    if (n.kind !== "seq") err(n.line, n.col, "'stages' must be a sequence");
    else {
      let previous: string | undefined;
      for (const s of n.items) {
        if (s.kind !== "map" || !s.entries.length) { err(s.line, s.col, "A stage must be a mapping that starts with 'stage:'"); continue; }
        const first = s.entries[0];
        if (first.key === "template") { err(first.line, first.col, "Stage templates aren't simulated in PacketWalk"); continue; }
        if (first.key !== "stage") { err(first.line, first.col, s.entries.some((e) => e.key === "stage") ? "'stage' is required as the first property" : `Unexpected value '${first.key}'`); continue; }
        known(s, STAGE_KEYS);
        const name = str(first.value) ?? "";
        if (!name) err(first.line, first.col, "A stage needs an ID");
        const dn = get(s, "dependsOn");
        let dependsOn = previous ? [previous] : [];
        try { if (dn) dependsOn = strList(dn.value); } catch (e) { if (e instanceof Fail) err(e.line, e.col, e.message); }
        stages.push({ name, displayName: str(get(s, "displayName")?.value) ?? name, dependsOn, jobs: jobs(get(s, "jobs")?.value, `Stage ${name}`), line: first.line });
        previous = name;
      }
    }
  } else if (get(root, "jobs")) {
    stages = [{ name: "__default", displayName: "Jobs", dependsOn: [], jobs: jobs(get(root, "jobs")!.value, "Pipeline"), line: get(root, "jobs")!.line, implicit: true }];
  } else if (get(root, "steps")) {
    const e = get(root, "steps")!;
    stages = [{ name: "__default", displayName: "Jobs", dependsOn: [], jobs: [{ name: "Job", kind: "job", displayName: "Job", dependsOn: [], steps: steps(e.value), line: e.line }], line: e.line, implicit: true }];
  }

  // Stage graph: unique ids, known dependencies, a stage with none, no cycles.
  const names = new Set<string>();
  for (const s of stages) {
    if (names.has(s.name)) err(s.line, 1, `Stage ${s.name} appears more than once. Stage names must be unique.`);
    names.add(s.name);
  }
  for (const s of stages) for (const d of s.dependsOn) if (!names.has(d)) err(s.line, 1, `Stage ${s.name} depends on unknown stage ${d}.`);
  if (stages.length && !stages.some((s) => s.dependsOn.length === 0)) err(stages[0].line, 1, "Pipelines must contain at least one stage with no dependencies.");
  const order = stageOrder(stages);
  if (stages.length && order.length < stages.length) err(stages[0].line, 1, `The stage dependencies form a cycle: ${stages.filter((s) => !order.includes(s)).map((s) => s.name).join(", ")}.`);
  for (const s of stages) if (!s.jobs.length && !s.implicit) warn(s.line, 1, `Stage ${s.name} has no jobs`);

  // trigger: none | [branches] | { branches: { include: [...] } }
  let trigger: string[] | "none" = ["main"];
  const t = get(root, "trigger")?.value;
  if (t) {
    if (t.kind === "scalar") trigger = t.value === "none" ? "none" : [t.value];
    else if (t.kind === "seq") { try { trigger = strList(t); } catch (e) { if (e instanceof Fail) err(e.line, e.col, e.message); } }
    else {
      const inc = get(get(t, "branches")?.value ?? t, "include")?.value;
      try { trigger = inc ? strList(inc) : []; } catch (e) { if (e instanceof Fail) err(e.line, e.col, e.message); }
    }
  }
  const variables: Record<string, string> = {};
  const v = get(root, "variables")?.value;
  if (v?.kind === "map") for (const e of v.entries) variables[e.key] = str(e.value) ?? "";
  else if (v?.kind === "seq") for (const item of v.items) {
    const name = str(get(item, "name")?.value);
    if (name) variables[name] = str(get(item, "value")?.value) ?? "";
    else if (get(item, "group")) warn(item.line, item.col, "Variable groups aren't simulated");
  }
  const poolNode = get(root, "pool")?.value;
  const pool = poolNode?.kind === "map" ? str(get(poolNode, "vmImage")?.value) ?? str(get(poolNode, "name")?.value) : str(poolNode);
  return { pipeline: errors.length ? undefined : { trigger, variables, pool, stages }, errors, warnings };
}

/** Stages in an order that respects dependsOn (stages in a cycle are left out). */
export function stageOrder(stages: PipelineStage[]): PipelineStage[] {
  const done: PipelineStage[] = [];
  const left = [...stages];
  while (left.length) {
    const i = left.findIndex((s) => s.dependsOn.every((d) => done.some((x) => x.name === d) || !stages.some((x) => x.name === d)));
    if (i < 0) break;
    done.push(left.splice(i, 1)[0]);
  }
  return done;
}

/** `$(name)` macro syntax, replaced with pipeline variables (unknown ones are left as they are). */
export function expandMacros(s: string, vars: Record<string, string>): string {
  return s.replace(/\$\(([\w.]+)\)/g, (m, name: string) => vars[name] ?? m);
}
