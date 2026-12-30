// Repositories and pipelines in both exports, both imports and in stacks. The quoted rules and their pages are in pipelineTemplates.ts.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { pipelineTemplate } from "../../../../apps/web/src/aws/templates";
import { survives } from "./roundTrip";

type T = aws.AwsTopology;
const ok = (r: aws.Result): T => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); expect(r.topology.acting).toBeUndefined(); return r.topology; };
const why = (r: aws.Result): string => (r.error ? `${r.error.code}: ${r.error.message}` : "allowed");
const doc = (...Statement: object[]) => JSON.stringify({ Version: "2012-10-17", Statement });

/** The pipeline of this file as a template: `actions` replaces what's after the source, and `more` adds properties. */
const DEPLOY = `          - Name: Change
            ActionTypeId: { Category: Deploy, Owner: AWS, Provider: CloudFormation, Version: "1" }
            Configuration: { ActionMode: CHANGE_SET_REPLACE, StackName: net, ChangeSetName: set, TemplatePath: "Code::template.yaml", RoleArn: !GetAtt Cfn.Arn }
            InputArtifacts: [{ Name: Code }]
          - Name: Execute
            ActionTypeId: { Category: Deploy, Owner: AWS, Provider: CloudFormation, Version: "1" }
            RunOrder: 2
            Configuration: { ActionMode: CHANGE_SET_EXECUTE, StackName: net, ChangeSetName: set }
`;
const role = (name: string, service: string, policy: string) => `  ${name}: { Type: AWS::IAM::Role, Properties: { AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Principal: { Service: ${service}.amazonaws.com }, Action: "sts:AssumeRole" }] }, ManagedPolicyArns: [${policy}] } }\n`;
const SOURCE = `{ RepositoryName: !GetAtt Repo.Name, BranchName: main }`;
const template = ({ actions = DEPLOY, more = "", source = SOURCE, name = "Name: ship", description = "one" } = {}) => `Resources:
  Repo: { Type: AWS::CodeCommit::Repository, Properties: { RepositoryName: network, RepositoryDescription: ${description} } }
  Store: { Type: AWS::S3::Bucket, Properties: { BucketName: artifacts-of-mine } }
  Any: { Type: AWS::IAM::ManagedPolicy, Properties: { PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: Allow, Action: "*", Resource: "*" }] } } }
${role("Cfn", "cloudformation", "!Ref Any")}${role("Service", "codepipeline", "!Ref Any")}  Pipe:
    Type: AWS::CodePipeline::Pipeline
    Properties:
      ${name}
      RoleArn: !GetAtt Service.Arn
      ArtifactStore: { Type: S3, Location: !Ref Store }
${more}      Stages:
        - Name: Source
          Actions:
          - Name: Source
            ActionTypeId: { Category: Source, Owner: AWS, Provider: CodeCommit, Version: "1" }
            Configuration: ${source}
            OutputArtifacts: [{ Name: Code }]
        - Name: Deploy
          Actions:
${actions}`;
const read = (text: string) => aws.parseCloudFormation(text);
const errors = (text: string) => read(text).errors.map((e) => e.message).join("\n");
const notes = (text: string) => read(text).notes.join("\n");
const NET = "Resources:\n  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }\n";
const push = (t: T, content = NET) => ok(aws.putFile(t, t.repositories[0].id, { path: "template.yaml", content }));

describe("exporting a pipeline", () => {
  const t = pipelineTemplate(), bucket = `codepipeline-eu-west-2-${t.pipelines[0].id}`;
  it("comes back from both formats, with a bucket and the permissions for it that the simulation does without", () => {
    const { topology: back } = survives(t), p = back.pipelines[0];
    expect(p).toMatchObject({ name: "shop-network", stages: t.pipelines[0].stages, artifactBucket: bucket, roleArn: t.pipelines[0].roleArn });
    expect(back.buckets.map((b) => b.id)).toEqual([bucket]);
    expect(aws.mayUseArtifacts(t, p.roleArn, bucket)).toBe(false);
    expect(aws.mayUseArtifacts(back, p.roleArn, bucket)).toBe(true);
    // Nothing is added the second time.
    survives(back);
    // The network itself isn't changed.
    expect([t.buckets, t.pipelines[0].artifactBucket]).toEqual([[], undefined]);
  });
  it("works after the import, once the files are pushed", () => {
    let back = survives(t).topology;
    expect(back.pipelines[0].executions).toMatchObject([{ status: "Failed", stages: [{ name: "Source", status: "Failed" }] }]);
    for (const f of t.repositories[0].files) back = ok(aws.putFile(back, back.repositories[0].id, f));
    expect(back.pipelines[0].executions[0]).toMatchObject({ status: "InProgress", stages: [{ status: "Succeeded" }, { actions: [{ name: "CreateChangeSet", status: "Succeeded" }, { name: "ApproveChangeSet", status: "InProgress" }] }] });
  });
  it("uses the bucket that the console would take", () => {
    let own = t;
    for (const name of ["codepipeline-eu-west-2-b", "codepipeline-eu-west-2-a", "another"]) own = ok(aws.createBucket(own, { name }));
    expect(survives(own).topology.pipelines[0].artifactBucket).toBe("codepipeline-eu-west-2-a");
  });
  it("says what it leaves out", () => {
    const text = aws.toCloudFormation(t);
    expect(text).toContain("Left out: the 2 files of the repository shop-network");
    expect(text).toContain("PollForSourceChanges: \"true\"");
    const gone = ok(aws.deleteRole(ok(aws.deletePipeline({ ...t, pipelines: [...t.pipelines, { ...t.pipelines[0], id: "x", name: "other" }] }, "x")), t.iamRoles[0].id));
    for (const x of [aws.toCloudFormation(gone), aws.toTerraform(gone)]) { expect(x).toContain("Left out: the pipeline shop-network"); expect(x).not.toMatch(/AWS::CodePipeline::Pipeline|"aws_codepipeline"/); }
  });
  it("keeps every kind of action and setting", () => {
    let more = t;
    const stages = aws.standardStages({ repositoryName: "elsewhere", stackName: "b", templatePath: "a/b.yaml", roleArn: aws.roleArn("shop-cloudformation"), acknowledgeIam: true, separate: true, approval: {} });
    more = ok(aws.createPipeline(more, { name: "second", stages, roleArn: t.pipelines[0].roleArn }));
    more = ok(aws.setTags(ok(aws.setTags(more, more.pipelines[1].id, [{ key: "Team", value: "net" }])), more.repositories[0].id, [{ key: "Team", value: "code" }]));
    const back = survives(more).topology;
    expect(back.pipelines[1]).toMatchObject({ stages, tags: [{ key: "Team", value: "net" }] });
    expect(back.repositories[0].tags).toEqual([{ key: "Team", value: "code" }]);
  });
});

describe("importing a pipeline", () => {
  it("reads the defaults", () => {
    const r = read(template());
    expect(r.errors).toEqual([]);
    expect(r.topology.pipelines[0].stages).toEqual([{ name: "Source", actions: [{ name: "Source", runOrder: 1, kind: "source", repositoryName: "network" }] }, { name: "Deploy", actions: [
      { name: "Change", runOrder: 1, kind: "change-set", stackName: "net", changeSetName: "set", templatePath: "template.yaml", roleArn: aws.arnOfIdentity(r.topology.iamRoles[0]) }, { name: "Execute", runOrder: 2, kind: "execute", stackName: "net", changeSetName: "set" }] }]);
    expect(notes(template())).not.toMatch(/not simulated|EventBridge|artifacts in the bucket/);
    expect(push(r.topology).stacks).toMatchObject([{ name: "net", status: "CREATE_COMPLETE" }]);
  });
  it("refuses what breaks CodePipeline's rules", () => {
    const deploy = (from: string, to: string) => { expect(DEPLOY).toContain(from); return errors(template({ actions: DEPLOY.replace(from, to) })); };
    expect(errors(template().replace("ArtifactStore: { Type: S3, Location: !Ref Store }", "ExecutionMode: SUPERSEDED"))).toMatch(/ArtifactStore is missing/);
    expect(deploy("[{ Name: Code }]", "[{ Name: Code }, { Name: Other }]")).toMatch(/input artifact Other of the action Change isn't the output artifact/);
    expect(deploy("Code::template", "Other::template")).toMatch(/in the artifact Other, which isn't one of its input artifacts/);
    expect(deploy("Code::template", "template")).toMatch(/two colons/);
    expect(deploy(", ChangeSetName: set, TemplatePath", ", TemplatePath")).toMatch(/needs ChangeSetName/);
    expect(deploy("Name: Execute", "Name: Change")).toMatch(/Two actions of the stage Deploy are called Change/);
    expect(errors(template({ source: "{ BranchName: main }" }))).toMatch(/needs RepositoryName/);
    expect(errors(template().replace("            OutputArtifacts: [{ Name: Code }]\n", ""))).toMatch(/one output artifact/);
    expect(errors(template().replace("Service: codepipeline.", "Service: ec2."))).toMatch(/can't assume the role/);
  });
  it("leaves out what isn't simulated, and says so", () => {
    const left = (text: string) => { const r = read(text); expect([r.errors, r.topology.pipelines]).toEqual([[], []]); return r.notes.join("\n"); };
    const deploy = (from: string, to: string) => left(template({ actions: DEPLOY.replace(from, to) }));
    expect(deploy("CHANGE_SET_REPLACE", "CREATE_UPDATE")).toMatch(/action mode CREATE_UPDATE/);
    expect(deploy("Provider: CloudFormation", "Provider: S3")).toMatch(/Deploy\/AWS\/S3\/1/);
    expect(deploy("StackName: net", "ParameterOverrides: '{}', StackName: net")).toMatch(/ParameterOverrides/);
    expect(deploy("RunOrder: 2", "Region: us-east-1")).toMatch(/another Region/);
    expect(left(template({ source: "{ RepositoryName: network, BranchName: dev }" }))).toMatch(/the branch dev/);
    expect(left(template({ more: "      ExecutionMode: QUEUED\n" }))).toMatch(/QUEUED/);
    expect(left(template({ more: "      DisableInboundStageTransitions: [{ StageName: Deploy, Reason: no }]\n" }))).toMatch(/disabled transitions/);
  });
  it("tells what's different on AWS", () => {
    expect(notes(template({ source: "{ RepositoryName: network, BranchName: main, PollForSourceChanges: false }" }))).toMatch(/only when an EventBridge rule/);
    const only = template().replace(/ManagedPolicyArns: \[!Ref Any\] } }\n {2}Pipe/, "ManagedPolicyArns: [arn:aws:iam::aws:policy/AmazonVPCFullAccess] } }\n  Pipe");
    expect(notes(only)).toMatch(/may not put artifacts in the bucket artifacts-of-mine/);
    expect(notes(template({ actions: `${DEPLOY}          - { Name: Ask, RunOrder: 3, ActionTypeId: { Category: Approval, Owner: AWS, Provider: Manual, Version: "1" }, Configuration: { CustomData: hi, NotificationArn: x } }\n` }))).toMatch(/Ask \(line \d+\): not simulated, so left out: NotificationArn/);
    expect(notes(template({ actions: DEPLOY.replace("StackName: net", "Capabilities: CAPABILITY_IAM, StackName: net") }))).toMatch(/not enough for ones with a name/);
  });
  it("the form knows its own stages from others", () => {
    const settings = { repositoryName: "r", stackName: "s", templatePath: "t.yaml", roleArn: "arn", approval: { comments: "look" } };
    for (const x of [settings, { ...settings, separate: true }, { ...settings, approval: undefined, acknowledgeIam: true, configurationPath: "c.json" }]) expect(aws.standardStages(aws.standardSettings(aws.standardStages(x))!)).toEqual(aws.standardStages(x));
    expect(aws.standardSettings(read(template()).topology.pipelines[0].stages)).toBeUndefined();
  });
});

describe("in a stack", () => {
  const create = (text = template(), t = aws.emptyTopology()) => ok(aws.createStack(t, { name: "ci", template: text, acknowledgeIam: true }));
  const update = (t: T, text: string) => aws.updateStack(t, t.stacks[0].id, { template: text, acknowledgeIam: true });
  it("makes the pipeline, which runs once the stack is there", () => {
    const t = create();
    expect(t.stacks[0].status).toBe("CREATE_COMPLETE");
    expect(t.pipelines[0]).toMatchObject({ version: 1, executions: [{ status: "Failed", trigger: { type: "CreatePipeline" } }] });
    expect(push(t).stacks.map((s) => [s.name, s.status])).toEqual([["ci", "CREATE_COMPLETE"], ["net", "CREATE_COMPLETE"]]);
    // "Ref returns the pipeline name, such as mysta-MyPipeline-A1BCDEFGHIJ2"
    expect(create(template({ name: "Tags: []" })).pipelines[0].name).toMatch(/^ci-Pipe-/);
  });
  it("updates it in place, as UpdatePipeline does, and keeps what's in the repository", () => {
    const before = push(create()), t = ok(update(before, template({ description: "two", actions: DEPLOY.replaceAll("ChangeSetName: set", "ChangeSetName: other") })));
    expect(t.pipelines[0]).toMatchObject({ id: before.pipelines[0].id, version: 2, executions: before.pipelines[0].executions });
    expect(t.pipelines[0].stages[1].actions.map((a) => "changeSetName" in a && a.changeSetName)).toEqual(["other", "other"]);
    expect(t.repositories[0]).toEqual({ ...before.repositories[0], description: "two" });
  });
  it("replaces it for another name", () => {
    const before = create(), t = ok(update(before, template({ name: "Name: sail" })));
    expect(t.pipelines.map((p) => [p.name, p.executions.length])).toEqual([["sail", 1]]);
    expect(t.pipelines[0].id).not.toBe(before.pipelines[0].id);
  });
  it("renames a repository without replacing it", () => {
    const before = push(create()), t = ok(update(before, template().replace("RepositoryName: network", "RepositoryName: networks")));
    expect(t.repositories[0]).toEqual({ ...before.repositories[0], name: "networks" });
    expect(t.pipelines[0].stages[0].actions[0]).toMatchObject({ repositoryName: "networks" });
  });
  it("finds drift in the pipeline, and doesn't look at the repository", () => {
    let t = create();
    const drift = () => aws.detectDrift(t, t.stacks[0].id), resources = () => ok(drift()).stacks[0].drift!.resources;
    expect(resources().Pipe.status).toBe("IN_SYNC");
    expect(resources().Repo.status).toBe("NOT_CHECKED");
    t = ok(aws.updatePipeline(t, t.pipelines[0].id, { roleArn: t.pipelines[0].roleArn, stages: t.pipelines[0].stages.map((s, i) => (i ? { ...s, name: "Ship" } : s)) }));
    expect(resources().Pipe).toMatchObject({ status: "MODIFIED", differences: [{ path: "/Stages" }] });
    t = ok(aws.deletePipeline(t, t.pipelines[0].id));
    expect(resources().Pipe.status).toBe("DELETED");
  });
  it("deletes both, but not what the pipeline deployed", () => {
    const t = push(create()), gone = ok(aws.deleteStack(t, t.stacks[0].id));
    expect([gone.pipelines, gone.repositories, gone.vpcs.length]).toEqual([[], [], 1]);
  });
  it("needs CodePipeline's and CodeCommit's own permissions", () => {
    const as = (actions: string[]) => {
      let t = push(create());
      t = ok(aws.createPolicy(t, { name: "some", document: doc({ Effect: "Allow", Action: actions, Resource: "*" }) }));
      t = ok(aws.createUser(t, { name: "sam", policyArns: [aws.policyArn("some")] }));
      return { ...t, signedInAs: t.iamUsers[0].id };
    };
    const changed = template({ description: "two", actions: DEPLOY.replaceAll("ChangeSetName: set", "ChangeSetName: other") }), result = (actions: string[]) => { const t = ok(update(as(actions), changed)); return `${t.stacks[0].status} ${t.stacks[0].events.map((e) => e.reason ?? "").join(" ")}`; };
    expect(result(["cloudformation:*"])).toMatch(/UPDATE_ROLLBACK_COMPLETE .*codecommit:UpdateRepositoryDescription/);
    expect(result(["cloudformation:*", "codecommit:UpdateRepositoryDescription"])).toMatch(/UPDATE_ROLLBACK_COMPLETE .*codepipeline:UpdatePipeline/);
    expect(result(["cloudformation:*", "codecommit:UpdateRepositoryDescription", "codepipeline:UpdatePipeline"])).toMatch(/UPDATE_ROLLBACK_COMPLETE .*iam:PassRole/);
    // Nothing about creating: it isn't asked for.
    expect(result(["cloudformation:*", "codecommit:UpdateRepositoryDescription", "codepipeline:UpdatePipeline", "iam:PassRole"])).toMatch(/^UPDATE_COMPLETE /);
    const t = as(["cloudformation:*", "codepipeline:GetPipeline"]);
    expect(ok(aws.detectDrift(t, t.stacks[0].id)).stacks[0].drift!.resources.Pipe.status).toBe("IN_SYNC");
  });
  it("lets a pipeline change or delete itself", () => {
    // The pipeline deploys the stack `net`, whose template has the pipeline `inner` that deploys `net` again.
    const t = create(), inner = (change: string) => `Resources:
  Pipe:
    Type: AWS::CodePipeline::Pipeline
    Properties:
      Name: inner
      RoleArn: ${t.pipelines[0].roleArn}
      ArtifactStore: { Type: S3, Location: artifacts-of-mine }
      Stages:
        - Name: Source
          Actions: [{ Name: Source, ActionTypeId: { Category: Source, Owner: AWS, Provider: CodeCommit, Version: "1" }, Configuration: { RepositoryName: network, BranchName: main }, OutputArtifacts: [{ Name: Code }] }]
        - Name: ${change}
          Actions:
${DEPLOY.replaceAll("!GetAtt Cfn.Arn", aws.arnOfIdentity(t.iamRoles[0]))}`;
    const first = push(t, inner("Deploy")), at = (x: T) => x.pipelines.find((p) => p.name === "inner");
    expect(at(first)).toMatchObject({ version: 1, executions: [{ status: "Succeeded" }] });
    // Only the one inside runs: the other one would do the same first.
    const alone = ok(aws.deletePipeline(first, first.pipelines[0].id)), second = push(alone, inner("Again"));
    // "CodePipeline gracefully completes all the running actions and then fails the stages and pipeline executions where the running actions were completed"
    expect(at(second)).toMatchObject({ version: 2, executions: [{ status: "Failed" }, { status: "Succeeded" }] });
    expect(second.stacks.find((s) => s.name === "net")!.status).toBe("UPDATE_COMPLETE");
    const third = push(alone, NET);
    expect(at(third)).toBeUndefined();
    expect(third.vpcs).toHaveLength(1);
  });
  it("UpdateRepositoryName has CodeCommit's refusals", () => {
    const t = ok(aws.createRepository(create(), { name: "taken" })), id = t.repositories[0].id;
    expect(why(aws.updateRepository(t, id, { name: "taken" }))).toMatch(/^RepositoryNameExistsException/);
    expect(why(aws.updateRepository(t, id, { name: "a.git" }))).toMatch(/^InvalidRepositoryNameException/);
    expect(why(aws.updateRepository(t, "none", { name: "a" }))).toMatch(/^RepositoryDoesNotExistException/);
  });
});
