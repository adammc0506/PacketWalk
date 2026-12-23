import { describe, expect, it } from "vitest";
import { advertisedRoutes, lookupRoute, routeExchange, routeServerAdvertised, validate, vpnLearnedRoutes, walk, type Topology } from "../src/index";
import { b2bNet } from "./fixtures";

const ping = (t: Topology, from: string, to: string) => walk(t, { sourceVmId: from, destinationIp: to, protocol: "Icmp" });
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const hub = (t: Topology) => t.vpnGateways!.find((g) => g.id === "vgw-hub")!;
const branch = (t: Topology) => t.vpnGateways!.find((g) => g.id === "vgw-branch")!;
const rs = (t: Topology) => t.routeServers![0];
const b2b = (t: Topology) => { rs(t).branchToBranch = true; return t; };

describe("Route Server branch-to-branch with a VPN gateway", () => {
  it("the fixture is valid (a branch LNG may name the Azure gateway's 65515)", () => {
    expect(errors(b2bNet())).toEqual([]);
  });

  it("exchanges nothing by default: the branch never hears of the NVA's prefix", () => {
    const t = b2bNet();
    expect(routeExchange(t, rs(t))).toMatchObject({ active: false });
    expect(routeExchange(t, rs(t)).reason).toMatch(/Branch-to-branch is disabled/);
    expect(advertisedRoutes(t, hub(t)).map((r) => r.prefix)).not.toContain("10.200.0.0/16");
    expect(lookupRoute(t, "br-app", "10.200.1.4")?.nextHopType).toBe("None");
    expect(routeServerAdvertised(t, rs(t)).map((r) => r.prefix)).toEqual(["10.0.0.0/16"]);
    expect(ping(t, "branch01", "10.200.1.4").ok).toBe(false);
  });

  it("with branch-to-branch the gateway re-advertises NVA routes and the branch can reach the site via nva01", () => {
    const t = b2b(b2bNet());
    expect(routeExchange(t, rs(t)).active).toBe(true);
    const ad = advertisedRoutes(t, hub(t)).find((r) => r.prefix === "10.200.0.0/16");
    expect(ad).toMatchObject({ asPath: [65515, 65001], fromRouteServer: "nva01" });
    expect(vpnLearnedRoutes(t, branch(t)).find((r) => r.prefix === "10.200.0.0/16")).toMatchObject({ asPath: [65515, 65001] });
    expect(vpnLearnedRoutes(t, branch(t)).find((r) => r.prefix === "10.200.0.0/16")?.rejected).toBeUndefined();
    expect(lookupRoute(t, "br-app", "10.200.1.4")?.nextHopType).toBe("VirtualNetworkGateway");
    const tr = ping(t, "branch01", "10.200.1.4");
    expect(tr.ok, tr.summary).toBe(true);
    expect(tr.hops).toContain("nva");
  });

  it("with branch-to-branch the NVA hears the branch's routes behind 65515", () => {
    const t = b2b(b2bNet());
    expect(routeServerAdvertised(t, rs(t)).find((r) => r.prefix === "192.168.0.0/16")).toMatchObject({ asPath: [65515, 65020] });
    expect(routeServerAdvertised(t, rs(t)).map((r) => r.prefix)).not.toContain("192.168.255.30/32");
  });

  it("the branch doesn't send the NVA route back over the connection it came from", () => {
    const t = b2b(b2bNet());
    expect(vpnLearnedRoutes(t, hub(t)).find((r) => r.prefix === "10.200.0.0/16")).toBeUndefined();
  });

  it("needs an active-active gateway with ASN 65515", () => {
    const t = b2b(b2bNet());
    hub(t).activeActive = undefined; hub(t).publicIps = ["203.0.113.220"];
    expect(routeExchange(t, rs(t)).reason).toMatch(/active-active/);
    expect(warnings(t).some((w) => /doesn't meet Route Server's requirements/.test(w))).toBe(true);
    const u = b2b(b2bNet());
    hub(u).asn = 65010;
    expect(routeExchange(u, rs(u)).reason).toMatch(/ASN set to 65515/);
    expect(advertisedRoutes(u, hub(u)).map((r) => r.prefix)).not.toContain("10.200.0.0/16");
  });

  it("doesn't re-advertise a default route or VNet overlaps from the NVA", () => {
    const t = b2b(b2bNet());
    t.vms.find((v) => v.id === "nva")!.bgp!.networks.push({ prefix: "0.0.0.0/0" }, { prefix: "10.0.5.0/24" });
    const pfx = advertisedRoutes(t, hub(t)).map((r) => r.prefix);
    expect(pfx).not.toContain("0.0.0.0/0");
    expect(pfx).not.toContain("10.0.5.0/24");
  });
});
