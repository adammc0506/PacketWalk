import { describe, expect, it } from "vitest";
import {
  ALL_RESOURCES, ALL_TRUSTED, ANY_LOCATION, caIssues, defaultDirectory, evaluateSignIn, newCaPolicy, signInLocations,
  type CaPolicy, type Directory, type SignIn,
} from "../src/index";

const dir = (): Directory => defaultDirectory();
const signIn = (over: Partial<SignIn> = {}): SignIn => ({
  userId: "user-nora", appId: "azure-management", deviceId: "dev-nora-laptop", platform: "Windows",
  ip: "198.51.100.10", country: "GB", clientApp: "Browser", ...over,
});
const policy = (over: Partial<CaPolicy>): CaPolicy => ({ ...newCaPolicy("ca-x", "Test"), state: "On", includeUsers: ["all-users"], includeApps: [ALL_RESOURCES], ...over });
const ev = (r: ReturnType<typeof evaluateSignIn>, id: string) => r.evaluations.find((e) => e.policy.id === id)!;

describe("conditional access", () => {
  it("sample tenant: MFA for Azure management from outside the office", () => {
    const r = evaluateSignIn(dir(), signIn());
    expect(r.outcome).toBe("Granted after MFA");
    expect(ev(r, "ca-mfa-admins").result).toBe("mfa");
    // Report-only policies are evaluated but not enforced.
    expect(ev(r, "ca-compliant").applies).toBe(true);
  });

  it("a trusted location excluded from the policy skips MFA", () => {
    const d = dir();
    expect(signInLocations(d, { ip: "203.0.113.25", country: "GB" }).map((l) => l.id)).toEqual(["loc-office"]);
    const r = evaluateSignIn(d, signIn({ ip: "203.0.113.25" }));
    expect(ev(r, "ca-mfa-admins").applies).toBe(false);
    expect(ev(r, "ca-mfa-admins").reason).toMatch(/excluded location \(All trusted networks and locations\)/);
    expect(r.outcome).toBe("Granted");
  });

  it("block wins and legacy clients are blocked", () => {
    const r = evaluateSignIn(dir(), signIn({ clientApp: "Exchange ActiveSync clients", appId: "office-365" }));
    expect(r.outcome).toBe("Blocked");
    expect(r.error).toMatch(/AADSTS53003/);
  });

  it("require compliant device: unmanaged, noncompliant and unregistered devices fail", () => {
    const d = dir();
    d.caPolicies!.find((p) => p.id === "ca-compliant")!.state = "On";
    d.groups[0].members.push("user-victor");
    expect(evaluateSignIn(d, signIn()).outcome).toBe("Granted after MFA");
    const victor = evaluateSignIn(d, signIn({ userId: "user-victor", deviceId: "dev-victor-pc" }));
    expect(victor.outcome).toBe("Blocked");
    expect(victor.error).toMatch(/AADSTS53000/);
    const unregistered = evaluateSignIn(d, signIn({ deviceId: undefined }));
    expect(unregistered.outcome).toBe("Blocked");
    expect(ev(unregistered, "ca-compliant").checks[0].detail).toMatch(/unregistered/);
  });

  it("require one of the selected controls: a compliant device avoids MFA", () => {
    const d = dir();
    d.caPolicies = [policy({ controls: ["mfa", "compliantDevice"], operator: "OR" })];
    expect(evaluateSignIn(d, signIn()).outcome).toBe("Granted");
    expect(evaluateSignIn(d, signIn({ deviceId: "dev-victor-pc", userId: "user-victor" })).outcome).toBe("Granted after MFA");
    d.caPolicies[0].operator = "AND";
    expect(evaluateSignIn(d, signIn({ deviceId: "dev-victor-pc", userId: "user-victor" })).outcome).toBe("Blocked");
  });

  it("an exclusion overrides an inclusion, including through nested groups", () => {
    const d = dir();
    d.caPolicies = [policy({ block: true, excludeUsers: ["grp-network"] })];
    const r = evaluateSignIn(d, signIn());
    expect(r.outcome).toBe("Granted");
    expect(r.evaluations[0].reason).toMatch(/excluded/);
    expect(evaluateSignIn(d, signIn({ userId: "user-riley", deviceId: undefined })).outcome).toBe("Blocked");
  });

  it("platform, hybrid join and selected locations", () => {
    const d = dir();
    d.caPolicies = [policy({ platforms: { include: ["any"], exclude: ["iOS"] }, controls: ["hybridJoined"] })];
    expect(evaluateSignIn(d, signIn({ userId: "user-victor", deviceId: "dev-victor-pc" })).outcome).toBe("Granted");
    const nora = evaluateSignIn(d, signIn());
    expect(nora.error).toMatch(/AADSTS53001/);
    // The iPhone reports iOS, which is excluded.
    expect(evaluateSignIn(d, signIn({ userId: "user-riley", deviceId: "dev-riley-iphone", platform: "Windows" })).outcome).toBe("Granted");
    d.caPolicies = [policy({ block: true, locations: { include: ["loc-blocked"], exclude: [] } })];
    expect(evaluateSignIn(d, signIn({ country: "KP" })).outcome).toBe("Blocked");
    expect(evaluateSignIn(d, signIn()).outcome).toBe("Granted");
  });

  it("policies that are Off aren't evaluated", () => {
    const d = dir();
    d.caPolicies!.forEach((p) => { p.state = "Off"; });
    const r = evaluateSignIn(d, signIn({ clientApp: "Other clients" }));
    expect(r.evaluations).toHaveLength(0);
    expect(r.outcome).toBe("Granted");
  });

  it("validation: grant controls, CIDR masks, trusted country lists, lockout warning", () => {
    const d = dir();
    expect(caIssues(d)).toEqual([]);
    d.namedLocations!.push({ id: "l1", name: "Too wide", ipRanges: ["10.0.0.0/8", "nope"] }, { id: "l2", name: "Countries", countries: ["gb"], trusted: true });
    d.caPolicies!.push(policy({ id: "a", name: "No controls", controls: [] }), policy({ id: "b", name: "Lockout", block: true }), policy({ id: "c", name: "Bad loc", locations: { include: [ANY_LOCATION], exclude: [ALL_TRUSTED, "gone"] } }));
    const msgs = caIssues(d).map((i) => `${i.severity}: ${i.message}`);
    expect(msgs).toContain("error: 10.0.0.0/8: only CIDR masks greater than /8 are allowed.");
    expect(msgs.some((m) => m.includes("nope isn't an IPv4 range"))).toBe(true);
    expect(msgs).toContain("error: gb isn't a two-letter country code.");
    expect(msgs).toContain("error: Only IP ranges locations can be marked as trusted.");
    expect(msgs).toContain("error: Grant: select Block access, or at least one control to grant access with.");
    expect(msgs.some((m) => m.startsWith("warning: Don't lock yourself out"))).toBe(true);
    expect(msgs).toContain("warning: One of its named locations was deleted.");
  });
});
