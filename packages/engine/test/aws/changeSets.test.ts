// Updates of CloudFormation stacks, and change sets. The quoted rules and their pages are in changeSets.ts, inPlace.ts and updateBehaviors.ts.
import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { knowsUpdatesOf, recreation } from "../../src/aws/updateBehaviors";
import { merge } from "../../src/aws/inPlace";
import { AWS_GALLERY } from "../../../../apps/web/src/aws/gallery";
import { AWS_LABS } from "../../../../apps/web/src/aws/labs";
import { STACK_SAMPLES } from "../../../../apps/web/src/aws/stackSamples";
import { OTHERS } from "./stackFixtures";

type T = aws.AwsTopology;
const ok = (r: aws.Result): { t: T; id: string } => { if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); return { t: r.topology, id: r.id! }; };
const why = (r: aws.Result): string => (r.error ? `${r.error.code}: ${r.error.message}` : "allowed");
const last = (t: T) => t.stacks[t.stacks.length - 1];
const rest = (t: T) => ({ ...t, stacks: [] });
const create = (template: string, more: Partial<aws.CreateStackInput> = {}, t: T = aws.emptyTopology()): T => { const made = ok(aws.createStack(t, { name: "app", template, acknowledgeIam: true, ...more })).t; expect([last(made).status, last(made).reason]).toEqual(["CREATE_COMPLETE", undefined]); return made; };
const update = (t: T, template: string | undefined, more: aws.UpdateStackInput = {}) => aws.updateStack(t, last(t).id, { template, acknowledgeIam: true, ...more });
/** An update that has to work. */
const updated = (t: T, template: string | undefined, more: aws.UpdateStackInput = {}): T => { const n = ok(update(t, template, more)).t; expect([last(n).status, last(n).reason]).toEqual(["UPDATE_COMPLETE", undefined]); return n; };
const physical = (t: T) => Object.fromEntries(last(t).resources.map((r) => [r.logicalId, r.physicalId]));
const status = (t: T) => Object.fromEntries(last(t).resources.map((r) => [r.logicalId, r.status]));
/** The events since the stack was made. */
const news = (t: T) => { const e = last(t).events; return e.slice(e.findIndex((x) => x.status === "UPDATE_IN_PROGRESS")).map((x) => `${x.logicalId} ${x.status}`); };
const compare = (t: T, template: string | undefined, more: Partial<aws.CreateChangeSetInput> = {}): aws.ChangeSet => last(ok(aws.createChangeSet(t, last(t).id, { name: "look", template, acknowledgeIam: true, ...more })).t).changeSets!.find((c) => c.name === (more.name ?? "look"))!;
/** "Vpc Modify True". */
const brief = (c: aws.ChangeSet) => c.changes.map((x) => [x.logicalId, x.action, x.replacement].filter(Boolean).join(" "));

const NET = (cidr = "10.0.0.0/16", tag = "one", subnet = "10.0.1.0/24") => `Resources:
  Vpc:
    Type: AWS::EC2::VPC
    Properties:
      CidrBlock: ${cidr}
      Tags: [{ Key: Name, Value: ${tag} }]
  Subnet:
    Type: AWS::EC2::Subnet
    Properties: { VpcId: !Ref Vpc, CidrBlock: ${subnet} }
  Web:
    Type: AWS::EC2::SecurityGroup
    Properties: { GroupDescription: web, VpcId: !Ref Vpc }
  Server:
    Type: AWS::EC2::Instance
    Properties: { ImageId: ami-ubuntu, SubnetId: !Ref Subnet, SecurityGroupIds: [!Ref Web] }
`;
const BUCKET = (name: string, policy = "") => `  ${name}: { Type: AWS::S3::Bucket${policy ? `, ${policy}` : ""} }\n`;


describe("an update in place", () => {
  it("changes a tag, and nothing else", () => {
    const before = create(NET()), t = updated(before, NET("10.0.0.0/16", "two"));
    expect(aws.nameOf(t.vpcs[0])).toBe("two");
    expect(physical(t)).toEqual(physical(before));
    expect({ ...rest(t), vpcs: [{ ...t.vpcs[0], tags: before.vpcs[0].tags }] }).toEqual(rest(before));
    expect(status(t)).toEqual({ Vpc: "UPDATE_COMPLETE", Subnet: "CREATE_COMPLETE", Web: "CREATE_COMPLETE", Server: "CREATE_COMPLETE" });
    expect(news(t)).toEqual(["app UPDATE_IN_PROGRESS", "Vpc UPDATE_IN_PROGRESS", "Vpc UPDATE_COMPLETE", "app UPDATE_COMPLETE"]);
    expect(last(t).template).toContain("two");
  });

  it("leaves alone what someone else did to the resource", () => {
    let t = create(NET());
    const group = t.securityGroups.find((g) => g.name !== "default")!.id;
    t = ok(aws.addSecurityGroupRule(t, group, "inbound", { protocol: "tcp", from: 22, to: 22, peer: { cidr: "192.0.2.0/24" } })).t;
    t = ok(aws.setTags(t, t.vpcs[0].id, [{ key: "Name", value: "one" }, { key: "owner", value: "me" }])).t;
    t = updated(t, NET("10.0.0.0/16", "two").replace("GroupDescription: web,", "GroupDescription: web, SecurityGroupIngress: [{ IpProtocol: tcp, FromPort: 80, ToPort: 80, CidrIp: 0.0.0.0/0 }],"));
    expect(t.securityGroups.find((g) => g.id === group)!.inbound.map((r) => r.from)).toEqual([22, 80]);
    expect(t.vpcs[0].tags).toEqual([{ key: "owner", value: "me" }, { key: "Name", value: "two" }]);
  });

  const starters = [...AWS_GALLERY.map((g) => ({ id: g.id, build: g.build })), ...AWS_LABS.map((l) => ({ id: `lab ${l.id}`, build: l.template }))].filter((x) => x.id !== "empty");
  for (const { id, build } of starters) it(`new tags change nothing else in ${id}`, () => {
    const whole = build(), template = aws.toCloudFormation(whole.organization ? aws.accountView(whole, aws.ACCOUNT_ID) : whole);
    // Every Name tag gets another value.
    const other = template.replace(/(Key: Name\n\s+Value: )(.+)/g, (_, a: string, b: string) => (/^["']/.test(b) ? `${a}${b.slice(0, -1)}-2${b.slice(-1)}` : `${a}${b}-2`));
    const before = create(template);
    if (other === template) return;
    const t = updated(before, other);
    expect(physical(t)).toEqual(physical(before));
    const plain = (x: T) => JSON.parse(JSON.stringify(rest(x), (k, v: unknown) => (k === "tags" ? undefined : v))) as unknown;
    expect(plain(t)).toEqual(plain(before));
    expect(JSON.stringify(t).match(/-2"/g)!.length).toBeGreaterThan(0);
    expect(aws.validate(t)).toEqual(aws.validate(before));
  });

  /** One change to OTHERS, which needs no new resource. */
  const change = (from: string, to: string) => { expect(OTHERS).toContain(from); const before = create(OTHERS), t = updated(before, OTHERS.replace(from, to)); expect(physical(t)).toEqual(physical(before)); expect(Object.values(status(t)).filter((x) => x === "UPDATE_COMPLETE")).toHaveLength(1); return { before, t }; };
  const group = (t: T) => t.securityGroups.find((g) => g.name !== "default")!;
  it("knows each kind of resource", () => {
    let { before, t } = change("Entries: [{ Cidr: 198.51.100.0/24 }]", "Entries: [{ Cidr: 198.51.100.0/24 }, { Cidr: 192.0.2.0/24 }]");
    expect(t.prefixLists[0].entries.map((e) => e.cidr)).toEqual(["198.51.100.0/24", "192.0.2.0/24"]);
    ({ before, t } = change("Out: { Type: AWS::EC2::SecurityGroupEgress, Properties: {", "Out: { Type: AWS::EC2::SecurityGroupEgress, Properties: { Description: self,"));
    expect(group(t).outbound.map((r) => [r.id, r.description])).toEqual(group(before).outbound.map((r, i, all) => [r.id, i === all.length - 1 ? "self" : undefined]));
    ({ before, t } = change("Targets: [{ Id: !Ref Server }]", "Targets: [{ Id: !Ref Server, Port: 8080 }], HealthCheckPath: /ok"));
    expect(t.targetGroups[0]).toMatchObject({ id: before.targetGroups[0].id, name: before.targetGroups[0].name, targets: [{ port: 8080 }], healthCheck: { path: "/ok" } });
    expect(t.loadBalancers).toEqual(before.loadBalancers);
    // The rule under the listener stays.
    ({ before, t } = change("Protocol: HTTP, Port: 80, DefaultActions", "Protocol: HTTP, Port: 81, DefaultActions"));
    expect(t.loadBalancers[0].listeners).toEqual([{ ...before.loadBalancers[0].listeners[0], port: 81 }]);
    ({ before, t } = change('Values: ["/old"]', 'Values: ["/older"]'));
    expect(t.loadBalancers[0].listeners[0].rules).toEqual([{ ...before.loadBalancers[0].listeners[0].rules[0], paths: ["/older"] }]);
    ({ before, t } = change("Addresses: [203.0.113.0/24]", "Addresses: [203.0.113.0/25, 192.0.2.0/24]"));
    expect(t.ipSets[0]).toEqual({ ...before.ipSets[0], addresses: ["203.0.113.0/25", "192.0.2.0/24"] });
    ({ before, t } = change("DefaultAction: { Allow: {} }", "DefaultAction: { Block: {} }"));
    expect(t.webAcls[0]).toEqual({ ...before.webAcls[0], defaultAction: "block" });
    ({ before, t } = change("Name: files, OriginAccessControlOriginType", "Name: files2, OriginAccessControlOriginType"));
    expect(rest(t)).toEqual(rest(before));
    ({ before, t } = change("DistributionConfig: { Enabled: true", "DistributionConfig: { Comment: shop, Enabled: true"));
    expect(t.distributions[0]).toEqual({ ...before.distributions[0], comment: "shop" });
    ({ before, t } = change("Name: corp.internal, VPCs", "Name: corp.internal, HostedZoneConfig: { Comment: ours }, VPCs"));
    expect(t.hostedZones[0]).toEqual({ ...before.hostedZones[0], comment: "ours" });
    ({ before, t } = change("TTL: 60", "TTL: 300"));
    expect(t.hostedZones[0].records).toEqual([{ ...before.hostedZones[0].records[0], ttl: 300 }]);
    ({ before, t } = change('Action: "s3:GetObject", Resource: "*"', 'Action: "s3:PutObject", Resource: "*"'));
    expect(JSON.stringify(t.iamPolicies[0])).toContain("s3:PutObject");
    expect(t.iamRoles).toEqual(before.iamRoles);
    ({ before, t } = change("ManagedPolicyArns: [!Ref Policy]", "ManagedPolicyArns: []"));
    expect([before.iamRoles[0], t.iamRoles[0]].map((r) => r.policyArns.length)).toEqual([1, 0]);
    ({ before, t } = change("GroupDescription: web, VpcId: !Ref Vpc }", "GroupDescription: web, VpcId: !Ref Vpc, SecurityGroupIngress: [{ IpProtocol: tcp, FromPort: 443, ToPort: 443, CidrIp: 0.0.0.0/0 }] }"));
    // The rule that's a resource of its own stays.
    expect(group(t).inbound.map((r) => r.from).sort()).toEqual([443, 80]);
  });

  it("an address moves to another instance, and the first one gets one of its own again", () => {
    const two = OTHERS.replace("  Targets:", "  Server2: { Type: AWS::EC2::Instance, Properties: { ImageId: ami-ubuntu, SubnetId: !Ref SubnetB, SecurityGroupIds: [!Ref Web] } }\n  Targets:"), before = create(two), t = updated(before, two.replace("InstanceId: !Ref Server }", "InstanceId: !Ref Server2 }"));
    expect(t.elasticIps).toEqual([{ ...before.elasticIps[0], instanceId: physical(t).Server2 }]);
  });

  it("a route gets another target", () => {
    const routes = `${NET()}  Igw: { Type: AWS::EC2::InternetGateway }
  Attachment: { Type: AWS::EC2::VPCGatewayAttachment, Properties: { VpcId: !Ref Vpc, InternetGatewayId: !Ref Igw } }
  Nat: { Type: AWS::EC2::NatGateway, Properties: { ConnectivityType: private, SubnetId: !Ref Subnet } }
  Table: { Type: AWS::EC2::RouteTable, Properties: { VpcId: !Ref Vpc } }
  Out: { Type: AWS::EC2::Route, DependsOn: Attachment, Properties: { RouteTableId: !Ref Table, DestinationCidrBlock: 0.0.0.0/0, GatewayId: !Ref Igw } }
  Acl: { Type: AWS::EC2::NetworkAcl, Properties: { VpcId: !Ref Vpc } }
  Entry: { Type: AWS::EC2::NetworkAclEntry, Properties: { NetworkAclId: !Ref Acl, RuleNumber: 100, Protocol: -1, RuleAction: allow, CidrBlock: 0.0.0.0/0 } }
`;
    const before = create(routes), t = updated(before, routes.replace("GatewayId: !Ref Igw } }\n  Acl", "NatGatewayId: !Ref Nat } }\n  Acl").replace("RuleAction: allow", "RuleAction: deny"));
    expect(t.routeTables.find((r) => r.id === physical(t).Table)!.routes).toEqual([{ destination: "0.0.0.0/0", target: { type: "nat-gateway", id: t.natGateways[0].id } }]);
    expect(t.networkAcls.find((a) => a.id === physical(t).Acl)!.inbound).toEqual([expect.objectContaining({ number: 100, action: "deny" })]);
    expect(physical(t)).toEqual(physical(before));
  });

  it("a load balancer gets another subnet, and keeps its addresses", () => {
    const more = OTHERS.replace("  Igw:", "  SubnetC: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.3.0/24, AvailabilityZone: eu-west-2c } }\n  Igw:"), before = create(more), t = updated(before, more.replace("Subnets: [!Ref SubnetA, !Ref SubnetB]", "Subnets: [!Ref SubnetC, !Ref SubnetA, !Ref SubnetB]"));
    const [was, now] = [before, t].map((x) => x.loadBalancers[0]);
    expect(now.interfaces).toHaveLength(3);
    for (const n of was.interfaces) expect(now.interfaces).toContainEqual(n);
    expect({ ...now, interfaces: [] }).toEqual({ ...was, interfaces: [] });
    expect(new Set(now.interfaces.map((n) => n.publicIp)).size).toBe(3);
  });

  it("what hangs on something else: endpoints, firewalls, resolvers, Direct Connect and transit gateways", () => {
    /** One of the gallery's networks, with a change to its export. */
    const starter = (id: string, ...changes: [string | RegExp, string][]) => {
      const source = aws.toCloudFormation(AWS_GALLERY.find((g) => g.id === id)!.build()), to = changes.reduce((x, [a, b]) => { const y = x.replace(a, b); expect(y).not.toBe(x); return y; }, source), before = create(source);
      return { before, to, go: () => { const t = updated(before, to); expect(physical(t)).toEqual(physical(before)); expect(aws.validate(t)).toEqual(aws.validate(before)); return t; } };
    };
    const resolver = starter("resolver-outbound", [/(Ref: SubnetAppB\n\s+)Ip: "10.70.2.20"/, '$1Ip: "10.70.2.20"\n        - SubnetId:\n            Ref: SubnetAppB\n          Ip: "10.70.2.21"'], ['Ip: "192.168.1.53"', 'Ip: "192.168.1.54"']), r = resolver.go();
    expect(r.resolverEndpoints[0].interfaces.slice(0, 2)).toEqual(resolver.before.resolverEndpoints[0].interfaces);
    expect(r.resolverEndpoints[0].interfaces.map((n) => n.privateIp)).toEqual(["10.70.1.20", "10.70.2.20", "10.70.2.21"]);
    expect(r.resolverRules[0]).toEqual({ ...resolver.before.resolverRules[0], targets: [{ ip: "192.168.1.54", port: 53 }] });

    const dx = starter("direct-connect-transit", ['- "10.0.0.0/8"', '- "10.0.0.0/8"\n        - "172.16.0.0/12"'], ["VirtualInterfaceName: data-centre", "VirtualInterfaceName: other"]), d = dx.go();
    expect(d.transitGatewayDxAttachments).toEqual(dx.before.transitGatewayDxAttachments.map((a) => ({ ...a, allowedPrefixes: ["10.0.0.0/8", "172.16.0.0/12"] })));
    expect(d.transitGatewayRouteTables).toEqual(dx.before.transitGatewayRouteTables);
    expect(d.virtualInterfaces).toEqual(dx.before.virtualInterfaces.map((v) => ({ ...v, name: "other" })));
    const vgw = starter("direct-connect", ['- "10.140.0.0/16"', '- "10.128.0.0/9"']);
    expect(vgw.go().dxGateways[0].associations).toEqual([{ ...vgw.before.dxGateways[0].associations[0], allowedPrefixes: ["10.128.0.0/9"] }]);

    const tgw = starter("transit-gateway", ["ApplianceModeSupport: disable", "ApplianceModeSupport: enable"]), g = tgw.go();
    expect(g.transitGatewayAttachments).toEqual(tgw.before.transitGatewayAttachments.map((a) => (a.id === physical(g).TgwAttachmentDevAttachment ? { ...a, applianceMode: true } : a)));
    expect(g.transitGatewayRouteTables).toEqual(tgw.before.transitGatewayRouteTables);

    const s3 = starter("s3-gateway-endpoint", [/RouteTableIds:\n\s+- Ref: RouteTablePrivateRoutes/, "RouteTableIds: []"]);
    expect(s3.go().vpcEndpoints).toEqual([{ ...s3.before.vpcEndpoints[0], routeTableIds: [] }]);

    const fw = starter("central-inspection", ['DestinationPort: "5432"', 'DestinationPort: "3306"']);
    expect(fw.go().firewallRuleGroups.map((x) => x.rules.map((y) => ("destinationPort" in y ? y.destinationPort : ""))).flat()).toContain("3306");
    // "SubnetChangeProtection" is on.
    const one = starter("central-inspection", [/\n\s+- SubnetId:\n\s+Ref: SubnetFirewallB\n(\s+DeleteProtection)/, "\n$1"]), t = ok(update(one.before, one.to)).t;
    expect([last(t).status, last(t).reason]).toEqual(["UPDATE_ROLLBACK_COMPLETE", expect.stringMatching(/failed to update/)]);
  });

  it("an interface endpoint gets another subnet and group", () => {
    const end = (subnets: string, groups: string) => `${NET()}  Two: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.2.0/24, AvailabilityZone: eu-west-2b } }
  Other: { Type: AWS::EC2::SecurityGroup, Properties: { GroupDescription: other, VpcId: !Ref Vpc } }
  End: { Type: AWS::EC2::VPCEndpoint, Properties: { VpcEndpointType: Interface, ServiceName: com.amazonaws.eu-west-2.sqs, VpcId: !Ref Vpc, SubnetIds: [${subnets}], SecurityGroupIds: [${groups}] } }
`;
    const before = create(end("!Ref Subnet", "!Ref Web")), t = updated(before, end("!Ref Subnet, !Ref Two", "!Ref Other")), [was, now] = [before, t].map((x) => aws.interfaceEndpoints(x)[0]);
    expect(now.interfaces).toEqual([was.interfaces[0], { subnetId: physical(t).Two, id: expect.any(String), privateIp: expect.any(String) }]);
    expect(now.securityGroupIds).toEqual([physical(t).Other]);
    expect(now.id).toBe(was.id);
  });

  it("a service control policy, a unit and an account", () => {
    const org = (doc: string, name: string, parent: string) => `Resources:
  Org: { Type: AWS::Organizations::Organization, Properties: { FeatureSet: ALL } }
  Apps: { Type: AWS::Organizations::OrganizationalUnit, Properties: { Name: ${name}, ParentId: !GetAtt Org.RootId } }
  Dev: { Type: AWS::Organizations::Account, Properties: { AccountName: dev, Email: dev@example.com, ParentIds: [${parent}] } }
  Guard: { Type: AWS::Organizations::Policy, Properties: { Name: guard, Type: SERVICE_CONTROL_POLICY, TargetIds: [!Ref Apps], Content: { Version: "2012-10-17", Statement: [{ Effect: Deny, Action: "${doc}", Resource: "*" }] } } }
`;
    const before = create(org("ec2:*", "Apps", "!GetAtt Org.RootId")), t = updated(before, org("s3:*", "Workloads", "!Ref Apps")), o = t.organization!;
    expect(physical(t)).toEqual(physical(before));
    expect(o.units.map((u) => [u.id, u.name])).toEqual([[physical(before).Apps, "Workloads"]]);
    expect(o.accounts.find((a) => a.id === physical(before).Dev)!.parentId).toBe(physical(before).Apps);
    expect(o.policies.find((p) => p.id === physical(before).Guard)!.document).toContain("s3:*");
    expect([...o.attachments].map((a) => JSON.stringify(a)).sort()).toEqual([...before.organization!.attachments].map((a) => JSON.stringify(a)).sort());
    expect(why(update(before, org("ec2:*", "Apps", "!GetAtt Org.RootId").replace("dev@", "dev2@")))).toMatch(/Email of Dev can't be changed here/);
  });

  // https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-vpnconnection.html and https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVpnConnection.html
  describe("a VPN connection moves without a replacement", () => {
    const vpn = (gateways: string, fixed = "", more = "") => `Resources:
  Home: { Type: AWS::EC2::CustomerGateway, Properties: { Type: ipsec.1, IpAddress: 203.0.113.12, BgpAsn: 65000 } }
  Office: { Type: AWS::EC2::CustomerGateway, Properties: { Type: ipsec.1, IpAddress: 203.0.113.13, BgpAsn: 65001 } }
  Old: { Type: AWS::EC2::VPNGateway, Properties: { Type: ipsec.1 } }
  New: { Type: AWS::EC2::VPNGateway, Properties: { Type: ipsec.1 } }
  Hub: { Type: AWS::EC2::TransitGateway }
  Hub2: { Type: AWS::EC2::TransitGateway }
  Vpn: { Type: AWS::EC2::VPNConnection, Properties: { Type: ipsec.1, ${gateways}${fixed} } }
${more}`;
    const HOME = "CustomerGatewayId: !Ref Home", start = `${HOME}, VpnGatewayId: !Ref Old`;
    const up = (t: T): T => ok(aws.setTunnels(t, t.vpnConnections[0].id, [true, false])).t;

    it("to another virtual private gateway: the tunnels keep their addresses", () => {
      const before = up(create(vpn(start))), to = vpn(`${HOME}, VpnGatewayId: !Ref New`), t = updated(before, to);
      expect(brief(compare(before, to))).toEqual(["Vpn Modify False"]);
      expect(physical(t)).toEqual(physical(before));
      expect(t.vpnConnections).toEqual([{ ...before.vpnConnections[0], vpnGatewayId: physical(t).New }]);
      expect(aws.validate(t)).toEqual([]);
    });

    it("to a transit gateway, to another one, and back", () => {
      const before = up(create(vpn(start))), hub = updated(before, vpn(`${HOME}, TransitGatewayId: !Ref Hub`)), [one] = hub.transitGatewayVpnAttachments;
      const { vpnGatewayId: _was, ...kept } = before.vpnConnections[0];
      expect(hub.vpnConnections).toEqual([{ ...kept, transitGatewayId: physical(hub).Hub }]);
      expect(hub.transitGatewayVpnAttachments).toEqual([expect.objectContaining({ transitGatewayId: physical(hub).Hub, vpnConnectionId: kept.id })]);
      const table = (t: T, id: string) => t.transitGatewayRouteTables.find((r) => r.transitGatewayId === physical(t)[id])!;
      expect([one.routeTableId, table(hub, "Hub").propagatingIds]).toEqual([table(hub, "Hub").id, [one.id]]);
      const next = updated(hub, vpn(`${HOME}, TransitGatewayId: !Ref Hub2`)), [two] = next.transitGatewayVpnAttachments;
      expect(next.transitGatewayVpnAttachments).toHaveLength(1);
      expect([two.transitGatewayId, table(next, "Hub").propagatingIds, table(next, "Hub2").propagatingIds]).toEqual([physical(next).Hub2, [], [two.id]]);
      const back = updated(next, vpn(start));
      expect(back.vpnConnections).toEqual(before.vpnConnections);
      expect([back.transitGatewayVpnAttachments, table(back, "Hub2").propagatingIds]).toEqual([[], []]);
      for (const t of [hub, next, back]) expect(aws.validate(t)).toEqual([]);
    });

    it("to a transit gateway only once its static routes are gone", () => {
      const fixed = ", StaticRoutesOnly: true", route = "  Route: { Type: AWS::EC2::VPNConnectionRoute, Properties: { VpnConnectionId: !Ref Vpn, DestinationCidrBlock: 192.168.0.0/16 } }\n";
      const before = create(vpn(start, fixed, route)), hub = `${HOME}, TransitGatewayId: !Ref Hub`, n = ok(update(before, vpn(hub, fixed))).t;
      expect(last(n).status).toBe("UPDATE_ROLLBACK_COMPLETE");
      expect(last(n).events.find((e) => e.status === "UPDATE_FAILED")).toMatchObject({ logicalId: "Vpn", reason: expect.stringMatching(/has static routes. Delete them before/) });
      expect(rest(n)).toEqual(rest(before));
      // To another virtual private gateway they come along.
      expect(updated(before, vpn(`${HOME}, VpnGatewayId: !Ref New`, fixed, route)).vpnConnections[0].staticRoutes).toEqual(["192.168.0.0/16"]);
      expect(updated(updated(before, vpn(start, fixed)), vpn(hub, fixed)).vpnConnections[0]).toMatchObject({ transitGatewayId: physical(before).Hub, staticRoutes: [] });
    });

    it("to another customer gateway, whose device isn't configured yet", () => {
      const before = up(create(vpn(`${HOME}, TransitGatewayId: !Ref Hub`))), t = updated(before, vpn("CustomerGatewayId: !Ref Office, TransitGatewayId: !Ref Hub, Tags: [{ Key: Name, Value: office }]")), [was, now] = [before, t].map((x) => x.vpnConnections[0]);
      expect(now).toEqual({ ...was, customerGatewayId: physical(t).Office, tags: [{ key: "Name", value: "office" }], tunnels: was.tunnels.map((x) => ({ ...x, up: false })) });
      expect(t.transitGatewayVpnAttachments).toEqual(before.transitGatewayVpnAttachments);
      expect(aws.requiredActions(before, { ...before, vpnConnections: [now] }).map((a) => a.action)).toEqual(["ec2:ModifyVpnConnection", "ec2:CreateTags"]);
    });
  });

  it("a record gets another name, and its Ref is \"The name of the record\"", () => {
    const zone = (name: string) => `Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  Zone: { Type: AWS::Route53::HostedZone, Properties: { Name: corp.internal, VPCs: [{ VPCId: !Ref Vpc, VPCRegion: eu-west-2 }] } }
  Record: { Type: AWS::Route53::RecordSet, Properties: { HostedZoneId: !Ref Zone, Name: ${name}, Type: A, TTL: 60, ResourceRecords: [10.0.0.9] } }
Outputs:
  Name: { Value: !Ref Record }
`;
    const before = create(zone("web.corp.internal")), t = updated(before, zone("app.corp.internal"));
    expect(brief(compare(before, zone("app.corp.internal")))).toEqual(["Record Modify False"]);
    expect(t.hostedZones).toEqual([{ ...before.hostedZones[0], records: [{ ...before.hostedZones[0].records[0], name: "app.corp.internal" }] }]);
    expect([physical(t).Record, last(t).outputs]).toEqual(["app.corp.internal", [{ key: "Name", value: "app.corp.internal" }]]);
    expect(news(t).filter((x) => x.includes("DELETE"))).toEqual([]);
    expect(rest(ok(aws.deleteStack(t, last(t).id)).t)).toEqual(aws.emptyTopology());
  });

  it("\"You can't modify the entries and the size of a prefix list at the same time\"", () => {
    const list = (most: number, ...cidrs: string[]) => `Resources:\n  List: { Type: AWS::EC2::PrefixList, Properties: { PrefixListName: offices, AddressFamily: IPv4, MaxEntries: ${most}, Entries: [${cidrs.map((c) => `{ Cidr: ${c} }`).join()}] } }\n`;
    const before = create(list(1, "192.0.2.0/24")), both = list(2, "192.0.2.0/24", "198.51.100.0/24"), n = ok(update(before, both)).t;
    expect(last(n).status).toBe("UPDATE_ROLLBACK_COMPLETE");
    expect(rest(n)).toEqual(rest(before));
    const bigger = updated(n, list(2, "192.0.2.0/24")), t = updated(bigger, both);
    expect([before, bigger, t].map((x) => [x.prefixLists[0].maxEntries, x.prefixLists[0].entries.length, x.prefixLists[0].version])).toEqual([[1, 1, 1], [2, 1, 1], [2, 2, 2]]);
  });

  it("InstanceType stays an update in place, with a note", () => {
    const t = updated(create(NET()), NET().replace("ImageId: ami-ubuntu", "InstanceType: m5.large, ImageId: ami-ubuntu"));
    expect(last(t).notes.join()).toMatch(/Server: AWS restarts the instance for this change, or replaces it/);
  });

  it("merges three versions of a list", () => {
    const given = () => false, m = (live: unknown[], was: unknown[], now: unknown[]) => merge(live, was, now, given);
    expect(m(["a", "b"], ["a", "b"], ["c", "a", "b"])).toEqual(["c", "a", "b"]);
    expect(m(["x", "a", "b"], ["a", "b"], ["b", "c"])).toEqual(["x", "b", "c"]);
    expect(m([{ id: "live", v: 1 }], [{ id: "t1", v: 1 }], [{ id: "t1", v: 1 }, { id: "t2", v: 2 }])).toEqual([{ id: "live", v: 1 }, { id: "t2", v: 2 }]);
    // It was there, and someone took it away.
    expect(m(["b"], ["a", "b"], ["a", "b", "c"])).toEqual(["b", "c"]);
  });
});

describe("a replacement", () => {
  it("makes the new VPC first, moves everything that refers to it, and then deletes the old one", () => {
    const before = create(NET()), t = updated(before, NET("10.9.0.0/16", "one", "10.9.1.0/24"));
    expect(t.vpcs.map((v) => v.cidrs)).toEqual([["10.9.0.0/16"]]);
    expect([t.subnets.length, t.instances.length, t.securityGroups.length]).toEqual([1, 1, 2]);
    for (const k of ["Vpc", "Subnet", "Web", "Server"]) expect(physical(t)[k]).not.toBe(physical(before)[k]);
    expect(t.subnets[0]).toMatchObject({ vpcId: t.vpcs[0].id, cidr: "10.9.1.0/24" });
    expect(news(t)).toEqual([
      "app UPDATE_IN_PROGRESS", ...["Vpc", "Subnet", "Web", "Server"].flatMap((x) => [`${x} UPDATE_IN_PROGRESS`, `${x} UPDATE_COMPLETE`]),
      "app UPDATE_COMPLETE_CLEANUP_IN_PROGRESS", ...["Server", "Web", "Subnet", "Vpc"].flatMap((x) => [`${x} DELETE_IN_PROGRESS`, `${x} DELETE_COMPLETE`]), "app UPDATE_COMPLETE",
    ]);
    expect(aws.validate(t)).toEqual([]);
    expect(rest(ok(aws.deleteStack(t, last(t).id)).t)).toEqual(aws.emptyTopology());
  });

  it("UpdateReplacePolicy Retain keeps the old one, and DeletionPolicy Retain doesn't", () => {
    const named = (name: string, policy: string) => `Resources:\n  Files: { Type: AWS::S3::Bucket, ${policy}, Properties: { BucketName: ${name} } }\n`;
    for (const [policy, left] of [["UpdateReplacePolicy: Retain", ["files-1", "files-2"]], ["DeletionPolicy: Retain", ["files-2"]], ["UpdateReplacePolicy: Snapshot", ["files-2"]]] as const) {
      const t = updated(create(named("files-1", policy)), named("files-2", policy));
      expect(t.buckets.map((b) => b.id)).toEqual(left);
      expect(last(t).resources.map((r) => r.physicalId)).toEqual(["files-2"]);
    }
    expect(why(aws.createStack(aws.emptyTopology(), { name: "a", template: named("a-1", "UpdateReplacePolicy: Keep") }))).toMatch(/An UpdateReplacePolicy is/);
  });

  it("an internet gateway can't be attached to the new VPC while it's still attached to the old one", () => {
    const sample = STACK_SAMPLES.find((s) => s.id === "network")!.template, before = create(sample), n = ok(update(before, undefined, { parameters: { VpcCidr: "10.21.0.0/16" } })).t;
    expect(last(n).status).toBe("UPDATE_ROLLBACK_COMPLETE");
    expect(last(n).events.find((e) => e.logicalId === "Attachment" && e.status === "UPDATE_FAILED")!.reason).toMatch(/^Resource.AlreadyAssociated/);
    expect(rest(n)).toEqual(rest(before));
    expect(last(n).parameters).toEqual(last(before).parameters);
  });

  it("what can't be deleted leaves the stack, and stays", () => {
    const before = create(NET()), full = ok(aws.createSubnet(before, { vpcId: before.vpcs[0].id, cidr: "10.0.9.0/24" })).t, { t } = ok(update(full, NET("10.9.0.0/16", "one", "10.9.1.0/24"))), s = last(t);
    expect([s.status, s.reason]).toEqual(["UPDATE_COMPLETE", expect.stringMatching(/^Couldn't delete: Vpc\..*still exists/)]);
    expect(s.events.filter((e) => e.status === "DELETE_FAILED").map((e) => [e.logicalId, e.physicalId])).toEqual([["Vpc", before.vpcs[0].id]]);
    expect(t.vpcs).toHaveLength(2);
    expect(s.resources.find((r) => r.logicalId === "Vpc")!.physicalId).not.toBe(before.vpcs[0].id);
  });
});

describe("what comes and goes with the template", () => {
  it("a new resource is made, and one that's gone is deleted unless its DeletionPolicy keeps it", () => {
    const t = updated(create(`${NET()}${BUCKET("Gone")}${BUCKET("Kept", "DeletionPolicy: Retain")}${BUCKET("Also", "DeletionPolicy: RetainExceptOnCreate")}`), `${NET()}${BUCKET("New")}`);
    expect(t.buckets.map((b) => b.id.replace(/-[0-9a-f]{12}$/, ""))).toEqual(["app-kept", "app-also", "app-new"]);
    expect(Object.keys(status(t))).toEqual(["Vpc", "Subnet", "Web", "Server", "New"]);
    expect(news(t).filter((x) => / DELETE_/.test(x)).sort()).toEqual(["Also DELETE_SKIPPED", "Gone DELETE_COMPLETE", "Gone DELETE_IN_PROGRESS", "Kept DELETE_SKIPPED"]);
  });

  it("a condition that becomes false takes its resource along", () => {
    const template = `Parameters:\n  Big: { Type: String, Default: "yes" }\nConditions:\n  IsBig: !Equals [!Ref Big, "yes"]\n${NET()}  Files: { Type: AWS::S3::Bucket, Condition: IsBig }\n`, before = create(template);
    expect(brief(compare(before, undefined, { parameters: { Big: "no" } }))).toEqual(["Files Remove"]);
    expect(updated(before, undefined, { parameters: { Big: "no" } }).buckets).toEqual([]);
  });

  it("outputs and parameters follow, and a parameter that isn't given keeps its value", () => {
    const template = `Parameters:\n  Tag: { Type: String, Default: a }\n  Cidr: { Type: String, Default: 10.0.0.0/16 }\n${NET().replace("Value: one", "Value: !Ref Tag").replace("CidrBlock: 10.0.0.0/16", "CidrBlock: !Ref Cidr")}Outputs:\n  Tag: { Value: !Ref Tag }\n  Block: { Value: !GetAtt Vpc.CidrBlock }\n`;
    const t = updated(create(template, { parameters: { Tag: "b" } }), undefined, { parameters: { Tag: "c" } });
    expect(last(t).outputs.map((o) => o.value)).toEqual(["c", "10.0.0.0/16"]);
    expect(last(updated(t, undefined, { parameters: { Tag: "d" } })).parameters).toEqual([{ key: "Tag", value: "d" }, { key: "Cidr", value: "10.0.0.0/16" }]);
  });
});

describe("an update that isn't one", () => {
  it("\"won't recognize some template changes as an update, such as changes to a deletion policy, [...] or output declaration\"", () => {
    const t = create(NET());
    for (const same of [NET(), NET().replace("Type: AWS::EC2::Subnet", "Type: AWS::EC2::Subnet\n    DeletionPolicy: Retain"), `${NET()}Outputs:\n  A: { Value: b }\n`, NET().replace("CidrBlock: 10.0.0.0/16", 'CidrBlock: "10.0.0.0/16"')]) {
      expect(why(update(t, same))).toMatch(/^ValidationError: No updates are to be performed/);
      expect(compare(t, same)).toMatchObject({ status: "FAILED", executionStatus: "UNAVAILABLE", changes: [] });
    }
    // "you can add or modify a metadata attribute for any of your resources"
    const meta = NET().replace("Type: AWS::EC2::Subnet", "Type: AWS::EC2::Subnet\n    DeletionPolicy: Retain\n    Metadata: { Version: 2 }"), n = updated(t, meta);
    expect(rest(n)).toEqual(rest(t));
    expect(last(n).resources.find((r) => r.logicalId === "Subnet")).toMatchObject({ status: "UPDATE_COMPLETE", deletionPolicy: "Retain" });
    expect(compare(t, meta).changes).toEqual([expect.objectContaining({ logicalId: "Subnet", replacement: "False", scope: ["Metadata"] })]);
  });

  it("refuses the wrong stack, state, template and change", () => {
    const t = create(NET()), id = last(t).id;
    expect(why(aws.updateStack(t, "x", {}))).toMatch(/There's no stack/);
    expect(why(update(t, "Resources: {}\n"))).toMatch(/no resources/);
    expect(why(update(t, NET().replace("ami-ubuntu", "!Ref Nothing")))).toMatch(/^ValidationError: Line \d+: Nothing is neither/);
    expect(why(update(t, `${NET()}  Queue: { Type: AWS::SQS::Queue }\n`))).toMatch(/doesn't simulate everything in it: Queue/);
    expect(why(update(t, NET().replace("Type: AWS::EC2::SecurityGroup\n    Properties: { GroupDescription: web, VpcId: !Ref Vpc }", "Type: AWS::EC2::NetworkAcl\n    Properties: { VpcId: !Ref Vpc }")))).toMatch(/changing the type of a resource isn't simulated/);
    expect(why(update(t, `${NET()}  Sam: { Type: AWS::IAM::User }\n`, { acknowledgeIam: false }))).toMatch(/^InsufficientCapabilities/);
    const deleted = ok(aws.deleteStack(t, id)).t;
    expect(why(aws.updateStack(deleted, id, { template: NET("10.1.0.0/16") }))).toMatch(/There's no stack/);
    const rolled = ok(aws.createStack(aws.emptyTopology(), { name: "a", template: STACK_SAMPLES.find((s) => s.id === "fails")!.template })).t;
    expect(why(update(rolled, NET()))).toMatch(/is in ROLLBACK_COMPLETE, and can't be updated/);
    const old: T = { ...t, stacks: [{ ...last(t), resources: last(t).resources.map(({ attributes: _none, ...r }) => r) }] };
    expect(why(update(old, NET("10.0.0.0/16", "two")))).toMatch(/created before PacketWalk could update stacks/);
    ok(aws.deleteStack(old, id));
  });
});

describe("an update that fails", () => {
  it("puts everything back, and the stack can be updated again", () => {
    // The tag works, the second subnet overlaps with the first.
    const before = create(NET()), bad = `${NET("10.0.0.0/16", "two")}  More: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/25 } }\n${BUCKET("New")}`, { t } = ok(update(before, bad)), s = last(t);
    expect(rest(t)).toEqual(rest(before));
    expect([s.status, s.reason]).toEqual(["UPDATE_ROLLBACK_COMPLETE", "The following resource(s) failed to create: [More]."]);
    expect(s.template).toBe(NET());
    expect(news(t)).toEqual([
      "app UPDATE_IN_PROGRESS", "Vpc UPDATE_IN_PROGRESS", "Vpc UPDATE_COMPLETE", "New CREATE_IN_PROGRESS", "New CREATE_COMPLETE", "More CREATE_IN_PROGRESS", "More CREATE_FAILED",
      "app UPDATE_ROLLBACK_IN_PROGRESS", "Vpc UPDATE_IN_PROGRESS", "Vpc UPDATE_COMPLETE", "app UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS", "New DELETE_IN_PROGRESS", "New DELETE_COMPLETE", "app UPDATE_ROLLBACK_COMPLETE",
    ]);
    expect(s.events.find((e) => e.status === "CREATE_FAILED")!.reason).toMatch(/^InvalidSubnet.Conflict/);
    expect(last(updated(t, NET("10.0.0.0/16", "three"))).reason).toBeUndefined();
  });

  it("an update that's refused: \"The following resource(s) failed to update: [MyDB]\"", () => {
    const list = (max: number, entries: string) => `Resources:\n  List: { Type: AWS::EC2::PrefixList, Properties: { PrefixListName: a, AddressFamily: IPv4, MaxEntries: ${max}, Entries: [${entries}] } }\n`;
    const before = create(list(2, "{ Cidr: 10.0.0.0/8 }")), { t } = ok(update(before, list(1, "{ Cidr: 10.0.0.0/8 }, { Cidr: 172.16.0.0/12 }")));
    expect([last(t).status, last(t).reason]).toEqual(["UPDATE_ROLLBACK_COMPLETE", "The following resource(s) failed to update: [List]."]);
    expect(rest(t)).toEqual(rest(before));
  });

  it("a new resource with DeletionPolicy Retain stays, and one with RetainExceptOnCreate doesn't", () => {
    const before = create(NET()), { t } = ok(update(before, `${NET()}${BUCKET("Kept", "DeletionPolicy: Retain")}${BUCKET("Not", "DeletionPolicy: RetainExceptOnCreate")}  More: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/25 } }\n`));
    expect(t.buckets.map((b) => b.id)).toEqual([expect.stringMatching(/^app-kept-/)]);
    expect(rest({ ...t, buckets: [] })).toEqual(rest(before));
    expect(last(t).resources.map((r) => r.logicalId)).toEqual(["Vpc", "Subnet", "Web", "Server"]);
  });

  it("something that was deleted outside the stack", () => {
    const before = create(`${NET()}${BUCKET("Files")}`), gone: T = { ...before, buckets: [] };
    expect(last(ok(update(gone, `${NET()}  Files: { Type: AWS::S3::Bucket, Properties: { Tags: [{ Key: a, Value: b }] } }\n`)).t).events.find((e) => e.status === "UPDATE_FAILED")!.reason).toMatch(/isn't there any more/);
  });
});

describe("change sets", () => {
  /** The template of using-cfn-updating-stacks-changesets-samples.html, in a VPC. */
  const SAMPLE = `Parameters:
  Purpose: { Type: String, Default: testing, AllowedValues: [testing, production] }
  KeyPairName: { Type: String, Default: first }
  InstanceType: { Type: String, Default: t2.micro, AllowedValues: [t2.micro, t2.small, t2.medium] }
Resources:
  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.0.0.0/16 } }
  Subnet: { Type: AWS::EC2::Subnet, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.0.1.0/24 } }
  MyEC2Instance:
    Type: AWS::EC2::Instance
    Properties:
      KeyName: !Ref KeyPairName
      InstanceType: !Ref InstanceType
      ImageId: ami-8fcee4e5
      SubnetId: !Ref Subnet
      Tags: [{ Key: Purpose, Value: !Ref Purpose }]
`;
  /** As the page has them. */
  const details = (c: aws.ResourceChange) => c.details.map((d) => [d.evaluation, d.changeSource, d.causingEntity, d.target.attribute, d.target.name, d.target.requiresRecreation].filter(Boolean).join(" "));

  it("the page's examples: a template that's edited, a parameter, and three of them", () => {
    const t = create(SAMPLE);
    const direct = compare(t, SAMPLE.replace("Tags: [", "Tags: [{ Key: A, Value: b }, ")).changes[0];
    expect(direct).toMatchObject({ action: "Modify", physicalId: t.instances[0].id, replacement: "False", scope: ["Tags"] });
    expect(details(direct)).toEqual(["Static DirectModification Tags Never"]);

    const one = compare(t, undefined, { parameters: { Purpose: "production" } }).changes;
    expect(one).toHaveLength(1);
    expect([one[0].replacement, one[0].scope, details(one[0])]).toEqual(["False", ["Tags"], ["Dynamic DirectModification Tags Never", "Static ParameterReference Purpose Tags Never"]]);

    const [all] = compare(t, undefined, { parameters: { Purpose: "production", KeyPairName: "second", InstanceType: "t2.small" } }).changes;
    expect(all).toMatchObject({ replacement: "True", policyAction: "ReplaceAndDelete" });
    expect([...all.scope].sort()).toEqual(["Properties", "Tags"]);
    expect(details(all).sort()).toEqual([
      "Dynamic DirectModification Properties KeyName Always", "Dynamic DirectModification Properties InstanceType Conditionally", "Dynamic DirectModification Tags Never",
      "Static ParameterReference KeyPairName Properties KeyName Always", "Static ParameterReference InstanceType Properties InstanceType Conditionally", "Static ParameterReference Purpose Tags Never",
    ].sort());
    expect(compare(t, undefined, { parameters: { InstanceType: "t2.small" } }).changes[0].replacement).toBe("Conditional");
  });

  it("a VPC that's replaced makes what refers to it Conditional", () => {
    const t = create(NET()), c = compare(t, NET("10.9.0.0/16")), of = (id: string) => c.changes.find((x) => x.logicalId === id)!;
    expect(brief(c)).toEqual(["Vpc Modify True", "Subnet Modify Conditional", "Web Modify Conditional", "Server Modify Conditional"]);
    expect(of("Vpc").details[0].target).toMatchObject({ name: "CidrBlock", before: '"10.0.0.0/16"', after: '"10.9.0.0/16"' });
    expect(details(of("Subnet"))).toEqual(["Dynamic ResourceReference Vpc Properties VpcId Always"]);
    // It changes nothing.
    expect(rest(ok(aws.createChangeSet(t, last(t).id, { name: "a", template: NET("10.9.0.0/16") })).t)).toEqual(rest(t));
  });

  it("an attribute of something that changes can't be known, and its Ref can", () => {
    const with2 = (tag: string) => `${NET("10.0.0.0/16", tag)}  Note: { Type: AWS::EC2::SecurityGroup, Properties: { GroupDescription: !GetAtt Vpc.CidrBlock, VpcId: !Ref Vpc } }\n`, c = compare(create(with2("one")), with2("two"));
    expect(brief(c)).toEqual(["Vpc Modify False", "Note Modify Conditional"]);
    expect(details(c.changes[1])).toEqual(["Dynamic ResourceAttribute Vpc.CidrBlock Properties GroupDescription Always"]);
  });

  it("adds and removes, with what happens to the resource", () => {
    const c = compare(create(`${NET()}${BUCKET("Gone")}${BUCKET("Kept", "DeletionPolicy: Retain")}`), `${NET()}${BUCKET("New")}`);
    expect(c.changes.map((x) => [x.action, x.logicalId, x.policyAction, !!x.physicalId])).toEqual([["Add", "New", undefined, false], ["Remove", "Gone", "Delete", true], ["Remove", "Kept", "Retain", true]]);
  });

  it("is executed, and all change sets are gone then", () => {
    let t = create(NET());
    const id = last(t).id;
    t = ok(aws.createChangeSet(t, id, { name: "first", template: NET("10.0.0.0/16", "two") })).t;
    const second = ok(aws.createChangeSet(t, id, { name: "second", description: "bigger", template: NET("10.9.0.0/16", "one", "10.9.1.0/24") }));
    t = second.t;
    expect(last(t).changeSets!.map((c) => [c.name, c.status, c.executionStatus])).toEqual([["first", "CREATE_COMPLETE", "AVAILABLE"], ["second", "CREATE_COMPLETE", "AVAILABLE"]]);
    expect(why(aws.createChangeSet(t, id, { name: "first", template: NET("10.9.0.0/16") }))).toMatch(/^AlreadyExists/);
    expect(why(aws.createChangeSet(t, id, { name: "1st" }))).toMatch(/can't be the name of a change set/);
    const done = ok(aws.executeChangeSet(t, id, second.id)).t;
    expect([last(done).status, last(done).changeSets, done.vpcs[0].cidrs]).toEqual(["UPDATE_COMPLETE", undefined, ["10.9.0.0/16"]]);
    expect(why(aws.executeChangeSet(done, id, second.id))).toMatch(/^ChangeSetNotFound/);
    // A direct update ends them as well.
    expect(last(updated(t, NET("10.0.0.0/16", "three"))).changeSets).toBeUndefined();
    const less = ok(aws.deleteChangeSet(t, id, second.id)).t;
    expect(last(less).changeSets!.map((c) => c.name)).toEqual(["first"]);
    const none = ok(aws.createChangeSet(t, id, { name: "none" }));
    expect(why(aws.executeChangeSet(none.t, id, none.id))).toMatch(/^InvalidChangeSetStatus/);
  });
});

describe("permissions", () => {
  it("both for CloudFormation and for what changes", () => {
    const user = (statements: object[]) => { let t = create(NET()); const p = ok(aws.createPolicy(t, { name: "p", document: JSON.stringify({ Version: "2012-10-17", Statement: statements }) })); t = p.t; const arn = aws.arnOfPolicy(t.iamPolicies[0]), u = ok(aws.createUser(t, { name: "sam", policyArns: [arn] })); return { ...u.t, signedInAs: u.id }; };
    const allow = (...Action: string[]) => ({ Effect: "Allow", Action, Resource: "*" }), two = NET("10.0.0.0/16", "two");
    expect(why(update(user([allow("ec2:*")]), two))).toMatch(/not authorized to perform: cloudformation:UpdateStack/);
    const seen = user([allow("cloudformation:CreateChangeSet")]), set = ok(aws.createChangeSet(seen, last(seen).id, { name: "a", template: two }));
    expect(why(aws.executeChangeSet(set.t, last(seen).id, set.id))).toMatch(/not authorized to perform: cloudformation:ExecuteChangeSet/);
    const half = ok(update(user([allow("cloudformation:*")]), two)).t;
    expect([last(half).status, last(half).events.find((e) => e.status === "UPDATE_FAILED")!.reason]).toEqual(["UPDATE_ROLLBACK_COMPLETE", expect.stringMatching(/ec2:CreateTags/)]);
    expect(aws.nameOf(updated(user([allow("cloudformation:*", "ec2:CreateTags", "ec2:DeleteTags")]), two).vpcs[0])).toBe("two");
  });
});

describe("the table of what a change needs", () => {
  it("has every type that can be made", () => { expect(aws.IMPORTED_TYPES.filter((x) => !knowsUpdatesOf(x))).toEqual([]); });
  it("says what the pages say", () => {
    // "Update requires" on the pages of these types, read on 2026-12-30.
    for (const [type, property, to] of [
      ["VPC", "CidrBlock", "Always"], ["VPC", "EnableDnsHostnames", "Never"], ["VPC", "Tags", "Never"], ["VPC", "InstanceTenancy", "Conditionally"], ["Subnet", "AvailabilityZone", "Always"], ["Subnet", "MapPublicIpOnLaunch", "Never"], ["Instance", "ImageId", "Always"], ["Instance", "NetworkInterfaces", "Always"],
      ["SecurityGroup", "GroupDescription", "Always"], ["SecurityGroup", "SecurityGroupIngress", "Never"], ["SecurityGroupIngress", "Description", "Never"], ["SecurityGroupIngress", "ToPort", "Always"], ["Route", "GatewayId", "Never"], ["Route", "DestinationCidrBlock", "Always"], ["SubnetRouteTableAssociation", "RouteTableId", "Always"],
      ["VPCGatewayAttachment", "VpcId", "Always"], ["VPCGatewayAttachment", "InternetGatewayId", "Never"], ["TransitGatewayRouteTable", "Tags", "Never"], ["TransitGatewayVpcAttachment", "SubnetIds", "Always"], ["EIP", "Domain", "Never"], ["NatGateway", "AllocationId", "Always"],
    ]) expect([type, property, recreation(`AWS::EC2::${type}`, property)]).toEqual([type, property, to]);
    expect(["Port", "HealthCheckPath"].map((p) => recreation("AWS::ElasticLoadBalancingV2::TargetGroup", p))).toEqual(["Always", "Never"]);
    // Read on 2026-12-30 for step 8.3c. "Some interruptions" is Conditionally.
    for (const [type, property, to] of [
      ["EC2::VPNConnection", "CustomerGatewayId VpnGatewayId TransitGatewayId VpnTunnelOptionsSpecifications Tags", "Never"], ["EC2::VPNConnection", "StaticRoutesOnly Type LocalIpv4NetworkCidr", "Always"], ["EC2::VPCPeeringConnection", "PeerRoleArn VpcPeeringConnectionOptions", "Never"], ["EC2::VPCPeeringConnection", "VpcId PeerVpcId PeerOwnerId", "Always"],
      ["Route53::RecordSet", "Name Type TTL", "Never"], ["Route53::RecordSet", "HostedZoneId HostedZoneName", "Always"], ["ElasticLoadBalancingV2::Listener", "SslPolicy", "Conditionally"], ["DirectConnect::PrivateVirtualInterface", "BgpPeers ConnectionId Mtu", "Conditionally"], ["DirectConnect::TransitVirtualInterface", "BgpPeers ConnectionId Mtu", "Conditionally"],
      ["DirectConnect::PrivateVirtualInterface", "Vlan VirtualGatewayId", "Always"], ["NetworkFirewall::Firewall", "FirewallName VpcId VpcEndpoint", "Always"], ["NetworkFirewall::Firewall", "SubnetMappings FirewallPolicyArn", "Never"], ["IAM::User", "Path", "Never"], ["IAM::Role", "Path RoleName", "Always"],
    ]) for (const p of property.split(" ")) expect([type, p, recreation(`AWS::${type}`, p)]).toEqual([type, p, to]);
    // Step 8.3d: the last types that weren't compared with their pages.
    for (const [type, property, to] of [
      ["S3::Bucket", "BucketName BucketNamePrefix BucketNamespace", "Always"], ["S3::Bucket", "ObjectLockEnabled Tags", "Never"], ["S3::Bucket", "VersioningConfiguration", "Conditionally"], ["DirectConnect::Connection", "Bandwidth Location ProviderName RequestMACSec", "Always"], ["DirectConnect::Connection", "LagId", "Conditionally"],
      ["DirectConnect::Connection", "ConnectionName Tags", "Never"], ["DirectConnect::DirectConnectGateway", "AmazonSideAsn", "Always"], ["DirectConnect::DirectConnectGateway", "DirectConnectGatewayName Tags", "Never"], ["CloudFront::Distribution", "DistributionConfig Tags", "Never"], ["CloudFront::OriginAccessControl", "OriginAccessControlConfig", "Never"],
      ["EC2::NetworkAcl", "VpcId", "Always"], ["EC2::NetworkAcl", "Tags", "Never"], ["EC2::InternetGateway", "Tags", "Never"], ["EC2::VPCDHCPOptionsAssociation", "DhcpOptionsId VpcId", "Always"], ["EC2::TransitGatewayRouteTablePropagation", "TransitGatewayAttachmentId TransitGatewayRouteTableId", "Always"],
    ]) for (const p of property.split(" ")) expect([type, p, recreation(`AWS::${type}`, p)]).toEqual([type, p, to]);
    expect(["Scheme", "Subnets"].map((p) => recreation("AWS::ElasticLoadBalancingV2::LoadBalancer", p))).toEqual(["Always", "Never"]);
  });
});

// Step 8.3g: `required` in cloudformationImport.ts. Before it, stacks could be made from templates without some properties that AWS requires.
it("a stack of an older save, without a property that's asked for now, can still be updated and checked for drift", () => {
  const seen = "      VisibilityConfig: { SampledRequestsEnabled: true, CloudWatchMetricsEnabled: true, MetricName: a }\n", acl = (more: string, tag: string) => `Resources:\n  Acl:\n    Type: AWS::WAFv2::WebACL\n    Properties:\n      Scope: REGIONAL\n      DefaultAction: { Allow: {} }\n${more}      Tags: [ { Key: team, Value: ${tag} } ]\n`;
  expect(why(aws.createStack(aws.emptyTopology(), { name: "app", template: acl("", "a") }))).toMatch(/VisibilityConfig is missing/);
  const made = create(acl(seen, "a"));
  const old: T = { ...made, stacks: made.stacks.map((s) => ({ ...s, template: acl("", "a"), resources: s.resources.map((r) => { const { VisibilityConfig: _not, ...properties } = r.properties; return { ...r, properties }; }) })) };
  const next = updated(old, acl("", "b"));
  expect(next.webAcls[0]).toMatchObject({ id: made.webAcls[0].id, tags: expect.arrayContaining([{ key: "team", value: "b" }]) as unknown });
  expect(last(ok(aws.detectDrift(next, last(next).id)).t).drift!.status).toBe("IN_SYNC");
  // Adding it is fine too.
  updated(old, acl(seen, "b"));
});
