// A lightweight, simulated Azure DevOps project: one Git repo holding the network as PacketWalk's
// exported Bicep or Terraform plus an azure-pipelines.yml, the pipelines defined from it, and the
// Azure Resource Manager service connections pipelines name. Nothing here talks to real Azure
// DevOps; it's data plus pure functions, like the rest of the engine.
//
// The pipelines we generate follow Learn's patterns:
// - Bicep: AzureCLI@2 with an inline bash script running `az deployment group what-if` and
//   `az deployment group create --resource-group ... --template-file main.bicep --mode Incremental`
//   (Learn azure-resource-manager/bicep/add-template-to-azure-pipelines, "Azure CLI task").
//   Incremental is the default mode (Learn azure-resource-manager/templates/deployment-modes).
// - Terraform: terraform init/plan/apply inside AzureCLI@2 with `addSpnToEnvironment: true`, which
//   exposes the service principal to the script (Learn azure-cli-v2: "Adds the service principal
//   ID, service principal key ... of the Azure endpoint you chose to the script's execution
//   environment"). The plan is saved with -out and applied as-is.
// A deployment job targets an environment, which is where approvals go (see Environments below).

import { armIds } from "./deploy";
import { toBicep, toTerraform } from "./iac";
import type { PipelineRun } from "./pipelineRun";
import { parsePipeline, type PipelineIssue, type PipelineParseResult } from "./pipeline";
import { directoryOf, roleByName, RG_SCOPE, SUBSCRIPTION_ID, SUBSCRIPTION_SCOPE, RESOURCE_GROUP } from "./identity";
import type { Topology } from "./types";

export type IacFormat = "bicep" | "terraform";

export interface RepoFile { path: string; content: string }

export interface RepoCommit {
  /** Short hex id, derived from the content so it's stable across reloads. */
  id: string;
  message: string;
  author: string;
  /** Paths added, edited or deleted by this commit. */
  changed: string[];
}

export interface DevOpsRepo {
  name: string;
  defaultBranch: string;
  /** The default branch's files as of the newest commit. */
  files: RepoFile[];
  /** Newest first. */
  commits: RepoCommit[];
}

export interface DevOpsPipeline { id: string; name: string; yamlPath: string }

export interface ServiceConnection {
  id: string;
  name: string;
  kind: "AzureRM";
  /** "subscription" or "resourceGroup" (scope of the connection). */
  scopeLevel: "subscription" | "resourceGroup";
  /** The service principal it signs in as (Directory.servicePrincipals). Absent in saves from before identities. */
  principalId?: string;
}

export interface DevOpsProject {
  name: string;
  /** Which template the repo holds. */
  format: IacFormat;
  repo: DevOpsRepo;
  pipelines: DevOpsPipeline[];
  serviceConnections: ServiceConnection[];
  /** Pipeline runs, newest first (absent in saves from before runs). */
  runs?: PipelineRun[];
  /**
   * Terraform state: ARM ids (lower case) of the resources Terraform manages. A Terraform project
   * starts as if the network had been applied from its main.tf, so it manages everything.
   */
  tfState?: string[];
  /** Pipeline environments (absent in saves from before environments = just packetwalk-prod, no checks). */
  environments?: DevOpsEnvironment[];
}

/**
 * An Approvals check on an environment (Learn pipelines/process/approvals): "Add users or groups as
 * your designated Approvers, and, if desired, provide instructions for the approvers. Specify if you
 * want to permit or restrict approvers from approving their own runs". "If a group is designated as
 * an approver, only one user within the group needs to approve". The timeout isn't modelled
 * (PacketWalk has no clock), so a run waits until someone approves or rejects it.
 */
export interface ApprovalCheck {
  /** User or group ids (Directory). */
  approvers: string[];
  instructions?: string;
  /** False = the person who requested the run can't approve it. */
  allowSelfApproval: boolean;
}

export interface DevOpsEnvironment {
  id: string;
  name: string;
  description?: string;
  /** Absent = no checks: deployment jobs targeting it run straight away. */
  approval?: ApprovalCheck;
}

export const PIPELINE_FILE = "azure-pipelines.yml";
export const DEFAULT_SERVICE_CONNECTION = "sc-packetwalk";
export const DEFAULT_ENVIRONMENT = "packetwalk-prod";

/** The project's environments. The generated pipeline's environment exists from the start (the YAML wizard creates it). */
export function projectEnvironments(p: DevOpsProject): DevOpsEnvironment[] {
  return p.environments ?? [{ id: "env-1", name: DEFAULT_ENVIRONMENT }];
}

/** Environment names must be unique in the project and not empty. */
export function environmentNameIssue(p: DevOpsProject, name: string, exceptId?: string): string | null {
  if (!name.trim()) return "Enter an environment name";
  if (projectEnvironments(p).some((e) => e.id !== exceptId && e.name.toLowerCase() === name.trim().toLowerCase())) return `An environment named ${name.trim()} already exists`;
  return null;
}

export function templatePath(format: IacFormat): string {
  return format === "bicep" ? "main.bicep" : "main.tf";
}

/** A tiny deterministic hash (FNV-1a) shown as a 7-character commit id. */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 7);
}

/** The pipeline PacketWalk writes for a repo: validate/what-if (or plan), then deploy. */
export function pipelineYaml(format: IacFormat, serviceConnection = DEFAULT_SERVICE_CONNECTION, resourceGroup = RESOURCE_GROUP): string {
  if (format === "bicep") {
    return `# Deploys main.bicep to ${resourceGroup}. Every push to main runs it.
trigger:
  branches:
    include:
    - main

pool:
  vmImage: ubuntu-latest

variables:
  serviceConnection: ${serviceConnection}
  resourceGroup: ${resourceGroup}
  templateFile: main.bicep

stages:
- stage: Validate
  displayName: Validate and preview
  jobs:
  - job: WhatIf
    displayName: What-if
    steps:
    - checkout: self
    - task: AzureCLI@2
      displayName: Preview changes (what-if)
      inputs:
        azureSubscription: $(serviceConnection)
        scriptType: bash
        scriptLocation: inlineScript
        inlineScript: |
          az bicep build --file $(templateFile)
          az deployment group what-if --resource-group $(resourceGroup) --template-file $(templateFile) --mode Incremental

- stage: Deploy
  displayName: Deploy
  dependsOn: Validate
  jobs:
  - deployment: DeployNetwork
    displayName: Deploy network
    environment: ${DEFAULT_ENVIRONMENT}
    strategy:
      runOnce:
        deploy:
          steps:
          - checkout: self
          - task: AzureCLI@2
            displayName: Deploy main.bicep
            inputs:
              azureSubscription: $(serviceConnection)
              scriptType: bash
              scriptLocation: inlineScript
              inlineScript: |
                az deployment group create --resource-group $(resourceGroup) --template-file $(templateFile) --mode Incremental --name packetwalk-$(Build.BuildId)
`;
  }
  return `# Plans and applies main.tf to ${resourceGroup}. Every push to main runs it.
trigger:
  branches:
    include:
    - main

pool:
  vmImage: ubuntu-latest

variables:
  serviceConnection: ${serviceConnection}

stages:
- stage: Plan
  displayName: Terraform plan
  jobs:
  - job: Plan
    displayName: Plan
    steps:
    - checkout: self
    - task: AzureCLI@2
      displayName: terraform plan
      inputs:
        azureSubscription: $(serviceConnection)
        scriptType: bash
        scriptLocation: inlineScript
        addSpnToEnvironment: true
        inlineScript: |
          terraform init
          terraform validate
          terraform plan -out=tfplan

- stage: Apply
  displayName: Terraform apply
  dependsOn: Plan
  jobs:
  - deployment: ApplyNetwork
    displayName: Apply network
    environment: ${DEFAULT_ENVIRONMENT}
    strategy:
      runOnce:
        deploy:
          steps:
          - checkout: self
          - task: AzureCLI@2
            displayName: terraform apply
            inputs:
              azureSubscription: $(serviceConnection)
              scriptType: bash
              scriptLocation: inlineScript
              addSpnToEnvironment: true
              inlineScript: |
                terraform init
                terraform plan -out=tfplan
                terraform apply -auto-approve tfplan
`;
}

const README = (format: IacFormat) => `# packetwalk-network

The lab's network as ${format === "bicep" ? "Bicep (main.bicep)" : "Terraform (main.tf)"}, deployed by ${PIPELINE_FILE}.
This is a simulated Azure DevOps repo inside PacketWalk: nothing here reaches real Azure.
`;

/** A new project whose repo holds the given network as it is now (later portal edits are drift). */
export function defaultDevOpsProject(t: Topology, format: IacFormat = "bicep", author = "Lab Admin"): DevOpsProject {
  const files: RepoFile[] = [
    { path: "README.md", content: README(format) },
    { path: PIPELINE_FILE, content: pipelineYaml(format) },
    { path: templatePath(format), content: format === "bicep" ? toBicep(t) : toTerraform(t) },
  ];
  return {
    name: "PacketWalk",
    format,
    repo: { name: "packetwalk-network", defaultBranch: "main", files, commits: [{ id: shortHash(files.map((f) => f.path + f.content).join("\n")), message: "Initial commit: network and pipeline", author, changed: files.map((f) => f.path) }] },
    pipelines: [{ id: "1", name: "packetwalk-network", yamlPath: PIPELINE_FILE }],
    serviceConnections: [{ id: "sc-1", name: DEFAULT_SERVICE_CONNECTION, kind: "AzureRM", scopeLevel: "resourceGroup" }],
    ...(format === "terraform" ? { tfState: armIds(t) } : {}),
  };
}

/**
 * Commit changes to the default branch. `changes` maps a path to its new content, or null to
 * delete it. Returns the same project when nothing actually changed (Git refuses empty commits).
 */
export function commitFiles(p: DevOpsProject, changes: Record<string, string | null>, message: string, author: string): DevOpsProject {
  let files = [...p.repo.files];
  const changed: string[] = [];
  for (const [path, content] of Object.entries(changes)) {
    const at = files.findIndex((f) => f.path === path);
    if (content === null) { if (at >= 0) { files.splice(at, 1); changed.push(path); } continue; }
    if (at >= 0 && files[at].content === content) continue;
    if (at >= 0) files[at] = { path, content };
    else files = [...files, { path, content }].sort((a, b) => a.path.localeCompare(b.path));
    changed.push(path);
  }
  if (!changed.length) return p;
  const id = shortHash(`${p.repo.commits[0]?.id ?? ""}\n${message}\n${files.map((f) => f.path + f.content).join("\n")}`);
  return { ...p, repo: { ...p.repo, files, commits: [{ id, message: message.trim() || "Update files", author, changed }, ...p.repo.commits] } };
}

export function repoFile(p: DevOpsProject, path: string): RepoFile | undefined {
  return p.repo.files.find((f) => f.path === path);
}

/** Path rules Azure Repos (Git) enforces on names we let people create. */
export function repoPathIssue(path: string): string | null {
  if (!path.trim()) return "Enter a file name";
  if (/[\\:*?"<>|]/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path) || path.startsWith("/") || path.endsWith("/")) return "That isn't a valid file path";
  return null;
}

export interface PipelineCheck extends PipelineParseResult {
  /** Problems the service finds once the YAML is valid: missing files, unknown service connections. */
  resourceErrors: PipelineIssue[];
}

/**
 * Parse a pipeline's YAML from the repo and check what it refers to. Service connections and
 * files are checked the way a run would find them missing: Azure Pipelines refuses a run whose
 * service connection "could not be found" (resource authorization), and az/terraform fail on a
 * missing template file.
 */
export function checkPipeline(p: DevOpsProject, pipeline: DevOpsPipeline): PipelineCheck {
  const file = repoFile(p, pipeline.yamlPath);
  if (!file) return { errors: [{ line: 1, col: 1, message: `File ${pipeline.yamlPath} not found in repository ${p.repo.name} branch refs/heads/${p.repo.defaultBranch}` }], warnings: [], resourceErrors: [] };
  const r = parsePipeline(file.content);
  const resourceErrors: PipelineIssue[] = [];
  if (r.pipeline) {
    const vars: Record<string, string> = { ...r.pipeline.variables, "Build.BuildId": "1" };
    const expand = (s: string) => s.replace(/\$\(([\w.]+)\)/g, (m, n: string) => vars[n] ?? m);
    const envs = projectEnvironments(p);
    for (const stage of r.pipeline.stages) for (const job of stage.jobs) {
      // Learn pipelines/process/environments: a run that refers to an environment that doesn't exist
      // fails ("Job XXXX: Environment XXXX could not be found. The environment does not exist or has
      // not been authorized for use."); only the web editor/wizard creates it automatically.
      if (job.environment && !envs.some((e) => e.name.toLowerCase() === job.environment!.toLowerCase())) {
        resourceErrors.push({ line: job.line, col: 1, message: `Job ${job.name}: Environment ${job.environment} could not be found. The environment does not exist or has not been authorized for use.` });
      }
    }
    for (const stage of r.pipeline.stages) for (const job of stage.jobs) for (const s of job.steps) {
      if (s.serviceConnection !== undefined) {
        const name = expand(s.serviceConnection);
        if (!p.serviceConnections.some((c) => c.name === name || c.id === name)) {
          resourceErrors.push({ line: s.line, col: 1, message: `Job ${job.name}: Step input azureSubscription references service connection ${name} which could not be found. The service connection does not exist, has been disabled or has not been authorized for use.` });
        }
      }
      for (const c of s.commands) {
        const f = c.kind === "az-deployment-group" ? c.templateFile : c.kind === "az-bicep-build" ? c.file : undefined;
        if (c.kind === "az-deployment-group" && !c.templateFile) resourceErrors.push({ line: c.line, col: 1, message: "az deployment group: one of --template-file, --template-uri or --template-spec is required" });
        if (f && !repoFile(p, expand(f))) resourceErrors.push({ line: c.line, col: 1, message: `${expand(f)} isn't in the repository` });
        if (c.kind === "az-deployment-group" && c.resourceGroup && expand(c.resourceGroup) !== RESOURCE_GROUP && !expand(c.resourceGroup).includes("$(")) {
          resourceErrors.push({ line: c.line, col: 1, message: `(ResourceGroupNotFound) Resource group '${expand(c.resourceGroup)}' could not be found in subscription ${SUBSCRIPTION_ID}.` });
        }
        if (c.kind === "terraform" && c.action === "init" && !p.repo.files.some((x) => x.path.endsWith(".tf"))) resourceErrors.push({ line: c.line, col: 1, message: "terraform init: no .tf files in the working directory" });
      }
    }
  }
  return { ...r, resourceErrors };
}

// ---- Service connections and their identities

/** A GUID-shaped id from a name, so ids stay stable across reloads. */
function guidFrom(s: string): string {
  const h = [0, 1, 2, 3].map((i) => shortHash(`${i}:${s}`) + shortHash(`${s}:${i}`).slice(0, 1)).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32).padEnd(12, "0")}`;
}

export const connectionScope = (c: Pick<ServiceConnection, "scopeLevel">) => (c.scopeLevel === "subscription" ? SUBSCRIPTION_SCOPE : RG_SCOPE);

/** The app name the automatic setup gives a connection's identity: <organization>-<project>-<id>. */
export const automaticSpName = (projectName: string, connection: string) => `packetwalk-${projectName}-${connection}`;

/**
 * Create the identity the automatic (workload identity federation) setup creates: an app
 * registration + service principal in the tenant, assigned Contributor at the connection's scope
 * (Learn azure-rm-endpoint: "Assigns the application as a contributor to the selected
 * subscription"; a resource group narrows the scope). Reuses an existing principal of that name.
 * Returns the topology with the directory changed, and the principal's id.
 */
export function createAutomaticIdentity(t: Topology, projectName: string, connection: Pick<ServiceConnection, "name" | "scopeLevel">): { topology: Topology; principalId: string } {
  const d = directoryOf(t);
  const name = automaticSpName(projectName, connection.name);
  const existing = d.servicePrincipals?.find((x) => x.displayName === name);
  const principalId = existing?.id ?? `sp-${guidFrom(name)}`;
  const sps = existing ? d.servicePrincipals! : [...(d.servicePrincipals ?? []), { id: principalId, displayName: name, appId: guidFrom(`app:${name}`), credential: "federated" as const }];
  const scope = connectionScope(connection);
  const contributor = roleByName("Contributor").id;
  const has = d.roleAssignments.some((a) => a.principalId === principalId && a.roleDefinitionId === contributor && a.scope.toLowerCase() === scope.toLowerCase());
  const roleAssignments = has ? d.roleAssignments : [...d.roleAssignments, { id: `ra-${principalId}-${connection.scopeLevel}`, principalId, roleDefinitionId: contributor, scope }];
  return { topology: { ...t, directory: { ...d, servicePrincipals: sps, roleAssignments } }, principalId };
}

/** A topology with a new DevOps project whose service connection has its identity (created first, so the repo's snapshot includes it). */
export function withDevOpsProject(t: Topology, format: IacFormat = "bicep", author = "Lab Admin"): Topology {
  const { topology, principalId } = createAutomaticIdentity(t, "PacketWalk", { name: DEFAULT_SERVICE_CONNECTION, scopeLevel: "resourceGroup" });
  const p = defaultDevOpsProject(topology, format, author);
  return { ...topology, devops: { ...p, serviceConnections: p.serviceConnections.map((c) => ({ ...c, principalId })) } };
}

/** Saves from before identities: give every connection without one its automatic identity. */
export function ensureConnectionIdentities(t: Topology): Topology {
  if (!t.devops || t.devops.serviceConnections.every((c) => c.principalId)) return t;
  let cur = t;
  const conns = t.devops.serviceConnections.map((c) => {
    if (c.principalId) return c;
    const r = createAutomaticIdentity(cur, t.devops!.name, c);
    cur = r.topology;
    return { ...c, principalId: r.principalId };
  });
  return { ...cur, devops: { ...t.devops, serviceConnections: conns } };
}

/** Service connection names: Azure DevOps requires a unique, non-empty name. */
export function connectionNameIssue(p: DevOpsProject, name: string, exceptId?: string): string | null {
  if (!name.trim()) return "Enter a service connection name";
  if (name.length > 256) return "The name can be at most 256 characters";
  if (p.serviceConnections.some((c) => c.id !== exceptId && c.name.toLowerCase() === name.trim().toLowerCase())) return `A service connection named ${name.trim()} already exists`;
  return null;
}
