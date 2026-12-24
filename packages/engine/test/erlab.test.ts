import { describe, expect, it } from "vitest";
import { circuitEdge, edgeRoutes, erConnectionStatus, lookupRoute, parseBicep, parseQuickBuild, parseTerraform, runCommand, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology } from "../src/index";
// The web app's real lab templates.
import { erLab, erTemplate } from "../../../apps/web/src/azure/templates";

const issues = (t: Topology, sev: "error" | "warning") => validate(t).filter((i) => i.severity === sev).map((i) => `${i.resource}: ${i.message}`);
const ping = (t: Topology, ip: string) => walk(t, { sourceVmId: "vm-srv01", destinationIp: ip, protocol: "Icmp" });
const spokeRoute = (t: Topology) => lookupRoute(t, "snet-spoke1-app", "192.168.1.4");
const provision = (t: Topology) => { t.erCircuits![0].providerState = "Provisioned"; };
const peering = (t: Topology, asn = 65020) => { t.erCircuits![0].privatePeering = { peerAsn: asn, primaryPrefix: "172.16.0.0/30", secondaryPrefix: "172.16.0.4/30", vlanId: 100 }; };
const transit = (t: Topology) => { for (const p of t.peerings) { if (p.localVnetId === "vnet-hub") p.allowGatewayTransit = true; else p.useRemoteGateways = true; } };

describe("lab: the office can't reach Azure over ExpressRoute", () => {
  it("starts valid, with the circuit unprovisioned and nothing reachable", () => {
    const t = erLab();
    expect(issues(t, "error")).toEqual([]);
    expect(erConnectionStatus(t, t.erConnections![0])).toMatchObject({ state: "NotConnected", reason: expect.stringMatching(/isn't provisioned/) });
    expect(ping(t, "10.0.1.4").ok).toBe(false);
    expect(runCommand(t, "vm-srv01", "ping 10.0.1.4").trace?.ok).toBe(false);
  });

  it("private peering is refused before the provider provisions the circuit", () => {
    const t = erLab();
    peering(t);
    expect(issues(t, "error").join("\n")).toMatch(/only after the provider has provisioned/);
  });

  it("provisioned without peering still isn't connected; a wrong peer ASN keeps the BGP sessions idle", () => {
    const t = erLab();
    provision(t);
    expect(issues(t, "error")).toEqual([]);
    expect(erConnectionStatus(t, t.erConnections![0]).reason).toMatch(/no Azure private peering/);
    peering(t, 65010);
    expect(issues(t, "error")).toEqual([]);
    expect(circuitEdge(t, t.erCircuits![0]).up).toBe(false);
    expect(ping(t, "10.0.1.4").ok).toBe(false);
  });

  it("provision + peering: the hub answers through ergw-hub, the spoke doesn't", () => {
    const t = erLab();
    provision(t);
    peering(t);
    const e = circuitEdge(t, t.erCircuits![0]);
    expect(e.sessions.map((s) => s.state)).toEqual(["Established", "Established"]);
    const hub = ping(t, "10.0.1.4");
    expect(hub.ok).toBe(true);
    expect(hub.hops).toEqual(expect.arrayContaining(["vm-ce01", "ergw-hub"]));
    expect(edgeRoutes(t, t.erCircuits![0]).map((r) => r.prefix)).toEqual(["10.0.0.0/16"]);
    expect(ping(t, "10.1.1.4").ok).toBe(false);
    expect(spokeRoute(t)?.nextHopType).toBe("None");
    expect(spokeRoute(t)?.prefix).toBe("192.168.0.0/16");
  });

  it("gateway transit: the spoke is advertised to the office and gets the route back", () => {
    const t = erLab();
    provision(t);
    peering(t);
    transit(t);
    expect(issues(t, "error")).toEqual([]);
    expect(edgeRoutes(t, t.erCircuits![0]).map((r) => r.prefix).sort()).toEqual(["10.0.0.0/16", "10.1.0.0/16"]);
    expect(spokeRoute(t)?.nextHopType).toBe("VirtualNetworkGateway");
    const tr = ping(t, "10.1.1.4");
    expect(tr.ok).toBe(true);
    expect(tr.hops).toEqual(expect.arrayContaining(["ergw-hub"]));
  });

  it("the gallery template works and round-trips (quick-build keeps the edge router's BGP)", () => {
    const t = erTemplate();
    expect(issues(t, "error")).toEqual([]);
    expect(issues(t, "warning")).toEqual([]);
    expect(ping(t, "10.1.1.4").ok).toBe(true);
    for (const res of [parseBicep(toBicep(t)), parseTerraform(toTerraform(t)), parseQuickBuild(toQuickBuild(t))]) {
      expect(res.errors).toEqual([]);
      expect(issues(res.topology, "error")).toEqual([]);
      expect(erConnectionStatus(res.topology, res.topology.erConnections![0]).state).toBe("Connected");
    }
    const qb = parseQuickBuild(toQuickBuild(t)).topology;
    expect(walk(qb, { sourceVmId: qb.vms.find((v) => v.name === "srv01")!.id, destinationIp: "10.1.1.4", protocol: "Icmp" }).ok).toBe(true);
  });
});
