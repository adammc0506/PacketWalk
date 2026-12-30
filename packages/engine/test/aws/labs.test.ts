import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";
import { ACL_LAB, ALB_LAB, AWS_LABS, CHANGE_SET_LAB, INSPECT_LAB, NAT_LAB, PEERING_LAB, RESOLVER_LAB, S3_LAB, SCP_LAB, TGW_LAB, VPN_LAB, type AwsLab } from "../../../../apps/web/src/aws/labs";
import { httpMark, lookupMark, refusalMarks, testMarks } from "../../../../apps/web/src/aws/lastTest";
import { newSandbox, parseSandbox, parseTopology } from "../../../../apps/web/src/aws/saves";
import { ACL_LAB_IDS as ACL, aclLab, aclTemplate, DX_IDS as DX, DX_TGW_IDS as DXT, dxTemplate, dxTransitTemplate, ALB_LAB_IDS as ALB, albLab, albTemplate, CHANGE_SET_LAB_IDS as CS, changeSetLab, changeSetTemplate, ORDERS_WITH_ROOM, INSPECT_LAB_IDS as FW, inspectLab, inspectTemplate, LANDING_ZONE_IDS as LZ, landingZoneTemplate, scpLab, NAT_LAB_IDS as NAT, natLab, PEERING_LAB_IDS as PCX, peeringLab, peeringTemplate, publicPrivateTemplate, RESOLVER_LAB_IDS as RES, resolverLab, resolverTemplate, S3_LAB_IDS as S3, s3Lab, s3Template, TGW_LAB_IDS as TGW, tgwLab, tgwTemplate, VPN_LAB_IDS as VPN, vpnLab, vpnTemplate } from "../../../../apps/web/src/aws/templates";
import { LZ as LZM, LZ_JOURNEYS } from "../../../../apps/web/src/aws/landingZoneMap";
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
    if (r.lookup) this.visited.push(lookupMark(instance, r.lookup));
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
    const ids = [...t.vpcs, ...t.subnets, ...t.routeTables, ...t.securityGroups, ...t.networkAcls, ...t.internetGateways, ...t.natGateways, ...t.peeringConnections, ...t.instances, ...t.elasticIps, ...t.transitGateways, ...t.transitGatewayAttachments, ...t.transitGatewayRouteTables, ...t.vpcEndpoints].map((r) => r.id);
    ids.push(...t.instances.map((i) => i.networkInterface.id), ...t.loadBalancers.flatMap((l) => l.interfaces.map((n) => n.id)), ...t.transitGatewayAttachments.flatMap((a) => a.interfaces.map((n) => n.id)), ...t.networkFirewalls.flatMap((f) => f.interfaces.flatMap((n) => [n.id, n.endpointId])), ...t.natGateways.flatMap((n) => ("networkInterfaceId" in n ? [n.networkInterfaceId] : [])), ...t.securityGroups.flatMap((g) => [...g.inbound, ...g.outbound].map((r) => r.id)));
    expect(new Set(ids).size).toBe(ids.length);
    // The form of a real id: a prefix and 17 hexadecimal digits, as newId makes them.
    for (const id of ids) expect(id).toMatch(/^[a-z]+(-attach|-rtb)?-[0-9a-f]{17}$/);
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

describe("lab: peer two VPCs", () => {
  const NC = "nc -zv 10.20.1.10 5432";
  const at = (p: Player, command: string) => p.run(PCX.app, command).test!.trace;

  it("starts with app on its own, and data and tools working together", () => {
    const t = peeringLab();
    expect(aws.runAwsCommand(t, PCX.app, NC).test?.trace.steps.at(-1)).toMatchObject({ kind: "route-table", code: "NO_ROUTE_TO_DESTINATION" });
    expect(aws.runAwsCommand(t, PCX.mon, NC).test?.trace.ok).toBe(true);
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(PEERING_LAB);
    const ids = PEERING_LAB.steps.map((s) => s.id);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    expect(at(p, NC).ok).toBe(false);
    done(1);
    const pcx = p.act(aws.createPeeringConnection(p.t, { vpcId: PCX.appVpc, peerVpcId: PCX.dataVpc }));
    done(2);
    p.act(aws.acceptPeeringConnection(p.t, pcx));
    done(3);
    p.act(aws.createRoute(p.t, PCX.appTable, { destination: "10.20.0.0/16", vpcPeeringConnectionId: pcx }));
    done(4);
    p.act(aws.createRoute(p.t, PCX.dataTable, { destination: "10.10.0.0/16", vpcPeeringConnectionId: pcx }));
    done(5);
    expect(at(p, NC).steps.at(-1)).toMatchObject({ kind: "security-group", code: "ENI_SG_RULES_MISMATCH" });
    done(5);
    p.act(aws.addSecurityGroupRule(p.t, PCX.dbGroup, "inbound", { protocol: "tcp", from: 5432, to: 5432, peer: { groupId: PCX.appGroup } }));
    done(6);
    expect(at(p, NC).ok).toBe(true);
    done(7);
    expect(at(p, "ping 10.30.1.10").ok).toBe(false);
    done(8);
    // As the last step says: a route doesn't help.
    p.act(aws.createRoute(p.t, PCX.appTable, { destination: "10.30.0.0/16", vpcPeeringConnectionId: pcx }));
    expect(at(p, "ping 10.30.1.10").steps.at(-1)).toMatchObject({ kind: "vpc-peering-connection", code: "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR" });
    done(8);
  });

  it("is what the gallery's network does", () => {
    const t = peeringTemplate();
    expect(aws.runAwsCommand(t, PCX.app, NC).test?.trace.ok).toBe(true);
    expect(aws.runAwsCommand(t, PCX.mon, NC).test?.trace.ok).toBe(true);
    expect(aws.runAwsCommand(t, PCX.app, "ping 10.30.1.10").test?.trace.ok).toBe(false);
    // The terminal's own examples aim at the peer, when there's nobody closer.
    expect(aws.exampleCommands(t, t.instances.find((i) => i.id === PCX.app)!)).toContain(NC);
  });
});

describe("lab: S3 traffic still goes through the NAT", () => {
  const LS = "aws s3 ls s3://packetwalk-reports";
  const create = (p: Player, ...routeTableIds: string[]) => p.act(aws.createVpcEndpoint(p.t, { vpcId: S3.vpc, service: "s3", routeTableIds }));
  const way = (t: aws.AwsTopology, command = LS) => aws.runAwsCommand(t, S3.worker, command);

  it("starts working, through the NAT gateway", () => {
    const r = way(s3Lab());
    expect(r.lines.join()).toContain("over the public endpoint, from 203.0.113.20");
    expect(r.test?.trace.hops).toContain(S3.nat);
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(S3_LAB);
    const ids = S3_LAB.steps.map((s) => s.id);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    p.run(S3.worker, LS); done(1);
    p.open(`routetables/${S3.privateTable}/routes`); done(2);
    p.act(aws.editVpcSettings(p.t, S3.vpc, { dnsSupport: true, dnsHostnames: true })); done(3);
    const e = create(p, S3.privateTable); done(4);
    const r = p.run(S3.worker, LS);
    expect(r.lines.join()).toContain("through the gateway endpoint");
    expect(r.test?.trace.hops).toEqual([e]); done(5);
    expect(p.run(S3.worker, CURL).lines).toContain("203.0.113.20"); done(6);
    expect(progress(S3_LAB, p).complete).toBe(true);
  });

  it("no route table, the wrong one, or an endpoint for DynamoDB isn't the fix; adding the right table afterwards is", () => {
    for (const tables of [[], [S3.publicTable], [s3Lab().vpcs[0].mainRouteTableId]]) {
      const p = new Player(S3_LAB);
      const e = create(p, ...tables);
      p.run(S3.worker, LS);
      expect(p.ticked).not.toContain("create-endpoint");
      expect(p.ticked).not.toContain("prove-it");
      p.act(aws.setEndpointRouteTables(p.t, e, [S3.privateTable]));
      p.run(S3.worker, LS);
      expect(p.ticked).toEqual(expect.arrayContaining(["create-endpoint", "prove-it"]));
    }
    const p = new Player(S3_LAB);
    p.act(aws.createVpcEndpoint(p.t, { vpcId: S3.vpc, service: "dynamodb", routeTableIds: [S3.privateTable] }));
    p.run(S3.worker, LS);
    expect(p.ticked).toEqual(["see-nat"]);
  });

  it("without the NAT gateway S3 still works, and the internet doesn't", () => {
    const t = s3Template();
    const alone = aws.deleteNatGateway(t, S3.nat);
    if (alone.error) throw new Error(alone.error.code);
    expect(way(alone.topology).test?.trace.ok).toBe(true);
    expect(way(alone.topology, CURL).test?.trace.ok).toBe(false);
    expect(way(t).test?.trace.hops).not.toContain(S3.nat);
    expect(way(t, CURL).lines).toContain("203.0.113.20");
  });
});

describe("lab: the VPC can't resolve on-premises names", () => {
  const ASK = `nslookup ${RES.name}`;
  const rule = (p: Player, more: Partial<aws.ResolverRuleInput> = {}) => p.act(aws.createResolverRule(p.t, { name: "corp", domain: RES.domain, type: "FORWARD", resolverEndpointId: RES.endpoint, targets: [{ ip: RES.dnsIp }], ...more }));
  const allow = (p: Player, protocol: string, cidr = `${RES.dnsIp}/32`) => p.act(aws.addSecurityGroupRule(p.t, RES.group, "outbound", { protocol, from: 53, to: 53, peer: { cidr } }));
  const use = (p: Player, r: string, vpcId: string = RES.appVpc) => p.act(aws.associateResolverRule(p.t, r, vpcId));
  const said = (p: Player, command = ASK) => p.run(RES.app, command).lines.join("\n");

  it("can be played to the end, one step at a time", () => {
    const p = new Player(RESOLVER_LAB);
    const ids = RESOLVER_LAB.steps.map((s) => s.id);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    expect(said(p)).toContain("NXDOMAIN"); done(1);
    p.open(`resolverendpoints/${RES.endpoint}/rules`); done(2);
    const r = rule(p); done(3);
    // A rule that no VPC uses changes nothing.
    expect(said(p)).toContain("NXDOMAIN"); done(3);
    use(p, r); done(4);
    const failed = said(p);
    expect(failed).toContain("SERVFAIL");
    expect(failed).toContain("don't allow outbound UDP 53"); done(5);
    allow(p, "udp"); done(6);
    expect(said(p)).toContain(`Address: ${RES.filesIp}`); done(7);
    expect(said(p, `nc -zv ${RES.name} 443`)).toContain("succeeded"); done(8);
    expect(progress(RESOLVER_LAB, p).complete).toBe(true);
  });

  it("can be finished when the security group is fixed first, or the VPC is picked in the rule's form", () => {
    const p = new Player(RESOLVER_LAB);
    allow(p, "udp");
    expect(p.ticked).toEqual(["allow-udp"]);
    said(p);
    p.open(`resolverendpoints/${RES.endpoint}/rules`);
    use(p, rule(p));
    said(p);
    said(p, `nc -zv ${RES.name} 443`);
    expect(progress(RESOLVER_LAB, p).complete).toBe(true);
  });

  it("a rule for another domain, the wrong server or the wrong VPC isn't the fix; one for the name itself or for every name is", () => {
    for (const wrong of [{ domain: "example.com" }, { targets: [{ ip: RES.filesIp }] }, { targets: [{ ip: RES.dnsIp, port: 5353 }] }, { type: "SYSTEM" as const, resolverEndpointId: undefined, targets: undefined }]) {
      const p = new Player(RESOLVER_LAB);
      use(p, rule(p, wrong));
      allow(p, "udp");
      said(p);
      for (const step of ["create-rule", "associate", "resolve"]) expect(p.ticked, JSON.stringify(wrong)).not.toContain(step);
    }
    const p = new Player(RESOLVER_LAB);
    use(p, rule(p), p.t.vpcs.find((v) => v.id !== RES.appVpc)!.id);
    expect(p.ticked).toEqual(["create-rule"]);
    for (const domain of [RES.name, "."]) {
      const q = new Player(RESOLVER_LAB);
      allow(q, "udp");
      use(q, rule(q, { domain }));
      expect(said(q), domain).toContain(`Address: ${RES.filesIp}`);
      expect(q.ticked).toEqual(expect.arrayContaining(["create-rule", "associate", "resolve"]));
    }
  });

  it("the endpoint needs UDP and TCP, to the DNS server itself", () => {
    const p = new Player(RESOLVER_LAB);
    allow(p, "udp", "10.70.0.0/16");
    expect(p.ticked).toEqual([]);
    allow(p, "udp");
    expect(p.ticked).toEqual(["allow-udp"]);
    const tcp = resolverLab().securityGroups.find((g) => g.id === RES.group)!.outbound[0].id;
    p.act(aws.deleteSecurityGroupRule(p.t, RES.group, "outbound", tcp));
    expect(p.ticked).toEqual([]);
  });

  it("asking dns-1 directly works from the start, and isn't mistaken for the endpoint's query", () => {
    const p = new Player(RESOLVER_LAB);
    expect(said(p, `${ASK} ${RES.dnsIp}`)).toContain(`Address: ${RES.filesIp}`);
    expect(p.ticked).not.toContain("ask-again");
  });

  it("the finished network resolves the name from both of the endpoint's addresses, and leaves other names alone", () => {
    const t = resolverTemplate();
    const r = aws.runAwsCommand(t, RES.app, ASK);
    expect(r.lines.join("\n")).toContain(`Address: ${RES.filesIp}`);
    expect(r.lines.join("\n")).not.toContain("gets no answer");
    expect(aws.runAwsCommand(t, RES.app, "nslookup example.com").test).toBeUndefined();
  });
});

describe("lab: every target is unhealthy behind the ALB", () => {
  /** The Test tab's request, from a browser on the internet. */
  const send = (p: { t: aws.AwsTopology; visited: string[] }, turn = 0) => {
    const l = p.t.loadBalancers[0];
    const r = aws.requestToLoadBalancer(p.t, l, { source: aws.INTERNET, port: 80, host: aws.loadBalancerDnsName(l), uri: "/", turn });
    if (r.answer) p.visited.push(httpMark(aws.INTERNET, { loadBalancerId: l.id, status: r.answer.status }));
    return r.answer!;
  };
  const reasons = (t: aws.AwsTopology) => aws.targetHealth(t, t.targetGroups[0]).map((h) => h.reason ?? h.state);
  const allow = (p: Player, peer: aws.SecurityGroupRule["peer"]) => p.act(aws.addSecurityGroupRule(p.t, ALB.webGroup, "inbound", { protocol: "tcp", from: 80, to: 80, peer }));
  const check = (p: Player, more: Partial<aws.HealthCheck>) => p.act(aws.setHealthCheck(p.t, ALB.targets, { ...p.t.targetGroups[0].healthCheck, ...more }));

  it("can be played to the end, one step at a time", () => {
    const p = new Player(ALB_LAB);
    const ids = ALB_LAB.steps.map((s) => s.id);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    expect(send(p)).toMatchObject({ status: 504, from: "load balancer" }); done(1);
    expect(reasons(p.t)).toEqual(["Target.Timeout", "Target.Timeout"]);
    p.open(`targetgroups/${ALB.targets}/targets`); done(2);
    allow(p, { groupId: ALB.albGroup }); done(3);
    expect(reasons(p.t)).toEqual(["Target.ResponseCodeMismatch", "Target.ResponseCodeMismatch"]);
    const open = send(p);
    expect(open).toMatchObject({ status: 200, from: "target" });
    expect(open.why).toContain("although it's unhealthy"); done(4);
    p.open(`targetgroups/${ALB.targets}/healthchecks`); done(5);
    check(p, { path: "/" }); done(6);
    expect(reasons(p.t)).toEqual(["healthy", "healthy"]);
    expect(progress(ALB_LAB, p).complete).toBe(true);
  });

  it("the servers' rule for the customers' network matches the browser, which they never see", () => {
    const [rule] = albLab().securityGroups.find((g) => g.id === ALB.webGroup)!.inbound;
    const verdict = (remoteIp: string) => aws.securityGroupVerdict(albLab(), albLab().securityGroups.filter((g) => g.id === ALB.webGroup), "inbound", { protocol: "tcp", port: 80, remoteIp }).allowed;
    expect(rule.peer).toEqual({ cidr: "198.51.100.0/24" });
    expect(verdict(aws.INTERNET_CLIENT_IP)).toBe(true);
    expect(albLab().loadBalancers[0].interfaces.map((n) => verdict(n.privateIp))).toEqual([false, false]);
  });

  it("the nodes' subnets work as a source too; one of the two, or the servers' own group, isn't the fix", () => {
    for (const wrong of [{ cidr: "10.90.11.0/24" }, { groupId: ALB.webGroup }]) { const p = new Player(ALB_LAB); allow(p, wrong); expect(p.ticked).toEqual([]); }
    const p = new Player(ALB_LAB);
    allow(p, { cidr: "10.90.11.0/24" }); allow(p, { cidr: "10.90.12.0/24" });
    expect(p.ticked).toEqual(["allow-alb"]);
  });

  it("the health check can be fixed first, or by giving both servers the page, but not by accepting 404", () => {
    const first = new Player(ALB_LAB);
    check(first, { path: "/" });
    expect(first.ticked).toEqual([]);
    allow(first, { groupId: ALB.albGroup });
    expect(first.ticked).toEqual(["allow-alb", "fix-check"]);

    const page = new Player(ALB_LAB);
    allow(page, { groupId: ALB.albGroup });
    page.act(aws.setWebPaths(page.t, ALB.web1, []));
    expect(page.ticked).toEqual(["allow-alb"]);
    page.act(aws.setWebPaths(page.t, ALB.web2, []));
    expect(page.ticked).toEqual(["allow-alb", "fix-check"]);

    const codes = new Player(ALB_LAB);
    allow(codes, { groupId: ALB.albGroup });
    check(codes, { matcher: "200,404" });
    expect(reasons(codes.t)).toEqual(["healthy", "healthy"]);
    expect(codes.ticked).toEqual(["allow-alb"]);
  });

  it("the gallery has it finished: the servers take turns, and a stopped one is left out", () => {
    const p = { t: albTemplate(), visited: [] };
    expect([0, 1].map((turn) => send(p, turn).body)).toEqual(["Hello from web-1 (simulated web server)", "Hello from web-2 (simulated web server)"]);
    const stopped = { ...p, t: { ...p.t, instances: p.t.instances.map((i) => (i.id === ALB.web1 ? { ...i, state: "stopped" as const } : i)) } };
    expect([0, 1].map((turn) => send(stopped, turn).body)).toEqual(Array(2).fill("Hello from web-2 (simulated web server)"));
  });
});

describe("lab: keep dev apart from prod", () => {
  const PROD = "nc -zv 10.50.1.10 443", REPO = "nc -zv 10.60.1.10 443", DEV = "nc -zv 10.40.1.10 8080";
  const attachment = (vpcId: string) => aws.attachmentBetween(tgwLab(), TGW.hub, vpcId)!.id;
  const [dev, prod, shared] = [TGW.devVpc, TGW.prodVpc, TGW.sharedVpc].map(attachment);
  const ok = (t: aws.AwsTopology, from: string, command: string) => aws.runAwsCommand(t, from, command).test!.trace.ok;
  const move = (p: Player, a: string, table: string) => { p.act(aws.disassociateTgwRouteTable(p.t, TGW.hubTable, a)); p.act(aws.associateTgwRouteTable(p.t, table, a)); };

  it("starts as the transit gateway's defaults leave it: everyone reaches everyone", () => {
    const t = tgwLab();
    for (const [from, command] of [[TGW.dev, PROD], [TGW.dev, REPO], [TGW.prod, REPO], [TGW.prod, DEV], [TGW.repo, DEV], [TGW.repo, PROD]]) expect(ok(t, from, command), `${from} ${command}`).toBe(true);
    // The same as attaching the VPCs by hand, one after the other.
    let made: aws.AwsTopology = { ...t, transitGatewayAttachments: [], transitGatewayRouteTables: t.transitGatewayRouteTables.map((r) => ({ ...r, propagatingIds: [] })) };
    for (const s of t.subnets) { const r = aws.createVpcAttachment(made, { transitGatewayId: TGW.hub, vpcId: s.vpcId, subnetIds: [s.id] }); if (r.error) throw new Error(r.error.code); made = r.topology; }
    const shape = (x: aws.AwsTopology) => [x.transitGatewayAttachments.map((a) => [a.vpcId, a.routeTableId, a.applianceMode]), aws.tgwRoutesOf(x, x.transitGatewayRouteTables[0]).map((r) => [r.destination, r.type, r.state])];
    expect(shape(made)).toEqual(shape(t));
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(TGW_LAB);
    const ids = TGW_LAB.steps.map((s) => s.id);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    expect(p.run(TGW.dev, PROD).test!.trace.ok).toBe(true); done(1);
    p.open(`tgwroutetables/${TGW.hubTable}/routes`); done(2);
    const table = p.act(aws.createTgwRouteTable(p.t, { name: "isolated", transitGatewayId: TGW.hub })); done(3);
    p.act(aws.setTgwPropagation(p.t, table, shared, true)); done(4);
    // Between the two halves of the move dev is cut off, as the step says.
    p.act(aws.disassociateTgwRouteTable(p.t, TGW.hubTable, dev)); done(4);
    expect(aws.runAwsCommand(p.t, TGW.dev, REPO).test!.trace.steps.at(-1)).toMatchObject({ code: "TGW_ATTACH_MISSING_TGW_RTB_ASSOCIATION" });
    p.act(aws.associateTgwRouteTable(p.t, table, dev)); done(5);
    // With only dev moved, prod's request arrives and the reply is lost.
    expect(aws.runAwsCommand(p.t, TGW.prod, DEV).test!.trace.steps.at(-1)).toMatchObject({ kind: "transit-gateway-route-table", reply: true, id: table });
    move(p, prod, table); done(6);
    expect(p.run(TGW.dev, PROD).test!.trace.steps.at(-1)).toMatchObject({ kind: "transit-gateway-route-table", id: table, code: "TGW_RTB_NO_ROUTE_TO_TGW_ATTACHMENT" }); done(7);
    expect(p.run(TGW.dev, REPO).test!.trace.ok).toBe(true); done(7);
    expect(p.run(TGW.prod, REPO).test!.trace.ok).toBe(true); done(8);
    // And now prod's request doesn't arrive either.
    const toDev = aws.runAwsCommand(p.t, TGW.prod, DEV).test!.trace.steps.at(-1)!;
    expect(toDev).toMatchObject({ kind: "transit-gateway-route-table", id: table });
    expect(toDev.reply).toBeFalsy();
    expect(progress(TGW_LAB, p).complete).toBe(true);
  });

  it("propagating everyone to the new table, or cutting shared's way back, isn't the fix; a table each is", () => {
    const wide = new Player(TGW_LAB);
    const table = wide.act(aws.createTgwRouteTable(wide.t, { transitGatewayId: TGW.hub }));
    for (const a of [dev, prod, shared]) wide.act(aws.setTgwPropagation(wide.t, table, a, true));
    move(wide, dev, table);
    expect(wide.ticked).toEqual(["create-table"]);

    const cut = new Player(TGW_LAB);
    for (const a of [dev, prod]) cut.act(aws.setTgwPropagation(cut.t, TGW.hubTable, a, false));
    expect(cut.run(TGW.dev, REPO).test!.trace.ok).toBe(false);
    expect(cut.ticked).toEqual([]);

    const each = new Player(TGW_LAB);
    for (const a of [dev, prod]) { const own = each.act(aws.createTgwRouteTable(each.t, { transitGatewayId: TGW.hub })); each.act(aws.setTgwPropagation(each.t, own, shared, true)); move(each, a, own); }
    for (const [from, command] of [[TGW.dev, PROD], [TGW.dev, REPO], [TGW.prod, REPO]]) each.run(from, command);
    expect(each.ticked).toEqual(TGW_LAB.steps.map((s) => s.id).filter((s) => s !== "see-problem" && s !== "read-table"));
  });

  it("is what the gallery's network does", () => {
    const t = tgwTemplate();
    for (const [from, command, want] of [[TGW.dev, REPO, true], [TGW.prod, REPO, true], [TGW.repo, DEV, true], [TGW.repo, PROD, true], [TGW.dev, PROD, false], [TGW.prod, DEV, false]] as const) expect(ok(t, from, command), `${from} ${command}`).toBe(want);
  });
});

describe("lab: inspect traffic between VPCs", () => {
  const DB = "nc -zv 10.120.1.10 5432", SSH = "nc -zv 10.120.1.10 22";
  const [app, data] = [FW.appVpc, FW.dataVpc].map((v) => aws.attachmentBetween(inspectLab(), FW.hub, v)!.id);
  const ids = INSPECT_LAB.steps.map((s) => s.id);
  const toFirewall = (p: Player, destination = "0.0.0.0/0") => p.act(aws.createTgwRoute(p.t, FW.spokesTable, { destination, attachmentId: FW.inspectionAttachment }));
  const stop = (p: Player, a: string, table: string = FW.spokesTable) => p.act(aws.setTgwPropagation(p.t, table, a, false));
  const appliance = (p: Player, on = true) => p.act(aws.modifyVpcAttachment(p.t, FW.inspectionAttachment, { applianceMode: on }));
  const rule = (p: Player, more: Partial<aws.StatefulRule> = {}) => p.act(aws.saveStatefulRule(p.t, FW.rules, { action: "DROP", protocol: "TCP", source: "10.110.0.0/16", sourcePort: "ANY", direction: "FORWARD", destination: "10.120.0.0/16", destinationPort: "22", ...more }));
  const at = (p: Player, command: string) => p.run(FW.app, command).test!.trace;

  it("starts with app and data in touch directly, for everything", () => {
    const p = new Player(INSPECT_LAB);
    for (const command of [DB, SSH]) expect(at(p, command)).toMatchObject({ ok: true, hops: [FW.hub] });
    expect(p.t.subnets.find((s) => s.id === p.t.instances[0].subnetId)!.az).not.toBe(p.t.subnets.find((s) => s.id === p.t.instances[1].subnetId)!.az);
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(INSPECT_LAB);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    expect(at(p, DB).ok).toBe(true); done(1);
    p.open(`tgwroutetables/${FW.spokesTable}/routes`); done(2);
    toFirewall(p); done(3);
    // As the step says, the more specific routes still win.
    expect(at(p, DB)).toMatchObject({ ok: true, hops: [FW.hub] }); done(3);
    stop(p, app); done(3);
    // One direction only: the firewall gets a reply to a request it never saw.
    expect(at(p, DB)).toMatchObject({ ok: false }); done(3);
    stop(p, data); done(4);
    const lost = at(p, DB);
    expect(lost.summary).toContain("goes through the firewall between-vpcs in eu-west-2a, but the reply comes back in eu-west-2b"); done(5);
    appliance(p); done(6);
    expect(at(p, DB)).toMatchObject({ ok: true, hops: [FW.hub, FW.endpointA, FW.hub] }); done(7);
    expect(at(p, SSH).ok).toBe(true); done(7);
    rule(p); done(8);
    expect(at(p, SSH).steps.at(-1)).toMatchObject({ kind: "network-firewall", verdict: "fail" }); done(9);
    expect(at(p, DB).ok).toBe(true);
    expect(progress(INSPECT_LAB, p).complete).toBe(true);
    // The network that comes out is the gallery's.
    const shape = (t: aws.AwsTopology) => [t.transitGatewayRouteTables, t.transitGatewayAttachments, t.firewallRuleGroups];
    expect(shape(p.t)).toEqual(shape(inspectTemplate()));
  });

  it("static routes for the VPCs' own blocks do both routing steps at once; a route for one direction does neither", () => {
    const p = new Player(INSPECT_LAB);
    toFirewall(p, "10.120.0.0/16");
    expect(p.ticked).toEqual([]);
    toFirewall(p, "10.110.0.0/16");
    expect(p.ticked).toEqual(["add-default", "close-direct"]);
  });

  it("deleting the wrong propagations, or only one, isn't the fix", () => {
    const wrong = new Player(INSPECT_LAB);
    toFirewall(wrong);
    for (const a of [app, data]) stop(wrong, a, FW.inspectionTable);
    expect(wrong.ticked).toEqual(["add-default"]);
    const none = new Player(INSPECT_LAB);
    for (const a of [app, data]) stop(none, a);
    expect(at(none, DB).steps.at(-1)).toMatchObject({ kind: "transit-gateway-route-table" });
    expect(none.ticked).toEqual([]);
  });

  it("can be finished with appliance mode on from the start", () => {
    const p = new Player(INSPECT_LAB);
    appliance(p); rule(p);
    p.open(`tgwroutetables/${FW.spokesTable}/routes`);
    toFirewall(p); stop(p, app); stop(p, data);
    expect(p.ticked).not.toContain("see-zones");
    at(p, DB); at(p, SSH);
    expect(progress(INSPECT_LAB, p).complete).toBe(true);
  });

  it("appliance mode on app or data doesn't help", () => {
    const p = new Player(INSPECT_LAB);
    toFirewall(p); stop(p, app); stop(p, data);
    for (const a of [app, data]) p.act(aws.modifyVpcAttachment(p.t, a, { applianceMode: true }));
    expect(at(p, DB).ok).toBe(false);
    expect(p.ticked).not.toContain("appliance-mode");
  });

  it("a reject rule, or one for everything else, blocks SSH too; an alert, another port or the other direction doesn't", () => {
    const after = (more: Partial<aws.StatefulRule>) => { const p = new Player(INSPECT_LAB); rule(p, more); return p.ticked; };
    for (const more of [{ action: "REJECT" as const }, { protocol: "IP" as const, destinationPort: "ANY" }]) expect(after(more), JSON.stringify(more)).toEqual(["block-ssh"]);
    for (const more of [{ action: "ALERT" as const }, { destinationPort: "2222" }, { source: "10.120.0.0/16", destination: "10.110.0.0/16" }]) expect(after(more), JSON.stringify(more)).toEqual([]);
    // Dropping everything after taking the pass rule away costs the database its connection.
    const p = new Player(INSPECT_LAB);
    p.act(aws.deleteStatefulRule(p.t, FW.rules, 1));
    rule(p, { protocol: "IP", destinationPort: "ANY" });
    expect(p.ticked).toEqual([]);
  });

  it("is what the gallery's network does, until appliance mode is off", () => {
    const t = inspectTemplate();
    const ok = (x: aws.AwsTopology, command: string) => aws.runAwsCommand(x, FW.app, command).test!.trace.ok;
    expect([ok(t, DB), ok(t, SSH)]).toEqual([true, false]);
    const off = aws.modifyVpcAttachment(t, FW.inspectionAttachment, { applianceMode: false });
    if (off.error) throw new Error(off.error.code);
    expect(ok(off.topology, DB)).toBe(false);
  });
});

describe("lab: the branch can't reach the VPC", () => {
  const ids = VPN_LAB.steps.map((s) => s.id);
  /** What the customer gateway's "Test from on premises" tab does. */
  const from = (p: Player, host: string) => {
    const request: aws.AwsWalkRequest = { source: host, destinationIp: VPN.ordersIp, protocol: "tcp", port: 443 };
    const trace = aws.walk(p.t, request);
    p.visited.push(...testMarks({ request, trace }));
    return trace;
  };
  const propagate = (p: Player, table: string = VPN.privateTable) => p.act(aws.setVgwRoutePropagation(p.t, table, VPN.vgw, true));
  const prefixes = (p: Player, ...cidrs: string[]) => p.act(aws.setVpnStaticRoutes(p.t, VPN.vpn, cidrs));

  it("starts with requests that arrive and replies that have no route, for both of the branch's networks", () => {
    const p = new Player(VPN_LAB);
    for (const host of [VPN.office, VPN.till]) expect(from(p, host).steps.at(-1)).toMatchObject({ kind: "route-table", verdict: "fail", reply: true });
    expect(p.t.vpnConnections[0].tunnels.every((n) => n.up)).toBe(true);
  });

  it("can be played to the end, one step at a time", () => {
    const p = new Player(VPN_LAB);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    expect(from(p, VPN.office).ok).toBe(false); done(1);
    p.open(`vpnconnections/${VPN.vpn}/tunnels`); done(2);
    p.open(`routetables/${VPN.privateTable}/routes`); done(3);
    propagate(p); done(4);
    expect(from(p, VPN.office).ok).toBe(true); done(5);
    expect(from(p, VPN.till).steps.at(-1)).toMatchObject({ kind: "route-table", reply: true }); done(6);
    prefixes(p, "192.168.10.0/24", "192.168.20.0/24"); done(7);
    expect(from(p, VPN.till).ok).toBe(true); done(8);
    expect(progress(VPN_LAB, p).complete).toBe(true);
    // The network that comes out is the gallery's.
    expect(p.t).toEqual(vpnTemplate());
  });

  it("the main route table has the route, and it's no use to a subnet with a table of its own", () => {
    const t = vpnLab();
    const main = t.routeTables.find((r) => r.id === t.vpcs[0].mainRouteTableId)!;
    expect(aws.propagatedRoutes(t, main).map((r) => r.destination)).toEqual(["192.168.10.0/24"]);
    // Letting the subnet use the main table is a fix too.
    const p = new Player(VPN_LAB);
    p.act(aws.associateRouteTable(p.t, VPN.subnet, undefined));
    expect(p.ticked).toEqual(["propagate"]);
  });

  it("a route by hand works for the block the gateway knows, and isn't enough for the other", () => {
    const p = new Player(VPN_LAB);
    p.act(aws.createRoute(p.t, VPN.privateTable, { destination: "192.168.0.0/16", gatewayId: VPN.vgw }));
    expect(p.ticked).toEqual(["propagate"]);
    expect(from(p, VPN.office).ok).toBe(true);
    expect(from(p, VPN.till).steps.at(-1)).toMatchObject({ kind: "vpn-gateway", reply: true });
    expect(p.ticked).not.toContain("add-prefix");
  });

  it("one prefix for the whole branch works, and replacing one block by the other doesn't", () => {
    const whole = new Player(VPN_LAB);
    propagate(whole); prefixes(whole, "192.168.0.0/16");
    expect([from(whole, VPN.office).ok, from(whole, VPN.till).ok]).toEqual([true, true]);
    const swapped = new Player(VPN_LAB);
    propagate(swapped); prefixes(swapped, "192.168.20.0/24");
    expect(swapped.ticked).not.toContain("add-prefix");
    expect(from(swapped, VPN.office).ok).toBe(false);
  });

  it("a connection with BGP instead finishes it as well, as the last text says", () => {
    const p = new Player(VPN_LAB);
    propagate(p);
    p.act(aws.deleteVpnConnection(p.t, VPN.vpn));
    const vpn = p.act(aws.createVpnConnection(p.t, { customerGatewayId: VPN.cgw, vpnGatewayId: VPN.vgw }));
    p.act(aws.setTunnels(p.t, vpn, [true, true]));
    expect([from(p, VPN.office).ok, from(p, VPN.till).ok]).toEqual([true, true]);
    expect(p.ticked).toContain("add-prefix");
  });

  it("the gallery's network keeps working on one tunnel, and stops without any", () => {
    const p = new Player({ ...VPN_LAB, template: vpnTemplate });
    p.act(aws.setTunnels(p.t, VPN.vpn, [false, true]));
    expect([from(p, VPN.office).ok, from(p, VPN.till).ok]).toEqual([true, true]);
    p.act(aws.setTunnels(p.t, VPN.vpn, [false, false]));
    expect(from(p, VPN.office).ok).toBe(false);
  });
});

/** Plays with accounts, as the store does: an action runs on the part of whoever is signed in, and a refusal by a policy leaves a mark. */
class AccountPlayer extends Player {
  try(action: (t: aws.AwsTopology) => aws.Result): aws.AwsError | undefined {
    const view = aws.accountView(this.t), r = action(view);
    if (r.error) return r.error;
    const refused = aws.authorize(view, r.topology, r.apiAction);
    if (refused) { this.visited.push(...refusalMarks(aws.currentAccountId(view), refused)); return refused; }
    this.t = aws.mergeAccount(this.t, r.topology);
  }
  go(action: (t: aws.AwsTopology) => aws.Result) { const e = this.try(action); if (e) throw new Error(`${e.code}: ${e.message}`); }
  /** sam again, and then the role in an account. */
  as(account?: string, name: string = aws.MEMBER_ROLE) {
    this.go(aws.switchBack);
    if (account) this.go((t) => aws.assumeRole(t, this.t.iamRoles.find((r) => r.ownerId === account && r.name === name)!.id));
  }
  vpc(cidr: string) { return this.try((t) => aws.createVpc(t, { name: "inspection", cidr })); }
}

describe("lab: an SCP blocks the new VPC", () => {
  const ids = SCP_LAB.steps.map((s) => s.id);
  const attach = (at: string) => (t: aws.AwsTopology) => aws.attachScp(t, LZ.central, at);
  const detach = (at: string) => (t: aws.AwsTopology) => aws.detachScp(t, LZ.central, at);

  it("can be played to the end, one step at a time, and ends as the gallery's network with one VPC more", () => {
    const p = new AccountPlayer(SCP_LAB);
    const done = (n: number) => expect(p.ticked).toEqual(ids.slice(0, n));
    p.as(LZ.network);
    expect(p.vpc("10.1.0.0/16")?.message).toMatch(/ec2:CreateVpc .* with an explicit deny in a service control policy: arn:.*\/p-central1$/); done(1);
    p.open(`iamroles/${LZ.networkAdmin}/permissions`); done(2);
    p.open(`accounts/${LZ.network}/policies`); done(3);
    // Only the management account may.
    expect(p.try(attach(LZ.workloads))?.code).toBe("AccessDeniedException"); done(3);
    p.as(); p.go(attach(LZ.workloads)); done(4);
    p.go(detach(LZ.root)); done(5);
    p.as(LZ.network); expect(p.vpc("10.1.0.0/16")).toBeUndefined(); done(6);
    p.as(LZ.shopProd); expect(p.vpc("10.30.0.0/16")?.code).toBe("UnauthorizedOperation"); done(7);
    expect(p.run(LZ.shop, CURL).test?.trace.egressIp).toBe("203.0.113.20"); done(8);
    expect(aws.validate(p.t)).toEqual([]);
    const attachments = (t: aws.AwsTopology) => t.organization!.attachments.map((a) => `${a.policyId} ${a.targetId}`).sort();
    expect(attachments(p.t)).toEqual(attachments(landingZoneTemplate()));
  });

  it("isn't solved by dropping the policy, or by switching service control policies off", () => {
    for (const fix of [detach(LZ.root), (t: aws.AwsTopology) => aws.setScpsEnabled(t, false), (t: aws.AwsTopology) => aws.updateScp(t, LZ.central, JSON.stringify({ Version: "2012-10-17", Statement: { Effect: "Deny", Action: "ec2:DeleteVpc", Resource: "*" } }))]) {
      const p = new AccountPlayer(SCP_LAB);
      p.go(fix);
      p.as(LZ.network); expect(p.vpc("10.1.0.0/16")).toBeUndefined();
      expect(p.ticked).toEqual(["create-vpc"]);
    }
  });

  it("attaching it to Prod and Test works too, and so does an exception for the network account", () => {
    const both = new AccountPlayer(SCP_LAB);
    both.go(attach(LZ.prod)); expect(both.ticked).toEqual([]);
    both.go(attach(LZ.test)); expect(both.ticked).toEqual(["attach-lower"]);
    both.go(detach(LZ.root)); expect(both.ticked).toEqual(["attach-lower", "detach-root"]);
    const exception = new AccountPlayer(SCP_LAB), text = exception.t.organization!.policies.find((x) => x.id === LZ.central)!.document;
    exception.go((t) => aws.updateScp(t, LZ.central, text.replace('"arn:aws:iam::*:role/NetworkProvisioning"\n', `"arn:aws:iam::*:role/NetworkProvisioning", "arn:aws:iam::${LZ.network}:role/*"\n`)));
    expect(exception.ticked).toEqual(["attach-lower", "detach-root"]);
  });

  it("an exception for the administrator role lets the workloads in as well, so it doesn't count", () => {
    const p = new AccountPlayer(SCP_LAB), text = p.t.organization!.policies.find((x) => x.id === LZ.central)!.document;
    p.go((t) => aws.updateScp(t, LZ.central, text.replace("*:role/NetworkProvisioning\"\n", "*:role/OrganizationAccountAccessRole\"\n")));
    p.as(LZ.shopProd); expect(p.vpc("10.30.0.0/16")).toBeUndefined();
    expect(p.ticked).toEqual([]);
  });
});

describe("gallery: landing zone", () => {
  const zone = () => new AccountPlayer({ ...SCP_LAB, template: landingZoneTemplate });
  it("lets both workloads out through the network account, and not to each other", () => {
    const p = zone();
    for (const i of [LZ.shop, LZ.shopTestServer]) expect(p.run(i, CURL).test?.trace.egressIp).toBe("203.0.113.20");
    expect(p.run(LZ.shop, `nc -zv ${LZ.shopTestIp} 443`).test?.trace.ok).toBe(false);
    expect(p.run(LZ.shopTestServer, `nc -zv ${LZ.shopIp} 443`).test?.trace.ok).toBe(false);
  });
  it("lets one role build a workload's network, and nobody there touch that role", () => {
    const p = zone();
    p.as(LZ.shopProd);
    expect(p.vpc("10.30.0.0/16")?.message).toContain("p-central1");
    const role = p.t.iamRoles.find((r) => r.ownerId === LZ.shopProd && r.name === "NetworkProvisioning")!.id;
    expect(p.try((t) => aws.deleteRole(t, role))?.message).toContain("p-central1");
    expect(p.try((t) => aws.updateTrustPolicy(t, role, aws.accountTrustPolicy(LZ.shopProd)))?.message).toContain("p-central1");
    p.go((t) => aws.createRole(t, { name: "other", trustPolicy: aws.accountTrustPolicy(LZ.shopProd) }));
    p.as(LZ.shopProd, "NetworkProvisioning");
    expect(p.vpc("10.30.0.0/16")).toBeUndefined();
  });
  it("shares the transit gateway with the workloads, not with the sandbox, which can't attach to it either", () => {
    const p = zone();
    const sees = (account: string) => { p.as(account); return aws.sharedTransitGateways(aws.accountView(p.t)).length; };
    expect([LZ.shopProd, LZ.shopTest, LZ.sandboxAccount, LZ.logArchive].map(sees)).toEqual([1, 1, 0, 0]);
    p.as(LZ.sandboxAccount);
    expect(p.vpc("10.40.0.0/16")).toBeUndefined();
    const ask = (account: string, action: string) => aws.evaluateScps(p.t.organization, account, { action, resource: "*", region: "eu-west-2" }).decision;
    expect(ask(LZ.sandboxAccount, "ec2:CreateTransitGatewayVpcAttachment")).toBe("explicit-deny");
    for (const a of [LZ.logArchive, LZ.network, LZ.shopProd]) expect(ask(a, "organizations:LeaveOrganization")).toBe("explicit-deny");
    p.as(); p.go((t) => aws.moveAccount(t, LZ.sandboxAccount, LZ.suspended));
    expect(ask(LZ.sandboxAccount, "ec2:DescribeVpcs")).toBe("explicit-deny");
  });
  it("starts the lab one attachment away from it", () => {
    expect(scpLab().organization!.attachments.filter((a) => a.policyId === LZ.central)).toEqual([{ policyId: LZ.central, targetId: LZ.root }]);
    expect({ ...scpLab(), organization: undefined }).toEqual({ ...landingZoneTemplate(), organization: undefined });
  });
});

describe("AWS landing zones explained", () => {
  it("has a sound tree, and scopes, answers and labs that exist", () => {
    for (const n of LZM.nodes) if (n.parent) expect(LZM.node(n.parent), n.id).toBeDefined();
    for (const a of LZM.assignments) for (const s of [...a.scopes, ...(a.except ?? [])]) expect(LZM.node(s), a.id).toBeDefined();
    for (const s of LZM.scenarios) expect(LZM.childrenOf(s.answer).some((c) => c.kind === "subscription"), s.text).toBe(true);
    for (const j of LZ_JOURNEYS) if (j.lab) expect(AWS_LAB_ORDER).toContain(j.lab.id);
  });
  it("shows the starter: its policies and share are where the page says, and its accounts are in the same places", () => {
    const t = landingZoneTemplate(), o = t.organization!, name = (x: string) => aws.targetName(o, x).toLowerCase();
    for (const [rule, policy] of [["central", LZ.central], ["stay", LZ.stay], ["apart", LZ.noWayIn], ["nothing", LZ.nothing]]) {
      expect(LZM.assignments.find((a) => a.id === rule)!.scopes, rule).toEqual(o.attachments.filter((a) => a.policyId === policy).map((a) => name(a.targetId)));
      // And it reaches the accounts that the engine says it stops.
      const action = { central: "ec2:CreateVpc", stay: "account:CloseAccount", apart: "ec2:CreateVpnConnection", nothing: "s3:GetObject" }[rule]!;
      for (const a of o.accounts) expect(aws.evaluateScps(o, a.id, { action, resource: "*", region: "eu-west-2" }).decision !== "allow", `${rule} ${a.name}`).toBe(LZM.applies(LZM.assignments.find((x) => x.id === rule)!, a.name));
    }
    expect(LZM.assignments.find((a) => a.id === "share")!.scopes).toEqual(t.resourceShares[0].principals.map(name));
    for (const a of o.accounts) expect(LZM.node(a.name).parent, a.name).toBe(name(a.parentId));
    for (const u of o.units) expect(LZM.node(name(u.id)).parent, u.name).toBe(name(u.parentId));
  });
});

describe("gallery: Direct Connect to many VPCs", () => {
  const go = (t: aws.AwsTopology, source: string, destinationIp: string, port: number) => aws.walk(t, { source, destinationIp, protocol: "tcp", port });
  it("joins the data centre to both VPCs, and not the VPCs to each other", () => {
    const t = dxTransitTemplate();
    expect(aws.validate(t)).toEqual([]);
    expect([go(t, DXT.files, DXT.ordersIp, 443), go(t, DXT.files, DXT.stockIp, 443), go(t, DXT.orders, DXT.filesIp, 445), go(t, DXT.stock, DXT.filesIp, 445)].map((tr) => tr.ok)).toEqual([true, true, true, true]);
    expect(go(t, DXT.orders, DXT.stockIp, 443).ok).toBe(false);
  });
  it("loses stock when the allowed prefix is orders' block, as its description says", () => {
    const r = aws.setAllowedPrefixes(dxTransitTemplate(), DXT.gateway, DXT.hub, ["10.150.0.0/16"]);
    expect(r.error).toBeUndefined();
    const t = (r as { topology: aws.AwsTopology }).topology;
    expect([go(t, DXT.files, DXT.ordersIp, 443).ok, go(t, DXT.files, DXT.stockIp, 443).ok, go(t, DXT.stock, DXT.filesIp, 445).ok]).toEqual([true, false, false]);
  });
});

describe("gallery: Direct Connect with a VPN as backup", () => {
  it("works both ways over Direct Connect, and over the VPN once the link is down", () => {
    const t = dxTemplate();
    const both = (n: aws.AwsTopology) => [
      aws.walk(n, { source: DX.files, destinationIp: DX.ordersIp, protocol: "tcp", port: 443 }),
      aws.walk(n, { source: DX.orders, destinationIp: DX.filesIp, protocol: "tcp", port: 445 }),
    ];
    const over = (tr: aws.AwsTrace) => [...new Set(tr.steps.map((s) => s.kind).filter((k) => k === "virtual-interface" || k === "vpn-connection"))];
    for (const tr of both(t)) { expect(tr.ok).toBe(true); expect(over(tr)).toEqual(["virtual-interface"]); }
    const r = aws.setDxLink(t, DX.line, false);
    expect(r.error).toBeUndefined();
    for (const tr of both((r as { topology: aws.AwsTopology }).topology)) { expect(tr.ok).toBe(true); expect(over(tr)).toEqual(["vpn-connection"]); }
  });
});

describe("AWS lab: the change set wants to replace the VPC", () => {
  const stackOf = (t: aws.AwsTopology) => t.stacks[0];
  it("starts with a full VPC, a change set that replaces it, and a rule from outside", () => {
    const t = changeSetLab(), [set] = stackOf(t).changeSets!;
    expect(changeSetLab()).toEqual(t);
    expect(set.changes.map((c) => [c.logicalId, c.action, c.replacement].filter(Boolean).join(" "))).toEqual(["Vpc Modify True", "AppSubnet Modify Conditional", "DataSubnet Modify Conditional", "AppGroup Modify Conditional", "AppServer Modify Conditional", "DataGroup Modify Conditional", "DataServer Modify Conditional", "BatchSubnet Add"]);
    // "You cannot increase or decrease the size of an existing CIDR block", and there's no room for another subnet.
    expect(aws.createSubnet(t, { vpcId: CS.vpc, cidr: "10.50.1.0/25" }).error?.code).toBe("InvalidSubnet.Range");
  });
  it("executing it replaces everything, as its page says, and the lab can't be finished then", () => {
    const p = new Player(CHANGE_SET_LAB);
    p.act(aws.executeChangeSet(p.t, CS.stack, stackOf(p.t).changeSets![0].id));
    expect(stackOf(p.t).status).toBe("UPDATE_COMPLETE");
    expect([p.t.vpcs.map((v) => v.id === CS.vpc), p.t.instances.some((i) => i.id === CS.server)]).toEqual([[false], false]);
    expect(p.ticked).toEqual([]);
  });
  it("plays through", () => {
    const p = new Player(CHANGE_SET_LAB);
    p.open(`stacks/${CS.stack}/changesets`);
    expect(p.ticked).toEqual(["read-change-set"]);
    p.act(aws.deleteChangeSet(p.t, CS.stack, stackOf(p.t).changeSets![0].id));
    expect(p.ticked).toEqual(["read-change-set", "delete-change-set"]);
    const set = p.act(aws.createChangeSet(p.t, CS.stack, { name: "second-block", template: ORDERS_WITH_ROOM }));
    expect(stackOf(p.t).changeSets![0].changes.map((c) => `${c.action} ${c.logicalId}`)).toEqual(["Add MoreRoom", "Add BatchSubnet"]);
    expect(p.ticked).toHaveLength(3);
    p.act(aws.executeChangeSet(p.t, CS.stack, set));
    expect(p.t.vpcs.map((v) => [v.id, v.cidrs])).toEqual([[CS.vpc, ["10.50.0.0/24", "10.50.1.0/24"]]]);
    expect(p.ticked).toHaveLength(4);
    p.run(CS.server, `nc -zv ${CS.dbIp} 5432`);
    expect(p.ticked).toHaveLength(5);
    p.act(aws.detectDrift(p.t, CS.stack));
    expect(stackOf(p.t).drift!.status).toBe("DRIFTED");
    expect(Object.entries(stackOf(p.t).drift!.resources).filter(([, r]) => r.status === "MODIFIED").map(([id, r]) => [id, r.differences.map((d) => d.type)])).toEqual([["AppGroup", ["ADD"]]]);
    expect(p.ticked).toHaveLength(6);
    const group = p.t.securityGroups.find((g) => g.id === CS.group)!;
    p.act(aws.deleteSecurityGroupRule(p.t, CS.group, "inbound", group.inbound.find((r) => r.from === 22)!.id));
    expect(p.ticked).toHaveLength(6);
    p.act(aws.detectDrift(p.t, CS.stack));
    expect(p.ticked).toHaveLength(CHANGE_SET_LAB.steps.length);
  });
  it("the gallery has it finished, and in sync", () => {
    const t = changeSetTemplate();
    expect([stackOf(t).status, stackOf(t).drift!.status, stackOf(t).changeSets, t.vpcs[0].id]).toEqual(["UPDATE_COMPLETE", "IN_SYNC", undefined, CS.vpc]);
    expect(aws.walk(t, { source: CS.server, destinationIp: CS.dbIp, protocol: "tcp", port: 5432 }).ok).toBe(true);
  });
});
