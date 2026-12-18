import { describe, expect, it } from "vitest";
import { assignIps, lookupRoute, runCommand, type FirewallRuleCollection, type Topology } from "../src/index";
import { peer } from "./fixtures";

/**
 * Mirrors the web app's forcedTunnelLab() template: hub with Azure Firewall (10.0.1.4) and an empty
 * policy, two peered spokes with a Linux VM each, spoke sides allow forwarded traffic, no routes.
 */
function lab(opts: { rt1?: string; rt2?: string; collections?: FirewallRuleCollection[] } = {}): Topology {
  const routes = (prefix: string | undefined) => (prefix ? [{ name: "via-firewall", prefix, nextHopType: "VirtualAppliance" as const, nextHopIp: "10.0.1.4" }] : []);
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
      { id: "s1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], subnets: [{ id: "w1", name: "snet-workload", prefix: "10.1.1.0/24", routeTableId: opts.rt1 ? "rt1" : undefined }] },
      { id: "s2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "w2", name: "snet-workload", prefix: "10.2.1.0/24", routeTableId: opts.rt2 ? "rt2" : undefined }] },
    ],
    // Only the spoke side allows forwarded traffic: traffic the firewall forwards arrives over the hub-to-spoke link.
    peerings: [...peer("hub", "s1"), ...peer("hub", "s2")].map((p) => (p.localVnetId === "hub" ? p : { ...p, allowForwardedTraffic: true })),
    nsgs: [],
    routeTables: [
      { id: "rt1", name: "rt-spoke1", routes: routes(opts.rt1) },
      { id: "rt2", name: "rt-spoke2", routes: routes(opts.rt2) },
    ],
    vms: [
      { id: "vm1", name: "vm-spoke1", os: "Linux", subnetId: "w1", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "vm2", name: "vm-spoke2", os: "Linux", subnetId: "w2", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.20", policyId: "pol" }],
    firewallPolicies: [{ id: "pol", name: "afwp-hub", ruleCollectionGroups: [{ name: "DefaultNetworkRuleCollectionGroup", priority: 200, collections: opts.collections ?? [] }] }],
  });
}

const allowIcmp: FirewallRuleCollection = {
  kind: "Network", name: "rc-spokes", priority: 200, action: "Allow",
  rules: [{ name: "spoke1-to-spoke2", protocols: ["Icmp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: ["10.2.0.0/16"], destinationPorts: ["*"] }],
};

describe("Forced tunnelling lab scenario", () => {
  it("with no routing, spokes peered only to the hub can't reach each other", () => {
    const t = lab();
    expect(runCommand(t, "vm1", "ping 10.2.1.4").trace?.ok).toBe(false);
    expect(lookupRoute(t, "w1", "10.2.1.4")).toMatchObject({ prefix: "10.0.0.0/8", nextHopType: "None" });
  });

  it("a 0.0.0.0/0 UDR to the firewall wins over 10.0.0.0/8 (it invalidates the private-range None routes)", () => {
    const t = lab({ rt1: "0.0.0.0/0", rt2: "0.0.0.0/0" });
    expect(lookupRoute(t, "w1", "10.2.1.4")).toMatchObject({ nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" });
  });

  it("routed through the firewall but no rule: deny by default", () => {
    const tr = runCommand(lab({ rt1: "0.0.0.0/0", rt2: "0.0.0.0/0" }), "vm1", "ping 10.2.1.4").trace;
    expect(tr?.ok).toBe(false);
    expect(tr?.steps.some((s) => s.kind === "firewall" && s.verdict === "fail")).toBe(true);
  });

  it("an ICMP network rule lets the ping through the firewall, and the spoke prefix works as well as 0.0.0.0/0", () => {
    for (const [rt1, rt2] of [["0.0.0.0/0", "0.0.0.0/0"], ["10.2.0.0/16", "10.1.0.0/16"]]) {
      const tr = runCommand(lab({ rt1, rt2, collections: [allowIcmp] }), "vm1", "ping 10.2.1.4").trace;
      expect(tr?.ok).toBe(true);
      expect(tr?.hops).toEqual(["fw"]);
    }
  });

  it("without the return route in spoke 2 the reply skips the firewall and the flow fails", () => {
    const tr = runCommand(lab({ rt1: "0.0.0.0/0", collections: [allowIcmp] }), "vm1", "ping 10.2.1.4").trace;
    expect(tr?.ok).toBe(false);
  });

  it("the ICMP rule doesn't allow TCP: tnc to port 22 needs its own rule", () => {
    const t = lab({ rt1: "0.0.0.0/0", rt2: "0.0.0.0/0", collections: [allowIcmp] });
    expect(runCommand(t, "vm1", "nc -zv 10.2.1.4 22").trace?.ok).toBe(false);
  });
});
