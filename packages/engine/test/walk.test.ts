import { describe, expect, it } from "vitest";
import { assignIps, effectiveRoutes, lookupRoute, walk, type Topology } from "../src/index";
import { hubAndSpoke, peer, withSpokeRouting } from "./fixtures";

describe("IP allocation", () => {
  it("gives dynamic VMs .4 onwards in each subnet", () => {
    const t = hubAndSpoke();
    expect(t.vms.map((v) => v.privateIp)).toEqual(["10.0.1.4", "10.1.1.4", "10.2.1.4"]);
  });
});

describe("effective routes", () => {
  it("includes VNet, peering, internet and private-range None routes", () => {
    const routes = effectiveRoutes(hubAndSpoke(), "s1-app");
    expect(routes.find((r) => r.prefix === "10.1.0.0/16")?.nextHopType).toBe("VnetLocal");
    expect(routes.find((r) => r.prefix === "10.0.0.0/16")?.nextHopType).toBe("VNetPeering");
    expect(routes.find((r) => r.prefix === "10.2.0.0/16")).toBeUndefined(); // peering is not transitive
    expect(routes.find((r) => r.prefix === "0.0.0.0/0")?.nextHopType).toBe("Internet");
  });

  it("a user route on the same prefix makes the system route Invalid and wins", () => {
    const t = hubAndSpoke();
    t.routeTables.push({ id: "rt", name: "rt-egress", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
    t.vnets[1].subnets[0].routeTableId = "rt";
    const routes = effectiveRoutes(t, "s1-app");
    expect(routes.find((r) => r.prefix === "0.0.0.0/0" && r.source === "Default")?.state).toBe("Invalid");
    expect(lookupRoute(t, "s1-app", "8.8.8.8")?.nextHopType).toBe("VirtualAppliance");
  });

  it("longest prefix wins", () => {
    const t = withSpokeRouting(hubAndSpoke());
    expect(lookupRoute(t, "s1-app", "10.2.1.4")?.prefix).toBe("10.2.0.0/16"); // beats 10.0.0.0/8 None
  });
});

describe("packet walk", () => {
  it("spoke reaches the hub over peering", () => {
    const r = walk(hubAndSpoke(), { sourceVmId: "web", destinationIp: "10.0.1.4", protocol: "Icmp" });
    expect(r.ok).toBe(true);
    expect(r.steps.some((s) => s.kind === "peering")).toBe(true);
  });

  it("spoke-to-spoke fails without UDRs: peering is not transitive", () => {
    const r = walk(hubAndSpoke(), { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Icmp" });
    expect(r.ok).toBe(false);
    expect(r.symptom).toBe("timeout");
    expect(r.summary).toContain("None");
  });

  it("spoke-to-spoke works through the hub NVA with UDRs and forwarded traffic allowed", () => {
    const t = withSpokeRouting(hubAndSpoke());
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(r.ok).toBe(true);
    expect(r.hops).toEqual(["nva"]);
  });

  it("fails if the receiving peering doesn't allow forwarded traffic", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.peerings = [...peer("hub", "spoke1", { allowForwardedTraffic: true }), ...peer("hub", "spoke2")];
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("forwarded traffic");
  });

  it("the reply also needs forwarded traffic allowed on the original sender's peering", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.peerings = [...peer("hub", "spoke1"), ...peer("hub", "spoke2", { allowForwardedTraffic: true })];
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Icmp" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("reply blocked");
    expect(r.summary).toContain("vnet-spoke1");
  });

  it("fails if the NVA has IP forwarding off", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.vms[0].ipForwarding = false;
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Icmp" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("IP forwarding off");
  });

  it("closed port is refused, not timed out", () => {
    const t = withSpokeRouting(hubAndSpoke());
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 22 });
    expect(r.ok).toBe(false);
    expect(r.symptom).toBe("refused");
  });

  it("an inbound NSG deny times out and names the rule", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.nsgs.push({ id: "nsg", name: "nsg-app2", rules: [{ name: "deny-443", priority: 100, direction: "Inbound", access: "Deny", protocol: "Tcp", source: "*", destination: "*", destinationPorts: "443" }] });
    t.vnets[2].subnets[0].nsgId = "nsg";
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(r.ok).toBe(false);
    expect(r.symptom).toBe("timeout");
    expect(r.summary).toContain("deny-443");
  });

  it("default NSG rules allow peered VNets but deny other inbound", () => {
    const t = hubAndSpoke();
    t.nsgs.push({ id: "nsg", name: "nsg-hub", rules: [] });
    t.vnets[0].subnets[0].nsgId = "nsg";
    expect(walk(t, { sourceVmId: "web", destinationIp: "10.0.1.4", protocol: "Icmp" }).ok).toBe(true);
  });

  it("VirtualNetwork tag includes UDR prefixes, so default rules allow spoke-to-spoke via the NVA", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.nsgs.push({ id: "nsg", name: "nsg-app2", rules: [] });
    t.vnets[2].subnets[0].nsgId = "nsg";
    // Spoke 1 isn't peered with spoke 2, but rt-spoke2 has a 10.1.0.0/16 route, so AllowVnetInBound matches.
    expect(walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Icmp" }).ok).toBe(true);
    // Without that route, traffic from spoke 1 is not VirtualNetwork and DenyAllInBound applies.
    t.routeTables[1].routes = [];
    expect(walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Icmp" }).summary).toContain("DenyAllInBound");
  });

  it("detects asymmetric routing through a stateful appliance", () => {
    const t: Topology = assignIps({
      vnets: [{ id: "v", name: "vnet", addressSpaces: ["10.0.0.0/16"], subnets: [
        { id: "a", name: "snet-a", prefix: "10.0.1.0/24", routeTableId: "rt" },
        { id: "b", name: "snet-b", prefix: "10.0.2.0/24" },
        { id: "n", name: "snet-nva", prefix: "10.0.3.0/24" },
      ] }],
      peerings: [],
      nsgs: [],
      routeTables: [{ id: "rt", name: "rt-a", routes: [{ name: "to-b", prefix: "10.0.2.0/24", nextHopType: "VirtualAppliance", nextHopIp: "10.0.3.4" }] }],
      vms: [
        { id: "vma", name: "vm-a", subnetId: "a" },
        { id: "vmb", name: "vm-b", subnetId: "b" },
        { id: "nva", name: "nva01", subnetId: "n", ipForwarding: true },
      ],
    });
    const r = walk(t, { sourceVmId: "vma", destinationIp: "10.0.2.4", protocol: "Icmp" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("Asymmetric");
  });

  it("private subnets have no outbound internet by default", () => {
    const t = hubAndSpoke();
    expect(walk(t, { sourceVmId: "web", destinationIp: "8.8.8.8", protocol: "Icmp" }).ok).toBe(false);
    t.vnets[1].subnets[0].defaultOutboundAccess = true;
    expect(walk(t, { sourceVmId: "web", destinationIp: "8.8.8.8", protocol: "Icmp" }).ok).toBe(true);
  });

  it("route with next hop None drops traffic", () => {
    const t = hubAndSpoke();
    t.routeTables.push({ id: "rt", name: "rt-block", routes: [{ name: "blackhole", prefix: "10.0.1.0/24", nextHopType: "None" }] });
    t.vnets[1].subnets[0].routeTableId = "rt";
    const r = walk(t, { sourceVmId: "web", destinationIp: "10.0.1.4", protocol: "Icmp" });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("None");
  });
});
