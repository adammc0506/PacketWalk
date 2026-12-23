import { describe, expect, it } from "vitest";
import { circuitEdge, edgeRoutes, effectiveRoutes, erConnectionStatus, lookupRoute, peeringAddresses, requiredActions, validate, walk, toBicep, toQuickBuild, type Topology } from "../src/index";
import { erNet, vpnNet } from "./fixtures";

const ping = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: from, destinationIp: to, protocol: "Icmp" });
const ssh = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: from, destinationIp: to, protocol: "Tcp", port: 22 });
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const erRoutes = (t: Topology, subnet: string) => effectiveRoutes(t, subnet).filter((r) => r.expressRoute).map((r) => `${r.prefix} ${r.nextHopType} ${r.nextHopIp}`);

describe("ExpressRoute private peering", () => {
  it("is valid and brings both BGP sessions up", () => {
    const t = erNet();
    expect(errors(t)).toEqual([]);
    expect(warnings(t)).toEqual([]);
    const c = t.erCircuits![0];
    expect(peeringAddresses(c)).toEqual([
      { link: "Primary", customer: "172.16.0.1", microsoft: "172.16.0.2" },
      { link: "Secondary", customer: "172.16.0.5", microsoft: "172.16.0.6" },
    ]);
    const e = circuitEdge(t, c);
    expect(e.vm?.name).toBe("ce01");
    expect(e.sessions.map((s) => s.state)).toEqual(["Established", "Established"]);
    expect(erConnectionStatus(t, t.erConnections![0]).state).toBe("Connected");
  });

  it("puts on-premises routes in the hub and the transit spoke, and VNet prefixes on the edge", () => {
    const t = erNet();
    expect(erRoutes(t, "hub-app")).toEqual(["192.168.0.0/16 VirtualNetworkGateway 172.16.0.2"]);
    expect(erRoutes(t, "s1-app")).toEqual(["192.168.0.0/16 VirtualNetworkGateway 172.16.0.2"]);
    // The 192.168.0.0/16 None system route loses to the gateway route on the same prefix.
    expect(lookupRoute(t, "hub-app", "192.168.1.4")?.expressRoute).toBe(true);
    expect(edgeRoutes(t, t.erCircuits![0]).map((r) => r.prefix)).toEqual(["10.0.0.0/16", "10.1.0.0/16"]);
  });

  it("walks Azure to on-premises and back through the gateway and the edge router", () => {
    const t = erNet();
    const a = ssh(t, "hub01", "192.168.1.4");
    expect(a.ok).toBe(true);
    expect(a.hops).toEqual(["ergw-hub", "ce01"]);
    expect(a.steps.some((s) => s.kind === "expressroute")).toBe(true);
    const b = ssh(t, "srv01", "10.1.1.4");
    expect(b.ok).toBe(true);
    expect(b.hops).toEqual(["ce01", "ergw-hub"]);
    expect(ping(t, "ce01", "10.0.1.4").ok).toBe(true);
    expect(ping(t, "hub01", "192.168.0.4").ok).toBe(true);
  });

  it("does nothing until the provider provisions the circuit", () => {
    const t = erNet();
    t.erCircuits![0].providerState = "NotProvisioned";
    expect(circuitEdge(t, t.erCircuits![0]).reason).toMatch(/hasn't provisioned/);
    expect(erRoutes(t, "hub-app")).toEqual([]);
    expect(errors(t).join(" ")).toMatch(/only after the provider has provisioned/);
    const r = ssh(t, "hub01", "192.168.1.4");
    expect(r.ok).toBe(false);
    expect(r.summary).toMatch(/None/);
  });

  it("keeps a session down on a remote AS mismatch and warns about a single session", () => {
    const t = erNet();
    t.erCircuits![0].privatePeering!.peerAsn = 65030;
    expect(circuitEdge(t, t.erCircuits![0]).sessions[0].reason).toMatch(/remote AS mismatch/);
    expect(erRoutes(t, "hub-app")).toEqual([]);
    const u = erNet();
    u.vms.find((v) => v.id === "ce01")!.bgp!.neighbors.pop();
    expect(circuitEdge(u, u.erCircuits![0]).up).toBe(true);
    expect(warnings(u).join(" ")).toMatch(/both BGP sessions/);
  });

  it("refuses a user-defined route to an ExpressRoute gateway", () => {
    const t = erNet();
    t.routeTables.push({ id: "rt-hub", name: "rt-hub", routes: [{ name: "to-gw", prefix: "172.20.0.0/16", nextHopType: "VirtualNetworkGateway" }] });
    t.vnets[0].subnets[1].routeTableId = "rt-hub";
    t.vms.push({ id: "x", name: "x", subnetId: "op-srv", privateIp: "192.168.1.9" });
    const r = ping(t, "hub01", "172.20.1.1");
    expect(r.ok).toBe(false);
    expect(r.summary).toMatch(/can't send traffic to an ExpressRoute gateway/);
  });

  it("validates peering subnets, the gateway subnet and the edge router", () => {
    const t = erNet();
    t.erCircuits![0].privatePeering!.primaryPrefix = "10.0.200.0/30";
    t.erCircuits![0].privatePeering!.secondaryPrefix = "172.16.0.4/29";
    t.erCircuits![0].privatePeering!.peerAsn = 65515;
    const e = errors(t).join(" ");
    expect(e).toMatch(/overlaps vnet-hub/);
    expect(e).toMatch(/must be a \/30/);
    expect(e).toMatch(/65,515 to 65,520/);
    const u = erNet();
    u.vms.find((v) => v.id === "ce01")!.ipForwarding = false;
    expect(warnings(u).join(" ")).toMatch(/IP forwarding is off/);
    expect(ssh(u, "hub01", "192.168.1.4").summary).toMatch(/IP forwarding off/);
  });

  it("prefers ExpressRoute over a VPN route for the same prefix, and needs /27 to coexist", () => {
    const t = vpnNet();
    const er = erNet();
    // vnet-onprem keeps its VPN gateway; add the edge router subnet and the ExpressRoute side.
    t.vnets[2].subnets.push({ id: "op-edge", name: "snet-edge", prefix: "192.168.0.0/24" });
    t.vms.push(er.vms.find((v) => v.id === "ce01")!);
    t.erCircuits = er.erCircuits; t.erGateways = er.erGateways; t.erConnections = er.erConnections;
    expect(errors(t)).toEqual([]);
    const r = lookupRoute(t, "hub-app", "192.168.1.4");
    expect(r?.expressRoute).toBe(true);
    t.vnets[0].subnets[0].prefix = "10.0.255.0/28";
    expect(errors(t).join(" ")).toMatch(/must be \/27 or larger/);
  });

  it("needs write on the circuit and a GatewaySubnet join for the gateway, and isn't exported yet", () => {
    const t = erNet();
    const before: Topology = { ...t, erCircuits: [], erGateways: [], erConnections: [] };
    const acts = requiredActions(before, t).map((a) => a.action);
    expect(acts).toContain("Microsoft.Network/expressRouteCircuits/write");
    expect(acts).toContain("Microsoft.Network/virtualNetworkGateways/write");
    expect(acts).toContain("Microsoft.Network/connections/write");
    expect(acts).toContain("Microsoft.Network/virtualNetworks/subnets/join/action");
    expect(toBicep(t)).toMatch(/Not exported yet: ExpressRoute circuit\(s\) er-london/);
    expect(toQuickBuild(t)).toMatch(/1 ExpressRoute circuit/);
  });
});
