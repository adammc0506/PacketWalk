import { describe, expect, it } from "vitest";
import { assignIps, lookupRoute, runCommand, type Topology } from "../src/index";
import { peer } from "./fixtures";

/** Mirrors the web app's peeringLab() template: a, b, c; b and c already peered. */
function lab(extra: ReturnType<typeof peer> = []): Topology {
  return assignIps({
    vnets: [
      { id: "a", name: "vnet-a", addressSpaces: ["10.10.0.0/16"], subnets: [{ id: "sa", name: "snet-a", prefix: "10.10.1.0/24" }] },
      { id: "b", name: "vnet-b", addressSpaces: ["10.20.0.0/16"], subnets: [{ id: "sb", name: "snet-b", prefix: "10.20.1.0/24" }] },
      { id: "c", name: "vnet-c", addressSpaces: ["10.30.0.0/16"], subnets: [{ id: "sc", name: "snet-c", prefix: "10.30.1.0/24" }] },
    ],
    peerings: [...peer("b", "c"), ...extra],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "a01", name: "a01", os: "Linux", subnetId: "sa" },
      { id: "b01", name: "b01", os: "Linux", subnetId: "sb" },
      { id: "c01", name: "c01", os: "Linux", subnetId: "sc" },
    ],
  });
}

describe("Peering lab scenario", () => {
  it("unpeered VNets can't ping: 10.0.0.0/8 has next hop None", () => {
    const t = lab();
    expect(runCommand(t, "a01", "ping 10.20.1.4").trace?.ok).toBe(false);
    expect(lookupRoute(t, "sa", "10.20.1.4")).toMatchObject({ prefix: "10.0.0.0/8", nextHopType: "None" });
  });

  it("one link only (Initiated) still doesn't pass traffic", () => {
    const t = lab([peer("a", "b")[0]]);
    expect(runCommand(t, "a01", "ping 10.20.1.4").trace?.ok).toBe(false);
  });

  it("both links (Connected) let a01 ping b01", () => {
    const t = lab(peer("a", "b"));
    expect(runCommand(t, "a01", "ping 10.20.1.4").trace?.ok).toBe(true);
    expect(lookupRoute(t, "sa", "10.20.1.4")).toMatchObject({ prefix: "10.20.0.0/16", nextHopType: "VNetPeering" });
  });

  it("peering isn't transitive: a-b and b-c don't connect a to c", () => {
    const t = lab(peer("a", "b"));
    expect(runCommand(t, "a01", "ping 10.30.1.4").trace?.ok).toBe(false);
    expect(lookupRoute(t, "sa", "10.30.1.4")).toMatchObject({ prefix: "10.0.0.0/8", nextHopType: "None" });
    const fixed = lab([...peer("a", "b"), ...peer("a", "c")]);
    expect(runCommand(fixed, "a01", "ping 10.30.1.4").trace?.ok).toBe(true);
  });
});
