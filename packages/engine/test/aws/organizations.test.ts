import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { POLICY_EXAMPLES, SCP_EXAMPLES } from "../../../../apps/web/src/aws/policyExamples";

type T = aws.AwsTopology;
const ADMIN = "arn:aws:iam::aws:policy/AdministratorAccess";
const doc = (...Statement: object[]) => JSON.stringify({ Version: "2012-10-17", Statement });
const deny = (Action: string | string[], more: object = {}) => doc({ Effect: "Deny", Action, Resource: "*", ...more });
const allow = (Action: string | string[], more: object = {}) => doc({ Effect: "Allow", Action, Resource: "*", ...more });

/** The store's `attempt`: the action runs on the account's part, is authorized, and goes back into the whole. */
function attempt(t: T, action: (t: T) => aws.Result): { t: T; id?: string; error?: aws.AwsError } {
  const view = aws.accountView(t), r = action(view);
  if (r.error) return { t, error: r.error };
  const refused = aws.authorize(view, r.topology, r.apiAction);
  return refused ? { t, error: refused } : { t: aws.mergeAccount(t, r.topology), id: r.id };
}
class Net {
  t: T = aws.emptyTopology();
  go(action: (t: T) => aws.Result): string { const r = attempt(this.t, action); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); this.t = r.t; return r.id ?? ""; }
  no(action: (t: T) => aws.Result): string { const r = attempt(this.t, action); return r.error ? `${r.error.code}: ${r.error.message}` : "allowed"; }
  get o() { return this.t.organization!; }
  get view() { return aws.accountView(this.t); }
  account(name: string) { return this.go((t) => aws.createAccount(t, { name, email: `${name}@example.com` })); }
  unit(name: string, parentId = this.o.rootId) { return this.go((t) => aws.createOrganizationalUnit(t, { name, parentId })); }
  scp(name: string, document: string, ...targets: string[]) { const id = this.go((t) => aws.createScp(t, { name, document })); for (const x of targets) this.go((t) => aws.attachScp(t, id, x)); return id; }
  only(name: string, document: string, target: string) { const id = this.scp(name, document, target); this.go((t) => aws.detachScp(t, aws.FULL_AWS_ACCESS.id, target)); return id; }
  /** sam, an administrator of the management account, with the role in a member account. */
  enter(account: string) { this.go((t) => aws.signIn(t, this.t.iamUsers.find((u) => u.name === "sam")!.id)); this.go((t) => aws.assumeRole(t, this.t.iamRoles.find((r) => r.ownerId === account)!.id)); }
  root() { this.go((t) => aws.signIn(t, undefined)); }
}
function net() {
  const n = new Net();
  n.go(aws.createOrganization);
  n.go((t) => aws.createUser(t, { name: "sam", policyArns: [ADMIN] }));
  return n;
}
const vpc = (cidr = "10.0.0.0/16") => (t: T) => aws.createVpc(t, { cidr });
const ask = (n: Net, account: string, action: string) => aws.evaluateScps(n.o, account, { action, resource: "*", region: "eu-west-2" }).decision;

describe("an organization", () => {
  it("starts with a root, the management account and FullAWSAccess on both", () => {
    const n = net();
    expect(n.o.accounts.map((a) => [a.id, a.parentId])).toEqual([[aws.ACCOUNT_ID, n.o.rootId]]);
    expect([n.o.rootId, aws.ACCOUNT_ID].map((x) => aws.attachedScps(n.o, x).map((p) => p.name))).toEqual([["FullAWSAccess"], ["FullAWSAccess"]]);
    expect(n.o.id).toMatch(/^o-[a-z0-9]{10,32}$/);
    expect(n.o.rootId).toMatch(/^r-[0-9a-z]{4,32}$/);
    expect(n.no(aws.createOrganization)).toMatch(/^AlreadyInOrganizationException/);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("needs an organization for everything else", () => {
    const n = new Net();
    expect(n.no((t) => aws.createAccount(t, { name: "dev", email: "dev@example.com" }))).toMatch(/^AWSOrganizationsNotInUseException/);
  });

  it("nests OUs five deep, with ids in the documented form", () => {
    const n = net();
    let at = n.o.rootId;
    for (let k = 1; k <= 5; k++) at = n.unit(`level-${k}`, at);
    expect(at).toMatch(/^ou-[0-9a-z]{4,32}-[a-z0-9]{8,32}$/);
    expect(n.no((t) => aws.createOrganizationalUnit(t, { name: "level-6", parentId: at }))).toMatch(/^ConstraintViolationException: OU_DEPTH_LIMIT_EXCEEDED/);
    expect(n.no((t) => aws.createOrganizationalUnit(t, { name: "level-1", parentId: n.o.rootId }))).toMatch(/^DuplicateOrganizationalUnitException/);
    expect(n.no((t) => aws.createOrganizationalUnit(t, { name: "x", parentId: "ou-none" }))).toMatch(/^ParentNotFoundException/);
    expect(n.no((t) => aws.deleteOrganizationalUnit(t, n.o.units[0].id))).toMatch(/^OrganizationalUnitNotEmptyException/);
    n.go((t) => aws.deleteOrganizationalUnit(t, at));
    expect(n.o.attachments.some((a) => a.targetId === at)).toBe(false);
  });

  it("makes accounts in the root, each with an administrator role that trusts the management account", () => {
    const n = net(), dev = n.account("dev");
    expect(dev).toMatch(/^\d{12}$/);
    expect(n.o.accounts[1].parentId).toBe(n.o.rootId);
    const role = n.t.iamRoles[0];
    expect([role.name, role.ownerId, role.policyArns]).toEqual(["OrganizationAccountAccessRole", dev, [ADMIN]]);
    expect(aws.trustPolicyText(n.t, role)).toContain(`arn:aws:iam::${aws.ACCOUNT_ID}:root`);
    // It isn't in the management account, so it isn't on its Roles page.
    expect(n.view.iamRoles).toEqual([]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("checks names, addresses and the quota of ten accounts", () => {
    const n = net();
    const add = (name: string, email: string, roleName?: string) => n.no((t) => aws.createAccount(t, { name, email, roleName }));
    for (const e of ["a@b.c", "dev.example.com", "a@b@example.com", "a b@example.com", ".dev@example.com", "dev@example", "dev@-example.com", "dev@exam_ple.com", `${"d".repeat(60)}@example.com`]) expect(add("dev", e), e).toMatch(/^InvalidInputException/);
    expect(add("", "dev@example.com")).toMatch(/^InvalidInputException/);
    expect(add("d".repeat(51), "dev@example.com")).toMatch(/^InvalidInputException/);
    expect(add("dev", "dev@example.com", "AWSServiceRoleForX")).toMatch(/INVALID_ROLE_NAME/);
    for (let k = 1; k <= 9; k++) n.account(`a${k}`);
    expect(add("other", "A1@example.com")).toMatch(/^EMAIL_ALREADY_EXISTS/);
    expect(add("other", "other@example.com")).toMatch(/ACCOUNT_NUMBER_LIMIT_EXCEEDED/);
  });

  it("moves, closes and lets go of accounts", () => {
    const n = net(), dev = n.account("dev"), work = n.unit("Workloads");
    n.go((t) => aws.moveAccount(t, dev, work));
    expect(aws.pathTo(n.o, dev)).toEqual([n.o.rootId, work, dev]);
    expect(n.no((t) => aws.moveAccount(t, dev, work))).toMatch(/^DuplicateAccountException/);
    expect(n.no((t) => aws.moveAccount(t, dev, "ou-none"))).toMatch(/^DestinationParentNotFoundException/);
    n.enter(dev);
    n.go(vpc());
    n.root();
    expect(n.no(aws.deleteOrganization)).toMatch(/^OrganizationNotEmptyException/);
    expect(n.no((t) => aws.closeAccount(t, aws.ACCOUNT_ID))).toMatch(/CANNOT_CLOSE_MANAGEMENT_ACCOUNT/);
    n.go((t) => aws.closeAccount(t, dev));
    expect([n.t.vpcs, n.t.subnets, n.t.routeTables, n.t.securityGroups, n.t.networkAcls, n.t.iamRoles].map((x) => x.length)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(n.t.iamUsers).toHaveLength(1);
    expect(n.no((t) => aws.closeAccount(t, dev))).toMatch(/^AccountAlreadyClosedException/);
    expect(n.no(aws.deleteOrganization)).toMatch(/^OrganizationNotEmptyException/);
    expect(aws.validate(n.t)).toEqual([]);
    n.go((t) => aws.skipClosurePeriod(t, dev));
    n.go(aws.deleteOrganization);
    expect("organization" in n.t).toBe(false);
  });
});

describe("resources live in accounts", () => {
  it("each account sees and counts its own", () => {
    const n = net(), dev = n.account("dev");
    for (let k = 0; k < 5; k++) n.go(vpc(`10.${k}.0.0/16`));
    expect(n.no(vpc("10.9.0.0/16"))).toMatch(/^VpcLimitExceeded/);
    n.enter(dev);
    expect(n.view.vpcs).toEqual([]);
    // The same block again, and a quota of its own.
    const own = n.go(vpc("10.0.0.0/16"));
    expect(n.view.vpcs.map((v) => [v.id, v.ownerId])).toEqual([[own, dev]]);
    expect([...n.view.routeTables, ...n.view.securityGroups, ...n.view.networkAcls].every((r) => r.ownerId === dev)).toBe(true);
    // What another account has isn't there.
    expect(n.no((t) => aws.deleteVpc(t, n.t.vpcs.find((v) => !v.ownerId)!.id))).toMatch(/^InvalidVpcID.NotFound/);
    n.go(aws.switchBack);
    expect(n.view.vpcs).toHaveLength(5);
    expect(n.t.vpcs).toHaveLength(6);
    expect(aws.validate(n.t)).toEqual([]);
    expect(aws.normaliseTopology(JSON.parse(JSON.stringify(n.t)))).toEqual(n.t);
    expect("whole" in n.t).toBe(false);
  });

  it("names of users, roles and policies are the account's own, and so are their ARNs", () => {
    const n = net(), dev = n.account("dev");
    n.go((t) => aws.createPolicy(t, { name: "net", document: allow("ec2:*") }));
    n.enter(dev);
    n.go((t) => aws.createPolicy(t, { name: "net", document: allow("s3:*") }));
    const arn = `arn:aws:iam::${dev}:policy/net`;
    expect(aws.managedPolicies(n.view)[0].arn).toBe(arn);
    n.go((t) => aws.createUser(t, { name: "sam", policyArns: [arn] }));
    const sam = n.view.iamUsers[0];
    expect(aws.policiesOf(n.view, sam).map((p) => JSON.stringify(p.document))).toEqual([allow("s3:*")]);
    expect(n.no((t) => aws.attachUserPolicy(t, sam.id, aws.policyArn("net")))).toMatch(/^NoSuchEntity/);
    n.go((t) => aws.signIn(t, sam.id));
    expect(aws.currentAccountId(n.t)).toBe(dev);
    expect(n.no(vpc())).toBe(`UnauthorizedOperation: You are not authorized to perform this operation. User: arn:aws:iam::${dev}:user/sam is not authorized to perform: ec2:CreateVpc on resource: arn:aws:ec2:eu-west-2:${dev}:vpc/* because no identity-based policy allows the ec2:CreateVpc action`);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("bucket names and public addresses are shared by all accounts", () => {
    const n = net(), dev = n.account("dev");
    n.go((t) => aws.createBucket(t, { name: "packetwalk-logs" }));
    n.go((t) => aws.allocateAddress(t, {}));
    n.enter(dev);
    expect(n.no((t) => aws.createBucket(t, { name: "packetwalk-logs" }))).toMatch(/^BucketAlreadyExists/);
    n.go((t) => aws.allocateAddress(t, {}));
    n.go((t) => aws.allocateAddress(t, {}));
    expect(new Set(n.t.elasticIps.map((e) => e.publicIp)).size).toBe(3);
  });

  it("an instance doesn't read another account's bucket", () => {
    const n = net(), dev = n.account("dev");
    n.go((t) => aws.createBucket(t, { name: "packetwalk-logs" }));
    n.enter(dev);
    n.go((t) => aws.createBucket(t, { name: "packetwalk-dev" }));
    const v = n.go(vpc()), s = n.go((t) => aws.createSubnet(t, { vpcId: v, cidr: "10.0.1.0/24", az: "eu-west-2a" }));
    const table = n.view.vpcs[0].mainRouteTableId;
    n.go((t) => aws.createVpcEndpoint(t, { service: "s3", vpcId: v, routeTableIds: [table] }));
    const i = n.go((t) => aws.runInstance(t, { subnetId: s, name: "a" }));
    const list = (b: string) => aws.runAwsCommand(n.t, i, `aws s3 ls s3://${b}`, 0).lines!.join("\n");
    expect(list("packetwalk-dev")).toMatch(/it worked/);
    expect(list("packetwalk-logs")).toMatch(/AccessDenied[\s\S]*belongs to another account, management/);
    expect(list("packetwalk-none")).toMatch(/NoSuchBucket/);
  });

  it("without member accounts the network is what it was", () => {
    const n = new Net();
    expect(aws.accountView(n.t)).toBe(n.t);
    n.go(aws.createOrganization);
    expect(aws.accountView(n.t)).toBe(n.t);
    n.go(vpc());
    expect("ownerId" in n.t.vpcs[0]).toBe(false);
  });

  it("the exports are one account's, with its own number left out", () => {
    const n = net(), dev = n.account("dev");
    n.go(vpc("10.1.0.0/16"));
    n.enter(dev);
    n.go(vpc("10.2.0.0/16"));
    n.go((t) => aws.createPolicy(t, { name: "x", document: doc({ Effect: "Allow", Action: "sts:AssumeRole", Resource: `arn:aws:iam::${dev}:role/a` }) }));
    for (const text of [aws.toCloudFormation(n.view), aws.toTerraform(n.view)]) {
      expect(text).toContain("10.2.0.0/16");
      expect(text).not.toContain("10.1.0.0/16");
      expect(text).not.toContain(dev);
      // The role made by Organizations trusts the management account, which is another one than the template's.
      expect(text).toContain(`arn:aws:iam::${aws.ACCOUNT_ID}:root`);
    }
  });
});

describe("switching to a role in another account", () => {
  it("takes a policy of the user and the role's trust", () => {
    const n = net(), dev = n.account("dev");
    const kim = n.go((t) => aws.createUser(t, { name: "kim" }));
    const role = n.t.iamRoles[0].id;
    expect(n.no((t) => aws.assumeRole(t, role))).toMatch(/root user/);
    n.go((t) => aws.signIn(t, kim));
    expect(n.no((t) => aws.assumeRole(t, role))).toBe(`AccessDenied: User: arn:aws:iam::123456789012:user/kim is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::${dev}:role/OrganizationAccountAccessRole because no identity-based policy allows the sts:AssumeRole action`);
    n.enter(dev);
    expect(aws.currentAccountId(n.t)).toBe(dev);
    expect(aws.actorOf(n.view)!.arn).toBe(`arn:aws:sts::${dev}:assumed-role/OrganizationAccountAccessRole/sam`);
    // The example policy for it.
    n.root();
    n.go((t) => aws.createPolicy(t, { name: "members", document: POLICY_EXAMPLES.find((x) => x.id === "members")!.document }));
    n.go((t) => aws.attachUserPolicy(t, kim, aws.policyArn("members")));
    n.go((t) => aws.signIn(t, kim));
    expect(n.no((t) => aws.assumeRole(t, role))).toBe("allowed");
  });

  it("a user named in the trust policy still needs one of their own, unlike in the same account", () => {
    const n = net(), dev = n.account("dev");
    const kim = n.go((t) => aws.createUser(t, { name: "kim" }));
    n.enter(dev);
    const trust = doc({ Effect: "Allow", Principal: { AWS: aws.userArn("kim") }, Action: "sts:AssumeRole" });
    const role = n.go((t) => aws.createRole(t, { name: "guests", trustPolicy: trust }));
    // Kept as kim's unique ID, though kim is in the other account.
    expect(n.t.iamRoles.find((r) => r.id === role)!.trustPolicy).toContain(kim);
    expect(aws.trustPolicyText(n.view, n.view.iamRoles.find((r) => r.id === role)!)).toContain(aws.userArn("kim"));
    n.go((t) => aws.signIn(t, kim));
    expect(n.no((t) => aws.assumeRole(t, role))).toMatch(/because no identity-based policy allows the sts:AssumeRole action$/);
    n.root();
    n.go((t) => aws.attachUserPolicy(t, kim, ADMIN));
    n.go((t) => aws.signIn(t, kim));
    expect(n.no((t) => aws.assumeRole(t, role))).toBe("allowed");
  });

  it("a member account's own :root means that account, not the management account", () => {
    const n = net(), dev = n.account("dev");
    n.enter(dev);
    const role = n.go((t) => aws.createRole(t, { name: "own", trustPolicy: aws.accountTrustPolicy(dev) }));
    n.go(aws.switchBack);
    expect(n.no((t) => aws.assumeRole(t, role))).toMatch(/because no role trust policy allows/);
  });
});

describe("service control policies: the documented scenarios", () => {
  /** Root with Sandbox (A, B) and Workloads (Test: D, Production: E). */
  function tree() {
    const n = net();
    const [a, b, d, e] = ["a", "b", "d", "e"].map((x) => n.account(x));
    const sandbox = n.unit("Sandbox"), workloads = n.unit("Workloads"), test = n.unit("Test", workloads), production = n.unit("Production", workloads);
    for (const [x, to] of [[a, sandbox], [b, sandbox], [d, test], [e, production]]) n.go((t) => aws.moveAccount(t, x, to));
    return { n, a, b, d, e, sandbox, workloads, test, production };
  }
  it("1: a deny counts for everything below it", () => {
    const { n, a, b, sandbox } = tree();
    n.scp("no-s3", deny("s3:*"), sandbox);
    n.scp("no-ec2", deny("ec2:*"), b);
    expect([a, b].map((x) => ["s3:CreateBucket", "ec2:CreateVpc", "iam:CreateUser"].map((y) => ask(n, x, y)))).toEqual([["explicit-deny", "allow", "allow"], ["explicit-deny", "explicit-deny", "allow"]]);
  });
  it("2 and 5: an allow has to be there at every level", () => {
    const { n, a, d, e, sandbox, test } = tree();
    n.only("ec2-a", allow("ec2:*"), sandbox);
    n.only("ec2-b", allow("ec2:*"), test);
    for (const x of [a, d]) expect([ask(n, x, "ec2:CreateVpc"), ask(n, x, "s3:CreateBucket")]).toEqual(["allow", "implicit-deny"]);
    expect(ask(n, e, "s3:CreateBucket")).toBe("allow");
  });
  it("3: only a deny at the root blocks everything", () => {
    const { n, a, e } = tree();
    n.only("no-s3", deny("s3:*"), n.o.rootId);
    expect([ask(n, a, "ec2:CreateVpc"), ask(n, e, "iam:CreateUser"), ask(n, e, "s3:CreateBucket")]).toEqual(["implicit-deny", "implicit-deny", "explicit-deny"]);
  });
  it("4: a deny in one OU leaves its neighbour alone", () => {
    const { n, d, e, test } = tree();
    n.scp("no-ec2", deny("ec2:*"), test);
    expect([ask(n, d, "ec2:CreateVpc"), ask(n, d, "s3:CreateBucket"), ask(n, e, "ec2:CreateVpc")]).toEqual(["explicit-deny", "allow", "allow"]);
  });
  it("6: a deny at the root beats an allow below", () => {
    const { n, d, e, test } = tree();
    n.scp("no-s3", deny("s3:*"), n.o.rootId);
    n.only("only-s3", allow("s3:*"), test);
    expect([ask(n, d, "s3:CreateBucket"), ask(n, d, "ec2:CreateVpc"), ask(n, e, "ec2:CreateVpc"), ask(n, e, "s3:CreateBucket")]).toEqual(["explicit-deny", "implicit-deny", "allow", "explicit-deny"]);
  });
  it("7: two allow lists at the root add up", () => {
    const { n, a } = tree();
    n.scp("one", allow(["iam:*", "ec2:*"]), n.o.rootId);
    n.only("two", allow(["s3:*", "cloudwatch:*"]), n.o.rootId);
    expect(["iam:CreateUser", "ec2:CreateVpc", "s3:CreateBucket", "route53:CreateHostedZone"].map((x) => ask(n, a, x))).toEqual(["allow", "allow", "allow", "implicit-deny"]);
  });
});

describe("service control policies on edits", () => {
  it("limit an administrator in a member account, in AWS's words", () => {
    const n = net(), dev = n.account("dev");
    const id = n.scp("central", SCP_EXAMPLES[0].document, dev);
    n.enter(dev);
    const who = `UnauthorizedOperation: You are not authorized to perform this operation. User: arn:aws:sts::${dev}:assumed-role/OrganizationAccountAccessRole/sam is not authorized to perform: ec2:CreateVpc on resource: arn:aws:ec2:eu-west-2:${dev}:vpc/*`;
    expect(n.no(vpc())).toBe(`${who} with an explicit deny in a service control policy: arn:aws:organizations::123456789012:policy/${n.o.id}/service_control_policy/${id}`);
    expect(n.no((t) => aws.createDhcpOptions(t, { domainName: "corp.example", domainNameServers: ["AmazonProvidedDNS"] }))).toBe("allowed");
    n.root();
    n.go((t) => aws.detachScp(t, id, dev));
    n.only("iam-only", allow("iam:*"), dev);
    n.enter(dev);
    expect(n.no(vpc())).toBe(`${who} because no service control policy allows the ec2:CreateVpc action`);
  });

  it("never the management account, and never grant anything", () => {
    const n = net(), dev = n.account("dev");
    n.scp("nothing", deny("*"), n.o.rootId, aws.ACCOUNT_ID);
    n.go((t) => aws.signIn(t, n.t.iamUsers[0].id));
    expect(n.no(vpc())).toBe("allowed");
    n.root();
    const m = net(), other = m.account("dev");
    m.enter(other);
    m.go((t) => aws.createUser(t, { name: "ann" }));
    m.go((t) => aws.signIn(t, m.view.iamUsers[0].id));
    expect(m.no(vpc())).toMatch(/because no identity-based policy allows/);
    // Blocked altogether: even switching roles from there, and the role itself may do nothing.
    n.enter(dev);
    expect(n.no(vpc())).toMatch(/with an explicit deny in a service control policy/);
  });

  it("count for switching from a member account, also when the role trusts the user by name", () => {
    const n = net(), dev = n.account("dev");
    n.enter(dev);
    const ann = n.go((t) => aws.createUser(t, { name: "ann" }));
    const role = n.go((t) => aws.createRole(t, { name: "r", trustPolicy: doc({ Effect: "Allow", Principal: { AWS: aws.userArn("ann", dev) }, Action: "sts:AssumeRole" }) }));
    n.go((t) => aws.signIn(t, ann));
    expect(n.no((t) => aws.assumeRole(t, role))).toBe("allowed");
    n.root();
    n.only("no-sts", allow("ec2:*"), dev);
    n.go((t) => aws.signIn(t, ann));
    expect(n.no((t) => aws.assumeRole(t, role))).toMatch(/because no service control policy allows the sts:AssumeRole action$/);
  });

  it("an account under an OU gets the OU's policies when it moves there", () => {
    const n = net(), dev = n.account("dev"), locked = n.unit("Locked");
    n.scp("central", SCP_EXAMPLES[0].document, locked);
    n.enter(dev);
    expect(n.no(vpc())).toBe("allowed");
    n.go(aws.switchBack);
    n.go((t) => aws.moveAccount(t, dev, locked));
    n.enter(dev);
    expect(n.no(vpc())).toMatch(/explicit deny in a service control policy/);
  });

  it("only the management account changes the organization", () => {
    const n = net(), dev = n.account("dev");
    n.enter(dev);
    for (const f of [aws.deleteOrganization, (t: T) => aws.createAccount(t, { name: "x", email: "x@example.com" }), (t: T) => aws.detachScp(t, aws.FULL_AWS_ACCESS.id, dev), (t: T) => aws.setScpsEnabled(t, false)]) expect(n.no(f)).toMatch(/^AccessDeniedException/);
  });

  it("the organization's own actions need permission too", () => {
    const n = net(), dev = n.account("dev"), work = n.unit("Workloads");
    const p = n.scp("central", SCP_EXAMPLES[0].document);
    const kim = n.go((t) => aws.createUser(t, { name: "kim" }));
    const asked = (f: (t: T) => aws.Result) => { const r = f(n.view); if (r.error) throw new Error(r.error.message); return aws.requiredActions(n.view, r.topology).map((a) => [a.action, a.region, ...a.resources.map((x) => x.arn.replace("arn:aws:organizations::123456789012:", ""))].join(" ")); };
    const o = n.o.id, root = `root/${o}/${n.o.rootId}`;
    expect(asked((t) => aws.createAccount(t, { name: "x", email: "x@example.com" }))).toEqual(["organizations:CreateAccount us-east-1"]);
    expect(asked((t) => aws.createOrganizationalUnit(t, { name: "x", parentId: n.o.rootId }))).toEqual([`organizations:CreateOrganizationalUnit us-east-1 ${root}`]);
    expect(asked((t) => aws.deleteOrganizationalUnit(t, work))).toEqual([`organizations:DeleteOrganizationalUnit us-east-1 ou/${o}/${work}`]);
    expect(asked((t) => aws.moveAccount(t, dev, work))).toEqual([`organizations:MoveAccount us-east-1 account/${o}/${dev} ${root} ou/${o}/${work}`]);
    expect(asked((t) => aws.closeAccount(t, dev))).toEqual([`organizations:CloseAccount us-east-1 account/${o}/${dev}`]);
    expect(asked((t) => aws.createScp(t, { name: "x", document: deny("s3:*") }))).toEqual([`organizations:CreatePolicy us-east-1 policy/${o}/service_control_policy/p-*`]);
    expect(asked((t) => aws.updateScp(t, p, deny("s3:*")))).toEqual([`organizations:UpdatePolicy us-east-1 policy/${o}/service_control_policy/${p}`]);
    expect(asked((t) => aws.deleteScp(t, p))).toEqual([`organizations:DeletePolicy us-east-1 policy/${o}/service_control_policy/${p}`]);
    expect(asked((t) => aws.attachScp(t, p, dev))).toEqual([`organizations:AttachPolicy us-east-1 policy/${o}/service_control_policy/${p} account/${o}/${dev}`]);
    n.go((t) => aws.attachScp(t, p, dev));
    expect(asked((t) => aws.detachScp(t, aws.FULL_AWS_ACCESS.id, dev))).toEqual([`organizations:DetachPolicy us-east-1 arn:aws:organizations::aws:policy/service_control_policy/p-FullAWSAccess account/${o}/${dev}`]);
    expect(asked((t) => aws.setScpsEnabled(t, false))).toEqual([`organizations:DisablePolicyType us-east-1 ${root}`]);
    n.go((t) => aws.signIn(t, kim));
    expect(n.no((t) => aws.closeAccount(t, dev))).toMatch(/^AccessDeniedException: User: arn:aws:iam::123456789012:user\/kim is not authorized to perform: organizations:CloseAccount/);
  });
});

describe("service control policies: rules of their own", () => {
  it("every target keeps at least one, and has ten at most", () => {
    const n = net(), dev = n.account("dev");
    expect(n.no((t) => aws.detachScp(t, aws.FULL_AWS_ACCESS.id, dev))).toMatch(/MIN_POLICY_TYPE_ATTACHMENT_LIMIT_EXCEEDED/);
    for (let k = 1; k <= 9; k++) n.scp(`p${k}`, deny("s3:*"), dev);
    const last = n.scp("p10", deny("s3:*"));
    expect(n.no((t) => aws.attachScp(t, last, dev))).toMatch(/MAX_POLICY_TYPE_ATTACHMENT_LIMIT_EXCEEDED/);
    expect(n.no((t) => aws.attachScp(t, n.o.policies[0].id, dev))).toMatch(/^DuplicatePolicyAttachmentException/);
    expect(n.no((t) => aws.detachScp(t, last, dev))).toMatch(/^PolicyNotAttachedException/);
    expect(n.no((t) => aws.deleteScp(t, n.o.policies[0].id))).toMatch(/^PolicyInUseException/);
    expect(n.no((t) => aws.attachScp(t, last, "ou-none"))).toMatch(/^TargetNotFoundException/);
    // API_DetachPolicy.html has these two apart from PolicyNotAttachedException.
    expect(n.no((t) => aws.detachScp(t, last, "ou-none"))).toMatch(/^TargetNotFoundException: We can't find a root, OU, account, or policy/);
    expect(n.no((t) => aws.detachScp(t, "p-none", dev))).toMatch(/^PolicyNotFoundException/);
    n.go((t) => aws.deleteScp(t, last));
    expect(n.no((t) => aws.updateScp(t, aws.FULL_AWS_ACCESS.id, deny("s3:*")))).toMatch(/IMMUTABLE_POLICY/);
  });

  it("disabling detaches them all, and enabling brings back only FullAWSAccess", () => {
    const n = net(), dev = n.account("dev");
    const p = n.scp("nothing", deny("*"), dev);
    n.go((t) => aws.setScpsEnabled(t, false));
    expect(n.o.attachments).toEqual([]);
    expect(ask(n, dev, "ec2:CreateVpc")).toBe("allow");
    expect(n.no((t) => aws.attachScp(t, p, dev))).toMatch(/^PolicyTypeNotEnabledException/);
    const later = n.account("later");
    n.go((t) => aws.setScpsEnabled(t, true));
    expect([n.o.rootId, aws.ACCOUNT_ID, dev, later].map((x) => aws.attachedScps(n.o, x).map((y) => y.name))).toEqual(Array(4).fill(["FullAWSAccess"]));
  });

  it("documents: no Principal, only * for an Allow, ARNs for a Deny, 10,240 characters without white space", () => {
    const n = net();
    const why = (document: string, name = "x") => n.no((t) => aws.createScp(t, { name, document }));
    expect(why(deny("s3:*", { Principal: "*" }))).toMatch(/^MalformedPolicyDocumentException.*Principal/);
    expect(why(allow("s3:*", { Resource: "arn:aws:s3:::a" }))).toMatch(/only have \* as its Resource/);
    expect(why(deny("s3:*", { Resource: "arn:aws:s3:::a" }))).toBe("allowed");
    expect(why(JSON.stringify({ Version: "2008-10-17", Statement: [{ Effect: "Deny", Action: "*", Resource: "*" }] }))).toMatch(/2012-10-17/);
    expect(why(doc({ Effect: "Allow", NotAction: "s3:*", Resource: "*", Condition: { StringEquals: { "aws:RequestedRegion": "eu-west-2" } } }))).toBe("allowed");
    expect(why("{")).toMatch(/^MalformedPolicyDocumentException/);
    const long = (length: number) => { const empty = deny("").length; const action = `s3:${"a".repeat(length - empty - 3)}`; return deny(action); };
    expect(long(10_240)).toHaveLength(10_240);
    expect(why(long(10_240).replace(/,/g, ",\n   "))).toBe("allowed");
    expect(why(long(10_241))).toMatch(/POLICY_CONTENT_LIMIT_EXCEEDED/);
    expect(why(deny("s3:*"), "FullAWSAccess")).toMatch(/^DuplicatePolicyException/);
    for (const x of SCP_EXAMPLES) expect(why(x.document), x.id).toBe("allowed");
  });

  it("the example for one Region stops nothing PacketWalk does in London, or global services", () => {
    const n = net(), dev = n.account("dev");
    n.scp("region", SCP_EXAMPLES.find((x) => x.id === "region")!.document, dev);
    n.enter(dev);
    expect(n.no(vpc())).toBe("allowed");
    expect(n.no((t) => aws.createUser(t, { name: "ann" }))).toBe("allowed");
    const d = aws.evaluateScps(n.o, dev, { action: "ec2:CreateVpc", resource: "*", region: "us-east-1" });
    expect([d.decision, d.targetId]).toEqual(["explicit-deny", dev]);
  });
});

describe("an exception for a role, by its ARN", () => {
  // The condition of https://docs.aws.amazon.com/prescriptive-guidance/latest/privacy-reference-architecture/restrict-changes-vpc-configurations.html
  const except = (operator: string, ...arns: string[]) => deny("ec2:CreateVpc", { Condition: { [operator]: { "aws:PrincipalARN": arns } } });

  it("counts for the role, not the session or the user behind it, and for nobody else", () => {
    const n = net(), dev = n.account("dev");
    n.scp("central", except("ArnNotLike", "arn:aws:iam::*:role/Organization*", "arn:aws:iam::*:role/other"), n.o.rootId);
    n.enter(dev);
    expect(n.no(vpc())).toBe("allowed");
    for (const arns of [["arn:aws:iam::*:user/sam"], [`arn:aws:sts::${dev}:assumed-role/OrganizationAccountAccessRole/sam`], [`arn:aws:iam::${aws.ACCOUNT_ID}:role/*`], ["arn:aws:iam::*:role/organization*"]]) {
      const m = net(), it = m.account("dev");
      m.scp("central", except("ArnNotLike", ...arns), it);
      m.enter(it);
      expect(m.no(vpc()), arns[0]).toMatch(/explicit deny in a service control policy/);
    }
  });

  // "ArnEquals and ArnLike behave identically", "each of the six colon-delimited components of the ARN is checked separately" (reference_policies_elements_condition_operators.html)
  it("ARN operators match part by part, with wildcards in either form", () => {
    const has = (operator: string, pattern: string, principalArn?: string) => aws.evaluatePolicies([{ name: "p", arn: "", document: JSON.parse(allow("ec2:*", { Condition: { [operator]: { "aws:PrincipalArn": pattern } } })) }], { action: "ec2:CreateVpc", resource: "*", region: "eu-west-2", principalArn }).decision === "allow";
    const role = "arn:aws:iam::111122223333:role/admin";
    for (const [like, unlike] of [["ArnLike", "ArnNotLike"], ["ArnEquals", "ArnNotEquals"]]) {
      for (const [pattern, yes] of [[role, true], ["arn:aws:iam::*:role/ad*", true], ["arn:aws:iam::11112222333?:role/admin", true], ["arn:aws:iam::*:role/Admin", false], ["arn:aws:iam:*:role/admin:x", false]] as const) {
        expect(has(like, pattern, role), `${like} ${pattern}`).toBe(yes);
        expect(has(unlike, pattern, role), `${unlike} ${pattern}`).toBe(!yes);
      }
      // "the right key is not present, the condition is true" for a negated one
      expect([has(like, role), has(unlike, role), has(`${like}IfExists`, role)]).toEqual([false, true, true]);
    }
  });

  // The first example under "Condition element" on orgs_manage_policies_scps_syntax.html compares it as text.
  it("works with string operators too", () => {
    const n = net(), dev = n.account("dev"), other = n.account("other");
    for (const a of [dev, other]) n.only(`only-${a}`, allow("ec2:*", { Condition: { StringEquals: { "aws:PrincipalArn": [`arn:aws:iam::${dev}:role/OrganizationAccountAccessRole`] } } }), a);
    n.enter(dev); expect(n.no(vpc())).toBe("allowed");
    n.enter(other); expect(n.no(vpc())).toMatch(/no service control policy allows/);
  });

  it("is refused for what isn't an ARN", () => {
    const problem = (Condition: object) => aws.policyDocumentProblem(deny("ec2:*", { Condition }), "scp")?.message ?? "";
    expect(problem({ ArnLike: { "aws:PrincipalArn": "arn:aws:iam::*" } })).toMatch(/six parts/);
    expect(problem({ ArnLike: { "aws:RequestedRegion": "eu-west-2" } })).toMatch(/isn't one/);
    expect(problem({ ArnNotEqualsIfExists: { "AWS:principalarn": "arn:aws:iam::*:role/x" } })).toBe("");
  });
});
