import { describe, expect, it } from "vitest";
import { advertisedRoutes, connectionStatus, lookupRoute, parseBicep, parseQuickBuild, parseTerraform, runCommand, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology } from "../src/index";
// The web app's real lab templates.
import { vpnLab, vpnTemplate } from "../../../apps/web/src/azure/templates";

const issues = (t: Topology, sev: "error" | "warning") => validate(t).filter((i) => i.severity === sev).map((i) => `${i.resource}: ${i.message}`);
const ping = (t: Topology, ip: string) => walk(t, { sourceVmId: "vm-branch01", destinationIp: ip, protocol: "Icmp" });
const branchRoute = (t: Topology) => lookupRoute(t, "snet-branch-servers", "10.1.1.4");
const spokeRoute = (t: Topology) => lookupRoute(t, "snet-spoke1-app", "192.168.1.4");
const transit = (t: Topology) => { for (const p of t.peerings) { if (p.localVnetId === "vnet-hub") p.allowGatewayTransit = true; else p.useRemoteGateways = true; } };

describe("lab: the branch office can't reach the spoke", () => {
  it("starts valid: the tunnel is up and the hub answers, the spoke doesn't", () => {
    const t = vpnLab();
    expect(issues(t, "error")).toEqual([]);
    for (const c of t.vpnConnections!) expect(connectionStatus(t, c).state).toBe("Connected");
    const hub = ping(t, "10.0.1.4");
    expect(hub.ok).toBe(true);
    expect(hub.hops).toEqual(expect.arrayContaining(["vgw-branch", "vgw-hub"]));
    expect(ping(t, "10.1.1.4").ok).toBe(false);
    expect(branchRoute(t)?.nextHopType).toBe("None");
    expect(branchRoute(t)?.prefix).toBe("10.0.0.0/8");
    expect(runCommand(t, "vm-branch01", "ping 10.1.1.4").trace?.ok).toBe(false);
  });

  it("adding the spoke to lgw-azure alone isn't enough: the spoke has no way back", () => {
    const t = vpnLab();
    t.localNetworkGateways![1].addressPrefixes.push("10.1.0.0/16");
    expect(issues(t, "error")).toEqual([]);
    expect(branchRoute(t)?.nextHopType).toBe("VirtualNetworkGateway");
    expect(spokeRoute(t)?.nextHopType).toBe("None");
    expect(ping(t, "10.1.1.4").ok).toBe(false);
  });

  it("gateway transit alone gives the spoke the route, but the branch still doesn't send to it", () => {
    const t = vpnLab();
    transit(t);
    expect(issues(t, "error")).toEqual([]);
    expect(spokeRoute(t)?.nextHopType).toBe("VirtualNetworkGateway");
    expect(branchRoute(t)?.nextHopType).toBe("None");
    expect(ping(t, "10.1.1.4").ok).toBe(false);
  });

  it("both fixes: the ping goes through both gateways", () => {
    const t = vpnLab();
    transit(t);
    t.localNetworkGateways![1].addressPrefixes.push("10.1.0.0/16");
    const tr = ping(t, "10.1.1.4");
    expect(tr.ok).toBe(true);
    expect(tr.hops).toEqual(expect.arrayContaining(["vgw-branch", "vgw-hub"]));
    expect(walk(t, { sourceVmId: "vm-spoke1", destinationIp: "192.168.1.4", protocol: "Tcp", port: 22 }).ok).toBe(true);
  });

  it("the gallery template uses BGP: the branch learns the spoke without a static prefix", () => {
    const t = vpnTemplate();
    expect(issues(t, "error")).toEqual([]);
    for (const c of t.vpnConnections!) expect(connectionStatus(t, c).bgp).toMatchObject({ state: "Connected" });
    expect(advertisedRoutes(t, t.vpnGateways![0]).map((r) => r.prefix)).toEqual(expect.arrayContaining(["10.0.0.0/16", "10.1.0.0/16"]));
    expect(branchRoute(t)?.nextHopType).toBe("VirtualNetworkGateway");
    expect(ping(t, "10.1.1.4").ok).toBe(true);
  });

  it("the gallery template round-trips through Bicep, Terraform and quick-build", () => {
    const t = vpnTemplate();
    for (const res of [parseBicep(toBicep(t)), parseTerraform(toTerraform(t)), parseQuickBuild(toQuickBuild(t))]) {
      expect(res.errors).toEqual([]);
      expect(issues(res.topology, "error")).toEqual([]);
      const b = res.topology.vms.find((v) => v.name === "branch01")!;
      expect(walk(res.topology, { sourceVmId: b.id, destinationIp: "10.1.1.4", protocol: "Icmp" }).ok).toBe(true);
    }
  });
});
