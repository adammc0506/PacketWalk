import { describe, expect, it } from "vitest";
import { connectionStatus, effectiveRoutes, lookupRoute, requiredActions, tunnelRoutes, validate, vpnGatewayBgpIps, vpnLearnedRoutes, walk, advertisedRoutes, type Topology } from "../src/index";
import { vpnNet } from "./fixtures";

const ping = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: from, destinationIp: to, protocol: "Icmp" });
const ssh = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: from, destinationIp: to, protocol: "Tcp", port: 22 });
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const gwRoutes = (t: Topology, subnet: string) => effectiveRoutes(t, subnet).filter((r) => r.gatewayId).map((r) => `${r.prefix} ${r.nextHopType} ${r.nextHopIp}`);
const conn = (t: Topology, id: string) => connectionStatus(t, t.vpnConnections!.find((c) => c.id === id)!);
const withBgp = (t: Topology) => {
  t.vpnGateways![0].enableBgp = true; t.vpnGateways![0].asn = 65010;
  t.vpnGateways![1].enableBgp = true; t.vpnGateways![1].asn = 65020;
  t.localNetworkGateways![0].bgp = { asn: 65020, peerIp: "192.168.255.30" };
  t.localNetworkGateways![1].bgp = { asn: 65010, peerIp: "10.0.255.30" };
  t.vpnConnections!.forEach((c) => { c.enableBgp = true; });
  return t;
};

describe("VPN gateway site-to-site", () => {
  it("the fixture is valid and both connections are up", () => {
    const t = vpnNet();
    expect(errors(t)).toEqual([]);
    expect(conn(t, "cn-hub").state).toBe("Connected");
    expect(conn(t, "cn-onprem").state).toBe("Connected");
  });

  it("uses the last usable GatewaySubnet address as the BGP IP (two for active-active)", () => {
    const t = vpnNet();
    expect(vpnGatewayBgpIps(t, t.vpnGateways![0])).toEqual(["10.0.255.30"]);
    t.vpnGateways![0].activeActive = true;
    expect(vpnGatewayBgpIps(t, t.vpnGateways![0])).toEqual(["10.0.255.4", "10.0.255.5"]);
  });

  it("adds the local network gateway's prefixes to every subnet, and to spokes over gateway transit", () => {
    const t = vpnNet();
    expect(gwRoutes(t, "hub-app")).toEqual(["192.168.0.0/16 VirtualNetworkGateway 203.0.113.220"]);
    expect(gwRoutes(t, "s1-app")).toEqual(["192.168.0.0/16 VirtualNetworkGateway 203.0.113.220"]);
    expect(gwRoutes(t, "op-srv")).toEqual(["10.0.0.0/16 VirtualNetworkGateway 203.0.113.221", "10.1.0.0/16 VirtualNetworkGateway 203.0.113.221"]);
  });

  it("carries traffic both ways through the tunnel, including to the spoke", () => {
    const t = vpnNet();
    const a = ping(t, "hub01", "192.168.1.4");
    expect(a.ok).toBe(true);
    expect(a.hops).toEqual(["vgw-hub", "vgw-onprem"]);
    expect(a.steps.some((s) => s.kind === "vpn" && s.detail.includes("cn-hub-to-onprem"))).toBe(true);
    expect(ping(t, "vm1", "192.168.1.4").ok).toBe(true);
    expect(ssh(t, "srv01", "10.1.1.4").ok).toBe(true);
  });

  it("a shared key mismatch keeps the tunnel down and removes the routes", () => {
    const t = vpnNet();
    t.vpnConnections![1].sharedKey = "Different1";
    expect(conn(t, "cn-hub").state).toBe("NotConnected");
    expect(conn(t, "cn-hub").reason).toMatch(/shared key/);
    expect(gwRoutes(t, "hub-app")).toEqual([]);
    const r = ping(t, "hub01", "192.168.1.4");
    expect(r.ok).toBe(false);
    expect(warnings(t).some((w) => w.includes("Not connected"))).toBe(true);
  });

  it("no device at the local network gateway's IP means not connected", () => {
    const t = vpnNet();
    t.localNetworkGateways![0].gatewayIp = "198.51.100.50";
    expect(conn(t, "cn-hub").reason).toMatch(/No VPN device answers/);
  });

  it("without the spoke's prefix on-premises can't reach the spoke; BGP fixes that", () => {
    const t = vpnNet();
    t.localNetworkGateways![1].addressPrefixes = ["10.0.0.0/16"];
    expect(ssh(t, "srv01", "10.1.1.4").ok).toBe(false);
    withBgp(t);
    expect(errors(t)).toEqual([]);
    expect(conn(t, "cn-onprem").bgp?.state).toBe("Connected");
    const learned = vpnLearnedRoutes(t, t.vpnGateways![1]).filter((r) => !r.rejected).map((r) => `${r.prefix} ${r.asPath.join(" ")}`);
    expect(learned).toContain("10.1.0.0/16 65010");
    expect(ssh(t, "srv01", "10.1.1.4").ok).toBe(true);
    expect(tunnelRoutes(t, t.vpnGateways![1]).find((r) => r.prefix === "10.1.0.0/16")?.source).toBe("BGP");
  });

  it("advertises VNet prefixes, connected local network gateway prefixes, never the learned default route", () => {
    const t = withBgp(vpnNet());
    t.localNetworkGateways![1].addressPrefixes = ["10.0.0.0/16", "10.1.0.0/16", "0.0.0.0/0"];
    const ads = advertisedRoutes(t, t.vpnGateways![1]).map((r) => r.prefix);
    expect(ads).toContain("192.168.0.0/16");
    expect(ads).toContain("0.0.0.0/0"); // a static prefix of its own local network gateway
    expect(advertisedRoutes(t, t.vpnGateways![0], "cn-hub").map((r) => r.prefix)).not.toContain("0.0.0.0/0");
  });

  it("rejects routes identical to its own VNet prefixes and BGP sessions with the same ASN", () => {
    const t = withBgp(vpnNet());
    const hubLearned = vpnLearnedRoutes(t, t.vpnGateways![0]);
    expect(hubLearned.find((r) => r.prefix === "10.0.0.0/16")?.rejected).toBeTruthy();
    t.vpnGateways![1].asn = 65010;
    t.localNetworkGateways![0].bgp!.asn = 65010;
    expect(conn(t, "cn-hub").bgp?.reason).toMatch(/different ASNs/);
  });

  it("route propagation off on a route table removes gateway routes", () => {
    const t = vpnNet();
    t.routeTables.push({ id: "rt", name: "rt-spoke", routes: [], disableBgpRoutePropagation: true });
    t.vnets[1].subnets[0].routeTableId = "rt";
    expect(gwRoutes(t, "s1-app")).toEqual([]);
    expect(ping(t, "vm1", "192.168.1.4").ok).toBe(false);
  });

  it("a UDR to the virtual network gateway works with a VPN gateway and drops without one", () => {
    const t = vpnNet();
    t.routeTables.push({ id: "rt", name: "rt-app", routes: [{ name: "to-onprem", prefix: "192.168.1.0/24", nextHopType: "VirtualNetworkGateway" }] });
    t.vnets[0].subnets[1].routeTableId = "rt";
    expect(lookupRoute(t, "hub-app", "192.168.1.4")?.source).toBe("User");
    expect(ping(t, "hub01", "192.168.1.4").ok).toBe(true);
    t.vpnGateways = [t.vpnGateways![1]];
    const r = ping(t, "hub01", "192.168.1.4");
    expect(r.ok).toBe(false);
    expect(r.summary).toMatch(/no VPN gateway/i);
  });

  it("validates gateway subnet size, SKU features, overlaps and gateway transit", () => {
    let t = vpnNet();
    t.vnets[0].subnets[0].prefix = "10.0.255.0/28";
    expect(errors(t).some((e) => e.includes("/27 or larger"))).toBe(true);
    t = vpnNet();
    t.vpnGateways![0].sku = "Basic"; t.vpnGateways![0].enableBgp = true;
    expect(errors(t).some((e) => e.includes("doesn't support BGP"))).toBe(true);
    t = vpnNet();
    t.localNetworkGateways![0].addressPrefixes = ["10.1.0.0/16"];
    expect(errors(t).some((e) => e.includes("overlapping"))).toBe(true);
    t = vpnNet();
    t.vpnGateways![0].activeActive = true;
    expect(errors(t).some((e) => e.includes("two public IP"))).toBe(true);
    t = vpnNet();
    t.vpnConnections![0].sharedKey = "bad-key";
    expect(errors(t).some((e) => e.includes("hyphen"))).toBe(true);
    t = vpnNet();
    t.vpnGateways!.push({ id: "vgw-s1", name: "vgw-spoke1", vnetId: "spoke1", sku: "VpnGw1AZ", publicIps: ["203.0.113.222"] });
    t.vnets[1].subnets.push({ id: "s1-gw", name: "GatewaySubnet", prefix: "10.1.255.0/27" });
    expect(errors(t).some((e) => e.includes("has its own VPN gateway"))).toBe(true);
    t = vpnNet();
    t.vpnGateways![0].sku = "VpnGw1";
    expect(warnings(t).some((w) => w.includes("slated for migration"))).toBe(true);
  });

  it("creating a gateway needs virtualNetworkGateways/write and the GatewaySubnet join", () => {
    const before = vpnNet();
    const after = vpnNet();
    after.vpnGateways!.push({ id: "x", name: "vgw-x", vnetId: "spoke1", sku: "VpnGw1AZ", publicIps: ["203.0.113.230"] });
    after.vnets[1].subnets.push({ id: "s1-gw", name: "GatewaySubnet", prefix: "10.1.255.0/27" });
    const acts = requiredActions(before, after).map((a) => a.action);
    expect(acts).toContain("Microsoft.Network/virtualNetworkGateways/write");
    expect(acts).toContain("Microsoft.Network/virtualNetworks/subnets/join/action");
  });
});
