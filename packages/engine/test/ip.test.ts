import { describe, expect, it } from "vitest";
import { cidrContains, cidrsOverlap, nextFreeIp, usableAddresses } from "../src/shared/ip";

describe("IP helpers", () => {
  it("first dynamic IP in a subnet is .4", () => {
    expect(nextFreeIp("10.1.1.0/24", [])).toBe("10.1.1.4");
  });

  it("skips used addresses", () => {
    expect(nextFreeIp("10.1.1.0/24", ["10.1.1.4", "10.1.1.5"])).toBe("10.1.1.6");
  });

  it("a /29 has 3 usable addresses after Azure's 5 reserved", () => {
    expect(usableAddresses("10.0.0.0/29")).toBe(3);
  });

  it("detects overlapping address spaces", () => {
    expect(cidrsOverlap("10.0.0.0/16", "10.0.5.0/24")).toBe(true);
    expect(cidrsOverlap("10.0.0.0/16", "10.1.0.0/16")).toBe(false);
  });

  it("checks containment", () => {
    expect(cidrContains("10.1.0.0/16", "10.1.2.5")).toBe(true);
    expect(cidrContains("10.1.0.0/16", "10.2.0.1")).toBe(false);
  });
});
