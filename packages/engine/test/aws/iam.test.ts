import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { POLICY_EXAMPLES } from "../../../../apps/web/src/aws/policyExamples";

type T = aws.AwsTopology;
function ok(r: aws.Result): T { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return r.topology; }
const code = (r: aws.Result) => r.error?.code;
const doc = (...Statement: aws.IamStatement[]) => JSON.stringify({ Version: "2012-10-17", Statement });
const problem = (text: string) => aws.policyDocumentProblem(text)?.message ?? "";
const allowAll: aws.IamStatement = { Effect: "Allow", Action: "*", Resource: "*" };
const named = (name: string, ...s: aws.IamStatement[]): aws.NamedPolicy => ({ name, arn: aws.policyArn(name), document: { Version: "2012-10-17", Statement: s } });
const ask = (policies: aws.NamedPolicy[], more: Partial<aws.IamRequest> = {}) => aws.evaluatePolicies(policies, { action: "ec2:CreateVpc", resource: "arn:aws:ec2:eu-west-2:123456789012:vpc/*", region: "eu-west-2", ...more }).decision;
const managed = (name: string) => aws.AWS_MANAGED_POLICIES.find((p) => p.name === name)!.arn;

/** A VPC, and sam signed in with these policies. */
function sam(...policies: (string | aws.IamStatement[])[]) {
  let t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
  const arns = policies.map((p, i) => { if (typeof p === "string") return managed(p); t = ok(aws.createPolicy(t, { name: `own-${i + 1}`, document: doc(...p) })); return aws.policyArn(`own-${i + 1}`); });
  t = ok(aws.createUser(t, { name: "sam", policyArns: arns }));
  t = ok(aws.signIn(t, t.iamUsers[0].id));
  const attempt = (f: (t: T) => aws.Result) => { const r = f(t); return r.error ?? aws.authorize(t, ok(r), r.apiAction); };
  return { t, vpc: t.vpcs[0].id, attempt };
}

describe("policy documents", () => {
  it("take the grammar page's forms", () => {
    for (const s of [
      doc(allowAll), doc({ Sid: "One1", Effect: "Deny", NotAction: ["iam:*", "s3:Get*"], NotResource: "arn:aws:s3:::b/*" }), '{"Statement":{"Effect":"Allow","Action":"ec2:Describe?pcs","Resource":"arn:aws:sqs"}}',
      '{"Version":"2008-10-17","Statement":[{"Effect":"Allow","Action":"s3:*","Resource":"arn:aws:s3:::home/${aws:username}"}]}',
      doc({ ...allowAll, Condition: { StringEqualsIfExists: { "AWS:ResourceTag/Team": ["a", "b"] }, StringNotLike: { "aws:RequestedRegion": "eu-*" } } }),
    ]) expect(problem(s), s).toBe("");
    // The same key in two elements is fine.
    expect(problem(doc(allowAll, allowAll))).toBe("");
  });

  it("are refused as MalformedPolicyDocument otherwise", () => {
    const S = allowAll as unknown as Record<string, unknown>, bad = (s: Record<string, unknown>) => problem(doc(s as unknown as aws.IamStatement));
    expect(aws.policyDocumentProblem("{")?.code).toBe("MalformedPolicyDocument");
    expect(problem("[]")).toMatch(/one JSON object/);
    expect(problem('{"Version":"2024-01-01","Statement":[]}')).toMatch(/^Version/);
    expect(problem('{"Version":"2012-10-17"}')).toMatch(/needs a Statement/);
    expect(problem('{"Version":"2012-10-17","Statement":[]}')).toMatch(/needs a Statement/);
    expect(problem(`{"Id":"x","Statement":${JSON.stringify(allowAll)}}`)).toMatch(/Id/);
    expect(problem('{"Statement":{"Effect":"Allow","Effect":"Deny","Action":"*","Resource":"*"}}')).toMatch(/'Effect' is there twice/);
    expect(bad({ ...S, Principal: "*" })).toMatch(/Principal/);
    expect(bad({ ...S, effect: "Allow" })).toMatch(/no element 'effect'/);
    expect(bad({ ...S, Effect: "allow" })).toMatch(/Allow or Deny/);
    expect(bad({ ...S, Sid: "with space" })).toMatch(/letters/);
    expect(bad({ ...S, NotAction: "*" })).toMatch(/not both/);
    expect(bad({ Effect: "Allow", Action: "*" })).toMatch(/Resource or NotResource/);
    expect(bad({ ...S, Action: [] })).toMatch(/at least one/);
    expect(bad({ ...S, Action: "CreateVpc" })).toMatch(/isn't an action/);
    expect(bad({ ...S, Action: "ec*:CreateVpc" })).toMatch(/isn't an action/);
    expect(bad({ ...S, Resource: "vpc-1" })).toMatch(/isn't a resource/);
    expect(bad({ ...S, Resource: "arn:aws:*:::x" })).toMatch(/service segment/);
    expect(problem(doc({ ...allowAll, Sid: "A" }, { ...allowAll, Sid: "A" }))).toMatch(/Two statements/);
    expect(problem(doc({ ...allowAll, Resource: "arn:aws:s3:::é€" }))).toMatch(/'€'/);
    // What PacketWalk leaves out says so.
    expect(bad({ ...S, Resource: "arn:aws:s3:::${aws:username}/*" })).toMatch(/PacketWalk doesn't simulate policy variables/);
    expect(bad({ ...S, Condition: { IpAddress: { "aws:SourceIp": "192.0.2.0/24" } } })).toMatch(/PacketWalk doesn't simulate the condition operator 'IpAddress'/);
    expect(bad({ ...S, Condition: { StringEquals: { "aws:TagKeys": "a" } } })).toMatch(/PacketWalk doesn't simulate the condition key 'aws:TagKeys'/);
    expect(bad({ ...S, Condition: { StringEquals: { "aws:ResourceTag/": "a" } } })).toMatch(/condition key/);
  });

  it("are 6,144 characters at most, without white space", () => {
    const sized = (n: number) => { const base = doc({ ...allowAll, Resource: "arn:aws:s3:::" }).length; return doc({ ...allowAll, Resource: `arn:aws:s3:::${"a".repeat(n - base)}` }); };
    expect(aws.policyDocumentProblem(sized(6144).replace(/,/g, ",\n   "))).toBeNull();
    expect(aws.policyDocumentProblem(sized(6145))?.code).toBe("LimitExceeded");
  });

  it("the form's examples are fine", () => { for (const x of POLICY_EXAMPLES) expect(problem(x.document), x.label).toBe(""); });

  it("AWS's own policies are complete: each has actions only once", () => {
    const actions = (n: string) => aws.listOf(aws.AWS_MANAGED_POLICIES.find((p) => p.name === n)!.document.Statement).flatMap((s) => aws.listOf(s.Action));
    // Counted on their reference pages.
    expect(actions("AmazonVPCReadOnlyAccess")).toHaveLength(40);
    for (const p of aws.AWS_MANAGED_POLICIES) for (const s of aws.listOf(p.document.Statement)) { const a = aws.listOf(s.Action); expect(new Set(a).size, `${p.name} ${s.Sid}`).toBe(a.length); }
    expect(managed("NetworkAdministrator")).toBe("arn:aws:iam::aws:policy/job-function/NetworkAdministrator");
  });
});

describe("matching", () => {
  it("action names whatever the case, with wildcards", () => {
    // The documented examples.
    expect(aws.actionMatches("IAM:listaccesskeys", "iam:ListAccessKeys")).toBe(true);
    for (const a of ["CreateAccessKey", "DeleteAccessKey", "ListAccessKeys", "UpdateAccessKey"]) expect(aws.actionMatches("iam:*AccessKey*", `iam:${a}`)).toBe(true);
    expect(aws.actionMatches("ec2:Create", "ec2:CreateVpc")).toBe(false);
    expect(aws.actionMatches("ec2:CreateVp?", "ec2:CreateVpc")).toBe(true);
    expect(aws.actionMatches("s3:*", "ec2:CreateVpc")).toBe(false);
  });

  it("ARNs, as in the documented bucket examples", () => {
    const p = "arn:aws:s3:::amzn-s3-demo-bucket/*/test/*", at = (key: string) => aws.resourceMatches(p, `arn:aws:s3:::amzn-s3-demo-bucket/${key}`);
    for (const key of ["1/test/object.jpg", "1/2/test/object.jpg", "1/2/test/3/object.jpg", "1///test///object.jpg", "1/test/"]) expect(at(key), key).toBe(true);
    for (const key of ["1-test/object.jpg", "test/object.jpg", "1/2/test.jpg"]) expect(at(key), key).toBe(false);
  });

  it("a star inside a segment stops at the colon, and a short ARN is completed with stars", () => {
    const vpc = "arn:aws:ec2:eu-west-2:123456789012:vpc/vpc-1";
    for (const p of ["*", "arn:aws:ec2", "arn:aws:ec2:*", "arn:aws:ec2:*:*:vpc/*", "arn:aws:ec2:eu-west-?:123456789012:vpc/vpc-1"]) expect(aws.resourceMatches(p, vpc), p).toBe(true);
    for (const p of ["arn:aws:ec2:eu-*-9:*:vpc/*", "arn:aws:ec2:*:*:subnet/*", "arn:aws:ec2:*:*:VPC/*", "arn:aws:sqs", "arn:aws:ec2:eu*2:vpc/vpc-1"]) expect(aws.resourceMatches(p, vpc), p).toBe(false);
    // An action without a resource needs "*".
    expect(aws.resourceMatches("*", "*")).toBe(true);
    expect(aws.resourceMatches("arn:aws:route53:::hostedzone/*", "*")).toBe(false);
  });
});

describe("evaluation", () => {
  it("nothing is allowed by default, one allow is enough, and one explicit deny beats every allow, in any order", () => {
    const deny: aws.IamStatement = { Effect: "Deny", Action: "ec2:CreateVpc", Resource: "*" };
    expect(ask([])).toBe("implicit-deny");
    expect(ask([named("a", { ...allowAll, Action: "s3:*" })])).toBe("implicit-deny");
    expect(ask([named("a", { ...allowAll, Action: "s3:*" }), named("b", allowAll)])).toBe("allow");
    for (const p of [[named("a", allowAll, deny)], [named("a", deny, allowAll)], [named("a", allowAll), named("b", deny)], [named("b", deny), named("a", allowAll)]]) expect(ask(p)).toBe("explicit-deny");
    expect(aws.evaluatePolicies([named("a", allowAll), named("b", { ...allowAll, Action: "s3:*" }, { ...deny, Sid: "NoVpc" })], { action: "ec2:CreateVpc", resource: "*", region: "eu-west-2" })).toMatchObject({ policy: { name: "b" }, statement: 2, sid: "NoVpc" });
  });

  it("NotAction and NotResource are about everything else", () => {
    // Deny everything but IAM: the documented way to keep IAM working (reference_policies_elements_notaction.html).
    const p = [named("a", allowAll, { Effect: "Deny", NotAction: "iam:*", Resource: "*" })];
    expect(ask(p)).toBe("explicit-deny");
    expect(ask(p, { action: "iam:CreateUser" })).toBe("allow");
    const q = [named("a", { Effect: "Allow", Action: "*", NotResource: "arn:aws:s3:::secret/*" })];
    expect(ask(q)).toBe("allow");
    expect(ask(q, { action: "s3:PutObject", resource: "arn:aws:s3:::secret/a" })).toBe("implicit-deny");
  });

  const when = (Condition: aws.IamStatement["Condition"], more: Partial<aws.IamRequest> = {}) => ask([named("a", { ...allowAll, Condition })], more) === "allow";
  const tag = (key: string, value: string) => ({ resourceTags: [{ key, value }] });
  it("conditions: the documented results for a key that's there, different or missing", () => {
    const key = "aws:ResourceTag/job-category";
    expect(when({ StringEquals: { [key]: "iamuser-admin" } }, tag("job-category", "iamuser-admin"))).toBe(true);
    expect(when({ StringEquals: { [key]: "iamuser-admin" } }, tag("job-category", "dev-ops"))).toBe(false);
    expect(when({ StringEquals: { [key]: "iamuser-admin" } })).toBe(false);
    expect(when({ StringNotEquals: { [key]: "iamuser-admin" } })).toBe(true);
    expect(when({ StringNotLike: { [key]: "iam*" } })).toBe(true);
    // The StringLikeIfExists table.
    const like = { StringLikeIfExists: { [key]: ["t1.*", "t2.*", "m3.*"] } };
    expect([when(like, tag("job-category", "t1.micro")), when(like, tag("job-category", "m2.micro")), when(like)]).toEqual([true, false, true]);
  });
  it("conditions: tag keys ignore case, values don't, and there's OR in a list, AND between keys, NOR when negated", () => {
    expect(when({ StringEquals: { "aws:ResourceTag/TagKey1": "Production" } }, tag("tagkey1", "Production"))).toBe(true);
    expect(when({ StringEquals: { "aws:ResourceTag/TagKey1": "Production" } }, tag("tagkey1", "production"))).toBe(false);
    expect(when({ StringEqualsIgnoreCase: { "aws:ResourceTag/TagKey1": "Production" } }, tag("tagkey1", "production"))).toBe(true);
    expect(when({ StringEquals: { "ec2:ResourceTag/a": ["1", "2"] } }, tag("a", "2"))).toBe(true);
    expect(when({ StringNotEquals: { "aws:ResourceTag/a": ["1", "2"] } }, tag("a", "2"))).toBe(false);
    expect(when({ StringNotEquals: { "aws:ResourceTag/a": ["1", "2"] } }, tag("a", "3"))).toBe(true);
    const both = { StringEquals: { "aws:ResourceTag/a": "1", "aws:RequestTag/b": "2" } };
    expect(when(both, tag("a", "1"))).toBe(false);
    expect(when(both, { ...tag("a", "1"), requestTags: [{ key: "b", value: "2" }] })).toBe(true);
    // ec2: keys are for EC2 only.
    expect(when({ StringEquals: { "ec2:ResourceTag/a": "1" } }, { ...tag("a", "1"), action: "s3:PutBucketTagging" })).toBe(false);
  });
});

describe("users and policies", () => {
  it("names: allowed characters and lengths, and no two that differ only in case", () => {
    const t = ok(aws.createUser(aws.emptyTopology(), { name: "Sam+=,.@_-1" }));
    expect(t.iamUsers[0].id).toMatch(/^AIDA[A-Z0-9]{17}$/);
    expect(code(aws.createUser(t, { name: "sAM+=,.@_-1" }))).toBe("EntityAlreadyExists");
    for (const name of ["", "a b", "a/b", "é", "x".repeat(65)]) expect(code(aws.createUser(t, { name })), name).toBe("InvalidInput");
    expect(code(aws.createUser(t, { name: "x".repeat(64) }))).toBeUndefined();
    const p = ok(aws.createPolicy(t, { name: "x".repeat(128), document: doc(allowAll) }));
    expect(p.iamPolicies[0].id).toMatch(/^ANPA[A-Z0-9]{17}$/);
    expect(code(aws.createPolicy(p, { name: "X".repeat(128), document: doc(allowAll) }))).toBe("EntityAlreadyExists");
    expect(code(aws.createPolicy(p, { name: "x".repeat(129), document: doc(allowAll) }))).toBe("InvalidInput");
    expect(code(aws.createPolicy(p, { name: "y", document: "{}" }))).toBe("MalformedPolicyDocument");
    expect(aws.validate(p)).toEqual([]);
  });

  it("ten policies on a user, which have to exist", () => {
    let t = aws.emptyTopology();
    for (let i = 0; i < 11; i++) t = ok(aws.createPolicy(t, { name: `p${i}`, document: doc(allowAll) }));
    t = ok(aws.createUser(t, { name: "sam", policyArns: Array.from({ length: 10 }, (_, i) => aws.policyArn(`p${i}`)) }));
    const u = t.iamUsers[0].id;
    expect(code(aws.attachUserPolicy(t, u, aws.policyArn("p10")))).toBe("LimitExceeded");
    expect(code(aws.attachUserPolicy(t, u, aws.policyArn("none")))).toBe("NoSuchEntity");
    expect(code(aws.detachUserPolicy(t, u, aws.policyArn("p10")))).toBe("NoSuchEntity");
    expect(code(aws.deletePolicy(t, t.iamPolicies[0].id))).toBe("DeleteConflict");
    t = ok(aws.detachUserPolicy(t, u, aws.policyArn("p0")));
    expect(ok(aws.deletePolicy(t, t.iamPolicies[0].id)).iamPolicies).toHaveLength(10);
  });

  it("an edit makes a new default version, five at most, and the oldest that isn't the default goes", () => {
    let t = ok(aws.createPolicy(aws.emptyTopology(), { name: "p", document: doc(allowAll) }));
    const id = t.iamPolicies[0].id, versions = () => t.iamPolicies[0].versions.map((v) => v.id);
    for (let i = 0; i < 4; i++) t = ok(aws.editPolicy(t, id, doc(allowAll)));
    expect([versions(), t.iamPolicies[0].defaultVersion]).toEqual([[1, 2, 3, 4, 5], 5]);
    t = ok(aws.setDefaultPolicyVersion(t, id, 1));
    t = ok(aws.editPolicy(t, id, doc({ ...allowAll, Effect: "Deny" })));
    expect([versions(), t.iamPolicies[0].defaultVersion]).toEqual([[1, 3, 4, 5, 6], 6]);
    expect(code(aws.setDefaultPolicyVersion(t, id, 2))).toBe("NoSuchEntity");
  });

  it("finds a resource's tags by its ARN, for the policy simulator", () => {
    const t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
    expect(aws.tagsOfArn(t, `arn:aws:ec2:eu-west-2:123456789012:vpc/${t.vpcs[0].id}`)).toEqual([{ key: "Name", value: "app" }]);
    expect(aws.tagsOfArn(t, "*")).toBeUndefined();
  });

  it("older saves have neither, and are the root user", () => {
    const t = aws.normaliseTopology({ region: "eu-west-2" });
    expect([t.iamUsers, t.iamPolicies, aws.signedInUser(t)]).toEqual([[], [], undefined]);
  });
});

describe("whether an edit goes through", () => {
  it("the root user may do everything, a new user nothing", () => {
    const s = sam();
    const root = ok(aws.signIn(s.t, undefined));
    expect(aws.authorize(root, ok(aws.deleteVpc(root, s.vpc)))).toBeNull();
    expect(s.attempt((t) => aws.createVpc(t, { cidr: "10.1.0.0/16" }))).toEqual({
      code: "UnauthorizedOperation",
      message: "You are not authorized to perform this operation. User: arn:aws:iam::123456789012:user/sam is not authorized to perform: ec2:CreateVpc on resource: arn:aws:ec2:eu-west-2:123456789012:vpc/* because no identity-based policy allows the ec2:CreateVpc action",
    });
    expect(s.attempt((t) => aws.createHostedZone(t, { name: "a.example", vpcId: s.vpc }))).toEqual({ code: "AccessDenied", message: "User: arn:aws:iam::123456789012:user/sam is not authorized to perform: route53:CreateHostedZone because no identity-based policy allows the route53:CreateHostedZone action" });
    // Signing in is no action, so nobody is ever stuck.
    expect(s.attempt((t) => aws.signIn(t, undefined))).toBeNull();
  });

  it("an explicit deny names its policy, also against AdministratorAccess", () => {
    const s = sam("AdministratorAccess", [{ Effect: "Deny", Action: "ec2:DeleteVpc", Resource: "*" }]);
    expect(s.attempt((t) => aws.createVpc(t, { cidr: "10.1.0.0/16" }))).toBeNull();
    expect(s.attempt((t) => aws.deleteVpc(t, s.vpc))?.message).toBe(`You are not authorized to perform this operation. User: arn:aws:iam::123456789012:user/sam is not authorized to perform: ec2:DeleteVpc on resource: arn:aws:ec2:eu-west-2:123456789012:vpc/${s.vpc} with an explicit deny in an identity-based policy: arn:aws:iam::123456789012:policy/own-2`);
  });

  it("AWS's policies: what each can and can't do", () => {
    const tries: Record<string, (t: T) => aws.Result> = {
      vpc: (t) => aws.createVpc(t, { name: "b", cidr: "10.1.0.0/16" }), tgw: (t) => aws.createTransitGateway(t, {}), bucket: (t) => aws.createBucket(t, { name: "shop-data" }), user: (t) => aws.createUser(t, { name: "kim" }),
      zone: (t) => aws.createHostedZone(t, { name: "a.example", vpcId: t.vpcs[0].id }), dx: (t) => aws.createDxGateway(t, { name: "dx" }), tg: (t) => aws.createTargetGroup(t, { name: "web", vpcId: t.vpcs[0].id, port: 80 }),
    };
    const can = (p: string) => { const s = sam(p); return Object.keys(tries).filter((k) => !s.attempt(tries[k])).join(" "); };
    expect(can("AdministratorAccess")).toBe("vpc tgw bucket user zone dx tg");
    expect(can("AmazonEC2FullAccess")).toBe("vpc tgw tg");
    expect(can("AmazonVPCFullAccess")).toBe("vpc");
    expect(can("AmazonVPCReadOnlyAccess")).toBe("");
    expect(can("IAMFullAccess")).toBe("user");
    expect(can("NetworkAdministrator")).toBe("vpc tgw zone dx tg");
  });

  it("tags on something new need ec2:CreateTags as well, and no tags don't", () => {
    const s = sam([{ Effect: "Allow", Action: "ec2:CreateVpc", Resource: "*" }]);
    expect(s.attempt((t) => aws.createVpc(t, { cidr: "10.1.0.0/16" }))).toBeNull();
    expect(s.attempt((t) => aws.createVpc(t, { name: "b", cidr: "10.1.0.0/16" }))?.message).toMatch(/perform: ec2:CreateTags on/);
    // The documented policy: tagging only while creating.
    const only = sam([{ Effect: "Allow", Action: ["ec2:CreateVpc"], Resource: "*" }, { Effect: "Allow", Action: ["ec2:CreateTags"], Resource: "arn:aws:ec2:eu-west-2:123456789012:*/*", Condition: { StringEquals: { "ec2:CreateAction": "CreateVpc" } } }]);
    expect(only.attempt((t) => aws.createVpc(t, { name: "b", cidr: "10.1.0.0/16" }))).toBeNull();
    expect(only.attempt((t) => aws.setTags(t, only.vpc, []))?.message).toMatch(/ec2:DeleteTags/);
    expect(only.attempt((t) => aws.setTags(t, only.vpc, [{ key: "Name", value: "x" }]))?.message).toMatch(/ec2:CreateTags/);
  });

  it("the VPC guide's example: only route tables tagged Purpose=Test", () => {
    const s = sam([{ Effect: "Allow", Action: ["ec2:DeleteRouteTable", "ec2:CreateRoute", "ec2:ReplaceRoute", "ec2:DeleteRoute"], Resource: "arn:aws:ec2:*:*:route-table/*", Condition: { StringEquals: { "ec2:ResourceTag/Purpose": "Test" } } }]);
    let t = ok(aws.createRouteTable(s.t, { vpcId: s.vpc, name: "a" }));
    t = ok(aws.createRouteTable(t, { vpcId: s.vpc, name: "b" }));
    const [a, b] = t.routeTables.slice(1).map((r) => r.id);
    t = ok(aws.setTags(t, a, [{ key: "Purpose", value: "Test" }]));
    expect(aws.authorize(t, ok(aws.deleteRouteTable(t, a)))).toBeNull();
    expect(aws.authorize(t, ok(aws.deleteRouteTable(t, b)))?.code).toBe("UnauthorizedOperation");
    // Nobody can tag their way in: what counts is the tag before the change.
    expect(aws.authorize(t, ok(aws.setTags(t, b, [{ key: "Purpose", value: "Test" }])))?.message).toMatch(/CreateTags/);
  });

  it("the Region of a request: London, and us-east-1 for IAM", () => {
    // "If you create a policy that denies access to all services if the requested Region is not us-west-2, then IAM calls always fail."
    const s = sam("AdministratorAccess", [{ Effect: "Deny", Action: "*", Resource: "*", Condition: { StringNotEquals: { "aws:RequestedRegion": "eu-west-2" } } }]);
    expect(s.attempt((t) => aws.createVpc(t, { cidr: "10.1.0.0/16" }))).toBeNull();
    expect(s.attempt((t) => aws.createUser(t, { name: "kim" }))?.message).toMatch(/iam:CreateUser on resource: arn:aws:iam::123456789012:user\/kim with an explicit deny/);
  });

  it("someone with IAM rights can give themselves the rest", () => {
    const s = sam("IAMFullAccess");
    expect(s.attempt((t) => aws.attachUserPolicy(t, t.iamUsers[0].id, managed("AdministratorAccess")))).toBeNull();
    // Deleting the signed-in user goes back to the root user.
    expect(aws.signedInUser(ok(aws.deleteUser(s.t, s.t.iamUsers[0].id)))).toBeUndefined();
    expect(ok(aws.deleteUser(s.t, s.t.iamUsers[0].id)).signedInAs).toBeUndefined();
  });
});
