import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { awsSearch } from "../../../../apps/web/src/aws/search";
import { survives } from "./roundTrip";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const S3 = aws.serviceOf("s3"), SQS = aws.serviceOf("sqs");
const ALL = "0.0.0.0/0";

/** "shop" has two private subnets in two zones, no way to the internet, and "app" in the first. "far" is another VPC with an instance. DNS hostnames are on in both. */
function build() {
  const b = { t: aws.emptyTopology(), go(f: (t: aws.AwsTopology) => aws.Result): string { const r = f(b.t); b.t = ok(r); return (r as { id?: string }).id!; } };
  const vpc = b.go((t) => aws.createVpc(t, { name: "shop", cidr: "10.0.0.0/16" }));
  const far = b.go((t) => aws.createVpc(t, { name: "far", cidr: "10.5.0.0/16" }));
  for (const v of [vpc, far]) b.go((t) => aws.modifyVpcAttribute(t, v, "enableDnsHostnames", true));
  const a = b.go((t) => aws.createSubnet(t, { vpcId: vpc, name: "a", cidr: "10.0.1.0/24", az: "eu-west-2a" }));
  const a2 = b.go((t) => aws.createSubnet(t, { vpcId: vpc, name: "a2", cidr: "10.0.3.0/24", az: "eu-west-2a" }));
  const z = b.go((t) => aws.createSubnet(t, { vpcId: vpc, name: "b", cidr: "10.0.2.0/24", az: "eu-west-2b" }));
  const farSubnet = b.go((t) => aws.createSubnet(t, { vpcId: far, cidr: "10.5.1.0/24" }));
  const app = b.go((t) => aws.runInstance(t, { name: "app", subnetId: a }));
  const other = b.go((t) => aws.runInstance(t, { name: "other", subnetId: farSubnet }));
  const web = b.go((t) => aws.createSecurityGroup(t, { vpcId: vpc, name: "endpoints", description: "HTTPS to endpoints" }));
  b.go((t) => aws.createBucket(t, { name: "shop-data" }));
  const table = (v: string) => b.t.vpcs.find((x) => x.id === v)!.mainRouteTableId;
  return Object.assign(b, { vpc, far, a, a2, z, farSubnet, app, other, web, main: table(vpc), farMain: table(far) });
}
type Net = ReturnType<typeof build>;
const https = (n: Net, peer: aws.RulePeer = { cidr: "10.0.0.0/16" }) => n.go((t) => aws.addSecurityGroupRule(t, n.web, "inbound", { protocol: "tcp", from: 443, to: 443, peer }));
const endpoint = (n: Net, input: Partial<aws.InterfaceEndpointInput> = {}) => n.go((t) => aws.createInterfaceEndpoint(t, { name: "queue", vpcId: n.vpc, service: "sqs", subnetIds: [n.a, n.z], securityGroupIds: [n.web], privateDns: "all", ...input }));
const get = (t: aws.AwsTopology, id: string) => t.vpcEndpoints.find((e) => e.id === id) as aws.InterfaceEndpoint;
/** `n.t` as it is after the id was made. */
const made = (n: Net, id: string) => get(n.t, id);
const lookup = (t: aws.AwsTopology, i: string, name: string) => aws.runAwsCommand(t, i, `nslookup ${name}`).lookup?.addresses;
const out = (t: aws.AwsTopology, i: string, line: string) => aws.runAwsCommand(t, i, line).lines.join("\n");
const to = (source: string, destinationIp: string, port = 443): aws.AwsWalkRequest => ({ source, destinationIp, protocol: "tcp", port });
const last = (tr: aws.AwsTrace) => tr.steps.at(-1)!;

describe("interface endpoints", () => {
  it("have a network interface in each subnet, and use an address of it", () => {
    const n = build();
    const free = aws.availableAddresses(n.t, n.t.subnets.find((s) => s.id === n.z)!);
    const e = made(n, endpoint(n));
    expect(e.interfaces.map((x) => [x.subnetId, x.privateIp])).toEqual([[n.a, "10.0.1.5"], [n.z, "10.0.2.4"]]);
    expect(aws.availableAddresses(n.t, n.t.subnets.find((s) => s.id === n.z)!)).toBe(free - 1);
    expect(code(aws.runInstance(n.t, { subnetId: n.z, privateIp: "10.0.2.4" }))).toBe("InvalidIPAddress.InUse");
    expect(aws.validate(n.t)).toEqual([]);
  });

  it("take one subnet per Availability Zone, of their own VPC", () => {
    const n = build();
    const make = (input: Partial<aws.InterfaceEndpointInput>) => code(aws.createInterfaceEndpoint(n.t, { vpcId: n.vpc, service: "sqs", subnetIds: [n.a], ...input }));
    expect(make({})).toBeUndefined();
    expect(make({ subnetIds: [] })).toBe("MissingParameter");
    expect(make({ subnetIds: [n.a, n.a2] })).toBe("InvalidParameterValue");
    expect(make({ subnetIds: [n.farSubnet] })).toBe("InvalidParameterValue");
    expect(make({ subnetIds: ["subnet-0"] })).toBe("InvalidSubnetID.NotFound");
    expect(make({ vpcId: "vpc-0" })).toBe("InvalidVpcID.NotFound");
    expect(make({ service: "dynamodb" as "s3" })).toBe("InvalidServiceName");
    expect(make({ securityGroupIds: [n.t.securityGroups.find((g) => g.vpcId === n.far)!.id] })).toBe("InvalidGroup.NotFound");
    expect(make({ policy: { effect: "Allow", buckets: ["shop-data"] } })).toBe("InvalidPolicyDocument");
  });

  it("use the default security group unless told otherwise", () => {
    const n = build();
    expect(made(n, endpoint(n, { securityGroupIds: undefined })).securityGroupIds).toEqual([n.t.securityGroups.find((g) => g.vpcId === n.vpc && g.name === "default")!.id]);
  });

  it("have a quota of 50 per VPC, apart from gateway endpoints", () => {
    const n = build();
    for (let k = 0; k < 50; k++) endpoint(n, { privateDns: undefined });
    expect(code(aws.createInterfaceEndpoint(n.t, { vpcId: n.vpc, service: "sqs", subnetIds: [n.a] }))).toBe("VpcEndpointLimitExceeded");
    expect(code(aws.createInterfaceEndpoint(n.t, { vpcId: n.far, service: "sqs", subnetIds: [n.farSubnet] }))).toBeUndefined();
    expect(code(aws.createVpcEndpoint(n.t, { vpcId: n.vpc, service: "s3" }))).toBeUndefined();
  });

  it("keep their addresses when subnets come and go", () => {
    const n = build();
    const id = endpoint(n);
    const [first] = get(n.t, id).interfaces;
    n.go((t) => aws.setEndpointSubnets(t, id, [n.a]));
    expect(get(n.t, id).interfaces).toEqual([first]);
    n.go((t) => aws.setEndpointSubnets(t, id, [n.a, n.z]));
    expect(get(n.t, id).interfaces).toHaveLength(2);
    expect(get(n.t, id).interfaces[0]).toEqual(first);
    n.go((t) => aws.setEndpointSubnets(t, id, [n.a2]));
    expect(get(n.t, id).interfaces.map((x) => x.subnetId)).toEqual([n.a2]);
    expect(code(aws.setEndpointSubnets(n.t, id, []))).toBe("MissingParameter");
  });

  it("hold on to their subnet, security group and VPC, and let go when deleted", () => {
    const n = build();
    const before = n.t;
    const id = endpoint(n);
    expect(code(aws.deleteSubnet(n.t, n.z))).toBe("DependencyViolation");
    expect(code(aws.deleteSecurityGroup(n.t, n.web))).toBe("DependencyViolation");
    expect(aws.deleteVpc(ok(aws.terminateInstance(n.t, n.app)), n.vpc).error).toMatchObject({ code: "DependencyViolation", message: expect.stringContaining(id) });
    expect(ok(aws.deleteVpcEndpoint(n.t, id))).toEqual(before);
    expect(code(aws.setEndpointRouteTables(n.t, id, [n.main]))).toBe("InvalidParameterValue");
    for (const r of [aws.setEndpointSubnets(before, id, []), aws.setEndpointSecurityGroups(before, id, []), aws.setEndpointPrivateDns(before, id, undefined)]) expect(code(r)).toBe("InvalidVpcEndpointId.NotFound");
    n.go((t) => aws.setEndpointSecurityGroups(t, id, [n.t.securityGroups[0].id]));
    expect(code(aws.deleteSecurityGroup(n.t, n.web))).toBeUndefined();
    expect(code(aws.setEndpointSecurityGroups(n.t, id, []))).toBe("InvalidParameterValue");
  });

  it("are found wrong by validate when they couldn't have been made", () => {
    const n = build();
    const id = endpoint(n);
    const bad = (change: Partial<aws.InterfaceEndpoint>) => aws.validate({ ...n.t, vpcEndpoints: [{ ...get(n.t, id), ...change }] }).map((e) => e.code);
    expect(bad({ interfaces: [{ subnetId: n.a, id: "eni-1", privateIp: "10.0.1.4" }] })).toEqual(["InvalidIPAddress.InUse"]);
    expect(bad({ securityGroupIds: ["sg-0"] })).toEqual(["InvalidGroup.NotFound"]);
    expect(bad({ vpcId: "vpc-0" })).toContain("InvalidVpcID.NotFound");
    expect(aws.validate({ ...n.t, vpcEndpoints: [get(n.t, id), { ...get(n.t, id), id: "vpce-2" }] }).map((e) => e.code)).toContain("InvalidParameter");
  });

  it("make a regional NAT gateway cover their zone, as other network interfaces do", () => {
    const n = build();
    const igw = n.go((t) => aws.createInternetGateway(t, {}));
    n.go((t) => aws.attachInternetGateway(t, igw, n.vpc));
    const nat = n.go((t) => aws.createNatGateway(t, { availabilityMode: "regional", vpcId: n.vpc }));
    const zones = () => aws.coveredZones(n.t, n.t.natGateways.find((x) => x.id === nat) as aws.RegionalNatGateway).map((z) => z.az);
    expect(zones()).toEqual(["eu-west-2a"]);
    endpoint(n);
    expect(zones()).toEqual(["eu-west-2a", "eu-west-2b"]);
  });
});

describe("the way to an interface endpoint", () => {
  it("needs TCP 443 in the endpoint's security groups, and no internet gateway", () => {
    const n = build();
    const id = endpoint(n);
    const blocked = aws.walk(n.t, to(n.app, "10.0.2.4"));
    expect(blocked.ok).toBe(false);
    expect(last(blocked)).toMatchObject({ kind: "security-group", id: n.web, verdict: "fail", code: "ENI_SG_RULES_MISMATCH" });
    expect(blocked.summary).toContain("queue");
    n.go((t) => aws.addSecurityGroupRule(t, n.web, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
    expect(aws.walk(n.t, to(n.app, "10.0.2.4")).ok).toBe(false);
    https(n);
    const tr = aws.walk(n.t, to(n.app, "10.0.2.4"));
    expect(tr).toMatchObject({ ok: true, service: "sqs", path: [n.app, id], hops: [id] });
    expect(tr.delivered).toBeUndefined();
    expect(tr.egressIp).toBeUndefined();
    expect(aws.walk(n.t, to(n.app, "10.0.1.5")).ok).toBe(true);
    expect(out(n.t, n.app, `curl https://${SQS.host}/`)).toContain("Amazon SQS works, through the interface endpoint queue");
  });

  it("can be allowed by naming the client's security group, and the client's rules can name the endpoint's", () => {
    const n = build();
    endpoint(n);
    const mine = n.go((t) => aws.createSecurityGroup(t, { vpcId: n.vpc, name: "app", description: "app" }));
    n.go((t) => aws.setInstanceSecurityGroups(t, n.app, [mine]));
    https(n, { groupId: mine });
    n.go((t) => aws.deleteSecurityGroupRule(t, mine, "outbound", t.securityGroups.find((g) => g.id === mine)!.outbound[0].id));
    expect(last(aws.walk(n.t, to(n.app, "10.0.2.4"))).kind).toBe("security-group");
    n.go((t) => aws.addSecurityGroupRule(t, mine, "outbound", { protocol: "tcp", from: 443, to: 443, peer: { groupId: n.web } }));
    expect(aws.walk(n.t, to(n.app, "10.0.2.4")).ok).toBe(true);
  });

  it("goes past the network ACLs of both subnets, both ways", () => {
    const n = build();
    endpoint(n);
    https(n);
    const acl = n.go((t) => aws.createNetworkAcl(t, { vpcId: n.vpc, name: "tight" }));
    n.go((t) => aws.associateNetworkAcl(t, n.z, acl));
    expect(last(aws.walk(n.t, to(n.app, "10.0.2.4")))).toMatchObject({ kind: "network-acl", id: acl });
    n.go((t) => aws.addNetworkAclEntry(t, acl, "inbound", { number: 100, protocol: "tcp", from: 443, to: 443, cidr: "10.0.0.0/16", action: "allow" }));
    expect(last(aws.walk(n.t, to(n.app, "10.0.2.4")))).toMatchObject({ kind: "network-acl", id: acl, reply: true });
    n.go((t) => aws.addNetworkAclEntry(t, acl, "outbound", { number: 100, protocol: "tcp", from: 1024, to: 65535, cidr: "10.0.0.0/16", action: "allow" }));
    expect(aws.walk(n.t, to(n.app, "10.0.2.4")).ok).toBe(true);
    // The one in the client's own subnet isn't behind any network ACL.
    expect(aws.walk(n.t, to(n.app, "10.0.1.5")).steps.some((s) => s.kind === "network-acl" && s.verdict !== "info")).toBe(false);
  });

  it("doesn't answer ping, and takes only HTTPS", () => {
    const n = build();
    endpoint(n);
    n.go((t) => aws.addSecurityGroupRule(t, n.web, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
    const ping = aws.walk(n.t, { source: n.app, destinationIp: "10.0.2.4", protocol: "icmp" });
    expect(ping).toMatchObject({ ok: false, symptom: "timeout" });
    expect(ping.summary).toContain("don't answer ping");
    expect(last(aws.walk(n.t, to(n.app, "10.0.2.4", 80)))).toMatchObject({ kind: "vpc-endpoint", code: "not-simulated", detail: expect.stringContaining("only with HTTPS") });
    expect(aws.walk(n.t, { source: n.app, destinationIp: "10.0.2.4", protocol: "udp", port: 443 }).ok).toBe(false);
  });

  it("is open to a peered VPC, by the endpoint's own DNS name and not by the public one", () => {
    const n = build();
    const id = endpoint(n);
    https(n);
    const name = aws.endpointDnsNames(n.t, get(n.t, id)).regional;
    // The name is public, so it resolves anywhere, but the address leads nowhere yet.
    expect(lookup(n.t, n.other, name)).toEqual(["10.0.1.5", "10.0.2.4"]);
    expect(aws.walk(n.t, to(n.other, "10.0.1.5")).ok).toBe(false);
    const p = n.go((t) => aws.createPeeringConnection(t, { vpcId: n.far, peerVpcId: n.vpc }));
    n.go((t) => aws.acceptPeeringConnection(t, p));
    n.go((t) => aws.createRoute(t, n.farMain, { destination: "10.0.0.0/16", vpcPeeringConnectionId: p }));
    expect(last(aws.walk(n.t, to(n.other, "10.0.1.5")))).toMatchObject({ kind: "security-group", id: n.web });
    https(n, { cidr: "10.5.0.0/16" });
    expect(last(aws.walk(n.t, to(n.other, "10.0.1.5")))).toMatchObject({ kind: "route-table", reply: true });
    n.go((t) => aws.createRoute(t, n.main, { destination: "10.5.0.0/16", vpcPeeringConnectionId: p }));
    expect(aws.walk(n.t, to(n.other, "10.0.1.5"))).toMatchObject({ ok: true, path: [n.other, p, id] });
    expect(out(n.t, n.other, `curl https://${name}/`)).toContain("through the interface endpoint queue");
    expect(lookup(n.t, n.other, SQS.host)).toEqual([SQS.address]);
    expect(out(n.t, n.other, `nslookup ${SQS.host}`)).toContain("only work in its own VPC");
    // "Create a Route 53 private hosted zone matching the service endpoint name", for the other VPC.
    const zone = n.go((t) => aws.createHostedZone(t, { name: SQS.host, vpcId: n.far }));
    n.go((t) => aws.saveRecord(t, zone, { name: SQS.host, type: "A", ttl: 60, values: ["10.0.1.5"] }));
    expect(out(n.t, n.other, `curl https://${SQS.host}/`)).toContain("through the interface endpoint queue");
  });

  it("is open through a transit gateway", () => {
    const n = build();
    const id = endpoint(n);
    https(n, { cidr: "10.0.0.0/8" });
    const tgw = n.go((t) => aws.createTransitGateway(t, { name: "hub" }));
    n.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: n.far, subnetIds: [n.farSubnet] }));
    const hub = n.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: n.vpc, subnetIds: [n.a2] }));
    n.go((t) => aws.createRoute(t, n.farMain, { destination: "10.0.0.0/16", transitGatewayId: tgw }));
    expect(last(aws.walk(n.t, to(n.other, "10.0.2.4"))).reply).toBe(true);
    n.go((t) => aws.createRoute(t, n.main, { destination: "10.5.0.0/16", transitGatewayId: tgw }));
    // The reply from the interface in eu-west-2b needs the attachment to be there too.
    expect(last(aws.walk(n.t, to(n.other, "10.0.2.4")))).toMatchObject({ code: "TGW_ROUTE_AZ_RESTRICTION", reply: true });
    n.go((t) => aws.modifyVpcAttachment(t, hub, { subnetIds: [n.a2, n.z], applianceMode: false }));
    for (const ip of ["10.0.1.5", "10.0.2.4"]) expect(aws.walk(n.t, to(n.other, ip))).toMatchObject({ ok: true, service: "sqs", path: [n.other, tgw, id] });
  });
});

describe("private DNS names", () => {
  it("lead the service's public name to the endpoint, in its own VPC only", () => {
    const n = build();
    expect(lookup(n.t, n.app, SQS.host)).toEqual([SQS.address]);
    const id = endpoint(n);
    expect(lookup(n.t, n.app, SQS.host)).toEqual(["10.0.1.5", "10.0.2.4"]);
    expect(lookup(n.t, n.other, SQS.host)).toEqual([SQS.address]);
    expect(lookup(n.t, n.app, S3.host)).toEqual([S3.address]);
    n.go((t) => aws.setEndpointPrivateDns(t, id, undefined));
    expect(lookup(n.t, n.app, SQS.host)).toEqual([SQS.address]);
    expect(out(n.t, n.app, `nslookup ${SQS.host}`)).toContain("private DNS names are off");
  });

  it("need both DNS attributes of the VPC, when they're turned on and afterwards", () => {
    const n = build();
    const id = endpoint(n);
    for (const attribute of ["enableDnsHostnames", "enableDnsSupport"] as const) {
      const off = ok(aws.modifyVpcAttribute(n.t, n.vpc, attribute, false));
      expect(aws.validate(off)).toEqual([]);
      const bare = ok(aws.setEndpointPrivateDns(off, id, undefined));
      expect(code(aws.setEndpointPrivateDns(bare, id, "all"))).toBe("InvalidParameter");
      expect(code(aws.createInterfaceEndpoint(ok(aws.deleteVpcEndpoint(off, id)), { vpcId: n.vpc, service: "sqs", subnetIds: [n.a], privateDns: "all" }))).toBe("InvalidParameter");
      if (attribute === "enableDnsSupport") { expect(lookup(off, n.app, SQS.host)).toBeUndefined(); continue; }
      expect(lookup(off, n.app, SQS.host)).toEqual([SQS.address]);
      expect(out(off, n.app, `nslookup ${SQS.host}`)).toContain("needs both DNS resolution");
      // The endpoint's own names are public, so they still work.
      expect(lookup(off, n.app, aws.endpointDnsNames(off, get(off, id)).regional)).toEqual(["10.0.1.5", "10.0.2.4"]);
    }
  });

  it("can't be there twice for a service, or beside a private hosted zone of that name", () => {
    const n = build();
    const id = endpoint(n);
    const again = aws.createInterfaceEndpoint(n.t, { vpcId: n.vpc, service: "sqs", subnetIds: [n.a], privateDns: "all" });
    expect(again.error).toMatchObject({ code: "InvalidParameter", message: expect.stringContaining(`already a conflicting DNS domain for ${SQS.host}`) });
    expect(code(aws.createInterfaceEndpoint(n.t, { vpcId: n.vpc, service: "sqs", subnetIds: [n.a] }))).toBeUndefined();
    expect(code(aws.createHostedZone(n.t, { name: SQS.host, vpcId: n.vpc }))).toBe("ConflictingDomainExists");
    const zone = n.go((t) => aws.createHostedZone(t, { name: SQS.host, vpcId: n.far }));
    expect(code(aws.associateVpcWithZone(n.t, zone, n.vpc))).toBe("ConflictingDomainExists");
    n.go((t) => aws.setEndpointPrivateDns(t, id, undefined));
    n.go((t) => aws.associateVpcWithZone(t, zone, n.vpc));
    expect(code(aws.setEndpointPrivateDns(n.t, id, "all"))).toBe("InvalidParameter");
  });

  it("go by the most specific zone, as any private hosted zone does", () => {
    const n = build();
    endpoint(n);
    const wide = n.go((t) => aws.createHostedZone(t, { name: "amazonaws.com", vpcId: n.vpc }));
    n.go((t) => aws.saveRecord(t, wide, { name: `*.amazonaws.com`, type: "A", ttl: 60, values: ["10.9.9.9"] }));
    expect(lookup(n.t, n.app, SQS.host)).toEqual(["10.0.1.5", "10.0.2.4"]);
    expect(lookup(n.t, n.app, S3.host)).toEqual(["10.9.9.9"]);
  });

  it("have zonal names beside the Regional one", () => {
    const n = build();
    const names = aws.endpointDnsNames(n.t, made(n, endpoint(n)));
    expect(names.regional).toMatch(/^vpce-0[0-9a-f]{16}-[0-9a-f]{8}\.sqs\.eu-west-2\.vpce\.amazonaws\.com$/);
    expect(names.zonal.map((z) => lookup(n.t, n.app, z.name))).toEqual([["10.0.1.5"], ["10.0.2.4"]]);
    expect(names.zonal[1].name).toContain("-eu-west-2b.sqs.");
  });
});

describe("an interface endpoint for S3", () => {
  const withS3 = (privateDns?: "all" | "inbound-only") => {
    const n = build();
    https(n, { cidr: ALL });
    const gateway = n.go((t) => aws.createVpcEndpoint(t, { name: "gw", vpcId: n.vpc, service: "s3", routeTableIds: [n.main] }));
    return Object.assign(n, { gateway, id: endpoint(n, { name: "s3-if", service: "s3", privateDns }) });
  };
  const ls = "aws s3 ls s3://shop-data";

  it("takes over from the gateway endpoint only with private DNS names on for the whole VPC", () => {
    for (const [dns, way] of [[undefined, "gateway endpoint gw"], ["inbound-only", "gateway endpoint gw"], ["all", "interface endpoint s3-if"]] as const) {
      const n = withS3(dns);
      expect(out(n.t, n.app, ls), String(dns)).toContain(`through the ${way}`);
      expect(lookup(n.t, n.app, `shop-data.${S3.host}`)).toEqual(dns === "all" ? ["10.0.1.5", "10.0.2.4"] : [S3.address]);
    }
  });

  it("can be named by its own DNS names, with 'bucket' in place of the *", () => {
    const n = withS3();
    const { regional } = aws.endpointDnsNames(n.t, get(n.t, n.id));
    expect(regional.startsWith("*.vpce-")).toBe(true);
    const url = `https://${regional.replace("*", "bucket")}`;
    expect(out(n.t, n.app, `${ls} --region eu-west-2 --endpoint-url ${url}`)).toContain("through the interface endpoint s3-if");
    expect(out(n.t, n.app, `aws s3 ls s3://nope --endpoint-url ${url}`)).toContain("NoSuchBucket");
    expect(out(n.t, n.app, `${ls} --endpoint-url https://${regional.slice(2)}`)).toContain("'bucket' in place of the *");
    expect(out(n.t, n.app, `curl https://shop-data.${url.slice(8)}/`)).toContain("AccessDenied");
    expect(out(n.t, n.app, `${ls} --region us-east-1`)).toContain("own Region");
  });

  it("applies its policy", () => {
    const n = withS3("all");
    n.go((t) => aws.setEndpointPolicy(t, n.id, { effect: "Deny", buckets: ["shop-data"] }));
    expect(out(n.t, n.app, ls)).toContain("AccessDenied");
    n.go((t) => aws.setEndpointPrivateDns(t, n.id, undefined));
    expect(out(n.t, n.app, ls)).toContain("it worked");
  });

  it("needs a gateway endpoint while private DNS is only for inbound endpoints", () => {
    const n = withS3("inbound-only");
    expect(code(aws.deleteVpcEndpoint(n.t, n.gateway))).toBe("DependencyViolation");
    n.go((t) => aws.setEndpointPrivateDns(t, n.id, "all"));
    n.go((t) => aws.deleteVpcEndpoint(t, n.gateway));
    expect(aws.setEndpointPrivateDns(n.t, n.id, "inbound-only").error!.message).toBe(`To set PrivateDnsOnlyForInboundResolverEndpoint to true, the VPC ${n.vpc} must have a gateway endpoint for the service.`);
    expect(code(aws.createInterfaceEndpoint(n.t, { vpcId: n.vpc, service: "sqs", subnetIds: [n.a], privateDns: "inbound-only" }))).toBe("InvalidParameter");
  });
});

describe("Reachability Analyzer and interface endpoints", () => {
  it("follows the path to an endpoint's address", () => {
    const n = build();
    const id = endpoint(n);
    const ask = (port = 443) => aws.analyzeReachability(n.t, { source: n.app, destination: "10.0.2.4", protocol: "tcp", port });
    expect(ask()).toMatchObject({ status: "not-reachable", explanation: { code: "ENI_SG_RULES_MISMATCH", id: n.web } });
    https(n);
    const a = ask();
    expect(a.status).toBe("reachable");
    const eni = get(n.t, id).interfaces[1].id;
    expect(a.forward.slice(-2).map((c) => [c.kind, c.id])).toEqual([["network-interface", eni], ["vpc-endpoint", id]]);
    expect(a.back.slice(0, 3).map((c) => c.id)).toEqual([id, eni, n.web]);
    n.go((t) => aws.addSecurityGroupRule(t, n.web, "inbound", { protocol: "tcp", from: 80, to: 80, peer: { cidr: ALL } }));
    expect(ask(80).status).toBe("not-simulated");
  });
});

// Property names: aws-resource-ec2-vpcendpoint.html and its DnsOptionsSpecification page in the CloudFormation template reference. Arguments: the provider's vpc_endpoint page.
describe("exports and search", () => {
  function exported(change: (n: Net) => void = () => {}) {
    const n = build();
    n.go((t) => aws.createVpcEndpoint(t, { name: "gw", vpcId: n.vpc, service: "s3", routeTableIds: [n.main] }));
    endpoint(n);
    endpoint(n, { name: "files", service: "s3", privateDns: "inbound-only", securityGroupIds: undefined, policy: { effect: "Allow", buckets: ["shop-data"] } });
    change(n);
    const yaml = aws.toCloudFormation(n.t), hcl = aws.toTerraform(n.t);
    survives(n.t);
    const doc = yamlToJs(parseYaml(yaml)) as { Resources: Record<string, { Type: string; DependsOn?: unknown; Properties: Record<string, unknown> }> };
    parseHcl(hcl);
    return { doc: doc.Resources, yaml, hcl };
  }

  it("have both kinds of endpoint", () => {
    const { doc, hcl } = exported();
    expect(doc.EndpointQueue.Properties).toEqual({
      VpcEndpointType: "Interface", VpcId: { Ref: "VpcShop" }, ServiceName: "com.amazonaws.eu-west-2.sqs", SubnetIds: [{ Ref: "SubnetA" }, { Ref: "SubnetB" }],
      SecurityGroupIds: [{ "Fn::GetAtt": ["SecurityGroupEndpoints", "GroupId"] }], PrivateDnsEnabled: "true", Tags: [{ Key: "Name", Value: "queue" }],
    });
    expect(doc.EndpointFiles).toMatchObject({ DependsOn: ["EndpointGw"], Properties: { DnsOptions: { PrivateDnsOnlyForInboundResolverEndpoint: "OnlyInboundResolver" }, SecurityGroupIds: [{ "Fn::GetAtt": ["VpcShop", "DefaultSecurityGroup"] }] } });
    expect(doc.EndpointGw.Properties.VpcEndpointType).toBe("Gateway");
    expect(hcl).toContain('resource "aws_vpc_endpoint" "queue"');
    expect(hcl).toMatch(/private_dns_enabled\s+= true/);
    expect(hcl).toMatch(/subnet_ids\s+= \[aws_subnet\.a\.id, aws_subnet\.b\.id\]/);
    expect(hcl).toMatch(/dns_options \{\s+private_dns_only_for_inbound_resolver_endpoint = true/);
    expect(hcl).toContain("depends_on");
  });

  it("say so when private DNS can't be deployed, and write out the whole VPC option for S3", () => {
    const off = exported((n) => { n.go((t) => aws.modifyVpcAttribute(t, n.vpc, "enableDnsHostnames", false)); });
    expect(off.doc.EndpointQueue.Properties.PrivateDnsEnabled).toBe("false");
    for (const text of [off.yaml, off.hcl]) expect(text).toContain("private DNS names are on in PacketWalk, but can't be deployed");
    const all = exported((n) => { n.go((t) => aws.setEndpointPrivateDns(t, n.t.vpcEndpoints[2].id, "all")); });
    expect(all.doc.EndpointFiles.Properties.DnsOptions).toEqual({ PrivateDnsOnlyForInboundResolverEndpoint: "AllResolvers" });
    expect(all.doc.EndpointFiles.DependsOn).toBeUndefined();
  });

  it("find an endpoint by its address and network interface", () => {
    const n = build();
    const id = endpoint(n);
    for (const q of ["10.0.2.4", get(n.t, id).interfaces[0].id, "com.amazonaws.eu-west-2.sqs"]) expect(awsSearch(q, n.t).some((h) => h.to.endsWith(id)), q).toBe(true);
  });
});
