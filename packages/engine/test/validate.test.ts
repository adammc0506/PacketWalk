import { describe, expect, it } from "vitest";
import { validate } from "../src/index";
import { hubAndSpoke, withSpokeRouting } from "./fixtures";

const messages = (t: Parameters<typeof validate>[0]) => validate(t).map((i) => `${i.severity}: ${i.message}`);

describe("validation", () => {
  it("a clean hub-and-spoke has no errors", () => {
    expect(validate(withSpokeRouting(hubAndSpoke())).filter((i) => i.severity === "error")).toEqual([]);
  });

  it("blocks peering VNets with overlapping address spaces", () => {
    const t = hubAndSpoke();
    t.vnets[2].addressSpaces = ["10.1.0.0/16"];
    t.vnets[2].subnets[0].prefix = "10.1.2.0/24";
    t.peerings.push({ id: "x", name: "spoke1-to-spoke2", localVnetId: "spoke1", remoteVnetId: "spoke2" });
    expect(messages(t).some((m) => m.includes("can't be peered"))).toBe(true);
  });

  it("warns when only one side of a peering exists", () => {
    const t = hubAndSpoke();
    t.peerings = t.peerings.filter((p) => p.id !== "spoke1-hub");
    expect(messages(t).some((m) => m.startsWith("warning") && m.includes("Initiated"))).toBe(true);
  });

  it("enforces AzureFirewallSubnet minimum size", () => {
    const t = hubAndSpoke();
    t.vnets[0].subnets.push({ id: "fw", name: "AzureFirewallSubnet", prefix: "10.0.2.0/27" });
    expect(messages(t)).toContain("error: AzureFirewallSubnet must be /26 or larger.");
  });

  it("rejects reserved and duplicate IPs", () => {
    const t = hubAndSpoke();
    t.vms[1].privateIp = "10.1.1.1";
    expect(messages(t).some((m) => m.includes("reserves"))).toBe(true);
    t.vms[1].privateIp = "10.0.1.4";
    expect(messages(t).some((m) => m.includes("outside subnet"))).toBe(true);
  });

  it("checks NSG priorities", () => {
    const t = hubAndSpoke();
    t.nsgs.push({ id: "n", name: "nsg", rules: [
      { name: "a", priority: 50, direction: "Inbound", access: "Allow", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
      { name: "b", priority: 200, direction: "Inbound", access: "Allow", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
      { name: "c", priority: 200, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
    ] });
    const m = messages(t);
    expect(m.some((x) => x.includes("between 100 and 4096"))).toBe(true);
    expect(m.some((x) => x.includes("already uses priority 200"))).toBe(true);
  });

  it("requires a next-hop IP for VirtualAppliance routes", () => {
    const t = hubAndSpoke();
    t.routeTables.push({ id: "rt", name: "rt", routes: [{ name: "r", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance" }] });
    expect(messages(t).some((m) => m.includes("need a next-hop IP"))).toBe(true);
  });

  it("flags subnets outside the VNet", () => {
    const t = hubAndSpoke();
    t.vnets[0].subnets[0].prefix = "10.9.0.0/24";
    expect(messages(t).some((m) => m.includes("outside the VNet"))).toBe(true);
  });
});

describe("validation of new resources", () => {
  it("reports malformed and misaligned ranges instead of crashing", () => {
    const t = hubAndSpoke();
    t.vnets[0].subnets.push({ id: "x", name: "snet-bad", prefix: "10.0.2.5/24" });
    t.vnets[1].addressSpaces = ["banana"];
    const m = validate(t).map((i) => i.message).join(" | ");
    expect(m).toContain("use 10.0.2.0/24");
    expect(m).toContain("isn't a valid address range");
  });

  it("rejects duplicate names and a second peering to the same VNet", () => {
    const t = hubAndSpoke();
    t.vnets.push({ id: "dup", name: "VNET-HUB", addressSpaces: ["10.9.0.0/16"], subnets: [] });
    t.peerings.push({ id: "again", name: "hub-to-spoke1-again", localVnetId: "hub", remoteVnetId: "spoke1" });
    const m = validate(t).map((i) => i.message).join(" | ");
    expect(m).toContain("already called");
    expect(m).toContain("one peering to each virtual network");
  });
});
