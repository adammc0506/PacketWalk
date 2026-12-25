import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { testMarks } from "../../../../apps/web/src/aws/lastTest";
import { pathLines, type Spot } from "../../../../apps/web/src/aws/mapPath";

function ok(r: aws.Result): aws.AwsTopology {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.topology;
}
const ALL = "0.0.0.0/0";

/** `web` and `win` in a public subnet with a NAT gateway (10.0.1.20), `db` in a private subnet behind it. One security group that lets everything in and out. */
function network() {
  let t = ok(aws.createVpc(aws.emptyTopology(), { name: "app", cidr: "10.0.0.0/16" }));
  const vpc = t.vpcs[0];
  t = ok(aws.createSubnet(t, { name: "pub", vpcId: vpc.id, cidr: "10.0.1.0/24", az: "eu-west-2a" }));
  t = ok(aws.createSubnet(t, { name: "priv", vpcId: vpc.id, cidr: "10.0.2.0/24", az: "eu-west-2b" }));
  const [pub, priv] = t.subnets;
  t = ok(aws.createInternetGateway(t, { name: "igw" }));
  const igw = t.internetGateways[0].id;
  t = ok(aws.attachInternetGateway(t, igw, vpc.id));
  t = ok(aws.createRoute(t, vpc.mainRouteTableId, { destination: ALL, gatewayId: igw }));
  t = ok(aws.createRouteTable(t, { vpcId: vpc.id, name: "private" }));
  const table = t.routeTables[1].id;
  t = ok(aws.associateRouteTable(t, priv.id, table));
  t = ok(aws.addSecurityGroupRule(t, t.securityGroups[0].id, "inbound", { protocol: "-1", peer: { cidr: ALL } }));
  const launch = (input: aws.LaunchInput) => { t = ok(aws.runInstance(t, input)); return t.instances[t.instances.length - 1].id; };
  const web = launch({ name: "web", subnetId: pub.id, privateIp: "10.0.1.10", associatePublicIp: true, listening: [{ protocol: "tcp", port: 80 }] });
  const win = launch({ name: "win", subnetId: pub.id, privateIp: "10.0.1.11", associatePublicIp: true, os: "Windows" });
  const db = launch({ name: "db", subnetId: priv.id, privateIp: "10.0.2.10", os: "Ubuntu", listening: [{ protocol: "tcp", port: 5432 }] });
  t = ok(aws.allocateAddress(t));
  t = ok(aws.createNatGateway(t, { name: "nat", subnetId: pub.id, allocationId: t.elasticIps[0].id, privateIp: "10.0.1.20" }));
  const nat = t.natGateways[0].id;
  t = ok(aws.createRoute(t, table, { destination: ALL, natGatewayId: nat }));
  return { t, vpc, pub, priv, igw, table, web, win, db, nat, natIp: t.elasticIps[0].publicIp, webIp: aws.publicIpOf(t, t.instances[0])! };
}
const run = (t: aws.AwsTopology, id: string, line: string) => aws.runAwsCommand(t, id, line);
const out = (t: aws.AwsTopology, id: string, line: string) => run(t, id, line).lines.join("\n");

describe("AWS terminal", () => {
  it("answers every example and every command in help, on each operating system", () => {
    const n = network();
    for (const i of n.t.instances) {
      const examples = aws.exampleCommands(n.t, i);
      expect(examples.length).toBeGreaterThanOrEqual(6);
      for (const line of examples) {
        const r = run(n.t, i.id, line);
        expect(r.lines.join("\n"), line).not.toMatch(/not found|not recognized|usage|isn't simulated/i);
        if (!/^(ip|nslookup)/.test(line)) expect(r.test?.trace.ok, `${i.os}: ${line}`).toBe(true);
      }
      for (const { usage, os } of aws.AWS_COMMANDS) {
        const mine = !os || os === (i.os === "Windows" ? "Windows" : "Linux");
        const text = out(n.t, i.id, usage.split(" ")[0]);
        if (mine) expect(text, usage).not.toMatch(/command not found|not recognized/);
        else expect(text, usage).toMatch(/command not found|not recognized/);
      }
    }
  });

  it("shows only the private address, as the instance itself does", () => {
    const n = network();
    expect(out(n.t, n.web, "ip addr")).toContain("inet 10.0.1.10/24 brd 10.0.1.255");
    expect(out(n.t, n.web, "ip a")).toContain(`the public address ${n.webIp} isn't here`);
    expect(out(n.t, n.db, "ip addr")).not.toContain("public address");
    expect(out(n.t, n.win, "ipconfig /all")).toMatch(/10\.0\.1\.11\n.*255\.255\.255\.0\n.*10\.0\.1\.1\n.*10\.0\.0\.2/);
  });

  it("tells a refused connection from silence", () => {
    const n = network();
    expect(out(n.t, n.web, "nc -zv 10.0.2.10 5432")).toBe("Connection to 10.0.2.10 5432 port [tcp/*] succeeded!");
    expect(out(n.t, n.web, "nc -zv 10.0.2.10 22")).toContain("Connection refused");
    expect(out(n.t, n.web, "nc -zv 10.0.2.99 22")).toContain("Connection timed out");
    expect(out(n.t, n.web, "curl http://10.0.2.10/")).toContain("curl: (7)");
    expect(out(n.t, n.web, "curl http://10.0.2.99/")).toContain("curl: (28)");
    expect(out(n.t, n.db, "curl http://10.0.1.10/")).toBe("Hello from web (simulated web server)");
    expect(out(n.t, n.win, "tnc 10.0.1.10 -Port 80")).toContain("TcpTestSucceeded : True");
    expect(out(n.t, n.win, "Test-NetConnection -ComputerName 10.0.1.10 -Port 81")).toContain("TcpTestSucceeded : False");
    expect(out(n.t, n.web, "ping -c 4 10.0.2.10")).toContain("4 received, 0% packet loss");
    for (const bad of ["nc -zv 10.0.2.10 99999", "curl http://10.0.2.10:99999/", "traceroute -T -p x 10.0.2.10"]) expect(run(n.t, n.web, bad).test, bad).toBeUndefined();
  });

  it("checkip shows the instance's own public address, or the NAT gateway's", () => {
    const n = network();
    expect(out(n.t, n.web, "curl https://checkip.amazonaws.com")).toBe(n.webIp);
    expect(out(n.t, n.db, "curl https://checkip.amazonaws.com")).toBe(n.natIp);
  });

  it("asks the Amazon DNS server at base + 2, which no route or rule can stop", () => {
    const n = network();
    let t = ok(aws.deleteRoute(n.t, n.table, ALL));
    t = ok(aws.createNetworkAcl(t, { vpcId: n.vpc.id }));
    t = ok(aws.associateNetworkAcl(t, n.priv.id, t.networkAcls[1].id));
    const r = run(t, n.db, "nslookup example.com");
    expect(r.lines[1]).toBe("Address:  10.0.0.2#53");
    expect(r.lookup).toEqual({ name: "example.com", addresses: [aws.INTERNET_HOSTS["example.com"]] });
    expect(r.test).toBeUndefined();
    // Another server is ordinary traffic.
    expect(out(t, n.db, "nslookup example.com 198.51.100.53")).toContain("no servers could be reached");
    expect(out(n.t, n.db, "nslookup example.com 198.51.100.53")).toContain("198.51.100.21");
  });

  it("doesn't resolve private names without enableDnsHostnames, nor Name tags ever", () => {
    const n = network();
    for (const name of ["ip-10-0-2-10.eu-west-2.compute.internal", `${n.db}.eu-west-2.compute.internal`, "ip-10-0-2-10"]) {
      const r = run(n.t, n.web, `nslookup ${name}`);
      expect(r.lookup).toEqual({ name, addresses: [] });
      expect(r.lines.join("\n")).toMatch(/NXDOMAIN[^]*enableDnsHostnames/);
    }
    expect(out(n.t, n.web, "ping db")).toMatch(/Name or service not known[^]*Name tag/);
    // PacketWalk doesn't claim that a real site doesn't exist.
    expect(out(n.t, n.web, "nslookup constructor")).not.toContain("NXDOMAIN");
  });

  it("traceroute shows a NAT gateway's private address, and nothing else of AWS's network", () => {
    const n = network();
    const hops = (id: string, line: string, t = n.t) => run(t, id, line).lines.flatMap((l) => /^ {1,2}\d+ {2}.*?(\d+\.\d+\.\d+\.\d+|\*)/.exec(l)?.[1] ?? []);
    const host = aws.INTERNET_HOSTS["example.com"];
    for (const how of ["traceroute", "traceroute -I", "sudo traceroute -T -p 443"]) expect(hops(n.db, `${how} example.com`), how).toEqual(["10.0.1.20", host]);
    expect(hops(n.web, "traceroute -I example.com")).toEqual([host]);
    expect(hops(n.web, "traceroute -I 10.0.2.10")).toEqual(["10.0.2.10"]);
    expect(hops(n.win, "tracert example.com")).toEqual([host]);
    // Plain traceroute reaches an instance, but the ICMP error it would answer with isn't simulated.
    expect(out(n.t, n.web, "traceroute 10.0.2.10")).toMatch(/\* \* \*[^]*port unreachable/);
    expect(run(n.t, n.web, "traceroute 10.0.2.10").test).toBeUndefined();
    // A network ACL for TCP only: the connection works, and the gateway's ICMP message is dropped.
    let t = ok(aws.createNetworkAcl(n.t, { vpcId: n.vpc.id }));
    const acl = t.networkAcls[1].id;
    t = ok(aws.addNetworkAclEntry(t, acl, "outbound", { number: 100, action: "allow", protocol: "tcp", from: 443, to: 443, cidr: ALL }));
    t = ok(aws.addNetworkAclEntry(t, acl, "inbound", { number: 100, action: "allow", protocol: "tcp", from: 1024, to: 65535, cidr: ALL }));
    t = ok(aws.associateNetworkAcl(t, n.priv.id, acl));
    expect(hops(n.db, "traceroute -T -p 443 example.com", t)).toEqual(["*", host]);
  });

  it("does nothing on a stopped instance, and shows the image's own user in its prompt", () => {
    const n = network();
    const t = ok(aws.stopInstance(n.t, n.web));
    expect(run(t, n.web, "ping 10.0.2.10")).toEqual({ lines: ["The instance is stopped. Start it to use its terminal."] });
    expect(n.t.instances.map(aws.shellPrompt)).toEqual(["[ec2-user@ip-10-0-1-10 ~]$", "PS C:\\Users\\Administrator>", "ubuntu@ip-10-0-2-10:~$"]);
  });
});

describe("the path for the map", () => {
  const tcp = (source: string, destinationIp: string, port: number) => ({ source, destinationIp, protocol: "tcp" as const, port });
  it("runs through what the request passed", () => {
    const n = network();
    const path = (q: aws.AwsWalkRequest, t = n.t) => aws.walk(t, q).path;
    expect(path(tcp(n.web, "10.0.2.10", 5432))).toEqual([n.web, n.db]);
    expect(path(tcp(n.web, "10.0.2.10", 1))).toEqual([n.web, n.db]);
    expect(path(tcp(n.db, "198.51.100.21", 443))).toEqual([n.db, n.nat, n.igw, "internet"]);
    expect(path(tcp(n.db, n.webIp, 80))).toEqual([n.db, n.nat, n.igw, n.web]);
    expect(path(tcp("internet", n.webIp, 80))).toEqual(["internet", n.igw, n.web]);
    expect(path(tcp(n.web, "10.0.1.20", 80))).toEqual([n.web, n.nat]);
    expect(path(tcp(n.web, "10.0.2.99", 80))).toEqual([n.web]);
  });
  it("ends where the request was turned away", () => {
    const n = network();
    // No route: it never left. No public address: the internet gateway drops it.
    expect(aws.walk(ok(aws.deleteRoute(n.t, n.table, ALL)), tcp(n.db, "198.51.100.21", 443)).path).toEqual([n.db]);
    const t = ok(aws.replaceRoute(n.t, n.table, ALL, n.igw));
    expect(aws.walk(t, tcp(n.db, "198.51.100.21", 443)).path).toEqual([n.db, n.igw]);
    const closed = ok(aws.deleteSecurityGroupRule(n.t, n.t.securityGroups[0].id, "inbound", n.t.securityGroups[0].inbound[0].id));
    expect(aws.walk(closed, tcp(n.web, "10.0.2.10", 5432)).path).toEqual([n.web, n.db]);
  });
  it("leaves marks for lab steps", () => {
    const n = network();
    const marks = (line: string, t = n.t) => testMarks(run(t, n.db, line).test!);
    const pair = `${n.db}:198.51.100.21`;
    expect(marks("ping example.com")).toEqual([`test:${pair}`, `pass:${pair}:icmp`, `pass-via:${n.nat}:${pair}`, `pass-via:${n.igw}:${pair}`, `egress:${n.db}:${n.natIp}`]);
    // A reply that a network ACL drops is told apart from a request.
    let t = ok(aws.createNetworkAcl(n.t, { vpcId: n.vpc.id }));
    const acl = t.networkAcls[1].id;
    t = ok(aws.associateNetworkAcl(t, n.priv.id, acl));
    expect(marks("curl https://example.com", t)).toEqual([`test:${pair}`, `fail-at:network-acl:${pair}:tcp-443`]);
    t = ok(aws.addNetworkAclEntry(t, acl, "outbound", { number: 100, action: "allow", protocol: "-1", cidr: ALL }));
    expect(marks("curl https://example.com", t)).toEqual([`test:${pair}`, `fail-at:reply-network-acl:${pair}:tcp-443`]);
  });
  it("is drawn in straight lines, in the gaps between the columns", () => {
    const at = (column: number, y: number): Spot => ({ in: "column", vpcId: "v", column, strip: 50, left: column * 100 + 10, right: column * 100 + 90, y });
    const igw: Spot = { in: "corner", vpcId: "v", strip: 50, x: 250, right: 290, bottom: 40, y: 20 };
    const net: Spot = { in: "corner", x: 250, right: 290, bottom: 5, y: 0 };
    const spots = [at(0, 100), at(1, 200), at(2, 300)];
    for (const a of spots) for (const b of [...spots, at(a.in === "column" ? a.column : 0, 400), igw]) {
      const { lines: [line] } = pathLines([a, b], (n) => n * 100, 299)!;
      line.slice(1).forEach((p, k) => {
        expect(p.x === line[k].x || p.y === line[k].y).toBe(true);
        // Down or up only in a gap, or under the gateway.
        if (p.x === line[k].x && p.y !== line[k].y) expect(p.x % 100 === 0 || p.x === 250).toBe(true);
      });
    }
    expect(pathLines([igw, net], (n) => n * 100, 299)!.lines[0].map((p) => p.x)).toEqual([290, 299, 299, 295]);
    expect(pathLines([at(0, 100)], (n) => n * 100, 299)).toMatchObject({ lines: [], end: { x: 90, y: 100 } });
    expect(pathLines([], (n) => n, 0)).toBeNull();
  });
});
