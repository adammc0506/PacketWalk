import { describe, expect, it } from "vitest";
import { assignIps, authorizationErrors, evaluateRequest, lookupRoute, peeringState, validate, walk, type Topology } from "../src/index";
// The web app's real lab and template.
import { landingZoneLab, LZ_SUBS } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const corp = { subscriptionId: LZ_SUBS.corp, resourceGroup: "rg-corp-app1-network" };
// The lab's step checks (labs.ts) read these: the Corp spoke is peered with forwarded traffic allowed on its link.
// (labs.ts imports the React store, so this test checks the same conditions directly.)
const corpPeered = (t: Topology) => t.vnets.filter((v) => v.subscriptionId === LZ_SUBS.corp).some((v) => peeringState(t, v.id, "vnet-hub") === "Connected" && t.peerings.find((p) => p.localVnetId === v.id && p.remoteVnetId === "vnet-hub")?.allowForwardedTraffic);

/** A change the way the store makes it: RBAC for Lab Admin, then Azure Policy, then validation. */
function apply(before: Topology, fn: (d: Topology) => void): { t: Topology; refused: string[]; deniedBy: string[] } {
  const draft = structuredClone(before);
  fn(draft);
  const after = assignIps(draft);
  const auth = authorizationErrors(before, after, "user-admin");
  if (auth.length) return { t: before, refused: auth, deniedBy: [] };
  const p = evaluateRequest(before, after);
  if (p.errors.length) return { t: before, refused: p.errors, deniedBy: p.deniedBy };
  const errs = errors(p.topology);
  return errs.length ? { t: before, refused: errs, deniedBy: [] } : { t: p.topology, refused: [], deniedBy: [] };
}

describe("lab: build a spoke in the Corp landing zone", () => {
  it("starts valid, with sub-corp-app1 empty", () => {
    const t = landingZoneLab();
    expect(errors(t)).toEqual([]);
    expect(t.vnets.map((v) => v.name)).toEqual(["vnet-hub", "vnet-identity", "vnet-online-app1"]);
  });

  it("walks through the steps", () => {
    let t = landingZoneLab();
    // 1. A subnet without an NSG is refused.
    const bare = apply(t, (d) => d.vnets.push({ id: "v-corp", name: "vnet-corp-app1", addressSpaces: ["10.20.0.0/16"], ...corp, subnets: [{ id: "s-app", name: "snet-app", prefix: "10.20.1.0/24" }] }));
    expect(bare.deniedBy).toEqual(["Deny-Subnet-Without-Nsg"]);
    expect(bare.refused[0]).toMatch(/RequestDisallowedByPolicy: Resource 'vnet-corp-app1'/);
    // 2. NSG first, then the VNet with it.
    t = apply(t, (d) => d.nsgs.push({ id: "n-app", name: "nsg-snet-app", rules: [], ...corp })).t;
    const built = apply(t, (d) => d.vnets.push({ id: "v-corp", name: "vnet-corp-app1", addressSpaces: ["10.20.0.0/16"], ...corp, subnets: [{ id: "s-app", name: "snet-app", prefix: "10.20.1.0/24", nsgId: "n-app" }] }));
    expect(built.refused).toEqual([]);
    t = built.t;
    // 3. Its own VPN gateway is refused (the gateway takes the VNet's subscription and resource group).
    const vpn = apply(t, (d) => {
      d.vnets.find((v) => v.id === "v-corp")!.subnets.push({ id: "s-gw", name: "GatewaySubnet", prefix: "10.20.255.0/27" });
      (d.vpnGateways ??= []).push({ id: "vgw", name: "vgw-corp-app1", vnetId: "v-corp", sku: "VpnGw1AZ", publicIps: ["203.0.113.220"], ...corp });
    });
    expect(vpn.deniedBy).toEqual(["Deny-HybridNetworking"]);
    // 4. Peer with the hub across subscriptions (spoke link allows forwarded traffic).
    expect(corpPeered(t)).toBe(false);
    t = apply(t, (d) => d.peerings.push(
      { id: "p1", name: "corp-app1-to-hub", localVnetId: "v-corp", remoteVnetId: "vnet-hub", allowForwardedTraffic: true },
      { id: "p2", name: "hub-to-corp-app1", localVnetId: "vnet-hub", remoteVnetId: "v-corp", allowForwardedTraffic: false },
    )).t;
    expect(peeringState(t, "v-corp", "vnet-hub")).toBe("Connected");
    expect(corpPeered(t)).toBe(true);
    // A VM can't reach dc01 yet: peering isn't transitive.
    t = apply(t, (d) => d.vms.push({ id: "vm-a", name: "app01", os: "Linux", subnetId: "s-app", ...corp, listeners: [] })).t;
    expect(walk(t, { sourceVmId: "vm-a", destinationIp: "10.10.1.4", protocol: "Icmp" }).ok).toBe(false);
    // 5. Route table in Corp, 0.0.0.0/0 to the firewall.
    t = apply(t, (d) => {
      d.routeTables.push({ id: "rt-a", name: "rt-corp-app1", ...corp, routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
      d.vnets.find((v) => v.id === "v-corp")!.subnets[0].routeTableId = "rt-a";
    }).t;
    expect(lookupRoute(t, "s-app", "10.10.1.4")?.nextHopIp).toBe("10.0.1.4");
    // 6. The ping goes through afw-hub.
    const ping = walk(t, { sourceVmId: "vm-a", destinationIp: "10.10.1.4", protocol: "Icmp" });
    expect(ping.ok).toBe(true);
    expect(ping.hops).toContain("afw-hub");
  });

  it("without forwarded traffic on the spoke link, dc01's reply can't come back through the firewall", () => {
    let t = landingZoneLab();
    t = apply(t, (d) => {
      d.nsgs.push({ id: "n-app", name: "nsg-snet-app", rules: [], ...corp });
      d.vnets.push({ id: "v-corp", name: "vnet-corp-app1", addressSpaces: ["10.20.0.0/16"], ...corp, subnets: [{ id: "s-app", name: "snet-app", prefix: "10.20.1.0/24", nsgId: "n-app", routeTableId: "rt-a" }] });
      d.routeTables.push({ id: "rt-a", name: "rt-corp-app1", ...corp, routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
      d.peerings.push({ id: "p1", name: "corp-app1-to-hub", localVnetId: "v-corp", remoteVnetId: "vnet-hub" }, { id: "p2", name: "hub-to-corp-app1", localVnetId: "vnet-hub", remoteVnetId: "v-corp" });
      d.vms.push({ id: "vm-a", name: "app01", os: "Linux", subnetId: "s-app", ...corp, listeners: [] });
    }).t;
    expect(t.vms.some((v) => v.id === "vm-a")).toBe(true);
    expect(corpPeered(t)).toBe(false);
    expect(walk(t, { sourceVmId: "vm-a", destinationIp: "10.10.1.4", protocol: "Icmp" }).ok).toBe(false);
  });
});
