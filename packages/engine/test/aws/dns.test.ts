import { describe, expect, it } from "vitest";
import { aws } from "../../src";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const code = (r: aws.Result) => r.error?.code;
const ALL = "0.0.0.0/0";
const HOST = aws.INTERNET_HOSTS["example.com"];

/** Two VPCs, each with an internet gateway and one instance with a public address that lets everything in. DNS attributes as AWS sets them. */
function network(netB = "10.2") {
  let t = aws.emptyTopology();
  const add = (name: string, net: string, os: aws.OperatingSystem) => {
    t = ok(aws.createVpc(t, { name, cidr: `${net}.0.0/16` }));
    const vpc = t.vpcs[t.vpcs.length - 1];
    t = ok(aws.createSubnet(t, { vpcId: vpc.id, cidr: `${net}.1.0/24` }));
    t = ok(aws.createInternetGateway(t, {}));
    const igw = t.internetGateways[t.internetGateways.length - 1].id;
    t = ok(aws.attachInternetGateway(t, igw, vpc.id));
    t = ok(aws.createRoute(t, vpc.mainRouteTableId, { destination: ALL, gatewayId: igw }));
    t = ok(aws.addSecurityGroupRule(t, t.securityGroups[t.securityGroups.length - 1].id, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
    const r = aws.runInstance(t, { name: `${name}-1`, os, subnetId: t.subnets[t.subnets.length - 1].id, privateIp: `${net}.1.10`, associatePublicIp: true, listening: [{ protocol: "tcp", port: 80 }] });
    t = ok(r);
    return { vpc: vpc.id, i: (r as { id: string }).id, table: vpc.mainRouteTableId };
  };
  const a = add("a", "10.1", "Amazon Linux");
  const b = add("b", netB, "Windows");
  return { t, a, b, publicOf: (id: string) => aws.publicIpOf(t, t.instances.find((i) => i.id === id)!)! };
}
const attribute = (t: aws.AwsTopology, vpc: string, on: boolean) => ok(aws.modifyVpcAttribute(t, vpc, "enableDnsHostnames", on));
const inst = (t: aws.AwsTopology, id: string) => t.instances.find((i) => i.id === id)!;
const ask = (t: aws.AwsTopology, id: string, name: string, server?: string) => aws.queryDns(t, inst(t, id), name, server);
const address = (t: aws.AwsTopology, id: string, name: string, server?: string) => { const { answer } = ask(t, id, name, server); return answer && "address" in answer ? answer.address : undefined; };
const why = (t: aws.AwsTopology, id: string, name: string, server?: string) => { const { answer, failure } = ask(t, id, name, server); return failure ?? JSON.stringify(answer); };
const out = (t: aws.AwsTopology, id: string, line: string) => aws.runAwsCommand(t, id, line).lines.join("\n");
const peered = (netB?: string) => {
  const n = network(netB);
  const r = aws.createPeeringConnection(n.t, { vpcId: n.a.vpc, peerVpcId: n.b.vpc });
  const pcx = (r as { id: string }).id;
  return { ...n, pcx, pending: ok(r), t: ok(aws.acceptPeeringConnection(ok(r), pcx)) };
};

describe("a VPC's DNS attributes", () => {
  it("start with DNS support on and DNS hostnames off, also in older saves", () => {
    const { t, a } = network();
    expect(aws.dnsNamesOn(t.vpcs[0])).toBe(false);
    expect(address(t, a.i, "example.com")).toBe(HOST);
    expect(aws.publicDnsName(t, inst(t, a.i))).toBeUndefined();
  });

  it("allow DNS hostnames only with DNS support", () => {
    const { t, a } = network();
    const off = ok(aws.modifyVpcAttribute(t, a.vpc, "enableDnsSupport", false));
    expect(code(aws.modifyVpcAttribute(off, a.vpc, "enableDnsHostnames", true))).toBe("InvalidParameterValue");
    expect(code(aws.modifyVpcAttribute(off, "vpc-0", "enableDnsSupport", true))).toBe("InvalidVpcID.NotFound");
    // "Edit VPC settings" takes them in the order that works, and changes nothing when one is refused.
    expect(aws.dnsNamesOn(ok(aws.editVpcSettings(off, a.vpc, { dnsSupport: true, dnsHostnames: true })).vpcs[0])).toBe(true);
    expect(code(aws.editVpcSettings(t, a.vpc, { dnsSupport: false, dnsHostnames: true }))).toBe("InvalidParameterValue");
    expect(ok(aws.editVpcSettings(t, a.vpc, { dnsSupport: true, dnsHostnames: false }))).toEqual(t);
  });

  it("without DNS support, the Amazon DNS server answers at neither address", () => {
    const { t, a, b } = network();
    const off = ok(aws.modifyVpcAttribute(attribute(t, a.vpc, true), a.vpc, "enableDnsSupport", false));
    expect(aws.validate(off)).toEqual([]);
    for (const server of [undefined, "10.1.0.2", "169.254.169.253"]) expect(why(off, a.i, "example.com", server)).toContain("enableDnsSupport");
    expect(out(off, a.i, "curl http://example.com/")).toMatch(/\(6\) Could not resolve host[^]*enableDnsSupport/);
    expect(out(off, a.i, "nslookup example.com")).toContain("no servers could be reached");
    expect(out(off, a.i, `curl http://${HOST}/`)).toContain("Hello");
    expect(aws.publicDnsName(off, inst(off, a.i))).toBeUndefined();
    // Another DNS server still works, and so does the other VPC.
    expect(address(off, a.i, "example.com", "198.51.100.53")).toBe(HOST);
    expect(address(off, b.i, "example.com")).toBe(HOST);
  });
});

describe("instances' DNS names", () => {
  it("follow AWS's formats", () => {
    const { t, a, publicOf } = network();
    const on = attribute(t, a.vpc, true);
    expect(aws.privateDnsName(inst(on, a.i))).toBe("ip-10-1-1-10.eu-west-2.compute.internal");
    expect(aws.publicDnsName(on, inst(on, a.i))).toBe(`ec2-${publicOf(a.i).replace(/\./g, "-")}.eu-west-2.compute.amazonaws.com`);
  });

  it("the private one resolves with both attributes on, in full or completed", () => {
    const { t, a } = network();
    expect(why(t, a.i, "ip-10-1-1-10.eu-west-2.compute.internal")).toContain("enableDnsHostnames");
    const on = attribute(t, a.vpc, true);
    for (const name of ["ip-10-1-1-10.eu-west-2.compute.internal", "IP-10-1-1-10.eu-west-2.compute.internal.", "ip-10-1-1-10"]) expect(address(on, a.i, name), name).toBe("10.1.1.10");
    // A final dot means: as it is.
    expect(address(on, a.i, "ip-10-1-1-10.")).toBeUndefined();
    expect(out(on, a.i, "nslookup ip-10-1-1-10")).toContain("Name:    ip-10-1-1-10.eu-west-2.compute.internal\nAddress: 10.1.1.10");
    // Nobody has it, or a VPC that isn't connected does: the docs don't say, so no answer is made up.
    for (const ip of ["10-1-1-99", "10-2-1-10"]) expect(ask(on, a.i, `ip-${ip}.eu-west-2.compute.internal`).answer, ip).toHaveProperty("unknown");
  });

  it("the public one gives the private address inside the VPC, and the public one elsewhere", () => {
    const { t, a, b, publicOf } = network();
    const on = attribute(t, a.vpc, true);
    const name = aws.publicDnsName(on, inst(on, a.i))!;
    expect(address(on, a.i, name)).toBe("10.1.1.10");
    expect(address(on, b.i, name)).toBe(publicOf(a.i));
    expect(address(on, a.i, name, "198.51.100.53")).toBe(publicOf(a.i));
    expect(out(on, b.i, `curl.exe http://${name}/`)).toBe("Hello from a-1 (simulated web server)");
    expect(ask(t, a.i, name).answer).toHaveProperty("missing");
    // An Elastic IP address brings a name of its own.
    let e = ok(aws.allocateAddress(on));
    e = ok(aws.associateAddress(e, e.elasticIps[0].id, a.i));
    expect(aws.publicDnsName(e, inst(e, a.i))).toContain(e.elasticIps[0].publicIp.replace(/\./g, "-"));
  });
});

describe("DNS between VPCs", () => {
  it("over peering, each side decides about its own names", () => {
    const { t, a, b, pcx, publicOf } = peered();
    const on = attribute(attribute(t, a.vpc, true), b.vpc, true);
    const [nameA, nameB] = [a, b].map((x) => aws.publicDnsName(on, inst(on, x.i))!);
    expect([address(on, b.i, nameA), address(on, a.i, nameB)]).toEqual([publicOf(a.i), publicOf(b.i)]);
    // "Requester DNS resolution: Allow accepter VPC to resolve the DNS of requester VPC".
    const requester = ok(aws.setPeeringDnsResolution(on, pcx, { requester: true, accepter: false }));
    expect([address(requester, b.i, nameA), address(requester, a.i, nameB)]).toEqual(["10.1.1.10", publicOf(b.i)]);
    const both = ok(aws.setPeeringDnsResolution(on, pcx, { requester: true, accepter: true }));
    expect(address(both, a.i, nameB)).toBe("10.2.1.10");
    // Private names need no option.
    expect(address(on, a.i, "ip-10-2-1-10.eu-west-2.compute.internal")).toBe("10.2.1.10");
    // Without DNS hostnames in the asker's VPC the option has no effect.
    expect(address(attribute(both, b.vpc, false), b.i, nameA)).toBe(publicOf(a.i));
  });

  it("over peering, private names of a VPC outside RFC 1918 need the option too", () => {
    for (const net of ["100.64", "203.5"]) {
      const { t, a, b, pcx } = peered(net);
      const on = attribute(attribute(t, a.vpc, true), b.vpc, true);
      const [nameA, nameB] = [a, b].map((x) => aws.privateDnsName(inst(on, x.i)));
      expect(why(on, a.i, nameB), net).toContain("RFC 1918");
      expect(address(on, b.i, nameA), net).toBe("10.1.1.10");
      expect(address(on, b.i, nameB), net).toBe(`${net}.1.10`);
      // Its own side of the connection is the one that counts.
      expect(address(ok(aws.setPeeringDnsResolution(on, pcx, { requester: true, accepter: false })), a.i, nameB), net).toBeUndefined();
      expect(address(ok(aws.setPeeringDnsResolution(on, pcx, { requester: false, accepter: true })), a.i, nameB), net).toBe(`${net}.1.10`);
    }
  });

  it("needs an active connection and both attributes in both VPCs", () => {
    const { t, a, pcx, pending } = peered();
    expect(code(aws.setPeeringDnsResolution(pending, pcx, { requester: true, accepter: false }))).toBe("InvalidStateTransition");
    expect(code(aws.setPeeringDnsResolution(attribute(t, a.vpc, true), pcx, { requester: true, accepter: false }))).toBe("InvalidVpcPeeringConnectionState.DnsHostnamesDisabled");
    expect(code(aws.setPeeringDnsResolution(t, "pcx-0", { requester: false, accepter: false }))).toBe("InvalidVpcPeeringConnectionID.NotFound");
    expect(code(aws.setPeeringDnsResolution(t, pcx, { requester: false, accepter: false }))).toBeUndefined();
  });

  it("through a transit gateway, whose DNS support is on by default", () => {
    const { t, a, b } = network();
    let n = attribute(attribute(t, a.vpc, true), b.vpc, true);
    n = ok(aws.createTransitGateway(n, {}));
    for (const s of n.subnets) n = ok(aws.createVpcAttachment(n, { transitGatewayId: n.transitGateways[0].id, vpcId: s.vpcId, subnetIds: [s.id] }));
    expect(address(n, a.i, aws.publicDnsName(n, inst(n, b.i))!)).toBe("10.2.1.10");
    expect(address(n, a.i, aws.privateDnsName(inst(n, b.i)))).toBe("10.2.1.10");
  });
});

describe("DHCP option sets", () => {
  const make = (t: aws.AwsTopology, input: Parameters<typeof aws.createDhcpOptions>[1]) => { const r = aws.createDhcpOptions(t, input); return { t: ok(r), id: (r as { id: string }).id }; };

  it("take what the docs allow", () => {
    const t = aws.emptyTopology();
    // The CLI reference's own example.
    const example = make(t, { domainNameServers: ["10.2.5.1", " 10.2.5.2 "], domainName: "example.com", netbiosNodeType: 2 });
    expect(example.t.dhcpOptions[0]).toMatchObject({ domainNameServers: ["10.2.5.1", "10.2.5.2"], domainName: "example.com", netbiosNodeType: 2 });
    expect(example.id).toMatch(/^dopt-[0-9a-f]{17}$/);
    expect(aws.validate(example.t)).toEqual([]);
    const refused = (input: Parameters<typeof aws.createDhcpOptions>[1]) => code(aws.createDhcpOptions(t, input));
    expect(refused({ domainNameServers: ["10.0.0.1", "10.0.0.2", "10.0.0.3", "AmazonProvidedDNS"] })).toBeUndefined();
    expect(refused({ domainNameServers: ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4", "AmazonProvidedDNS"] })).toBe("InvalidParameterValue");
    for (const bad of ["10.0.0.256", "dns.example.com", "10.0.0"]) expect(refused({ domainNameServers: [bad] }), bad).toBe("InvalidParameterValue");
    expect(refused({ ntpServers: ["AmazonProvidedDNS"] })).toBe("InvalidParameterValue");
    expect(refused({ domainName: "example.com" })).toBe("MissingParameter");
    expect(refused({ netbiosNameServers: ["10.0.0.5"] })).toBe("MissingParameter");
    expect(refused({ netbiosNameServers: ["10.0.0.5"], netbiosNodeType: 3 })).toBe("InvalidParameterValue");
    expect(refused({ ntpServers: ["169.254.169.123"], domainName: "not a name!" })).toBe("InvalidParameterValue");
  });

  it("can't be deleted while a VPC uses them, and outlive the VPC", () => {
    const { t, a, b } = network();
    const set = make(t, { domainNameServers: ["AmazonProvidedDNS"] });
    let n = ok(aws.associateDhcpOptions(ok(aws.associateDhcpOptions(set.t, a.vpc, set.id)), b.vpc, set.id));
    expect(aws.vpcsWithDhcpOptions(n, set.id)).toHaveLength(2);
    expect(code(aws.deleteDhcpOptions(n, set.id))).toBe("DependencyViolation");
    n = ok(aws.associateDhcpOptions(n, a.vpc, aws.NO_DHCP_OPTIONS));
    n = ok(aws.deleteVpc(ok(aws.terminateInstance(n, b.i)), b.vpc));
    expect(n.dhcpOptions).toHaveLength(1);
    expect(ok(aws.deleteDhcpOptions(n, set.id)).dhcpOptions).toEqual([]);
    expect(code(aws.associateDhcpOptions(n, a.vpc, "dopt-0"))).toBe("InvalidDhcpOptionID.NotFound");
    expect(code(aws.deleteDhcpOptions(n, "dopt-0"))).toBe("InvalidDhcpOptionID.NotFound");
  });

  it("give instances their servers, which are ordinary traffic unless they're Amazon's", () => {
    const { t, a, b } = network();
    const on = attribute(t, a.vpc, true);
    const set = make(on, { domainNameServers: ["198.51.100.53"], domainName: "corp.example" });
    const n = ok(aws.associateDhcpOptions(set.t, a.vpc, set.id));
    expect(ask(n, a.i, "example.com")).toMatchObject({ server: "198.51.100.53", answer: { address: HOST }, test: { trace: { ok: true } } });
    // It's outside AWS, so it knows no private names, and gives the public address for a public one.
    expect(why(n, a.i, aws.privateDnsName(inst(n, a.i)))).toContain("knows no private names");
    expect(address(n, a.i, aws.publicDnsName(n, inst(n, a.i))!)).toBe(aws.publicIpOf(n, inst(n, a.i)));
    // The Amazon DNS server can still be asked by address.
    expect(address(n, a.i, aws.privateDnsName(inst(n, a.i)), "10.1.0.2")).toBe("10.1.1.10");
    expect(why(n, a.i, "ip-10-1-1-10", "10.1.0.2")).toContain("corp.example");
    const cut = ok(aws.deleteRoute(n, a.table, ALL));
    expect(ask(cut, a.i, "example.com")).toMatchObject({ server: "198.51.100.53", test: { trace: { ok: false } } });
    expect(out(cut, a.i, "ping example.com")).toContain("Name or service not known");
    // The next server is asked when the first is silent.
    const two = make(cut, { domainNameServers: ["198.51.100.53", "AmazonProvidedDNS"] });
    expect(ask(ok(aws.associateDhcpOptions(two.t, a.vpc, two.id)), a.i, "example.com").server).toBe("10.1.0.2");
    // A server on an instance: what it says isn't simulated.
    let own = ok(aws.setListening(on, a.i, [{ protocol: "udp", port: 53 }]));
    const mine = make(own, { domainNameServers: ["10.1.1.10"] });
    own = ok(aws.runInstance(ok(aws.associateDhcpOptions(mine.t, a.vpc, mine.id)), { subnetId: own.subnets[0].id }));
    expect(ask(own, own.instances[2].id, "example.com").answer).toHaveProperty("unknown");
    expect(b.vpc).not.toBe(a.vpc);
  });

  it("a set without servers leaves no DNS, no set at all leaves the link-local address", () => {
    const { t, a } = network();
    const ntp = make(t, { ntpServers: ["169.254.169.123"] });
    const n = ok(aws.associateDhcpOptions(ntp.t, a.vpc, ntp.id));
    expect(why(n, a.i, "example.com")).toContain("no domain name servers");
    const none = attribute(ok(aws.associateDhcpOptions(t, a.vpc, aws.NO_DHCP_OPTIONS)), a.vpc, true);
    expect(ask(none, a.i, "example.com")).toMatchObject({ server: "169.254.169.253", answer: { address: HOST } });
    expect(why(none, a.i, "ip-10-1-1-10")).toContain("no domain name to complete");
    expect(aws.validate(none)).toEqual([]);
  });

  it("several domain names are tried in turn by Linux, and are one odd name to Windows", () => {
    const { t, a, b } = network();
    let n = attribute(attribute(t, a.vpc, true), b.vpc, true);
    const set = make(n, { domainNameServers: ["AmazonProvidedDNS"], domainName: "corp.example eu-west-2.compute.internal" });
    n = ok(aws.associateDhcpOptions(ok(aws.associateDhcpOptions(set.t, a.vpc, set.id)), b.vpc, set.id));
    expect(address(n, a.i, "ip-10-1-1-10")).toBe("10.1.1.10");
    expect(address(n, b.i, "ip-10-2-1-10")).toBeUndefined();
  });

  it("show in ipconfig", () => {
    const { t, b } = network();
    const set = make(t, { domainNameServers: ["10.9.0.1", "10.9.0.2"], domainName: "corp.example" });
    const text = out(ok(aws.associateDhcpOptions(set.t, b.vpc, set.id)), b.i, "ipconfig /all");
    expect(text).toMatch(/DNS Suffix {2}\. : corp\.example/);
    expect(text).toMatch(/DNS Servers[ .]+: 10\.9\.0\.1\n +10\.9\.0\.2/);
    expect(out(t, b.i, "ipconfig /all")).toMatch(/Suffix.*eu-west-2\.compute\.internal[^]*DNS Servers[ .]+: 10\.2\.0\.2/);
  });
});
