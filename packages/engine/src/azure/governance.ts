// Governance part 1: the resource hierarchy (tenant root group, management groups, subscriptions).
//
// Learn (governance/management-groups/overview):
// - "A single directory can support 10,000 management groups."
// - "A management group tree can support up to six levels of depth. This limit doesn't include the
//   root level or the subscription level."
// - Root group: "By default, the root management group's display name is Tenant root group ... The ID
//   is the same value as the Microsoft Entra tenant ID." It "can't be moved or deleted". "No one has
//   default access to the root management group. Microsoft Entra Global Administrators are the only
//   users who can elevate themselves to gain access."
// - "New subscriptions automatically default to the root management group when they're created."
// - "Any Azure role can be assigned to a management group that inherits down the hierarchy to the
//   resources." Scope: /providers/Microsoft.Management/managementGroups/{groupId}.
// Learn (management-groups/create): "Any Microsoft Entra ID user in the tenant can create a management
// group without the management group write permission ... if hierarchy protection isn't enabled. This
// new management group becomes a child of the Root Management Group ... and the creator is given an
// Owner role assignment." The ID "isn't editable after creation"; the display name can change anytime.
// Learn (resource-name-rules, Microsoft.Management/managementgroups): 1-90 characters, "Alphanumerics,
// hyphens, underscores, periods, and parentheses. Start with a letter or number. Can't end with period."
// Learn (management-groups/manage): to delete, "There are no child management groups or subscriptions
// under the management group"; "A subscription can have only one parent management group."
// Hierarchy protection settings (require authorization, default management group) aren't modelled:
// they are off, as in a new tenant.

import type { Topology } from "./types";
import type { Issue } from "./validate";

/** The lab tenant's id, which is also the root management group's id. */
export const TENANT_ID = "6d1f3c2a-8b4e-4f7a-9c5d-2e8b1a7f4c30";
export const ROOT_MG_DEFAULT_NAME = "Tenant Root Group";
/** Root scope ("/"), where a Global Administrator's elevated User Access Administrator assignment lives (Learn elevate-access-global-admin). */
export const ROOT_SCOPE = "/";
export const LAB_SUBSCRIPTION_ID = "00000000-0000-0000-0000-000000000000";
const LAB_SUBSCRIPTION_NAME = "PacketWalk Lab";
/** The resource group every resource is in unless it says otherwise. */
export const LAB_RESOURCE_GROUP = "rg-packetwalk";

export const MG_LIMIT = 10000;
export const MG_MAX_DEPTH = 6;

export interface ManagementGroup {
  /** The management group ID (its name in ARM). Can't change after creation. */
  id: string;
  displayName: string;
  /** Parent management group id; absent = the tenant root group. */
  parentId?: string;
}

export interface Subscription {
  id: string;
  name: string;
  /** Parent management group id; absent = the tenant root group. */
  parentId?: string;
}

/**
 * A resource group. Learn (resource-name-rules, Microsoft.Resources/resourcegroups): scope subscription,
 * 1-90 characters, underscores, hyphens, periods, parentheses and letters or digits, can't end with a period.
 * Learn (manage-resource-groups-portal): "the resource group stores metadata about the resources ... you
 * specify a location for the resource group"; its resources can be in other regions.
 */
export interface ResourceGroup {
  subscriptionId: string;
  name: string;
  /** Where the group's metadata lives. Absent = the lab region. */
  location?: string;
}

/**
 * Where a resource lives: optional fields on any resource object (like tags and location). Absent =
 * the lab subscription and rg-packetwalk, so older saves keep every resource where it was.
 */
export interface Placement {
  subscriptionId?: string;
  resourceGroup?: string;
}

export interface Governance {
  /** Display name of the tenant root group. Absent = "Tenant Root Group". */
  rootDisplayName?: string;
  managementGroups: ManagementGroup[];
  /** Absent or empty = the lab's one subscription under the root group. */
  subscriptions?: Subscription[];
  /** Resource groups. Absent = the lab subscription's rg-packetwalk only. */
  resourceGroups?: ResourceGroup[];
  /** Azure Policy assignments (policy.ts). Absent = none. */
  policyAssignments?: import("./policy").PolicyAssignment[];
}

export const mgScope = (id: string) => `/providers/Microsoft.Management/managementGroups/${id}`;
export const subscriptionScope = (id: string) => `/subscriptions/${id}`;
export const rootMgScope = () => mgScope(TENANT_ID);

export function defaultGovernance(): Governance {
  return { managementGroups: [], subscriptions: [{ id: LAB_SUBSCRIPTION_ID, name: LAB_SUBSCRIPTION_NAME }] };
}

export function governanceOf(t: Topology): Governance {
  return t.governance ?? defaultGovernance();
}

export function subscriptionsOf(t: Topology): Subscription[] {
  const subs = governanceOf(t).subscriptions;
  return subs && subs.length ? subs : [{ id: LAB_SUBSCRIPTION_ID, name: LAB_SUBSCRIPTION_NAME }];
}

export const LAB_SUBSCRIPTION = LAB_SUBSCRIPTION_ID;

export function resourceGroupsOf(t: Topology): ResourceGroup[] {
  return governanceOf(t).resourceGroups ?? [{ subscriptionId: LAB_SUBSCRIPTION_ID, name: LAB_RESOURCE_GROUP }];
}

export const rgScope = (subscriptionId: string, name: string) => `/subscriptions/${subscriptionId}/resourceGroups/${name}`;

/** A resource's subscription and resource group, with the lab defaults filled in. */
export function placementOf(r: unknown): { subscriptionId: string; resourceGroup: string } {
  const p = (r ?? {}) as Placement;
  return { subscriptionId: p.subscriptionId || LAB_SUBSCRIPTION_ID, resourceGroup: p.resourceGroup || LAB_RESOURCE_GROUP };
}

/** Is the resource in the lab's own rg-packetwalk (where pipelines deploy)? */
/**
 * A child resource created "with" a virtual network (a VPN or ExpressRoute gateway): the same subscription,
 * resource group and region. Learn (vpn-gateway/tutorial-create-gateway-portal): "The region for the gateway must
 * be the same as the virtual network", and the portal offers only the virtual networks of the subscription and
 * region selected for the gateway. PacketWalk keeps the VNet's resource group too.
 */
export function placementLike(r: unknown): { subscriptionId?: string; resourceGroup?: string; location?: string } {
  const x = (r ?? {}) as Placement & { location?: string };
  return { ...(x.subscriptionId ? { subscriptionId: x.subscriptionId } : {}), ...(x.resourceGroup ? { resourceGroup: x.resourceGroup } : {}), ...(x.location ? { location: x.location } : {}) };
}

export function inLabResourceGroup(r: unknown): boolean {
  const p = placementOf(r);
  return lc(p.subscriptionId) === lc(LAB_SUBSCRIPTION_ID) && lc(p.resourceGroup) === lc(LAB_RESOURCE_GROUP);
}

/** Resource group names are case-insensitive within a subscription. */
export function findResourceGroup(t: Topology, subscriptionId: string, name: string): ResourceGroup | undefined {
  return resourceGroupsOf(t).find((g) => lc(g.subscriptionId) === lc(subscriptionId) && lc(g.name) === lc(name));
}

export function subscriptionName(t: Topology, id: string): string {
  return subscriptionsOf(t).find((s) => lc(s.id) === lc(id))?.name ?? id;
}

/** Learn resource-name-rules for Microsoft.Resources/resourcegroups. `\p{L}`/`\p{Nd}` stand in for Char.IsLetterOrDigit. */
export function rgNameProblem(name: string): string | undefined {
  if (!name) return "The resource group name is required.";
  if (name.length > 90) return "A resource group name can be at most 90 characters.";
  if (!/^[\p{L}\p{Nd}_\-.()]+$/u.test(name)) return "A resource group name can only contain letters, digits, underscores, hyphens, periods and parentheses.";
  if (name.endsWith(".")) return "A resource group name can't end with a period.";
  return undefined;
}

/** A new simulated subscription id (a GUID shape), different from the ones in use. */
export function newSubscriptionId(t: Topology, seed: string): string {
  const used = new Set(subscriptionsOf(t).map((s) => lc(s.id)));
  const fnv = (text: string) => { let h = 2166136261; for (const ch of text) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, "0"); };
  for (let n = 0; ; n++) {
    const hex = [0, 1, 2, 3].map((i) => fnv(`${seed}#${n}#${i}`)).join("");
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    if (!used.has(id)) return id;
  }
}

export const rootDisplayName = (t: Topology) => governanceOf(t).rootDisplayName?.trim() || ROOT_MG_DEFAULT_NAME;
const lc = (s: string) => s.toLowerCase();

export function findManagementGroup(t: Topology, id: string): ManagementGroup | undefined {
  return governanceOf(t).managementGroups.find((g) => lc(g.id) === lc(id));
}
export const isRootMg = (id: string) => lc(id) === lc(TENANT_ID);

/** Display name of a management group id (the root included). */
export function mgDisplayName(t: Topology, id: string): string {
  if (isRootMg(id)) return rootDisplayName(t);
  const g = findManagementGroup(t, id);
  return g ? g.displayName || g.id : id;
}

/** A management group's parent id: the root for top-level groups, undefined for the root itself. */
export function mgParent(t: Topology, id: string): string | undefined {
  if (isRootMg(id)) return undefined;
  return findManagementGroup(t, id)?.parentId ?? TENANT_ID;
}

/** Management group ids from `id` (or a subscription's parent) up to the root. Stops on cycles. */
export function mgChain(t: Topology, id: string): string[] {
  const out: string[] = [];
  let cur: string | undefined = id;
  while (cur !== undefined && !out.some((x) => lc(x) === lc(cur!))) {
    out.push(cur);
    cur = mgParent(t, cur);
  }
  return out;
}

export function subscriptionParent(t: Topology, subscriptionId: string): string {
  return subscriptionsOf(t).find((s) => lc(s.id) === lc(subscriptionId))?.parentId ?? TENANT_ID;
}

const MG_SCOPE_RE = /^\/providers\/microsoft\.management\/managementgroups\/([^/]+)/i;
const SUB_SCOPE_RE = /^\/subscriptions\/([^/]+)/i;

/** The management group a scope string names, if it is one (or is under one, like a role assignment id). */
export function mgIdOfScope(scope: string): string | undefined {
  return MG_SCOPE_RE.exec(scope)?.[1];
}

/**
 * Management groups a scope sits under, nearest first, root last: for a subscription, resource group or
 * resource, its subscription's parent chain; for a management group, the group itself and its parents.
 */
export function mgAncestors(t: Topology, scope: string): string[] {
  const mg = mgIdOfScope(scope);
  if (mg) return mgChain(t, mg);
  const sub = SUB_SCOPE_RE.exec(scope)?.[1];
  return sub ? mgChain(t, subscriptionParent(t, sub)) : [];
}

/**
 * Does an assignment (or policy) at `outer` apply at `inner`? True when `outer` is `inner` or one of its
 * parents in the hierarchy: string parents for subscription > resource group > resource, management
 * groups through the tree, and root scope "/" over everything.
 */
export function scopeInherits(t: Topology, outer: string, inner: string): boolean {
  const o = lc(outer).replace(/\/$/, "");
  const i = lc(inner).replace(/\/$/, "");
  if (o === "") return true; // "/"
  if (i === o || i.startsWith(`${o}/`)) return true;
  const mg = mgIdOfScope(outer);
  if (!mg) return false;
  return mgAncestors(t, inner).some((x) => lc(x) === lc(mg));
}

/** Levels below the root (a top-level group is 1). */
export function mgDepth(t: Topology, id: string): number {
  return mgChain(t, id).length - 1;
}

/** Child management groups and subscriptions of a management group (root = the tenant id). */
export function mgChildren(t: Topology, id: string): { groups: ManagementGroup[]; subscriptions: Subscription[] } {
  const g = governanceOf(t);
  const parentOf = (p: string | undefined) => p ?? TENANT_ID;
  return {
    groups: g.managementGroups.filter((x) => lc(parentOf(x.parentId)) === lc(id)),
    subscriptions: subscriptionsOf(t).filter((s) => lc(parentOf(s.parentId)) === lc(id)),
  };
}

/** Every management group below `id` (not including it). */
export function mgDescendants(t: Topology, id: string): ManagementGroup[] {
  return governanceOf(t).managementGroups.filter((g) => mgChain(t, g.id).slice(1).some((x) => lc(x) === lc(id)));
}

/** How tall the subtree under (and including) a group is: a leaf group is 1. */
function subtreeHeight(t: Topology, id: string): number {
  const kids = mgChildren(t, id).groups;
  return 1 + (kids.length ? Math.max(...kids.map((k) => subtreeHeight(t, k.id))) : 0);
}

export function mgIdProblem(id: string): string | undefined {
  if (!id) return "The management group ID is required.";
  if (id.length > 90) return "The management group ID can be at most 90 characters.";
  if (!/^[A-Za-z0-9][A-Za-z0-9\-_.()]*$/.test(id)) return "The management group ID can contain letters, digits, hyphens, underscores, periods and parentheses, and must start with a letter or number.";
  if (id.endsWith(".")) return "The management group ID can't end with a period.";
  return undefined;
}

/**
 * Why moving a management group under `targetParentId` is impossible (shape only, not permissions):
 * the root can't move, a group can't go under itself or its descendants, and the tree can't get deeper
 * than six levels below the root.
 */
export function mgMoveProblem(t: Topology, id: string, targetParentId: string): string | undefined {
  if (isRootMg(id)) return "The root management group can't be moved.";
  if (!findManagementGroup(t, id)) return `Management group ${id} doesn't exist.`;
  if (!isRootMg(targetParentId) && !findManagementGroup(t, targetParentId)) return `Management group ${targetParentId} doesn't exist.`;
  if (mgChain(t, targetParentId).some((x) => lc(x) === lc(id))) return "A management group can't be moved under itself or one of its descendants.";
  if (mgDepth(t, targetParentId) + subtreeHeight(t, id) > MG_MAX_DEPTH) return `A management group tree can support up to ${MG_MAX_DEPTH} levels of depth below the root.`;
  return undefined;
}

/** Why a management group can't be deleted (shape only). */
export function mgDeleteProblem(t: Topology, id: string): string | undefined {
  if (isRootMg(id)) return "The root management group can't be deleted.";
  const kids = mgChildren(t, id);
  if (kids.groups.length || kids.subscriptions.length) return "There are child management groups or subscriptions under this management group. Move them before deleting it.";
  return undefined;
}

/** Validation for the hierarchy. */
export function governanceIssues(t: Topology): Issue[] {
  if (!t.governance) return [];
  const g = t.governance;
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const seen = new Set<string>();
  if (g.managementGroups.length > MG_LIMIT) err("Management groups", `A directory can support ${MG_LIMIT} management groups.`);
  for (const mg of g.managementGroups) {
    const label = `Management group ${mg.displayName || mg.id}`;
    const p = mgIdProblem(mg.id);
    if (p) err(label, p);
    if (isRootMg(mg.id) || seen.has(lc(mg.id))) err(label, `A management group with ID ${mg.id} already exists.`);
    seen.add(lc(mg.id));
    if (mg.parentId && !isRootMg(mg.parentId) && !g.managementGroups.some((x) => lc(x.id) === lc(mg.parentId!))) err(label, `Its parent management group ${mg.parentId} doesn't exist.`);
    else {
      const chain = mgChain(t, mg.id);
      if (!isRootMg(chain[chain.length - 1])) err(label, "Management groups can't be nested in a loop.");
      else if (chain.length - 1 > MG_MAX_DEPTH) err(label, `A management group tree can support up to ${MG_MAX_DEPTH} levels of depth below the root (this one is ${chain.length - 1} levels down).`);
    }
  }
  const subs = new Set<string>();
  for (const s of g.subscriptions ?? []) {
    const label = `Subscription ${s.name}`;
    if (!s.name.trim()) err("Subscription", "A subscription needs a name.");
    if (subs.has(lc(s.id))) err(label, `Another subscription has the ID ${s.id}.`);
    subs.add(lc(s.id));
    if (s.parentId && !isRootMg(s.parentId) && !findManagementGroup(t, s.parentId)) err(label, `Its parent management group ${s.parentId} doesn't exist.`);
  }
  const rgs = new Set<string>();
  for (const r of g.resourceGroups ?? []) {
    const label = `Resource group ${r.name}`;
    const p = rgNameProblem(r.name);
    if (p) err(label, p);
    if (!subscriptionsOf(t).some((s) => lc(s.id) === lc(r.subscriptionId))) err(label, `Its subscription ${r.subscriptionId} doesn't exist.`);
    const k = `${lc(r.subscriptionId)}/${lc(r.name)}`;
    // Learn: resource group names are unique within a subscription (case-insensitive, like every ARM name).
    if (rgs.has(k)) err(label, `A resource group named ${r.name} already exists in subscription ${subscriptionName(t, r.subscriptionId)}.`);
    rgs.add(k);
  }
  return issues;
}

/** The hierarchy as a flat, indented list (root first, groups then subscriptions), for tree views and pickers. */
export function hierarchyRows(t: Topology): { kind: "mg" | "subscription"; id: string; name: string; depth: number }[] {
  const out: { kind: "mg" | "subscription"; id: string; name: string; depth: number }[] = [];
  const walk = (id: string, depth: number, seen: Set<string>) => {
    if (seen.has(lc(id))) return;
    seen.add(lc(id));
    out.push({ kind: "mg", id, name: mgDisplayName(t, id), depth });
    const kids = mgChildren(t, id);
    for (const k of [...kids.groups].sort((a, b) => (a.displayName || a.id).localeCompare(b.displayName || b.id))) walk(k.id, depth + 1, seen);
    for (const s of kids.subscriptions) out.push({ kind: "subscription", id: s.id, name: s.name, depth: depth + 1 });
  };
  walk(TENANT_ID, 0, new Set());
  return out;
}
