import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";

type T = aws.AwsTopology;
const ADMIN = "arn:aws:iam::aws:policy/AdministratorAccess", ALL = "0.0.0.0/0", HOME = aws.ACCOUNT_ID;

/** The store's `attempt`, as in accountPeering.test.ts. */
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
    if (account !== HOME) this.go((t) => aws.assumeRole(t, this.t.iamRoles.find((r) => r.ownerId === account)!.id));
    return this;
  }
  vpc(name: string, net: string) {
    const vpc = this.go((t) => aws.createVpc(t, { name, cidr: `${net}.0.0/16` }));
    const subnet = this.go((t) => aws.createSubnet(t, { name, vpcId: vpc, cidr: `${net}.1.0/24` }));
    const group = this.view.securityGroups.find((g) => g.vpcId === vpc)!.id, table = this.view.vpcs.find((v) => v.id === vpc)!.mainRouteTableId;
    const instance = this.go((t) => aws.runInstance(t, { name, subnetId: subnet, privateIp: `${net}.1.10`, listening: [{ protocol: "tcp", port: 80 }] }));
    this.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: "10.0.0.0/8" } }));
    return { vpc, subnet, group, table, instance, ip: `${net}.1.10`, cidr: `${net}.0.0/16` };
  }
}
type Vpc = ReturnType<Net["vpc"]>;
const attach = (tgw: string, v: Vpc, name?: string) => (t: T) => aws.createVpcAttachment(t, { name, transitGatewayId: tgw, vpcId: v.vpc, subnetIds: [v.subnet] });
const route = (v: Vpc, tgw: string) => (t: T) => aws.createRoute(t, v.table, { destination: "10.0.0.0/8", transitGatewayId: tgw });
const web = (n: Net, from: Vpc, to: Vpc) => aws.walk(n.view, { source: from.instance, destinationIp: to.ip, protocol: "tcp", port: 80 }).ok;

/** The management account with a transit gateway and a VPC on it, dev in the OU Workloads and shop in the root, each with a VPC. Nothing is shared. */
function start(options: { autoAccept?: boolean; devNet?: string } = {}) {
  const n = new Net();
  n.go(aws.createOrganization);
  n.go((t) => aws.createUser(t, { name: "sam", policyArns: [ADMIN] }));
  const root = n.t.organization!.rootId, dev = n.go((t) => aws.createAccount(t, { name: "dev", email: "dev@example.com" })), shop = n.go((t) => aws.createAccount(t, { name: "shop", email: "shop@example.com" }));
  const ou = n.go((t) => aws.createOrganizationalUnit(t, { name: "Workloads", parentId: root }));
  n.go((t) => aws.moveAccount(t, dev, ou));
  n.as(HOME);
  const hub = n.vpc("hub", "10.1"), tgw = n.go((t) => aws.createTransitGateway(t, { name: "core", autoAccept: options.autoAccept })), home = n.go(attach(tgw, hub, "hub"));
  n.go(route(hub, tgw));
  const app = n.as(dev).vpc("app", options.devNet ?? "10.2"), till = n.as(shop).vpc("till", "10.3");
  n.as(HOME);
  return { n, dev, shop, ou, hub, app, till, tgw, home };
}
/** Shared with the principals, by default dev. */
function shared(options: Parameters<typeof start>[0] & { with?: (x: ReturnType<typeof start>) => string[] } = {}) {
  const x = start(options);
  x.n.go(aws.enableOrganizationSharing);
  const share = x.n.go((t) => aws.createResourceShare(t, { name: "core network", transitGatewayIds: [x.tgw], principals: options.with?.(x) ?? [x.dev] }));
  return { ...x, share };
}
/** And attached by dev, accepted, with a route there. */
function attached(options: Parameters<typeof shared>[0] = {}) {
  const x = shared(options), { n, dev, app, tgw } = x;
  const id = n.as(dev).go(attach(tgw, app, "app"));
  if (!options.autoAccept) n.as(HOME).go((t) => aws.acceptVpcAttachment(t, id));
  n.as(dev).go(route(app, tgw));
  n.as(HOME);
  return { ...x, id };
}
const tableOf = (n: Net) => n.t.transitGatewayRouteTables[0];
const routes = (n: Net) => aws.tgwRoutesOf(n.t, tableOf(n)).map((r) => r.destination).sort();

// https://docs.aws.amazon.com/ram/latest/userguide/getting-started-sharing.html
describe("a resource share", () => {
  it("needs sharing with the organization, which only the management account can enable", () => {
    const { n, dev, ou, tgw } = start(), make = (principals: string[]) => (t: T) => aws.createResourceShare(t, { name: "core", transitGatewayIds: [tgw], principals });
    expect(n.no(make([ou]))).toMatch(/^OperationNotPermittedException.*isn't enabled/);
    expect(n.no(make([dev]))).toMatch(/^OperationNotPermittedException: Not simulated.*invitation/);
    expect(n.no(make([]))).toBe("allowed");
    expect(n.as(dev).no(aws.enableOrganizationSharing)).toMatch(/^OperationNotPermittedException/);
    n.as(HOME).go(aws.enableOrganizationSharing);
    expect(n.no(make([dev, ou]))).toBe("allowed");
    expect(new Net().no(aws.enableOrganizationSharing)).toMatch(/^OperationNotPermittedException/);
  });

  it("takes names, resources and principals that are right", () => {
    const { n, dev, tgw } = shared(), make = (x: Partial<aws.ResourceShareInput>) => (t: T) => aws.createResourceShare(t, { name: "a", transitGatewayIds: [tgw], principals: [], ...x });
    // "alphabetic characters, numbers, spaces, periods (.), and hyphens (-). It must be fewer than 256 characters."
    for (const name of ["", "a_b", "x".repeat(256)]) expect(n.no(make({ name })), name).toMatch(/^InvalidParameterException/);
    for (const name of ["core network", "v1.2-b", "x".repeat(255)]) expect(n.no(make({ name })), name).toBe("allowed");
    expect(n.no(make({ transitGatewayIds: ["tgw-none"] }))).toMatch(/^UnknownResourceException/);
    expect(n.no(make({ principals: ["arn:aws:iam::123456789012:user/bob"] }))).toMatch(/^InvalidParameterException.*IAM users/);
    expect(n.no(make({ principals: ["999999999999"] }))).toMatch(/^UnknownResourceException/);
    expect(n.no(make({ principals: ["o-abcdefghij"] }))).toMatch(/^UnknownResourceException/);
    // "This AWS account (resource owner) – All roles and users in the resource owning account automatically receive the access": https://docs.aws.amazon.com/ram/latest/userguide/working-with-sharing-update.html
    expect(n.no(make({ principals: [HOME] }))).toBe("allowed");
    // "You can't share a resource that's shared with you."
    expect(n.as(dev).no(make({}))).toMatch(/^OperationNotPermittedException.*only share what you own/);
  });

  it("with an account, an OU and those under it, or the whole organization", () => {
    const sees = (x: ReturnType<typeof start>, account: string) => aws.sharedTransitGateways(x.n.as(account).view).map((g) => g.id);
    for (const [who, dev, shop] of [[(x: ReturnType<typeof start>) => [x.dev], 1, 0], [(x: ReturnType<typeof start>) => [x.ou], 1, 0], [(x: ReturnType<typeof start>) => [x.n.t.organization!.id], 1, 1]] as const) {
      const x = shared({ with: (y) => [...who(y)] });
      expect([sees(x, x.dev).length, sees(x, x.shop).length]).toEqual([dev, shop]);
    }
    // Moving an account changes what it has access to, also into an OU below.
    const x = shared({ with: (y) => [y.ou] }), below = x.n.go((t) => aws.createOrganizationalUnit(t, { name: "Shops", parentId: x.ou }));
    x.n.go((t) => aws.moveAccount(t, x.shop, below));
    expect(sees(x, x.shop)).toEqual([x.tgw]);
    x.n.as(HOME).go((t) => aws.moveAccount(t, x.dev, x.n.t.organization!.rootId));
    expect(sees(x, x.dev)).toEqual([]);
    expect(aws.validate(x.n.t)).toEqual([]);
  });

  it("belongs to its owner: the other account sees it, and changes nothing", () => {
    const { n, dev, shop, share, tgw } = shared();
    n.as(dev);
    expect(n.view.resourceShares).toEqual([]);
    expect(aws.sharedWithMe(n.view).map((s) => s.id)).toEqual([share]);
    expect(n.no((t) => aws.deleteResourceShare(t, share))).toMatch(/^OperationNotPermittedException/);
    expect(n.no((t) => aws.updateResourceShare(t, share, { name: "mine", transitGatewayIds: [], principals: [] }))).toMatch(/^OperationNotPermittedException/);
    expect(n.as(shop).no((t) => aws.deleteResourceShare(t, share))).toMatch(/^UnknownResourceException/);
    n.as(HOME).go((t) => aws.updateResourceShare(t, share, { name: "core", transitGatewayIds: [tgw], principals: [shop] }));
    expect(n.t.resourceShares[0]).toMatchObject({ name: "core", principals: [shop] });
  });

  it("a deleted transit gateway goes out of it", () => {
    const { n, tgw, home } = shared();
    n.go((t) => aws.deleteVpcAttachment(t, home));
    n.go((t) => aws.deleteTransitGateway(t, tgw));
    expect(n.t.resourceShares[0].transitGatewayIds).toEqual([]);
    expect(aws.validate(n.t)).toEqual([]);
  });
});

// https://docs.aws.amazon.com/vpc/latest/tgw/working-with-transit-gateways.html ("Shared transit gateways") and tgw-vpc-attachments.html (the lifecycle)
describe("an attachment from another account", () => {
  it("can't be made to a transit gateway that isn't shared", () => {
    const { n, dev, shop, app, till, tgw } = start();
    expect(n.as(dev).no(attach(tgw, app))).toMatch(/^InvalidParameterValue: The transit gateway .* does not exist/);
    const x = shared();
    expect(x.n.as(x.shop).no(attach(x.tgw, x.till))).toMatch(/^InvalidParameterValue: The transit gateway .* does not exist/);
    expect([shop, till.vpc].length).toBe(2);
  });

  it("waits for the transit gateway's owner, carries nothing until then, and is in both accounts", () => {
    const { n, dev, shop, app, hub, tgw } = shared();
    const id = n.as(dev).go(attach(tgw, app, "app"));
    expect(n.t.transitGatewayAttachments.find((a) => a.id === id)).toMatchObject({ ownerId: dev, accepterOwnerId: HOME, status: "pending-acceptance" });
    expect(n.t.transitGatewayAttachments.find((a) => a.id === id)!.routeTableId).toBeUndefined();
    expect(routes(n)).toEqual([hub.cidr]);
    expect(n.no(route(app, tgw))).toMatch(/^InvalidParameterValue.*pending acceptance/);
    expect(n.no((t) => aws.acceptVpcAttachment(t, id))).toMatch(/^OperationNotPermitted.*Only that account/);
    expect(n.no((t) => aws.rejectVpcAttachment(t, id))).toMatch(/^OperationNotPermitted/);
    expect(aws.validate(n.t)).toEqual([]);
    n.as(shop);
    expect(n.view.transitGatewayAttachments).toEqual([]);
    n.as(HOME);
    // Another account's tags aren't visible.
    expect(n.view.transitGatewayAttachments.find((a) => a.id === id)!.tags).toEqual([]);
    expect(n.no((t) => aws.createTgwRoute(t, tableOf(n).id, { destination: "10.2.0.0/16", attachmentId: id }))).toMatch(/^IncorrectState/);
    expect(n.no((t) => aws.setTgwPropagation(t, tableOf(n).id, id, true))).toMatch(/^IncorrectState/);
    n.go((t) => aws.acceptVpcAttachment(t, id));
    // Only now the defaults apply.
    expect(n.t.transitGatewayAttachments.find((a) => a.id === id)).toMatchObject({ ownerId: dev, routeTableId: tableOf(n).id, tags: [{ key: "Name", value: "app" }] });
    expect(n.t.transitGatewayAttachments.find((a) => a.id === id)!.status).toBeUndefined();
    expect(routes(n)).toEqual([hub.cidr, app.cidr]);
    expect(n.no((t) => aws.acceptVpcAttachment(t, id))).toMatch(/^IncorrectState/);
    expect(n.no((t) => aws.rejectVpcAttachment(t, id))).toMatch(/^IncorrectState/);
    n.go((t) => aws.setTags(t, id, [{ key: "Name", value: "dev's" }]));
    expect(n.as(dev).view.transitGatewayAttachments[0].tags).toEqual([{ key: "Name", value: "app" }]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("can be rejected, and then it's gone", () => {
    const { n, dev, app, tgw } = shared(), id = n.as(dev).go(attach(tgw, app));
    n.as(HOME).go((t) => aws.rejectVpcAttachment(t, id));
    expect(n.t.transitGatewayAttachments.map((a) => a.vpcId)).not.toContain(app.vpc);
    expect(n.as(dev).no(attach(tgw, app))).toBe("allowed");
  });

  it("is there at once with Auto accept shared attachments, with the defaults of the transit gateway", () => {
    const { n, app, hub, id } = attached({ autoAccept: true });
    expect(n.t.transitGatewayAttachments.find((a) => a.id === id)).toMatchObject({ routeTableId: tableOf(n).id });
    expect(tableOf(n).propagatingIds).toContain(id);
    expect([web(n, hub, app), web(n, app, hub)]).toEqual([true, true]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("turning that on later leaves what's waiting as it is", () => {
    const { n, dev, app, tgw } = shared(), id = n.as(dev).go(attach(tgw, app));
    expect(n.no((t) => aws.modifyTransitGateway(t, tgw, { autoAccept: true }))).toMatch(/^OperationNotPermitted.*shared with you/);
    n.as(HOME).go((t) => aws.modifyTransitGateway(t, tgw, { autoAccept: true }));
    expect(n.t.transitGatewayAttachments.find((a) => a.id === id)!.status).toBe("pending-acceptance");
    n.go((t) => aws.modifyTransitGateway(t, tgw, { autoAccept: false }));
    expect("autoAccept" in n.t.transitGateways[0]).toBe(false);
  });

  it("carries traffic both ways, by the route tables of the owner", () => {
    const { n, dev, app, hub, id } = attached();
    expect([web(n, hub, app), web(n, app, hub)]).toEqual([true, true]);
    n.go((t) => aws.setTgwPropagation(t, tableOf(n).id, id, false));
    expect(web(n, hub, app)).toBe(false);
    n.as(dev);
    expect(web(n, app, hub)).toBe(false);
  });

  it("also between two other accounts, through a transit gateway neither of them owns", () => {
    const { n, shop, app, till, tgw } = attached({ with: (x) => [x.n.t.organization!.id] });
    const id = n.as(shop).go(attach(tgw, till));
    n.as(HOME).go((t) => aws.acceptVpcAttachment(t, id));
    n.as(shop).go(route(till, tgw));
    expect([web(n, till, app), web(n, app, till)]).toEqual([true, true]);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("leaves the transit gateway itself to its owner", () => {
    const { n, dev, tgw, id } = attached(), table = tableOf(n).id;
    n.as(dev);
    expect(aws.sharedTransitGateways(n.view)).toEqual([{ id: tgw, tags: [] }]);
    expect([n.view.transitGateways, n.view.transitGatewayRouteTables]).toEqual([[], []]);
    expect(n.no((t) => aws.deleteTransitGateway(t, tgw))).toMatch(/^OperationNotPermitted/);
    expect(n.no((t) => aws.createTgwRouteTable(t, { transitGatewayId: tgw }))).toMatch(/^OperationNotPermitted/);
    for (const action of [(t: T) => aws.disassociateTgwRouteTable(t, table, id), (t: T) => aws.setTgwPropagation(t, table, id, false), (t: T) => aws.createTgwRoute(t, table, { destination: ALL }), (t: T) => aws.deleteTgwRouteTable(t, table)]) expect(n.no(action)).toMatch(/^InvalidParameterValue.*does not exist/);
    // "An AWS Site-to-Site VPN attachment must be created in the same AWS account that owns the transit gateway."
    const cgw = n.go((t) => aws.createCustomerGateway(t, { ipAddress: "203.0.113.9", bgpAsn: 65010, siteCidrs: ["192.168.0.0/24"] } as never));
    expect(n.no((t) => aws.createVpnConnection(t, { customerGatewayId: cgw, transitGatewayId: tgw }))).toMatch(/^OperationNotPermitted/);
    expect(n.no((t) => aws.modifyVpcAttachment(t, id, { applianceMode: true }))).toMatch(/Not simulated/);
    expect(n.as(HOME).no((t) => aws.modifyVpcAttachment(t, id, { applianceMode: true }))).toMatch(/Not simulated/);
  });

  // "A user from either account can delete the attachment at any time": tgw-transit-gateways.html
  it("either account deletes it, with its association and propagation", () => {
    for (const mine of [true, false]) {
      const { n, dev, app, hub, id } = attached();
      n.as(mine ? HOME : dev).go((t) => aws.deleteVpcAttachment(t, id));
      expect(n.t.transitGatewayAttachments.map((a) => a.id)).not.toContain(id);
      expect(tableOf(n).propagatingIds).not.toContain(id);
      expect(routes(n)).toEqual([hub.cidr]);
      const table = n.t.routeTables.find((r) => r.id === app.table)!;
      expect(aws.routeState(n.t, table, table.routes[1] ?? table.routes[0])).toBe("blackhole");
      expect(aws.validate(n.t)).toEqual([]);
    }
  });

  // "The transit gateway attachment remains functional. The shared account can not describe the transit gateway."
  it("keeps working once the transit gateway isn't shared any more", () => {
    const { n, dev, app, hub, share, tgw, id } = attached();
    n.go((t) => aws.deleteResourceShare(t, share));
    expect([web(n, hub, app), web(n, app, hub)]).toEqual([true, true]);
    n.as(dev);
    expect(aws.usableTgws(n.view)).toEqual([]);
    const second = n.vpc("second", "10.4");
    expect(n.no(attach(tgw, second))).toMatch(/does not exist/);
    expect(aws.validate(n.t)).toEqual([]);
    expect(n.as(HOME).no((t) => aws.deleteTransitGateway(t, tgw))).toMatch(/^DependencyViolation/);
    expect(n.no((t) => aws.deleteVpcAttachment(t, id))).toBe("allowed");
  });

  // tgw-vpc-attachments.html: the routes of the VPC that's attached later aren't propagated.
  it("the VPC attached first keeps its routes, whoever makes a change after that", () => {
    const { n, dev, hub, id } = attached({ devNet: "10.1" });
    const blocked = () => aws.propagationBlocked(n.t, n.t.transitGatewayAttachments.find((a) => a.id === id)!)?.id;
    expect(blocked()).toBe(hub.vpc);
    for (const who of [HOME, dev, HOME]) {
      n.as(who).go((t) => aws.createSecurityGroup(t, { name: `g${n.t.securityGroups.length}`, description: "x", vpcId: n.view.vpcs[0].id }));
      expect(blocked()).toBe(hub.vpc);
      expect(aws.tgwRoutesOf(n.t, tableOf(n)).map((r) => r.attachmentId)).not.toContain(id);
    }
  });

  it("goes with its account, and leaves nothing behind in the owner's route tables", () => {
    const { n, dev, id } = attached();
    n.go((t) => aws.closeAccount(t, dev));
    expect(n.t.transitGatewayAttachments.map((a) => a.id)).not.toContain(id);
    expect(tableOf(n).propagatingIds).not.toContain(id);
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("Reachability Analyzer doesn't look into another account", () => {
    const { n, dev, app, hub } = attached();
    const look = (from: Vpc, to: Vpc) => aws.analyzeReachability(n.view, { source: from.instance, destination: to.ip, protocol: "tcp", port: 80 });
    for (const [who, from, to] of [[HOME, hub, app], [dev, app, hub]] as const) {
      n.as(who);
      const r = look(from, to);
      expect([r.status, /trusted access/.test(r.summary)]).toEqual(["not-simulated", true]);
    }
  });
});

describe("one account", () => {
  it("has the same attachments, tables and exports as before", () => {
    const n = new Net(), a = n.vpc("a", "10.1"), b = n.vpc("b", "10.2"), tgw = n.go((t) => aws.createTransitGateway(t, { name: "core" }));
    for (const v of [a, b]) n.go(attach(tgw, v));
    expect(Object.keys(n.t.transitGatewayAttachments[0]).sort()).toEqual(["applianceMode", "id", "interfaces", "routeTableId", "tags", "transitGatewayId", "vpcId"]);
    expect("autoAccept" in n.t.transitGateways[0]).toBe(false);
    for (const text of [aws.toCloudFormation(n.t), aws.toTerraform(n.t)]) expect(text).not.toMatch(/AutoAccept|auto_accept|RAM|_ram_|Outputs:|variable "sh/);
    expect(n.no((t) => aws.acceptVpcAttachment(t, n.t.transitGatewayAttachments[0].id))).toMatch(/^IncorrectState/);
  });
});

// https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsresourceaccessmanager.html and list_ec2.html
describe("permissions", () => {
  const needs = (n: Net, action: (t: T) => aws.Result) => { const r = action(n.view); if (r.error) throw new Error(r.error.message); return aws.requiredActions(n.view, r.topology, r.apiAction).map((a) => a.action); };
  it("each edit takes its own API action", () => {
    const { n, dev, shop, app, tgw, share } = shared();
    expect(needs(n, (t) => aws.createResourceShare(t, { name: "b", transitGatewayIds: [tgw], principals: [dev] }))).toEqual(["ram:CreateResourceShare"]);
    expect(needs(n, (t) => aws.deleteResourceShare(t, share))).toEqual(["ram:DeleteResourceShare"]);
    expect(needs(n, (t) => aws.updateResourceShare(t, share, { name: "c", transitGatewayIds: [], principals: [dev, shop] }))).toEqual(["ram:UpdateResourceShare", "ram:AssociateResourceShare", "ram:DisassociateResourceShare"]);
    expect(needs(n, (t) => aws.modifyTransitGateway(t, tgw, { autoAccept: true }))).toEqual(["ec2:ModifyTransitGateway"]);
    n.as(dev);
    expect(needs(n, attach(tgw, app))).toEqual(["ec2:CreateTransitGatewayVpcAttachment"]);
    const id = n.go(attach(tgw, app));
    n.as(HOME);
    // The defaults are the transit gateway's doing.
    expect(needs(n, (t) => aws.acceptVpcAttachment(t, id))).toEqual(["ec2:AcceptTransitGatewayVpcAttachment"]);
    expect(needs(n, (t) => aws.rejectVpcAttachment(t, id))).toEqual(["ec2:RejectTransitGatewayVpcAttachment"]);
    const fresh = start().n;
    expect(needs(fresh, aws.enableOrganizationSharing)).toEqual(["ram:EnableSharingWithAwsOrganization", "organizations:EnableAWSServiceAccess"]);
  });

  it("the attachment names the transit gateway with its owner's number", () => {
    const { n, dev, app, tgw } = shared();
    n.as(dev);
    const r = attach(tgw, app)(n.view);
    if (r.error) throw new Error();
    const [a] = aws.requiredActions(n.view, r.topology), arns = a.resources.map((x) => x.arn);
    expect(arns).toContain(`arn:aws:ec2:eu-west-2:${HOME}:transit-gateway/${tgw}`);
    expect(arns).toContain(`arn:aws:ec2:eu-west-2:${dev}:vpc/${app.vpc}`);
  });

  it("an SCP can keep an account from attaching anything", () => {
    const { n, dev, app, tgw } = shared();
    const scp = n.go((t) => aws.createScp(t, { name: "no-tgw", document: JSON.stringify({ Version: "2012-10-17", Statement: [{ Effect: "Deny", Action: "ec2:CreateTransitGatewayVpcAttachment", Resource: "*" }] }) }));
    n.go((t) => aws.attachScp(t, scp, dev));
    expect(n.as(dev).no(attach(tgw, app))).toMatch(/^UnauthorizedOperation.*service control policy/);
  });
});

describe("exports of a shared transit gateway", () => {
  type Template = { Parameters?: Record<string, { Default?: string }>; Conditions?: Record<string, unknown>; Resources: Record<string, { Type: string; Condition?: string; Properties: any }>; Outputs?: Record<string, { Value: unknown }> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const read = (t: T) => yamlToJs(parseYaml(aws.toCloudFormation(t))) as unknown as Template;
  const ofType = (y: Template, type: string) => Object.entries(y.Resources).filter(([, r]) => r.Type === type);
  /** For cfn-lint, by hand: EXPORT_DIR=... */
  const save = (name: string, t: T) => { if (process.env.EXPORT_DIR) { writeFileSync(`${process.env.EXPORT_DIR}/${name}.yaml`, aws.toCloudFormation(t)); writeFileSync(`${process.env.EXPORT_DIR}/${name}.tf`, aws.toTerraform(t)); } };
  const has = (y: Template, r: { Condition?: string }) => (y.Conditions![r.Condition!] as { "Fn::Not": [{ "Fn::Equals": [{ Ref: string }, ""] }] })["Fn::Not"][0]["Fn::Equals"][0].Ref;

  it("CloudFormation, the owner: the share, and what the other account's attachment needs once its ID is given", () => {
    const { n, app, dev, tgw } = attached({ with: (x) => [x.dev, x.ou, x.n.t.organization!.id] }), y = read(n.view), text = aws.toCloudFormation(n.view);
    save("tgw-owner", n.view);
    const [[, share]] = ofType(y, "AWS::RAM::ResourceShare");
    expect(share.Properties).toEqual({
      Name: "core network", AllowExternalPrincipals: "false", ResourceArns: [{ "Fn::Sub": "arn:aws:ec2:${AWS::Region}:${AWS::AccountId}:transit-gateway/${TransitGatewayCore}" }],
      Principals: [{ Ref: "AccountDev" }, { "Fn::GetAtt": ["OuWorkloads", "Arn"] }, { "Fn::GetAtt": ["Organization", "Arn"] }],
    });
    expect(y.Parameters![has(y, share)].Default).toBe("");
    expect(ofType(y, "AWS::EC2::TransitGatewayVpcAttachment")).toHaveLength(1);
    const theirs = ofType(y, "AWS::EC2::TransitGatewayRouteTableAssociation").filter(([, r]) => r.Condition);
    expect(theirs).toHaveLength(1);
    expect(theirs[0][1].Properties.TransitGatewayAttachmentId).toEqual({ Ref: has(y, theirs[0][1]) });
    expect(Object.values(y.Outputs!).map((o) => o.Value)).toContainEqual({ Ref: "TransitGatewayCore" });
    for (const id of [app.vpc, tgw, dev]) expect(JSON.stringify(y.Resources)).not.toContain(id);
    expect(text).toContain("doesn't accept it");
  });

  it("CloudFormation, the other account: its attachment, and routes once it's accepted", () => {
    const { n, dev, tgw } = attached();
    n.as(dev);
    const y = read(n.view);
    save("tgw-member", n.view);
    expect(ofType(y, "AWS::EC2::TransitGateway")).toEqual([]);
    const [[id, a]] = ofType(y, "AWS::EC2::TransitGatewayVpcAttachment"), [[, r]] = ofType(y, "AWS::EC2::Route");
    expect(a.Condition).toBeUndefined();
    expect(r.Properties.TransitGatewayId).toEqual(a.Properties.TransitGatewayId);
    expect(y.Parameters![a.Properties.TransitGatewayId.Ref].Default).toBeUndefined();
    expect(y.Parameters![has(y, r)].Default).toBe("");
    expect(Object.values(y.Outputs!).map((o) => o.Value)).toEqual([{ Ref: id }]);
    expect(JSON.stringify(y.Resources)).not.toContain(tgw);
    // With automatic acceptance there's nothing to wait for.
    const auto = attached({ autoAccept: true });
    auto.n.as(auto.dev);
    expect(ofType(read(auto.n.view), "AWS::EC2::Route")[0][1].Condition).toBeUndefined();
  });

  it("Terraform: an accepter for the owner, an attachment for the other account", () => {
    const { n, dev } = attached({ with: (x) => [x.dev, x.ou] }), mine = aws.toTerraform(n.view);
    parseHcl(mine);
    expect(mine).toMatch(/resource "aws_ram_sharing_with_organization" "sharing"/);
    expect(mine).toMatch(/principal += aws_organizations_account\.dev\.id/);
    expect(mine).toMatch(/principal += aws_organizations_organizational_unit\.workloads\.arn/);
    expect(mine).toMatch(/resource_arn += aws_ec2_transit_gateway\.core\.arn/);
    expect(mine).toMatch(/resource "aws_ec2_transit_gateway_vpc_attachment_accepter" "vpc_of_dev" \{\n  count +=/);
    expect(mine).toContain("aws_ec2_transit_gateway_vpc_attachment_accepter.vpc_of_dev[0].id");
    n.as(dev);
    const theirs = aws.toTerraform(n.view);
    parseHcl(theirs);
    expect(theirs).not.toMatch(/resource "aws_ec2_transit_gateway"|default_route_table_association|aws_ram/);
    expect(theirs).toMatch(/transit_gateway_id += var\.shared_transit_gateway_id/);
    expect(theirs).toMatch(/for_each = var\.app_accepted == "" \? \[\] : \[1\]/);
    const auto = attached({ autoAccept: true }), text = aws.toTerraform(auto.n.view);
    parseHcl(text);
    expect(text).toMatch(/auto_accept_shared_attachments += "enable"/);
    expect(text).not.toContain("attachment_accepter\"");
  });

  it("a member account that shares names the others as parameters, without what's gone", () => {
    const { n, dev, shop, ou } = shared();
    const tgw = n.as(dev).go((t) => aws.createTransitGateway(t, { name: "own" }));
    n.go((t) => aws.createResourceShare(t, { name: "own", transitGatewayIds: [tgw], principals: [shop, ou] }));
    save("tgw-member-shares", n.view);
    const [[, s]] = ofType(read(n.view), "AWS::RAM::ResourceShare");
    expect(s.Properties.Principals).toHaveLength(2);
    expect(aws.toTerraform(n.view)).toMatch(/principal += var\.share_with_shop/);
    n.as(HOME).go((t) => aws.closeAccount(t, shop));
    n.as(dev);
    expect(ofType(read(n.view), "AWS::RAM::ResourceShare")[0][1].Properties.Principals).toHaveLength(1);
    expect(aws.toCloudFormation(n.view)).toContain(`Left out: ${shop}`);
    parseHcl(aws.toTerraform(n.view));
  });
});
