import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { awsSearch } from "../../../../apps/web/src/aws/search";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const HOST = aws.INTERNET_HOSTS["example.com"];

/** Two VPCs with an instance each, a Linux and a Windows one, both DNS attributes on. */
function network() {
  let t = aws.emptyTopology();
  const add = (name: string, net: string, os: aws.OperatingSystem) => {
    t = ok(aws.createVpc(t, { name, cidr: `${net}.0.0/16` }));
    const vpc = t.vpcs[t.vpcs.length - 1].id;
    t = ok(aws.modifyVpcAttribute(t, vpc, "enableDnsHostnames", true));
    t = ok(aws.createSubnet(t, { vpcId: vpc, cidr: `${net}.1.0/24` }));
    t = ok(aws.runInstance(t, { name: `${name}-1`, os, subnetId: t.subnets[t.subnets.length - 1].id, privateIp: `${net}.1.10`, listening: [{ protocol: "tcp", port: 80 }] }));
    return { vpc, i: t.instances[t.instances.length - 1].id };
  };
  const a = add("a", "10.1", "Amazon Linux");
  const b = add("b", "10.2", "Windows");
  return { t, a, b };
}
/** A zone with records written as "name type value value". */
function zone(t: aws.AwsTopology, name: string, vpcId: string, records: string[] = []) {
  const r = aws.createHostedZone(t, { name, vpcId });
  let n = ok(r);
  const id = (r as { id: string }).id;
  for (const line of records) { const [at, type, ...values] = line.split(" "); n = ok(aws.saveRecord(n, id, { name: at, type: type as "A", ttl: 300, values })); }
  return { t: n, id };
}
const ask = (t: aws.AwsTopology, id: string, name: string, server?: string) => aws.queryDns(t, t.instances.find((i) => i.id === id)!, name, server).answer!;
const address = (t: aws.AwsTopology, id: string, name: string) => { const x = ask(t, id, name); return "address" in x ? x.address : Object.keys(x)[0]; };
const why = (t: aws.AwsTopology, id: string, name: string, server?: string) => JSON.stringify(ask(t, id, name, server));
const out = (t: aws.AwsTopology, id: string, line: string) => aws.runAwsCommand(t, id, line).lines.join("\n");

describe("private hosted zones", () => {
  it("are made with one VPC, and names are kept in lower case without a final dot", () => {
    const { t, a } = network();
    const z = zone(t, " Corp.Example. ", a.vpc);
    expect(z.t.hostedZones[0]).toEqual({ id: z.id, tags: [], name: "corp.example", vpcIds: [a.vpc], records: [] });
    expect(z.id).toMatch(/^Z[0-9A-Z]{20}$/);
    expect(aws.validate(z.t)).toEqual([]);
    expect(code(aws.createHostedZone(t, { name: "corp.example", vpcId: "vpc-0" }))).toBe("InvalidVPCId");
    expect(code(aws.createHostedZone(t, { name: "corp.example", vpcId: a.vpc, comment: "x".repeat(257) }))).toBe("InvalidInput");
  });

  it("refuse the names the docs rule out", () => {
    const { t, a } = network();
    const make = (name: string) => code(aws.createHostedZone(t, { name, vpcId: a.vpc }));
    for (const bad of ["", "com", "uk", "*.example.com", "a..example", "corp example", "caf\u00e9.example", "a\\052.example", `${"a".repeat(64)}.example`, `${"a.".repeat(125)}example`]) expect(make(bad), bad).toBe("InvalidDomainName");
    for (const good of ["corp", "example.com", "_x.example", "prod.*.example.com", `${"a".repeat(63)}.example`, `${"a.".repeat(124)}example`]) expect(make(good), good).toBeUndefined();
  });

  it("can overlap in a VPC, but not share a name", () => {
    const { t, a, b } = network();
    const one = zone(t, "example.com", a.vpc);
    expect(aws.createHostedZone(one.t, { name: "example.com", vpcId: a.vpc }).error).toMatchObject({ code: "ConflictingDomainExists", message: expect.stringContaining("A conflicting domain is already associated") });
    zone(one.t, "accounting.example.com", a.vpc);
    const two = zone(one.t, "example.com", b.vpc);
    expect(code(aws.associateVpcWithZone(two.t, two.id, a.vpc))).toBe("ConflictingDomainExists");
    expect(aws.validate(two.t)).toEqual([]);
    expect(aws.validate({ ...two.t, hostedZones: two.t.hostedZones.map((z) => ({ ...z, vpcIds: [a.vpc] })) }).map((p) => p.code)).toEqual(["ConflictingDomainExists", "ConflictingDomainExists"]);
  });

  it("always keep a VPC, also one that was deleted", () => {
    const { t, a, b } = network();
    const z = zone(t, "corp.example", a.vpc);
    expect(code(aws.disassociateVpcFromZone(z.t, z.id, a.vpc))).toBe("LastVPCAssociation");
    expect(code(aws.disassociateVpcFromZone(z.t, z.id, b.vpc))).toBe("VPCAssociationNotFound");
    const both = ok(aws.associateVpcWithZone(z.t, z.id, b.vpc));
    expect(ok(aws.disassociateVpcFromZone(both, z.id, a.vpc)).hostedZones[0].vpcIds).toEqual([b.vpc]);
    expect(code(aws.associateVpcWithZone(both, z.id, "vpc-0"))).toBe("InvalidVPCId");
    const gone = ok(aws.deleteVpc(ok(aws.terminateInstance(z.t, a.i)), a.vpc));
    expect(gone.hostedZones[0].vpcIds).toEqual([a.vpc]);
    expect(aws.vpcsOfZone(gone, gone.hostedZones[0])).toEqual([]);
    expect(aws.validate(gone)).toEqual([]);
    expect(ok(aws.disassociateVpcFromZone(ok(aws.associateVpcWithZone(gone, z.id, b.vpc)), z.id, a.vpc)).hostedZones[0].vpcIds).toEqual([b.vpc]);
  });

  it("can be deleted only without records", () => {
    const { t, a } = network();
    const z = zone(t, "corp.example", a.vpc, ["db.corp.example A 10.1.1.10"]);
    expect(code(aws.deleteHostedZone(z.t, z.id))).toBe("HostedZoneNotEmpty");
    const empty = ok(aws.deleteRecord(z.t, z.id, "db.corp.example", "A"));
    expect(ok(aws.deleteHostedZone(empty, z.id))).toEqual(t);
    for (const r of [aws.deleteHostedZone(t, "Z0"), aws.associateVpcWithZone(t, "Z0", a.vpc), aws.disassociateVpcFromZone(t, "Z0", a.vpc), aws.deleteRecord(t, "Z0", "x", "A"), aws.saveRecord(t, "Z0", { name: "x", type: "A", ttl: 1, values: [] })]) expect(code(r)).toBe("NoSuchHostedZone");
    expect(code(aws.deleteRecord(empty, z.id, "db.corp.example", "A"))).toBe("InvalidChangeBatch");
  });

  it("have at most ten tags, and are found by their records", () => {
    const { t, a } = network();
    const z = zone(t, "corp.example", a.vpc, ["db.corp.example A 10.1.1.10"]);
    const tags = (n: number) => Array.from({ length: n }, (_, k) => ({ key: `k${k}`, value: "" }));
    expect(ok(aws.setTags(z.t, z.id, tags(10))).hostedZones[0].tags).toHaveLength(10);
    expect(code(aws.setTags(z.t, z.id, tags(11)))).toBe("InvalidInput");
    expect(ok(aws.setTags(z.t, a.vpc, tags(11))).vpcs[0].tags).toHaveLength(11);
    expect(awsSearch("db.corp", z.t).map((h) => h.to)).toEqual([`#/aws/hostedzones/${z.id}`]);
  });
});

describe("records", () => {
  const setup = () => { const { t, a } = network(); return zone(t, "example.com", a.vpc, ["www.example.com A 10.1.1.10"]); };
  const save = (z: ReturnType<typeof setup>, name: string, type: "A" | "CNAME", values: string[], ttl = 300) => aws.saveRecord(z.t, z.id, { name, type, ttl, values });

  it("take the documented values", () => {
    const z = setup();
    const bad: [string, "A" | "CNAME", string[], number?][] = [
      ["db.example.com", "A", []], ["db.example.com", "A", ["10.0.0.256"]], ["db.example.com", "A", ["web.example.com"]], ["db.example.com", "A", ["10.0.0.1"], -1], ["db.example.com", "A", ["10.0.0.1"], 2147483648], ["db.example.com", "A", ["10.0.0.1"], 1.5],
      ["db.example.org", "A", ["10.0.0.1"]], ["dbexample.com", "A", ["10.0.0.1"]], ["*prod.example.com", "A", ["10.0.0.1"]], ["prod*.example.com", "A", ["10.0.0.1"]],
      ["example.com", "CNAME", ["www.example.com"]], ["db.example.com", "CNAME", ["a.example.com", "b.example.com"]], ["db.example.com", "CNAME", ["10.0.0.1"]], ["www.example.com", "CNAME", ["a.example.com"]], ["www.example.com", "A", ["10.0.0.1"]],
      ["db.example.com", "A", Array.from({ length: 401 }, (_, n) => `10.0.${n >> 8}.${n & 255}`)],
    ];
    for (const [name, type, values, ttl] of bad) expect(code(save(z, name, type, values, ttl)), `${name} ${type} ${values[0]} ${ttl}`).toBe("InvalidChangeBatch");
    for (const [name, type, values, ttl] of [["example.com", "A", ["10.0.0.1"], 0], ["*.example.com", "A", ["10.0.0.1"], 2147483647], ["marketing.*.example.com", "A", ["10.0.0.1"]], ["Shop.Example.com.", "CNAME", ["WWW.example.net."]]] as [string, "A" | "CNAME", string[], number?][]) expect(code(save(z, name, type, values, ttl)), name).toBeUndefined();
    expect(ok(save(z, "Shop.Example.com.", "CNAME", ["WWW.example.net."])).hostedZones[0].records[1]).toEqual({ name: "shop.example.com", type: "CNAME", ttl: 300, values: ["www.example.net"] });
    const cname = { t: ok(save(z, "shop.example.com", "CNAME", ["www.example.com"])), id: z.id };
    expect(code(save(cname, "shop.example.com", "A", ["10.0.0.1"]))).toBe("InvalidChangeBatch");
  });

  it("are changed all at once, or not at all", () => {
    const z = setup();
    const www = { name: "www.example.com", type: "A" as const };
    // The API reference's example: an A record gives way to a CNAME one of the same name in a single batch.
    const swapped = ok(aws.saveRecord(z.t, z.id, { name: "www.example.com", type: "CNAME", ttl: 60, values: ["web.example.com"] }, www));
    expect(swapped.hostedZones[0].records).toEqual([{ name: "www.example.com", type: "CNAME", ttl: 60, values: ["web.example.com"] }]);
    expect(code(aws.saveRecord(z.t, z.id, { ...www, ttl: 60, values: ["x"] }, www))).toBe("InvalidChangeBatch");
    expect(code(aws.saveRecord(z.t, z.id, { ...www, ttl: 60, values: ["10.0.0.1"] }, { name: "no.example.com", type: "A" }))).toBe("InvalidChangeBatch");
  });
});

describe("what the Amazon DNS server answers from private hosted zones", () => {
  it("needs both DNS attributes, and an associated VPC", () => {
    const { t, a, b } = network();
    const z = zone(t, "corp.example", a.vpc, ["db.corp.example A 10.1.1.10"]);
    expect(address(z.t, a.i, "DB.corp.example.")).toBe("10.1.1.10");
    const noNames = ok(aws.modifyVpcAttribute(z.t, a.vpc, "enableDnsHostnames", false));
    expect(address(noNames, a.i, "db.corp.example")).toBe("unknown");
    expect(why(noNames, a.i, "db.corp.example")).toContain("enableDnsHostnames");
    const noSupport = ok(aws.modifyVpcAttribute(z.t, a.vpc, "enableDnsSupport", false));
    expect(aws.queryDns(noSupport, noSupport.instances[0], "db.corp.example").answer).toBeUndefined();
    expect(why(z.t, b.i, "db.corp.example")).toContain("isn't associated with b");
    // Peering doesn't extend a zone. Associating the VPC does.
    const pcx = ok(aws.createPeeringConnection(z.t, { vpcId: a.vpc, peerVpcId: b.vpc }));
    expect(address(ok(aws.acceptPeeringConnection(pcx, pcx.peeringConnections[0].id)), b.i, "db.corp.example")).toBe("unknown");
    expect(address(ok(aws.associateVpcWithZone(z.t, z.id, b.vpc)), b.i, "db.corp.example")).toBe("10.1.1.10");
  });

  it("the most specific of overlapping zones decides, also when it lacks the name", () => {
    const { t, a } = network();
    const outer = zone(t, "example.com", a.vpc, ["seattle.accounting.example.com A 10.0.0.1", "www.example.com A 10.0.0.2", "paris.accounting.example.com A 10.0.0.3"]);
    const both = zone(outer.t, "accounting.example.com", a.vpc, ["seattle.accounting.example.com A 10.0.0.9"]).t;
    expect(address(outer.t, a.i, "seattle.accounting.example.com")).toBe("10.0.0.1");
    expect(address(both, a.i, "seattle.accounting.example.com")).toBe("10.0.0.9");
    expect(address(both, a.i, "www.example.com")).toBe("10.0.0.2");
    expect(address(both, a.i, "paris.accounting.example.com")).toBe("missing");
    // Not a parent, though it ends the same way.
    expect(address(both, a.i, "myexample.com")).toBe("unknown");
  });

  it("a name the zone doesn't have is NXDOMAIN, not the public answer", () => {
    const { t, a } = network();
    expect(address(t, a.i, aws.CHECK_IP)).not.toBe("missing");
    const z = zone(t, "amazonaws.com", a.vpc).t;
    expect(address(z, a.i, aws.CHECK_IP)).toBe("missing");
    expect(out(z, a.i, `nslookup ${aws.CHECK_IP}`)).toMatch(/NXDOMAIN[^]*public DNS isn't asked/);
    expect(out(z, a.i, `curl https://${aws.CHECK_IP}`)).toContain("Could not resolve host");
    // The zone's own name exists: it has NS and SOA records, but no address.
    const own = zone(t, "example.com", a.vpc);
    expect(ask(own.t, a.i, "example.com")).toMatchObject({ noData: true });
    expect(out(own.t, a.i, "nslookup example.com")).toContain("*** Can't find example.com: No answer");
    expect(address(ok(aws.saveRecord(own.t, own.id, { name: "example.com", type: "A", ttl: 1, values: ["10.1.1.10"] })), a.i, "example.com")).toBe("10.1.1.10");
    // With the zone out of use the public answer comes back, with a word about it.
    const off = ok(aws.modifyVpcAttribute(own.t, a.vpc, "enableDnsHostnames", false));
    expect(out(off, a.i, "nslookup example.com")).toMatch(new RegExp(`Address: ${HOST}\n[^]*example.com isn't used`));
  });

  it("wildcards cover every level below them, and names with a record come first", () => {
    const { t, a } = network();
    const z = zone(t, "example.com", a.vpc, ["*.example.com A 10.0.0.1", "acme.example.com A 10.0.0.2"]).t;
    for (const name of ["zenith.example.com", "acme.zenith.example.com", "pinnacle.acme.zenith.example.com"]) expect(address(z, a.i, name), name).toBe("10.0.0.1");
    expect(address(z, a.i, "acme.example.com")).toBe("10.0.0.2");
    expect(address(z, a.i, "example.com")).toBe("missing");
    // Below a name that has a record of its own the docs and the DNS standard differ.
    expect(address(z, a.i, "www.acme.example.com")).toBe("unknown");
    const deeper = zone(t, "example.com", a.vpc, ["*.example.com A 10.0.0.1", "*.eu.example.com A 10.0.0.3", "x.*.example.com A 10.0.0.4"]).t;
    expect(address(deeper, a.i, "www.eu.example.com")).toBe("10.0.0.3");
    expect(address(deeper, a.i, "eu.example.com")).toBe("unknown");
    expect(address(zone(t, "example.com", a.vpc, ["*.eu.example.com A 10.0.0.3"]).t, a.i, "eu.example.com")).toBe("missing");
    expect(address(zone(t, "example.com", a.vpc, ["x.*.example.com A 10.0.0.4"]).t, a.i, "x.y.example.com")).toBe("missing");
  });

  it("CNAME records lead to other zones, instances' names and public DNS", () => {
    const { t, a, b } = network();
    let n = zone(t, "corp.example", a.vpc, ["app.corp.example CNAME web.data.example", "me.corp.example CNAME ip-10-1-1-10.eu-west-2.compute.internal", "site.corp.example CNAME example.com", "lost.corp.example CNAME no.corp.example", "far.corp.example CNAME www.example.net", "x.corp.example CNAME y.corp.example", "y.corp.example CNAME x.corp.example", "self.corp.example CNAME self.corp.example"]).t;
    n = zone(n, "data.example", a.vpc, ["web.data.example CNAME db.data.example", "db.data.example A 10.1.1.10 10.1.1.11"]).t;
    expect(address(n, a.i, "app.corp.example")).toBe("10.1.1.10");
    expect(address(n, a.i, "me.corp.example")).toBe("10.1.1.10");
    expect(address(n, a.i, "site.corp.example")).toBe(HOST);
    for (const [name, kind] of [["lost", "missing"], ["far", "unknown"], ["x", "unknown"], ["self", "unknown"]]) expect(address(n, a.i, `${name}.corp.example`), name).toBe(kind);
    expect(why(n, a.i, "lost.corp.example")).toContain("is a CNAME record for no.corp.example");
    const cmd = aws.runAwsCommand(n, a.i, "nslookup app.corp.example");
    expect(cmd.lookup).toEqual({ name: "app.corp.example", addresses: ["10.1.1.10", "10.1.1.11"] });
    expect(cmd.lines.slice(3)).toEqual(["Non-authoritative answer:", "app.corp.example\tcanonical name = web.data.example.", "web.data.example\tcanonical name = db.data.example.", "Name:    db.data.example", "Address: 10.1.1.10", "Name:    db.data.example", "Address: 10.1.1.11"]);
    for (const z of n.hostedZones) n = ok(aws.associateVpcWithZone(n, z.id, b.vpc));
    expect(aws.runAwsCommand(n, b.i, "nslookup app.corp.example").lines.slice(3)).toEqual(["Non-authoritative answer:", "Name:    db.data.example", "Addresses:  10.1.1.10\n          10.1.1.11", "Aliases:  app.corp.example\n          web.data.example"]);
  });

  it("work in every command, with the option set's domain name, and only from Amazon's server", () => {
    const { t, a } = network();
    let n = zone(t, "corp.example", a.vpc, ["me.corp.example A 10.1.1.10"]).t;
    n = ok(aws.runInstance(ok(aws.addSecurityGroupRule(n, n.securityGroups[0].id, "inbound", { protocol: "-1", peer: { cidr: "0.0.0.0/0" } })), { name: "c", subnetId: n.subnets[0].id }));
    const c = n.instances[2].id;
    expect(out(n, c, "curl http://me.corp.example/")).toBe("Hello from a-1 (simulated web server)");
    expect(aws.exampleCommands(n, n.instances[2])).toContain("nslookup me.corp.example");
    expect(address(n, c, "me")).toBe("unknown");
    const r = aws.createDhcpOptions(n, { domainNameServers: ["AmazonProvidedDNS"], domainName: "corp.example" });
    const short = ok(aws.associateDhcpOptions(ok(r), a.vpc, (r as { id: string }).id));
    expect(address(short, c, "me")).toBe("10.1.1.10");
    // Asked from outside AWS (the instance needs a way out for that).
    let open = ok(aws.createInternetGateway(n, {}));
    open = ok(aws.attachInternetGateway(open, open.internetGateways[0].id, a.vpc));
    open = ok(aws.createRoute(open, open.vpcs[0].mainRouteTableId, { destination: "0.0.0.0/0", gatewayId: open.internetGateways[0].id }));
    open = ok(aws.allocateAddress(open));
    open = ok(aws.associateAddress(open, open.elasticIps[0].id, a.i));
    expect(why(open, a.i, "me.corp.example", "198.51.100.53")).toContain("outside AWS doesn't see the private hosted zone");
  });

  it("Amazon's own names keep their more specific rule", () => {
    const { t, a } = network();
    const name = "ip-10-1-1-10.eu-west-2.compute.internal";
    expect(address(zone(t, "compute.internal", a.vpc).t, a.i, name)).toBe("10.1.1.10");
    expect(address(zone(t, "eu-west-2.compute.internal", a.vpc).t, a.i, name)).toBe("unknown");
    expect(address(zone(t, name, a.vpc, [`${name} A 10.9.9.9`]).t, a.i, name)).toBe("10.9.9.9");
  });
});
