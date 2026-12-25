import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { POLICY_EXAMPLES, trustExamples } from "../../../../apps/web/src/aws/policyExamples";

type T = aws.AwsTopology;
function ok(r: aws.Result): T { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return r.topology; }
const ROOT = "arn:aws:iam::123456789012:root", SAM = aws.userArn("sam"), ADMIN = "arn:aws:iam::aws:policy/AdministratorAccess", VPC = "arn:aws:iam::aws:policy/AmazonVPCFullAccess";
const doc = (...Statement: object[]) => JSON.stringify({ Version: "2012-10-17", Statement });
const trust = (AWS: string | string[], more: object = {}) => doc({ Effect: "Allow", Principal: { AWS }, Action: "sts:AssumeRole", ...more });
const maySwitch = (Resource: string, Effect = "Allow") => doc({ Effect, Action: "sts:AssumeRole", Resource });

/** sam and kim, sam signed in, with a policy for sam if given; and roles by name with their trust policies. */
function account(policy: string | undefined, roles: Record<string, string>, rolePolicies: string[] = [VPC]) {
  let t = aws.emptyTopology();
  if (policy) t = ok(aws.createPolicy(t, { name: "own", document: policy }));
  t = ok(aws.createUser(t, { name: "sam", policyArns: policy ? [aws.policyArn("own")] : [] }));
  t = ok(aws.createUser(t, { name: "kim" }));
  for (const [name, trustPolicy] of Object.entries(roles)) t = ok(aws.createRole(t, { name, trustPolicy, policyArns: rolePolicies }));
  return ok(aws.signIn(t, t.iamUsers[0].id));
}
const role = (t: T, name: string) => t.iamRoles.find((r) => r.name === name)!;
const go = (t: T, name = "admin") => aws.assumeRole(t, role(t, name).id);
const why = (r: aws.Result) => r.error?.message;
const vpc = (t: T) => { const r = aws.createVpc(t, { cidr: "10.0.0.0/16" }); return aws.authorize(t, ok(r)); };

describe("who may switch to a role", () => {
  it("the account is trusted: a user needs a policy as well", () => {
    expect(why(go(account(undefined, { admin: trust(ROOT) })))).toBe("User: arn:aws:iam::123456789012:user/sam is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::123456789012:role/admin because no identity-based policy allows the sts:AssumeRole action");
    expect(why(go(account(maySwitch("arn:aws:iam::123456789012:role/admin"), { admin: trust(ROOT) })))).toBeUndefined();
    // "a shortened form": the number alone.
    expect(why(go(account(maySwitch("*"), { admin: trust("123456789012") })))).toBeUndefined();
    // The documented example: roles whose name begins with Test.
    const tests = maySwitch("arn:aws:iam::123456789012:role/Test*");
    expect(why(go(account(tests, { TestRole: trust(ROOT) }), "TestRole"))).toBeUndefined();
    expect(go(account(tests, { admin: trust(ROOT) })).error?.code).toBe("AccessDenied");
  });

  it("the user is trusted by name: nothing else is needed", () => {
    const t = account(undefined, { admin: trust(SAM) });
    expect(why(go(t))).toBeUndefined();
    expect(why(go(ok(aws.signIn(t, t.iamUsers[1].id))))).toBe("User: arn:aws:iam::123456789012:user/kim is not authorized to perform: sts:AssumeRole because no role trust policy allows the sts:AssumeRole action");
  });

  it("a policy of the user isn't enough without the role's trust", () => {
    for (const p of [trust("111122223333"), trust(aws.userArn("kim")), doc({ Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" }, Action: "sts:AssumeRole" }), trust(SAM, { Action: "sts:TagSession" })])
      expect(why(go(account(maySwitch("*"), { admin: p })))).toMatch(/because no role trust policy allows/);
    let t = account(undefined, { admin: trust(aws.userArn("kim")) });
    t = ok(aws.attachUserPolicy(t, t.iamUsers[0].id, ADMIN));
    expect(why(go(t))).toMatch(/because no role trust policy allows/);
  });

  it("one explicit deny in either policy decides", () => {
    expect(why(go(account(maySwitch("*", "Deny"), { admin: trust(SAM) })))).toBe("User: arn:aws:iam::123456789012:user/sam is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::123456789012:role/admin with an explicit deny in an identity-based policy: arn:aws:iam::123456789012:policy/own");
    const both = doc({ Effect: "Allow", Principal: { AWS: ROOT }, Action: "sts:AssumeRole" }, { Effect: "Deny", Principal: { AWS: SAM }, Action: "sts:*" });
    expect(why(go(account(maySwitch("*"), { admin: both })))).toBe("User: arn:aws:iam::123456789012:user/sam is not authorized to perform: sts:AssumeRole with an explicit deny in the role trust policy");
  });

  it("conditions count in both", () => {
    const named = trust(ROOT, { Condition: { StringLike: { "aws:username": "s*" } } });
    const t = account(maySwitch("*"), { admin: named });
    expect(why(go(t))).toBeUndefined();
    const kim = ok(aws.signIn(ok(aws.attachUserPolicy(t, t.iamUsers[1].id, aws.policyArn("own"))), t.iamUsers[1].id));
    expect(why(go(kim))).toMatch(/no role trust policy allows/);
    const tagged = account(doc({ Effect: "Allow", Action: "sts:AssumeRole", Resource: "*", Condition: { StringEquals: { "aws:ResourceTag/team": "net" } } }), { admin: trust(ROOT) });
    expect(why(go(tagged))).toMatch(/no identity-based policy/);
    expect(why(go(ok(aws.setTags(tagged, role(tagged, "admin").id, [{ key: "team", value: "net" }]))))).toBeUndefined();
  });

  it("the root user can't", () => {
    expect(why(go(ok(aws.signIn(account(undefined, { admin: trust(ROOT) }), undefined))))).toBe("You can't switch roles if you sign in as the AWS account root user. Sign in as a user first.");
  });
});

describe("with a role", () => {
  it("the role's permissions count and the user's own don't", () => {
    let t = account(maySwitch("*"), { admin: trust(ROOT) });
    expect(vpc(t)?.code).toBe("UnauthorizedOperation");
    t = ok(go(t));
    expect(vpc(t)).toBeNull();
    // The user may do everything, the role nothing.
    let strong = account(undefined, { empty: trust(ROOT) }, []);
    strong = ok(aws.attachUserPolicy(strong, strong.iamUsers[0].id, ADMIN));
    expect(vpc(strong)).toBeNull();
    strong = ok(go(strong, "empty"));
    expect(vpc(strong)?.message).toBe("You are not authorized to perform this operation. User: arn:aws:sts::123456789012:assumed-role/empty/sam is not authorized to perform: ec2:CreateVpc on resource: arn:aws:ec2:eu-west-2:123456789012:vpc/* because no identity-based policy allows the ec2:CreateVpc action");
    // Switching back needs no permission.
    expect(vpc(ok(aws.switchBack(strong)))).toBeNull();
  });

  it("aws:username isn't there", () => {
    const t = account(undefined, { admin: trust(SAM) }, []);
    const p = ok(aws.createPolicy(t, { name: "sams", document: doc({ Effect: "Allow", Action: "ec2:*", Resource: "*", Condition: { StringEquals: { "aws:username": "sam" } } }) }));
    const both = ok(aws.attachRolePolicy(ok(aws.attachUserPolicy(p, p.iamUsers[0].id, aws.policyArn("sams"))), role(p, "admin").id, aws.policyArn("sams")));
    expect(vpc(both)).toBeNull();
    expect(vpc(ok(go(both)))?.code).toBe("UnauthorizedOperation");
  });

  it("role chaining: the first role asks for the second", () => {
    const roles = { first: trust(SAM), second: trust(ROOT) };
    let t = ok(go(account(maySwitch("*"), roles), "first"));
    // sam may switch to it, but sam's own policies don't count now.
    expect(why(go(t, "second"))).toMatch(/assumed-role\/first\/sam is not authorized to perform: sts:AssumeRole on resource: .*role\/second because no identity-based/);
    t = ok(aws.attachRolePolicy(t, role(t, "first").id, aws.policyArn("own")));
    t = ok(go(t, "second"));
    expect(aws.assumedRole(t)?.name).toBe("second");
    expect([aws.signedInUser(ok(aws.switchBack(t)))?.name, aws.assumedRole(ok(aws.switchBack(t)))]).toEqual(["sam", undefined]);
    // Trusted by the role's ARN, or by the session's.
    for (const p of [aws.roleArn("first"), "arn:aws:sts::123456789012:assumed-role/first/sam"]) {
      const named = ok(go(account(undefined, { first: trust(SAM), second: trust(p) }), "first"));
      expect(why(go(named, "second")), p).toBeUndefined();
      expect(why(go(ok(aws.switchBack(named)), "second")), p).toMatch(/no role trust policy/);
    }
  });

  it("ends when the role or the user goes, or someone else signs in", () => {
    const t = ok(go(account(undefined, { admin: trust(SAM), other: trust(SAM) })));
    const state = (x: T) => [aws.signedInUser(x)?.name, aws.assumedRole(x)?.name, "assumedRole" in x];
    expect(state(t)).toEqual(["sam", "admin", true]);
    expect(state(ok(aws.deleteRole(t, role(t, "admin").id)))).toEqual(["sam", undefined, false]);
    expect(state(ok(aws.deleteRole(t, role(t, "other").id)))).toEqual(["sam", "admin", true]);
    expect(state(ok(aws.deleteUser(t, t.iamUsers[0].id)))).toEqual([undefined, undefined, false]);
    expect(state(ok(aws.deleteUser(t, t.iamUsers[1].id)))).toEqual(["sam", "admin", true]);
    expect(state(ok(aws.signIn(t, t.iamUsers[1].id)))).toEqual(["kim", undefined, false]);
  });

  it("lists who can switch, with the reason", () => {
    const t = account(undefined, { admin: trust(SAM), other: trust(aws.roleArn("admin")) });
    expect(aws.whoCanAssume(t, role(t, "other")).map((x) => [x.actor.identity.name, !x.problem])).toEqual([["sam", false], ["kim", false], ["admin", true]]);
    expect(aws.whoCanAssume(t, role(t, "admin")).map((x) => [x.actor.identity.name, !x.problem])).toEqual([["sam", true], ["kim", false], ["other", false]]);
  });
});

describe("trust policies", () => {
  const base = account(undefined, {});
  const problem = (trustPolicy: string) => { const r = aws.createRole(base, { name: "x", trustPolicy }); return r.error && `${r.error.code}: ${r.error.message}`; };

  it("take the documented forms", () => {
    for (const p of [
      // Both from id_roles_update-role-trust-policy.html and the principal page.
      '{"Version":"2012-10-17","Statement":{"Effect":"Allow","Principal":{"AWS":["arn:aws:iam::111122223333:root","arn:aws:iam::444455556666:root"]},"Action":"sts:AssumeRole"}}',
      '{"Statement":{"Effect":"Allow","Principal":{"AWS":["123456789012","555555555555"]},"Action":"sts:AssumeRole"}}',
      doc({ Effect: "Allow", Principal: { Service: ["opsworks.amazonaws.com", "ec2.amazonaws.com"], AWS: SAM }, Action: ["sts:AssumeRole", "sts:TagSession"] }),
      '{"Version":"2012-10-17","Id":"mine","Statement":[{"Sid":"A1","Effect":"Allow","Principal":{"AWS":"arn:aws:sts::123456789012:assumed-role/x/sam"},"Action":"sts:AssumeRole"}]}',
      ...trustExamples(aws.ACCOUNT_ID, SAM).map((x) => x.document), aws.accountTrustPolicy(),
    ]) expect(problem(p), p).toBeUndefined();
    expect(trustExamples(aws.ACCOUNT_ID)[0].document).toBe(aws.accountTrustPolicy());
    expect(aws.policyDocumentProblem(POLICY_EXAMPLES.find((x) => x.id === "switch")!.document)).toBeNull();
  });

  it("are refused with the reason", () => {
    const s = { Effect: "Allow", Action: "sts:AssumeRole" };
    const wrong: [string, RegExp][] = [
      [doc(s), /needs a Principal/], [doc({ ...s, NotPrincipal: { AWS: SAM } }), /can't have NotPrincipal/], [doc({ ...s, Principal: { AWS: SAM }, Resource: "*" }), /can't have a Resource/],
      [doc({ ...s, Principal: "*" }), /can't have \* as its Principal/], [trust("*"), /can't have \* as its Principal/], [trust("arn:aws:iam::123456789012:user/*"), /wildcard/], [doc({ ...s, Principal: { Service: "*" } }), /can't have \*/],
      [doc({ ...s, Principal: { Federated: "accounts.google.com" } }), /federated/], [doc({ ...s, Principal: { User: SAM } }), /no 'User'/], [doc({ ...s, Principal: {} }), /is an object/], [doc({ ...s, Principal: { AWS: [] } }), /at least one/],
      [trust("arn:aws:iam::123456789012:user/Sam"), /Invalid principal in policy: "AWS":"arn:aws:iam::123456789012:user\/Sam"\. There's no user called Sam/], [trust("arn:aws:iam::123456789012:role/none"), /no role called none/],
      [trust("arn:aws:iam::123456789012:group/devs"), /A group can't be a principal/], [trust("sam"), /Invalid principal/], [trust(base.iamUsers[0].id), /Invalid principal/], [trust("arn:aws:iam::111122223333:user/ann"), /one account/],
      [doc({ ...s, Principal: { Service: "ec2" } }), /"Service":"ec2"/], [trust(SAM, { Condition: { Bool: { "aws:MultiFactorAuthPresent": "true" } } }), /doesn't simulate the condition operator 'Bool'/], ["{", /valid JSON/],
    ];
    for (const [p, message] of wrong) { expect(problem(p), p).toMatch(message); expect(problem(p), p).toMatch(/^MalformedPolicyDocument/); }
    // "Role trust policy length: 2048 characters".
    const long = (n: number) => { const short = trust(SAM, { Sid: "" }).length; return trust(SAM, { Sid: "a".repeat(n - short) }); };
    expect(long(2048)).toHaveLength(2048);
    expect(problem(long(2048))).toBeUndefined();
    expect(problem(long(2049))).toMatch(/^LimitExceeded/);
    // A policy for users still can't have a principal, and needs a resource.
    expect(aws.createPolicy(base, { name: "x", document: trust(SAM) }).error?.message).toMatch(/can't have a Principal/);
    expect(aws.createPolicy(base, { name: "x", document: doc(s) }).error?.message).toMatch(/Resource/);
  });

  it("keep unique ids: a new user with an old name isn't trusted", () => {
    let t = account(undefined, { admin: trust(SAM) });
    const sam = t.iamUsers[0].id;
    expect(role(t, "admin").trustPolicy).toContain(sam);
    expect(aws.trustPolicyText(t, role(t, "admin"))).toBe(trust(SAM));
    t = ok(aws.createUser(ok(aws.deleteUser(t, sam)), { name: "sam" }));
    t = ok(aws.signIn(t, t.iamUsers.find((u) => u.name === "sam")!.id));
    expect(aws.trustPolicyText(t, role(t, "admin"))).toBe(trust(sam));
    expect(why(go(t))).toMatch(/no role trust policy/);
    expect(aws.validate(t)).toEqual([]);
    // Saving it as it's shown is refused; with the ARN again it works.
    expect(aws.updateTrustPolicy(t, role(t, "admin").id, trust(sam)).error?.code).toBe("MalformedPolicyDocument");
    expect(why(go(ok(aws.updateTrustPolicy(t, role(t, "admin").id, trust(SAM)))))).toBeUndefined();
  });
});

describe("roles", () => {
  it("names, quotas and deleting", () => {
    const t = account(maySwitch("*"), { admin: trust(ROOT) }), make = (name: string, more = {}) => aws.createRole(t, { name, trustPolicy: trust(ROOT), ...more });
    expect(role(t, "admin").id).toMatch(/^AROA[A-Z0-9]{17}$/);
    expect([make("Admin"), make(""), make("a b"), make("x".repeat(65)), make("x", { description: "d".repeat(1001) }), make("x", { policyArns: ["arn:aws:iam::aws:policy/None"] })].map((r) => r.error?.code)).toEqual(["EntityAlreadyExists", "InvalidInput", "InvalidInput", "InvalidInput", "InvalidInput", "NoSuchEntity"]);
    expect(make("x".repeat(64), { description: "d".repeat(1000) }).error).toBeUndefined();
    // A user and a role can have the same name.
    expect(make("sam").error).toBeUndefined();
    let many = t;
    for (let i = 0; i < 21; i++) many = ok(aws.createPolicy(many, { name: `p${i}`, document: maySwitch("*") }));
    const arns = (n: number) => Array.from({ length: n }, (_, i) => aws.policyArn(`p${i}`));
    expect(aws.createRole(many, { name: "x", trustPolicy: trust(ROOT), policyArns: arns(20) }).error).toBeUndefined();
    expect(aws.createRole(many, { name: "x", trustPolicy: trust(ROOT), policyArns: arns(21) }).error?.message).toBe("Cannot exceed quota for PoliciesPerRole: 20.");
    // A policy that a role has can't be deleted; a role goes with its policies attached.
    const used = ok(aws.attachRolePolicy(many, role(many, "admin").id, aws.policyArn("p3")));
    expect(aws.deletePolicy(used, used.iamPolicies.find((p) => p.name === "p3")!.id).error?.message).toMatch(/Detach it from admin first/);
    expect(ok(aws.deleteRole(used, role(used, "admin").id)).iamRoles).toEqual([]);
  });

  it("older saves have none", () => {
    const t = aws.normaliseTopology({ region: "eu-west-2" });
    expect([t.iamRoles, aws.assumedRole(t)]).toEqual([[], undefined]);
  });
});
