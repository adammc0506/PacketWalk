import { describe, expect, it } from "vitest";
import { lookupRoute, parseBicep, peerStatuses, programmedRoutes, runCommand, toBicep, toQuickBuild, parseQuickBuild, validate, walk, type Topology } from "../src/index";
// The web app's real lab templates.
import { routeServerLab, routeServerTemplate } from "../../../apps/web/src/azure/templates";

const issues = (t: Topology, sev: "error" | "warning") => validate(t).filter((i) => i.severity === sev).map((i) => `${i.resource}: ${i.message}`);
const rs = (t: Topology) => t.routeServers![0];
const ping = (t: Topology) => runCommand(t, "vm-spoke1", "ping 10.2.1.4");
const sessionsUp = (t: Topology) => peerStatuses(t, rs(t)).every((p) => p.sessions.every((s) => s.state === "Established"));

describe("lab: spokes can't talk through the BGP appliance", () => {
  it("starts valid and broken: ASN mismatch, no routes in the spokes", () => {
    const t = routeServerLab();
    expect(issues(t, "error")).toEqual([]);
    const [p] = peerStatuses(t, rs(t));
    expect(p.up).toBe(false);
    expect(p.sessions[0].reason).toMatch(/AS 65010.*AS 65001.*remote AS mismatch/);
    expect(lookupRoute(t, "snet-spoke1-app", "10.2.1.4")?.nextHopType).toBe("None");
    expect(ping(t).trace?.ok).toBe(false);
  });

  it("fixing the ASN brings the sessions up, but the spokes still don't get the routes", () => {
    const t = routeServerLab();
    rs(t).peers[0].peerAsn = 65001;
    expect(issues(t, "error")).toEqual([]);
    expect(sessionsUp(t)).toBe(true);
    expect(programmedRoutes(t, rs(t)).map((r) => `${r.prefix} ${r.nextHop}`)).toEqual(["10.1.0.0/16 10.0.2.4", "10.2.0.0/16 10.0.2.4"]);
    expect(lookupRoute(t, "snet-spoke1-app", "10.2.1.4")?.nextHopType).toBe("None");
  });

  it("use remote gateways needs gateway transit on the hub side first (validation refuses it)", () => {
    const t = routeServerLab();
    t.peerings.find((p) => p.localVnetId === "vnet-spoke1")!.useRemoteGateways = true;
    expect(issues(t, "error").join("\n")).toMatch(/spoke1-to-hub/);
  });

  it("the finished template: spoke to spoke goes through nva01 both ways", () => {
    const t = routeServerTemplate();
    expect(issues(t, "error")).toEqual([]);
    expect(lookupRoute(t, "snet-spoke1-app", "10.2.1.4")?.nextHopIp).toBe("10.0.2.4");
    expect(lookupRoute(t, "snet-spoke2-app", "10.1.1.4")?.nextHopIp).toBe("10.0.2.4");
    const tr = walk(t, { sourceVmId: "vm-spoke1", destinationIp: "10.2.1.4", protocol: "Icmp" });
    expect(tr.ok).toBe(true);
    expect(tr.hops).toContain("vm-nva01");
    expect(ping(t).trace?.ok).toBe(true);
  });

  it("transit on only one spoke still fails (the return path has no route)", () => {
    const t = routeServerTemplate();
    t.peerings.find((p) => p.localVnetId === "vnet-spoke2")!.useRemoteGateways = false;
    expect(lookupRoute(t, "snet-spoke1-app", "10.2.1.4")?.nextHopIp).toBe("10.0.2.4");
    expect(ping(t).trace?.ok).toBe(false);
  });

  it("the finished template exports and imports", () => {
    const t = routeServerTemplate();
    const back = parseBicep(toBicep(t));
    expect(back.errors).toEqual([]);
    expect(issues(back.topology, "error")).toEqual([]);
    const qb = parseQuickBuild(toQuickBuild(t));
    expect(qb.errors).toEqual([]);
    expect(lookupRoute(qb.topology, qb.topology.vms.find((v) => v.name === "vm-spoke1")!.subnetId, "10.2.1.4")?.nextHopIp).toBe("10.0.2.4");
  });
});
