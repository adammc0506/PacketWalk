import type { Topology } from "./types";
import { findResourceGroup, LAB_RESOURCE_GROUP, LAB_SUBSCRIPTION_ID, placementOf, rgScope, subscriptionName } from "./governance";
import { collection, directoryOf, nicIdOf, resourceIdOf, RESOURCE_TYPES, type ResourceKind } from "./identity";

/**
 * Moving resources to another resource group or subscription (Learn azure-resource-manager/management/
 * move-resource-group-and-subscription, move-support-resources, move-limitations/networking-move-limitations).
 *
 * - Every resource in one move comes from the same source resource group (the move operation is an action on
 *   that group: Microsoft.Resources/subscriptions/resourceGroups/moveResources/action), and the caller needs
 *   resourceGroups/write on the destination group. Those two actions are added by `requiredActions`.
 * - Resource Manager "immediately returns an error when there are more than 800 resources in a single operation".
 * - Moving only changes the resource group (and subscription); "it doesn't alter the physical region".
 * - The resource ID changes. A role assignment on a moved resource "doesn't move and becomes orphaned" and the
 *   system removes it, so it has to be made again after the move.
 * - Which types can move comes from Learn's move-support table (below). Child resources move with their parent.
 * - Networking: "To move a peered virtual network, you must first disable the virtual network peering."
 *   Across subscriptions, "you must move all dependent resources. Move the virtual network for the network
 *   interface card, and all other network interface cards for the virtual network", and "you can't move across
 *   subscriptions any resource associated with a Standard SKU public IP address".
 * - Read-only locks and subscription state aren't simulated (every lab subscription is active, one tenant).
 */
export const MOVE_LIMIT = 800;

/** Learn move-support-resources: can the type move to another resource group / subscription? */
export const MOVE_SUPPORT: Record<ResourceKind, { resourceGroup: boolean; subscription: boolean; note?: string }> = {
  vnets: { resourceGroup: true, subscription: true },
  vms: { resourceGroup: true, subscription: true },
  nsgs: { resourceGroup: true, subscription: true },
  routetables: { resourceGroup: true, subscription: true },
  firewalls: { resourceGroup: false, subscription: false },
  fwpolicies: { resourceGroup: false, subscription: false },
  dnszones: { resourceGroup: true, subscription: true },
  storage: { resourceGroup: true, subscription: true },
  // Only private endpoints for the private-link resources Learn lists (SQL, Cosmos DB, Synapse...); blob isn't one.
  privateendpoints: { resourceGroup: false, subscription: false, note: "Only private endpoints for the private-link resources listed in Learn's networking move guidance can move; a blob storage endpoint isn't one of them. Delete it and create it again in the new group." },
  // Standard SKU: resource group Yes, subscription No (every PacketWalk load balancer is Standard).
  loadbalancers: { resourceGroup: true, subscription: false, note: "A Standard load balancer can move to another resource group but not to another subscription." },
  natgateways: { resourceGroup: false, subscription: false },
  appgateways: { resourceGroup: false, subscription: false },
  wafpolicies: { resourceGroup: false, subscription: false },
  // Learn's move-support table doesn't list dnsResolvers or dnsForwardingRulesets, so PacketWalk doesn't move them.
  dnsresolvers: { resourceGroup: false, subscription: false, note: "Learn's list of resource types for move operations doesn't include DNS private resolvers, so PacketWalk doesn't move them." },
  dnsrulesets: { resourceGroup: false, subscription: false, note: "Learn's list of resource types for move operations doesn't include DNS forwarding rulesets, so PacketWalk doesn't move them." },
  routeservers: { resourceGroup: false, subscription: false },
  vpngateways: { resourceGroup: false, subscription: false },
  localgateways: { resourceGroup: true, subscription: true },
  connections: { resourceGroup: true, subscription: true },
  ercircuits: { resourceGroup: false, subscription: false },
  // Front Door Standard/Premium (Microsoft.Cdn/profiles) moves between resource groups and subscriptions.
  frontdoors: { resourceGroup: true, subscription: true },
};

export interface MoveRef { kind: ResourceKind; id: string }
export interface MoveTarget { subscriptionId: string; resourceGroup: string }
export interface MoveResult {
  topology: Topology;
  errors: string[];
  /** Role assignments removed because their resource moved (ARM ids of the old scopes). */
  orphanedAssignments: string[];
}

const lc = (s: string) => s.toLowerCase();
const typeName = (kind: ResourceKind) => RESOURCE_TYPES[kind];

function find(t: Topology, ref: MoveRef) {
  return collection(t, ref.kind).find((r) => r.id === ref.id);
}

/** Resources that sit in a subnet of the VNet (they depend on it), as refs with their names. */
function dependentsOfVnet(t: Topology, vnetId: string): (MoveRef & { name: string })[] {
  const v = t.vnets.find((x) => x.id === vnetId);
  if (!v) return [];
  const inVnet = (subnetId: string | undefined) => !!subnetId && v.subnets.some((s) => s.id === subnetId);
  const out: (MoveRef & { name: string })[] = [];
  const add = (kind: ResourceKind, r: { id: string; name: string }) => { if (!out.some((x) => x.kind === kind && x.id === r.id)) out.push({ kind, id: r.id, name: r.name }); };
  for (const vm of t.vms) if (inVnet(vm.subnetId)) add("vms", vm);
  for (const pe of t.privateEndpoints ?? []) if (inVnet(pe.subnetId)) add("privateendpoints", pe);
  for (const f of t.firewalls ?? []) if (inVnet(f.subnetId)) add("firewalls", f);
  for (const lb of t.loadBalancers ?? []) if (lb.frontends.some((f) => inVnet(f.subnetId))) add("loadbalancers", lb);
  for (const gw of t.appGateways ?? []) if (inVnet(gw.subnetId)) add("appgateways", gw);
  for (const r of t.dnsResolvers ?? []) if (r.vnetId === vnetId) add("dnsresolvers", r);
  for (const rs of t.routeServers ?? []) if (inVnet(rs.subnetId)) add("routeservers", rs);
  for (const gw of [...(t.vpnGateways ?? []), ...(t.erGateways ?? [])]) if (gw.vnetId === vnetId) add("vpngateways", gw);
  return out;
}

/** Load balancers and application gateways whose backend pools hold this VM's NIC. */
function poolsOfVm(t: Topology, vmId: string): (MoveRef & { name: string })[] {
  const out: (MoveRef & { name: string })[] = [];
  for (const lb of t.loadBalancers ?? []) if (lb.backendPools.some((p) => p.vmIds.includes(vmId))) out.push({ kind: "loadbalancers", id: lb.id, name: lb.name });
  for (const gw of t.appGateways ?? []) if (gw.backendPools.some((p) => (p.vmIds ?? []).includes(vmId))) out.push({ kind: "appgateways", id: gw.id, name: gw.name });
  return out;
}

/** The reasons a move would be refused (empty = it can go ahead). Validation of the result is the store's job. */
export function moveProblems(t: Topology, refs: MoveRef[], target: MoveTarget): string[] {
  const errors: string[] = [];
  if (!refs.length) return ["Select at least one resource to move."];
  if (refs.length > MOVE_LIMIT) errors.push(`Resource Manager refuses a move of more than ${MOVE_LIMIT} resources in one operation. Split it into smaller moves.`);
  const items = refs.map((r) => ({ ref: r, res: find(t, r) }));
  for (const i of items) if (!i.res) errors.push(`The resource ${i.ref.id} doesn't exist.`);
  if (errors.length) return errors;
  const dest = findResourceGroup(t, target.subscriptionId, target.resourceGroup);
  if (!dest) return [`ResourceGroupNotFound: Resource group '${target.resourceGroup}' could not be found in subscription ${subscriptionName(t, target.subscriptionId)}.`];
  const sources = new Set(items.map((i) => { const p = placementOf(i.res); return lc(rgScope(p.subscriptionId, p.resourceGroup)); }));
  if (sources.size > 1) return ["All the resources in one move must come from the same source resource group. Move each group's resources separately."];
  const src = placementOf(items[0].res);
  if (lc(rgScope(src.subscriptionId, src.resourceGroup)) === lc(rgScope(target.subscriptionId, target.resourceGroup))) return ["The destination resource group is the source resource group. Pick another group."];
  const crossSub = lc(src.subscriptionId) !== lc(target.subscriptionId);
  const moving = (kind: ResourceKind, id: string) => refs.some((r) => r.kind === kind && r.id === id);

  for (const { ref, res } of items) {
    const name = res!.name;
    const s = MOVE_SUPPORT[ref.kind];
    if (!s.resourceGroup || (crossSub && !s.subscription)) {
      errors.push(`${name} (${typeName(ref.kind)}) can't be moved to another ${crossSub && s.resourceGroup ? "subscription" : "resource group or subscription"}.${s.note ? ` ${s.note}` : ""}`);
      continue;
    }
    if (ref.kind === "vnets") {
      const peered = t.peerings.filter((p) => p.localVnetId === ref.id || p.remoteVnetId === ref.id);
      if (peered.length) errors.push(`${name} is peered (${[...new Set(peered.map((p) => p.name))].join(", ")}). To move a peered virtual network, you must first disable the virtual network peering; re-create it after the move.`);
      if (crossSub) {
        const stay = dependentsOfVnet(t, ref.id).filter((d) => !moving(d.kind, d.id));
        for (const d of stay) {
          const canMove = MOVE_SUPPORT[d.kind].subscription;
          errors.push(canMove
            ? `${name} can't move to another subscription without ${d.name}: move every network interface in the virtual network (its VMs) and every other dependent resource with it.`
            : `${name} can't move to another subscription while ${d.name} (${typeName(d.kind)}, which can't move across subscriptions) is deployed in it. Delete it first, then re-create it after the move.`);
        }
      }
    }
    if (ref.kind === "vms" && crossSub) {
      const vm = t.vms.find((v) => v.id === ref.id)!;
      const vnet = t.vnets.find((v) => v.subnets.some((x) => x.id === vm.subnetId));
      if (vnet && !moving("vnets", vnet.id)) errors.push(`${name} can't move to another subscription on its own: move its virtual network ${vnet.name}, and all the other network interfaces in it, in the same move.`);
      for (const p of poolsOfVm(t, ref.id)) if (!moving(p.kind, p.id)) errors.push(`${name}'s network interface is in a backend pool of ${p.name}, which can't move across subscriptions. Remove it from the pool first.`);
    }
  }
  return [...new Set(errors)];
}

/**
 * Move the resources (if `moveProblems` finds nothing): placement changes, the region stays, and role
 * assignments on the moved resources (or their child resources, such as a VM's NIC) are removed as orphaned.
 */
export function moveResources(t: Topology, refs: MoveRef[], target: MoveTarget): MoveResult {
  const errors = moveProblems(t, refs, target);
  if (errors.length) return { topology: t, errors, orphanedAssignments: [] };
  const after = structuredClone(t);
  const lab = lc(target.subscriptionId) === lc(LAB_SUBSCRIPTION_ID) && lc(target.resourceGroup) === lc(LAB_RESOURCE_GROUP);
  const oldIds: string[] = [];
  for (const ref of refs) {
    const r = find(after, ref) as ({ id: string; name: string; subscriptionId?: string; resourceGroup?: string }) | undefined;
    if (!r) continue;
    oldIds.push(lc(resourceIdOf(ref.kind, r)));
    if (ref.kind === "vms") oldIds.push(lc(nicIdOf(r)));
    if (lab) { delete r.subscriptionId; delete r.resourceGroup; }
    else { r.subscriptionId = target.subscriptionId; r.resourceGroup = target.resourceGroup; }
  }
  const orphaned: string[] = [];
  if (after.directory) {
    const keep = directoryOf(after).roleAssignments.filter((a) => {
      const s = lc(a.scope);
      const gone = oldIds.some((id) => s === id || s.startsWith(`${id}/`));
      if (gone) orphaned.push(a.scope);
      return !gone;
    });
    after.directory.roleAssignments = keep;
  }
  return { topology: after, errors: [], orphanedAssignments: orphaned };
}

/** Resources whose placement differs between two topologies (for requiredActions). */
export function movedResources(before: Topology, after: Topology): { kind: ResourceKind; from: string; to: string; oldIds: string[] }[] {
  const out: { kind: ResourceKind; from: string; to: string; oldIds: string[] }[] = [];
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const a of collection(after, kind)) {
      const b = collection(before, kind).find((x) => x.id === a.id);
      if (!b) continue;
      const pa = placementOf(a), pb = placementOf(b);
      const from = rgScope(pb.subscriptionId, pb.resourceGroup), to = rgScope(pa.subscriptionId, pa.resourceGroup);
      if (lc(from) !== lc(to)) out.push({ kind, from, to, oldIds: [resourceIdOf(kind, b), ...(kind === "vms" ? [nicIdOf(b)] : [])] });
    }
  }
  return out;
}
