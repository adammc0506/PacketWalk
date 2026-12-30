// CodeCommit repositories and CodePipeline pipelines in CloudFormation and Terraform, both ways: how an action is written, and what the export adds that a real pipeline needs.
// Pages named below without an address are in https://docs.aws.amazon.com/codepipeline/latest/userguide/. The types: aws-resource-codecommit-repository.html and aws-resource-codepipeline-pipeline.html, with
// aws-properties-codepipeline-pipeline-actiondeclaration.html and -artifactstore.html, under https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/
// Terraform has the same words in another case, except that an action's category, owner, provider and version are arguments of the action itself, and artifacts are a list of names (codepipeline page of the provider).
import { currentAccountId } from "./accounts";
import { BRANCH, createRepository } from "./codeCommit";
import { artifactPolicy, createPipeline, mayUseArtifacts } from "./codePipeline";
import { QUOTAS } from "./common";
import { Refused, type Made, type Named, type Stack } from "./deployment";
import { createPolicy, policyArn } from "./iam";
import { pipelineArn, repositoryArn } from "./iamActions";
import { LeftOut, TemplateError, type Properties } from "./properties";
import { roleByArn } from "./serviceRoles";
import { labelOf, REGION, type AwsTopology, type Pipeline, type PipelineAction, type PipelineStage, type Repository } from "./topology";

// ---- Export

/** The one output artifact: "The output artifact of this action is a ZIP file that contains the contents of the configured repository" (action-reference-CodeCommit.html). The name is the one in the examples of the pipeline's type. */
const ARTIFACT = "SourceOutput";
/** An action the way both formats write it. `Configuration` is text throughout. */
export interface WrittenAction { name: string; category: "Source" | "Deploy" | "Approval"; provider: "CodeCommit" | "CloudFormation" | "Manual"; runOrder: number; configuration: [key: string, value: string][]; inputs: string[]; outputs: string[] }
/** action-reference-CodeCommit.html, action-reference-CloudFormation.html, and CustomData for an approval: structure-configuration-examples.html. */
export function writtenAction(a: PipelineAction): WrittenAction {
  const of = (category: WrittenAction["category"], provider: WrittenAction["provider"], configuration: [string, string | undefined][], inputs: string[] = [], outputs: string[] = []): WrittenAction => ({ name: a.name, category, provider, runOrder: a.runOrder, configuration: configuration.filter((x): x is [string, string] => !!x[1]), inputs, outputs });
  if (a.kind === "source") return of("Source", "CodeCommit", [["RepositoryName", a.repositoryName], ["BranchName", BRANCH], ["PollForSourceChanges", "true"]], [], [ARTIFACT]);
  if (a.kind === "approval") return of("Approval", "Manual", [["CustomData", a.comments]]);
  const both: [string, string | undefined][] = [["ActionMode", a.kind === "execute" ? "CHANGE_SET_EXECUTE" : "CHANGE_SET_REPLACE"], ["StackName", a.stackName], ["ChangeSetName", a.changeSetName]];
  if (a.kind === "execute") return of("Deploy", "CloudFormation", both);
  // "Artifactname::TemplateFileName"
  return of("Deploy", "CloudFormation", [...both, ["TemplatePath", `${ARTIFACT}::${a.templatePath}`], ["TemplateConfiguration", a.configurationPath && `${ARTIFACT}::${a.configurationPath}`], ["Capabilities", a.acknowledgeIam && "CAPABILITY_NAMED_IAM"], ["RoleArn", a.roleArn]], [ARTIFACT]);
}

/** One whose roles are there: a template can't make the others. */
const complete = (t: AwsTopology, p: Pipeline): boolean => [p.roleArn, ...p.stages.flatMap((s) => s.actions.flatMap((a) => (a.kind === "change-set" ? [a.roleArn] : [])))].every((arn) => t.iamRoles.some((r) => r.id === roleByArn(t, arn)?.id));
export const exportedPipelines = (t: AwsTopology): Pipeline[] => t.pipelines.filter((p) => complete(t, p));

/**
 * The network with what pipelines need on AWS and not here: a bucket for the artifacts, and the service role's permissions for it. Nothing changes for a pipeline that has them already, so exporting what was imported gives the same again.
 * The bucket is the one that the console would take: "CodePipeline creates an Amazon S3 bucket in the same AWS account and AWS Region to store items for all pipelines. [...] This bucket is named codepipeline-region-12345EXAMPLE-1a2b-3c4d-67890EXAMPLE", and
 * "If you already have a bucket starting with codepipeline-region- in the Region where you are creating the pipeline, CodePipeline uses that as the default bucket. It also follows lexicographical order" (welcome-introducing-artifacts.html).
 */
export function withArtifacts(before: AwsTopology): AwsTopology {
  let t = before;
  const prefix = `codepipeline-${REGION.code}-`, account = currentAccountId(t);
  for (const { id } of exportedPipelines(t)) {
    const p = t.pipelines.find((x) => x.id === id)!, bucket = p.artifactBucket ?? t.buckets.map((b) => b.id).filter((x) => x.startsWith(prefix)).sort()[0] ?? `${prefix}${id}`;
    if (!p.artifactBucket) t = { ...t, buckets: t.buckets.some((b) => b.id === bucket) ? t.buckets : [...t.buckets, { id: bucket, tags: [] }], pipelines: t.pipelines.map((x) => (x.id === id ? { ...x, artifactBucket: bucket } : x)) };
    const role = roleByArn(t, p.roleArn)!;
    if (mayUseArtifacts(t, p.roleArn, bucket) || role.policyArns.length >= QUOTAS.managedPoliciesPerRole) continue;
    const wish = `${role.name}-artifacts`, taken = (name: string) => t.iamPolicies.some((x) => x.name === name);
    let name = wish;
    for (let n = 2; taken(name); n++) name = `${wish}-${n}`;
    // Nobody has to be allowed to make what's only in the export.
    const made = createPolicy({ ...t, signedInAs: undefined, assumedRole: undefined }, { name, document: artifactPolicy(bucket) });
    if (made.error) continue;
    t = { ...t, iamPolicies: made.topology.iamPolicies, iamRoles: t.iamRoles.map((r) => (r.id === role.id ? { ...r, policyArns: [...r.policyArns, policyArn(name, account)] } : r)) };
  }
  return t;
}

/** What to know before deploying, as comments. `t`: from `withArtifacts`. */
export function repositoryNotes(r: Repository): string[] {
  return r.files.length ? [`Left out: the ${r.files.length === 1 ? "file" : `${r.files.length} files`} of the repository ${labelOf(r)}. Push ${r.files.length === 1 ? "it" : "them"} to the branch ${BRANCH} once it's there: ${r.files.map((f) => f.path).join(", ").slice(0, 300)}.`.replace(/\s+/g, " ")] : [];
}
export function pipelineNotes(t: AwsTopology): string[] {
  const all = exportedPipelines(t);
  return [
    ...t.pipelines.filter((p) => !all.includes(p)).map((p) => `Left out: the pipeline ${labelOf(p)}. A role that it names was deleted.`),
    // "We recommend that you use CloudWatch Events to detect source changes instead" (action-reference-CodeCommit.html). An archive bucket that isn't empty can't be deleted.
    ...(all.length ? ["Pipelines run as soon as they're made, and their first run fails when the repository is still empty. They look for new commits by polling (PollForSourceChanges). AWS recommends an EventBridge rule instead.", "Artifacts stay in the pipelines' bucket. Empty it before you delete all of this. If you change its name, change it in the policy of the service role too."] : []),
    ...all.filter((p) => !mayUseArtifacts(t, p.roleArn, p.artifactBucket!)).map((p) => `The service role of ${labelOf(p)} may not use the bucket ${p.artifactBucket}, and it can't have another policy or something denies it. Change that, or the pipeline can't run.`),
  ];
}

// ---- Import

/** `terraform`: in the provider's words. */
export function repositoryFrom(s: Stack, p: Properties, description: string): Made {
  const id = s.act((t) => createRepository(t, { name: p.need("RepositoryName"), description: p.text(description), aside: s.aside })), name = s.t.repositories.find((r) => r.id === id)!.name;
  s.tag(id, p);
  // `Code` can fill it from a bucket, "only used in resource creation". PacketWalk doesn't know what's in that file, so it isn't read.
  s.notes.add(`Repositories come without files: those aren't in ${s.where}. A pipeline fails at its source until you commit some.`);
  return { ref: id, id, attributes: { Arn: () => repositoryArn(name), Name: () => name, RepositoryId: () => id } };
}

const known = (what: string, line: number) => new LeftOut(what, line);
const invalid = (message: string) => new Refused(`InvalidStructureException: ${message}`);

export function pipelineFrom(s: Stack, p: Properties, r: Named, terraform: boolean): Made {
  // QUEUED and PARALLEL, and "Including V2 parameters": without those both types do the same here.
  p.choice("ExecutionMode", ["SUPERSEDED"]);
  p.choice("PipelineType", ["V1", "V2"]);
  // "When a trigger configuration is specified, default change detection for repository and branch commits is disabled."
  for (const [key, what] of [["Triggers", "triggers with filters"], ["DisableInboundStageTransitions", "disabled transitions between stages"], ["ArtifactStores", "a pipeline with actions in more than one Region"]]) if (p.each(key).length) throw known(what, p.lineOf(key));
  const stores = p.each("ArtifactStore");
  // "You must include either artifactStore or artifactStores in your pipeline".
  if (!stores.length) throw p.missing("ArtifactStore");
  if (stores.length > 1) throw known("a pipeline with actions in more than one Region", p.lineOf("ArtifactStore"));
  stores[0].choice("Type", ["S3"]);
  const artifactBucket = stores[0].need("Location"), roleArn = p.need("RoleArn");
  const outputs = new Map<string, number>(), stages: PipelineStage[] = [];
  let polls = true;
  for (const [i, x] of p.each("Stages").entries()) {
    const all = x.each("Actions").map((a) => actionFrom(s, a, terraform));
    for (const { action, artifacts: { given, made } } of all) for (const name of made) {
      // "Every output artifact in the pipeline must have a unique name."
      if (outputs.has(name)) throw invalid(`Two actions have an output artifact called ${name}. Output artifact names must be unique in a pipeline.`);
      outputs.set(name, i * 1000 + action.runOrder);
      if (given.includes(name)) throw invalid(`${action.name} takes the artifact ${name} that it makes itself.`);
    }
    // "Every input artifact for an action must match the output artifact of an action earlier in the pipeline".
    for (const { action, artifacts } of all) for (const name of artifacts.given) if ((outputs.get(name) ?? Infinity) >= i * 1000 + action.runOrder) throw invalid(`The input artifact ${name} of the action ${action.name} isn't the output artifact of an action before it.`);
    if (all.some((a) => a.polls === false)) polls = false;
    stages.push({ name: x.need("Name"), actions: all.map((a) => a.action) });
  }
  // "Indicates whether to rerun the CodePipeline pipeline after you update it."
  if (p.flag("RestartExecutionOnUpdate")) s.notes.add(`${r.id}: PacketWalk doesn't run a pipeline again after an update. Release a change yourself.`);
  const name = s.named(p, "Name", r, 100), id = s.act((t) => createPipeline(t, { name, roleArn, stages, artifactBucket, later: true, aside: s.aside })), made = s.t.pipelines.find((x) => x.id === id)!;
  s.tag(id, p);
  if (!polls) s.notes.add(`${r.id}: with PollForSourceChanges false, a commit starts it on AWS only when an EventBridge rule does that. PacketWalk always starts it.`);
  s.last.push(() => { if (s.t.pipelines.some((x) => x.id === id) && !mayUseArtifacts(s.t, roleArn, artifactBucket)) s.notes.add(`${r.id}: its service role may not put artifacts in the bucket ${artifactBucket} and take them out, so on AWS it can't run. PacketWalk has no artifacts and doesn't check that.`); });
  return { ref: made.name, id, attributes: { Arn: () => pipelineArn(made.name) } };
}

interface ReadAction { action: PipelineAction; artifacts: { given: string[]; made: string[] }; polls?: boolean }
function actionFrom(s: Stack, a: Properties, terraform: boolean): ReadAction {
  const type = terraform ? a : a.inside("ActionTypeId");
  if (!type) throw a.missing("ActionTypeId");
  const kind = ["Category", "Owner", "Provider", "Version"].map((k) => type.need(k)).join("/"), name = a.need("Name");
  // "The default runOrder value for an action is 1" (action-requirements.html).
  const base = { name, runOrder: a.number("RunOrder") ?? 1 }, names = (key: string) => (terraform ? a.texts(key) : a.each(key).map((x) => x.need("Name")));
  const artifacts = { given: names("InputArtifacts"), made: names("OutputArtifacts") };
  if (a.has("RoleArn")) throw known(`the action ${name} with a role of its own. PacketWalk's actions have the pipeline's service role`, a.lineOf("RoleArn"));
  if ((a.text("Region") ?? REGION.code) !== REGION.code) throw known(`the action ${name} in another Region`, a.lineOf("Region"));
  // Its names are the provider's own, the same in both formats.
  const line = a.lineOf("Configuration"), given = a.has("Configuration") ? (JSON.parse(a.json("Configuration")) as Record<string, unknown>) : {}, read = new Set<string>();
  const get = (key: string): string | undefined => { read.add(key); const v = given[key]; return v === undefined || v === "" ? undefined : String(v); };
  const need = (key: string): string => { const v = get(key); if (v === undefined) throw new TemplateError(`The action ${name} needs ${key} in its Configuration.`, line); return v; };
  const done = (action: PipelineAction, more: Partial<ReadAction> = {}): ReadAction => {
    const unread = Object.keys(given).filter((k) => !read.has(k));
    if (unread.length) s.notes.add(`The action ${name} (line ${line}): not simulated, so left out: ${unread.join(", ")}.`);
    return { action, artifacts, ...more };
  };
  if (kind === "Source/AWS/CodeCommit/1") {
    if (artifacts.given.length || artifacts.made.length !== 1) throw invalid(`The source action ${name} has one output artifact and no input artifacts.`);
    const branch = need("BranchName"), format = get("OutputArtifactFormat") ?? "CODE_ZIP";
    if (branch !== BRANCH) throw known(`the branch ${branch}. PacketWalk's repositories have one branch, ${BRANCH}`, line);
    if (format !== "CODE_ZIP") throw known(`the output artifact format ${format}`, line);
    // "If you omit PollForSourceChanges, CodePipeline defaults to polling".
    return done({ ...base, kind: "source", repositoryName: need("RepositoryName") }, { polls: get("PollForSourceChanges")?.toLowerCase() !== "false" });
  }
  if (kind === "Approval/AWS/Manual/1") { const comments = get("CustomData"); return done({ ...base, kind: "approval", ...(comments ? { comments } : {}) }); }
  if (kind !== "Deploy/AWS/CloudFormation/1") throw known(`the action ${name} (${kind}). PacketWalk has CodeCommit sources, CloudFormation change sets and manual approvals`, type.line);
  const mode = need("ActionMode");
  if (mode !== "CHANGE_SET_REPLACE" && mode !== "CHANGE_SET_EXECUTE") throw known(`the action mode ${mode} of ${name}. PacketWalk has CHANGE_SET_REPLACE and CHANGE_SET_EXECUTE`, line);
  const stackName = need("StackName"), changeSetName = need("ChangeSetName");
  // "RoleArn is not applied when executing a change set", and the others are ignored "for all other action modes".
  if (mode === "CHANGE_SET_EXECUTE") { for (const key of ["RoleArn", "TemplatePath", "TemplateConfiguration", "Capabilities", "ParameterOverrides"]) get(key); return done({ ...base, kind: "execute", stackName, changeSetName }); }
  if (get("ParameterOverrides")) throw known(`ParameterOverrides of the action ${name}. Put the values in a template configuration file`, line);
  const file = (key: string, value: string): string => {
    const [artifact, path, ...more] = value.split("::");
    if (!artifact || !path || more.length) throw invalid(`${key} of the action ${name} has to be the name of an input artifact, two colons and a file, such as ${ARTIFACT}::template.yaml.`);
    if (!artifacts.given.includes(artifact)) throw invalid(`${key} of the action ${name} is in the artifact ${artifact}, which isn't one of its input artifacts.`);
    return path;
  };
  const templatePath = file("TemplatePath", need("TemplatePath")), settings = get("TemplateConfiguration"), capabilities = (get("Capabilities") ?? "").split(",");
  if (capabilities.includes("CAPABILITY_IAM") && !capabilities.includes("CAPABILITY_NAMED_IAM")) s.notes.add(`The action ${name} acknowledges IAM resources with CAPABILITY_IAM. On AWS that's not enough for ones with a name of their own. PacketWalk makes no difference.`);
  return done({ ...base, kind: "change-set", stackName, changeSetName, templatePath, ...(settings ? { configurationPath: file("TemplateConfiguration", settings) } : {}), roleArn: need("RoleArn"), ...(capabilities.some((x) => /^CAPABILITY_(NAMED_)?IAM$/.test(x)) ? { acknowledgeIam: true as const } : {}) });
}
