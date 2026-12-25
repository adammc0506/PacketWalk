import { describe, expect, it } from "vitest";
import { aws, parseYaml, yamlToJs } from "../../src";
import { parseHcl } from "../../src/shared/hcl";
import { survives } from "./roundTrip";

const ALL = "0.0.0.0/0";
const code = (r: aws.Result) => r.error?.code;
const last = (tr: aws.AwsTrace) => tr.steps.filter((s) => s.verdict === "fail").pop();

/** Actions one after the other; each has to be accepted. */
function network(t = aws.emptyTopology()) {
  const n = { t, go: (f: (t: aws.AwsTopology) => aws.Result): string => { const r = f(n.t); if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`); n.t = r.topology; return r.id ?? ""; } };
  return n;
}

/** VPC 10.1.0.0/16 with app-1 (10.1.1.10, TCP 443), and an office 192.168.0.0/16 with files-1 (192.168.1.20, TCP 445). Everything works, unless told otherwise. */
function office(o: { bgp?: boolean; propagate?: boolean; up?: boolean; staticRoutes?: string[]; attach?: boolean } = {}) {
  const n = network();
  const vpc = n.go((t) => aws.createVpc(t, { name: "app", cidr: "10.1.0.0/16" }));
  const subnet = n.go((t) => aws.createSubnet(t, { name: "app-a", vpcId: vpc, cidr: "10.1.1.0/24" }));
  const table = n.t.vpcs[0].mainRouteTableId;
  const group = n.t.securityGroups[0].id;
  n.go((t) => aws.addSecurityGroupRule(t, group, "inbound", { protocol: "-1", peer: { cidr: "192.168.0.0/16" } }));
  const app = n.go((t) => aws.runInstance(t, { name: "app-1", subnetId: subnet, privateIp: "10.1.1.10", listening: [{ protocol: "tcp", port: 443 }] }));
  const vgw = n.go((t) => aws.createVpnGateway(t, { name: "vgw" }));
  if (o.attach !== false) n.go((t) => aws.attachVpnGateway(t, vgw, vpc));
  const cgw = n.go((t) => aws.createCustomerGateway(t, { name: "office", ipAddress: "198.51.100.77", siteCidrs: ["192.168.0.0/16"] }));
  const host = n.go((t) => aws.addSiteHost(t, cgw, { name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }));
  const vpn = n.go((t) => aws.createVpnConnection(t, { name: "to-office", customerGatewayId: cgw, vpnGatewayId: vgw, ...(o.bgp ? {} : { staticRoutesOnly: true, staticRoutes: o.staticRoutes ?? ["192.168.0.0/16"] }) }));
  if (o.up !== false) n.go((t) => aws.setTunnels(t, vpn, [true, true]));
  if (o.propagate !== false && o.attach !== false) n.go((t) => aws.setVgwRoutePropagation(t, table, vgw, true));
  return { n, vpc, subnet, table, group, app, vgw, cgw, host, vpn,
    out: (port = 445, ip = "192.168.1.20", source = app) => aws.walk(n.t, { source, destinationIp: ip, protocol: "tcp", port }),
    inn: (port = 443, ip = "10.1.1.10") => aws.walk(n.t, { source: host, destinationIp: ip, protocol: "tcp", port }) };
}

// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CreateCustomerGateway.html and https://docs.aws.amazon.com/vpn/latest/s2svpn/cgw-options.html
describe("customer gateways", () => {
  const make = (more: Partial<aws.CustomerGatewayInput> = {}) => aws.createCustomerGateway(aws.emptyTopology(), { ipAddress: "198.51.100.77", ...more });
  it("has 65000 as its default ASN, and takes any but the reserved one", () => {
    expect((make() as { topology: aws.AwsTopology }).topology.customerGateways[0].bgpAsn).toBe(65000);
    expect(make({ bgpAsn: 4294967294 }).error).toBeUndefined();
    for (const bgpAsn of [0, 7224, 4294967295, 1.5]) expect(code(make({ bgpAsn })), String(bgpAsn)).toBe("InvalidParameterValue");
  });
  it("needs an internet-routable address", () => {
    for (const ipAddress of ["10.0.0.1", "192.168.1.1", "100.64.0.1", "169.254.1.1", "nonsense", "1.2.3.400"]) expect(code(make({ ipAddress })), ipAddress).toBe("InvalidParameterValue");
  });
  it("gives back the same one for an identical request, and another one for another device name", () => {
    const n = network();
    const a = n.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.77" }));
    expect(n.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.77", name: "again" }))).toBe(a);
    expect(n.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.77", deviceName: "second" }))).not.toBe(a);
    expect(n.t.customerGateways).toHaveLength(2);
  });
  it("can't go while a connection uses it", () => {
    const { n, cgw, vpn } = office();
    expect(code(aws.deleteCustomerGateway(n.t, cgw))).toBe("DependencyViolation");
    n.go((t) => aws.deleteVpnConnection(t, vpn));
    n.go((t) => aws.deleteCustomerGateway(t, cgw));
    expect(n.t.customerGateways).toEqual([]);
  });
  it("checks the simulated network behind it", () => {
    const { n, cgw } = office();
    expect(code(aws.setSiteCidrs(n.t, cgw, ["10.9.0.0/16"]))).toBe("InvalidParameterValue");
    expect(code(aws.setSiteCidrs(n.t, cgw, ["192.168.0.0/16", "192.168.1.0/24"]))).toBe("InvalidParameterValue");
    expect(code(aws.addSiteHost(n.t, cgw, { name: "x", ip: "10.0.0.1" }))).toBe("InvalidParameterValue");
    expect(code(aws.addSiteHost(n.t, cgw, { name: "x", ip: "192.168.1.20" }))).toBe("InvalidParameterValue");
  });
});

// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_AttachVpnGateway.html and API_CreateVpnGateway.html
describe("virtual private gateways", () => {
  it("has ASN 64512 unless given another private one", () => {
    const n = network();
    n.go((t) => aws.createVpnGateway(t));
    expect(n.t.vpnGateways[0].amazonSideAsn).toBe(64512);
    for (const asn of [65534, 4200000000, 4294967294]) expect(aws.createVpnGateway(n.t, { amazonSideAsn: asn }).error, String(asn)).toBeUndefined();
    for (const asn of [64511, 65535, 4199999999, 4294967295]) expect(code(aws.createVpnGateway(n.t, { amazonSideAsn: asn })), String(asn)).toBe("InvalidParameterValue");
  });
  it("has one VPC at a time, and a VPC has one gateway", () => {
    const { n, vgw, vpc } = office();
    const other = n.go((t) => aws.createVpc(t, { cidr: "10.2.0.0/16" }));
    expect(code(aws.attachVpnGateway(n.t, vgw, other))).toBe("VpnGatewayAttachmentLimitExceeded");
    const second = n.go((t) => aws.createVpnGateway(t));
    expect(code(aws.attachVpnGateway(n.t, second, vpc))).toBe("InvalidParameterValue");
    n.go((t) => aws.attachVpnGateway(t, second, other));
  });
  it("is detached before it's deleted: its routes become blackholes, and propagation ends", () => {
    const { n, vgw, vpn, table } = office();
    n.go((t) => aws.createRoute(t, table, { destination: "172.16.0.0/12", gatewayId: vgw }));
    expect(code(aws.deleteVpnGateway(n.t, vgw))).toBe("DependencyViolation");
    n.go((t) => aws.detachVpnGateway(t, vgw));
    expect(code(aws.detachVpnGateway(n.t, vgw))).toBe("InvalidVpnGatewayAttachment.NotFound");
    const rt = n.t.routeTables.find((r) => r.id === table)!;
    expect(aws.routesOf(n.t, rt).map((r) => [r.destination, aws.routeState(n.t, rt, r)])).toEqual([["10.1.0.0/16", "active"], ["172.16.0.0/12", "blackhole"]]);
    expect(code(aws.deleteVpnGateway(n.t, vgw))).toBe("DependencyViolation");
    n.go((t) => aws.deleteVpnConnection(t, vpn));
    n.go((t) => aws.deleteVpnGateway(t, vgw));
  });
  it("outlives its VPC", () => {
    const { n, vpc, app } = office();
    n.go((t) => aws.terminateInstance(t, app));
    n.go((t) => aws.deleteVpc(t, vpc));
    expect(n.t.vpnGateways[0].vpcId).toBeUndefined();
    expect(n.t.vpnConnections).toHaveLength(1);
    expect(aws.validate(n.t)).toEqual([]);
  });
});

// https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html, VPNTunnels.html and tunnel-configure.html
describe("connections", () => {
  it("has two tunnels, each with its own public address and /30, down until the device is configured", () => {
    const { n, vpn } = office({ up: false });
    const { tunnels } = n.t.vpnConnections[0];
    expect(new Set(tunnels.map((x) => x.outsideIp)).size).toBe(2);
    expect(new Set(tunnels.map((x) => x.insideCidr)).size).toBe(2);
    for (const x of tunnels) { expect(x.insideCidr).toMatch(/^169\.254\.\d+\.\d+\/30$/); expect(aws.RESERVED_INSIDE_CIDRS).not.toContain(x.insideCidr); expect(x.up).toBe(false); }
    expect(aws.connectionUp(n.t.vpnConnections.find((c) => c.id === vpn)!)).toBe(false);
    // No later address of the account is one of theirs.
    const eip = n.go((t) => aws.allocateAddress(t, {}));
    expect(tunnels.map((x) => x.outsideIp)).not.toContain(n.t.elasticIps.find((e) => e.id === eip)!.publicIp);
    expect(aws.validate(n.t)).toEqual([]);
  });
  it("refuses static routes with BGP, one ASN on both sides, and the same pair twice", () => {
    const { n, vgw, cgw, vpn } = office({ bgp: true });
    expect(code(aws.setVpnStaticRoutes(n.t, vpn, ["192.168.0.0/16"]))).toBe("InvalidVpnConnection.InvalidType");
    expect(code(aws.createVpnConnection(n.t, { customerGatewayId: cgw, vpnGatewayId: vgw }))).toBe("InvalidOption.Conflict");
    const same = n.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.78", bgpAsn: 64512 }));
    expect(code(aws.createVpnConnection(n.t, { customerGatewayId: same, vpnGatewayId: vgw }))).toBe("InvalidParameterValue");
    expect(code(aws.createVpnConnection(n.t, { customerGatewayId: same, vpnGatewayId: vgw, staticRoutes: ["10.0.0.0/8"] }))).toBe("InvalidParameterValue");
    expect(aws.createVpnConnection(n.t, { customerGatewayId: same, vpnGatewayId: vgw, staticRoutesOnly: true }).error).toBeUndefined();
  });
  it("stops at 10 connections per gateway and 100 static routes", () => {
    const { n, vgw, vpn } = office();
    for (let i = 1; i < 10; i++) { const c = n.go((t) => aws.createCustomerGateway(t, { ipAddress: `198.51.100.${100 + i}` })); n.go((t) => aws.createVpnConnection(t, { customerGatewayId: c, vpnGatewayId: vgw, staticRoutesOnly: true })); }
    const c = n.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.200" }));
    expect(code(aws.createVpnConnection(n.t, { customerGatewayId: c, vpnGatewayId: vgw }))).toBe("VpnConnectionLimitExceeded");
    const many = Array.from({ length: 101 }, (_, i) => `172.16.${i}.0/24`);
    expect(aws.setVpnStaticRoutes(n.t, vpn, many.slice(1)).error).toBeUndefined();
    expect(code(aws.setVpnStaticRoutes(n.t, vpn, many))).toBe("InvalidParameterValue");
  });
});

// https://docs.aws.amazon.com/vpn/latest/s2svpn/vpn-route-priority.html and https://docs.aws.amazon.com/vpc/latest/userguide/route-tables-priority.html
describe("route propagation", () => {
  const routes = (o: ReturnType<typeof office>) => aws.routesOf(o.n.t, o.n.t.routeTables.find((r) => r.id === o.table)!);
  it("puts static and BGP routes in the table, only while the connection is up", () => {
    for (const bgp of [false, true]) {
      const o = office({ bgp });
      expect(routes(o)).toContainEqual({ destination: "192.168.0.0/16", target: { type: "vpn-gateway", id: o.vgw }, propagated: true });
      o.n.go((t) => aws.setTunnels(t, o.vpn, [false, true]));
      expect(routes(o)).toHaveLength(2);
      o.n.go((t) => aws.setTunnels(t, o.vpn, [false, false]));
      expect(routes(o)).toHaveLength(1);
    }
  });
  it("loses to a static route for the same block, as in the guide's example", () => {
    const o = office({ staticRoutes: ["172.31.0.0/24"] });
    const igw = o.n.go((t) => aws.createInternetGateway(t));
    o.n.go((t) => aws.attachInternetGateway(t, igw, o.vpc));
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "172.31.0.0/24", gatewayId: igw }));
    expect(routes(o).filter((r) => r.destination === "172.31.0.0/24")).toHaveLength(2);
    expect(aws.matchRoute(routes(o), "172.31.0.9")?.target).toEqual({ type: "internet-gateway", id: igw });
    expect(aws.validate(o.n.t)).toEqual([]);
    // The one that was added can go, the propagated one can't.
    o.n.go((t) => aws.deleteRoute(t, o.table, "172.31.0.0/24"));
    expect(code(aws.deleteRoute(o.n.t, o.table, "172.31.0.0/24"))).toBe("InvalidParameterValue");
  });
  it("wins with a more specific block, but never against the local route", () => {
    const o = office({ staticRoutes: ["192.168.0.0/16", "10.1.1.0/24"] });
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "192.0.0.0/8", gatewayId: o.vgw }));
    expect(aws.matchRoute(routes(o), "192.168.1.20")?.propagated).toBe(true);
    expect(aws.matchRoute(routes(o), "10.1.1.10")?.target.type).toBe("local");
  });
  it("needs the gateway in the table's VPC, and can't be in a gateway route table", () => {
    const { n, vgw, table, vpc } = office({ propagate: false });
    const other = n.go((t) => aws.createVpc(t, { cidr: "10.2.0.0/16" }));
    expect(code(aws.setVgwRoutePropagation(n.t, n.t.vpcs.find((v) => v.id === other)!.mainRouteTableId, vgw, true))).toBe("InvalidParameterValue");
    const igw = n.go((t) => aws.createInternetGateway(t));
    n.go((t) => aws.attachInternetGateway(t, igw, vpc));
    const edge = n.go((t) => aws.createRouteTable(t, { vpcId: vpc }));
    n.go((t) => aws.setVgwRoutePropagation(t, edge, vgw, true));
    expect(code(aws.associateGatewayRouteTable(n.t, igw, edge))).toBe("InvalidParameterValue");
    n.go((t) => aws.setVgwRoutePropagation(t, edge, vgw, false));
    n.go((t) => aws.associateGatewayRouteTable(t, igw, edge));
    expect(code(aws.setVgwRoutePropagation(n.t, edge, vgw, true))).toBe("InvalidParameterValue");
    // A route inside the VPC can't go to it either: "The target must be a NAT gateway, network interface, or Gateway Load Balancer endpoint".
    expect(code(aws.createRoute(n.t, table, { destination: "10.1.1.0/24", gatewayId: vgw }))).toBe("InvalidParameterValue");
  });
  it("prefers a static connection over a BGP one for the same block, and one that's up over both", () => {
    const o = office({ bgp: true });
    const second = o.n.go((t) => aws.createCustomerGateway(t, { ipAddress: "198.51.100.88", siteCidrs: ["192.168.0.0/16"] }));
    const fixed = o.n.go((t) => aws.createVpnConnection(t, { customerGatewayId: second, vpnGatewayId: o.vgw, staticRoutesOnly: true, staticRoutes: ["192.168.0.0/16"] }));
    const best = () => aws.matchVpnRoute(aws.vpnGatewayRoutes(o.n.t, o.vgw), "192.168.1.20")!.connection.id;
    expect(best()).toBe(o.vpn);
    o.n.go((t) => aws.setTunnels(t, fixed, [true, false]));
    expect(best()).toBe(fixed);
    expect(routes(o).filter((r) => r.propagated)).toHaveLength(1);
  });
});

describe("the packet walk over a VPN connection", () => {
  it("works both ways, with static routes and with BGP, on one tunnel", () => {
    for (const bgp of [false, true]) {
      const o = office({ bgp });
      expect(o.out().summary).toBe("TCP 445 on files-1 (192.168.1.20) answers.");
      expect(o.out().path).toEqual([o.app, o.vgw, o.cgw, o.host]);
      expect(o.out().onPremises).toEqual({ hostId: o.host, sourceIp: "10.1.1.10" });
      expect(o.inn().ok).toBe(true);
      expect(o.inn().delivered).toEqual({ instanceId: o.app, sourceIp: "192.168.1.20" });
      expect(o.inn().path).toEqual([o.host, o.cgw, o.vgw, o.app]);
      o.n.go((t) => aws.setTunnels(t, o.vpn, [false, true]));
      expect(o.out().steps.some((s) => s.detail.includes("tunnel 2"))).toBe(true);
      expect(o.out().ok && o.inn().ok).toBe(true);
    }
  });
  it("says what's refused and what isn't there", () => {
    const o = office();
    expect(o.out(80).symptom).toBe("refused");
    expect(o.inn(80).symptom).toBe("refused");
    expect(o.out(445, "192.168.9.9").summary).toBe("Nothing answers at 192.168.9.9.");
    expect(o.inn(443, "10.1.1.99").ok).toBe(false);
    expect(aws.walk(o.n.t, { source: o.app, destinationIp: "192.168.1.20", protocol: "icmp" }).ok).toBe(true);
  });
  it("breaks without a route in the VPC, both ways", () => {
    const o = office({ propagate: false });
    expect(last(o.out())).toMatchObject({ kind: "route-table", code: "NO_ROUTE_TO_DESTINATION" });
    expect(last(o.inn())).toMatchObject({ kind: "route-table", reply: true });
    // By hand instead: "If you do not enable route propagation, you must manually enter the static routes".
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "192.168.0.0/16", gatewayId: o.vgw }));
    expect(o.out().ok && o.inn().ok).toBe(true);
  });
  it("needs the block in the connection's static routes too: a route in the VPC isn't enough", () => {
    const o = office({ staticRoutes: ["192.168.50.0/24"], propagate: false });
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "192.168.0.0/16", gatewayId: o.vgw }));
    expect(last(o.out())).toMatchObject({ kind: "vpn-gateway", id: o.vgw });
    expect(last(o.inn())).toMatchObject({ kind: "vpn-gateway", reply: true });
  });
  it("needs a tunnel that's up", () => {
    const o = office({ up: false, propagate: false });
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "192.168.0.0/16", gatewayId: o.vgw }));
    expect(last(o.out())).toMatchObject({ kind: "vpn-connection", code: "BAD_STATE_VPN" });
    expect(last(o.inn())).toMatchObject({ kind: "vpn-connection", code: "BAD_STATE_VPN" });
  });
  it("needs the device to send the VPC's block into the tunnel, with static routing", () => {
    const o = office();
    o.n.go((t) => aws.setDeviceRoutes(t, o.vpn, []));
    expect(last(o.out())).toMatchObject({ kind: "customer-gateway", reply: true });
    expect(last(o.inn())).toMatchObject({ kind: "customer-gateway", code: "NO_ROUTE_TO_DESTINATION" });
  });
  it("checks security groups on the way in, and network ACLs both ways", () => {
    const o = office();
    const acl = o.n.t.networkAcls[0].id;
    const rule = o.n.t.securityGroups[0].inbound.find((r) => "cidr" in r.peer)!.id;
    const closed = aws.deleteSecurityGroupRule(o.n.t, o.group, "inbound", rule) as { topology: aws.AwsTopology };
    expect(last(aws.walk(closed.topology, { source: o.host, destinationIp: "10.1.1.10", protocol: "tcp", port: 443 }))).toMatchObject({ kind: "security-group" });
    o.n.go((t) => aws.addNetworkAclEntry(t, acl, "outbound", { number: 50, protocol: "tcp", from: 1024, to: 65535, cidr: "192.168.0.0/16", action: "deny" }));
    expect(o.out().ok).toBe(true);
    expect(last(o.inn())).toMatchObject({ kind: "network-acl", reply: true });
    o.n.go((t) => aws.addNetworkAclEntry(t, acl, "inbound", { number: 50, protocol: "tcp", from: 1024, to: 65535, cidr: "192.168.0.0/16", action: "deny" }));
    expect(last(o.out())).toMatchObject({ kind: "network-acl", reply: true });
  });
  it("lets nobody through to the DNS server, the internet or a peer VPC, nor a peer VPC through to the office", () => {
    const o = office();
    const { n } = o;
    const other = n.go((t) => aws.createVpc(t, { name: "b", cidr: "10.2.0.0/16" }));
    const s = n.go((t) => aws.createSubnet(t, { vpcId: other, cidr: "10.2.1.0/24" }));
    const b = n.go((t) => aws.runInstance(t, { name: "b-1", subnetId: s, privateIp: "10.2.1.10" }));
    const pcx = n.go((t) => aws.createPeeringConnection(t, { vpcId: o.vpc, peerVpcId: other }));
    n.go((t) => aws.acceptPeeringConnection(t, pcx));
    n.go((t) => aws.createRoute(t, n.t.vpcs[1].mainRouteTableId, { destination: "192.168.0.0/16", vpcPeeringConnectionId: pcx }));
    n.go((t) => aws.setDeviceRoutes(t, o.vpn, [ALL]));
    for (const ip of ["10.1.0.2", "10.2.1.10", "8.8.8.8"]) expect(last(o.inn(53, ip)), ip).toMatchObject({ kind: "vpn-gateway", code: "VGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS" });
    expect(last(o.out(445, "192.168.1.20", b))).toMatchObject({ kind: "vpc-peering-connection", code: "PCX_REQUIRES_ADDRESS_IN_VPC_CIDR" });
  });
  it("turns away what a transit gateway brings from another VPC", () => {
    const o = office();
    const { n } = o;
    const other = n.go((t) => aws.createVpc(t, { name: "b", cidr: "10.2.0.0/16" }));
    const s = n.go((t) => aws.createSubnet(t, { vpcId: other, cidr: "10.2.1.0/24" }));
    const b = n.go((t) => aws.runInstance(t, { name: "b-1", subnetId: s }));
    const link = n.go((t) => aws.createSubnet(t, { vpcId: o.vpc, cidr: "10.1.9.0/28" }));
    const tgw = n.go((t) => aws.createTransitGateway(t, {}));
    const here = n.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: o.vpc, subnetIds: [link] }));
    n.go((t) => aws.createVpcAttachment(t, { transitGatewayId: tgw, vpcId: other, subnetIds: [s] }));
    n.go((t) => aws.createTgwRoute(t, n.t.transitGatewayRouteTables[0].id, { destination: "192.168.0.0/16", attachmentId: here }));
    n.go((t) => aws.createRoute(t, n.t.vpcs[1].mainRouteTableId, { destination: "192.168.0.0/16", transitGatewayId: tgw }));
    expect(last(o.out(445, "192.168.1.20", b))).toMatchObject({ kind: "vpn-gateway", code: "VGW_PRIVATE_IP_ASSOCIATION_FOR_EGRESS" });
  });
  it("shows a private NAT gateway's own address to the office", () => {
    const o = office({ propagate: false });
    const { n } = o;
    const natSubnet = n.go((t) => aws.createSubnet(t, { vpcId: o.vpc, cidr: "10.1.2.0/24" }));
    const nat = n.go((t) => aws.createNatGateway(t, { subnetId: natSubnet, connectivityType: "private" }));
    const table = n.go((t) => aws.createRouteTable(t, { vpcId: o.vpc }));
    n.go((t) => aws.associateRouteTable(t, natSubnet, table));
    n.go((t) => aws.setVgwRoutePropagation(t, table, o.vgw, true));
    n.go((t) => aws.createRoute(t, o.table, { destination: "192.168.0.0/16", natGatewayId: nat }));
    const trace = o.out();
    expect(trace.ok, trace.summary).toBe(true);
    expect(trace.onPremises!.sourceIp).toBe((n.t.natGateways[0] as aws.ZonalNatGateway).privateIp);
  });
  it("keeps two sites with the same block apart", () => {
    const o = office();
    const { n } = o;
    const second = n.go((t) => aws.createCustomerGateway(t, { name: "twin", ipAddress: "198.51.100.88", siteCidrs: ["192.168.0.0/16"] }));
    const host = n.go((t) => aws.addSiteHost(t, second, { name: "twin-1", ip: "192.168.1.21" }));
    const vpn = n.go((t) => aws.createVpnConnection(t, { customerGatewayId: second, vpnGatewayId: o.vgw, staticRoutesOnly: true, staticRoutes: ["192.168.0.0/16"] }));
    n.go((t) => aws.setTunnels(t, vpn, [true, true]));
    const trace = aws.walk(n.t, { source: host, destinationIp: "10.1.1.10", protocol: "tcp", port: 443 });
    expect(last(trace)).toMatchObject({ kind: "vpn-gateway", reply: true });
    expect(aws.validate(n.t)).toEqual([]);
  });
  it("isn't analyzed by Reachability Analyzer, which says so", () => {
    const o = office();
    const a = aws.analyzeReachability(o.n.t, { source: o.app, destination: "192.168.1.20", protocol: "tcp", port: 445 });
    expect(a.status).toBe("not-simulated");
    expect(a.summary).toContain("virtual private gateway");
  });
  it("is there for an instance's terminal", () => {
    const o = office();
    const i = o.n.t.instances[0];
    expect(aws.exampleCommands(o.n.t, i)).toContain("nc -zv 192.168.1.20 445");
    expect(aws.runAwsCommand(o.n.t, i.id, "nc -zv 192.168.1.20 445").lines.join("\n")).toContain("succeeded");
  });
});

// https://docs.aws.amazon.com/vpn/latest/s2svpn/VPN_CloudHub.html: "This enables your sites to communicate with each other"
describe("two sites on one virtual private gateway", () => {
  const branch = (o: ReturnType<typeof office>, up = true) => {
    const cgw = o.n.go((t) => aws.createCustomerGateway(t, { name: "branch", ipAddress: "198.51.100.88", bgpAsn: 65001, siteCidrs: ["172.20.0.0/16"] }));
    o.n.go((t) => aws.addSiteHost(t, cgw, { name: "pc-1", ip: "172.20.1.20", listening: [{ protocol: "tcp", port: 443 }] }));
    const vpn = o.n.go((t) => aws.createVpnConnection(t, { name: "to-branch", customerGatewayId: cgw, vpnGatewayId: o.vgw }));
    if (up) o.n.go((t) => aws.setTunnels(t, vpn, [true, true]));
  };
  it("says that traffic between them isn't simulated, not that it's impossible", () => {
    const o = office({ bgp: true });
    branch(o);
    const tr = o.inn(443, "172.20.1.20");
    expect(last(tr)).toMatchObject({ kind: "vpn-gateway", code: "not-simulated" });
    expect(last(tr)?.detail).toContain("CloudHub");
    expect(o.inn().ok).toBe(true);
    expect(o.out(443, "172.20.1.20").ok).toBe(true);
  });
  it("says so with a static route on the device too", () => {
    const o = office();
    branch(o);
    o.n.go((t) => aws.setDeviceRoutes(t, o.vpn, ["10.1.0.0/16", "172.20.0.0/16"]));
    expect(last(o.inn(443, "172.20.1.20"))?.code).toBe("not-simulated");
    expect(last(o.inn(443, "172.21.1.20"))?.code).toBe("NO_ROUTE_TO_DESTINATION");
  });
  it("has nothing to do with a site whose tunnels are down", () => {
    const o = office({ bgp: true });
    branch(o, false);
    expect(last(o.inn(443, "172.20.1.20"))).toMatchObject({ kind: "customer-gateway", code: "NO_ROUTE_TO_DESTINATION" });
  });
});

describe("saves and exports", () => {
  it("fills in what a save from before 6.1 lacks", () => {
    const { customerGateways: _c, vpnGateways: _g, vpnConnections: _v, ...old } = aws.emptyTopology();
    expect(aws.normaliseTopology(old)).toEqual(aws.emptyTopology());
  });
  it("finds what the actions would never have made", () => {
    const o = office();
    const broken = structuredClone(o.n.t);
    broken.vpnConnections[0].tunnels[0].insideCidr = "169.254.0.0/30";
    broken.routeTables[0].propagatingVgwIds = ["vgw-gone"];
    expect(aws.validate(broken).map((e) => e.code)).toEqual(["InvalidParameterValue", "InvalidVpnGatewayID.NotFound"]);
  });
  it("writes a CloudFormation template that waits for the attachment", () => {
    const o = office();
    o.n.go((t) => aws.createRoute(t, o.table, { destination: "172.16.0.0/12", gatewayId: o.vgw }));
    const { Resources: r } = yamlToJs(parseYaml(aws.toCloudFormation(o.n.t))) as { Resources: Record<string, { Type: string; DependsOn?: string; Properties: Record<string, unknown> }> };
    survives(o.n.t);
    const of = (type: string) => Object.entries(r).filter(([, x]) => x.Type === `AWS::EC2::${type}`);
    const [[vgw]] = of("VPNGateway");
    const [attachment] = of("VPCGatewayAttachment").find(([, x]) => "VpnGatewayId" in x.Properties)!;
    expect(of("CustomerGateway")[0][1].Properties).toMatchObject({ Type: "ipsec.1", IpAddress: "198.51.100.77", BgpAsn: "65000" });
    expect(of("VPNConnection")[0][1].Properties).toMatchObject({ StaticRoutesOnly: "true", VpnGatewayId: { Ref: vgw } });
    expect(of("VPNConnectionRoute")[0][1].Properties).toMatchObject({ DestinationCidrBlock: "192.168.0.0/16" });
    expect(of("VPNGatewayRoutePropagation")[0][1]).toMatchObject({ DependsOn: attachment, Properties: { VpnGatewayId: { Ref: vgw } } });
    expect(of("Route")[0][1]).toMatchObject({ DependsOn: attachment, Properties: { GatewayId: { Ref: vgw }, DestinationCidrBlock: "172.16.0.0/12" } });
  });
  it("writes Terraform, with propagation on the main table and on another one", () => {
    const o = office();
    const table = o.n.go((t) => aws.createRouteTable(t, { vpcId: o.vpc, name: "private" }));
    o.n.go((t) => aws.setVgwRoutePropagation(t, table, o.vgw, true));
    const text = aws.toTerraform(o.n.t);
    expect(() => parseHcl(text)).not.toThrow();
    for (const s of ['resource "aws_customer_gateway" "office"', 'resource "aws_vpn_gateway" "vgw"', 'resource "aws_vpn_connection" "to_office"', 'resource "aws_vpn_connection_route"', 'resource "aws_vpn_gateway_route_propagation" "private"']) expect(text).toContain(s);
    expect(text).toMatch(/propagating_vgws\s+= \[aws_vpn_gateway\.vgw\.id\]/);
  });
});
