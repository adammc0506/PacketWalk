// Identity part 2c: devices in the lab tenant and Intune-style device compliance.
//
// Rules, from Learn:
// - Join types (entra/identity/devices/concept-device-registration, concept-directory-join,
//   concept-hybrid-join): "Microsoft Entra registered" supports Windows 10+, macOS, iOS and
//   Android; "Microsoft Entra joined" supports Windows 10/11 (not Home) and macOS 13+; "Microsoft
//   Entra hybrid joined" is for domain-joined Windows devices.
// - Only devices enrolled in Intune (managed) are evaluated against compliance policies; a device
//   that isn't managed has no compliance state, so "Require device to be marked as compliant"
//   can't be met by it.
// - Policies are per platform and assigned to groups (intune/device-security/compliance/create-policy).
//   Settings left "Not configured" aren't evaluated (ref-windows-settings, ref-ios-ipados-settings).
//   Minimum OS version: "Devices with an earlier version are reported as noncompliant".
// - "Mark devices with no compliance policy assigned as": default Compliant; Microsoft recommends
//   Not compliant (compliance/monitor-policy, tenant-wide compliance policy settings).
// - Grace period: the "Mark device noncompliant" action can be scheduled N days after the device
//   fails; until then the policy's status is InGracePeriod (create-policy, grace period table).
//   Devices in grace period keep access to resources protected by Conditional Access (monitor-policy).
// - Several policies: "Intune assigns the highest severity level of all the policies to that
//   device": Unknown 1, NotApplicable 2, Compliant 3, InGracePeriod 4, NonCompliant 5, Error 6
//   (create-policy, "Assign a resulting compliance policy status").
//
// Simplifications: the device's reported state is a set of booleans you edit directly; grace
// periods use one "days since the device fell out of compliance" number per device; the 30-day
// "device is active" check and compliance status validity period aren't modelled.

import type { Directory } from "./identity";
import { principalIds } from "./identity";

export type DevicePlatform = "Windows" | "macOS" | "iOS" | "Android";
export const DEVICE_PLATFORMS: DevicePlatform[] = ["Windows", "macOS", "iOS", "Android"];

export type DeviceJoinType = "Microsoft Entra registered" | "Microsoft Entra joined" | "Microsoft Entra hybrid joined";
export const JOIN_TYPES: DeviceJoinType[] = ["Microsoft Entra registered", "Microsoft Entra joined", "Microsoft Entra hybrid joined"];

/** What the device reports to Intune. Fields that don't exist on a platform are ignored there. */
export interface DeviceState {
  /** BitLocker (Windows), FileVault (macOS), storage encryption (Android); iOS is encrypted once a passcode is set. */
  encrypted: boolean;
  firewallOn: boolean;
  secureBoot: boolean;
  antivirusOn: boolean;
  passwordSet: boolean;
  /** Jailbroken (iOS) or rooted (Android). */
  jailbroken: boolean;
}

export interface Device {
  id: string;
  displayName: string;
  platform: DevicePlatform;
  /** Dotted version, e.g. 10.0.26100 (Windows), 15.2 (macOS), 18.1 (iOS), 15 (Android). */
  osVersion: string;
  /** Primary user (a user id). */
  ownerId?: string;
  joinType: DeviceJoinType;
  /** Enrolled in Intune (MDM authority Intune). Only managed devices are evaluated. */
  managed: boolean;
  state: DeviceState;
  /** Days since the device first failed a policy; compared with each policy's grace period. */
  daysNoncompliant?: number;
}

export interface ComplianceSettings {
  minOsVersion?: string;
  maxOsVersion?: string;
  requireEncryption?: boolean;
  requireFirewall?: boolean;
  requireSecureBoot?: boolean;
  requireAntivirus?: boolean;
  requirePassword?: boolean;
  blockJailbroken?: boolean;
}
export type ComplianceSettingKey = keyof ComplianceSettings;

/** Special assignment targets, as in Intune's "Add all users" / "Add all devices". */
export const ALL_USERS = "all-users";
export const ALL_DEVICES = "all-devices";

export interface CompliancePolicy {
  id: string;
  name: string;
  platform: DevicePlatform;
  /** Group or user ids, ALL_USERS or ALL_DEVICES. Device groups are groups whose members include device ids. */
  assignments: string[];
  settings: ComplianceSettings;
  /** Schedule of "Mark device noncompliant", in days. 0 = immediately (no grace period). */
  graceDays: number;
}

export type NoPolicyMarking = "Compliant" | "Not compliant";

/** Per-platform setting labels, worded like the Intune settings catalogue. Missing = not offered. */
export const SETTING_LABELS: Record<DevicePlatform, Partial<Record<ComplianceSettingKey, string>>> = {
  Windows: {
    minOsVersion: "Minimum OS version", maxOsVersion: "Maximum OS version", requireEncryption: "Require BitLocker",
    requireSecureBoot: "Require Secure Boot to be enabled on the device", requireFirewall: "Firewall", requireAntivirus: "Antivirus",
    requirePassword: "Require a password to unlock mobile devices",
  },
  macOS: {
    minOsVersion: "Minimum OS version", maxOsVersion: "Maximum OS version", requireEncryption: "Require encryption of data storage on device (FileVault)",
    requireFirewall: "Firewall", requirePassword: "Require a password to unlock devices",
  },
  iOS: {
    minOsVersion: "Minimum OS version", maxOsVersion: "Maximum OS version", requirePassword: "Require a password to unlock mobile devices",
    blockJailbroken: "Jailbroken devices: Block",
  },
  Android: {
    minOsVersion: "Minimum OS version", maxOsVersion: "Maximum OS version", requireEncryption: "Require encryption of data storage on device",
    requirePassword: "Require a password to unlock mobile devices", blockJailbroken: "Rooted devices: Block",
  },
};

export const emptyDeviceState = (): DeviceState => ({ encrypted: false, firewallOn: false, secureBoot: false, antivirusOn: false, passwordSet: false, jailbroken: false });

// ---- Defaults ----

export function defaultDevices(): Device[] {
  const ok = { encrypted: true, firewallOn: true, secureBoot: true, antivirusOn: true, passwordSet: true, jailbroken: false };
  return [
    { id: "dev-nora-laptop", displayName: "NORA-LT01", platform: "Windows", osVersion: "10.0.26100", ownerId: "user-nora", joinType: "Microsoft Entra joined", managed: true, state: { ...ok } },
    { id: "dev-victor-pc", displayName: "VICTOR-PC", platform: "Windows", osVersion: "10.0.19045", ownerId: "user-victor", joinType: "Microsoft Entra hybrid joined", managed: true, state: { ...ok, encrypted: false } },
    { id: "dev-admin-mac", displayName: "Lab Admin's MacBook", platform: "macOS", osVersion: "15.2", ownerId: "user-admin", joinType: "Microsoft Entra registered", managed: true, state: { ...ok } },
    { id: "dev-riley-iphone", displayName: "Riley's iPhone", platform: "iOS", osVersion: "18.1", ownerId: "user-riley", joinType: "Microsoft Entra registered", managed: false, state: { ...ok } },
  ];
}

export function defaultCompliancePolicies(): CompliancePolicy[] {
  return [{
    id: "cp-windows", name: "Windows baseline", platform: "Windows", assignments: [ALL_USERS], graceDays: 0,
    settings: { minOsVersion: "10.0.19045", requireEncryption: true, requireSecureBoot: true, requireFirewall: true },
  }];
}

/** Directories saved before devices existed get the sample devices and policy. */
export const devicesOf = (d: Directory): Device[] => d.devices ?? defaultDevices();
export const compliancePoliciesOf = (d: Directory): CompliancePolicy[] => d.compliancePolicies ?? defaultCompliancePolicies();
export const noPolicyMarkingOf = (d: Directory): NoPolicyMarking => d.noPolicyMarkedAs ?? "Compliant";

// ---- Evaluation ----

/** Compare dotted numeric versions; missing parts count as 0. Returns <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.trim().split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.trim().split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}
export const isVersion = (v: string) => /^\d+(\.\d+){0,3}$/.test(v.trim());

/** Policies that target this device: same platform, and assigned to all users/devices, its primary user (or their groups) or the device (or its groups). */
export function policiesForDevice(d: Directory, device: Device): CompliancePolicy[] {
  const userTargets = device.ownerId ? principalIds(d, device.ownerId) : [];
  const deviceTargets = principalIds(d, device.id);
  return compliancePoliciesOf(d).filter((p) => p.platform === device.platform && p.assignments.some((a) =>
    a === ALL_DEVICES || (a === ALL_USERS && !!device.ownerId) || userTargets.includes(a) || deviceTargets.includes(a)));
}

/** Settings of a policy that the device fails, in Intune's wording. */
export function settingFailures(policy: CompliancePolicy, device: Device): string[] {
  const s = policy.settings;
  const labels = SETTING_LABELS[device.platform];
  const out: string[] = [];
  const fail = (key: ComplianceSettingKey, why: string) => { if (labels[key]) out.push(`${labels[key]}: ${why}`); };
  if (s.minOsVersion && compareVersions(device.osVersion, s.minOsVersion) < 0) fail("minOsVersion", `${device.osVersion} is earlier than ${s.minOsVersion}`);
  if (s.maxOsVersion && compareVersions(device.osVersion, s.maxOsVersion) > 0) fail("maxOsVersion", `${device.osVersion} is later than ${s.maxOsVersion}`);
  if (s.requireEncryption && !device.state.encrypted) fail("requireEncryption", "the device isn't encrypted");
  if (s.requireSecureBoot && !device.state.secureBoot) fail("requireSecureBoot", "Secure Boot is off");
  if (s.requireFirewall && !device.state.firewallOn) fail("requireFirewall", "the firewall is off");
  if (s.requireAntivirus && !device.state.antivirusOn) fail("requireAntivirus", "antivirus is off or out of date");
  if (s.requirePassword && !device.state.passwordSet) fail("requirePassword", "no password or passcode is set");
  if (s.blockJailbroken && device.state.jailbroken) fail("blockJailbroken", device.platform === "Android" ? "the device is rooted" : "the device is jailbroken");
  return out;
}

export type PolicyStatus = "Compliant" | "InGracePeriod" | "NonCompliant";
const SEVERITY: Record<PolicyStatus, number> = { Compliant: 3, InGracePeriod: 4, NonCompliant: 5 };

export interface PolicyResult { policy: CompliancePolicy; status: PolicyStatus; failures: string[] }

export type ComplianceState = "Compliant" | "In grace period" | "Not compliant" | "Not managed";

export interface DeviceCompliance {
  state: ComplianceState;
  /** What Microsoft Entra ID's isCompliant would say: undefined (N/A) for devices Intune doesn't manage. */
  isCompliant: boolean | undefined;
  policies: PolicyResult[];
  /** Plain-English reason for the state. */
  reason: string;
}

export function evaluateDevice(d: Directory, device: Device): DeviceCompliance {
  if (!device.managed) {
    return { state: "Not managed", isCompliant: undefined, policies: [], reason: "The device isn't enrolled in Intune, so it has no compliance state. A \"Require device to be marked as compliant\" control can't be met from it." };
  }
  const policies = policiesForDevice(d, device).map((policy): PolicyResult => {
    const failures = settingFailures(policy, device);
    const status: PolicyStatus = failures.length === 0 ? "Compliant" : policy.graceDays > (device.daysNoncompliant ?? 0) ? "InGracePeriod" : "NonCompliant";
    return { policy, status, failures };
  });
  if (policies.length === 0) {
    const marked = noPolicyMarkingOf(d);
    return {
      state: marked, isCompliant: marked === "Compliant", policies,
      reason: `No compliance policy is assigned to this device, so the tenant setting "Mark devices with no compliance policy assigned as" decides: ${marked}.`,
    };
  }
  const worst = policies.reduce<PolicyStatus>((w, r) => (SEVERITY[r.status] > SEVERITY[w] ? r.status : w), "Compliant");
  const state: ComplianceState = worst === "Compliant" ? "Compliant" : worst === "InGracePeriod" ? "In grace period" : "Not compliant";
  const reason = worst === "Compliant"
    ? `Meets all ${policies.length} assigned polic${policies.length === 1 ? "y" : "ies"}.`
    : worst === "InGracePeriod"
      ? "Fails a policy but is still inside that policy's grace period, so it keeps access until the grace period ends."
      : "Fails at least one assigned policy and has no grace period left. The most severe policy status wins.";
  // Devices in the grace period still count as compliant for Conditional Access (Learn monitor-policy).
  return { state, isCompliant: worst !== "NonCompliant", policies, reason };
}

// ---- Validation ----

export interface DeviceIssue { severity: "error" | "warning"; resource: string; message: string }

export function deviceIssues(d: Directory): DeviceIssue[] {
  const issues: DeviceIssue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });
  const userIds = new Set(d.users.map((u) => u.id));
  const groupIds = new Set(d.groups.map((g) => g.id));
  for (const dev of devicesOf(d)) {
    const label = `Device ${dev.displayName || dev.id}`;
    if (!dev.displayName.trim()) err(label, "A device needs a name.");
    if (!isVersion(dev.osVersion)) err(label, `${dev.osVersion || "(empty)"} isn't an OS version like 10.0.26100.`);
    if (dev.joinType === "Microsoft Entra hybrid joined" && dev.platform !== "Windows") err(label, "Only Windows devices joined to on-premises Active Directory can be Microsoft Entra hybrid joined.");
    if (dev.joinType === "Microsoft Entra joined" && (dev.platform === "iOS" || dev.platform === "Android")) err(label, `${dev.platform} devices can only be Microsoft Entra registered. Microsoft Entra join supports Windows and macOS.`);
    if (dev.ownerId && !userIds.has(dev.ownerId)) warn(label, "Its primary user was deleted.");
    if (dev.daysNoncompliant !== undefined && (!Number.isInteger(dev.daysNoncompliant) || dev.daysNoncompliant < 0)) err(label, "Days out of compliance must be a whole number of 0 or more.");
  }
  const policyNames = new Set<string>();
  for (const p of compliancePoliciesOf(d)) {
    const label = `Compliance policy ${p.name || p.id}`;
    if (!p.name.trim()) err(label, "A compliance policy needs a name.");
    const key = p.name.trim().toLowerCase();
    if (policyNames.has(key)) err(label, `Another compliance policy is already named ${p.name}.`);
    policyNames.add(key);
    const offered = SETTING_LABELS[p.platform];
    for (const [k, v] of Object.entries(p.settings) as [ComplianceSettingKey, unknown][]) {
      if (v === undefined || v === false || v === "") continue;
      if (!offered[k]) err(label, `${k} isn't offered in ${p.platform} compliance policies.`);
    }
    for (const k of ["minOsVersion", "maxOsVersion"] as const) {
      const v = p.settings[k];
      if (v && !isVersion(v)) err(label, `${offered[k] ?? k}: ${v} isn't a version like 10.0.19045.`);
    }
    if (p.settings.minOsVersion && p.settings.maxOsVersion && isVersion(p.settings.minOsVersion) && isVersion(p.settings.maxOsVersion) && compareVersions(p.settings.minOsVersion, p.settings.maxOsVersion) > 0) {
      err(label, "The minimum OS version is later than the maximum, so no device could comply.");
    }
    if (!Number.isInteger(p.graceDays) || p.graceDays < 0 || p.graceDays > 365) err(label, "Mark device noncompliant: the schedule must be 0 to 365 days.");
    if (p.assignments.length === 0) warn(label, "It isn't assigned to any group, so it evaluates no devices.");
    for (const a of p.assignments) {
      if (a !== ALL_USERS && a !== ALL_DEVICES && !userIds.has(a) && !groupIds.has(a)) warn(label, "One of its assigned groups was deleted.");
    }
  }
  return issues;
}
