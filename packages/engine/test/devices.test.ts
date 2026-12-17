import { describe, expect, it } from "vitest";
import {
  ALL_DEVICES, compareVersions, defaultDirectory, deviceIssues, evaluateDevice, policiesForDevice, principalName, validate, type Device, type Directory,
} from "../src/index";
import { hubAndSpoke } from "./fixtures";

const dir = (): Directory => defaultDirectory();
const dev = (d: Directory, id: string): Device => d.devices!.find((x) => x.id === id)!;

describe("device compliance", () => {
  it("compares dotted OS versions numerically", () => {
    expect(compareVersions("10.0.19045", "10.0.26100")).toBeLessThan(0);
    expect(compareVersions("15.10", "15.9")).toBeGreaterThan(0);
    expect(compareVersions("18", "18.0.0")).toBe(0);
  });

  it("sample tenant: compliant, not compliant, no policy and unmanaged devices", () => {
    const d = dir();
    expect(evaluateDevice(d, dev(d, "dev-nora-laptop")).state).toBe("Compliant");
    const victor = evaluateDevice(d, dev(d, "dev-victor-pc"));
    expect(victor.state).toBe("Not compliant");
    expect(victor.isCompliant).toBe(false);
    expect(victor.policies[0].failures).toEqual(["Require BitLocker: the device isn't encrypted"]);
    // No macOS policy: the tenant default marks it Compliant (Intune default).
    const mac = evaluateDevice(d, dev(d, "dev-admin-mac"));
    expect(mac.state).toBe("Compliant");
    expect(mac.policies).toHaveLength(0);
    const iphone = evaluateDevice(d, dev(d, "dev-riley-iphone"));
    expect(iphone.state).toBe("Not managed");
    expect(iphone.isCompliant).toBeUndefined();
  });

  it("'Mark devices with no compliance policy assigned as' Not compliant", () => {
    const d = { ...dir(), noPolicyMarkedAs: "Not compliant" as const };
    expect(evaluateDevice(d, dev(d, "dev-admin-mac")).state).toBe("Not compliant");
  });

  it("grace period: InGracePeriod until the schedule passes, and still counts as compliant", () => {
    const d = dir();
    d.compliancePolicies![0].graceDays = 3;
    const v = dev(d, "dev-victor-pc");
    v.daysNoncompliant = 1;
    expect(evaluateDevice(d, v)).toMatchObject({ state: "In grace period", isCompliant: true });
    v.daysNoncompliant = 3;
    expect(evaluateDevice(d, v).state).toBe("Not compliant");
  });

  it("several policies: the most severe status wins", () => {
    const d = dir();
    d.compliancePolicies!.push({ id: "p2", name: "Lenient", platform: "Windows", assignments: [ALL_DEVICES], graceDays: 0, settings: { requireFirewall: true } });
    const v = dev(d, "dev-victor-pc");
    const r = evaluateDevice(d, v);
    expect(r.policies.map((p) => p.status)).toEqual(["NonCompliant", "Compliant"]);
    expect(r.state).toBe("Not compliant");
  });

  it("targets by platform, user groups (nested) and device groups", () => {
    const d = dir();
    d.compliancePolicies = [{ id: "p", name: "Net team", platform: "Windows", assignments: ["grp-outer"], graceDays: 0, settings: { requireAntivirus: true } }];
    d.groups.push({ id: "grp-outer", displayName: "Outer", members: ["grp-network"] });
    expect(policiesForDevice(d, dev(d, "dev-nora-laptop"))).toHaveLength(1); // Nora is in Network Team, nested in Outer
    expect(policiesForDevice(d, dev(d, "dev-victor-pc"))).toHaveLength(0);
    d.groups.push({ id: "grp-devs", displayName: "Kiosk devices", members: ["dev-victor-pc"] });
    d.compliancePolicies[0].assignments.push("grp-devs");
    expect(policiesForDevice(d, dev(d, "dev-victor-pc"))).toHaveLength(1);
    expect(policiesForDevice(d, dev(d, "dev-admin-mac"))).toHaveLength(0); // wrong platform
    expect(principalName(d, "dev-victor-pc")).toBe("VICTOR-PC (device)");
  });

  it("minimum and maximum OS version", () => {
    const d = dir();
    const p = d.compliancePolicies![0];
    p.settings = { minOsVersion: "10.0.22631" };
    expect(evaluateDevice(d, dev(d, "dev-victor-pc")).policies[0].failures[0]).toMatch(/Minimum OS version: 10.0.19045 is earlier than 10.0.22631/);
    p.settings = { maxOsVersion: "10.0.22631" };
    expect(evaluateDevice(d, dev(d, "dev-nora-laptop")).state).toBe("Not compliant");
  });
});

describe("device validation", () => {
  it("join types per platform, settings per platform, versions and grace days", () => {
    const d = dir();
    dev(d, "dev-riley-iphone").joinType = "Microsoft Entra joined";
    dev(d, "dev-admin-mac").joinType = "Microsoft Entra hybrid joined";
    d.compliancePolicies!.push({ id: "ios", name: "iOS", platform: "iOS", assignments: [], graceDays: -1, settings: { requireSecureBoot: true, minOsVersion: "eighteen" } });
    const msgs = deviceIssues(d).map((i) => i.message).join("\n");
    expect(msgs).toMatch(/iOS devices can only be Microsoft Entra registered/);
    expect(msgs).toMatch(/Only Windows devices .* hybrid joined/);
    expect(msgs).toMatch(/requireSecureBoot isn't offered in iOS compliance policies/);
    expect(msgs).toMatch(/eighteen isn't a version/);
    expect(msgs).toMatch(/0 to 365 days/);
    expect(msgs).toMatch(/isn't assigned to any group/);
  });

  it("the sample tenant validates cleanly through validate()", () => {
    const t = hubAndSpoke();
    t.directory = dir();
    expect(validate(t).filter((i) => i.message.includes("ompliance") || i.resource.startsWith("Device"))).toEqual([]);
  });
});
