import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";

type T = aws.AwsTopology;
const ADMIN = "arn:aws:iam::aws:policy/AdministratorAccess", ALL = "0.0.0.0/0";
const tcp = (port: number) => ({ protocol: "tcp", from: port, to: port });

/** The store's `attempt`: the action runs on the account's part, is authorized, and goes back into the whole. */
class Net {
  t: T = aws.emptyTopology();
  try(action: (t: T) => aws.Result): { id?: string; error?: aws.AwsError } {
    const view = aws.accountView(this.t), r = action(view);
    if (r.error) return { error: r.error };
    const refused = aws.authorize(view, r.topology, r.apiAction);
    if (refused) return { error: refused };
    this.t = aws.mergeAccount(this.t, r.topology);
    return { id: r.id };
  }
  go(action: (t: T) => aws.Result): string { const r = this.try(action); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return r.id ?? ""; }
  no(action: (t: T) => aws.Result): string { const before = this.t, r = this.try(action); this.t = before; return r.error ? `${r.error.code}: ${r.error.message}` : "allowed"; }
  get view() { return aws.accountView(this.t); }
  as(account: string) {
    this.go((t) => aws.signIn(t, this.t.iamUsers.find((u) => u.name === "sam")!.id));
    if (account !== aws.ACCOUNT_ID) this.go((t) => aws.assumeRole(t, this.t.iamRoles.find((r) => r.ownerId === account)!.id));
    return this;
  }
  /** A VPC with one subnet and one web server that lets everything in. */
  vpc(name: string, net: string) {
    const vpc = this.go((t) => aws.createVpc(t, { name, cidr: `${net}.0.0/16` }));
    const subnet = this.go((t) => aws.createSubnet(t, { name, vpcId: vpc, cidr: `${net}.1.0/24` }));
    const group = this.view.securityGroups.find((g) => g.vpcId === vpc)!.id, table = this.view.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
    const instance = this.go((t) => aws.runInstance(t, { name, subnetId: subnet, privateIp: `${net}.1.10`, listening: [{ protocol: "tcp", port: 80 }] }));
    return { vpc, group, table, instance, ip: `${net}.1.10`, cidr: `${net}.0.0/16` };
  }
}
const HOME = aws.ACCOUNT_ID;
/** The management account with a VPC, and dev with another. */
function two(devNet = "10.2") {
  const n = new Net();
  n.go(aws.createOrganization);
  n.go((t) => aws.createUser(t, { name: "sam", policyArns: [ADMIN] }));
  const dev = n.go((t) => aws.createAccount(t, { name: "dev", email: "dev@example.com" }));
  const a = n.as(HOME).vpc("hub", "10.1"), b = n.as(dev).vpc("app", devNet);
  n.as(HOME);
  return { n, dev, a, b };
}
const request = (from: { vpc: string }, to: { vpc: string }, peerOwnerId: string, name?: string) => (t: T) => aws.createPeeringConnection(t, { name, vpcId: from.vpc, peerVpcId: to.vpc, peerOwnerId });
/** Requested by the management account, accepted by dev, with routes both ways. */
function peered() {
  const x = two(), { n, dev, a, b } = x;
  const id = n.go(request(a, b, dev, "hub-app"));
  n.go((t) => aws.createRoute(t, a.table, { destination: b.cidr, vpcPeeringConnectionId: id }));
  n.as(dev).go((t) => aws.acceptPeeringConnection(t, id));
  n.go((t) => aws.createRoute(t, b.table, { destination: a.cidr, vpcPeeringConnectionId: id }));
  n.go((t) => aws.addSecurityGroupRule(t, b.group, "inbound", { ...tcp(80), peer: { cidr: a.cidr } }));
  n.as(HOME).go((t) => aws.addSecurityGroupRule(t, a.group, "inbound", { ...tcp(80), peer: { cidr: b.cidr } }));
  return { ...x, id };
}
const web = (t: T, from: { instance: string }, to: { ip: string }) => aws.walk(t, { source: from.instance, destinationIp: to.ip, protocol: "tcp", port: 80 });

// https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-basics.html ("VPC peering connection lifecycle")
describe("a peering connection between two accounts", () => {
  it("is in both accounts, with the owner of each side and no blocks of the other VPC until it's active", () => {
    const { n, dev, a, b } = two(), id = n.go(request(a, b, dev));
    expect(n.t.peeringConnections).toEqual([{ id, tags: [], requesterVpcId: a.vpc, accepterVpcId: b.vpc, accepterOwnerId: dev, status: "pending-acceptance" }]);
    const ends = () => { const p = n.view.peeringConnections[0]; return [a, b].map((x) => aws.peeringEnd(n.view, p, x.vpc)); };
    expect(ends()).toEqual([{ vpcId: a.vpc, ownerId: HOME, mine: true, cidrs: [a.cidr] }, { vpcId: b.vpc, ownerId: dev, mine: false }]);
    n.as(dev);
    expect(ends()).toEqual([{ vpcId: a.vpc, ownerId: HOME, mine: false }, { vpcId: b.vpc, ownerId: dev, mine: true, cidrs: [b.cidr] }]);
    n.go((t) => aws.acceptPeeringConnection(t, id));
    expect(ends().map((e) => e.cidrs)).toEqual([[a.cidr], [b.cidr]]);
    // Going through the accepter's hands hasn't changed whose it is.
    expect(n.t.peeringConnections.map((p) => [p.ownerId, p.accepterOwnerId])).toEqual([[undefined, dev]]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("the accepter accepts or rejects, the requester deletes a request, and both delete an active one", () => {
    const { n, dev, a, b } = two(), id = n.go(request(a, b, dev));
    // "You can't accept a VPC peering connection request that you sent to another AWS account."
    expect(n.no((t) => aws.acceptPeeringConnection(t, id))).toMatch(/^OperationNotPermitted/);
    expect(n.no((t) => aws.rejectPeeringConnection(t, id))).toMatch(/^OperationNotPermitted/);
    expect(n.no((t) => aws.deletePeeringConnection(t, id))).toBe("allowed");
    n.as(dev);
    expect(n.no((t) => aws.deletePeeringConnection(t, id))).toMatch(/^OperationNotPermitted.*Reject it instead/);
    expect(n.no((t) => aws.rejectPeeringConnection(t, id))).toBe("allowed");
    n.go((t) => aws.acceptPeeringConnection(t, id));
    for (const account of [HOME, dev]) {
      n.as(account);
      expect(n.no((t) => aws.rejectPeeringConnection(t, id))).toMatch(/^InvalidStateTransition/);
      expect(n.no((t) => aws.deletePeeringConnection(t, id))).toBe("allowed");
    }
    n.go((t) => aws.deletePeeringConnection(t, id));
    expect(n.t.peeringConnections).toEqual([]);
  });

  it("works the other way too: a member account asks, the management account accepts", () => {
    const { n, dev, a, b } = two();
    const id = n.as(dev).go(request(b, a, HOME, "mine"));
    expect(n.t.peeringConnections[0]).toMatchObject({ ownerId: dev, accepterOwnerId: HOME });
    expect(n.no((t) => aws.acceptPeeringConnection(t, id))).toMatch(/^OperationNotPermitted/);
    n.as(HOME).go((t) => aws.acceptPeeringConnection(t, id));
    expect(n.t.peeringConnections[0]).toMatchObject({ ownerId: dev, status: "active", tags: [{ key: "Name", value: "mine" }] });
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("each account has its own tags on it", () => {
    const { n, dev, id } = peered();
    n.as(dev);
    expect(n.view.peeringConnections[0].tags).toEqual([]);
    n.go((t) => aws.setTags(t, id, [{ key: "Name", value: "to-hub" }]));
    expect(n.view.peeringConnections[0].tags).toEqual([{ key: "Name", value: "to-hub" }]);
    n.as(HOME);
    expect(n.view.peeringConnections[0].tags).toEqual([{ key: "Name", value: "hub-app" }]);
    n.as(dev).go((t) => aws.setTags(t, id, []));
    expect("accepterTags" in n.t.peeringConnections[0]).toBe(false);
  });

  it("refuses accounts and VPCs that aren't there, and a second connection from either side", () => {
    const { n, dev, a, b } = two();
    expect(n.no(request(a, b, "12345"))).toMatch(/^InvalidParameterValue.*12 digits/);
    expect(n.no(request(a, b, "999999999999"))).toMatch(/^InvalidParameterValue/);
    expect(n.no(request(a, { vpc: "vpc-none" }, dev))).toMatch(/^InvalidVpcID.NotFound/);
    // Without the account's number AWS looks in your own account.
    expect(n.no((t) => aws.createPeeringConnection(t, { vpcId: a.vpc, peerVpcId: b.vpc }))).toMatch(/^InvalidVpcID.NotFound/);
    expect(n.no(request(a, a, HOME))).toMatch(/itself/);
    n.go(request(a, b, dev));
    expect(n.no(request(a, b, dev))).toMatch(/^VpcPeeringConnectionAlreadyExists/);
    expect(n.as(dev).no(request(b, a, HOME))).toMatch(/^VpcPeeringConnectionAlreadyExists/);
  });

  it("with overlapping blocks it fails, which only the requester sees", () => {
    const { n, dev, a, b } = two("10.1"), id = n.go(request(a, b, dev));
    expect(n.view.peeringConnections.map((p) => p.status)).toEqual(["failed"]);
    expect(aws.peeringEnd(n.view, n.view.peeringConnections[0], b.vpc).cidrs).toBeUndefined();
    n.as(dev);
    expect(n.view.peeringConnections).toEqual([]);
    // Nothing dev does loses it, also when its VPC goes.
    n.go((t) => aws.terminateInstance(t, b.instance));
    n.go((t) => aws.deleteVpc(t, b.vpc));
    expect(aws.validate(n.t)).toEqual([]);
    n.as(HOME).go((t) => aws.skipFailedPeering(t, id));
    expect(n.t.peeringConnections).toEqual([]);
  });

  // https://docs.aws.amazon.com/vpc/latest/peering/delete-vpc-peering-connection.html
  it("a VPC with a request from another account can't be deleted until that's rejected; its own requests and active ones go with it", () => {
    const { n, dev, a, b } = two(), id = n.go(request(a, b, dev));
    n.as(dev).go((t) => aws.terminateInstance(t, b.instance));
    expect(n.no((t) => aws.deleteVpc(t, b.vpc))).toMatch(/^DependencyViolation.*Reject it first/);
    n.as(HOME).go((t) => aws.terminateInstance(t, a.instance));
    expect(n.no((t) => aws.deleteVpc(t, a.vpc))).toBe("allowed");
    n.as(dev).go((t) => aws.acceptPeeringConnection(t, id));
    n.go((t) => aws.deleteVpc(t, b.vpc));
    expect(n.t.peeringConnections).toEqual([]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("a CIDR block that overlaps the other account's is refused, or makes a waiting request fail", () => {
    const { n, dev, a, b } = two(), id = n.go(request(a, b, dev));
    expect(n.no((t) => aws.associateVpcCidr(t, a.vpc, "10.3.0.0/16"))).toMatch(/^OperationNotPermitted/);
    n.as(dev);
    const waiting = n.t;
    n.go((t) => aws.associateVpcCidr(t, b.vpc, "10.1.128.0/20"));
    expect(n.t.peeringConnections.map((p) => p.status)).toEqual(["failed"]);
    n.t = waiting;
    n.go((t) => aws.acceptPeeringConnection(t, id));
    expect(n.no((t) => aws.associateVpcCidr(t, b.vpc, "10.1.128.0/20"))).toMatch(/^InvalidParameterValue.*overlaps/);
  });

  it("closing an account ends its connections", () => {
    const { n, dev, a } = peered();
    n.go((t) => aws.closeAccount(t, dev));
    expect(n.t.peeringConnections).toEqual([]);
    const table = n.view.routeTables.find((r) => r.id === a.table)!;
    expect(table.routes.map((r) => aws.routeState(n.view, table, r))).toEqual(["blackhole"]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  // https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-connection-quotas.html
  it("25 requests can wait at the same time", () => {
    const { n, dev, a, b } = two();
    n.go(request(a, b, dev));
    const [p] = n.t.peeringConnections;
    const waiting = (count: number) => { n.t = { ...n.t, peeringConnections: Array.from({ length: count }, (_, i) => ({ ...p, id: `pcx-${i}`, accepterVpcId: `vpc-${i}` })) }; };
    waiting(24);
    expect(n.no(request(a, b, dev))).toBe("allowed");
    waiting(25);
    expect(n.no(request(a, b, dev))).toMatch(/^OutstandingVpcPeeringConnectionLimitExceeded/);
  });
});

describe("traffic between two accounts", () => {
  it("goes both ways once both owners have added their route", () => {
    const { n, dev, a, b, id } = peered();
    expect(web(n.t, a, b).ok).toBe(true);
    expect(web(n.t, b, a).ok).toBe(true);
    // The same from one account's part, as the pages have it.
    expect(web(n.view, a, b).ok).toBe(true);
    expect(aws.exampleCommands(n.t, n.t.instances.find((i) => i.id === a.instance)!).join()).toContain(b.ip);
    n.as(dev).go((t) => aws.deleteRoute(t, b.table, a.cidr));
    const reply = web(n.t, a, b);
    expect(reply.ok).toBe(false);
    expect(reply.steps[reply.steps.length - 1]).toMatchObject({ kind: "route-table", reply: true });
    n.go((t) => aws.deletePeeringConnection(t, id));
    expect(web(n.t, a, b).steps.at(-1)!.detail).toContain("blackhole");
  });

  it("a route that's added before the other owner accepts is a blackhole until then", () => {
    const { n, dev, a, b } = two(), id = n.go(request(a, b, dev));
    n.go((t) => aws.createRoute(t, a.table, { destination: b.cidr, vpcPeeringConnectionId: id }));
    const state = () => { n.as(HOME); const table = n.view.routeTables.find((r) => r.id === a.table)!; return aws.routeState(n.view, table, table.routes[0]); };
    expect(state()).toBe("blackhole");
    n.as(dev).go((t) => aws.acceptPeeringConnection(t, id));
    expect(state()).toBe("active");
  });

  // https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-dns.html
  it("each owner turns on DNS resolution for their own side only", () => {
    const { n, dev, a, b, id } = peered();
    const set = (requester: boolean, accepter: boolean) => (t: T) => aws.setPeeringDnsResolution(t, id, { requester, accepter });
    expect(n.no(set(true, false))).toMatch(/^InvalidVpcPeeringConnectionState.DnsHostnamesDisabled/);
    n.go((t) => aws.modifyVpcAttribute(t, a.vpc, "enableDnsHostnames", true));
    n.as(dev).go((t) => aws.modifyVpcAttribute(t, b.vpc, "enableDnsHostnames", true));
    expect(n.no(set(true, false))).toMatch(/^OperationNotPermitted/);
    n.go(set(false, true));
    expect(n.as(HOME).no(set(true, false))).toMatch(/^OperationNotPermitted/);
    n.go(set(true, true));
    expect(aws.peeringDns(n.view, n.view.peeringConnections[0])).toEqual({ requester: true, accepter: true });
  });

  // https://docs.aws.amazon.com/vpc/latest/reachability/multi-account.html
  it("Reachability Analyzer doesn't guess about another account", () => {
    const { n, a, b } = peered();
    const r = aws.analyzeReachability(n.view, { source: a.instance, destination: b.ip, protocol: "tcp", port: 80 });
    expect(r.status).toBe("not-simulated");
    expect(r.summary).toContain("trusted access");
  });
});

// https://docs.aws.amazon.com/vpc/latest/peering/vpc-peering-security-groups.html
describe("security group rules that name a group in another account", () => {
  const rule = (group: string, peer: string) => (t: T) => aws.addSecurityGroupRule(t, group, "inbound", { ...tcp(80), peer: { groupId: peer } });
  const only = (n: Net, group: string) => { for (const r of n.view.securityGroups.find((g) => g.id === group)!.inbound) n.go((t) => aws.deleteSecurityGroupRule(t, group, "inbound", r.id)); };

  it("take the account number with the ID, and an active connection", () => {
    const { n, dev, a, b, id } = peered();
    n.as(dev);
    only(n, b.group);
    expect(web(n.t, a, b).ok).toBe(false);
    expect(n.no(rule(b.group, a.group))).toMatch(/^InvalidGroup.NotFound.*account number in front/);
    expect(n.no(rule(b.group, `${dev}/${a.group}`))).toMatch(/^InvalidGroup.NotFound/);
    n.go(rule(b.group, `${HOME}/${a.group}`));
    const g = () => n.view.securityGroups.find((x) => x.id === b.group)!;
    expect(g().inbound[0].peer).toEqual({ groupId: a.group, vpcId: a.vpc, ownerId: HOME });
    expect(n.no(rule(b.group, `${HOME}/${a.group}`))).toMatch(/^InvalidPermission.Duplicate/);
    expect(web(n.t, a, b).ok).toBe(true);
    expect(aws.isStaleRule(n.view, g(), g().inbound[0])).toBe(false);
    expect(aws.validate(n.t)).toEqual([]);
    n.as(HOME).go((t) => aws.deletePeeringConnection(t, id));
    n.as(dev);
    expect(aws.isStaleRule(n.view, g(), g().inbound[0])).toBe(true);
    expect(n.no(rule(b.group, `${HOME}/${a.group}`))).toMatch(/^InvalidGroup.NotFound/);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("your own account number in front is the same as none", () => {
    const { n, a } = peered();
    only(n, a.group);
    n.go(rule(a.group, `${HOME}/${a.group}`));
    expect(n.view.securityGroups.find((g) => g.id === a.group)!.inbound[0].peer).toEqual({ groupId: a.group });
  });

  it("the other owner can delete the group, and the rule becomes stale", () => {
    const { n, dev, a, b } = peered();
    const extra = n.go((t) => aws.createSecurityGroup(t, { vpcId: a.vpc, name: "clients", description: "d" }));
    n.as(dev).go(rule(b.group, `${HOME}/${extra}`));
    n.as(HOME).go((t) => aws.deleteSecurityGroup(t, extra));
    n.as(dev);
    const g = n.view.securityGroups.find((x) => x.id === b.group)!;
    expect(aws.isStaleRule(n.view, g, g.inbound.at(-1)!)).toBe(true);
    expect(aws.validate(n.t)).toEqual([]);
  });
});

// https://docs.aws.amazon.com/vpc/latest/peering/security-iam.html
describe("permissions", () => {
  it("every ARN is in the account that acts, and the VPC is its own", () => {
    const { n, dev, a, b } = two();
    const asked = (action: (t: T) => aws.Result) => { const r = action(n.view); if (r.error) throw new Error(r.error.message); return aws.requiredActions(n.view, r.topology, r.apiAction).map((x) => `${x.action} ${x.resources.map((y) => y.arn.split(":").slice(4).join(":")).join(" ")}`); };
    // "the VPC resource for the CreateVpcPeeringConnection action is always the requester VPC"
    expect(asked(request(a, b, dev))).toEqual([`ec2:CreateVpcPeeringConnection ${HOME}:vpc-peering-connection/* ${HOME}:vpc/${a.vpc}`]);
    const id = n.go(request(a, b, dev));
    n.as(dev);
    expect(asked((t) => aws.acceptPeeringConnection(t, id))).toEqual([`ec2:AcceptVpcPeeringConnection ${dev}:vpc-peering-connection/${id} ${dev}:vpc/${b.vpc}`]);
    expect(asked((t) => aws.rejectPeeringConnection(t, id))).toEqual([`ec2:RejectVpcPeeringConnection ${dev}:vpc-peering-connection/${id}`]);
    expect(asked((t) => aws.setTags(t, id, [{ key: "a", value: "b" }]))).toEqual([`ec2:CreateTags ${dev}:vpc-peering-connection/${id}`]);
  });

  it("a service control policy stops the member account, not the one that asks", () => {
    const { n, dev, a, b } = two();
    const scp = n.go((t) => aws.createScp(t, { name: "no-peering", document: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "ec2:AcceptVpcPeeringConnection", Resource: "*" }] }) }));
    n.go((t) => aws.attachScp(t, scp, dev));
    const id = n.go(request(a, b, dev));
    expect(n.as(dev).no((t) => aws.acceptPeeringConnection(t, id))).toContain("service control policy");
    expect(n.no((t) => aws.rejectPeeringConnection(t, id))).toBe("allowed");
  });
});

type Resource = { Type: string; Properties: Record<string, any>; Condition?: string; DependsOn?: string; DeletionPolicy?: string };
const template = (t: T) => yamlToJs(parseYaml(aws.toCloudFormation(t))) as { Parameters: Record<string, any>; Conditions?: Record<string, any>; Resources: Record<string, Resource>; Outputs?: Record<string, any> };
const ofType = (t: T, type: string) => Object.entries(template(t).Resources).filter(([, r]) => r.Type === type);
/** For cfn-lint, which isn't a dependency: EXPORT_DIR=... npx vitest run accountPeering */
const save = (name: string, t: T) => { if (process.env.EXPORT_DIR) { writeFileSync(`${process.env.EXPORT_DIR}/${name}.yaml`, aws.toCloudFormation(t)); writeFileSync(`${process.env.EXPORT_DIR}/${name}.tf`, aws.toTerraform(t)); } };
/** Peered, and each side has a rule that names the other's group. */
function withGroups() {
  const x = peered(), { n, dev, a, b } = x;
  n.go((t) => aws.addSecurityGroupRule(t, a.group, "outbound", { ...tcp(80), peer: { groupId: `${dev}/${b.group}` } }));
  const own = n.go((t) => aws.createSecurityGroup(t, { vpcId: a.vpc, name: "web", description: "d" }));
  n.go((t) => aws.addSecurityGroupRule(t, own, "inbound", { ...tcp(80), peer: { groupId: `${dev}/${b.group}` } }));
  n.as(dev).go((t) => aws.addSecurityGroupRule(t, b.group, "inbound", { ...tcp(443), peer: { groupId: `${HOME}/${own}` } }));
  n.as(HOME);
  return x;
}

// https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/peer-with-vpc-in-another-account.html
describe("exports of a connection between two accounts", () => {
  it("CloudFormation: the requester's template makes it, with the other account's VPC, number and role as parameters", () => {
    const { n, b } = withGroups(), text = aws.toCloudFormation(n.view), y = template(n.view);
    save("requester", n.view);
    const [[id, p]] = ofType(n.view, "AWS::EC2::VPCPeeringConnection");
    expect(p.Properties).toMatchObject({ PeerVpcId: { Ref: `${id}PeerVpcId` }, PeerOwnerId: { Ref: `${id}AccountId` }, PeerRoleArn: { Ref: `${id}RoleArn` } });
    for (const x of ["PeerVpcId", "AccountId", "RoleArn"]) expect(y.Parameters[id + x].Default).toBeUndefined();
    expect(text).toContain(`${id}AccountId=<account number>`);
    // Their own ids only stand in descriptions.
    expect(JSON.stringify(y.Resources)).not.toContain(b.vpc);
    expect(JSON.stringify(y.Resources)).not.toContain(b.group);
    expect(ofType(n.view, "AWS::EC2::Route").map(([, r]) => r.Properties.VpcPeeringConnectionId)).toEqual([{ Ref: id }]);
    const [[, rule]] = ofType(n.view, "AWS::EC2::SecurityGroupIngress").filter(([, r]) => r.Properties.SourceSecurityGroupOwnerId);
    expect(rule.Properties.SourceSecurityGroupOwnerId).toEqual({ Ref: `${id}AccountId` });
    expect(y.Conditions![rule.Condition!]).toEqual({ "Fn::Not": [{ "Fn::Equals": [rule.Properties.SourceSecurityGroupId, ""] }] });
    expect(text).toContain("CloudFormation has no property for that group's account");
    expect(y.Outputs![`${id}Id`].Value).toEqual({ Ref: id });
  });

  it("CloudFormation: the accepter's template has the role, and uses the connection once it's given", () => {
    const { n, dev } = withGroups();
    n.as(dev);
    save("accepter", n.view);
    const y = template(n.view);
    expect(ofType(n.view, "AWS::EC2::VPCPeeringConnection")).toEqual([]);
    const [[role, r]] = ofType(n.view, "AWS::IAM::Role").filter(([, x]) => x.Properties.Policies);
    const [first, second] = r.Properties.Policies[0].PolicyDocument.Statement;
    expect([first.Action, second.Condition.StringEquals["ec2:AccepterVpc"]]).toEqual(["ec2:AcceptVpcPeeringConnection", first.Resource]);
    expect(Object.values(y.Outputs!).map((o) => o.Value)).toContainEqual({ "Fn::GetAtt": [role, "Arn"] });
    const [[, route]] = ofType(n.view, "AWS::EC2::Route");
    const parameter = route.Properties.VpcPeeringConnectionId.Ref;
    expect(y.Parameters[parameter].Default).toBe("");
    expect(y.Conditions![route.Condition!]).toEqual({ "Fn::Not": [{ "Fn::Equals": [{ Ref: parameter }, ""] }] });
  });

  it("Terraform: a connection that isn't accepted by itself on one side, and an accepter on the other", () => {
    const { n, dev } = withGroups();
    const mine = aws.toTerraform(n.view);
    parseHcl(mine);
    expect(mine).toMatch(/peer_owner_id = var\.hub_app_account_id/);
    expect(mine).toMatch(/auto_accept   = false/);
    expect(mine).toMatch(/referenced_security_group_id = "\$\{var\.hub_app_account_id\}\/\$\{var\.\w+_group_id\}"/);
    // A default group's rules are inline, so one that can't be there yet is a dynamic block.
    expect(mine).toContain('dynamic "egress" {');
    n.as(dev);
    const theirs = aws.toTerraform(n.view);
    parseHcl(theirs);
    expect(theirs).not.toContain('resource "aws_vpc_peering_connection" ');
    expect(theirs).toMatch(/resource "aws_vpc_peering_connection_accepter" "peering" \{\n  count +=/);
    expect(theirs).toContain('dynamic "route" {');
    expect(theirs).toContain("vpc_peering_connection_id = var.peering_connection_id");
    expect(theirs).toMatch(/auto_accept +\s*= true/);
  });

  it("inside one account nothing about it changes", () => {
    const n = new Net(), a = n.vpc("a", "10.1"), b = n.vpc("b", "10.2");
    const id = n.go((t) => aws.createPeeringConnection(t, { name: "ab", vpcId: a.vpc, peerVpcId: b.vpc }));
    n.go((t) => aws.acceptPeeringConnection(t, id));
    expect("accepterOwnerId" in n.t.peeringConnections[0]).toBe(false);
    for (const text of [aws.toCloudFormation(n.t), aws.toTerraform(n.t)]) expect(text).not.toMatch(/PeerOwnerId|peer_owner_id|^variable "ab|Outputs:/m);
  });
});

// https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/AWS_Organizations.html
describe("exports of the organization", () => {
  function organization() {
    const n = new Net();
    n.go(aws.createOrganization);
    n.go((t) => aws.createUser(t, { name: "sam", policyArns: [ADMIN] }));
    const root = n.t.organization!.rootId;
    const work = n.go((t) => aws.createOrganizationalUnit(t, { name: "Workloads", parentId: root })), prod = n.go((t) => aws.createOrganizationalUnit(t, { name: "Production", parentId: work }));
    const dev = n.go((t) => aws.createAccount(t, { name: "dev", email: "dev@example.com" })), shop = n.go((t) => aws.createAccount(t, { name: "shop", email: "shop@example.com", roleName: "Admins" }));
    n.go((t) => aws.moveAccount(t, shop, prod));
    const scp = n.go((t) => aws.createScp(t, { name: "guard", description: "No strangers", document: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "sts:AssumeRole", Resource: `arn:aws:iam::${dev}:role/x` }] }) }));
    for (const target of [work, shop, root]) n.go((t) => aws.attachScp(t, scp, target));
    n.go((t) => aws.detachScp(t, aws.FULL_AWS_ACCESS.id, work));
    return { n, dev, shop };
  }

  it("CloudFormation: accounts one after another, in their OUs, with the policies on their targets", () => {
    const { n, dev, shop } = organization(), text = aws.toCloudFormation(n.view), r = template(n.view).Resources;
    save("organization", n.view);
    expect(r.Organization).toEqual({ Type: "AWS::Organizations::Organization", DeletionPolicy: "Retain", Properties: { FeatureSet: "ALL" } });
    expect(r.OuWorkloads.Properties).toEqual({ Name: "Workloads", ParentId: { "Fn::GetAtt": ["Organization", "RootId"] } });
    expect(r.OuProduction.Properties.ParentId).toEqual({ Ref: "OuWorkloads" });
    expect(r.AccountDev.Properties).toEqual({ AccountName: "dev", Email: "dev@example.com", ParentIds: [{ "Fn::GetAtt": ["Organization", "RootId"] }] });
    expect(r.AccountShop).toMatchObject({ DependsOn: "AccountDev", Properties: { ParentIds: [{ Ref: "OuProduction" }], RoleName: "Admins" } });
    expect(r.ScpGuard.Properties).toMatchObject({ Type: "SERVICE_CONTROL_POLICY", Description: "No strangers", TargetIds: [{ Ref: "OuWorkloads" }, { Ref: "AccountShop" }, { "Fn::GetAtt": ["Organization", "RootId"] }] });
    expect(r.ScpGuard.Properties.Content.Statement[0].Resource).toEqual({ "Fn::Sub": "arn:aws:iam::${AccountDev}:role/x" });
    for (const id of [dev, shop]) expect(text).not.toContain(id);
    expect(text).toContain("it's detached from Workloads");
  });

  it("Terraform: the same", () => {
    const { n, dev, shop } = organization(), text = aws.toTerraform(n.view);
    parseHcl(text);
    expect(text).toMatch(/enabled_policy_types = \["SERVICE_CONTROL_POLICY"\]/);
    expect(text).toMatch(/parent_id = aws_organizations_organization\.organization\.roots\[0\]\.id/);
    expect(text).toMatch(/parent_id = aws_organizations_organizational_unit\.workloads\.id/);
    expect(text).toMatch(/role_name = "Admins"/);
    expect(text).toContain("arn:aws:iam::${aws_organizations_account.dev.id}:role/x");
    expect(text.match(/resource "aws_organizations_policy_attachment"/g)).toHaveLength(3);
    for (const id of [dev, shop]) expect(text).not.toContain(id);
  });

  it("only in the management account's export, and without closed accounts", () => {
    const { n, dev, shop } = organization();
    n.as(dev);
    for (const text of [aws.toCloudFormation(n.view), aws.toTerraform(n.view)]) expect(text).not.toMatch(/Organizations::|aws_organizations/);
    n.as(HOME).go((t) => aws.closeAccount(t, shop));
    expect(ofType(n.view, "AWS::Organizations::Account").map(([id]) => id)).toEqual(["AccountDev"]);
    expect(aws.toCloudFormation(n.view)).toContain("Left out: the closed account shop.");
    expect(template(n.view).Resources.ScpGuard.Properties.TargetIds).toHaveLength(2);
  });
});
