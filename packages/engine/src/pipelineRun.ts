// Running a pipeline from the simulated DevOps project against the lab network. A run is a pure
// function: project + network in, a run record (stages, jobs, step logs) and the network after any
// deployments out.
//
// How Azure Pipelines runs things (Learn pipelines/process/stages, phases, conditions):
// - Stages run in dependency order; by default a stage runs only if every stage it depends on
//   succeeded (condition: succeeded()), otherwise it's skipped. Jobs in a stage likewise.
// - Steps in a job run in order; after a failed step the remaining steps are skipped.
// - Every job runs on a fresh agent: files made by one job (a Terraform plan file, `terraform
//   init`'s providers) aren't there in the next, which is why the generated Terraform pipeline
//   re-runs init and plan in its apply stage.
// - AzureCLI@2 signs the Azure CLI in with the step's service connection before the script runs
//   (Learn tasks/reference/azure-cli-v2). Plain script steps aren't signed in, so `az` commands in
//   them fail with "Please run 'az login' to setup account."
// The service connection signs in as its service principal, and ARM checks that principal's Azure
// RBAC roles (checkAccess): `Microsoft.Resources/deployments/write` (or validate/whatIf action) for
// the deployment, then every resource operation the deployment performs, refused with
// "Authorization failed for template resource ..." in validation. Learn azure-rm-endpoint: at run
// time the client and object id in AuthorizationFailed "refer to the service principal that backs
// your service connection". Terraform's refresh needs read on what's in state, apply needs write.
//
// Environments and approvals (Learn pipelines/process/approvals): "Azure Pipelines pauses the
// execution of a pipeline before each stage, and waits for all pending checks to be completed";
// "The evaluation of checks starts once the stage conditions are satisfied", so a stage that will be
// skipped never asks. The approver list "is fixed at the time approvals & checks start running".
// "If any of the checks terminally fails (for example, if you reject an approval on one of the
// resources), then that stage isn't executed" and "A single final negative decision causes the
// pipeline to be denied access and the stage to fail." A waiting run keeps a copy of the repo at its
// commit, so later commits don't change what it deploys; the network is read when it resumes.

import { evaluateRequest, policyResources } from "./policy";
import { armResources, deployTemplate, formatTerraformPlan, formatWhatIf, terraformPlan, armIds, type ResourceChange } from "./deploy";
import { checkPipeline, projectEnvironments, repoFile, type DevOpsPipeline, type DevOpsProject, type RepoFile } from "./devops";
import { parseBicep, type ImportResult } from "./iacImport";
import { directoryOf, principalIds, principalDenied, readActionForId, requiredActions, RESOURCE_GROUP, RG_SCOPE, SUBSCRIPTION_ID, type RequiredAction } from "./identity";
import { expandMacros, stageOrder, type Pipeline, type PipelineCommand, type PipelineStep } from "./pipeline";
import { parseTerraform } from "./terraformImport";
import type { Topology } from "./types";

export type RunResult = "succeeded" | "failed" | "skipped" | "succeededWithIssues" | "waiting";

export interface RunStep { name: string; result: RunResult; log: string[] }
export interface RunJob { name: string; displayName: string; result: RunResult; environment?: string; steps: RunStep[] }
export interface RunStage { name: string; displayName: string; result: RunResult; jobs: RunJob[] }

export interface PipelineRun {
  /** Run number, 1 upwards (Build.BuildId). */
  id: number;
  pipelineId: string;
  pipelineName: string;
  commit: string;
  commitMessage: string;
  requestedBy: string;
  /** Directory id of whoever started it (absent in older saves). */
  requestedById?: string;
  /** "waiting" while a stage waits for approval. */
  result: "succeeded" | "failed" | "waiting";
  /** Errors that stopped the run before any stage started (invalid YAML, unknown service connection...). */
  errors: string[];
  stages: RunStage[];
  /** What the run's deployments changed in the network, for the summary. */
  changed: { create: number; modify: number; delete: number };
  /** ARM operations the service connection's identity was refused. */
  denied?: string[];
  /** Approval checks the run met, newest last. */
  approvals?: RunApproval[];
  /** While waiting: the repo's files at the run's commit. */
  snapshot?: RepoFile[];
}

export interface RunApproval {
  stage: string;
  environment: string;
  /** User or group ids, fixed when the check started. */
  approvers: string[];
  instructions?: string;
  allowSelfApproval: boolean;
  status: "pending" | "approved" | "rejected";
  /** Display name of who decided. */
  by?: string;
  comment?: string;
}

/** Runs kept in the project (newest first), so saved labs stay small. */
export const MAX_RUNS = 20;

interface Ctx {
  project: DevOpsProject;
  net: Topology;
  tfState: string[];
  /** Bumps on every Terraform apply so stale plan files are caught. */
  tfSerial: number;
  vars: Record<string, string>;
  changed: { create: number; modify: number; delete: number };
  denied: string[];
}

interface SignedIn { principalId: string; appId: string }

/** Record refused operations on the run (labs look for them). */
function deny(ctx: Ctx, d: { action: RequiredAction }[]) {
  for (const x of d) if (!ctx.denied.includes(x.action.action)) ctx.denied.push(x.action.action);
}

interface JobWs {
  tfInit: boolean;
  plans: Map<string, { serial: number; config: Topology }>;
}

const AGENT_DIR = "/home/vsts/work/1/s";

function count(ctx: Ctx, changes: ResourceChange[]) {
  for (const c of changes) {
    if (c.change === "Create") ctx.changed.create++;
    if (c.change === "Modify") ctx.changed.modify++;
    if (c.change === "Delete") ctx.changed.delete++;
  }
}

/** Read a template file from the repo the way `az bicep build` / terraform would. */
function readTemplate(ctx: Ctx, file: string, log: string[], notes = false): ImportResult | undefined {
  const f = repoFile(ctx.project, file);
  if (!f) { log.push(`ERROR: Could not find file '${AGENT_DIR}/${file}'.`); return undefined; }
  if (!file.endsWith(".bicep")) { log.push(`ERROR: PacketWalk deploys Bicep files; ${file} isn't one.`); return undefined; }
  const r = parseBicep(f.content, { context: ctx.net });
  if (r.errors.length) {
    for (const e of r.errors) log.push(`ERROR: ${AGENT_DIR}/${file}(${e.line},1) : Error: ${e.message}`);
    return undefined;
  }
  if (notes) for (const n of r.notes) log.push(`WARNING: ${n}`);
  return r;
}

function readTerraform(ctx: Ctx, log: string[]): ImportResult | undefined {
  const files = ctx.project.repo.files.filter((f) => f.path.endsWith(".tf") && !f.path.includes("/"));
  if (!files.length) { log.push("╷", "│ Error: No configuration files", "│", "│ Apply requires configuration to be present."); return undefined; }
  // Terraform reads every .tf file in the directory as one configuration.
  const r = parseTerraform(files.map((f) => f.content).join("\n"));
  if (r.errors.length) {
    for (const e of r.errors) log.push("╷", `│ Error: ${e.message}`, "│", `│   on ${files.length === 1 ? files[0].path : "*.tf"} line ${e.line}`, "╵");
    return undefined;
  }
  return r;
}

const armError = (code: string, errors: string[]) => [
  `ERROR: {"status":"Failed","error":{"code":"${code}","message":"At least one resource deployment operation failed. Please list deployment operations for details. Please see https://aka.ms/arm-deployment-operations for usage details.","details":[`,
  ...errors.map((e) => { const m = /^(InUse\w+|FirewallPolicyInUse): (.*)$/.exec(e); return `  {"code":"${m ? m[1] : "InvalidTemplate"}","message":${JSON.stringify(m ? m[2] : e)}}`; }),
  "]}}",
];

/** Run one script command. Returns false when the step fails. */
function runCommand(ctx: Ctx, ws: JobWs, c: PipelineCommand, as: SignedIn | null, log: string[]): boolean {
  const signedIn = !!as;
  const x = (s: string | undefined) => (s === undefined ? undefined : expandMacros(s, ctx.vars));
  if (c.kind === "other") {
    const text = x(c.text)!;
    const echo = /^echo\s+(.*)$/.exec(text);
    if (echo) log.push(echo[1].replace(/^["']|["']$/g, ""));
    else log.push(`$ ${text}`, "(not simulated by PacketWalk; treated as succeeded)");
    return true;
  }
  if (c.kind === "az-bicep-build") {
    log.push(`$ az bicep build --file ${x(c.file) ?? ""}`);
    if (!c.file) { log.push("ERROR: the following arguments are required: --file/-f"); return false; }
    return !!readTemplate(ctx, x(c.file)!, log, true);
  }
  if (c.kind === "az-deployment-group") {
    const rg = x(c.resourceGroup);
    const file = x(c.templateFile);
    log.push(`$ az deployment group ${c.action} --resource-group ${rg ?? ""} --template-file ${file ?? ""} --mode ${c.mode}${c.name ? ` --name ${x(c.name)}` : ""}`);
    if (!signedIn) { log.push("ERROR: Please run 'az login' to setup account."); return false; }
    if (!rg) { log.push("ERROR: the following arguments are required: --resource-group/-g"); return false; }
    if (rg !== RESOURCE_GROUP) { log.push(`ERROR: (ResourceGroupNotFound) Resource group '${rg}' could not be found.`, "Code: ResourceGroupNotFound", `Message: Resource group '${rg}' could not be found in subscription ${SUBSCRIPTION_ID}.`); return false; }
    if (!file) { log.push("ERROR: one of the arguments --template-file --template-uri --template-spec is required"); return false; }
    const tpl = readTemplate(ctx, file, log);
    if (!tpl) return false;
    const r = deployTemplate(ctx.net, tpl.topology, { mode: c.mode, existingPoolJoins: tpl.existingPoolJoins });
    // The deployment itself is an ARM operation on Microsoft.Resources/deployments.
    const depName = x(c.name) ?? file.replace(/\.bicep$/, "");
    const depAction = c.action === "what-if" ? "Microsoft.Resources/deployments/whatIf/action" : c.action === "validate" ? "Microsoft.Resources/deployments/validate/action" : "Microsoft.Resources/deployments/write";
    const depDenied = principalDenied(ctx.net, as!.principalId, [{ action: depAction, scope: `${RG_SCOPE}/providers/Microsoft.Resources/deployments/${depName}` }]);
    if (depDenied.length) {
      deny(ctx, depDenied);
      log.push(`ERROR: (AuthorizationFailed) ${depDenied[0].message} If access was recently granted, please refresh your credentials.`, "Code: AuthorizationFailed");
      return false;
    }
    // Validation (also run by create) checks the caller may write every resource in the template (ARM
    // PUTs each one, changed or not), plus deletes (complete mode) and join actions on what they use.
    if (c.action !== "what-if" && !r.errors.length) {
      const writes = armResources(tpl.topology).map((res) => ({ action: readActionForId(res.id).replace(/\/read$/, "/write"), scope: res.id }));
      const needs = [...writes, ...requiredActions(ctx.net, r.after).filter((a) => !writes.some((w) => w.action === a.action && w.scope.toLowerCase() === a.scope.toLowerCase()))];
      const denied = principalDenied(ctx.net, as!.principalId, needs);
      if (denied.length) {
        deny(ctx, denied);
        const parts = denied.map((d) => { const seg = d.action.scope.split("/"); return `Authorization failed for template resource '${seg[seg.length - 1]}' of type '${readActionForId(d.action.scope).replace(/\/read$/, "")}'. The client '${as!.appId}' with object id '${as!.principalId}' does not have permission to perform action '${d.action.action}' at scope '${d.action.scope}'.`; });
        log.push(`ERROR: {"code":"InvalidTemplateDeployment","message":${JSON.stringify(parts.length === 1 ? `The template deployment failed with error: '${parts[0]}'` : `Deployment failed with multiple errors: '${parts.join(" ")}'`)}}`);
        return false;
      }
    }
    // Azure Policy evaluates every resource the template PUTs during validation (create validates first).
    let modified: Topology | undefined;
    if (c.action !== "what-if" && !r.errors.length) {
      const tplIds = new Set(armResources(tpl.topology).map((res) => res.id.toLowerCase()));
      const pol = evaluateRequest(ctx.net, r.after, (res) => tplIds.has(res.id.toLowerCase()) || (!!res.owner && tplIds.has((policyResources(r.after).find((o) => o.key === res.owner)?.id ?? "").toLowerCase())));
      if (pol.errors.length) {
        for (const id of pol.deniedBy) if (!ctx.denied.includes(`RequestDisallowedByPolicy:${id}`)) ctx.denied.push(`RequestDisallowedByPolicy:${id}`);
        log.push(`ERROR: {"code":"InvalidTemplateDeployment","message":"The template deployment failed because of policy violation. Please see details for more information.","details":${JSON.stringify(pol.errors.map((e) => ({ code: "RequestDisallowedByPolicy", message: e.replace(/^RequestDisallowedByPolicy: /, "") })))}}`);
        return false;
      }
      // Modify policies add their tags to the request.
      if (pol.modified.length) { modified = pol.topology; for (const m of pol.modified) log.push(`Azure Policy (Modify) added a tag: ${m}`); }
    }
    if (c.mode === "Complete") log.push("WARNING: Complete mode deletes every resource in the resource group that the template doesn't define.");
    if (c.action === "what-if") {
      if (r.errors.length) { log.push(...armError("InvalidTemplateDeployment", r.errors)); return false; }
      log.push(...formatWhatIf(r.changes));
      return true;
    }
    if (c.action === "validate") {
      if (r.errors.length) { log.push(...armError("InvalidTemplateDeployment", r.errors)); return false; }
      log.push(`{ "properties": { "mode": "${c.mode}", "provisioningState": "Succeeded" } }`);
      return true;
    }
    const name = depName;
    log.push(` - Running ..`);
    if (r.errors.length) { log.push(...armError("DeploymentFailed", r.errors)); return false; }
    ctx.net = modified ?? r.after;
    count(ctx, r.changes);
    const acting = r.changes.filter((ch) => ch.change === "Create" || ch.change === "Modify" || ch.change === "Delete");
    for (const ch of acting) log.push(`  ${ch.change === "Create" ? "Created" : ch.change === "Delete" ? "Deleted" : "Updated"} ${ch.id.split("/providers/")[1]}`);
    log.push(`{ "name": "${name}", "properties": { "mode": "${c.mode}", "provisioningState": "Succeeded" }, "resourceGroup": "${rg}" }`);
    return true;
  }
  // terraform
  const args = c.action === "apply" ? `${c.autoApprove ? " -auto-approve" : ""}${c.planFile ? ` ${c.planFile}` : ""}` : c.action === "plan" && c.planFile ? ` -out=${c.planFile}` : "";
  log.push(`$ terraform ${c.action}${args}`);
  if (c.action === "version") { log.push("Terraform v1.9.8", "on linux_amd64"); return true; }
  if (c.action === "fmt") return true;
  if (c.action === "init") {
    if (!ctx.project.repo.files.some((f) => f.path.endsWith(".tf"))) { log.push("Terraform initialized in an empty directory!", "", "The directory has no Terraform configuration files."); ws.tfInit = true; return true; }
    log.push("Initializing the backend...", "Initializing provider plugins...", "- Finding hashicorp/azurerm versions matching \"~> 4.0\"...", "- Installing hashicorp/azurerm...", "", "Terraform has been successfully initialized!", "(PacketWalk keeps the Terraform state in the DevOps project.)");
    ws.tfInit = true;
    return true;
  }
  if (!ws.tfInit) { log.push("╷", "│ Error: Inconsistent dependency lock file", "│", "│ Run \"terraform init\" to install all modules and providers required by this configuration.", "╵"); return false; }
  const cfg = readTerraform(ctx, log);
  if (!cfg) return false;
  if (c.action === "validate") { log.push("Success! The configuration is valid."); return true; }
  // plan / apply need credentials: the azurerm provider uses the Azure CLI's sign-in.
  if (!signedIn) { log.push("╷", "│ Error: building account: could not acquire access token to parse claims: running Azure CLI: exit status 1: ERROR: Please run 'az login' to setup account.", "╵"); return false; }
  // Refresh reads every resource Terraform tracks.
  const reads = ctx.tfState.filter((id) => armIds(ctx.net).includes(id)).map((id) => ({ action: readActionForId(id), scope: id }));
  const cantRead = principalDenied(ctx.net, as!.principalId, reads);
  if (cantRead.length) {
    deny(ctx, cantRead);
    for (const d of cantRead.slice(0, 3)) log.push("╷", `│ Error: retrieving ${d.action.scope}: unexpected status 403 (403 Forbidden) with error: AuthorizationFailed: ${d.message}`, "╵");
    return false;
  }
  if (c.action === "plan") {
    const plan = terraformPlan(ctx.net, cfg.topology, ctx.tfState);
    log.push(...formatTerraformPlan(plan));
    if (c.planFile) { ws.plans.set(c.planFile, { serial: ctx.tfSerial, config: cfg.topology }); log.push("", `Saved the plan to: ${c.planFile}`, "", "To perform exactly these actions, run the following command to apply:", `    terraform apply "${c.planFile}"`); }
    return true;
  }
  // apply
  let config = cfg.topology;
  if (c.planFile) {
    const saved = ws.plans.get(c.planFile);
    if (!saved) { log.push("╷", `│ Error: Failed to load "${c.planFile}" as a plan file`, "│", "│ The plan file doesn't exist in this job's working directory. Each job runs on a fresh agent, so plan and apply in the same job.", "╵"); return false; }
    if (saved.serial !== ctx.tfSerial) { log.push("╷", "│ Error: Saved plan is stale", "│", "│ The given plan file can no longer be applied because the state was changed by another operation after the plan was created.", "╵"); return false; }
    config = saved.config;
  } else if (!c.autoApprove) {
    log.push("Do you want to perform these actions?", "  Only 'yes' will be accepted to approve.", "", "##[error]A pipeline can't answer Terraform's prompt. Use -auto-approve or apply a saved plan file.");
    return false;
  }
  const plan = terraformPlan(ctx.net, config, ctx.tfState);
  if (plan.unmanaged.length) {
    for (const u of plan.unmanaged) log.push("╷", `│ Error: A resource with the ID "${u.id}" already exists - to be managed via Terraform this resource needs to be imported into the State. Please see the resource documentation for "${u.type}" for more information.`, "╵");
    return false;
  }
  if (plan.errors.length) { for (const e of plan.errors) log.push("╷", `│ Error: ${e}`, "╵"); return false; }
  // The azurerm provider calls ARM per resource; PacketWalk stops before changing anything if any call
  // would be refused (real Terraform applies what it can first and records it in state).
  const refused = principalDenied(ctx.net, as!.principalId, requiredActions(ctx.net, plan.after));
  if (refused.length) {
    deny(ctx, refused);
    for (const d of refused) log.push("╷", `│ Error: unexpected status 403 (403 Forbidden) with error: AuthorizationFailed: ${d.message}`, "╵");
    return false;
  }
  // Azure Policy evaluates each create or update the provider sends (Learn effect-deny: the request is refused
  // with 403 before it reaches the resource provider); Modify adds its tags to the request. The provider
  // reports a refused PUT as an error and Terraform stops.
  const written = new Set(plan.changes.filter((y) => y.change === "Create" || y.change === "Modify").map((y) => y.id.toLowerCase()));
  const after = policyResources(plan.after);
  const pol = evaluateRequest(ctx.net, plan.after, (res) => written.has(res.id.toLowerCase()) || (!!res.owner && written.has((after.find((o) => o.key === res.owner)?.id ?? "").toLowerCase())));
  if (pol.errors.length) {
    for (const id of pol.deniedBy) if (!ctx.denied.includes(`RequestDisallowedByPolicy:${id}`)) ctx.denied.push(`RequestDisallowedByPolicy:${id}`);
    for (const e of pol.errors) log.push("╷", `│ Error: unexpected status 403 (403 Forbidden) with error: ${e}`, "╵");
    return false;
  }
  for (const m of pol.modified) log.push(`Azure Policy (Modify) added a tag: ${m}`);
  for (const ch of plan.changes.filter((y) => y.change !== "NoChange" && y.change !== "Ignore")) log.push(`${ch.name}: ${ch.change === "Create" ? "Creation complete" : ch.change === "Delete" ? "Destruction complete" : "Modifications complete"}`);
  ctx.net = pol.topology;
  count(ctx, plan.changes);
  ctx.tfState = armIds(config);
  ctx.tfSerial++;
  log.push("", `Apply complete! Resources: ${plan.add} added, ${plan.change} changed, ${plan.destroy} destroyed.`);
  return true;
}

function runStep(ctx: Ctx, ws: JobWs, s: PipelineStep): RunStep {
  const log: string[] = [];
  const name = expandMacros(s.displayName, ctx.vars);
  if (s.kind === "checkout") {
    if (s.inputs.repository === "none") return { name, result: "succeeded", log: ["Checkout skipped (checkout: none)."] };
    const head = ctx.project.repo.commits[0];
    log.push(`Syncing repository: ${ctx.project.repo.name} (Git)`, `git checkout --progress --force ${head?.id ?? ""}`, `HEAD is now at ${head?.id ?? ""} ${head?.message ?? ""}`);
    return { name, result: "succeeded", log };
  }
  if (s.kind === "task" && s.task !== "AzureCLI@2") return { name, result: "succeededWithIssues", log: [`##[warning]${s.task} isn't simulated by PacketWalk, so this step was skipped.`] };
  let as: SignedIn | null = null;
  if (s.kind === "task") {
    const conn = expandMacros(s.serviceConnection ?? "", ctx.vars);
    const sc = ctx.project.serviceConnections.find((c) => c.name === conn || c.id === conn);
    if (!sc) { log.push(`##[error]The service connection ${conn} could not be found.`); return { name, result: "failed", log }; }
    log.push(`Setting AzureCloud`, `az login --service-principal (service connection ${sc.name}, scope ${sc.scopeLevel === "subscription" ? "subscription" : `resource group ${RESOURCE_GROUP}`})`, `az account set --subscription ${SUBSCRIPTION_ID}`);
    if (s.inputs.scriptLocation !== "inlineScript") return { name, result: "succeededWithIssues", log: [...log, `##[warning]Script files (${s.inputs.scriptPath ?? ""}) aren't run in PacketWalk.`] };
    if (!sc.principalId) { log.push(`##[error]The service connection ${sc.name} has no identity (service principal) to sign in with.`); return { name, result: "failed", log }; }
    const sp = directoryOf(ctx.net).servicePrincipals?.find((x) => x.id === sc.principalId);
    if (!sp) { log.push(`##[error]AADSTS700016: Application with identifier for service connection ${sc.name} was not found in the directory '${directoryOf(ctx.net).tenantName}'. The application may have been deleted.`); return { name, result: "failed", log }; }
    as = { principalId: sp.id, appId: sp.appId };
  }
  for (const c of s.commands) {
    if (!runCommand(ctx, ws, c, as, log)) {
      log.push(s.kind === "task" ? "##[error]Script failed with exit code: 1" : "##[error]Bash exited with code '1'.");
      return { name, result: "failed", log };
    }
  }
  if (s.kind === "task") log.push("az account clear");
  return { name, result: "succeeded", log };
}

const ok = (r: RunResult) => r === "succeeded" || r === "succeededWithIssues";
const worst = (rs: RunResult[]): RunResult => (rs.includes("failed") ? "failed" : rs.length && rs.every((r) => r === "skipped") ? "skipped" : rs.includes("succeededWithIssues") ? "succeededWithIssues" : "succeeded");

function makeCtx(t: Topology, project: DevOpsProject, pipeline: Pipeline | undefined, run: PipelineRun): Ctx {
  return {
    project,
    net: t,
    tfState: t.devops?.tfState ?? [],
    tfSerial: 0,
    vars: { ...(pipeline?.variables ?? {}), "Build.BuildId": String(run.id), "Build.BuildNumber": String(run.id), "Build.SourceVersion": run.commit, "Build.Repository.Name": project.repo.name, "System.TeamProject": project.name, "Build.SourcesDirectory": AGENT_DIR },
    changed: run.changed,
    denied: [...(run.denied ?? [])],
  };
}

/** Run stages from `from` on. Stops (result "waiting") at a stage whose environments need approval, unless it's in `approved`. */
function execute(ctx: Ctx, run: PipelineRun, pipeline: Pipeline, from: number, approved: boolean) {
  const results = new Map<string, RunResult>(run.stages.map((s) => [s.name, s.result]));
  const stages = stageOrder(pipeline.stages);
  for (let i = from; i < stages.length; i++) {
    const stage = stages[i];
    const runIt = stage.dependsOn.every((d) => ok(results.get(d) ?? "succeeded"));
    if (runIt && !(approved && i === from)) {
      const envs = projectEnvironments(ctx.project);
      const needs = [...new Set(stage.jobs.map((j) => j.environment).filter((e): e is string => !!e))]
        .map((name) => envs.find((e) => e.name.toLowerCase() === name.toLowerCase()))
        .filter((e) => e?.approval);
      if (needs.length) {
        run.approvals = [...(run.approvals ?? []), ...needs.map((e) => ({ stage: stage.name, environment: e!.name, approvers: [...e!.approval!.approvers], instructions: e!.approval!.instructions, allowSelfApproval: e!.approval!.allowSelfApproval, status: "pending" as const }))];
        run.stages.push({ name: stage.name, displayName: stage.implicit ? "Jobs" : stage.displayName, result: "waiting", jobs: stage.jobs.map((j) => ({ name: j.name, displayName: j.displayName, result: "waiting", environment: j.environment, steps: j.steps.map((st) => ({ name: expandMacros(st.displayName, ctx.vars), result: "waiting", log: [] })) })) });
        run.result = "waiting";
        return;
      }
    }
    const jobs: RunJob[] = [];
    const jobResults = new Map<string, RunResult>();
    for (const job of stage.jobs) {
      const go = runIt && job.dependsOn.every((d) => ok(jobResults.get(d) ?? "succeeded"));
      const ws: JobWs = { tfInit: false, plans: new Map() };
      const steps: RunStep[] = [];
      let failed = false;
      for (const s of job.steps) {
        if (!go || failed) { steps.push({ name: expandMacros(s.displayName, ctx.vars), result: "skipped", log: [] }); continue; }
        const r = runStep(ctx, ws, s);
        steps.push(r);
        if (r.result === "failed") failed = true;
      }
      const result: RunResult = !go ? "skipped" : failed ? "failed" : worst(steps.map((s) => s.result).filter((r) => r !== "skipped"));
      jobResults.set(job.name, result);
      jobs.push({ name: job.name, displayName: job.displayName, result, environment: job.environment, steps });
    }
    const result: RunResult = !runIt ? "skipped" : worst(jobs.map((j) => j.result));
    results.set(stage.name, result);
    run.stages.push({ name: stage.name, displayName: stage.implicit ? "Jobs" : stage.displayName, result, jobs });
  }
  run.result = [...results.values()].some((r) => r === "failed") ? "failed" : "succeeded";
}

function finish(t: Topology, ctx: Ctx, run: PipelineRun, replace: boolean): { run: PipelineRun; topology: Topology } {
  const project = t.devops!;
  if (ctx.denied.length) run.denied = ctx.denied;
  if (run.result !== "waiting") delete run.snapshot;
  const runs = replace ? (project.runs ?? []).map((r) => (r.id === run.id ? run : r)) : [run, ...(project.runs ?? [])].slice(0, MAX_RUNS);
  const devops: DevOpsProject = { ...project, runs, ...(project.format === "terraform" || project.tfState ? { tfState: ctx.tfState } : {}) };
  return { run, topology: { ...ctx.net, directory: t.directory, devops } };
}

/**
 * Run a pipeline. Returns the run and the topology afterwards: the network as the run's
 * deployments left it, with the run (and Terraform state) saved in the DevOps project. A run that
 * reaches a stage needing approval comes back "waiting"; `decideApproval` carries it on.
 */
export function runPipeline(t: Topology, pipelineId: string, requestedBy: string, requestedById?: string): { run: PipelineRun; topology: Topology } {
  const project = t.devops!;
  const pipe: DevOpsPipeline = project.pipelines.find((p) => p.id === pipelineId) ?? project.pipelines[0];
  const id = (project.runs?.[0]?.id ?? 0) + 1;
  const head = project.repo.commits[0];
  const run: PipelineRun = { id, pipelineId: pipe.id, pipelineName: pipe.name, commit: head?.id ?? "", commitMessage: head?.message ?? "", requestedBy, ...(requestedById ? { requestedById } : {}), result: "succeeded", errors: [], stages: [], changed: { create: 0, modify: 0, delete: 0 } };
  const check = checkPipeline(project, pipe);
  const ctx = makeCtx(t, project, check.pipeline, run);
  // The service checks the YAML and what it refers to before anything runs.
  const pre = [...check.errors.map((e) => ({ ...e })), ...check.resourceErrors.filter((e) => /references service connection|not found in repository|Environment .* could not be found/.test(e.message))];
  if (!check.pipeline || pre.length) {
    run.result = "failed";
    run.errors = pre.map((e) => `/${pipe.yamlPath} (Line: ${e.line}, Col: ${e.col}): ${e.message}`);
  } else {
    execute(ctx, run, check.pipeline, 0, false);
    if (run.result === "waiting") run.snapshot = project.repo.files;
  }
  return finish(t, ctx, run, false);
}

/** Can this user decide the run's pending approval? Returns why not, or null. */
export function approvalRefusal(t: Topology, run: PipelineRun, a: RunApproval, userId: string, decision: "approve" | "reject"): string | null {
  if (a.status !== "pending") return `This approval was already ${a.status}.`;
  const mine = principalIds(directoryOf(t), userId);
  if (!a.approvers.some((x) => mine.includes(x))) return "You aren't one of the approvers for this check.";
  if (decision === "approve" && !a.allowSelfApproval && run.requestedById === userId) return "You requested this run, and this check doesn't allow approvers to approve their own runs.";
  return null;
}

/**
 * Approve or reject a waiting run's pending approval for an environment. When every approval for
 * the stage is approved, the run carries on from that stage (against the network as it is now);
 * a rejection fails the stage and skips what depends on it.
 */
export function decideApproval(t: Topology, runId: number, environment: string, decision: "approve" | "reject", user: { id: string; displayName: string }, comment?: string): { run?: PipelineRun; topology: Topology; error?: string } {
  const project = t.devops;
  const old = project?.runs?.find((r) => r.id === runId);
  if (!project || !old || old.result !== "waiting") return { topology: t, error: `Run #${runId} isn't waiting for approval.` };
  const idx = (old.approvals ?? []).findIndex((a) => a.status === "pending" && a.environment === environment);
  if (idx < 0) return { topology: t, error: `Run #${runId} has no pending approval for ${environment}.` };
  const refusal = approvalRefusal(t, old, old.approvals![idx], user.id, decision);
  if (refusal) return { topology: t, error: refusal };
  const run: PipelineRun = { ...old, changed: { ...old.changed }, approvals: old.approvals!.map((a, i) => (i === idx ? { ...a, status: decision === "approve" ? "approved" as const : "rejected" as const, by: user.displayName, ...(comment?.trim() ? { comment: comment.trim() } : {}) } : a)), stages: [...old.stages] };
  const waitingStage = run.stages.pop()!;
  const pending = run.approvals!.filter((a) => a.stage === waitingStage.name && a.status === "pending");
  const pipe = project.pipelines.find((p) => p.id === run.pipelineId) ?? project.pipelines[0];
  const asRun: DevOpsProject = { ...project, repo: { ...project.repo, files: run.snapshot ?? project.repo.files } };
  const check = checkPipeline(asRun, pipe);
  const ctx = makeCtx(t, asRun, check.pipeline, run);
  if (decision === "reject") {
    // Other pending checks on the stage no longer matter.
    run.approvals = run.approvals!.map((a) => (a.stage === waitingStage.name && a.status === "pending" ? { ...a, status: "rejected" as const } : a));
    run.stages.push({ ...waitingStage, result: "failed", jobs: waitingStage.jobs.map((j) => ({ ...j, result: "skipped", steps: j.steps.map((s) => ({ ...s, result: "skipped" })) })) });
  } else if (pending.length) {
    run.stages.push(waitingStage);
    return finish(t, ctx, run, true);
  }
  if (!check.pipeline) { run.result = "failed"; return finish(t, ctx, run, true); }
  const order = stageOrder(check.pipeline.stages);
  const at = order.findIndex((s) => s.name === waitingStage.name);
  execute(ctx, run, check.pipeline, decision === "reject" ? at + 1 : at, decision === "approve");
  return finish(t, ctx, run, true);
}
