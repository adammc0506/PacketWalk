import { describe, expect, it } from "vitest";
import { connectionStatus, lookupRoute, parseBicep, parseQuickBuild, parseTerraform, routeExchange, runCommand, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology } from "../src/index";
// The web app's real lab templates.
import { branchToBranchLab, branchToBranchTemplate } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const ping = (t: Topology) => walk(t, { sourceVmId: "vm-branch01", destinationIp: "10.200.1.4", protocol: "Icmp" });
const branchRoute = (t: Topology) => lookupRoute(t, "snet-branch-servers", "10.200.1.4");
const bgp = (t: Topology) => connectionStatus(t, t.vpnConnections![1]).bgp?.state;

describe("lab: the branch can't reach the SD-WAN site", () => {
  it("starts valid, BGP up, but the branch has no route to the site", () => {
    const t = branchToBranchLab();
    expect(errors(t)).toEqual([]);
    expect(bgp(t)).toBe("Connected");
    expect(branchRoute(t)).toMatchObject({ prefix: "10.0.0.0/8", nextHopType: "None" });
    expect(ping(t).ok).toBe(false);
    expect(runCommand(t, "vm-branch01", "ping 10.200.1.4").trace?.ok).toBe(false);
  });

  it("branch-to-branch alone isn't enough: vgw-hub is active-standby", () => {
    const t = branchToBranchLab();
    t.routeServers![0].branchToBranch = true;
    expect(routeExchange(t, t.routeServers![0]).reason).toMatch(/active-active/);
    expect(branchRoute(t)?.nextHopType).toBe("None");
  });

  it("active-active moves vgw-hub's BGP address, so lgw-azure must follow", () => {
    const t = branchToBranchLab();
    t.routeServers![0].branchToBranch = true;
    Object.assign(t.vpnGateways![0], { activeActive: true, publicIps: ["203.0.113.220", "203.0.113.222"] });
    expect(errors(t)).toEqual([]);
    expect(routeExchange(t, t.routeServers![0]).active).toBe(true);
    expect(bgp(t)).toBe("NotConnected");
    expect(branchRoute(t)?.nextHopType).toBe("None");
  });

  it("the finished template: the branch learns 10.200.0.0/16 and pings site01 through nva01", () => {
    const t = branchToBranchTemplate();
    expect(errors(t)).toEqual([]);
    expect(bgp(t)).toBe("Connected");
    expect(branchRoute(t)?.nextHopType).toBe("VirtualNetworkGateway");
    const tr = ping(t);
    expect(tr.ok, tr.summary).toBe(true);
    expect(tr.hops).toEqual(expect.arrayContaining(["vgw-branch", "vgw-hub", "vm-nva01"]));
  });

  it("round-trips through Bicep, Terraform and quick-build (BGP routers are guest config: only quick-build keeps them)", () => {
    const t = branchToBranchTemplate();
    for (const back of [parseBicep(toBicep(t)), parseTerraform(toTerraform(t)), parseQuickBuild(toQuickBuild(t))]) {
      expect(back.errors).toEqual([]);
      expect(errors(back.topology)).toEqual([]);
      expect(back.topology.routeServers![0].branchToBranch).toBe(true);
      expect(back.topology.vpnGateways!.find((g) => g.name === "vgw-hub")?.activeActive).toBe(true);
    }
    const qb = parseQuickBuild(toQuickBuild(t)).topology;
    const b = qb.vms.find((v) => v.name === "branch01")!;
    expect(walk(qb, { sourceVmId: b.id, destinationIp: "10.200.1.4", protocol: "Icmp" }).ok).toBe(true);
  });
});
