// Governance part 2: Azure Policy, lightweight. A curated set of real definitions (built-in ones from
// github.com/Azure/azure-policy, custom ones from the Azure landing zones reference implementation,
// github.com/Azure/Enterprise-Scale), assigned at a management group, subscription or resource group
// and inherited down the hierarchy. The definitions are evaluated as TypeScript functions, not by a
// policy-language interpreter: each one is written to do what its policyRule says.
//
// Learn (governance/policy/concepts):
// - effect-basics "Order of evaluation": disabled first, then append and modify ("Since either could
//   alter the request, a change made might prevent an audit or deny effect from triggering"), then deny,
//   then audit, then auditIfNotExists.
// - effect-deny: "When creating or updating a matched resource ... deny prevents the request before being
//   sent to the Resource Provider. The request is returned as a 403 (Forbidden)." "During evaluation of
//   existing resources, resources that match a deny policy definition are marked as non-compliant."
// - effect-audit: a create or update "adds a Microsoft.Authorization/policies/audit/action operation to the
//   activity log and marks the resource as non-compliant"; it doesn't stop the request.
// - effect-modify: tags are added "during creation or update"; for existing resources it "doesn't make
//   changes ... Instead, it marks any resource that meets the if condition as non-compliant, so they can be
//   remediated through a remediation task" (remediation tasks aren't simulated yet).
// - assignment-structure: enforcementMode DoNotEnforce = "The policy effect isn't enforced during resource
//   creation or update" (compliance is still evaluated); notScopes excludes child containers or resources:
//   "Resources within these scopes aren't evaluated or included in the compliance count"; displayName has
//   "a maximum length of 128 characters and description a maximum length of 512 characters".
// - definition-structure-basics, Resource Manager modes: "indexed: only evaluate resource types that
//   support tags and location". Subnets and peerings don't, so Indexed definitions skip them.
// Learn (azure-resource-manager/troubleshooting/error-policy-requestdisallowedbypolicy): the error is
// RequestDisallowedByPolicy, "Resource 'x' was disallowed by policy. Policy identifiers: ..." with the
// assignment's and definition's name and id.
// Initiatives (policy set definitions, Learn concepts/initiative-definition-structure): an assignment's
// definitionId may name one; its parameters are the initiative's, passed to each member definition through
// the member's parameter mapping, and every member is evaluated like an assignment of its own (members carry
// the policyDefinitionReferenceId). Only Azure landing zones' Enforce-ALZ-Sandbox is simulated.
// Not simulated: exemptions, remediation tasks, custom definitions written by
// the learner, append/deployIfNotExists/denyAction effects, compliance scan delays (results are instant).

import type { Topology, VNet } from "./types";
import type { Issue } from "./validate";
import { armIdIn, collection, nicIdOf, RESOURCE_TYPES, resourceIdOf, requiredActions, scopeLevel, type ResourceKind } from "./identity";
import { governanceOf, mgIdOfScope, findManagementGroup, isRootMg, mgScope, resourceGroupsOf, rgScope, scopeInherits, subscriptionsOf, TENANT_ID } from "./governance";

/** Region every lab resource is in unless it says otherwise. */
export const LAB_LOCATION = "uksouth";
/** Regions offered in the portal pickers (Azure has many more; these are enough to try Allowed locations). */
export const LOCATIONS = ["uksouth", "ukwest", "westeurope", "northeurope", "francecentral", "eastus", "westus2", "australiaeast"];

export type PolicyEffect = "Deny" | "Audit" | "Modify" | "AuditIfNotExists" | "Disabled";

export interface PolicyParameters {
  effect?: PolicyEffect;
  listOfAllowedLocations?: string[];
  listOfResourceTypesNotAllowed?: string[];
  tagName?: string;
  tagValue?: string;
  excludedSubnets?: string[];
  /** ARM ids of the VNets peerings may point at. */
  allowedVnets?: string[];
  /** Enforce-ALZ-Sandbox initiative parameters (effects of its two members). */
  effectNotAllowedResources?: PolicyEffect;
  effectDenyVnetPeering?: PolicyEffect;
}

export interface PolicyAssignment {
  /** The assignment's name in ARM (last segment of its id). */
  id: string;
  displayName: string;
  description?: string;
  definitionId: string;
  /** Management group, subscription or resource group scope. */
  scope: string;
  /** Excluded scopes (child containers or resources). */
  notScopes?: string[];
  /** Absent = Default (enforced). */
  enforcementMode?: "Default" | "DoNotEnforce";
  parameters: PolicyParameters;
}

export type ParameterKey = Exclude<keyof PolicyParameters, "effect">;

export interface PolicyDefinition {
  /** The definition's name (a GUID for built-ins, the ALZ name for custom ones). */
  id: string;
  displayName: string;
  description: string;
  policyType: "BuiltIn" | "Custom";
  category: string;
  mode: "All" | "Indexed";
  /** Allowed effects; a single entry means the effect is fixed in the definition. */
  effects: PolicyEffect[];
  defaultEffect: PolicyEffect;
  parameters: { key: ParameterKey; label: string; required: boolean; list: boolean; defaultValue?: string[]; allowedValues?: string[] }[];
  /** Where it comes from, for the portal's definition view. */
  source: string;
  /**
   * Set only on initiatives (policy set definitions): the member definitions, each with its
   * policyDefinitionReferenceId and which initiative parameter feeds which member parameter. Initiatives have
   * no effect of their own (`effects` is empty).
   */
  members?: { referenceId: string; definitionId: string; parameters: Partial<Record<keyof PolicyParameters, keyof PolicyParameters>> }[];
}

/** An assignment as evaluated: an initiative's assignment becomes one of these per member. */
export type MemberAssignment = PolicyAssignment & { setId?: string; referenceId?: string }

// Azure landing zones deploy their custom definitions at the intermediate root management group; the lab
// keeps them at the tenant root group so they can be assigned anywhere.
const builtInId = (name: string) => `/providers/Microsoft.Authorization/policyDefinitions/${name}`;
export const policyDefinitionArmId = (d: PolicyDefinition) =>
  d.members ? `${mgScope(TENANT_ID)}/providers/Microsoft.Authorization/policySetDefinitions/${d.id}` : d.policyType === "BuiltIn" ? builtInId(d.id) : `${mgScope(TENANT_ID)}${builtInId(d.id)}`;
export const isInitiative = (d: PolicyDefinition | undefined) => !!d?.members;
export const policyAssignmentArmId = (a: PolicyAssignment) => `${a.scope.replace(/\/$/, "")}/providers/Microsoft.Authorization/policyAssignments/${a.id}`;

const ALZ_EXCLUDED_SUBNETS = ["GatewaySubnet", "AzureFirewallSubnet", "AzureFirewallManagementSubnet", "RouteServerSubnet"];

export const POLICY_DEFINITIONS: PolicyDefinition[] = [
  {
    // built-in-policies/policyDefinitions/General/AllowedLocations_Deny.json (1.1.0)
    id: "e56962a6-4747-49cd-b67b-bf8b01975c4c", displayName: "Allowed locations", policyType: "BuiltIn", category: "General", mode: "Indexed",
    description: "This policy enables you to restrict the locations your organization can specify when deploying resources. Use to enforce your geo-compliance requirements. Excludes resource groups, Microsoft.AzureActiveDirectory/b2cDirectories, and resources that use the 'global' region.",
    effects: ["Audit", "Deny", "Disabled"], defaultEffect: "Deny",
    parameters: [{ key: "listOfAllowedLocations", label: "Allowed locations", required: true, list: true }],
    source: "Built-in (General/AllowedLocations_Deny.json)",
  },
  {
    // General/InvalidResourceTypes_Deny.json (2.0.0). The landing zone "Deny-Public-IP" assignment uses it with Microsoft.Network/publicIPAddresses.
    id: "6c112d4e-5bc7-47ae-a041-ea2d9dccd749", displayName: "Not allowed resource types", policyType: "BuiltIn", category: "General", mode: "All",
    description: "Restrict which resource types can be deployed in your environment. Limiting resource types can reduce the complexity and attack surface of your environment while also helping to manage costs. Compliance results are only shown for non-compliant resources.",
    effects: ["Audit", "Deny", "Disabled"], defaultEffect: "Deny",
    parameters: [{ key: "listOfResourceTypesNotAllowed", label: "Not allowed resource types", required: true, list: true }],
    source: "Built-in (General/InvalidResourceTypes_Deny.json)",
  },
  {
    // Tags/RequireTag_Deny.json (1.0.1): effect "deny", no effect parameter.
    id: "871b6d14-10aa-478d-b590-94f262ecfa99", displayName: "Require a tag on resources", policyType: "BuiltIn", category: "Tags", mode: "Indexed",
    description: "Enforces existence of a tag. Does not apply to resource groups.",
    effects: ["Deny"], defaultEffect: "Deny",
    parameters: [{ key: "tagName", label: "Tag Name", required: true, list: false }],
    source: "Built-in (Tags/RequireTag_Deny.json)",
  },
  {
    // Tags/AddTag_Modify.json (1.0.0): effect "modify", operation add tags[tagName] = tagValue.
    id: "4f9dc7db-30c1-420c-b61a-e1d640128d26", displayName: "Add a tag to resources", policyType: "BuiltIn", category: "Tags", mode: "Indexed",
    description: "Adds the specified tag and value when any resource missing this tag is created or updated. Existing resources can be remediated by triggering a remediation task. If the tag exists with a different value it will not be changed. Does not modify tags on resource groups.",
    effects: ["Modify"], defaultEffect: "Modify",
    parameters: [{ key: "tagName", label: "Tag Name", required: true, list: false }, { key: "tagValue", label: "Tag Value", required: true, list: false }],
    source: "Built-in (Tags/AddTag_Modify.json)",
  },
  {
    // Security Center/ASC_NetworkSecurityGroupsOnSubnets_Audit.json (3.0.0). The real rule reads a Microsoft
    // Defender for Cloud assessment of the subnet; PacketWalk takes "the subnet has an NSG" as that assessment.
    id: "e71308d3-144b-4262-b144-efdc3cc90517", displayName: "Subnets should be associated with a Network Security Group", policyType: "BuiltIn", category: "Security Center", mode: "All",
    description: "Protect your subnet from potential threats by restricting access to it with a Network Security Group (NSG). NSGs contain a list of Access Control List (ACL) rules that allow or deny network traffic to your subnet.",
    effects: ["AuditIfNotExists", "Disabled"], defaultEffect: "AuditIfNotExists",
    parameters: [],
    source: "Built-in (Security Center/ASC_NetworkSecurityGroupsOnSubnets_Audit.json)",
  },
  {
    // Enterprise-Scale src/resources/Microsoft.Authorization/policyDefinitions/Deny-Subnet-Without-Nsg.json (2.1.0)
    id: "Deny-Subnet-Without-Nsg", displayName: "Subnets should have a Network Security Group", policyType: "Custom", category: "Network", mode: "All",
    description: "This policy denies the creation of a subnet without a Network Security Group. NSG help to protect traffic across subnet-level.",
    effects: ["Audit", "Deny", "Disabled"], defaultEffect: "Deny",
    parameters: [{ key: "excludedSubnets", label: "Excluded Subnets", required: false, list: true, defaultValue: ALZ_EXCLUDED_SUBNETS }],
    source: "Azure landing zones (Deny-Subnet-Without-Nsg)",
  },
  {
    // Enterprise-Scale .../Deny-VNET-Peering-To-Non-Approved-VNETs.json (1.0.0)
    id: "Deny-VNET-Peering-To-Non-Approved-VNETs", displayName: "Deny vNet peering to non-approved vNets", policyType: "Custom", category: "Network", mode: "All",
    description: "This policy denies the creation of vNet Peerings to non-approved vNets under the assigned scope.",
    effects: ["Audit", "Deny", "Disabled"], defaultEffect: "Deny",
    parameters: [{ key: "allowedVnets", label: "Allowed vNets to peer with (resource IDs)", required: false, list: true, defaultValue: [] }],
    source: "Azure landing zones (Deny-VNET-Peering-To-Non-Approved-VNETs)",
  },
  {
    // Enterprise-Scale .../policyDefinitions/Deny-VNET-Peer-Cross-Sub.json (1.1.0): peering type, remote VNet id
    // notIn allowedVnets and notLike concat(subscription().id, '/*') (the peering's own subscription).
    id: "Deny-VNET-Peer-Cross-Sub", displayName: "Deny vNet peering cross subscription.", policyType: "Custom", category: "Network", mode: "All",
    description: "This policy denies the creation of vNet Peerings outside of the same subscriptions under the assigned scope.",
    effects: ["Audit", "Deny", "Disabled"], defaultEffect: "Deny",
    parameters: [{ key: "allowedVnets", label: "Allowed vNets to peer with (resource IDs)", required: false, list: true, defaultValue: [] }],
    source: "Azure landing zones (Deny-VNET-Peer-Cross-Sub)",
  },
  {
    // Initiative: Enterprise-Scale .../policySetDefinitions/Enforce-ALZ-Sandbox.json (1.1.0). The Azure landing zones
    // library assigns it at the Sandbox management group as "Enforce-ALZ-Sandbox" with the hybrid networking types
    // (ALZ_SANDBOX_NOT_ALLOWED) as listOfResourceTypesNotAllowed.
    id: "Enforce-ALZ-Sandbox", displayName: "Enforce policies in the Sandbox Landing Zone", policyType: "Custom", category: "Sandbox", mode: "All",
    description: "Enforce policies in the Sandbox Landing Zone.",
    effects: [], defaultEffect: "Deny",
    parameters: [
      { key: "listOfResourceTypesNotAllowed", label: "Not allowed resource types in the Sandbox landing zone", required: false, list: true, defaultValue: [] },
      { key: "effectNotAllowedResources", label: "Effect (not allowed resource types)", required: false, list: false, defaultValue: ["Deny"], allowedValues: ["Audit", "Deny", "Disabled"] },
      { key: "effectDenyVnetPeering", label: "Effect (cross-subscription peering)", required: false, list: false, defaultValue: ["Deny"], allowedValues: ["Audit", "Deny", "Disabled"] },
    ],
    members: [
      { referenceId: "SandboxNotAllowed", definitionId: "6c112d4e-5bc7-47ae-a041-ea2d9dccd749", parameters: { effect: "effectNotAllowedResources", listOfResourceTypesNotAllowed: "listOfResourceTypesNotAllowed" } },
      { referenceId: "SandboxDenyVnetPeering", definitionId: "Deny-VNET-Peer-Cross-Sub", parameters: { effect: "effectDenyVnetPeering" } },
    ],
    source: "Azure landing zones (Enforce-ALZ-Sandbox initiative)",
  },
];

/** listOfResourceTypesNotAllowed in the Azure landing zones library's Enforce-ALZ-Sandbox assignment. */
export const ALZ_SANDBOX_NOT_ALLOWED = [
  "microsoft.network/expressroutecircuits", "microsoft.network/expressroutegateways", "microsoft.network/expressrouteports",
  "microsoft.network/virtualwans", "microsoft.network/virtualhubs", "microsoft.network/vpngateways", "microsoft.network/p2svpngateways",
  "microsoft.network/vpnsites", "microsoft.network/virtualnetworkgateways",
];

export const policyDefinitionById = (id: string) => POLICY_DEFINITIONS.find((d) => d.id.toLowerCase() === id.toLowerCase());

/** Built-in role "Resource Policy Contributor" lets you assign policies; Contributor can't (Microsoft.Authorization/*\/Write is a NotAction). */
export const POLICY_ASSIGNMENT_WRITE = "Microsoft.Authorization/policyAssignments/write";
export const POLICY_ASSIGNMENT_DELETE = "Microsoft.Authorization/policyAssignments/delete";

export const policyAssignmentsOf = (t: Topology): PolicyAssignment[] => governanceOf(t).policyAssignments ?? [];

/**
 * The assignments Azure Policy evaluates for one assignment: itself, or for an initiative one per member
 * definition with the initiative's parameter values (or the initiative's defaults) passed through.
 */
export function memberAssignments(a: PolicyAssignment): MemberAssignment[] {
  const d = policyDefinitionById(a.definitionId);
  if (!d?.members) return [a];
  return d.members.map((m) => {
    const md = policyDefinitionById(m.definitionId);
    const parameters: Record<string, string | string[]> = {};
    for (const [memberKey, setKey] of Object.entries(m.parameters)) {
      const v = a.parameters[setKey as keyof PolicyParameters] ?? d.parameters.find((p) => p.key === setKey)?.defaultValue;
      if (v === undefined) continue;
      const list = memberKey !== "effect" && !!md?.parameters.find((p) => p.key === memberKey)?.list;
      parameters[memberKey] = list ? [v].flat() : Array.isArray(v) ? v[0] ?? "" : v;
    }
    return { ...a, definitionId: m.definitionId, parameters: parameters as PolicyParameters, setId: d.id, referenceId: m.referenceId };
  });
}

export function effectiveEffect(a: PolicyAssignment): PolicyEffect {
  const d = policyDefinitionById(a.definitionId);
  if (!d) return "Disabled";
  // An initiative has no effect of its own: report its members' (the first one that isn't Disabled).
  if (d.members) return memberAssignments(a).map(effectiveEffect).find((e) => e !== "Disabled") ?? "Disabled";
  return d.effects.length === 1 ? d.effects[0] : a.parameters.effect && d.effects.includes(a.parameters.effect) ? a.parameters.effect : d.defaultEffect;
}

export function paramValue(a: PolicyAssignment, key: ParameterKey): string[] {
  const v = a.parameters[key];
  if (v === undefined) return policyDefinitionById(a.definitionId)?.parameters.find((p) => p.key === key)?.defaultValue ?? [];
  return Array.isArray(v) ? v : [v];
}

// ---- Tags and location on resources ----

export type Tags = Record<string, string>;
/** Tags and region are stored on the resource objects themselves (optional, so older saves load). */
interface ArmMeta { tags?: Tags; location?: string }
const meta = (x: unknown): ArmMeta => (x ?? {}) as ArmMeta;

/** A resource's region: Front Door profiles are 'global', everything else defaults to the lab region. */
export function resourceLocation(kind: ResourceKind, r: unknown): string {
  if (kind === "frontdoors") return "global";
  return meta(r).location || LAB_LOCATION;
}
export const resourceTags = (r: unknown): Tags => meta(r).tags ?? {};

/** Find the object a policy resource key names, to read or set its tags. */
function objectFor(t: Topology, key: string): ArmMeta | undefined {
  const [kind, ...rest] = key.split(":");
  const id = rest.join(":");
  if (kind in RESOURCE_TYPES) return collection(t, kind as ResourceKind).find((r) => r.id === id) as ArmMeta | undefined;
  if (kind === "nic") return t.vms.find((v) => v.id === id) as ArmMeta | undefined;
  return undefined;
}

// ---- What Azure Policy sees ----

export interface PolicyResource {
  /** `<kind>:<id>`, `subnet:<id>`, `peering:<id>`, `nic:<vm id>` or `pip:<owner key>:<n>`. */
  key: string;
  id: string;
  type: string;
  name: string;
  /** Supports tags and location (evaluated by Indexed definitions). */
  indexed: boolean;
  location?: string;
  tags: Tags;
  /** The resource whose create also creates this one (public IPs). */
  owner?: string;
  vnet?: VNet;
  subnet?: VNet["subnets"][number];
  remoteVnetId?: string;
  /** Portal link parts. */
  link?: [string, string];
}

/**
 * Every resource Azure Policy can evaluate. Public IP addresses aren't separate objects in PacketWalk, so
 * one is listed for each simulated public IP, named as the exported templates name it (`<firewall>-pip`,
 * `<nat>-pip1` ...): in Azure, creating those resources needs a Microsoft.Network/publicIPAddresses resource.
 */
export function policyResources(t: Topology): PolicyResource[] {
  const out: PolicyResource[] = [];
  const vnetById = new Map(t.vnets.map((v) => [v.id, v]));
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const r of collection(t, kind)) {
      const key = `${kind}:${r.id}`;
      const res: PolicyResource = { key, id: resourceIdOf(kind, r), type: RESOURCE_TYPES[kind], name: r.name, indexed: true, location: resourceLocation(kind, r), tags: resourceTags(r), link: [kind, r.id] };
      if (kind === "vnets") res.vnet = vnetById.get(r.id);
      out.push(res);
      const pip = (n: string, i = 0) => out.push({ key: `pip:${key}:${i}`, id: armIdIn(r, "Microsoft.Network/publicIPAddresses", n), type: "Microsoft.Network/publicIPAddresses", name: n, indexed: true, location: res.location, tags: res.tags, owner: key, link: [kind, r.id] });
      if (kind === "firewalls") pip(`${r.name}-pip`);
      if (kind === "appgateways" || kind === "routeservers") pip(`${r.name}-pip`);
      if (kind === "loadbalancers") (t.loadBalancers ?? []).find((x) => x.id === r.id)?.frontends.forEach((f, i) => { if (f.publicIp) pip(`${r.name}-${f.name}-pip`, i); });
      if (kind === "natgateways") (t.natGateways ?? []).find((x) => x.id === r.id)?.publicIps.forEach((_, i) => pip(`${r.name}-pip${i + 1}`, i));
      if (kind === "vpngateways") {
        const vpn = (t.vpnGateways ?? []).find((x) => x.id === r.id);
        if (vpn) vpn.publicIps.forEach((_, i) => pip(`${r.name}-pip${i + 1}`, i));
        else pip(`${r.name}-pip`); // ExpressRoute gateway
      }
    }
  }
  for (const v of t.vnets) for (const s of v.subnets) {
    out.push({ key: `subnet:${s.id}`, id: `${resourceIdOf("vnets", v)}/subnets/${s.name}`, type: "Microsoft.Network/virtualNetworks/subnets", name: s.name, indexed: false, tags: {}, vnet: v, subnet: s, link: ["vnets", v.id] });
  }
  for (const p of t.peerings) {
    const local = vnetById.get(p.localVnetId);
    const remote = vnetById.get(p.remoteVnetId);
    if (!local) continue;
    out.push({ key: `peering:${p.id}`, id: `${resourceIdOf("vnets", local)}/virtualNetworkPeerings/${p.name}`, type: "Microsoft.Network/virtualNetworks/virtualNetworkPeerings", name: p.name, indexed: false, tags: {}, remoteVnetId: remote ? resourceIdOf("vnets", remote) : p.remoteVnetId, link: ["vnets", local.id] });
  }
  for (const vm of t.vms) {
    out.push({ key: `nic:${vm.id}`, id: nicIdOf(vm), type: "Microsoft.Network/networkInterfaces", name: `${vm.name}-nic`, indexed: true, location: resourceLocation("vms", vm), tags: resourceTags(vm), owner: `vms:${vm.id}`, link: ["vms", vm.id] });
  }
  return out;
}

const lc = (s: string) => s.toLowerCase();
const inList = (list: string[], v: string) => list.some((x) => lc(x.trim()) === lc(v));
const hasTag = (tags: Tags, name: string) => Object.keys(tags).some((k) => lc(k) === lc(name.trim()));

/** Is the resource one the definition looks at at all (for the compliance count)? */
function applicable(d: PolicyDefinition, r: PolicyResource): boolean {
  if (d.mode === "Indexed" && !r.indexed) return false;
  switch (d.id) {
    case "e71308d3-144b-4262-b144-efdc3cc90517": return r.type === "Microsoft.Network/virtualNetworks/subnets";
    case "Deny-Subnet-Without-Nsg": return r.type === "Microsoft.Network/virtualNetworks" || r.type === "Microsoft.Network/virtualNetworks/subnets";
    case "Deny-VNET-Peering-To-Non-Approved-VNETs":
    case "Deny-VNET-Peer-Cross-Sub": return r.type === "Microsoft.Network/virtualNetworks/virtualNetworkPeerings";
    default: return true;
  }
}

/** The definition's `if` condition: true = the effect applies (the resource is non-compliant). Returns the reason. */
export function policyMatch(a: PolicyAssignment, r: PolicyResource): string | undefined {
  const d = policyDefinitionById(a.definitionId);
  if (d?.members) {
    const why = memberAssignments(a).filter((m) => effectiveEffect(m) !== "Disabled").map((m) => { const w = policyMatch(m, r); return w && `${m.referenceId}: ${w}`; }).filter(Boolean);
    return why.length ? why.join(" ") : undefined;
  }
  if (!d || !applicable(d, r)) return undefined;
  switch (d.id) {
    case "e56962a6-4747-49cd-b67b-bf8b01975c4c": {
      const loc = r.location ?? LAB_LOCATION;
      return loc !== "global" && !inList(paramValue(a, "listOfAllowedLocations"), loc) ? `Location '${loc}' isn't in the allowed locations (${paramValue(a, "listOfAllowedLocations").join(", ") || "none"}).` : undefined;
    }
    case "6c112d4e-5bc7-47ae-a041-ea2d9dccd749":
      return inList(paramValue(a, "listOfResourceTypesNotAllowed"), r.type) ? `Resource type ${r.type} isn't allowed.` : undefined;
    case "871b6d14-10aa-478d-b590-94f262ecfa99":
    case "4f9dc7db-30c1-420c-b61a-e1d640128d26": {
      const tag = paramValue(a, "tagName")[0] ?? "";
      return tag && !hasTag(r.tags, tag) ? `The tag '${tag}' is missing.` : undefined;
    }
    case "e71308d3-144b-4262-b144-efdc3cc90517":
      return r.subnet && !r.subnet.nsgId ? "The subnet has no network security group." : undefined;
    case "Deny-Subnet-Without-Nsg": {
      const excluded = paramValue(a, "excludedSubnets");
      if (r.subnet) return !r.subnet.nsgId && !inList(excluded, r.subnet.name) ? "The subnet has no network security group." : undefined;
      const bare = (r.vnet?.subnets ?? []).filter((s) => !s.nsgId && !inList(excluded, s.name));
      return bare.length ? `Subnet${bare.length > 1 ? "s" : ""} ${bare.map((s) => s.name).join(", ")} ha${bare.length > 1 ? "ve" : "s"} no network security group.` : undefined;
    }
    case "Deny-VNET-Peering-To-Non-Approved-VNETs":
      return r.remoteVnetId && !inList(paramValue(a, "allowedVnets"), r.remoteVnetId) ? `The remote virtual network ${r.remoteVnetId.split("/").pop()} isn't an approved virtual network.` : undefined;
    case "Deny-VNET-Peer-Cross-Sub": {
      // subscription() is the subscription of the resource being evaluated: the peering's (its local VNet's).
      const sub = r.id.split("/").slice(0, 3).join("/");
      if (!r.remoteVnetId || inList(paramValue(a, "allowedVnets"), r.remoteVnetId) || lc(r.remoteVnetId).startsWith(lc(`${sub}/`))) return undefined;
      return `The remote virtual network ${r.remoteVnetId.split("/").pop()} is in another subscription (${r.remoteVnetId.split("/")[2]}).`;
    }
  }
  return undefined;
}

/** Does the assignment cover this resource (scope inherited, not excluded)? */
export function assignmentCovers(t: Topology, a: PolicyAssignment, resourceId: string): boolean {
  return scopeInherits(t, a.scope, resourceId) && !(a.notScopes ?? []).some((n) => n.trim() && scopeInherits(t, n.trim(), resourceId));
}

// ---- Requests (create or update) ----

/**
 * Which resources a change creates or updates, i.e. which ARM PUTs it sends. Taken from requiredActions
 * (`<type>/write` on the resource), so in-guest settings don't count; a public IP is requested with its
 * new owner.
 */
export function requestedResources(before: Topology, after: Topology): PolicyResource[] {
  const writes = new Set(requiredActions(before, after).filter((r) => r.action.endsWith("/write")).map((r) => `${lc(r.action.replace(/\/write$/, ""))}|${lc(r.scope)}`));
  const old = new Set(policyResources(before).map((r) => r.key));
  return policyResources(after).filter((r) => writes.has(`${lc(r.type)}|${lc(r.id)}`) || (r.type === "Microsoft.Network/publicIPAddresses" && !old.has(r.key)));
}

export interface PolicyRequestResult {
  /** The topology with Modify operations applied (tags added). */
  topology: Topology;
  /** RequestDisallowedByPolicy errors, one per refused resource. */
  errors: string[];
  /** Assignment ids that refused something (for lab marks). */
  deniedBy: string[];
  /** Audit lines (allowed, but non-compliant). */
  audits: string[];
  /** Tags added by Modify, as "resource: tag=value". */
  modified: string[];
}

/** RequestDisallowedByPolicy in ARM's wording (Learn error-policy-requestdisallowedbypolicy). */
// For a member of an initiative the identifiers also name the initiative and the member's reference id (the
// policySetDefinition / policyDefinitionReferenceId fields Azure Policy reports with every initiative member).
export function requestDisallowedMessage(name: string, assignments: MemberAssignment[]): string {
  const ids = assignments.map((a) => {
    const d = policyDefinitionById(a.definitionId)!;
    const set = a.setId ? policyDefinitionById(a.setId) : undefined;
    return {
      policyAssignment: { name: a.displayName, id: policyAssignmentArmId(a) }, policyDefinition: { name: d.displayName, id: policyDefinitionArmId(d) },
      ...(set ? { policySetDefinition: { name: set.displayName, id: policyDefinitionArmId(set) }, policyDefinitionReferenceId: a.referenceId } : {}),
    };
  });
  return `RequestDisallowedByPolicy: Resource '${name}' was disallowed by policy. Policy identifiers: '${JSON.stringify(ids)}'.`;
}

/**
 * Evaluate a create/update request the way Azure Policy does, in its order: Modify (adds the tag to the
 * request), then Deny, then Audit. `requested` defaults to what the change writes; a deployment passes every
 * resource its template defines (ARM PUTs each one, changed or not).
 */
export function evaluateRequest(before: Topology, after: Topology, requested?: (r: PolicyResource) => boolean): PolicyRequestResult {
  const assignments = policyAssignmentsOf(after).flatMap(memberAssignments).filter((a) => (a.enforcementMode ?? "Default") === "Default" && effectiveEffect(a) !== "Disabled");
  const res: PolicyRequestResult = { topology: after, errors: [], deniedBy: [], audits: [], modified: [] };
  if (!assignments.length) return res;
  const pick = (t: Topology) => (requested ? policyResources(t).filter(requested) : requestedResources(before, t));
  // 1. Modify: add missing tags to the request.
  const modifies = assignments.filter((a) => effectiveEffect(a) === "Modify");
  if (modifies.length) {
    let draft: Topology | undefined;
    for (const r of pick(after)) {
      if (r.owner) continue; // a public IP or NIC takes its owner's tags here
      for (const a of modifies) {
        if (!assignmentCovers(after, a, r.id) || !policyMatch(a, r)) continue;
        draft ??= structuredClone(after);
        const o = objectFor(draft, r.key);
        if (!o) continue;
        const tag = paramValue(a, "tagName")[0].trim();
        const value = paramValue(a, "tagValue")[0] ?? "";
        if (!hasTag(o.tags ?? {}, tag)) { o.tags = { ...(o.tags ?? {}), [tag]: value }; res.modified.push(`${r.name}: ${tag}=${value}`); r.tags = o.tags; }
      }
    }
    if (draft) res.topology = draft;
  }
  // 2. Deny, 3. Audit.
  for (const r of pick(res.topology)) {
    const covering = assignments.filter((a) => assignmentCovers(res.topology, a, r.id) && policyMatch(a, r));
    const denies = covering.filter((a) => effectiveEffect(a) === "Deny");
    if (denies.length) { res.errors.push(requestDisallowedMessage(r.name, denies)); res.deniedBy.push(...new Set(denies.map((a) => a.id))); continue; }
    for (const a of covering.filter((x) => effectiveEffect(x) === "Audit" || effectiveEffect(x) === "AuditIfNotExists")) res.audits.push(`${r.name}: ${a.displayName}${(a as MemberAssignment).referenceId ? ` (${(a as MemberAssignment).referenceId})` : ""}: ${policyMatch(a, r)}`);
  }
  return res;
}

// ---- Compliance ----

export type PolicyComplianceState = "Compliant" | "Non-compliant";
export interface ComplianceRow { resource: PolicyResource; state: PolicyComplianceState; reason?: string }

/** Compliance of every resource an assignment covers. Disabled assignments evaluate nothing. */
export function assignmentCompliance(t: Topology, a: PolicyAssignment): ComplianceRow[] {
  const d = policyDefinitionById(a.definitionId);
  if (!d || effectiveEffect(a) === "Disabled") return [];
  if (d.members) {
    // An initiative: a resource is non-compliant when any member says so (Learn compliance-states).
    const byKey = new Map<string, ComplianceRow>();
    for (const m of memberAssignments(a)) for (const row of assignmentCompliance(t, m)) {
      const prev = byKey.get(row.resource.key);
      const reason = row.reason && `${m.referenceId}: ${row.reason}`;
      if (!prev) byKey.set(row.resource.key, { ...row, reason });
      else if (row.state === "Non-compliant") byKey.set(row.resource.key, { ...prev, state: "Non-compliant", reason: [prev.reason, reason].filter(Boolean).join(" ") });
    }
    return [...byKey.values()];
  }
  const rows: ComplianceRow[] = [];
  for (const r of policyResources(t)) {
    if (!applicable(d, r) || !assignmentCovers(t, a, r.id)) continue;
    const why = policyMatch(a, r);
    // "Not allowed resource types": "Compliance results are only shown for non-compliant resources."
    if (!why && d.id === "6c112d4e-5bc7-47ae-a041-ea2d9dccd749") continue;
    rows.push({ resource: r, state: why ? "Non-compliant" : "Compliant", reason: why });
  }
  return rows;
}

/** Assignments that apply at a scope (assigned there or above it), with the scope's own exclusion respected. */
export function assignmentsForScope(t: Topology, scope: string): (PolicyAssignment & { inherited: boolean })[] {
  return policyAssignmentsOf(t).filter((a) => scopeInherits(t, a.scope, scope) && !(a.notScopes ?? []).some((n) => n.trim() && scopeInherits(t, n.trim(), scope)))
    .map((a) => ({ ...a, inherited: lc(a.scope.replace(/\/$/, "")) !== lc(scope.replace(/\/$/, "")) }));
}

/** Per-scope summary: resources with at least one non-compliant assignment, and the total evaluated. */
export function scopeCompliance(t: Topology, scope: string): { nonCompliant: number; total: number; byAssignment: { assignment: PolicyAssignment; nonCompliant: number; total: number }[] } {
  const all = new Map<string, boolean>();
  // Like the portal's compliance view: assignments at or above the scope, and assignments made inside it.
  const inside = policyAssignmentsOf(t).filter((a) => !scopeInherits(t, a.scope, scope) && scopeInherits(t, scope, a.scope)).map((a) => ({ ...a, inherited: false }));
  const byAssignment = [...assignmentsForScope(t, scope), ...inside].map((a) => {
    const rows = assignmentCompliance(t, a).filter((r) => scopeInherits(t, scope, r.resource.id));
    for (const r of rows) all.set(r.resource.key, (all.get(r.resource.key) ?? false) || r.state === "Non-compliant");
    return { assignment: a, nonCompliant: rows.filter((r) => r.state === "Non-compliant").length, total: rows.length };
  });
  return { nonCompliant: [...all.values()].filter(Boolean).length, total: all.size, byAssignment };
}

// ---- Scopes, permissions, validation ----

/** Scopes a policy can be assigned at here: management groups, subscriptions and the resource group. */
export function assignableScopes(t: Topology): { scope: string; label: string }[] {
  const g = governanceOf(t);
  return [
    { scope: mgScope(TENANT_ID), label: "Management group: Tenant Root Group" },
    ...g.managementGroups.map((m) => ({ scope: mgScope(m.id), label: `Management group: ${m.displayName || m.id}` })),
    ...subscriptionsOf(t).map((s) => ({ scope: `/subscriptions/${s.id}`, label: `Subscription: ${s.name}` })),
    ...resourceGroupsOf(t).map((r) => ({ scope: rgScope(r.subscriptionId, r.name), label: `Resource group: ${r.name}` })),
  ];
}

function scopeExists(t: Topology, scope: string): boolean {
  const level = scopeLevel(scope);
  if (level === "Management group") { const id = mgIdOfScope(scope)!; return isRootMg(id) || !!findManagementGroup(t, id); }
  if (level === "Subscription") return subscriptionsOf(t).some((s) => lc(`/subscriptions/${s.id}`) === lc(scope.replace(/\/$/, "")));
  if (level === "Resource group") return resourceGroupsOf(t).some((r) => lc(rgScope(r.subscriptionId, r.name)) === lc(scope.replace(/\/$/, "")));
  return false;
}

/** ARM operations for policy assignment changes, checked at the assignment's scope. */
export function policyActions(before: Topology, after: Topology): { action: string; scope: string }[] {
  const out: { action: string; scope: string }[] = [];
  const a0 = policyAssignmentsOf(before), a1 = policyAssignmentsOf(after);
  const key = (a: PolicyAssignment) => lc(policyAssignmentArmId(a));
  for (const a of a0) if (!a1.some((b) => key(b) === key(a))) out.push({ action: POLICY_ASSIGNMENT_DELETE, scope: policyAssignmentArmId(a) });
  for (const b of a1) {
    const a = a0.find((x) => key(x) === key(b));
    if (!a || JSON.stringify(a) !== JSON.stringify(b)) out.push({ action: POLICY_ASSIGNMENT_WRITE, scope: policyAssignmentArmId(b) });
  }
  return out;
}

export function policyIssues(t: Topology): Issue[] {
  const issues: Issue[] = [];
  const seen = new Set<string>();
  for (const a of policyAssignmentsOf(t)) {
    const label = `Policy assignment ${a.displayName || a.id}`;
    const err = (message: string) => issues.push({ severity: "error", resource: label, message });
    const d = policyDefinitionById(a.definitionId);
    if (!a.id.trim()) err("A policy assignment needs a name.");
    if (seen.has(lc(policyAssignmentArmId(a)))) err(`An assignment named ${a.id} already exists at this scope.`);
    seen.add(lc(policyAssignmentArmId(a)));
    if (!d) { err(`Policy definition ${a.definitionId} doesn't exist.`); continue; }
    if (!a.displayName.trim()) err("The assignment needs a display name.");
    if (a.displayName.length > 128) err("The display name can be at most 128 characters.");
    if ((a.description ?? "").length > 512) err("The description can be at most 512 characters.");
    if (!scopeExists(t, a.scope)) err(`Scope ${a.scope} doesn't exist. Policies are assigned at a management group, subscription or resource group.`);
    if (d.members && a.parameters.effect) err(`'${d.displayName}' is an initiative: it has no effect parameter of its own.`);
    else if (a.parameters.effect && !d.effects.includes(a.parameters.effect)) err(`The effect '${a.parameters.effect}' isn't allowed by '${d.displayName}' (allowed: ${d.effects.join(", ")}).`);
    for (const p of d.parameters) {
      const v = a.parameters[p.key];
      const empty = v === undefined || (Array.isArray(v) ? v.filter((x) => x.trim()).length === 0 : !v.trim());
      if (p.required && empty) err(`The parameter '${p.label}' is required.`);
      if (p.allowedValues && v !== undefined && !empty && ![v].flat().every((x) => p.allowedValues!.includes(x.trim()))) err(`The value '${[v].flat().join(", ")}' isn't allowed for '${p.label}' (allowed: ${p.allowedValues.join(", ")}).`);
    }
    if (d.id === "e56962a6-4747-49cd-b67b-bf8b01975c4c") for (const l of paramValue(a, "listOfAllowedLocations")) if (l.trim() && !LOCATIONS.includes(lc(l.trim())) && lc(l.trim()) !== "global") issues.push({ severity: "warning", resource: label, message: `'${l}' isn't one of the lab's regions (${LOCATIONS.join(", ")}).` });
    for (const n of a.notScopes ?? []) if (n.trim() && !scopeInherits(t, a.scope, n.trim())) issues.push({ severity: "warning", resource: label, message: `Excluded scope ${n} isn't inside the assignment's scope, so excluding it changes nothing.` });
  }
  return issues;
}
