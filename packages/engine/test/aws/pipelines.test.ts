// CodeCommit, CodePipeline, service roles and change sets for new stacks. The quoted rules and their pages are in codeCommit.ts, codePipeline.ts, serviceRoles.ts and changeSets.ts.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { pipelineTemplate } from "../../../../apps/web/src/aws/templates";

type T = aws.AwsTopology;
const ok = (r: aws.Result): { t: T; id: string } => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); expect(r.topology.acting).toBeUndefined(); return { t: r.topology, id: r.id! }; };
const why = (r: aws.Result): string => (r.error ? `${r.error.code}: ${r.error.message}` : "allowed");
const doc = (...Statement: object[]) => JSON.stringify({ Version: "2012-10-17", Statement });
const trusts = (Service: string) => doc({ Effect: "Allow", Principal: { Service }, Action: "sts:AssumeRole" });
const VPC_POLICY = "arn:aws:iam::aws:policy/AmazonVPCFullAccess", DEPLOY = aws.roleArn("deploy");
const NET = (cidr = "10.0.0.0/16", tag = "one") => `Parameters:
  Tag: { Type: String, Default: ${tag} }
Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties: { CidrBlock: ${cidr}, Tags: [{ Key: Name, Value: !Ref Tag }] }
`;

/** A repository with a template, and a role for CloudFormation that may change VPCs. */
function repo(template = NET()): T {
  let t = ok(aws.createRole(aws.emptyTopology(), { name: "deploy", trustPolicy: trusts(aws.CLOUDFORMATION), policyArns: [VPC_POLICY] })).t;
  t = ok(aws.createRepository(t, { name: "network" })).t;
  return push(t, template);
}
/** What the Update form sends: every parameter. */
const two = { template: NET(), parameters: { Tag: "two" } };
const push = (t: T, content: string, path = "template.yaml") => ok(aws.putFile(t, t.repositories[0].id, { path, content })).t;
const settings: aws.StandardPipeline = { repositoryName: "network", stackName: "net", templatePath: "template.yaml", roleArn: DEPLOY, approval: { comments: "Look at the change set first" } };
const pipeline = (t = repo(), more: Partial<aws.StandardPipeline> = {}, roleArn?: string) => ok(aws.createPipeline(t, { name: "net", stages: aws.standardStages({ ...settings, ...more }), roleArn })).t;
const p = (t: T) => t.pipelines[0];
const brief = (e: aws.PipelineExecution) => [e.status, ...e.stages.map((s) => `${s.name} ${s.status}: ${s.actions.map((a) => `${a.name} ${a.status}`).join(", ")}`)];
const runs = (t: T) => p(t).executions.map(brief);
const summary = (t: T, i = 0) => p(t).executions[i].stages.at(-1)!.actions.at(-1)!.summary!;
/** Answers the approval of the execution that waits for one. */
function answer(t: T, result: "Approved" | "Rejected" = "Approved", comments = ""): aws.Result {
  for (const e of p(t).executions) for (const s of e.stages) for (const a of s.actions) if (a.token) return aws.answerApproval(t, p(t).id, { executionId: e.id, stage: s.name, action: a.name, token: a.token, result, summary: comments });
  throw new Error("Nothing waits for an answer.");
}
const WAITS = ["InProgress", "Source Succeeded: Source Succeeded", "Deploy InProgress: CreateChangeSet Succeeded, ApproveChangeSet InProgress"];
const DONE = ["Succeeded", "Source Succeeded: Source Succeeded", "Deploy Succeeded: CreateChangeSet Succeeded, ApproveChangeSet Succeeded, ExecuteChangeSet Succeeded"];

describe("a repository", () => {
  it("has a name by CodeCommit's rules, once", () => {
    const t = ok(aws.createRepository(aws.emptyTopology(), { name: "My.repo_1-x" })).t;
    expect(why(aws.createRepository(t, { name: "My.repo_1-x" }))).toMatch(/^RepositoryNameExistsException/);
    expect(why(aws.createRepository(t, { name: "my.repo_1-x" }))).toBe("allowed");
    for (const name of ["", "a b", "x.git", "a/b", "a".repeat(101)]) expect(why(aws.createRepository(t, { name })), name).toMatch(/^InvalidRepositoryNameException/);
    expect(aws.validate(t)).toEqual([]);
  });
  it("makes a commit for each change of a file", () => {
    const t = repo(), id = t.repositories[0].id, put = (path: string, content: string, u = t) => aws.putFile(u, id, { path, content });
    expect(t.repositories[0].commits).toMatchObject([{ message: "Added template.yaml", author: "root", path: "template.yaml" }]);
    expect(t.repositories[0].commits[0].id).toMatch(/^[0-9a-f]{40}$/);
    expect(why(put("template.yaml", NET()))).toMatch(/^SameFileContentException/);
    for (const path of ["", "/x", "a//b", "a/../b", "a/", `${"d/".repeat(21)}x`]) expect(why(put(path, "x")), path).toMatch(/^InvalidPathException/);
    expect(why(put(`${"d/".repeat(20)}x`, "x"))).toBe("allowed");
    expect(why(put("template.yaml/x", "x"))).toMatch(/^DirectoryNameConflictsWithFileNameException/);
    expect(why(put("net", "x", push(t, "x", "net/a.yaml")))).toMatch(/^FileNameConflictsWithDirectoryNameException/);
    // "Empty files cannot be added to the repository with this API": API_PutFile.html
    for (const path of ["template.yaml", "new.yaml"]) expect(why(put(path, ""))).toMatch(/^FileContentRequiredException/);
    expect(why(aws.putFile(t, id, { path: "nothing" }))).toMatch(/^FileDoesNotExistException/);
    const gone = ok(aws.putFile(t, id, { path: "template.yaml" })).t.repositories[0];
    expect([gone.files, gone.commits.length]).toEqual([[], 2]);
  });
});

describe("a change set for a new stack", () => {
  const start = () => ok(aws.createNewStackChangeSet(aws.emptyTopology(), { stackName: "net", name: "first", template: NET() }));
  it("makes a stack in REVIEW_IN_PROGRESS without template or resources, which executing it creates", () => {
    const { t, id } = start(), s = t.stacks[0];
    expect([s.id, s.status, s.template, s.resources, t.vpcs]).toEqual([id, "REVIEW_IN_PROGRESS", "", [], []]);
    expect(s.changeSets![0].changes.map((c) => [c.action, c.logicalId])).toEqual([["Add", "Vpc"]]);
    const n = ok(aws.executeChangeSet(t, id, s.changeSets![0].id)).t, now = n.stacks[0];
    expect([n.stacks.length, now.id, now.status, now.changeSets, n.vpcs.length]).toEqual([1, id, "CREATE_COMPLETE", undefined, 1]);
    expect(now.events.map((e) => e.status)).toEqual(["REVIEW_IN_PROGRESS", "CREATE_IN_PROGRESS", "CREATE_IN_PROGRESS", "CREATE_COMPLETE", "CREATE_COMPLETE"]);
    // Then it's a stack like any other.
    expect(ok(aws.updateStack(n, id, two)).t.stacks[0].status).toBe("UPDATE_COMPLETE");
  });
  it("isn't for a stack that exists, and the stack can't be updated before", () => {
    const { t, id } = start();
    expect(why(aws.createNewStackChangeSet(t, { stackName: "net", name: "other", template: NET() }))).toMatch(/^AlreadyExists/);
    expect(why(aws.createStack(t, { name: "net", template: NET() }))).toMatch(/^AlreadyExists/);
    expect(why(aws.updateStack(t, id, { template: NET() }))).toMatch(/has no resources yet/);
    expect(why(aws.createChangeSet(t, id, { name: "second", template: NET("10.1.0.0/16") }))).toBe("allowed");
    expect([aws.canUpdate(t.stacks[0]), aws.canCheckDrift(t.stacks[0])]).toEqual([false, false]);
    expect(ok(aws.deleteStack(t, id)).t.stacks[0].status).toBe("DELETE_COMPLETE");
  });
  it("is rolled back when creating fails", () => {
    const bad = `${NET()}  Subnet: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.9.0.0/24 } }\n`;
    const { t, id } = ok(aws.createNewStackChangeSet(aws.emptyTopology(), { stackName: "net", name: "first", template: bad }));
    const n = ok(aws.executeChangeSet(t, id, t.stacks[0].changeSets![0].id)).t;
    expect([n.stacks[0].status, n.vpcs]).toEqual(["ROLLBACK_COMPLETE", []]);
  });
});

describe("a service role of a stack", () => {
  /** kim may work with stacks and pass roles if `pass`, and nothing else. */
  function kim(pass: object[] = [{ Effect: "Allow", Action: "iam:PassRole", Resource: "*" }], rolePolicies = [VPC_POLICY], trust = trusts(aws.CLOUDFORMATION)): T {
    let t = ok(aws.createRole(aws.emptyTopology(), { name: "deploy", trustPolicy: trust, policyArns: rolePolicies })).t;
    t = ok(aws.createPolicy(t, { name: "stacks", document: doc({ Effect: "Allow", Action: "cloudformation:*", Resource: "*" }, ...pass) })).t;
    t = ok(aws.createUser(t, { name: "kim", policyArns: [aws.policyArn("stacks")] })).t;
    return ok(aws.signIn(t, t.iamUsers[0].id)).t;
  }
  const make = (t: T, roleArn: string | undefined = DEPLOY) => aws.createStack(t, { name: "net", template: NET(), roleArn });
  it("is used instead of the user's permissions, from then on, and by others too", () => {
    let t = kim();
    expect(ok(aws.createStack(t, { name: "net", template: NET() })).t.stacks[0].status).toBe("ROLLBACK_COMPLETE");
    t = ok(make(t)).t;
    expect([t.stacks[0].status, t.stacks[0].roleArn, t.vpcs.length]).toEqual(["CREATE_COMPLETE", DEPLOY, 1]);
    // "regardless of whether those users have the iam:PassRole permission or not".
    t = ok(aws.editPolicy(t, t.iamPolicies[0].id, doc({ Effect: "Allow", Action: "cloudformation:*", Resource: "*" }))).t;
    expect(why(aws.createStack(t, { name: "other", template: NET(), roleArn: DEPLOY }))).toBe(`AccessDenied: User: ${aws.userArn("kim")} is not authorized to perform: iam:PassRole on resource: ${DEPLOY} because no identity-based policy allows the iam:PassRole action`);
    t = ok(aws.updateStack(t, t.stacks[0].id, two)).t;
    expect([t.stacks[0].status, aws.nameOf(t.vpcs[0])]).toEqual(["UPDATE_COMPLETE", "two"]);
    expect(ok(aws.deleteStack(t, t.stacks[0].id)).t.vpcs).toEqual([]);
  });
  it("limits an administrator to what the role may do", () => {
    const t = kim(undefined, []);
    const s = ok(make(ok(aws.signIn(t, undefined)).t)).t.stacks[0];
    expect(s.status).toBe("ROLLBACK_COMPLETE");
    expect(s.resources[0].reason).toContain("User: arn:aws:sts::123456789012:assumed-role/deploy/AWSCloudFormation is not authorized to perform: ec2:CreateVpc");
  });
  it("has to exist, trust CloudFormation, and be passed to it", () => {
    expect(why(make(kim(undefined, undefined, trusts("ec2.amazonaws.com"))))).toMatch(/^ValidationError: .*its trust policy doesn't let cloudformation.amazonaws.com/);
    expect(why(make(kim(), aws.roleArn("nobody")))).toMatch(/there's no such role/);
    // The documented condition, for this service and for another one.
    const only = (service: string) => [{ Effect: "Allow", Action: "iam:PassRole", Resource: "*", Condition: { StringEquals: { "iam:PassedToService": service } } }];
    expect(why(make(kim(only("cloudformation.amazonaws.com"))))).toBe("allowed");
    expect(why(make(kim(only("cloudwatch.amazonaws.com"))))).toMatch(/iam:PassRole/);
    const deny = JSON.parse(trusts(aws.CLOUDFORMATION)).Statement[0];
    expect(why(make(kim(undefined, undefined, doc(deny, { ...deny, Effect: "Deny" }))))).toMatch(/trust policy/);
  });
  it("of a change set counts when it's executed", () => {
    // Made by the root user without a role, updated by kim with one.
    let t = kim();
    const id = t.signedInAs;
    t = ok(aws.createStack(ok(aws.signIn(t, undefined)).t, { name: "net", template: NET() })).t;
    t = ok(aws.signIn(t, id)).t;
    expect(ok(aws.updateStack(t, t.stacks[0].id, two)).t.stacks[0].status).toBe("UPDATE_ROLLBACK_COMPLETE");
    const s = t.stacks[0];
    t = ok(aws.createChangeSet(t, s.id, { ...two, name: "c", roleArn: DEPLOY })).t;
    expect(t.stacks[0].roleArn).toBeUndefined();
    t = ok(aws.executeChangeSet(t, s.id, t.stacks[0].changeSets![0].id)).t;
    expect([t.stacks[0].status, t.stacks[0].roleArn]).toEqual(["UPDATE_COMPLETE", DEPLOY]);
  });
});

describe("a pipeline", () => {
  it("starts when it's made, waits for the approval, and then creates the stack", () => {
    let t = pipeline();
    expect(runs(t)).toEqual([WAITS]);
    expect(p(t).executions[0]).toMatchObject({ trigger: { type: "CreatePipeline", detail: aws.ROOT_ARN }, version: 1, commit: { message: "Added template.yaml" } });
    expect([t.stacks[0].status, t.vpcs]).toEqual(["REVIEW_IN_PROGRESS", []]);
    t = ok(answer(t, "Approved", "Fine")).t;
    expect(runs(t)).toEqual([DONE]);
    expect(p(t).executions[0].stages[1].actions[1]).toEqual({ name: "ApproveChangeSet", status: "Succeeded", summary: "Approved: Fine", by: aws.ROOT_ARN });
    expect([t.stacks[0].status, t.stacks[0].roleArn, t.vpcs.length]).toEqual(["CREATE_COMPLETE", DEPLOY, 1]);
    expect(aws.validate(t)).toEqual([]);
  });
  it("runs again for a push, and updates the stack", () => {
    let t = push(ok(answer(pipeline())).t, NET("10.0.0.0/16", "two"));
    expect(runs(t)).toEqual([WAITS, DONE]);
    expect(p(t).executions[0].trigger.type).toBe("CloudWatchEvent");
    expect(aws.nameOf(t.vpcs[0])).toBe("one");
    t = ok(answer(t)).t;
    expect([t.stacks[0].status, aws.nameOf(t.vpcs[0])]).toEqual(["UPDATE_COMPLETE", "two"]);
  });
  it("stops at a rejection, and nothing changes", () => {
    const t = ok(answer(pipeline(), "Rejected", "Too big")).t;
    expect(runs(t)).toEqual([["Failed", WAITS[1], "Deploy Failed: CreateChangeSet Succeeded, ApproveChangeSet Failed"]]);
    expect([summary(t), t.vpcs]).toEqual(["Rejected: Too big", []]);
  });
  it("needs no approval if it has none", () => {
    expect(runs(pipeline(repo(), { approval: undefined }))[0].slice(0, 1)).toEqual(["Succeeded"]);
  });
  it("takes an answer once, of at most 512 characters", () => {
    const t = pipeline(), e = p(t).executions[0], input = { executionId: e.id, stage: "Deploy", action: "ApproveChangeSet", token: e.stages[1].actions[1].token!, result: "Approved" as const };
    expect(why(aws.answerApproval(ok(answer(t)).t, p(t).id, input))).toMatch(/^InvalidApprovalTokenException/);
    expect(why(aws.answerApproval(t, p(t).id, { ...input, token: "no" }))).toMatch(/^InvalidApprovalTokenException/);
    expect(why(aws.answerApproval(t, p(t).id, { ...input, action: "no" }))).toMatch(/^ActionNotFoundException/);
    expect(why(aws.answerApproval(t, p(t).id, { ...input, stage: "no" }))).toMatch(/^StageNotFoundException/);
    expect(why(aws.answerApproval(t, p(t).id, { ...input, summary: "x".repeat(513) }))).toMatch(/^ValidationException/);
    expect(why(aws.answerApproval(t, p(t).id, { ...input, summary: "x".repeat(512) }))).toBe("allowed");
  });
  it("reads parameters from a template configuration file", () => {
    const first = push(repo(), '{ "Parameters": { "Tag": "prod" } }', "prod.json");
    expect(aws.nameOf(ok(answer(pipeline(first, { configurationPath: "prod.json" }))).t.vpcs[0])).toBe("prod");
    for (const [text, reason] of [["{", "isn't JSON"], ['{ "Tags": {} }', "doesn't simulate that"], ['{ "Parameters": { "Tag": 1 } }', "has to be an object with a text"], ['{ "Parameters": { "Nope": "1" } }', "no parameters called Nope"]])
      expect(summary(pipeline(push(repo(), text, "prod.json"), { configurationPath: "prod.json" })), text).toContain(reason);
  });
  it("takes a template of up to 1 MB, which a request can't", () => {
    const big = (n: number) => `${NET()}# ${"x".repeat(n)}\n`;
    expect(why(aws.createStack(aws.emptyTopology(), { name: "big", template: big(60_000) }))).toMatch(/51200 at most/);
    expect(runs(ok(answer(pipeline(repo(big(60_000))))).t)).toEqual([DONE]);
    expect(summary(pipeline(repo(big(1_048_576))))).toMatch(/1 MB at most/);
  });
  it("fails on a template that isn't there or isn't right, and an empty repository", () => {
    expect(summary(pipeline(repo(), { templatePath: "other.yaml" }))).toBe("The commit has no file other.yaml.");
    expect(summary(pipeline(repo("Resources: {}")))).toMatch(/^ValidationError/);
    const t = repo(), empty = { ...t, repositories: [{ ...t.repositories[0], files: [], commits: [] }] };
    expect(runs(pipeline(empty))).toEqual([["Failed", "Source Failed: Source Failed"]]);
    // A stack whose creation was rolled back "can only be deleted".
    const bad = `${NET()}  Subnet: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.9.0.0/24 } }\n`;
    const failed = ok(answer(pipeline(repo(bad)))).t;
    expect([summary(failed), failed.vpcs]).toEqual([expect.stringMatching(/^The stack net is in ROLLBACK_COMPLETE. Failed to create: Subnet/), []]);
    expect(summary(push(failed, NET()))).toMatch(/ROLLBACK_COMPLETE, and can't be updated/);
  });
  it("goes on without changing anything when the change set is empty", () => {
    const before = ok(answer(pipeline())).t, t = ok(answer(ok(aws.startPipeline(before, p(before).id)).t)).t;
    expect(runs(t)).toEqual([DONE, DONE]);
    expect(p(t).executions[0].trigger).toEqual({ type: "StartPipelineExecution", detail: aws.ROOT_ARN });
    expect(summary(t)).toMatch(/Nothing was executed/);
    expect(t.vpcs).toEqual(before.vpcs);
    expect(t.stacks[0].status).toBe("CREATE_COMPLETE");
  });
});

describe("several executions of a pipeline", () => {
  const two = NET("10.0.0.0/16", "two"), three = NET("10.0.0.0/16", "three");
  it("wait in front of a locked stage, and the newest overtakes", () => {
    let t = push(push(pipeline(), two), three);
    expect(runs(t).map((x) => x[0])).toEqual(["InProgress", "Superseded", "InProgress"]);
    expect(runs(t)[0]).toEqual(["InProgress", "Source Succeeded: Source Succeeded"]);
    expect(aws.waitsFor(p(t), p(t).executions[0])?.name).toBe("Deploy");
    // The approval is still about the change set of the first commit.
    t = ok(answer(t)).t;
    expect(aws.nameOf(t.vpcs[0])).toBe("one");
    expect(runs(t)).toEqual([WAITS, ["Superseded", WAITS[1]], DONE]);
    expect(aws.nameOf(ok(answer(t)).t.vpcs[0])).toBe("three");
  });
  it("with a stage for each step, a new execution replaces the change set that waits for an approval", () => {
    let t = push(pipeline(repo(), { separate: true }), two);
    expect(runs(t)).toEqual([
      ["InProgress", "Source Succeeded: Source Succeeded", "ChangeSet Succeeded: CreateChangeSet Succeeded"],
      ["InProgress", "Source Succeeded: Source Succeeded", "ChangeSet Succeeded: CreateChangeSet Succeeded", "Approval InProgress: ApproveChangeSet InProgress"],
    ]);
    t = ok(answer(t)).t;
    // Approved for "one", and "two" was executed.
    expect(aws.nameOf(t.vpcs[0])).toBe("two");
    expect(runs(t).map((x) => x[0])).toEqual(["InProgress", "Succeeded"]);
    // The second one's change set was executed by the first, so its own turn finds none.
    expect(summary(ok(answer(t)).t)).toMatch(/^ChangeSetNotFound/);
  });
  it("can be stopped, which unlocks the stage", () => {
    let t = push(pipeline(), two);
    const [second, first] = p(t).executions;
    t = ok(aws.stopExecution(t, p(t).id, first.id, "Not this one")).t;
    expect(runs(t)).toEqual([WAITS, ["Stopped", WAITS[1], "Deploy Stopped: CreateChangeSet Succeeded, ApproveChangeSet Abandoned"]]);
    expect(why(aws.stopExecution(t, p(t).id, first.id))).toMatch(/^PipelineExecutionNotStoppableException/);
    expect(why(aws.stopExecution(t, p(t).id, second.id, "x".repeat(201)))).toMatch(/^ValidationException/);
  });
  it("can be tried again from where one failed or was stopped", () => {
    const failed = ok(answer(pipeline(), "Rejected")).t, id = p(failed).id;
    expect(runs(ok(aws.retryStage(failed, id, "Deploy")).t)).toEqual([WAITS]);
    const all = ok(aws.retryStage(failed, id, "Deploy", true)).t;
    expect(runs(all)).toEqual([WAITS]);
    expect(all.stacks[0].changeSets![0].id).not.toBe(failed.stacks[0].changeSets![0].id);
    expect(runs(ok(answer(all)).t)).toEqual([DONE]);
    const waiting = pipeline();
    expect(runs(ok(aws.retryStage(ok(aws.stopExecution(waiting, p(waiting).id, p(waiting).executions[0].id)).t, p(waiting).id, "Deploy")).t)).toEqual([WAITS]);
    expect(why(aws.retryStage(failed, id, "Source"))).toMatch(/^StageNotRetryableException/);
    expect(why(aws.retryStage(failed, id, "Nope"))).toMatch(/^StageNotFoundException/);
    // It's the same execution, with the commit it had.
    expect(ok(aws.retryStage(failed, id, "Deploy")).t.pipelines[0].executions[0].commit).toEqual(p(failed).executions[0].commit);
    // Another execution entered the stage: the first can't be tried again.
    expect(why(aws.retryStage(ok(answer(push(failed, two))).t, id, "Deploy"))).toMatch(/no failed actions/);
  });
  it("fail when the pipeline is edited, and can't be tried again then", () => {
    const t = push(pipeline(), two), n = ok(aws.updatePipeline(t, p(t).id, { roleArn: p(t).roleArn, stages: aws.standardStages({ ...settings, approval: undefined }) })).t;
    expect(runs(n).map((x) => x[0])).toEqual(["Failed", "Failed"]);
    expect([p(n).version, n.vpcs]).toEqual([2, []]);
    expect(why(aws.retryStage(n, p(n).id, "Deploy"))).toMatch(/^StageNotRetryableException: .*edited/);
    expect(aws.nameOf(ok(aws.startPipeline(n, p(n).id)).t.vpcs[0])).toBe("two");
  });
  it("keeps the last ten", () => {
    let t = pipeline(repo(), { approval: undefined });
    for (let i = 0; i < 12; i++) t = push(t, NET("10.0.0.0/16", `t${i}`));
    expect(p(t).executions.length).toBe(10);
    expect(aws.nameOf(t.vpcs[0])).toBe("t11");
  });
});

describe("the structure of a pipeline", () => {
  const stages = aws.standardStages(settings), problem = (s: aws.PipelineStage[]) => aws.structureProblem(repo(), s)?.message ?? "";
  const change = (i: number, more: object) => stages.map((s, k) => (k === i ? { ...s, ...more } : s));
  it("follows CodePipeline's rules", () => {
    expect(problem(stages)).toBe("");
    expect(problem(aws.standardStages({ ...settings, separate: true }))).toBe("");
    expect(problem(stages.slice(0, 1))).toMatch(/at least two stages/);
    expect(problem([stages[1], stages[0]])).toMatch(/can contain source actions only/);
    expect(problem([...stages, { name: "Again", actions: stages[0].actions }])).toMatch(/only the first stage/);
    expect(problem(change(1, { name: "Source" }))).toMatch(/must be unique/);
    expect(problem(change(1, { name: "a stage" }))).toMatch(/can't be the name of a stage/);
    expect(problem(change(1, { actions: [] }))).toMatch(/at least one action/);
    expect(problem(change(1, { actions: [stages[1].actions[0], stages[1].actions[0]] }))).toMatch(/within a stage must be unique/);
    for (const runOrder of [0, 1.5, -1, 1000]) expect(problem(change(1, { actions: [{ ...stages[1].actions[0], runOrder }] })), String(runOrder)).toMatch(/run order/);
    expect(problem(change(1, { actions: [{ ...stages[1].actions[0], runOrder: 999 }] }))).toBe("");
    // "Maximum length of the action configuration value: 1000 characters": limits.html
    for (const [length, wrong] of [[1000, ""], [1001, "Each value in the configuration of an action has 1000 characters at most, and ApproveChangeSet has a longer one."]] as const) expect(problem(aws.standardStages({ ...settings, approval: { comments: "x".repeat(length) } }))).toBe(wrong);
    expect(problem(aws.standardStages({ ...settings, roleArn: aws.roleArn("nobody") }))).toMatch(/doesn't exist/);
  });
  it("runs actions with the same run order side by side", () => {
    const both = change(1, { actions: stages[1].actions.map((a) => (a.kind === "approval" ? { ...a, runOrder: 1 } : a)) });
    const t = ok(aws.createPipeline(repo(), { name: "net", stages: both })).t;
    expect(runs(t)).toEqual([WAITS]);
  });
  it("has a name of its own", () => {
    const t = pipeline(), again = (name: string) => why(aws.createPipeline(t, { name, stages, roleArn: p(t).roleArn }));
    expect(again("net")).toMatch(/^PipelineNameInUseException/);
    expect(again("a b")).toMatch(/^InvalidStructureException/);
    expect(again("a.b@c-d_e")).toBe("allowed");
  });
});

describe("whose permissions count", () => {
  /** dana may only use the repository, and omar only answer this approval. */
  function team(t = pipeline()): { t: T; as: (name: string) => T } {
    const user = (u: T, name: string, action: string, resource: string) => ok(aws.createUser(ok(aws.createPolicy(u, { name: `${name}-policy`, document: doc({ Effect: "Allow", Action: action, Resource: resource }) })).t, { name, policyArns: [aws.policyArn(`${name}-policy`)] })).t;
    const all = user(user(t, "dana", "codecommit:*", "arn:aws:codecommit:eu-west-2:123456789012:network"), "omar", "codepipeline:PutApprovalResult", "arn:aws:codepipeline:eu-west-2:123456789012:net/Deploy/ApproveChangeSet");
    return { t: all, as: (name) => ok(aws.signIn(all, all.iamUsers.find((x) => x.name === name)!.id)).t };
  }
  it("who may push changes the network without any permission for it, and who may approve needs no other", () => {
    const { as } = team(ok(answer(pipeline())).t);
    let t = as("dana");
    expect(aws.createVpc(t, { cidr: "10.5.0.0/16" }).error ?? aws.authorize(t, ok(aws.createVpc(t, { cidr: "10.5.0.0/16" })).t)).toMatchObject({ code: "UnauthorizedOperation" });
    t = push(t, NET("10.0.0.0/16", "two"));
    expect(t.repositories[0].commits[0].author).toBe("dana");
    expect(why(answer(t))).toMatch(/^AccessDeniedException: User: arn:aws:iam::123456789012:user\/dana is not authorized to perform: codepipeline:PutApprovalResult on resource: arn:aws:codepipeline:eu-west-2:123456789012:net\/Deploy\/ApproveChangeSet/);
    expect(why(aws.startPipeline(t, p(t).id))).toMatch(/codepipeline:StartPipelineExecution/);
    t = ok(aws.signIn(t, t.iamUsers.find((x) => x.name === "omar")!.id)).t;
    expect(why(aws.putFile(t, t.repositories[0].id, { path: "x", content: "x" }))).toMatch(/^AccessDeniedException: .*codecommit:PutFile/);
    t = ok(answer(t)).t;
    expect(aws.nameOf(t.vpcs[0])).toBe("two");
    expect(p(t).executions[0].stages[1].actions[1].by).toBe(aws.userArn("omar"));
  });
  it("the service role needs what the pages of its actions say, for each step", () => {
    const allowed = JSON.parse(pipeline().iamPolicies[0].versions[0].document) as { Statement: { Action: string[] }[] };
    const without = (...gone: string[]) => {
      let t = ok(aws.createPolicy(repo(), { name: "less", document: JSON.stringify({ ...allowed, Statement: allowed.Statement.map((s) => ({ ...s, Action: s.Action.filter((a) => !gone.includes(a)) })).filter((s) => s.Action.length) }) })).t;
      t = ok(aws.createRole(t, { name: "less", trustPolicy: trusts(aws.CODEPIPELINE), policyArns: [aws.policyArn("less")] })).t;
      return pipeline(t, {}, aws.roleArn("less"));
    };
    expect(runs(without())).toEqual([WAITS]);
    expect(summary(without("codecommit:GetBranch"))).toMatch(/^Could not access the CodeCommit repository network. .*assumed-role\/less\/[0-9a-f-]{36} is not authorized to perform: codecommit:GetBranch/);
    expect(summary(without("cloudformation:CreateChangeSet"))).toMatch(/not authorized to perform: cloudformation:CreateChangeSet/);
    expect(summary(without("iam:PassRole"))).toMatch(/not authorized to perform: iam:PassRole/);
    expect(summary(ok(answer(without("cloudformation:ExecuteChangeSet"))).t)).toMatch(/not authorized to perform: cloudformation:ExecuteChangeSet/);
  });
  it("CloudFormation's role decides about the resources, also when the root user approves", () => {
    let t = pipeline();
    t = ok(aws.detachRolePolicy(t, t.iamRoles.find((r) => r.name === "deploy")!.id, VPC_POLICY)).t;
    t = ok(answer(t)).t;
    expect([t.stacks[0].status, t.vpcs]).toEqual(["ROLLBACK_COMPLETE", []]);
    expect(t.stacks[0].resources[0].reason).toContain("assumed-role/deploy/AWSCloudFormation is not authorized to perform: ec2:CreateVpc");
    expect(runs(t)[0][0]).toBe("Failed");
  });
  it("making one needs iam:PassRole for the service role, and a new role needs more", () => {
    const { t, as } = team(), stages = p(t).stages, roleArn = p(t).roleArn, create = (u: T, arn?: string) => aws.createPipeline(u, { name: "second", stages, roleArn: arn });
    expect(why(create(as("dana"), roleArn))).toMatch(/codepipeline:CreatePipeline/);
    const may = (...Statement: object[]) => { const u = as("dana"); return ok(aws.editPolicy(u, u.iamPolicies.find((x) => x.name === "dana-policy")!.id, doc({ Effect: "Allow", Action: "codepipeline:*", Resource: "*" }, ...Statement))).t; };
    expect(why(create(may(), roleArn))).toMatch(/iam:PassRole/);
    const pass = { Effect: "Allow", Action: "iam:PassRole", Resource: "*", Condition: { StringEquals: { "iam:PassedToService": "codepipeline.amazonaws.com" } } };
    expect(why(create(may(pass), roleArn))).toBe("allowed");
    expect(why(create(may(pass)))).toMatch(/^AccessDenied: .*iam:Create/);
    expect(why(create(may(pass), DEPLOY))).toMatch(/^InvalidStructureException: CodePipeline can't assume the role deploy/);
  });
  it("fails when its service role is gone", () => {
    let t = pipeline();
    t = ok(aws.deleteRole(t, t.iamRoles.find((r) => r.name !== "deploy")!.id)).t;
    expect(summary(push(ok(answer(t, "Rejected")).t, "x"))).toMatch(/doesn't exist/);
  });
});

describe("in a member account", () => {
  it("what the pipeline makes belongs to that account", () => {
    let t = ok(aws.createOrganization(ok(aws.createUser(aws.emptyTopology(), { name: "sam", policyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"] })).t)).t;
    const attempt = (action: (v: T) => aws.Result) => { t = aws.mergeAccount(t, ok(action(aws.accountView(t))).t); };
    attempt((v) => aws.createAccount(v, { name: "dev", email: "dev@example.com" }));
    attempt((v) => aws.signIn(v, v.iamUsers[0].id));
    const member = t.organization!.accounts[1].id;
    attempt((v) => aws.assumeRole(v, t.iamRoles.find((r) => r.ownerId === member)!.id));
    attempt((v) => aws.createRole(v, { name: "deploy", trustPolicy: trusts(aws.CLOUDFORMATION), policyArns: [VPC_POLICY] }));
    attempt((v) => aws.createRepository(v, { name: "network" }));
    attempt((v) => aws.putFile(v, v.repositories[0].id, { path: "template.yaml", content: NET() }));
    attempt((v) => aws.createPipeline(v, { name: "net", stages: aws.standardStages({ ...settings, roleArn: aws.roleArn("deploy", member) }) }));
    expect(runs(t)).toEqual([WAITS]);
    attempt((v) => answer(v));
    expect(runs(t)).toEqual([DONE]);
    expect([...t.vpcs, ...t.stacks, ...t.pipelines, ...t.repositories].map((x) => x.ownerId)).toEqual([member, member, member, member]);
    expect(t.acting).toBeUndefined();
    expect(aws.validate(t)).toEqual([]);
  });
});

describe("the gallery's network", () => {
  it("is the same each time, and waits for an approval", () => {
    const t = pipelineTemplate();
    expect(pipelineTemplate()).toEqual(t);
    expect(runs(t)).toEqual([WAITS, DONE]);
    expect(t.stacks[0].changeSets![0].changes.map((c) => [c.action, c.logicalId])).toEqual([["Add", "DataSubnet"]]);
    expect(t.subnets.map(aws.nameOf)).toEqual(["shop-app"]);
    const as = (name: string) => ok(aws.signIn(t, t.iamUsers.find((x) => x.name === name)!.id)).t;
    expect(why(answer(as("dana")))).toMatch(/PutApprovalResult/);
    expect(ok(answer(as("omar"))).t.subnets.map(aws.nameOf)).toEqual(["shop-app", "shop-data"]);
    expect(why(aws.putFile(as("dana"), t.repositories[0].id, { path: "README.md", content: "x" }))).toBe("allowed");
  });
});
