import { describe, expect, it } from "vitest";
import {
  authorizationErrors, defaultDirectory, moveProblems, moveResources, nicIdOf, placementOf, requiredActions, resourceIdOf, rgScope, roleByName,
  SUBSCRIPTION_ID, validate, type Topology,
} from "../src/index";
import { hubAndSpoke, lbLab } from "./fixtures";

const SUB_B = "11111111-2222-4333-a444-555555555555";
const LAB_RG = rgScope(SUBSCRIPTION_ID, "rg-packetwalk");
const APPS_RG = rgScope(SUBSCRIPTION_ID, "rg-apps");
const CORP_RG = rgScope(SUB_B, "rg-corp");

function lab(base: Topology = hubAndSpoke()): Topology {
  const t = structuredClone(base);
  t.directory = defaultDirectory();
  t.governance = {
    managementGroups: [],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab" }, { id: SUB_B, name: "Corp" }],
    resourceGroups: [{ subscriptionId: SUBSCRIPTION_ID, name: "rg-packetwalk" }, { subscriptionId: SUBSCRIPTION_ID, name: "rg-apps" }, { subscriptionId: SUB_B, name: "rg-corp" }],
  };
  return t;
}
const apps = { subscriptionId: SUBSCRIPTION_ID, resourceGroup: "rg-apps" };
const corp = { subscriptionId: SUB_B, resourceGroup: "rg-corp" };
const errorsOf = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);

describe("moving resources (Learn move-resource-group-and-subscription)", () => {
  it("moves a VM to another resource group; the region stays and the ARM id changes", () => {
    const t = lab();
    const r = moveResources(t, [{ kind: "vms", id: "web" }], apps);
    expect(r.errors).toEqual([]);
    const vm = r.topology.vms.find((v) => v.id === "web")!;
    expect(placementOf(vm)).toEqual(apps);
    expect(resourceIdOf("vms", vm)).toBe(`${APPS_RG}/providers/Microsoft.Compute/virtualMachines/web01`);
    expect(errorsOf(r.topology)).toEqual([]);
  });

  it("moving back to rg-packetwalk drops the placement fields", () => {
    const t = moveResources(lab(), [{ kind: "vms", id: "web" }], apps).topology;
    const back = moveResources(t, [{ kind: "vms", id: "web" }], { subscriptionId: SUBSCRIPTION_ID, resourceGroup: "rg-packetwalk" }).topology;
    const vm = back.vms.find((v) => v.id === "web")! as { subscriptionId?: string; resourceGroup?: string };
    expect(vm.subscriptionId).toBeUndefined();
    expect(vm.resourceGroup).toBeUndefined();
  });

  it("needs moveResources/action on the source group and write on the destination group, not a write on the resource", () => {
    const t = lab();
    const after = moveResources(t, [{ kind: "vms", id: "web" }], apps).topology;
    const acts = requiredActions(t, after);
    expect(acts).toEqual([
      { action: "Microsoft.Resources/subscriptions/resourceGroups/moveResources/action", scope: LAB_RG },
      { action: "Microsoft.Resources/subscriptions/resourceGroups/write", scope: APPS_RG },
    ]);
    // Nora's Network Contributor (via Network Team) on rg-packetwalk holds neither action; the Lab Admin (Owner) does.
    expect(authorizationErrors(t, after, "user-nora").join("\n")).toMatch(/moveResources\/action' over scope '\/subscriptions\/[^/]+\/resourceGroups\/rg-packetwalk'/);
    expect(authorizationErrors(t, after, "user-admin")).toEqual([]);
  });

  it("refuses types Learn's move-support table says can't move", () => {
    const t = lab(lbLab());
    t.firewalls = [{ id: "fw", name: "afw-hub", subnetId: t.vnets[0].subnets[0].id, publicIp: "203.0.113.20" }];
    expect(moveProblems(t, [{ kind: "firewalls", id: "fw" }], apps).join("\n")).toMatch(/afw-hub \(Microsoft.Network\/azureFirewalls\) can't be moved to another resource group or subscription/);
    const lb = t.loadBalancers![0];
    expect(moveProblems(t, [{ kind: "loadbalancers", id: lb.id }], apps)).toEqual([]);
    expect(moveProblems(t, [{ kind: "loadbalancers", id: lb.id }], corp).join("\n")).toMatch(/Standard load balancer can move to another resource group but not to another subscription/);
  });

  it("refuses a peered virtual network until the peering is gone", () => {
    const t = lab();
    expect(moveProblems(t, [{ kind: "vnets", id: "spoke1" }], apps).join("\n")).toMatch(/vnet-spoke1 is peered .*first disable the virtual network peering/);
    t.peerings = t.peerings.filter((p) => p.localVnetId !== "spoke1" && p.remoteVnetId !== "spoke1");
    expect(moveProblems(t, [{ kind: "vnets", id: "spoke1" }], apps)).toEqual([]);
  });

  it("across subscriptions, a VM goes with its VNet and every other NIC in it", () => {
    const t = lab();
    t.peerings = [];
    expect(moveProblems(t, [{ kind: "vms", id: "web" }], corp).join("\n")).toMatch(/web01 can't move to another subscription on its own: move its virtual network vnet-spoke1/);
    expect(moveProblems(t, [{ kind: "vnets", id: "spoke1" }], corp).join("\n")).toMatch(/vnet-spoke1 can't move to another subscription without web01/);
    const r = moveResources(t, [{ kind: "vnets", id: "spoke1" }, { kind: "vms", id: "web" }], corp);
    expect(r.errors).toEqual([]);
    expect(errorsOf(r.topology)).toEqual([]);
    // Within one subscription the VM can move without its VNet.
    expect(moveProblems(t, [{ kind: "vms", id: "web" }], apps)).toEqual([]);
  });

  it("refuses a cross-subscription VNet move while a resource that can't move is deployed in it", () => {
    const t = lab();
    t.peerings = [];
    t.vnets[0].subnets.push({ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.250.0/26" });
    t.firewalls = [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.20" }];
    expect(moveProblems(t, [{ kind: "vnets", id: "hub" }, { kind: "vms", id: "nva" }], corp).join("\n")).toMatch(/vnet-hub can't move to another subscription while afw-hub \(Microsoft.Network\/azureFirewalls, which can't move across subscriptions\)/);
  });

  it("a VM in a Standard load balancer pool can't leave the subscription", () => {
    const t = lab(lbLab());
    t.peerings = [];
    const vm = t.loadBalancers![0].backendPools[0].vmIds[0];
    const vnet = t.vnets.find((v) => v.subnets.some((s) => s.id === t.vms.find((x) => x.id === vm)!.subnetId))!;
    const refs = [{ kind: "vnets" as const, id: vnet.id }, ...t.vms.filter((v) => vnet.subnets.some((s) => s.id === v.subnetId)).map((v) => ({ kind: "vms" as const, id: v.id }))];
    expect(moveProblems(t, refs, corp).join("\n")).toMatch(/backend pool of lb-|can't move to another subscription while lb-/);
  });

  it("one source group per move, a real destination, not the same group, at most 800 resources", () => {
    const t = lab();
    const moved = moveResources(t, [{ kind: "vms", id: "web" }], apps).topology;
    expect(moveProblems(moved, [{ kind: "vms", id: "web" }, { kind: "vms", id: "app" }], corp).join("\n")).toMatch(/same source resource group/);
    expect(moveProblems(t, [{ kind: "vms", id: "web" }], { subscriptionId: SUBSCRIPTION_ID, resourceGroup: "rg-nope" }).join("\n")).toMatch(/ResourceGroupNotFound/);
    expect(moveProblems(t, [{ kind: "vms", id: "web" }], { subscriptionId: SUBSCRIPTION_ID, resourceGroup: "rg-packetwalk" }).join("\n")).toMatch(/destination resource group is the source/);
    expect(moveProblems(t, Array.from({ length: 801 }, () => ({ kind: "vms" as const, id: "web" })), apps).join("\n")).toMatch(/more than 800/);
  });

  it("removes role assignments on the moved resource and its NIC (orphaned), without needing roleAssignments/delete", () => {
    const t = lab();
    const vm = t.vms.find((v) => v.id === "web")!;
    t.directory!.roleAssignments.push(
      { id: "ra-vm", principalId: t.directory!.users[0].id, roleDefinitionId: roleByName("Reader").id, scope: resourceIdOf("vms", vm) },
      { id: "ra-nic", principalId: t.directory!.users[0].id, roleDefinitionId: roleByName("Reader").id, scope: nicIdOf(vm) },
    );
    const r = moveResources(t, [{ kind: "vms", id: "web" }], apps);
    expect(r.orphanedAssignments.length).toBe(2);
    expect(r.topology.directory!.roleAssignments.some((a) => a.id === "ra-vm" || a.id === "ra-nic")).toBe(false);
    expect(requiredActions(t, r.topology).map((a) => a.action)).not.toContain("Microsoft.Authorization/roleAssignments/delete");
  });

  it("validation catches a subnet's NSG or route table left in another subscription (Learn manage-subnet)", () => {
    const t = lab();
    t.nsgs.push({ id: "n1", name: "nsg-app", rules: [] });
    t.vnets[1].subnets[0].nsgId = "n1";
    const r = moveResources(t, [{ kind: "nsgs", id: "n1" }], corp);
    expect(r.errors).toEqual([]);
    expect(errorsOf(r.topology).join("\n")).toMatch(/network security group nsg-app must be in the same subscription as the virtual network/);
  });
});
