// Identity part 2d: Microsoft Entra Conditional Access, evaluated against a simulated sign-in.
//
// Rules, from Learn:
// - concept-conditional-access-policies: "All assignments are logically combined using AND ... all
//   assignments must be satisfied to trigger a policy." "Multiple Conditional Access policies can
//   apply to an individual user at any time. In this case, all applicable policies must be
//   satisfied." "If there's a policy that is configured with the block grant control, enforcement
//   stops here and the user is blocked." Grant controls: "By default, multiple controls require
//   all"; the other option is "Require one of the selected controls".
// - concept-conditional-access-users-groups: when a user or group is both included and excluded,
//   "an exclude action overrides an include action in policy".
// - concept-conditional-access-conditions: device platforms are Android, iOS, Windows, macOS and
//   Linux; an unconfigured platform condition "applies to all device platforms"; new policies
//   "apply to all client app types even if the client apps condition isn't configured". Client
//   apps: Browser, Mobile apps and desktop clients (modern), Exchange ActiveSync, Other clients (legacy).
// - concept-assignment-network: network options "Any network or location", "All trusted networks
//   and locations", "Selected networks and locations" (user must connect from one of them); with
//   Any you can exclude locations. IP range named locations: public ranges in CIDR, optionally
//   "Mark as trusted location"; "Only CIDR masks greater than /8 are allowed"; at most 195 named
//   locations and 2000 ranges each. Country locations resolve the sign-in IP to a country.
// - what-if-tool: "Only policies that are enabled or in report-only mode are included in an
//   evaluation run"; for a policy that doesn't apply, "the reason represents the first condition
//   that wasn't satisfied"; applying policies list the grant controls that must be satisfied.
// - Require device to be marked as compliant needs Intune's compliance state (devices.ts:
//   evaluateDevice().isCompliant; unmanaged and unregistered devices can't meet it).
// - Error codes (entra/identity-platform/reference-error-codes): AADSTS53000 DeviceNotCompliant,
//   AADSTS53001 DeviceNotDomainJoined, AADSTS53003 BlockedByConditionalAccess.
//
// Simplifications: sign-in risk, user risk, authentication strengths, session controls, device
// filters, GPS country locations, IPv6 and Global Secure Access compliant networks aren't modelled.
// MFA is assumed to be registered: an MFA requirement means the user is prompted and can pass.

import type { Directory } from "./identity";
import { principalIds, principalName } from "./identity";
import { devicesOf, evaluateDevice, type DevicePlatform } from "./devices";
import { cidrContains, ipToInt } from "../shared/ip";

export type CaPolicyState = "On" | "Off" | "Report-only";
export type CaPlatform = DevicePlatform | "Linux";
export const CA_PLATFORMS: CaPlatform[] = ["Android", "iOS", "Windows", "macOS", "Linux"];
export type CaClientApp = "Browser" | "Mobile apps and desktop clients" | "Exchange ActiveSync clients" | "Other clients";
export const CA_CLIENT_APPS: CaClientApp[] = ["Browser", "Mobile apps and desktop clients", "Exchange ActiveSync clients", "Other clients"];
export type GrantControl = "mfa" | "compliantDevice" | "hybridJoined";
export const GRANT_LABELS: Record<GrantControl, string> = {
  mfa: "Require multifactor authentication",
  compliantDevice: "Require device to be marked as compliant",
  hybridJoined: "Require Microsoft Entra hybrid joined device",
};

/** Target resources (cloud apps) offered in the lab. */
export const CA_APPS = [
  { id: "azure-management", name: "Windows Azure Service Management API", hint: "Azure portal, Azure CLI, Azure PowerShell, ARM" },
  { id: "office-365", name: "Office 365", hint: "Exchange Online, SharePoint, Teams" },
  { id: "admin-portals", name: "Microsoft Admin Portals", hint: "Microsoft 365 admin center, Entra admin center" },
] as const;
export const ALL_RESOURCES = "All";
export const caAppName = (id: string) => (id === ALL_RESOURCES ? "All resources" : CA_APPS.find((a) => a.id === id)?.name ?? "Unknown app");

/** Special location targets. */
export const ANY_LOCATION = "AllLocations";
export const ALL_TRUSTED = "AllTrusted";

export interface NamedLocation {
  id: string;
  name: string;
  /** IP ranges location: public IPv4 CIDRs. */
  ipRanges?: string[];
  /** Countries/regions location: ISO 3166 two-letter codes. */
  countries?: string[];
  /** IP range locations only. */
  trusted?: boolean;
}

export interface CaPolicy {
  id: string;
  name: string;
  state: CaPolicyState;
  /** User or group ids, or ALL_USERS ("all-users"). */
  includeUsers: string[];
  excludeUsers: string[];
  /** App ids or ALL_RESOURCES. */
  includeApps: string[];
  excludeApps: string[];
  /** Undefined = not configured (all platforms). */
  platforms?: { include: (CaPlatform | "any")[]; exclude: CaPlatform[] };
  /** Undefined = not configured (any location). Include: ANY_LOCATION, ALL_TRUSTED or location ids. */
  locations?: { include: string[]; exclude: string[] };
  /** Undefined = all client apps. */
  clientApps?: CaClientApp[];
  /** Block access, or grant access with controls. */
  block: boolean;
  controls: GrantControl[];
  operator: "AND" | "OR";
}

export interface SignIn {
  userId: string;
  appId: string;
  /** A device registered in the tenant, or undefined for an unregistered device. */
  deviceId?: string;
  /** Used when no device is given (registered devices report their own platform). */
  platform: CaPlatform;
  ip: string;
  /** Country the IP resolves to (two letters). */
  country: string;
  clientApp: CaClientApp;
}

const ALL_USERS = "all-users";

export const caPoliciesOf = (d: Directory): CaPolicy[] => d.caPolicies ?? [];
export const namedLocationsOf = (d: Directory): NamedLocation[] => d.namedLocations ?? [];

export function defaultNamedLocations(): NamedLocation[] {
  return [
    { id: "loc-office", name: "Head office", ipRanges: ["203.0.113.0/24"], trusted: true },
    { id: "loc-blocked", name: "Blocked countries", countries: ["KP"] },
  ];
}

export function defaultCaPolicies(): CaPolicy[] {
  return [
    {
      id: "ca-mfa-admins", name: "Require MFA for Azure management", state: "On",
      includeUsers: [ALL_USERS], excludeUsers: [], includeApps: ["azure-management"], excludeApps: [],
      locations: { include: [ANY_LOCATION], exclude: [ALL_TRUSTED] },
      block: false, controls: ["mfa"], operator: "AND",
    },
    {
      id: "ca-compliant", name: "Require compliant device for Network Team", state: "Report-only",
      includeUsers: ["grp-network"], excludeUsers: [], includeApps: [ALL_RESOURCES], excludeApps: [],
      block: false, controls: ["compliantDevice"], operator: "AND",
    },
    {
      id: "ca-legacy", name: "Block legacy authentication", state: "On",
      includeUsers: [ALL_USERS], excludeUsers: [], includeApps: [ALL_RESOURCES], excludeApps: [],
      clientApps: ["Exchange ActiveSync clients", "Other clients"],
      block: true, controls: [], operator: "AND",
    },
  ];
}

export function newCaPolicy(id: string, name: string): CaPolicy {
  return { id, name, state: "Report-only", includeUsers: [], excludeUsers: [], includeApps: [], excludeApps: [], block: false, controls: ["mfa"], operator: "AND" };
}

// ---- Sign-in facts ----

export const isIpv4 = (s: string) => { try { ipToInt(s.trim()); return true; } catch { return false; } };

/** Named locations the sign-in comes from: IP ranges containing the IP, and country lists with its country. */
export function signInLocations(d: Directory, s: Pick<SignIn, "ip" | "country">): NamedLocation[] {
  return namedLocationsOf(d).filter((l) =>
    (l.ipRanges ?? []).some((r) => { try { return cidrContains(r, s.ip.trim()); } catch { return false; } }) ||
    (l.countries ?? []).includes(s.country.trim().toUpperCase()));
}

export const locationTargetName = (d: Directory, id: string) =>
  id === ANY_LOCATION ? "Any network or location" : id === ALL_TRUSTED ? "All trusted networks and locations" : namedLocationsOf(d).find((l) => l.id === id)?.name ?? "Deleted location";

export const userTargetName = (d: Directory, id: string) => (id === ALL_USERS ? "All users" : principalName(d, id));

/** The device platform Conditional Access sees: a registered device's own OS, otherwise the one given. */
export function signInPlatform(d: Directory, s: SignIn): CaPlatform {
  const dev = s.deviceId ? devicesOf(d).find((x) => x.id === s.deviceId) : undefined;
  return dev?.platform ?? s.platform;
}

// ---- Evaluation ----

export interface ControlCheck { control: GrantControl; met: boolean; detail: string }

export interface PolicyEvaluation {
  policy: CaPolicy;
  applies: boolean;
  /** Why it doesn't apply: the first condition that wasn't satisfied (as the What If tool reports). */
  reason?: string;
  /** For applying grant policies: each control and whether this sign-in meets it. */
  checks: ControlCheck[];
  /** Applying policies: "block", "mfa" (satisfied by prompting), "grant" or "fail" (a device control isn't met). */
  result?: "block" | "mfa" | "grant" | "fail";
}

export type SignInOutcome = "Granted" | "Granted after MFA" | "Blocked";

export interface SignInResult {
  outcome: SignInOutcome;
  /** Error shown to the user when blocked, with the AADSTS code. */
  error?: string;
  /** Plain-English explanation. */
  summary: string;
  /** Every policy that is On or Report-only, in name order. */
  evaluations: PolicyEvaluation[];
}

function matchesUsers(d: Directory, p: CaPolicy, userId: string): string | undefined {
  const ids = principalIds(d, userId);
  const hit = (list: string[]) => list.some((x) => x === ALL_USERS || ids.includes(x));
  if (!hit(p.includeUsers)) return "User: not included in the policy's users and groups.";
  if (hit(p.excludeUsers)) return "User: excluded (an exclusion overrides an inclusion).";
  return undefined;
}

function matchesApps(p: CaPolicy, appId: string): string | undefined {
  const hit = (list: string[]) => list.some((x) => x === ALL_RESOURCES || x === appId);
  if (!hit(p.includeApps)) return `Target resources: ${caAppName(appId)} isn't included.`;
  if (hit(p.excludeApps)) return `Target resources: ${caAppName(appId)} is excluded.`;
  return undefined;
}

function matchesPlatform(p: CaPolicy, platform: CaPlatform): string | undefined {
  if (!p.platforms) return undefined;
  const inc = p.platforms.include.includes("any") || p.platforms.include.includes(platform);
  if (!inc) return `Device platforms: ${platform} isn't included.`;
  if (p.platforms.exclude.includes(platform)) return `Device platforms: ${platform} is excluded.`;
  return undefined;
}

function matchesLocation(d: Directory, p: CaPolicy, s: SignIn): string | undefined {
  if (!p.locations) return undefined;
  const here = signInLocations(d, s);
  const hit = (id: string) => id === ANY_LOCATION || (id === ALL_TRUSTED ? here.some((l) => l.trusted) : here.some((l) => l.id === id));
  if (!p.locations.include.some(hit)) return `Network: ${s.ip} isn't in an included location.`;
  const ex = p.locations.exclude.find(hit);
  if (ex) return `Network: ${s.ip} is in an excluded location (${locationTargetName(d, ex)}).`;
  return undefined;
}

function matchesClientApp(p: CaPolicy, app: CaClientApp): string | undefined {
  if (!p.clientApps) return undefined;
  return p.clientApps.includes(app) ? undefined : `Client apps: ${app} isn't selected.`;
}

export function checkControl(d: Directory, s: SignIn, control: GrantControl): ControlCheck {
  const dev = s.deviceId ? devicesOf(d).find((x) => x.id === s.deviceId) : undefined;
  if (control === "mfa") return { control, met: true, detail: "The user is prompted for multifactor authentication." };
  if (!dev) return { control, met: false, detail: "The sign-in comes from an unregistered device, so Microsoft Entra ID has no device state for it." };
  if (control === "compliantDevice") {
    const c = evaluateDevice(d, dev);
    if (c.isCompliant === true) return { control, met: true, detail: `${dev.displayName} is ${c.state === "In grace period" ? "in its grace period (still counts as compliant)" : "compliant"}.` };
    return { control, met: false, detail: c.isCompliant === undefined ? `${dev.displayName} isn't managed by Intune, so it has no compliance state.` : `${dev.displayName} is marked not compliant by Intune.` };
  }
  return dev.joinType === "Microsoft Entra hybrid joined"
    ? { control, met: true, detail: `${dev.displayName} is Microsoft Entra hybrid joined.` }
    : { control, met: false, detail: `${dev.displayName} is ${dev.joinType}, not hybrid joined.` };
}

export function evaluatePolicy(d: Directory, p: CaPolicy, s: SignIn): PolicyEvaluation {
  const reason = matchesUsers(d, p, s.userId) ?? matchesApps(p, s.appId) ?? matchesPlatform(p, signInPlatform(d, s)) ?? matchesLocation(d, p, s) ?? matchesClientApp(p, s.clientApp);
  if (reason) return { policy: p, applies: false, reason, checks: [] };
  if (p.block) return { policy: p, applies: true, checks: [], result: "block" };
  const checks = p.controls.map((c) => checkControl(d, s, c));
  const deviceChecks = checks.filter((c) => c.control !== "mfa");
  const hasMfa = p.controls.includes("mfa");
  let result: PolicyEvaluation["result"];
  if (p.operator === "OR" && checks.length > 1) {
    // One control is enough: a met device control avoids the MFA prompt.
    result = deviceChecks.some((c) => c.met) ? "grant" : hasMfa ? "mfa" : "fail";
  } else {
    result = deviceChecks.some((c) => !c.met) ? "fail" : hasMfa ? "mfa" : "grant";
  }
  return { policy: p, applies: true, checks, result };
}

export function evaluateSignIn(d: Directory, s: SignIn): SignInResult {
  const evaluations = caPoliciesOf(d).filter((p) => p.state !== "Off")
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => evaluatePolicy(d, p, s));
  const enforced = evaluations.filter((e) => e.applies && e.policy.state === "On");
  const user = principalName(d, s.userId);
  if (enforced.length === 0) {
    return { outcome: "Granted", evaluations, summary: `No enabled Conditional Access policy applies, so ${user} signs in with just their password.` };
  }
  const blocker = enforced.find((e) => e.result === "block");
  if (blocker) {
    return { outcome: "Blocked", evaluations, error: "AADSTS53003: BlockedByConditionalAccess. Access has been blocked by Conditional Access policies. The access policy does not allow token issuance.", summary: `"${blocker.policy.name}" blocks access, and a block wins over every other policy.` };
  }
  const failed = enforced.find((e) => e.result === "fail");
  if (failed) {
    const missing = failed.checks.find((c) => !c.met)!;
    const error = missing.control === "hybridJoined"
      ? "AADSTS53001: DeviceNotDomainJoined. Conditional Access policy requires a domain joined device, and the device isn't domain joined."
      : "AADSTS53000: DeviceNotCompliant. Conditional Access policy requires a compliant device, and the device isn't compliant.";
    return { outcome: "Blocked", evaluations, error, summary: `"${failed.policy.name}" requires something this sign-in can't provide: ${missing.detail} Every applying policy must be satisfied.` };
  }
  if (enforced.some((e) => e.result === "mfa")) {
    return { outcome: "Granted after MFA", evaluations, summary: `${enforced.length} polic${enforced.length === 1 ? "y applies" : "ies apply"}; ${user} completes multifactor authentication and gets access.` };
  }
  return { outcome: "Granted", evaluations, summary: `${enforced.length} polic${enforced.length === 1 ? "y applies" : "ies apply"} and the device meets every control, so ${user} gets access.` };
}

// ---- Portal sign-in ----

/**
 * The public IP the simulated portal sign-in (account menu) comes from: 198.51.100.10 is in
 * TEST-NET-2 (RFC 5737), outside the sample "Head office" trusted range, in GB.
 */
export const PORTAL_SIGNIN_IP = "198.51.100.10";
export const PORTAL_SIGNIN_COUNTRY = "GB";

/**
 * The device a user signs in to the portal from: their primary-user device, a computer
 * (Windows or macOS) before a phone, managed before unmanaged. Users with no device sign in
 * from an unregistered Windows PC.
 */
export function portalDevice(d: Directory, userId: string) {
  const own = devicesOf(d).filter((x) => x.ownerId === userId);
  const rank = (x: (typeof own)[number]) => (x.platform === "Windows" || x.platform === "macOS" ? 0 : 2) + (x.managed ? 0 : 1);
  return [...own].sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * Signing in to the Azure portal is a sign-in to Windows Azure Service Management API in a
 * browser (Learn concept-conditional-access-cloud-apps: the API covers the Azure portal, Azure
 * CLI and Azure PowerShell), so this is what Conditional Access evaluates for the account menu.
 */
export function portalSignIn(d: Directory, userId: string): SignIn {
  const dev = portalDevice(d, userId);
  return { userId, appId: "azure-management", deviceId: dev?.id, platform: dev?.platform ?? "Windows", ip: PORTAL_SIGNIN_IP, country: PORTAL_SIGNIN_COUNTRY, clientApp: "Browser" };
}

// ---- Validation ----

export interface CaIssue { severity: "error" | "warning"; resource: string; message: string }

export function caIssues(d: Directory): CaIssue[] {
  const issues: CaIssue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });
  const locs = namedLocationsOf(d);
  if (locs.length > 195) err("Named locations", "No more than 195 named locations.");
  const locNames = new Set<string>();
  for (const l of locs) {
    const label = `Named location ${l.name || l.id}`;
    if (!l.name.trim()) err(label, "A named location needs a name.");
    const key = l.name.trim().toLowerCase();
    if (locNames.has(key)) err(label, `Another named location is already named ${l.name}.`);
    locNames.add(key);
    if (l.ipRanges) {
      if (l.ipRanges.length === 0) err(label, "Add at least one IP range.");
      if (l.ipRanges.length > 2000) err(label, "No more than 2000 IP ranges per named location.");
      for (const r of l.ipRanges) {
        const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(r.trim());
        if (!m || !isIpv4(m[1]) || Number(m[2]) > 32) err(label, `${r} isn't an IPv4 range in CIDR notation, like 203.0.113.0/24.`);
        else if (Number(m[2]) <= 8) err(label, `${r}: only CIDR masks greater than /8 are allowed.`);
      }
    }
    if (l.countries) {
      if (l.countries.length === 0) err(label, "Add at least one country or region.");
      for (const c of l.countries) if (!/^[A-Z]{2}$/.test(c)) err(label, `${c} isn't a two-letter country code.`);
      if (l.trusted) err(label, "Only IP ranges locations can be marked as trusted.");
    }
  }
  const userIds = new Set([ALL_USERS, ...d.users.map((u) => u.id), ...d.groups.map((g) => g.id)]);
  const locIds = new Set([ANY_LOCATION, ALL_TRUSTED, ...locs.map((l) => l.id)]);
  const names = new Set<string>();
  for (const p of caPoliciesOf(d)) {
    const label = `Conditional Access policy ${p.name || p.id}`;
    if (!p.name.trim()) err(label, "A policy needs a name.");
    const key = p.name.trim().toLowerCase();
    if (names.has(key)) err(label, `Another policy is already named ${p.name}.`);
    names.add(key);
    if (!p.block && p.controls.length === 0) err(label, "Grant: select Block access, or at least one control to grant access with.");
    if (p.locations && p.locations.include.length === 0) err(label, "Network: select at least one network or location to include.");
    if (p.platforms && p.platforms.include.length === 0) err(label, "Device platforms: select at least one platform to include.");
    if (p.clientApps && p.clientApps.length === 0) err(label, "Client apps: select at least one client app.");
    if (p.includeUsers.length === 0) warn(label, "No users or groups are included, so it applies to nobody.");
    if (p.includeApps.length === 0) warn(label, "No target resources are included, so it applies to nothing.");
    if ([...p.includeUsers, ...p.excludeUsers].some((x) => !userIds.has(x))) warn(label, "One of its users or groups was deleted.");
    if (p.locations && [...p.locations.include, ...p.locations.exclude].some((x) => !locIds.has(x))) warn(label, "One of its named locations was deleted.");
    if (p.state === "On" && p.block && p.includeUsers.includes(ALL_USERS) && p.excludeUsers.length === 0 && p.includeApps.includes(ALL_RESOURCES) && !p.locations && !p.platforms && !p.clientApps) {
      warn(label, "Don't lock yourself out: this blocks every user from everything. Exclude an emergency access account.");
    }
  }
  return issues;
}
