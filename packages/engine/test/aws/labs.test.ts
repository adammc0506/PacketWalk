import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";
import { ACL_LAB, AWS_LABS, NAT_LAB, type AwsLab } from "../../../../apps/web/src/aws/labs";
import { testMarks } from "../../../../apps/web/src/aws/lastTest";
import { newSandbox, parseSandbox, parseTopology } from "../../../../apps/web/src/aws/saves";
import { ACL_LAB_IDS as ACL, aclLab, aclTemplate, NAT_LAB_IDS as NAT, natLab, publicPrivateTemplate } from "../../../../apps/web/src/aws/templates";
import { AWS_LAB_ORDER } from "../../../../apps/web/src/shared/labCatalogue";
import { progress } from "../../../../apps/web/src/shared/labSteps";

/** Plays a lab the way the site does: actions change the network, and tests and pages leave marks. */
class Player {
  t: aws.AwsTopology;
  visited: string[] = [];
  constructor(readonly lab: AwsLab) { this.t = lab.template(); }
  act(r: aws.Result) { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); this.t = r.topology; return r.id!; }
  open(page: string) { this.visited.push(page); }
  run(instance: string, command: string) {
    const r = aws.runAwsCommand(this.t, instance, command);
    if (r.test) this.visited.push(...testMarks(r.test));
    return r;
  }
  analyze(source: string, destination: string, port: number) {
    const r = aws.analyzeReachability(this.t, { source, destination, protocol: "tcp", port });
    this.visited.push(...aws.analysisMarks(r));
    return r;
  }
  /** Ids of the steps ticked now. */
  get ticked() { const p = progress(this.lab, this); return this.lab.steps.filter((_, n) => p.done[n]).map((s) => s.id); }
}
const CURL = "curl https://checkip.amazonaws.com";

describe("AWS networks to start from", () => {
  const all = [...AWS_GALLERY.map((g) => [g.id, g.build] as const), ...AWS_LABS.map((l) => [l.id, l.template] as const)];
  it.each(all)("%s is a network AWS would accept, and survives a save", (_, build) => {
    const t = build();
    expect(aws.validate(t)).toEqual([]);
    expect(parseTopology(JSON.stringify(t))).toEqual(t);
    const ids = [...t.vpcs, ...t.subnets, ...t.routeTables, ...t.securityGroups, ...t.networkAcls, ...t.internetGateways, ...t.natGateways, ...t.instances, ...t.elasticIps].map((r) => r.id);
    ids.push(...t.instances.map((i) => i.networkInterface.id), ...t.natGateways.flatMap((n) => ("networkInterfaceId" in n ? [n.networkInterfaceId] : [])), ...t.securityGroups.flatMap((g) => [...g.inbound, ...g.outbound].map((r) => r.id)));
    expect(new Set(ids).size).toBe(ids.length);
    // The form of a real id: a prefix and 17 hexadecimal digits, as newId makes them.
    for (const id of ids) expect(id).toMatch(/^[a-z]+-[0-9a-f]{17}$/);
  });
  it("each build is a new copy, and the VPC's defaults are the ones a new VPC gets", () => {
    expect(natLab()).not.toBe(natLab());
    const made = aws.createVpc(aws.emptyTopology(), { cidr: "10.0.0.0/16" });
    if (made.error) throw new Error(made.error.code);
    const t = natLab();
    const shape = (x: aws.AwsTopology) => JSON.stringify([x.networkAcls[0], x.securityGroups[0]]).replace(/[a-z]+-[0-9a-f]{17}/g, "id");
    expect(shape(t)).toBe(shape(made.topology));
    expect(aws.subnetsOfAcl(t, t.networkAcls[0])).toHaveLength(2);
  });
  it("a sandbox starts from the template it names, and an unknown one from the empty account", () => {
    expect(newSandbox("public-private")).toEqual({ topology: publicPrivateTemplate(), startId: "public-private", visited: [] });
    expect(newSandbox("gone").topology).toEqual(aws.emptyTopology());
    const s = newSandbox("network-acl");
    expect(parseSandbox(JSON.stringify(s))).toEqual(s);
  });
});

describe("the AWS lab catalogue", () => {
  it("lists every lab exactly once", () => {
    expect([...AWS_LAB_ORDER].sort()).toEqual(AWS_LABS.map((l) => l.id).sort());
  });
  it.each(AWS_LABS.map((l) => [l.id, l] as const))("%s starts with no step ticked, and links to things that exist", (_, lab) => {
    const p = new Player(lab);
    expect(p.ticked).toEqual([]);
    expect(new Set(lab.steps.map((s) => s.id)).size).toBe(lab.steps.length);
    for (const s of lab.steps) {
      const [, cloud, , id] = s.link.split("/");
      expect(cloud).toBe("aws");
      if (id) expect(JSON.stringify(p.t)).toContain(`"id":"${id}"`);
    }
  });
});

describe("lab: give a private subnet internet access", () => {
  const eipFor = (p: Player) => p.act(aws.allocateAddress(p.t, { name: "nat" }));
  const subnet = (p: Player, name: string) => p.t.subnets.find((s) => aws.nameOf(s) === name)!.id;

  it("starts broken for app-1 only", () => {
    const t = natLab();
    const app = aws.runAwsCommand(t, NAT.app, CURL);
    expect(app.test?.trace.ok).toBe(false);
    expect(app.test?.trace.steps.at(-1)).toMatchObject({ kind: "route-table", code: "NO_ROUTE_TO_DESTINATION" });
    expect(aws.runAwsCommand(t, t.instances[0].id, CURL).lines.join()).toContain("203.0.113.10");
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(NAT_LAB);
    const want: string[] = [];
    const ticks = (id: string) => { want.push(id); expect(p.ticked).toEqual(want); };
    p.run(NAT.app, CURL); ticks("see-failure");
    p.open(`routetables/${NAT.privateTable}/routes`); ticks("read-routes");
    const allocationId = eipFor(p);
    const nat = p.act(aws.createNatGateway(p.t, { subnetId: subnet(p, "public-a"), allocationId })); ticks("create-nat");
    p.act(aws.createRoute(p.t, NAT.privateTable, { destination: "0.0.0.0/0", natGatewayId: nat })); ticks("add-route");
    const eip = p.t.elasticIps[0].publicIp;
    expect(p.run(NAT.app, CURL).lines).toContain(eip); ticks("prove-it");
    expect(p.analyze(NAT.igw, NAT.app, 8080).explanation?.code).toBe("IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS"); ticks("no-way-in");
    expect(progress(NAT_LAB, p).complete).toBe(true);
    expect(aws.isPublicSubnet(p.t, p.t.subnets[1])).toBe(false);
  });

  it("a NAT gateway in the private subnet, or a route to the internet gateway, doesn't count", () => {
    const p = new Player(NAT_LAB);
    const allocationId = eipFor(p);
    const nat = p.act(aws.createNatGateway(p.t, { subnetId: NAT.privateSubnet, allocationId }));
    p.act(aws.createRoute(p.t, NAT.privateTable, { destination: "0.0.0.0/0", natGatewayId: nat }));
    expect(p.run(NAT.app, CURL).test?.trace.ok).toBe(false);
    expect(p.ticked).toEqual(["see-failure"]);
    p.act(aws.replaceRoute(p.t, NAT.privateTable, "0.0.0.0/0", { gatewayId: NAT.igw }));
    expect(p.run(NAT.app, CURL).test?.trace.steps.at(-1)?.code).toBe("IGW_PUBLIC_IP_ASSOCIATION_FOR_EGRESS");
    // That route makes the subnet public, so the NAT gateway in it now has a way out. app-1 still doesn't use it.
    expect(p.ticked).toEqual(["see-failure", "create-nat"]);
  });

  it("a regional NAT gateway works too", () => {
    const p = new Player(NAT_LAB);
    const nat = p.act(aws.createNatGateway(p.t, { availabilityMode: "regional", vpcId: p.t.vpcs[0].id }));
    p.act(aws.createRoute(p.t, NAT.privateTable, { destination: "0.0.0.0/0", natGatewayId: nat }));
    p.run(NAT.app, CURL);
    expect(p.ticked).toEqual(["see-failure", "create-nat", "add-route", "prove-it"]);
  });

  it("the gallery has it finished", () => {
    const t = publicPrivateTemplate();
    expect(aws.runAwsCommand(t, NAT.app, CURL).lines).toContain("203.0.113.20");
    expect(aws.runAwsCommand(t, t.instances[0].id, CURL).lines).toContain("203.0.113.10");
  });
});

describe("lab: the network ACL forgot the return traffic", () => {
  const NC = "nc -zv 10.1.1.10 8080";
  const reply = (from: number, to: number, cidr = "10.1.0.0/24"): aws.NetworkAclEntry => ({ number: 100, protocol: "tcp", from, to, cidr, action: "allow" });

  it("starts broken: the request arrives and the reply is dropped", () => {
    const r = aws.runAwsCommand(aclLab(), ACL.web, NC);
    expect(r.lines.join("\n")).toContain("timed out");
    expect(r.test?.trace.delivered?.instanceId).toBe(ACL.api);
    expect(r.test?.trace.steps.at(-1)).toMatchObject({ kind: "network-acl", reply: true, id: ACL.acl, code: "SUBNET_ACL_RESTRICTION" });
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(ACL_LAB);
    const want: string[] = [];
    const ticks = (id: string) => { want.push(id); expect(p.ticked).toEqual(want); };
    p.run(ACL.web, NC); ticks("see-timeout");
    p.open(`securitygroups/${ACL.apiGroup}/inbound`); ticks("rule-out-group");
    const a = p.analyze(ACL.web, ACL.api, 8080);
    expect(a.explanation).toMatchObject({ code: "SUBNET_ACL_RESTRICTION", path: "return", id: ACL.acl }); ticks("analyze");
    p.act(aws.addNetworkAclEntry(p.t, ACL.acl, "outbound", reply(1024, 65535))); ticks("fix-rule");
    expect(p.run(ACL.web, NC).test?.trace.ok).toBe(true); ticks("prove-it");
    expect(p.run(ACL.web, "ping 10.1.1.10").test?.trace.ok).toBe(false); ticks("still-closed");
    expect(progress(ACL_LAB, p).complete).toBe(true);
  });

  it("half a port range, another destination, or another network ACL isn't the fix; Amazon Linux's own range is", () => {
    const after = (edit: (t: aws.AwsTopology) => aws.Result) => { const p = new Player(ACL_LAB); p.act(edit(p.t)); return p.ticked; };
    expect(after((t) => aws.addNetworkAclEntry(t, ACL.acl, "outbound", reply(49152, 65535)))).toEqual([]);
    expect(after((t) => aws.addNetworkAclEntry(t, ACL.acl, "outbound", reply(8080, 8080)))).toEqual([]);
    expect(after((t) => aws.addNetworkAclEntry(t, ACL.acl, "outbound", reply(1024, 65535, "10.2.0.0/24")))).toEqual([]);
    expect(after((t) => aws.associateNetworkAcl(t, ACL.privateSubnet, undefined))).toEqual([]);
    expect(after((t) => aws.addNetworkAclEntry(t, ACL.acl, "outbound", reply(32768, 61000)))).toEqual(["fix-rule"]);
  });

  it("the gallery has it finished", () => {
    expect(aws.runAwsCommand(aclTemplate(), ACL.web, NC).test?.trace.ok).toBe(true);
    expect(aws.runAwsCommand(aclTemplate(), ACL.web, "ping 10.1.1.10").test?.trace.ok).toBe(false);
  });
});
