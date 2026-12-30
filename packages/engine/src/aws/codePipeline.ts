// AWS CodePipeline: pipelines that take a CloudFormation template from a CodeCommit repository, create a change set, wait for an approval and execute it, each with the permissions of the pipeline's service role.
// Pages named below without an address are in https://docs.aws.amazon.com/codepipeline/latest/userguide/, and API_ ones in https://docs.aws.amazon.com/codepipeline/latest/APIReference/
// Not simulated: what's in the artifact bucket and the role's permissions for it (the export has both), other providers and action modes, the execution modes QUEUED and PARALLEL, disabled transitions, conditions, automatic retries, rollbacks of a stage, variables, triggers with filters, notifications, and the 7 days after which an approval fails.
import { accountView, currentAccountId, mergeAccount } from "./accounts";
import { createChangeSet, createNewStackChangeSet, deleteChangeSet, executeChangeSet } from "./changeSets";
import { BRANCH, commit, mayUse, repositoryByName, type FileInput } from "./codeCommit";
import { newUuid, tagProblem } from "./common";
import { refuse, type AwsError, type Result } from "./errors";
import { actorOf, authorize, createPolicy, judge, policyArn, ROOT_ARN, roleArn } from "./iam";
import { pipelineArn, repositoryArn } from "./iamActions";
import { createRole } from "./iamRoles";
import { canonical } from "./inPlace";
import { actingAs, asBefore, CODEPIPELINE, mayDo, mayPass, roleByArn, trustsService } from "./serviceRoles";
import { isDeleted } from "./stacks";
import { REGION, type ActionRun, type AwsTopology, type CfnStack, type Pipeline, type PipelineAction, type PipelineExecution, type PipelineStage, type StageRun } from "./topology";

/** limits.html. Its 1,000 pipelines and 1,000 actions are out of reach. `value`: "Maximum length of the action configuration value", such as an approval's comments, a path or a role's ARN. `runOrder`: "Maximum value of 999" (API_ActionDeclaration.html). */
export const PIPELINE_LIMITS = { nameLength: 100, stages: 50, actionsPerStage: 50, value: 1000, runOrder: 999 } as const;
/** "Number of months that pipeline execution history information is retained: 12" (limits.html). PacketWalk has no months, and keeps the last ones. */
const KEPT = 10;

const noPipeline = (id: string) => refuse("PipelineNotFoundException", `The pipeline was specified in an invalid format or cannot be found: ${id}.`);
const structure = (message: string) => refuse("InvalidStructureException", message);
/** `at`: nothing for the pipeline, or a stage and an action: API actions have one of the three as their resource (list_codepipeline.html, Service Authorization Reference). */
const may = (t: AwsTopology, action: string, p: Pick<Pipeline, "name" | "tags">, ...at: string[]): AwsError | null => mayDo(t, `codepipeline:${action}`, pipelineArn([p.name, ...at].join("/"), currentAccountId(t)), { tags: p.tags });
/** For the history: "the user ARN for a user-initiated start-pipeline-execution CLI command" (API_ExecutionTrigger.html). */
const whoIs = (t: AwsTopology): string => actorOf(t)?.arn ?? ROOT_ARN;

// ---- The structure

/** limits.html: up to 100 characters, letters, digits and . @ - _, the same for a pipeline, a stage and an action. */
const isName = (x: string): boolean => new RegExp(`^[A-Za-z0-9.@_-]{1,${PIPELINE_LIMITS.nameLength}}$`).test(x);
const badName = (what: string, x: string) => structure(`'${x.slice(0, 40)}' can't be the name of ${what}. It has 1 to 100 letters, digits and . @ - _, and no spaces.`).error;

/** The rules of pipeline-requirements.html (stages) and action-requirements.html (run order, names), or what breaks one. */
export function structureProblem(t: AwsTopology, stages: PipelineStage[]): AwsError | null {
  const bad = (message: string) => structure(message).error;
  if (stages.length < 2 || stages.length > PIPELINE_LIMITS.stages) return bad(`A pipeline has at least two stages, and ${PIPELINE_LIMITS.stages} at most. This one has ${stages.length}.`);
  for (const [i, s] of stages.entries()) {
    if (!isName(s.name)) return badName("a stage", s.name);
    if (stages.slice(0, i).some((x) => x.name === s.name)) return bad(`Two stages are called ${s.name}. All stage names in a pipeline must be unique.`);
    if (!s.actions.length || s.actions.length > PIPELINE_LIMITS.actionsPerStage) return bad(`A stage has at least one action, and ${PIPELINE_LIMITS.actionsPerStage} at most. ${s.name} has ${s.actions.length}.`);
    for (const [k, a] of s.actions.entries()) {
      if (!isName(a.name)) return badName("an action", a.name);
      if (s.actions.slice(0, k).some((x) => x.name === a.name)) return bad(`Two actions of the stage ${s.name} are called ${a.name}. All action names within a stage must be unique.`);
      if (!Number.isInteger(a.runOrder) || a.runOrder < 1 || a.runOrder > PIPELINE_LIMITS.runOrder) return bad(`The run order of ${a.name} has to be a whole number from 1 to ${PIPELINE_LIMITS.runOrder}.`);
      const { name: _name, kind: _kind, runOrder: _order, ...configuration } = a, long = Object.values(configuration).find((v) => typeof v === "string" && v.length > PIPELINE_LIMITS.value);
      if (long !== undefined) return bad(`Each value in the configuration of an action has ${PIPELINE_LIMITS.value} characters at most, and ${a.name} has a longer one.`);
      if ((a.kind === "source") !== (i === 0)) return bad(i ? `${a.name} is a source action, and only the first stage can have those.` : `${a.name} isn't a source action. The first stage can contain source actions only.`);
      // What's required: action-reference-CloudFormation.html. The stack's name and the change set's are checked when they're used.
      const empty = a.kind === "source" ? !a.repositoryName && "a repository" : a.kind === "approval" ? false : (!a.stackName && "a stack name") || (!a.changeSetName && "a change set name") || (a.kind === "change-set" && ((!a.templatePath && "a template") || (!a.roleArn && "a role for CloudFormation")));
      if (empty) return bad(`The action ${a.name} needs ${empty}.`);
      // "Must be in the same account as the action's role" (same page).
      if (a.kind === "change-set" && !roleByArn(t, a.roleArn)) return bad(`The action ${a.name} names a role that doesn't exist: ${a.roleArn}.`);
      if (a.kind === "change-set" && a.roleArn.split(":")[4] !== currentAccountId(t)) return bad(`The role of the action ${a.name} has to be in this account.`);
    }
  }
  // PacketWalk: with one source action, everything after it reads the same files.
  return stages[0].actions.length > 1 ? bad("More than one source action isn't simulated.") : null;
}

/** The trust policy is on pipelines-create-service-role-cli.html. PacketWalk: AWS's wording for a role that can't be assumed isn't in the documentation. */
function serviceRoleProblem(t: AwsTopology, arn: string): AwsError | null {
  const role = roleByArn(t, arn);
  if (!role) return structure(`The service role ${arn} doesn't exist.`).error;
  return trustsService(role, CODEPIPELINE) ? null : structure(`CodePipeline can't assume the role ${role.name}: its trust policy doesn't let ${CODEPIPELINE} do that.`).error;
}

export interface StandardPipeline {
  repositoryName: string; stackName: string; templatePath: string; configurationPath?: string;
  /** For CloudFormation. */
  roleArn: string; acknowledgeIam?: boolean;
  /** Without one, the change set is executed at once. */
  approval?: { comments?: string };
  /** One stage, as in AWS's walkthrough, or one for each step. It matters when a new run catches up with one that waits: see `advance`. */
  separate?: boolean;
}
/** The names of the walkthrough's production stage, and its order: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/continuous-delivery-codepipeline-basic-walkthrough.html */
export function standardStages({ approval, separate, ...x }: StandardPipeline): PipelineStage[] {
  const changeSetName = "pipeline-changeset", { stackName, configurationPath: c, acknowledgeIam } = x;
  const steps: { stage: string; action: PipelineAction }[] = [
    { stage: "ChangeSet", action: { name: "CreateChangeSet", runOrder: 1, kind: "change-set", stackName, changeSetName, templatePath: x.templatePath.trim(), ...(c?.trim() ? { configurationPath: c.trim() } : {}), roleArn: x.roleArn, ...(acknowledgeIam ? { acknowledgeIam: true as const } : {}) } },
    ...(approval ? [{ stage: "Approval", action: { name: "ApproveChangeSet", runOrder: 2, kind: "approval" as const, ...(approval.comments?.trim() ? { comments: approval.comments.trim() } : {}) } }] : []),
    { stage: "Deploy", action: { name: "ExecuteChangeSet", runOrder: 3, kind: "execute", stackName, changeSetName } },
  ];
  const source: PipelineStage = { name: "Source", actions: [{ name: "Source", runOrder: 1, kind: "source", repositoryName: x.repositoryName }] };
  return separate ? [source, ...steps.map(({ stage, action }) => ({ name: stage, actions: [{ ...action, runOrder: 1 }] }))] : [source, { name: "Deploy", actions: steps.map((s) => s.action) }];
}

/** What the pages of the actions give the service role: action-reference-CodeCommit.html and action-reference-CloudFormation.html. Those of the artifact bucket are in `artifactPolicy`, for the export. */
const SOURCE_ACTIONS = ["CancelUploadArchive", "GetBranch", "GetCommit", "GetRepository", "GetUploadArchiveStatus", "UploadArchive"];
export function pipelineRolePolicy(account: string, stages: PipelineStage[]): string {
  const actions = stages.flatMap((s) => s.actions), unique = (x: string[]) => [...new Set(x)];
  const stacks = unique(actions.flatMap((a) => (a.kind === "change-set" || a.kind === "execute" ? [a.stackName] : []))), roles = unique(actions.flatMap((a) => (a.kind === "change-set" ? [a.roleArn] : [])));
  return JSON.stringify({ Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: SOURCE_ACTIONS.map((x) => `codecommit:${x}`), Resource: unique(actions.flatMap((a) => (a.kind === "source" ? [repositoryArn(a.repositoryName, account)] : []))) },
    ...(stacks.length ? [{ Sid: "AllowCFNStackAccess", Effect: "Allow", Action: ["CreateStack", "UpdateStack", "DeleteStack", "DescribeStacks", "DescribeStackResources", "DescribeStackEvents", "GetTemplate", "DescribeChangeSet", "CreateChangeSet", "DeleteChangeSet", "ExecuteChangeSet"].map((x) => `cloudformation:${x}`), Resource: stacks.map((s) => `arn:aws:cloudformation:*:${account}:stack/${s}/*`) },
      { Sid: "ValidateTemplate", Effect: "Allow", Action: ["cloudformation:ValidateTemplate"], Resource: "*" }] : []),
    ...(roles.length ? [{ Sid: "AllowIAMPassRole", Effect: "Allow", Action: ["iam:PassRole"], Resource: roles, Condition: { StringEqualsIfExists: { "iam:PassedToService": ["cloudformation.amazonaws.com"] } } }] : []),
  ] }, null, 2);
}

// ---- Creating, editing, deleting

/** `roleArn` undefined: "New service role", which the console creates with its policy (pipelines-create.html). */
export interface PipelineInput { roleArn?: string; stages: PipelineStage[]; /** See `Pipeline`. An edit without one keeps the one it has. */ artifactBucket?: string }

/** CreatePipeline: API_CreatePipeline.html. "The pipeline starts to run after you create it" (pipelines-create.html). */
export function createPipeline(t: AwsTopology, input: PipelineInput & { name: string; /** For a template: `startNew` starts it, once everything else is there. */ later?: boolean; /** See `Stack.aside`. */ aside?: boolean }): Result {
  const name = input.name.trim();
  if (!isName(name)) return { error: badName("a pipeline", name) };
  const no = (input.aside ? null : may(t, "CreatePipeline", { name, tags: [] })) ?? (t.pipelines.some((p) => p.name === name) ? refuse("PipelineNameInUseException", `The specified pipeline name is already in use: ${name}.`).error : null) ?? structureProblem(t, input.stages);
  if (no) return { error: no };
  let next = t, arn = input.roleArn;
  if (!arn) {
    // The name is made like the one in the example on pipeline-requirements.html.
    const account = currentAccountId(t), called = `AWSCodePipelineServiceRole-${REGION.code}-${name}`.slice(0, 64);
    const policy = createPolicy(t, { name: called, description: `What the pipeline ${name} may do`, document: pipelineRolePolicy(account, input.stages) });
    if (policy.error) return policy;
    // In a member account: what's new gets its number first, or the role can't have the policy.
    const owned = (x: AwsTopology): AwsTopology => (x.whole ? accountView(mergeAccount(x.whole, x, account), account) : x);
    const role = createRole(owned(policy.topology), { name: called, description: `The service role of the pipeline ${name}`, trustPolicy: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: CODEPIPELINE }, Action: "sts:AssumeRole" }] }, null, 2), policyArns: [policyArn(called, account)] });
    if (role.error) return role;
    const denied = authorize(t, role.topology);
    if (denied) return { error: denied };
    next = owned(role.topology); arn = roleArn(called, account);
  }
  const problem = serviceRoleProblem(next, arn) ?? (input.aside ? null : mayPass(next, arn, CODEPIPELINE));
  if (problem) return { error: problem };
  const p: Pipeline = { id: newUuid(), tags: [], name, roleArn: arn, version: 1, ...(input.artifactBucket ? { artifactBucket: input.artifactBucket } : {}), stages: input.stages, executions: [] }, added = { ...next, pipelines: [...next.pipelines, p] };
  return { topology: input.later ? added : start(added, p.id, { type: "CreatePipeline", detail: whoIs(t) }), id: p.id, authorized: true };
}
/** Starts the pipelines that a template made. On AWS each starts when it's made, while the rest of the template is still being worked on. */
export const startNew = (t: AwsTopology): AwsTopology => t.pipelines.filter((p) => !p.executions.length).reduce((n, p) => (n.pipelines.some((x) => x.id === p.id && !x.executions.length) ? start(n, p.id, { type: "CreatePipeline", detail: whoIs(n) }) : n), t);

/**
 * Whether a role may put artifacts in a bucket and take them out. Simulated pipelines have no artifacts, so this is only for the export and for a note: on AWS "the action RoleArn does need permission to access the artifact bucket" (action-reference-CloudFormation.html),
 * and the default policy of a service role has these actions among others (how-to-custom-role.html).
 */
export function mayUseArtifacts(t: AwsTopology, arn: string, bucket: string): boolean {
  const role = roleByArn(t, arn);
  return !!role && ["s3:PutObject", "s3:GetObject"].every((action) => judge(t, role, { action, region: REGION.code }, { arn: `arn:aws:s3:::${bucket}/*` }).decision === "allow");
}
/** The statements for the artifact bucket in the default policy: how-to-custom-role.html. Its condition on aws:ResourceAccount is left out, because PacketWalk doesn't simulate that key. */
export const artifactPolicy = (bucket: string): string => JSON.stringify({ Version: "2012-10-17", Statement: [
  { Sid: "AllowS3BucketAccess", Effect: "Allow", Action: ["GetBucketVersioning", "GetBucketAcl", "GetBucketLocation"].map((x) => `s3:${x}`), Resource: [`arn:aws:s3:::${bucket}`] },
  { Sid: "AllowS3ObjectAccess", Effect: "Allow", Action: ["PutObject", "PutObjectAcl", "GetObject", "GetObjectVersion", "PutObjectTagging", "GetObjectTagging", "GetObjectVersionTagging"].map((x) => `s3:${x}`), Resource: [`arn:aws:s3:::${bucket}/*`] },
] }, null, 2);

/** The settings that `standardStages` makes exactly these stages from, or nothing when a template has them another way. For the form. */
export function standardSettings(stages: PipelineStage[]): StandardPipeline | undefined {
  const all = stages.flatMap((s) => s.actions), pick = <K extends PipelineAction["kind"]>(kind: K) => all.find((a): a is Extract<PipelineAction, { kind: K }> => a.kind === kind);
  const source = pick("source"), set = pick("change-set"), approval = pick("approval");
  if (!source || !set) return undefined;
  const settings: StandardPipeline = { repositoryName: source.repositoryName, stackName: set.stackName, templatePath: set.templatePath, configurationPath: set.configurationPath, roleArn: set.roleArn, acknowledgeIam: set.acknowledgeIam, approval: approval && { comments: approval.comments }, separate: stages.length > 2 };
  return canonical(standardStages(settings), () => true) === canonical(stages, () => true) ? settings : undefined;
}

/**
 * UpdatePipeline: API_UpdatePipeline.html, "increases the version number of the pipeline by 1". The name can't change.
 * "When you update a pipeline, CodePipeline gracefully completes all the running actions and then fails the stages and pipeline executions where the running actions were completed", and "editing a pipeline does not rerun the most recent revision" (pipelines-edit.html).
 * PacketWalk: the page doesn't say what becomes of an approval that waits. Nobody can answer it any more, so here it's abandoned.
 */
export function updatePipeline(t: AwsTopology, id: string, input: PipelineInput & { roleArn: string }): Result {
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return noPipeline(id);
  const no = may(t, "UpdatePipeline", p) ?? structureProblem(t, input.stages) ?? serviceRoleProblem(t, input.roleArn) ?? mayPass(t, input.roleArn, CODEPIPELINE);
  if (no) return { error: no };
  const executions = p.executions.map((e) => (e.status === "InProgress" ? halted(e, "The pipeline was edited while this ran.", "Failed") : e));
  return { topology: withPipeline(t, id, (x) => ({ ...x, roleArn: input.roleArn, ...(input.artifactBucket ? { artifactBucket: input.artifactBucket } : {}), stages: input.stages, version: x.version + 1, executions })), id, authorized: true };
}

/** DeletePipeline. The stack, the repository and the roles stay. */
export function deletePipeline(t: AwsTopology, id: string): Result {
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return noPipeline(id);
  const no = may(t, "DeletePipeline", p);
  return no ? { error: no } : { topology: { ...t, pipelines: t.pipelines.filter((x) => x.id !== id) }, authorized: true };
}

// ---- Running

const withPipeline = (t: AwsTopology, id: string, change: (p: Pipeline) => Pipeline): AwsTopology => ({ ...t, pipelines: t.pipelines.map((x) => (x.id === id ? change(x) : x)) });
const withExecution = (t: AwsTopology, id: string, execution: string, change: (e: PipelineExecution) => PipelineExecution): AwsTopology => withPipeline(t, id, (p) => ({ ...p, executions: p.executions.map((e) => (e.id === execution ? change(e) : e)) }));
/** "In-progress actions change to a status of Abandoned", and the execution to Stopped (pipelines-stop.html). */
const halted = (e: PipelineExecution, reason: string, status: "Stopped" | "Failed" = "Stopped"): PipelineExecution => ({
  ...e, status, ...(reason ? { reason } : {}),
  stages: e.stages.map((s) => (s.status === "InProgress" ? { ...s, status, actions: s.actions.map((a) => { const { token: _was, ...rest } = a; return a.status === "InProgress" ? { ...rest, status: "Abandoned" } : a; }) } : s)),
});

function start(t: AwsTopology, id: string, trigger: PipelineExecution["trigger"]): AwsTopology {
  return advance(withPipeline(t, id, (p) => {
    const executions: PipelineExecution[] = [{ id: newUuid(), status: "InProgress", trigger, version: p.version, stages: [] }, ...p.executions];
    return { ...p, executions: executions.filter((e, i) => i < KEPT || e.status === "InProgress") };
  }), id);
}

/** Where an execution is: working on the stage it entered last, or in front of the next one. */
const working = (e: PipelineExecution): StageRun | undefined => e.stages.find((s) => s.status === "InProgress");
/** The stage an execution waits for, if it does: "a locked stage holds one execution at the front". */
export const waitsFor = (p: Pipeline, e: PipelineExecution): PipelineStage | undefined => (e.status === "InProgress" && !working(e) ? p.stages[e.stages.length] : undefined);
/** The execution that a stage shows: the last one that entered it. */
export const latestIn = (p: Pipeline, stage: string): PipelineExecution | undefined => p.executions.find((e) => e.stages.some((s) => s.name === stage));

/**
 * Takes every execution as far as it gets, by the rules for the mode SUPERSEDED on concepts-how-it-works.html:
 * 1. "Stages are locked when an execution is being processed."
 * 2. "Subsequent executions wait for the stage to be unlocked. [...] A failure releases the lock on the stage", and so does stopping. "A stage with an approval action is locked until the approval action is approved or rejected or has timed out."
 * 3. "Waiting executions are superseded by more recent executions. Executions are only superseded in between stages."
 * Everything else takes no time here, so only an approval makes an execution wait.
 */
function advance(start: AwsTopology, id: string): AwsTopology {
  let t = start;
  for (let again = true; again;) {
    again = false;
    const p = t.pipelines.find((x) => x.id === id);
    // It deployed a stack that it's in itself, and that took it away.
    if (!p) return t;
    // The oldest first: it's in front.
    for (const e of [...p.executions].reverse().filter((x) => x.status === "InProgress")) {
      const at = working(e);
      if (at) {
        const next = work(t, p, e, at);
        if (!next) continue;
        t = next;
      } else if (e.stages.length === p.stages.length) t = withExecution(t, id, e.id, (x) => ({ ...x, status: "Succeeded" }));
      else {
        const stage = p.stages[e.stages.length], newer = p.executions.slice(0, p.executions.indexOf(e)).some((x) => waitsFor(p, x) === stage);
        if (p.executions.some((x) => working(x)?.name === stage.name)) { if (!newer) continue; }
        t = withExecution(t, id, e.id, (x) => (newer ? { ...x, status: "Superseded" } : { ...x, stages: [...x.stages, { name: stage.name, status: "InProgress", actions: [] }] }));
      }
      again = true;
      break;
    }
  }
  return t;
}

/** The next step of a stage: the actions with the lowest run order that haven't been done, or the end of the stage. Undefined: it waits for an answer. */
function work(t: AwsTopology, p: Pipeline, e: PipelineExecution, at: StageRun): AwsTopology | undefined {
  const stage = p.stages.find((s) => s.name === at.name)!, done = new Map(at.actions.map((a) => [a.name, a]));
  const end = (status: "Succeeded" | "Failed") => withExecution(t, p.id, e.id, (x) => ({ ...x, ...(status === "Failed" ? { status } : {}), stages: x.stages.map((s) => (s.name === at.name ? { ...s, status } : s)) }));
  if (at.actions.some((a) => a.status === "InProgress")) return undefined;
  // "The revision does not transition to the next action in the stage or the next stage in the pipeline" (same page).
  if (at.actions.some((a) => a.status === "Failed")) return end("Failed");
  const left = stage.actions.filter((a) => done.get(a.name)?.status !== "Succeeded");
  if (!left.length) return end("Succeeded");
  const order = Math.min(...left.map((a) => a.runOrder));
  let next = t;
  for (const a of left.filter((x) => x.runOrder === order)) {
    const was = next.pipelines.find((x) => x.id === p.id)?.executions.find((x) => x.id === e.id);
    // The action before it deleted or edited the pipeline.
    if (was?.status !== "InProgress") break;
    const { topology, execution, ...run } = act(next, p, was, a);
    next = withExecution(topology, p.id, e.id, (x) => ({ ...x, ...execution, stages: x.stages.map((s) => (s.name === at.name ? { ...s, actions: [...s.actions.filter((y) => y.name !== a.name), { name: a.name, ...run }] } : s)) }));
  }
  return next;
}

type Done = Omit<ActionRun, "name"> & { topology: AwsTopology; /** What the source action found. */ execution?: Pick<PipelineExecution, "commit" | "files"> };
const said = (e: AwsError): string => `${e.code}: ${e.message}`;

/** One action, with the pipeline's service role: "This is assumed through the roleArn that is specified at the pipeline level" (action-requirements.html). */
function act(before: AwsTopology, p: Pipeline, e: PipelineExecution, a: PipelineAction): Done {
  const failed = (summary: string): Done => ({ status: "Failed", summary, topology: before }), ok = (summary: string, topology = before): Done => ({ status: "Succeeded", summary, topology: asBefore(topology, before) });
  if (a.kind === "approval") return { status: "InProgress", token: newUuid(), topology: before };
  const wrong = serviceRoleProblem(before, p.roleArn);
  if (wrong) return failed(said(wrong));
  const t = actingAs(before, roleByArn(before, p.roleArn)!, e.id);

  if (a.kind === "source") {
    // troubleshooting.html has the first sentence for a role without the permissions.
    const cannot = (why: string) => failed(`Could not access the CodeCommit repository ${a.repositoryName}. Make sure that the pipeline IAM role has sufficient permissions to access the repository. ${why}`);
    const r = repositoryByName(t, a.repositoryName);
    for (const action of SOURCE_ACTIONS) { const no = mayUse(t, action, r ?? { name: a.repositoryName, tags: [] }); if (no) return cannot(no.message); }
    if (!r) return failed(`The repository ${a.repositoryName} doesn't exist.`);
    if (!r.commits.length) return failed(`The repository ${a.repositoryName} is empty, so it has no branch ${BRANCH} yet. Add a file first.`);
    return { ...ok(`${r.commits[0].id.slice(0, 8)}: ${r.commits[0].message}`), execution: { commit: r.commits[0], files: r.files } };
  }

  const stack = t.stacks.find((s) => s.name === a.stackName && !isDeleted(s)), set = stack?.changeSets?.find((c) => c.name === a.changeSetName);
  if (a.kind === "change-set") {
    const template = e.files?.find((f) => f.path === a.templatePath);
    if (!template) return failed(`The commit has no file ${a.templatePath}.`);
    const parameters = a.configurationPath ? configuration(e.files!, a.configurationPath) : {};
    if (typeof parameters === "string") return failed(parameters);
    // "If the change set exists, CloudFormation deletes it, and then creates a new one" (action-reference-CloudFormation.html).
    const cleared = stack && set ? deleteChangeSet(t, stack.id, set.id) : { topology: t };
    if (cleared.error) return failed(said(cleared.error));
    const input = { name: a.changeSetName, template: template.content, parameters, defaults: true, fromBucket: true, roleArn: a.roleArn, ...(a.acknowledgeIam ? { acknowledgeIam: true } : {}) };
    const made = stack ? createChangeSet(cleared.topology, stack.id, input) : createNewStackChangeSet(cleared.topology, { ...input, stackName: a.stackName });
    if (made.error) return failed(said(made.error));
    const c = made.topology.stacks.find((s) => s.name === a.stackName && !isDeleted(s))!.changeSets!.find((x) => x.name === a.changeSetName)!;
    return ok(c.status === "FAILED" ? `${NOTHING} PacketWalk goes on, and will change nothing.` : `The change set ${c.name} is ready: ${c.changes.length} ${c.changes.length === 1 ? "resource changes" : "resources change"}.`, made.topology);
  }

  if (!stack || !set) return failed(`ChangeSetNotFound: The stack ${a.stackName} has no change set called ${a.changeSetName}.`);
  // PacketWalk: none of the pages says what the two actions do with a change set that changes nothing.
  if (set.status === "FAILED") return ok(`${NOTHING} Nothing was executed.`);
  const r = executeChangeSet(t, stack.id, set.id);
  if (r.error) return failed(said(r.error));
  const now = r.topology.stacks.find((s) => s.id === stack.id)!;
  // What a stack that failed kept stays.
  return SETTLED.includes(now.status) ? ok(`The stack ${now.name} is in ${now.status}.`, r.topology) : { ...ok("", r.topology), status: "Failed", summary: `The stack ${now.name} is in ${now.status}. ${now.reason ?? ""}`.trim() };
}
const NOTHING = "The template and its parameters are what the stack has already. AWS's documentation doesn't say what a pipeline does then.";
const SETTLED: CfnStack["status"][] = ["CREATE_COMPLETE", "UPDATE_COMPLETE"];

/** A template configuration file: JSON with "Parameters", and Tags and StackPolicy, which aren't simulated: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/continuous-delivery-codepipeline-cfn-artifacts.html */
function configuration(files: { path: string; content: string }[], path: string): Record<string, string> | string {
  const file = files.find((f) => f.path === path);
  if (!file) return `The commit has no file ${path}.`;
  let x: unknown;
  try { x = JSON.parse(file.content); } catch { return `${path} isn't JSON.`; }
  if (!x || typeof x !== "object" || Array.isArray(x)) return `${path} has to be a JSON object with "Parameters".`;
  const other = Object.keys(x).find((k) => k !== "Parameters");
  if (other) return other === "Tags" || other === "StackPolicy" ? `${path} has ${other}. PacketWalk doesn't simulate that, only "Parameters".` : `${path} has "${other}", which a template configuration file can't have.`;
  const p = (x as { Parameters?: unknown }).Parameters ?? {};
  if (typeof p !== "object" || Array.isArray(p) || !Object.values(p as object).every((v) => typeof v === "string")) return `"Parameters" in ${path} has to be an object with a text for each parameter.`;
  return p as Record<string, string>;
}

// ---- What a person does

/** StartPipelineExecution, "Release change" in the console: "a manual release of the latest commit" (concepts.html). */
export function startPipeline(t: AwsTopology, id: string): Result {
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return noPipeline(id);
  const no = may(t, "StartPipelineExecution", p);
  return no ? { error: no } : { topology: start(t, id, { type: "StartPipelineExecution", detail: whoIs(t) }), id, authorized: true };
}

/**
 * PutFile, or DeleteFile without `content`. "When a source code change is pushed to a repository configured as the pipeline's source action, the pipeline detects the change and starts an execution" (concepts-how-it-works.html),
 * through an EventBridge rule that the console makes with the pipeline (pipelines-create.html). So whoever may push needs no permission for the pipeline, or for what it changes.
 */
export function putFile(t: AwsTopology, repositoryId: string, input: FileInput & { content?: string }): Result {
  const done = commit(t, repositoryId, input);
  if ("error" in done) return done;
  let next = done.topology;
  for (const p of t.pipelines) if (p.stages[0].actions.some((a) => a.kind === "source" && a.repositoryName === done.repository.name)) next = start(next, p.id, { type: "CloudWatchEvent", detail: `A push to ${BRANCH} of ${done.repository.name}` });
  return { topology: next, id: repositoryId, authorized: true };
}

export interface ApprovalInput { executionId: string; stage: string; action: string; token: string; result: "Approved" | "Rejected"; summary?: string }
/**
 * PutApprovalResult: API_PutApprovalResult.html. "If an approver rejects the action [...] the pipeline status becomes Failed" (approvals-approve-or-reject.html).
 * Whoever has the permission can answer, also about their own change: no page has a rule against that.
 */
export function answerApproval(t: AwsTopology, id: string, { executionId, stage, action, token, result, summary = "" }: ApprovalInput): Result {
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return noPipeline(id);
  const no = may(t, "PutApprovalResult", p, stage, action);
  if (no) return { error: no };
  if (!p.stages.some((s) => s.name === stage)) return refuse("StageNotFoundException", `The stage was specified in an invalid format or cannot be found: ${stage}.`);
  const run = p.executions.find((e) => e.id === executionId)?.stages.find((s) => s.name === stage)?.actions.find((a) => a.name === action);
  if (!run) return refuse("ActionNotFoundException", "The specified action cannot be found.");
  if (run.status !== "InProgress" || run.token !== token) return refuse("InvalidApprovalTokenException", "The approval request already received a response or has expired.");
  // API_ApprovalResult.html: "Minimum length of 0. Maximum length of 512."
  if (summary.length > 512) return refuse("ValidationException", "The comments can be 512 characters at most.");
  const answered: ActionRun = { name: action, status: result === "Approved" ? "Succeeded" : "Failed", summary: `${result}${summary.trim() ? `: ${summary.trim()}` : "."}`, by: whoIs(t) };
  const next = withExecution(t, id, executionId, (e) => ({ ...e, stages: e.stages.map((s) => (s.name === stage ? { ...s, actions: s.actions.map((a) => (a.name === action ? answered : a)) } : s)) }));
  return { topology: advance(next, id), id, authorized: true };
}

/** StopPipelineExecution with `abandon`: API_StopPipelineExecution.html. "Stop and wait" isn't here: the only action that takes time is an approval. */
export function stopExecution(t: AwsTopology, id: string, executionId: string, reason = ""): Result {
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return noPipeline(id);
  const no = may(t, "StopPipelineExecution", p);
  if (no) return { error: no };
  const e = p.executions.find((x) => x.id === executionId);
  if (e?.status !== "InProgress") return refuse("PipelineExecutionNotStoppableException", "Unable to stop the pipeline execution. The execution might already be in a Stopped state, or it might no longer be in progress.");
  if (reason.length > 200) return refuse("ValidationException", "The reason can be 200 characters at most.");
  return { topology: advance(withExecution(t, id, executionId, (x) => halted(x, reason.trim())), id), id, authorized: true };
}

/**
 * Why a stage can't be tried again, or null: API_RetryStageExecution.html and stage-retry.html ("The overall pipeline structure changed after the stage failed").
 * "For a pipeline execution in a Stopped state, the actions in the stage where the execution stopped can be retried", and "an inbound execution that has been stopped" can't (pipelines-stop.html).
 */
export function retryProblem(p: Pipeline, stage: string): AwsError | null {
  if (!p.stages.some((s) => s.name === stage)) return refuse("StageNotFoundException", `The stage was specified in an invalid format or cannot be found: ${stage}.`).error;
  const e = latestIn(p, stage), run = e?.stages.find((s) => s.name === stage), no = (why: string) => refuse("StageNotRetryableException", `Unable to retry. ${why}`).error;
  if (!e || (run!.status !== "Failed" && run!.status !== "Stopped")) return no("The stage contains no failed actions.");
  return e.version === p.version ? null : no("The pipeline was edited after this. Release a change instead.");
}
/** FAILED_ACTIONS, or ALL_ACTIONS: "starting from the first action in the stage". It's the same execution, with the commit it had. */
export function retryStage(t: AwsTopology, id: string, stage: string, all = false): Result {
  const p = t.pipelines.find((x) => x.id === id);
  if (!p) return noPipeline(id);
  const no = may(t, "RetryStageExecution", p, stage) ?? retryProblem(p, stage);
  if (no) return { error: no };
  const next = withExecution(t, id, latestIn(p, stage)!.id, (e) => { const { reason: _was, ...rest } = e; return { ...rest, status: "InProgress", stages: e.stages.map((s) => (s.name === stage ? { ...s, status: "InProgress", actions: all ? [] : s.actions.filter((a) => a.status === "Succeeded") } : s)) }; });
  return { topology: advance(next, id), id, authorized: true };
}

/** For `validate`. A role that's gone since is no problem: the pipeline fails when it runs. */
export const pipelineProblems = (t: AwsTopology): (AwsError | null)[] => t.pipelines.flatMap((p, i) => [isName(p.name) ? null : badName("a pipeline", p.name), t.pipelines.slice(0, i).some((x) => x.name === p.name) ? refuse("PipelineNameInUseException", `Two pipelines are called ${p.name}.`).error : null, tagProblem(p.tags)]);
