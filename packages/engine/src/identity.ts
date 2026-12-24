// Identity part 1: a dummy tenant (users and groups) and Azure RBAC role assignments.
// Learn (role-based-access-control/overview): scopes are parent-child (subscription > resource
// group > resource) and assignments are inherited by child scopes; RBAC is additive (effective
// permissions are the sum of all assignments); assignments are transitive for groups; the allowed
// actions of a role are Actions minus NotActions. Deny assignments, conditions and data actions
// aren't modelled. Microsoft Entra directory roles (a separate system) are in entraRoles.ts.

import { movedResources } from "./move";
import type { Topology } from "./types";
import type { Issue } from "./validate";
import { defaultCompliancePolicies, defaultDevices, type CompliancePolicy, type Device, type NoPolicyMarking } from "./devices";
import { defaultCaPolicies, defaultNamedLocations, type CaPolicy, type NamedLocation } from "./conditionalAccess";
import { GLOBAL_ADMIN_ID, directoryRolesOf, type DirectoryRoleAssignment } from "./entraRoles";
import { policyActions, resourceLocation } from "./policy";
import {
  governanceOf, hierarchyRows, isRootMg, mgDisplayName, mgIdOfScope, mgScope, ROOT_SCOPE, rootMgScope, scopeInherits, subscriptionParent,
  subscriptionScope, subscriptionsOf, TENANT_ID, type Governance, placementOf, rgScope, resourceGroupsOf, subscriptionName, findResourceGroup,
} from "./governance";

export interface DirectoryUser {
  id: string;
  displayName: string;
  /** user@<tenant domain>. */
  userPrincipalName: string;
}

export interface DirectoryGroup {
  id: string;
  displayName: string;
  /** User or group ids. Nested groups are allowed and are transitive for RBAC. */
  members: string[];
  /** "Microsoft Entra roles can be assigned to the group". Immutable after creation (entraRoles.ts). */
  isAssignableToRole?: boolean;
}

/**
 * A service principal (an app registration's identity in the tenant), such as the one behind an
 * Azure Resource Manager service connection. Learn (azure-rm-endpoint): the automatic setup
 * "Assigns the application as a contributor to the selected subscription" (or resource group), and
 * at run time AuthorizationFailed names it as "The client '<ClientName>' with object id '<ObjectId>'".
 */
export interface ServicePrincipal {
  /** Object id. */
  id: string;
  displayName: string;
  /** Application (client) id. */
  appId: string;
  /** Workload identity federation (no secret) or a client secret. */
  credential: "federated" | "secret";
}

export interface RoleAssignment {
  id: string;
  /** A user or group id. If the principal is deleted the assignment stays ("Identity not found"). */
  principalId: string;
  /** A built-in role's definition id (GUID), as in ARM. */
  roleDefinitionId: string;
  /** ARM scope: /subscriptions/<id>, .../resourceGroups/<rg> or a resource id. */
  scope: string;
}

export interface Directory {
  tenantName: string;
  /** Initial domain, e.g. packetwalklab.onmicrosoft.com. */
  domain: string;
  users: DirectoryUser[];
  groups: DirectoryGroup[];
  roleAssignments: RoleAssignment[];
  /** Service principals (apps). Absent = none. */
  servicePrincipals?: ServicePrincipal[];
  /** Devices registered or joined to the tenant (devices.ts). Absent = the sample devices. */
  devices?: Device[];
  /** Intune-style device compliance policies. Absent = the sample Windows policy. */
  compliancePolicies?: CompliancePolicy[];
  /** Tenant-wide "Mark devices with no compliance policy assigned as". Absent = Compliant (Intune default). */
  noPolicyMarkedAs?: NoPolicyMarking;
  /** Conditional Access policies (conditionalAccess.ts). Absent = none, as in a new tenant. */
  caPolicies?: CaPolicy[];
  /** Conditional Access named locations. Absent = none. */
  namedLocations?: NamedLocation[];
  /** Microsoft Entra directory role assignments (entraRoles.ts). Absent = Lab Admin is Global Administrator. */
  directoryRoleAssignments?: DirectoryRoleAssignment[];
}

export interface RoleDefinition {
  id: string;
  name: string;
  description: string;
  actions: string[];
  notActions: string[];
}

// Built-in role definitions copied from Learn (role-based-access-control/built-in-roles/*).
// Ids: built-in-roles index. Actions/NotActions: privileged, general, networking and compute pages.
export const BUILT_IN_ROLES: RoleDefinition[] = [
  {
    id: "8e3af657-a8ff-443c-a75c-2fe8c4bcb635", name: "Owner",
    description: "Grants full access to manage all resources, including the ability to assign roles in Azure RBAC.",
    actions: ["*"], notActions: [],
  },
  {
    id: "b24988ac-6180-42a0-ab88-20f7382dd24c", name: "Contributor",
    description: "Grants full access to manage all resources, but does not allow you to assign roles in Azure RBAC, manage assignments in Azure Blueprints, or share image galleries.",
    actions: ["*"],
    notActions: [
      "Microsoft.Authorization/*/Delete", "Microsoft.Authorization/*/Write", "Microsoft.Authorization/elevateAccess/Action",
      "Microsoft.Blueprint/blueprintAssignments/write", "Microsoft.Blueprint/blueprintAssignments/delete", "Microsoft.Compute/galleries/share/action",
      "Microsoft.Purview/consents/write", "Microsoft.Purview/consents/delete", "Microsoft.Resources/deploymentStacks/manageDenySetting/action",
      "Microsoft.Subscription/cancel/action", "Microsoft.Subscription/enable/action",
    ],
  },
  { id: "acdd72a7-3385-48ef-bd42-f606fba81ae7", name: "Reader", description: "View all resources, but does not allow you to make any changes.", actions: ["*/read"], notActions: [] },
  {
    id: "18d7d88d-d35e-4fb5-a5c3-7773c20a72d9", name: "User Access Administrator",
    description: "Lets you manage user access to Azure resources.",
    actions: ["*/read", "Microsoft.Authorization/*", "Microsoft.Support/*"], notActions: [],
  },
  {
    id: "f58310d9-a9f6-439a-9e8d-f62e7b41a168", name: "Role Based Access Control Administrator",
    description: "Manage access to Azure resources by assigning roles using Azure RBAC. This role does not allow you to manage access using other ways, such as Azure Policy.",
    actions: ["Microsoft.Authorization/roleAssignments/write", "Microsoft.Authorization/roleAssignments/delete", "*/read", "Microsoft.Support/*"], notActions: [],
  },
  // Learn built-in-roles/management-and-governance. "These roles allow users to perform the specified
  // actions only on the management group scope" (management-groups/overview).
  {
    id: "5d58bcaf-24a5-4b20-bdb6-eed9f69fbe4c", name: "Management Group Contributor", description: "Management Group Contributor Role",
    actions: [
      "Microsoft.Management/managementGroups/delete", "Microsoft.Management/managementGroups/read", "Microsoft.Management/managementGroups/subscriptions/delete",
      "Microsoft.Management/managementGroups/subscriptions/write", "Microsoft.Management/managementGroups/write", "Microsoft.Management/managementGroups/subscriptions/read",
      "Microsoft.Authorization/*/read",
    ],
    notActions: [],
  },
  {
    id: "ac63b705-f282-497d-ac71-919bf39d939d", name: "Management Group Reader", description: "Management Group Reader Role",
    actions: ["Microsoft.Management/managementGroups/read", "Microsoft.Management/managementGroups/subscriptions/read", "Microsoft.Authorization/*/read"], notActions: [],
  },
  {
    // Learn built-in-roles/management-and-governance: assigns policies, which Contributor can't
    // (Microsoft.Authorization/*/Write is one of Contributor's NotActions).
    id: "36243c78-bf99-498c-9df9-86d9f8d28608", name: "Resource Policy Contributor",
    description: "Users with rights to create/modify resource policy, create support ticket and read resources/hierarchy.",
    actions: [
      "*/read", "Microsoft.Authorization/policyassignments/*", "Microsoft.Authorization/policydefinitions/*", "Microsoft.Authorization/policyexemptions/*",
      "Microsoft.Authorization/policyenrollments/*", "Microsoft.Authorization/policysetdefinitions/*", "Microsoft.PolicyInsights/*",
      "Microsoft.Resources/deployments/*", "Microsoft.Support/*",
    ],
    notActions: [],
  },
  {
    id: "4d97b98b-1d4f-4787-a291-c67834d212e7", name: "Network Contributor",
    description: "Lets you manage networks, but not access to them.",
    actions: [
      "Microsoft.Authorization/*/read", "Microsoft.Insights/alertRules/*", "Microsoft.Network/*", "Microsoft.ResourceHealth/availabilityStatuses/read",
      "Microsoft.Resources/deployments/*", "Microsoft.Resources/subscriptions/resourceGroups/read", "Microsoft.Support/*",
    ],
    notActions: [],
  },
  {
    id: "b12aa53e-6015-4669-85d0-8515ebb3ae7f", name: "Private DNS Zone Contributor",
    description: "Lets you manage private DNS zone resources, but not the virtual networks they are linked to.",
    actions: [
      "Microsoft.Insights/alertRules/*", "Microsoft.Resources/deployments/*", "Microsoft.Resources/subscriptions/resourceGroups/read", "Microsoft.Support/*",
      "Microsoft.Network/privateDnsZones/*", "Microsoft.Network/privateDnsOperationResults/*", "Microsoft.Network/privateDnsOperationStatuses/*",
      "Microsoft.Network/virtualNetworks/read", "Microsoft.Network/virtualNetworks/join/action", "Microsoft.Authorization/*/read",
    ],
    notActions: [],
  },
  {
    // Learn (built-in-roles/compute): the Microsoft.Network, Microsoft.Compute/virtualMachines and
    // Microsoft.Resources entries; disks, scale sets, backup and SQL VM entries are left out.
    id: "9980e02c-c2be-4d73-94e8-173b1dc7cf3c", name: "Virtual Machine Contributor",
    description: "Create and manage virtual machines. This role does not grant you management access to the virtual network or storage account the virtual machines are connected to, and does not allow you to assign roles in Azure RBAC.",
    actions: [
      "Microsoft.Authorization/*/read", "Microsoft.Compute/availabilitySets/*", "Microsoft.Compute/virtualMachines/*",
      "Microsoft.Network/applicationGateways/backendAddressPools/join/action", "Microsoft.Network/loadBalancers/backendAddressPools/join/action",
      "Microsoft.Network/loadBalancers/inboundNatPools/join/action", "Microsoft.Network/loadBalancers/inboundNatRules/join/action",
      "Microsoft.Network/loadBalancers/probes/join/action", "Microsoft.Network/loadBalancers/read", "Microsoft.Network/locations/*",
      "Microsoft.Network/networkInterfaces/*", "Microsoft.Network/networkSecurityGroups/join/action", "Microsoft.Network/networkSecurityGroups/read",
      "Microsoft.Network/publicIPAddresses/join/action", "Microsoft.Network/publicIPAddresses/read", "Microsoft.Network/virtualNetworks/read",
      "Microsoft.Network/virtualNetworks/subnets/join/action", "Microsoft.Resources/deployments/*", "Microsoft.Resources/subscriptions/resourceGroups/read",
      "Microsoft.Storage/storageAccounts/read",
    ],
    notActions: [],
  },
];

export const roleById = (id: string): RoleDefinition | undefined => BUILT_IN_ROLES.find((r) => r.id === id);
export const roleByName = (name: string): RoleDefinition => BUILT_IN_ROLES.find((r) => r.name === name)!;

// ---- Scopes ----

/** The lab's one simulated subscription and resource group. */
export const SUBSCRIPTION_ID = "00000000-0000-0000-0000-000000000000";
export const SUBSCRIPTION_NAME = "PacketWalk Lab";
export const RESOURCE_GROUP = "rg-packetwalk";
export const SUBSCRIPTION_SCOPE = `/subscriptions/${SUBSCRIPTION_ID}`;
export const RG_SCOPE = `${SUBSCRIPTION_SCOPE}/resourceGroups/${RESOURCE_GROUP}`;

/** Resource kinds as used in the portal's routes, and their ARM resource types. */
export const RESOURCE_TYPES = {
  vnets: "Microsoft.Network/virtualNetworks",
  vms: "Microsoft.Compute/virtualMachines",
  nsgs: "Microsoft.Network/networkSecurityGroups",
  routetables: "Microsoft.Network/routeTables",
  firewalls: "Microsoft.Network/azureFirewalls",
  fwpolicies: "Microsoft.Network/firewallPolicies",
  dnszones: "Microsoft.Network/privateDnsZones",
  storage: "Microsoft.Storage/storageAccounts",
  privateendpoints: "Microsoft.Network/privateEndpoints",
  loadbalancers: "Microsoft.Network/loadBalancers",
  natgateways: "Microsoft.Network/natGateways",
  appgateways: "Microsoft.Network/applicationGateways",
  wafpolicies: "Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies",
  dnsresolvers: "Microsoft.Network/dnsResolvers",
  dnsrulesets: "Microsoft.Network/dnsForwardingRulesets",
  // A Route Server is a virtualHubs resource in ARM (Learn route-server quickstart templates).
  routeservers: "Microsoft.Network/virtualHubs",
  vpngateways: "Microsoft.Network/virtualNetworkGateways",
  localgateways: "Microsoft.Network/localNetworkGateways",
  connections: "Microsoft.Network/connections",
  ercircuits: "Microsoft.Network/expressRouteCircuits",
  // Front Door Standard/Premium profiles are Microsoft.Cdn/profiles (Network Contributor doesn't cover them).
  frontdoors: "Microsoft.Cdn/profiles",
} as const;
export type ResourceKind = keyof typeof RESOURCE_TYPES;

export function collection(t: Topology, kind: ResourceKind): { id: string; name: string }[] {
  switch (kind) {
    case "vnets": return t.vnets;
    case "vms": return t.vms;
    case "nsgs": return t.nsgs;
    case "routetables": return t.routeTables;
    case "firewalls": return t.firewalls ?? [];
    case "fwpolicies": return t.firewallPolicies ?? [];
    case "dnszones": return t.privateDnsZones ?? [];
    case "storage": return t.storageAccounts ?? [];
    case "privateendpoints": return t.privateEndpoints ?? [];
    case "loadbalancers": return t.loadBalancers ?? [];
    case "natgateways": return t.natGateways ?? [];
    case "appgateways": return t.appGateways ?? [];
    case "wafpolicies": return t.wafPolicies ?? [];
    case "dnsresolvers": return t.dnsResolvers ?? [];
    case "dnsrulesets": return t.dnsForwardingRulesets ?? [];
    case "routeservers": return t.routeServers ?? [];
    // ExpressRoute gateways and connections share the ARM types (virtualNetworkGateways, connections).
    case "vpngateways": return [...(t.vpnGateways ?? []), ...(t.erGateways ?? [])];
    case "localgateways": return t.localNetworkGateways ?? [];
    case "connections": return [...(t.vpnConnections ?? []), ...(t.erConnections ?? [])];
    case "ercircuits": return t.erCircuits ?? [];
    case "frontdoors": return t.frontDoors ?? [];
  }
}

/** The ARM id of a resource by name; `placed` (the resource object) gives its subscription and resource group. */
export const resourceScopeByName = (kind: ResourceKind, name: string, placed?: unknown) => {
  const p = placementOf(placed);
  return `${rgScope(p.subscriptionId, p.resourceGroup)}/providers/${RESOURCE_TYPES[kind]}/${name}`;
};
/** The ARM id of a resource object (its name in its own subscription and resource group). */
export const resourceIdOf = (kind: ResourceKind, r: { name: string }) => resourceScopeByName(kind, r.name, r);
/** The ARM id of a VM's network interface, `<vm>-nic` in the VM's resource group (as the templates name it). */
export const nicIdOf = (vm: { name: string }) => armIdIn(vm, "Microsoft.Network/networkInterfaces", `${vm.name}-nic`);
/** An ARM id of the given type and name in the same resource group as `placed`. */
export const armIdIn = (placed: unknown, type: string, name: string) => { const p = placementOf(placed); return `${rgScope(p.subscriptionId, p.resourceGroup)}/providers/${type}/${name}`; };

/** The ARM id of a resource, or undefined if it doesn't exist. */
export function resourceScope(t: Topology, kind: ResourceKind, id: string): string | undefined {
  const r = collection(t, kind).find((x) => x.id === id);
  return r ? resourceIdOf(kind, r) : undefined;
}

/** Resources in a resource group, as `{ kind, id, name }`. */
export function resourcesInGroup(t: Topology, subscriptionId: string, resourceGroup: string): { kind: ResourceKind; id: string; name: string }[] {
  const out: { kind: ResourceKind; id: string; name: string }[] = [];
  const want = rgScope(subscriptionId, resourceGroup).toLowerCase();
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const r of collection(t, kind)) {
      const p = placementOf(r);
      if (rgScope(p.subscriptionId, p.resourceGroup).toLowerCase() === want) out.push({ kind, id: r.id, name: r.name });
    }
  }
  return out;
}

/** Every scope that exists in the lab, broadest first. */
export function allScopes(t: Topology): { scope: string; label: string; kind?: ResourceKind; id?: string }[] {
  const out: { scope: string; label: string; kind?: ResourceKind; id?: string }[] = [];
  for (const r of hierarchyRows(t)) {
    out.push(r.kind === "mg"
      ? { scope: mgScope(r.id), label: `Management group: ${r.name}` }
      : { scope: subscriptionScope(r.id), label: `Subscription: ${r.name}` });
  }
  for (const g of resourceGroupsOf(t)) out.push({ scope: rgScope(g.subscriptionId, g.name), label: `Resource group: ${g.name}${subscriptionsOf(t).length > 1 ? ` (${subscriptionName(t, g.subscriptionId)})` : ""}` });
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const r of collection(t, kind)) out.push({ scope: resourceIdOf(kind, r), label: `${RESOURCE_TYPES[kind].split("/")[1]}: ${r.name}`, kind, id: r.id });
  }
  return out;
}

/** True when `outer` is `inner` or one of its parents. ARM ids are case-insensitive. */
export function scopeContains(outer: string, inner: string): boolean {
  const o = outer.toLowerCase().replace(/\/$/, "");
  const i = inner.toLowerCase().replace(/\/$/, "");
  return i === o || i.startsWith(`${o}/`);
}

export function scopeLevel(scope: string): "Root" | "Management group" | "Subscription" | "Resource group" | "Resource" {
  const s = scope.toLowerCase().replace(/\/$/, "");
  if (s === "") return "Root";
  if (/^\/providers\/microsoft\.management\/managementgroups\/[^/]+$/.test(s)) return "Management group";
  if (/^\/subscriptions\/[^/]+$/.test(s)) return "Subscription";
  if (!s.includes("/providers/")) return "Resource group";
  return "Resource";
}

/** Short display name for a scope: the last segment of the id, as the portal shows it. */
export function scopeName(scope: string, t?: Topology): string {
  const level = scopeLevel(scope);
  if (level === "Root") return "Root (/)";
  if (level === "Management group") return t ? mgDisplayName(t, mgIdOfScope(scope)!) : (isRootMg(mgIdOfScope(scope)!) ? "Tenant Root Group" : mgIdOfScope(scope)!);
  if (level === "Subscription") {
    const id = scope.split("/").filter(Boolean)[1];
    return (t ? subscriptionsOf(t).find((x) => x.id.toLowerCase() === id.toLowerCase())?.name : undefined) ?? (id.toLowerCase() === SUBSCRIPTION_ID ? SUBSCRIPTION_NAME : id);
  }
  return scope.split("/").filter(Boolean).pop() ?? scope;
}

// ---- Directory ----

export function defaultDirectory(): Directory {
  const domain = "packetwalklab.onmicrosoft.com";
  return {
    tenantName: "PacketWalk Lab",
    domain,
    users: [
      { id: "user-admin", displayName: "Lab Admin", userPrincipalName: `admin@${domain}` },
      { id: "user-nora", displayName: "Nora Network", userPrincipalName: `nora@${domain}` },
      { id: "user-victor", displayName: "Victor VM", userPrincipalName: `victor@${domain}` },
      { id: "user-riley", displayName: "Riley Reader", userPrincipalName: `riley@${domain}` },
    ],
    groups: [{ id: "grp-network", displayName: "Network Team", members: ["user-nora"] }],
    roleAssignments: [
      { id: "ra-admin-owner", principalId: "user-admin", roleDefinitionId: roleByName("Owner").id, scope: SUBSCRIPTION_SCOPE },
      { id: "ra-netteam", principalId: "grp-network", roleDefinitionId: roleByName("Network Contributor").id, scope: RG_SCOPE },
      { id: "ra-victor", principalId: "user-victor", roleDefinitionId: roleByName("Virtual Machine Contributor").id, scope: RG_SCOPE },
      { id: "ra-riley", principalId: "user-riley", roleDefinitionId: roleByName("Reader").id, scope: SUBSCRIPTION_SCOPE },
    ],
    devices: defaultDevices(),
    compliancePolicies: defaultCompliancePolicies(),
    caPolicies: defaultCaPolicies(),
    namedLocations: defaultNamedLocations(),
    directoryRoleAssignments: [{ id: "dra-admin-ga", principalId: "user-admin", roleDefinitionId: GLOBAL_ADMIN_ID }],
  };
}

/** The topology's tenant; topologies saved before identity existed get the default tenant. */
export function directoryOf(t: Topology): Directory {
  return t.directory ?? defaultDirectory();
}

export type Principal = { kind: "User"; user: DirectoryUser } | { kind: "Group"; group: DirectoryGroup } | { kind: "ServicePrincipal"; sp: ServicePrincipal };

export function findPrincipal(d: Directory, id: string): Principal | undefined {
  const user = d.users.find((u) => u.id === id);
  if (user) return { kind: "User", user };
  const group = d.groups.find((g) => g.id === id);
  if (group) return { kind: "Group", group };
  const sp = d.servicePrincipals?.find((x) => x.id === id);
  return sp ? { kind: "ServicePrincipal", sp } : undefined;
}

export function principalName(d: Directory, id: string): string {
  const p = findPrincipal(d, id);
  const device = d.devices?.find((x) => x.id === id);
  if (!p && device) return `${device.displayName} (device)`;
  return !p ? "Identity not found" : p.kind === "User" ? p.user.displayName : p.kind === "Group" ? p.group.displayName : p.sp.displayName;
}

/** The principal plus every group it belongs to, directly or through nested groups (transitive). */
export function principalIds(d: Directory, id: string): string[] {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of d.groups) {
      if (!out.has(g.id) && g.members.some((m) => out.has(m))) { out.add(g.id); grew = true; }
    }
  }
  return [...out];
}

// ---- Access checks ----

/** Does an action pattern (with * wildcards) match an operation? Case-insensitive, as in ARM. */
export function actionMatches(pattern: string, action: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(action);
}

export function roleAllows(role: RoleDefinition, action: string): boolean {
  return role.actions.some((a) => actionMatches(a, action)) && !role.notActions.some((a) => actionMatches(a, action));
}

export interface EffectiveAssignment {
  assignment: RoleAssignment;
  role: RoleDefinition | undefined;
  /** Assigned to the principal itself, or through this group. */
  viaGroupId?: string;
  /** Assigned at a parent scope of the one asked about. */
  inherited: boolean;
}

/** Role assignments that apply to a principal at a scope (its own, its groups', and inherited ones). */
export function effectiveAssignments(t: Topology, principalId: string, scope: string): EffectiveAssignment[] {
  const d = directoryOf(t);
  const ids = principalIds(d, principalId);
  return d.roleAssignments
    .filter((a) => ids.includes(a.principalId) && scopeInherits(t, a.scope, scope))
    .map((a) => ({ assignment: a, role: roleById(a.roleDefinitionId), viaGroupId: a.principalId === principalId ? undefined : a.principalId, inherited: a.scope.toLowerCase() !== scope.toLowerCase() }));
}

/** All role assignments at a scope or inherited from its parents (the IAM blade's list). */
export function assignmentsAtScope(t: Topology, scope: string): (RoleAssignment & { inherited: boolean })[] {
  return directoryOf(t).roleAssignments
    .filter((a) => scopeInherits(t, a.scope, scope))
    .map((a) => ({ ...a, inherited: a.scope.toLowerCase() !== scope.toLowerCase() }));
}

export interface AccessDecision {
  allowed: boolean;
  /** Assignments whose role includes the action. */
  grantedBy: EffectiveAssignment[];
}

export function checkAccess(t: Topology, principalId: string, action: string, scope: string): AccessDecision {
  const grantedBy = effectiveAssignments(t, principalId, scope).filter((e) => e.role && roleAllows(e.role, action));
  return { allowed: grantedBy.length > 0, grantedBy };
}

// ---- Which operations an edit needs ----

export interface RequiredAction {
  action: string;
  scope: string;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The ARM operations a change from `before` to `after` performs, with the scope each one is
 * checked at. Learn (virtual-network-manage-subnet, virtual-network-manage-peering, and
 * permissions/networking): subnets/write for subnets, virtualNetworkPeerings/write on the local
 * VNet plus virtualNetworks/peer/action on the remote one, and join/action on an NSG, route table,
 * subnet, firewall policy or VNet that a resource is attached to. In-guest settings (listeners,
 * OS firewall, the DNS server role) aren't ARM operations and need no role.
 */
export function requiredActions(before: Topology, after: Topology): RequiredAction[] {
  const out: RequiredAction[] = [];
  const need = (action: string, scope: string) => { if (!out.some((x) => x.action === action && x.scope === scope)) out.push({ action, scope }); };
  const subnetScope = (t: Topology, subnetId: string) => {
    for (const v of t.vnets) {
      const s = v.subnets.find((x) => x.id === subnetId);
      if (s) return `${resourceIdOf("vnets", v)}/subnets/${s.name}`;
    }
    return undefined;
  };
  const joinSubnet = (t: Topology, subnetId: string | undefined) => { const s = subnetId && subnetScope(t, subnetId); if (s) need("Microsoft.Network/virtualNetworks/subnets/join/action", s); };
  const join = (kind: ResourceKind, id: string | undefined) => { const s = id && resourceScope(after, kind, id); if (s) need(`${RESOURCE_TYPES[kind]}/join/action`, s); };

  // Moves (move.ts): Learn move-resource-group-and-subscription, "at the source resource group:
  // Microsoft.Resources/subscriptions/resourceGroups/moveResources/action; at the destination resource group:
  // Microsoft.Resources/subscriptions/resourceGroups/write". A placement change alone isn't a write on the
  // resource, and the role assignments on a moved resource are removed by the platform (orphaned).
  const moved = movedResources(before, after);
  for (const m of moved) { need("Microsoft.Resources/subscriptions/resourceGroups/moveResources/action", m.from); need("Microsoft.Resources/subscriptions/resourceGroups/write", m.to); }
  const movedIds = moved.flatMap((m) => m.oldIds.map((x) => x.toLowerCase()));
  const unplaced = (x: unknown) => (x && typeof x === "object" ? { ...(x as object), subscriptionId: undefined, resourceGroup: undefined } : x);

  /** Generic add / change / delete of a top-level resource. Returns pairs that exist on both sides. */
  function diff<T extends { id: string; name: string }>(kind: ResourceKind, a: T[], b: T[], strip: (x: T) => unknown = (x) => x): [T, T][] {
    const type = RESOURCE_TYPES[kind];
    const both: [T, T][] = [];
    for (const x of a) {
      const y = b.find((r) => r.id === x.id);
      if (!y) need(`${type}/delete`, resourceIdOf(kind, x));
      else { both.push([x, y]); if (!same(unplaced(strip(x)), unplaced(strip(y)))) need(`${type}/write`, resourceIdOf(kind, y)); }
    }
    for (const y of b) if (!a.some((r) => r.id === y.id)) need(`${type}/write`, resourceIdOf(kind, y));
    return both;
  }

  // Virtual networks and their subnets.
  const vnets = diff("vnets", before.vnets, after.vnets, (v) => ({ ...v, subnets: undefined }));
  for (const v of after.vnets) {
    const old = vnets.find(([, y]) => y.id === v.id)?.[0];
    for (const s of v.subnets) {
      const o = old?.subnets.find((x) => x.id === s.id);
      if (old && same(o, s)) continue;
      if (old) need("Microsoft.Network/virtualNetworks/subnets/write", `${resourceIdOf("vnets", v)}/subnets/${s.name}`);
      if (s.nsgId && s.nsgId !== o?.nsgId) join("nsgs", s.nsgId);
      if (s.routeTableId && s.routeTableId !== o?.routeTableId) join("routetables", s.routeTableId);
      if (s.natGatewayId && s.natGatewayId !== o?.natGatewayId) join("natgateways", s.natGatewayId);
    }
    for (const o of old?.subnets ?? []) if (!v.subnets.some((s) => s.id === o.id)) need("Microsoft.Network/virtualNetworks/subnets/delete", `${resourceIdOf("vnets", v)}/subnets/${o.name}`);
  }

  // Peerings are child resources of the local VNet.
  const vnetName = (t: Topology, id: string) => t.vnets.find((v) => v.id === id)?.name;
  const peeringScope = (t: Topology, p: { localVnetId: string; name: string }) => { const v = t.vnets.find((x) => x.id === p.localVnetId); return `${v ? resourceIdOf("vnets", v) : resourceScopeByName("vnets", "?")}/virtualNetworkPeerings/${p.name}`; };
  for (const p of before.peerings) {
    const q = after.peerings.find((x) => x.id === p.id);
    if (!q) { if (vnetName(after, p.localVnetId)) need("Microsoft.Network/virtualNetworks/virtualNetworkPeerings/delete", peeringScope(before, p)); }
    else if (!same(p, q)) need("Microsoft.Network/virtualNetworks/virtualNetworkPeerings/write", peeringScope(after, q));
  }
  for (const q of after.peerings) {
    if (before.peerings.some((x) => x.id === q.id)) continue;
    need("Microsoft.Network/virtualNetworks/virtualNetworkPeerings/write", peeringScope(after, q));
    const remote = resourceScope(after, "vnets", q.remoteVnetId);
    if (remote) need("Microsoft.Network/virtualNetworks/peer/action", remote);
  }

  diff("nsgs", before.nsgs, after.nsgs);
  diff("routetables", before.routeTables, after.routeTables);

  // A VM and its NIC (<vm>-nic, as in the exported templates) are separate resources in ARM.
  const nicFields = (v: Topology["vms"][number]) => ({ subnetId: v.subnetId, privateIp: v.privateIp, nicNsgId: v.nicNsgId, nicDnsServers: v.nicDnsServers, ipForwarding: v.ipForwarding });
  for (const v of before.vms) if (!after.vms.some((x) => x.id === v.id)) { need("Microsoft.Compute/virtualMachines/delete", resourceIdOf("vms", v)); need("Microsoft.Network/networkInterfaces/delete", nicIdOf(v)); }
  for (const v of after.vms) {
    const o = before.vms.find((x) => x.id === v.id);
    if (!o) need("Microsoft.Compute/virtualMachines/write", resourceIdOf("vms", v));
    else if (v.os !== o.os || !same(o.tags, v.tags)) need("Microsoft.Compute/virtualMachines/write", resourceIdOf("vms", v));
    if (!o || !same(nicFields(o), nicFields(v))) {
      need("Microsoft.Network/networkInterfaces/write", nicIdOf(v));
      if (!o || o.subnetId !== v.subnetId) joinSubnet(after, v.subnetId);
      if (v.nicNsgId && v.nicNsgId !== o?.nicNsgId) join("nsgs", v.nicNsgId);
    }
  }

  for (const [o, f] of diff("firewalls", before.firewalls ?? [], after.firewalls ?? [])) {
    if (f.policyId && f.policyId !== o.policyId) join("fwpolicies", f.policyId);
    if (f.subnetId !== o.subnetId) joinSubnet(after, f.subnetId);
  }
  for (const f of after.firewalls ?? []) if (!(before.firewalls ?? []).some((x) => x.id === f.id)) { join("fwpolicies", f.policyId); joinSubnet(after, f.subnetId); }
  diff("fwpolicies", before.firewallPolicies ?? [], after.firewallPolicies ?? []);

  // Private DNS zones: record sets and virtual network links are child resources.
  const zones = diff("dnszones", before.privateDnsZones ?? [], after.privateDnsZones ?? [], (z) => ({ ...z, records: undefined, links: undefined }));
  for (const z of after.privateDnsZones ?? []) {
    const old = zones.find(([, y]) => y.id === z.id)?.[0];
    const zs = resourceIdOf("dnszones", z);
    for (const r of z.records) {
      const o = old?.records.find((x) => x.type === r.type && x.name === r.name);
      if (old && !same(o, r)) need(`Microsoft.Network/privateDnsZones/${r.type}/write`, `${zs}/${r.type}/${r.name}`);
    }
    for (const o of old?.records ?? []) if (!z.records.some((x) => x.type === o.type && x.name === o.name)) need(`Microsoft.Network/privateDnsZones/${o.type}/delete`, `${zs}/${o.type}/${o.name}`);
    for (const l of z.links) {
      const o = old?.links.find((x) => x.name === l.name);
      if (same(o, l)) continue;
      need("Microsoft.Network/privateDnsZones/virtualNetworkLinks/write", `${zs}/virtualNetworkLinks/${l.name}`);
      if (l.vnetId !== o?.vnetId) join("vnets", l.vnetId);
    }
    for (const o of old?.links ?? []) if (!z.links.some((x) => x.name === o.name)) need("Microsoft.Network/privateDnsZones/virtualNetworkLinks/delete", `${zs}/virtualNetworkLinks/${o.name}`);
  }

  diff("storage", before.storageAccounts ?? [], after.storageAccounts ?? []);
  for (const [o, p] of diff("privateendpoints", before.privateEndpoints ?? [], after.privateEndpoints ?? [])) {
    if (o.subnetId !== p.subnetId) joinSubnet(after, p.subnetId);
  }
  for (const p of after.privateEndpoints ?? []) {
    const o = (before.privateEndpoints ?? []).find((x) => x.id === p.id);
    if (!o) joinSubnet(after, p.subnetId);
    for (const z of p.privateDnsZoneIds ?? []) if (!o?.privateDnsZoneIds?.includes(z)) join("dnszones", z);
  }

  // Load balancers: the frontend joins its subnet; adding a VM to a backend pool writes the VM's NIC
  // and needs backendAddressPools/join/action on the pool (Learn load-balancer permissions table).
  diff("loadbalancers", before.loadBalancers ?? [], after.loadBalancers ?? []);
  diff("natgateways", before.natGateways ?? [], after.natGateways ?? []);
  // Application gateways: the gateway joins its subnet; a VM added to a backend pool writes the VM's NIC
  // and needs applicationGateways/backendAddressPools/join/action on the pool.
  diff("appgateways", before.appGateways ?? [], after.appGateways ?? []);
  // WAF policies: associating one with a gateway or listener needs its join action (Learn application-gateway
  // configuration-infrastructure, permissions table: ApplicationGatewayWebApplicationFirewallPolicies/join/action).
  diff("wafpolicies", before.wafPolicies ?? [], after.wafPolicies ?? []);
  // DNS Private Resolver: endpoints are child resources that join their subnet; a ruleset's VNet link
  // joins the VNet (as private DNS zone links do). Endpoint/rule/link writes count as the parent's write.
  for (const [o, r] of diff("dnsresolvers", before.dnsResolvers ?? [], after.dnsResolvers ?? [])) {
    for (const ep of [...r.inboundEndpoints, ...r.outboundEndpoints]) {
      const old = [...o.inboundEndpoints, ...o.outboundEndpoints].find((x) => x.id === ep.id);
      if (old?.subnetId !== ep.subnetId) joinSubnet(after, ep.subnetId);
    }
  }
  for (const r of after.dnsResolvers ?? []) if (!(before.dnsResolvers ?? []).some((x) => x.id === r.id)) [...r.inboundEndpoints, ...r.outboundEndpoints].forEach((ep) => joinSubnet(after, ep.subnetId));
  diff("dnsrulesets", before.dnsForwardingRulesets ?? [], after.dnsForwardingRulesets ?? []);
  for (const rs of after.dnsForwardingRulesets ?? []) {
    const o = (before.dnsForwardingRulesets ?? []).find((x) => x.id === rs.id);
    for (const l of rs.vnetLinks) if (!o?.vnetLinks.some((x) => x.vnetId === l.vnetId)) join("vnets", l.vnetId);
  }
  // Route Server: its ip configuration joins RouteServerSubnet; BGP connections are child resources
  // (virtualHubs/bgpConnections) and count as the Route Server's write here.
  diff("routeservers", before.routeServers ?? [], after.routeServers ?? []);
  for (const rs of after.routeServers ?? []) {
    const o = (before.routeServers ?? []).find((x) => x.id === rs.id);
    if (o?.subnetId !== rs.subnetId) joinSubnet(after, rs.subnetId);
  }
  // VPN gateway: its ip configuration joins GatewaySubnet. Connections and local network gateways are
  // checked as writes on their own resources.
  diff("vpngateways", before.vpnGateways ?? [], after.vpnGateways ?? []);
  for (const gw of after.vpnGateways ?? []) {
    const o = (before.vpnGateways ?? []).find((x) => x.id === gw.id);
    const s = after.vnets.find((v) => v.id === gw.vnetId)?.subnets.find((x) => x.name === "GatewaySubnet");
    if (s && o?.vnetId !== gw.vnetId) joinSubnet(after, s.id);
  }
  diff("localgateways", before.localNetworkGateways ?? [], after.localNetworkGateways ?? []);
  diff("connections", before.vpnConnections ?? [], after.vpnConnections ?? []);
  // ExpressRoute: the gateway joins GatewaySubnet like a VPN gateway; circuits and connections are writes on their own resources.
  diff("ercircuits", before.erCircuits ?? [], after.erCircuits ?? []);
  diff("vpngateways", before.erGateways ?? [], after.erGateways ?? []);
  for (const gw of after.erGateways ?? []) {
    const o = (before.erGateways ?? []).find((x) => x.id === gw.id);
    const s = after.vnets.find((v) => v.id === gw.vnetId)?.subnets.find((x) => x.name === "GatewaySubnet");
    if (s && o?.vnetId !== gw.vnetId) joinSubnet(after, s.id);
  }
  diff("connections", before.erConnections ?? [], after.erConnections ?? []);
  // Front Door: endpoints, origin groups, origins and routes are child resources, counted as writes on the profile.
  diff("frontdoors", before.frontDoors ?? [], after.frontDoors ?? []);
  for (const gw of after.appGateways ?? []) {
    const o = (before.appGateways ?? []).find((x) => x.id === gw.id);
    if (o?.subnetId !== gw.subnetId) joinSubnet(after, gw.subnetId);
    if (gw.wafPolicyId && gw.wafPolicyId !== o?.wafPolicyId) join("wafpolicies", gw.wafPolicyId);
    for (const l of gw.listeners) if (l.wafPolicyId && l.wafPolicyId !== o?.listeners.find((x) => x.name === l.name)?.wafPolicyId) join("wafpolicies", l.wafPolicyId);
    for (const p of gw.backendPools) {
      const old = o?.backendPools.find((x) => x.name === p.name)?.vmIds ?? [];
      for (const id of (p.vmIds ?? []).filter((v) => !old.includes(v))) {
        const vm = after.vms.find((v) => v.id === id);
        if (!vm) continue;
        need("Microsoft.Network/applicationGateways/backendAddressPools/join/action", `${resourceIdOf("appgateways", gw)}/backendAddressPools/${p.name}`);
        need("Microsoft.Network/networkInterfaces/write", nicIdOf(vm));
      }
    }
  }
  for (const lb of after.loadBalancers ?? []) {
    const o = (before.loadBalancers ?? []).find((x) => x.id === lb.id);
    for (const f of lb.frontends) if (o?.frontends.find((x) => x.name === f.name)?.subnetId !== f.subnetId) joinSubnet(after, f.subnetId);
    for (const p of lb.backendPools) {
      const old = o?.backendPools.find((x) => x.name === p.name)?.vmIds ?? [];
      for (const id of p.vmIds.filter((v) => !old.includes(v))) {
        const vm = after.vms.find((v) => v.id === id);
        if (!vm) continue;
        need("Microsoft.Network/loadBalancers/backendAddressPools/join/action", `${resourceIdOf("loadbalancers", lb)}/backendAddressPools/${p.name}`);
        need("Microsoft.Network/networkInterfaces/write", nicIdOf(vm));
      }
    }
    // A V1 inbound NAT rule is referenced from the target NIC's IP configuration
    // (loadBalancerInboundNatRules), so pointing a rule at a VM writes that NIC and joins the rule
    // (Learn load-balancer permissions table: inboundNatRules/join/action).
    for (const n of lb.inboundNatRules ?? []) {
      if (!n.vmId || (o?.inboundNatRules ?? []).find((x) => x.name === n.name)?.vmId === n.vmId) continue;
      const vm = after.vms.find((v) => v.id === n.vmId);
      if (!vm) continue;
      need("Microsoft.Network/loadBalancers/inboundNatRules/join/action", `${resourceIdOf("loadbalancers", lb)}/inboundNatRules/${n.name}`);
      need("Microsoft.Network/networkInterfaces/write", nicIdOf(vm));
    }
  }

  // Management groups and subscription placement.
  for (const r of governanceActions(before, after)) need(r.action, r.scope);
  for (const r of policyActions(before, after)) need(r.action, r.scope);

  // Role assignments. Some are made by the platform rather than through roleAssignments/write: the
  // Owner assignment a management group's creator gets (Learn management-groups/create), the Owner a new
  // subscription's creator gets (Learn create-subscription-request: the acceptor "becomes the subscription
  // owner"), and a Global Administrator's elevated access at root scope (checked in authorizationErrors).
  const newMgs = new Set([
    ...governanceOf(after).managementGroups.filter((g) => !governanceOf(before).managementGroups.some((x) => x.id.toLowerCase() === g.id.toLowerCase())).map((g) => mgScope(g.id).toLowerCase()),
    ...subscriptionsOf(after).filter((s) => !subscriptionsOf(before).some((x) => x.id.toLowerCase() === s.id.toLowerCase())).map((s) => subscriptionScope(s.id).toLowerCase()),
  ]);
  const platformMade = (a: RoleAssignment) => a.scope === ROOT_SCOPE || (newMgs.has(a.scope.toLowerCase()) && a.roleDefinitionId === roleByName("Owner").id);
  const orphaned = (a: RoleAssignment) => movedIds.some((id) => a.scope.toLowerCase() === id || a.scope.toLowerCase().startsWith(`${id}/`));
  const da = directoryOf(before).roleAssignments.filter((a) => a.scope !== ROOT_SCOPE && !orphaned(a));
  const db = directoryOf(after).roleAssignments.filter((a) => !platformMade(a));
  for (const a of da) if (!db.some((x) => x.id === a.id) && !directoryOf(after).roleAssignments.some((x) => x.id === a.id)) need("Microsoft.Authorization/roleAssignments/delete", `${a.scope}/providers/Microsoft.Authorization/roleAssignments/${a.id}`);
  for (const a of db) {
    const o = da.find((x) => x.id === a.id);
    if (!o || !same(o, a)) need("Microsoft.Authorization/roleAssignments/write", `${a.scope}/providers/Microsoft.Authorization/roleAssignments/${a.id}`);
  }
  return out;
}

/**
 * Authorization errors for a change made by a user, in ARM's AuthorizationFailed wording.
 * Learn (troubleshooting): "The client '...' with object id '...' does not have authorization to
 * perform action '...' over scope '...' or the scope is invalid."
 */
export function authorizationErrors(before: Topology, after: Topology, userId: string): string[] {
  const d = directoryOf(before);
  const user = d.users.find((u) => u.id === userId);
  if (!user) return [];
  const failed = (r: RequiredAction) => `AuthorizationFailed: The client '${user.userPrincipalName}' with object id '${user.id}' does not have authorization to perform action '${r.action}' over scope '${r.scope}' or the scope is invalid.`;
  const out = requiredActions(before, after).filter((r) => !checkAccess(before, userId, r.action, r.scope).allowed).map(failed);
  // Learn (management-groups/manage): "If the Owner role on the subscription is inherited from the current
  // management group ... You can move the subscription only to another management group where you have the
  // Owner role ... because you would lose ownership of the subscription." So the child's permissions must
  // still hold after the move.
  if (!out.length) {
    for (const r of moveChildActions(before, after)) if (!checkAccess(after, userId, r.action, r.scope).allowed) out.push(`${failed(r)} (after the move you would no longer hold it, so the move is refused)`);
  }
  // Elevated access (Learn elevate-access-global-admin): only a Global Administrator can give themselves
  // User Access Administrator at root scope (/), and only for themselves.
  const rootBefore = directoryOf(before).roleAssignments.filter((a) => a.scope === ROOT_SCOPE);
  const rootAfter = directoryOf(after).roleAssignments.filter((a) => a.scope === ROOT_SCOPE);
  const changed = [...rootAfter.filter((a) => !rootBefore.some((x) => same(x, a))), ...rootBefore.filter((a) => !rootAfter.some((x) => same(x, a)))];
  if (changed.length) {
    const isGa = directoryRolesOf(d, userId).some((r) => r.role.id === GLOBAL_ADMIN_ID);
    if (!isGa) out.push("Only a Global Administrator can turn on 'Access management for Azure resources' (elevate access).");
    else if (changed.some((a) => a.principalId !== userId || a.roleDefinitionId !== roleByName("User Access Administrator").id)) out.push("Elevating access only gives the signed-in Global Administrator User Access Administrator at root scope (/); assign other roles from there.");
  }
  return out;
}

/** Is elevated access (User Access Administrator at root scope) on for this user? */
export const hasElevatedAccess = (t: Topology, userId: string) => directoryOf(t).roleAssignments.some((a) => a.scope === ROOT_SCOPE && a.principalId === userId);

/**
 * The ARM operations a change to the hierarchy needs. Learn (management-groups/manage), to move a child:
 * on the child, Microsoft.management/managementgroups/write (subscriptions: managementgroups/subscriptions/write),
 * roleAssignments/write and roleAssignments/delete; on the target parent and on the current parent,
 * managementgroups/write; "if the target or the existing parent management group is the root management
 * group, the permission requirements don't apply". Creating a group needs nothing (hierarchy protection
 * off); renaming needs managementGroups/write on it; deleting, managementGroups/delete on it.
 */
export function governanceActions(before: Topology, after: Topology): RequiredAction[] {
  const out: RequiredAction[] = [...moveChildActions(before, after)];
  const need = (action: string, scope: string) => { if (!out.some((x) => x.action === action && x.scope === scope)) out.push({ action, scope }); };
  const gb = governanceOf(before), ga = governanceOf(after);
  const parentWrite = (id: string | undefined) => { if (id && !isRootMg(id)) need("Microsoft.Management/managementGroups/write", mgScope(id)); };
  const find = (g: Governance, id: string) => g.managementGroups.find((x) => x.id.toLowerCase() === id.toLowerCase());
  for (const m of gb.managementGroups) {
    const n = find(ga, m.id);
    if (!n) { need("Microsoft.Management/managementGroups/delete", mgScope(m.id)); continue; }
    if ((n.displayName ?? "") !== (m.displayName ?? "")) need("Microsoft.Management/managementGroups/write", mgScope(m.id));
    if ((n.parentId ?? TENANT_ID).toLowerCase() !== (m.parentId ?? TENANT_ID).toLowerCase()) { parentWrite(n.parentId); parentWrite(m.parentId); }
  }
  if ((gb.rootDisplayName ?? "") !== (ga.rootDisplayName ?? "")) need("Microsoft.Management/managementGroups/write", rootMgScope());
  // Resource groups (Learn manage-resource-groups-portal; the operations are Microsoft.Resources/subscriptions/
  // resourceGroups/write and /delete at the group's scope, which Owner and Contributor hold and Network Contributor doesn't).
  const rgKey = (g: { subscriptionId: string; name: string }) => rgScope(g.subscriptionId, g.name).toLowerCase();
  const rgsBefore = resourceGroupsOf(before), rgsAfter = resourceGroupsOf(after);
  for (const g of rgsAfter) {
    const o = rgsBefore.find((x) => rgKey(x) === rgKey(g));
    if (!o || !same(o, g)) need("Microsoft.Resources/subscriptions/resourceGroups/write", rgScope(g.subscriptionId, g.name));
  }
  for (const g of rgsBefore) if (!rgsAfter.some((x) => rgKey(x) === rgKey(g))) need("Microsoft.Resources/subscriptions/resourceGroups/delete", rgScope(g.subscriptionId, g.name));
  for (const s of subscriptionsOf(before)) {
    const n = subscriptionsOf(after).find((x) => x.id === s.id);
    if (n && subscriptionParent(after, n.id).toLowerCase() !== subscriptionParent(before, s.id).toLowerCase()) { parentWrite(subscriptionParent(after, n.id)); parentWrite(subscriptionParent(before, s.id)); }
  }
  return out;
}

/** The operations needed on each moved child (management group or subscription). */
function moveChildActions(before: Topology, after: Topology): RequiredAction[] {
  const out: RequiredAction[] = [];
  const child = (scope: string, sub: boolean) => {
    out.push({ action: sub ? "Microsoft.Management/managementGroups/subscriptions/write" : "Microsoft.Management/managementGroups/write", scope });
    out.push({ action: "Microsoft.Authorization/roleAssignments/write", scope }, { action: "Microsoft.Authorization/roleAssignments/delete", scope });
  };
  const ga = governanceOf(after);
  for (const m of governanceOf(before).managementGroups) {
    const n = ga.managementGroups.find((x) => x.id.toLowerCase() === m.id.toLowerCase());
    if (n && (n.parentId ?? TENANT_ID).toLowerCase() !== (m.parentId ?? TENANT_ID).toLowerCase()) child(mgScope(m.id), false);
  }
  for (const s of subscriptionsOf(before)) {
    if (subscriptionsOf(after).some((x) => x.id === s.id) && subscriptionParent(after, s.id).toLowerCase() !== subscriptionParent(before, s.id).toLowerCase()) child(subscriptionScope(s.id), true);
  }
  return out;
}

/** The ARM operation needed to read the resource with this id: <namespace>/<type>[/<child type>...]/read. */
export function readActionForId(id: string): string {
  const m = /\/providers\/(.+)$/i.exec(id);
  if (!m) return "Microsoft.Resources/subscriptions/resourceGroups/read";
  const parts = m[1].split("/");
  const types = [parts[0]];
  for (let i = 1; i < parts.length; i += 2) types.push(parts[i]);
  return `${types.join("/")}/read`;
}

/** Operations a service principal isn't allowed, in ARM's AuthorizationFailed wording (client = app id). */
export function principalDenied(t: Topology, principalId: string, actions: RequiredAction[]): { action: RequiredAction; message: string }[] {
  const d = directoryOf(t);
  const sp = d.servicePrincipals?.find((x) => x.id === principalId);
  const client = sp?.appId ?? principalId;
  return actions.filter((r) => !checkAccess(t, principalId, r.action, r.scope).allowed)
    .map((r) => ({ action: r, message: `The client '${client}' with object id '${principalId}' does not have authorization to perform action '${r.action}' over scope '${r.scope}' or the scope is invalid.` }));
}

// ---- Validation ----

/**
 * Where resources are placed. ARM refuses a deployment into a resource group that doesn't exist
 * ("ResourceGroupNotFound: Resource group '<name>' could not be found."). Learn (network-overview): "Each NIC
 * must be connected to a virtual network that exists in the same Azure location and subscription as the NIC",
 * and (virtual-network-network-interface) "The VM you add the NIC to must also be in the same location and
 * subscription as the NIC"; a NIC can be in a different resource group. Learn (private-endpoint-overview): the
 * private endpoint "must be deployed in the same region and subscription as the virtual network".
 */
export function placementIssues(t: Topology): Issue[] {
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const r of collection(t, kind)) {
      const p = placementOf(r);
      if (!subscriptionsOf(t).some((x) => x.id.toLowerCase() === p.subscriptionId.toLowerCase())) err(r.name, `SubscriptionNotFound: The subscription '${p.subscriptionId}' could not be found.`);
      else if (!findResourceGroup(t, p.subscriptionId, p.resourceGroup)) err(r.name, `ResourceGroupNotFound: Resource group '${p.resourceGroup}' could not be found in subscription ${subscriptionName(t, p.subscriptionId)}.`);
    }
  }
  const vnetOfSubnet = (subnetId: string) => t.vnets.find((v) => v.subnets.some((s) => s.id === subnetId));
  const sameHome = (label: string, what: string, kind: ResourceKind, r: { name: string }, subnetId: string) => {
    const v = vnetOfSubnet(subnetId);
    if (!v) return;
    if (placementOf(r).subscriptionId.toLowerCase() !== placementOf(v).subscriptionId.toLowerCase()) err(label, `${what} must be in the same subscription as its virtual network ${v.name} (${subscriptionName(t, placementOf(v).subscriptionId)}).`);
    if (resourceLocation(kind, r) !== resourceLocation("vnets", v)) err(label, `${what} must be in the same region as its virtual network ${v.name} (${resourceLocation("vnets", v)}).`);
  };
  for (const vm of t.vms) sameHome(vm.name, "A virtual machine's network interface", "vms", vm, vm.subnetId);
  // Learn (virtual-network-manage-subnet, subnet settings): a subnet's NAT gateway, network security group and
  // route table "must exist in the same subscription and location as the virtual network".
  for (const v of t.vnets) {
    for (const s of v.subnets) {
      const check = (kind: ResourceKind, what: string, r: { name: string } | undefined) => {
        if (!r) return;
        if (placementOf(r).subscriptionId.toLowerCase() !== placementOf(v).subscriptionId.toLowerCase()) err(`${v.name}/${s.name}`, `The ${what} ${r.name} must be in the same subscription as the virtual network (${subscriptionName(t, placementOf(v).subscriptionId)}).`);
        else if (resourceLocation(kind, r) !== resourceLocation("vnets", v)) err(`${v.name}/${s.name}`, `The ${what} ${r.name} must be in the same region as the virtual network (${resourceLocation("vnets", v)}).`);
      };
      check("nsgs", "network security group", s.nsgId ? t.nsgs.find((n) => n.id === s.nsgId) : undefined);
      check("routetables", "route table", s.routeTableId ? t.routeTables.find((n) => n.id === s.routeTableId) : undefined);
      check("natgateways", "NAT gateway", s.natGatewayId ? (t.natGateways ?? []).find((n) => n.id === s.natGatewayId) : undefined);
    }
  }
  for (const pe of t.privateEndpoints ?? []) sameHome(pe.name, "A private endpoint", "privateendpoints", pe, pe.subnetId);
  return issues;
}

/**
 * Tenant and role assignment checks. Learn / Microsoft Graph: a userPrincipalName must be unique
 * and use one of the tenant's verified domains; ARM refuses a duplicate role assignment
 * (RoleAssignmentExists). A deleted principal leaves its assignments behind as "Identity not found"
 * (Learn troubleshooting), so that is a warning, not an error.
 */
export function directoryIssues(t: Topology): Issue[] {
  if (!t.directory) return [];
  const d = t.directory;
  const issues: Issue[] = [];
  const err = (resource: string, message: string) => issues.push({ severity: "error", resource, message });
  const warn = (resource: string, message: string) => issues.push({ severity: "warning", resource, message });
  const seen = new Set<string>();
  for (const u of d.users) {
    const upn = u.userPrincipalName.trim().toLowerCase();
    if (!u.displayName.trim()) err(u.userPrincipalName || "user", "A user needs a display name.");
    const [alias, domain, extra] = upn.split("@");
    if (!alias || extra !== undefined || !/^[a-z0-9._'-]+$/.test(alias)) err(u.displayName, `${u.userPrincipalName || "(empty)"} isn't a valid user principal name like name@${d.domain}.`);
    else if (domain !== d.domain.toLowerCase()) err(u.displayName, `The domain portion of ${u.userPrincipalName} is invalid. Use the tenant's domain, ${d.domain}.`);
    if (seen.has(upn)) err(u.displayName, `Another user already has the user principal name ${u.userPrincipalName}.`);
    seen.add(upn);
  }
  for (const g of d.groups) {
    if (!g.displayName.trim()) err("group", "A group needs a name.");
    if (g.members.includes(g.id)) err(g.displayName, "A group can't be a member of itself.");
  }
  const scopes = new Set(allScopes(t).map((s) => s.scope.toLowerCase()));
  const keys = new Set<string>();
  for (const a of d.roleAssignments) {
    const role = roleById(a.roleDefinitionId);
    const label = `Role assignment ${role?.name ?? a.roleDefinitionId} for ${principalName(d, a.principalId)}`;
    if (!role) err(label, `Role definition ${a.roleDefinitionId} doesn't exist.`);
    const key = `${a.principalId}|${a.roleDefinitionId}|${a.scope.toLowerCase()}`;
    if (keys.has(key)) err(label, `RoleAssignmentExists: the role assignment already exists at ${scopeName(a.scope)}.`);
    keys.add(key);
    if (a.scope !== ROOT_SCOPE && !scopes.has(a.scope.toLowerCase())) warn(label, `Its scope ${a.scope} no longer exists, so it grants nothing.`);
    if (!findPrincipal(d, a.principalId)) warn(label, "Identity not found: the user or group was deleted. Remove the assignment.");
  }
  return issues;
}

// ---- Visibility ----
//
// ARM only returns what the caller may read, so the portal lists, searches and opens only the
// resources a user has `<type>/read` on (any role whose Actions match it, such as Reader's
// `*/read` or Network Contributor's `Microsoft.Network/*`). Opening one you can't read shows
// "(No access)" (Learn role-based-access-control/troubleshooting). The peering blade says the same:
// "If you lack read access to the virtual network ... you want to peer with, select [I know my
// resource ID]" (Learn virtual-network-manage-peering), because the remote VNet isn't listed.

export const readAction = (kind: ResourceKind) => `${RESOURCE_TYPES[kind]}/read`;

/** Can the user read this resource? No user (an empty tenant) sees everything. */
export function canRead(t: Topology, userId: string | undefined, kind: ResourceKind, id: string): boolean {
  if (!userId || !directoryOf(t).users.some((u) => u.id === userId)) return true;
  const scope = resourceScope(t, kind, id);
  return !!scope && checkAccess(t, userId, readAction(kind), scope).allowed;
}

/** Every resource the user can read, as `<kind>:<id>` keys. */
export function visibleResources(t: Topology, userId: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const r of collection(t, kind)) if (canRead(t, userId, kind, r.id)) out.add(`${kind}:${r.id}`);
  }
  return out;
}

/** The VNet whose ARM id is `resourceId` (case-insensitive), for "I know my resource ID". */
export function vnetByResourceId(t: Topology, resourceId: string) {
  const want = resourceId.trim().toLowerCase().replace(/\/$/, "");
  return t.vnets.find((v) => resourceIdOf("vnets", v).toLowerCase() === want);
}

/** The AuthorizationFailed text for a read the user isn't allowed, as the portal's "No access" shows. */
export function readDeniedMessage(t: Topology, userId: string, kind: ResourceKind, id: string): string {
  const user = directoryOf(t).users.find((u) => u.id === userId);
  return `The client '${user?.userPrincipalName ?? userId}' with object id '${userId}' does not have authorization to perform action '${readAction(kind)}' over scope '${resourceScope(t, kind, id) ?? id}' or the scope is invalid.`;
}
