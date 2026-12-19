import { describe, expect, it } from "vitest";
import { asnProblem, effectiveRoutes, lookupRoute, outboundMethod, peerStatuses, programmedRoutes, requiredActions, routeServerAdvertised, routeServerIps, validate, walk, type Topology } from "../src/index";
import { rsNet } from "./fixtures";

const ping = (t: Topology, from = "vm1", to = "10.2.1.4") => walk(t, { sourceVmId: from, destinationIp: to, protocol: "Icmp" });
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const rs = (t: Topology) => t.routeServers![0];
const bgp = (t: Topology, subnet: string) => effectiveRoutes(t, subnet).filter((r) => r.source === "VirtualNetworkGateway");

describe("Azure Route Server", () => {
  it("the fixture is valid", () => {
    expect(errors(rsNet())).toEqual([]);
  });

  it("has two BGP peer IPs, the subnet's first usable addresses", () => {
    const t = rsNet();
    expect(routeServerIps(t, rs(t))).toEqual(["10.0.1.4", "10.0.1.5"]);
  });

  it("establishes both sessions and learns the NVA's routes", () => {
    const t = rsNet();
    const [p] = peerStatuses(t, rs(t));
    expect(p.sessions.map((s) => s.state)).toEqual(["Established", "Established"]);
    expect(p.routes.map((r) => `${r.prefix} ${r.nextHop} ${r.asPath.join(" ")}`)).toEqual(["10.1.0.0/16 10.0.2.4 65001", "10.2.0.0/16 10.0.2.4 65001"]);
  });

  it("advertises its own and remote-gateway spokes' address spaces to the NVA", () => {
    const t = rsNet();
    expect(routeServerAdvertised(t, rs(t)).map((r) => r.prefix)).toEqual(["10.0.0.0/16", "10.1.0.0/16", "10.2.0.0/16"]);
  });

  it("programs BGP routes into spokes using the remote Route Server", () => {
    const t = rsNet();
    const r = bgp(t, "s1-app").find((x) => x.prefix === "10.2.0.0/16")!;
    expect(r).toMatchObject({ nextHopType: "VirtualNetworkGateway", nextHopIp: "10.0.2.4", state: "Active" });
    // Spoke 1's own range from the NVA loses to the VNet system route.
    expect(bgp(t, "s1-app").find((x) => x.prefix === "10.1.0.0/16")!.state).toBe("Invalid");
  });

  it("spoke to spoke goes through the NVA with no route tables", () => {
    const tr = ping(rsNet());
    expect(tr.ok).toBe(true);
    expect(tr.hops).toContain("nva");
    expect(tr.steps.some((s) => s.detail.includes("BGP route from rs-hub"))).toBe(true);
  });

  it("without 'use remote gateway' the spoke learns nothing", () => {
    const t = rsNet();
    t.peerings.find((p) => p.id === "spoke1-hub")!.useRemoteGateways = false;
    expect(bgp(t, "s1-app")).toEqual([]);
    expect(ping(t).ok).toBe(false);
    expect(routeServerAdvertised(t, rs(t)).map((r) => r.prefix)).not.toContain("10.1.0.0/16");
  });

  it("without gateway transit on the hub side the spoke learns nothing, and validation says why", () => {
    const t = rsNet();
    t.peerings.find((p) => p.id === "hub-spoke1")!.allowGatewayTransit = false;
    expect(bgp(t, "s1-app")).toEqual([]);
    expect(errors(t).some((m) => m.includes("must allow gateway transit"))).toBe(true);
  });

  it("a route table with BGP propagation off keeps the routes out", () => {
    const t = rsNet();
    t.routeTables.push({ id: "rt", name: "rt-spoke1", routes: [], disableBgpRoutePropagation: true });
    t.vnets[1].subnets[0].routeTableId = "rt";
    expect(bgp(t, "s1-app")).toEqual([]);
  });

  it("an ASN mismatch keeps the session down", () => {
    const t = rsNet();
    rs(t).peers[0].peerAsn = 65002;
    const [p] = peerStatuses(t, rs(t));
    expect(p.up).toBe(false);
    expect(p.sessions[0].reason).toContain("remote AS mismatch");
    expect(bgp(t, "s1-app")).toEqual([]);
  });

  it("a neighbor with the wrong remote-as or a missing neighbor", () => {
    const t = rsNet();
    t.vms[0].bgp!.neighbors = [{ ip: "10.0.1.4", remoteAsn: 65515 }];
    const [p] = peerStatuses(t, rs(t));
    expect(p.sessions.map((s) => s.state)).toEqual(["Established", "Connecting"]);
    expect(p.up).toBe(true);
    t.vms[0].bgp!.neighbors = [{ ip: "10.0.1.4", remoteAsn: 65000 }];
    expect(peerStatuses(t, rs(t))[0].sessions[0].reason).toContain("65515");
  });

  it("rejects routes with 65515 or 0 in the AS path", () => {
    const t = rsNet();
    t.vms[0].bgp!.networks = [{ prefix: "10.2.0.0/16", asPath: [65515] }, { prefix: "172.16.0.0/16", asPath: [0] }];
    const routes = peerStatuses(t, rs(t))[0].routes;
    expect(routes.every((r) => r.rejected)).toBe(true);
    expect(programmedRoutes(t, rs(t))).toEqual([]);
  });

  it("ECMP across equal AS paths, shortest AS path otherwise", () => {
    const t = rsNet();
    t.vms.push({ ...t.vms[0], id: "nva2", name: "nva02", privateIp: "10.0.2.5" });
    rs(t).peers.push({ name: "nva02", peerIp: "10.0.2.5", peerAsn: 65001 });
    expect(bgp(t, "s1-app").filter((r) => r.prefix === "10.2.0.0/16").map((r) => r.nextHopIp)).toEqual(["10.0.2.4", "10.0.2.5"]);
    expect(lookupRoute(t, "s1-app", "10.2.1.4")).toMatchObject({ nextHopIp: "10.0.2.4", ecmp: 2 });
    t.vms[0].bgp = { ...t.vms[0].bgp!, networks: [{ prefix: "10.1.0.0/16" }, { prefix: "10.2.0.0/16", asPath: [65001, 65001] }] };
    expect(lookupRoute(t, "s1-app", "10.2.1.4")?.nextHopIp).toBe("10.0.2.5");
  });

  it("VNet system routes beat more specific BGP routes; UDRs beat BGP on the same prefix", () => {
    const t = rsNet();
    t.vms[0].bgp!.networks.push({ prefix: "10.0.2.0/25" });
    expect(lookupRoute(t, "s1-app", "10.0.2.10")?.nextHopType).toBe("VNetPeering");
    t.routeTables.push({ id: "rt", name: "rt-spoke1", routes: [{ name: "x", prefix: "10.2.0.0/16", nextHopType: "None" }] });
    t.vnets[1].subnets[0].routeTableId = "rt";
    expect(lookupRoute(t, "s1-app", "10.2.1.4")?.source).toBe("User");
    expect(bgp(t, "s1-app").find((r) => r.prefix === "10.2.0.0/16")!.state).toBe("Invalid");
  });

  it("a BGP default route removes the None ranges and sends internet traffic to the NVA", () => {
    const t = rsNet();
    t.vms[0].bgp!.networks.push({ prefix: "0.0.0.0/0" });
    const routes = effectiveRoutes(t, "s1-app");
    expect(routes.filter((r) => r.nextHopType === "None").every((r) => r.state === "Invalid")).toBe(true);
    expect(routes.find((r) => r.nextHopType === "Internet")!.state).toBe("Invalid");
    expect(outboundMethod(t, "s1-app").text).toContain("10.0.2.4");
    // ...including the NVA's own subnet, which loops (Learn troubleshoot-route-server).
    expect(warnings(t).some((m) => m.includes("loops back to itself"))).toBe(true);
  });

  it("a UDR on the NVA subnet that sends the Route Server range elsewhere breaks BGP", () => {
    const t = rsNet();
    t.routeTables.push({ id: "rt", name: "rt-nva", routes: [{ name: "all", prefix: "10.0.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.50" }] });
    t.vnets[0].subnets[1].routeTableId = "rt";
    const [p] = peerStatuses(t, rs(t));
    expect(p.up).toBe(false);
    expect(p.sessions[0].reason).toContain("VirtualNetwork");
  });

  it("an NSG that blocks TCP 179 both ways breaks BGP", () => {
    const t = rsNet();
    t.nsgs.push({ id: "nsg", name: "nsg-nva", rules: [
      { name: "no-bgp-in", priority: 100, direction: "Inbound", access: "Deny", protocol: "Tcp", source: "*", destination: "*", destinationPorts: "179" },
      { name: "no-bgp-out", priority: 100, direction: "Outbound", access: "Deny", protocol: "Tcp", source: "*", destination: "*", destinationPorts: "179" },
    ] });
    t.vms[0].nicNsgId = "nsg";
    expect(peerStatuses(t, rs(t))[0].sessions[0].reason).toContain("TCP 179");
  });

  it("NVA without IP forwarding gets a warning and drops the traffic", () => {
    const t = rsNet();
    t.vms[0].ipForwarding = false;
    expect(warnings(t).some((m) => m.includes("IP forwarding is off"))).toBe(true);
    expect(ping(t).ok).toBe(false);
  });

  it("validates the subnet, NSG/UDR on it, ASNs and peerings", () => {
    let t = rsNet();
    t.vnets[0].subnets[0].prefix = "10.0.1.0/27";
    expect(errors(t).some((m) => m.includes("/26"))).toBe(true);
    t = rsNet();
    t.nsgs.push({ id: "n", name: "n", rules: [] });
    t.vnets[0].subnets[0].nsgId = "n";
    expect(errors(t).some((m) => m.includes("network security group association"))).toBe(true);
    t = rsNet();
    rs(t).peers[0].peerAsn = 65515;
    expect(errors(t).some((m) => m.includes("reserved by Azure"))).toBe(true);
    expect(asnProblem(64500)).toContain("IANA");
    expect(asnProblem(4200000000)).toContain("16-bit");
    t = rsNet();
    t.peerings.find((p) => p.id === "hub-spoke1")!.useRemoteGateways = true;
    t.peerings.find((p) => p.id === "spoke1-hub")!.allowGatewayTransit = true;
    expect(errors(t).some((m) => m.includes("gateway transit needs") || m.includes("Gateway transit needs"))).toBe(true);
    t = rsNet();
    t.routeServers!.push({ ...rs(t), id: "rs2", name: "rs-two", publicIp: "203.0.113.201" });
    expect(errors(t).some((m) => m.includes("only one Route Server"))).toBe(true);
  });

  it("creating one needs the virtualHubs write and a subnet join", () => {
    const t = rsNet();
    const before = { ...t, routeServers: [] };
    const acts = requiredActions(before, t).map((a) => a.action);
    expect(acts).toContain("Microsoft.Network/virtualHubs/write");
    expect(acts).toContain("Microsoft.Network/virtualNetworks/subnets/join/action");
  });
});
