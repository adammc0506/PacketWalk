import { describe, expect, it } from "vitest";
import { defaultDirectory, deployTemplate, parseBicep, parseTerraform, toTerraform, placementOf, rgScope, roleByName, SUBSCRIPTION_ID, toBicep, validate, type Topology } from "../src/index";
import { rich } from "./fixtures";

const SUB_B = "11111111-2222-4333-a444-555555555555";
const place = (o: object, resourceGroup: string, subscriptionId?: string) => Object.assign(o, { resourceGroup, ...(subscriptionId ? { subscriptionId } : {}) });

/**
 * rich() spread over a small landing zone: the hub VNet, its NVA, firewall and policy in rg-connectivity,
 * the private DNS zones in rg-dns, nsg-app in rg-security; spokes, storage and the private endpoint stay in rg-packetwalk.
 */
function lab(): Topology {
  const t = rich();
  t.governance = {
    managementGroups: [],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab" }, { id: SUB_B, name: "Corp" }],
    resourceGroups: ["rg-packetwalk", "rg-connectivity", "rg-dns", "rg-security"].map((name) => ({ subscriptionId: SUBSCRIPTION_ID, name })).concat({ subscriptionId: SUB_B, name: "rg-corp" }),
  };
  place(t.vnets.find((v) => v.id === "hub")!, "rg-connectivity");
  place(t.vms.find((v) => v.name === "nva01")!, "rg-connectivity");
  place(t.firewalls![0], "rg-connectivity");
  place(t.firewallPolicies![0], "rg-connectivity");
  for (const z of t.privateDnsZones!) place(z, "rg-dns");
  place(t.nsgs[0], "rg-security");
  return t;
}

const errorsOf = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);

describe("placement in Bicep export (governance slice 4c)", () => {
  it("deploys only rg-packetwalk's resources and refers to the others as existing", () => {
    const t = lab();
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).toContain("resource vnet_hub 'Microsoft.Network/virtualNetworks@2024-05-01' existing = {\n  name: 'vnet-hub'\n  scope: resourceGroup('rg-connectivity')\n}");
    expect(b).toContain("scope: resourceGroup('rg-security')");
    expect(b).toContain("scope: resourceGroup('rg-dns')");
    // Children of resources in other groups go with them; resources nothing refers to aren't declared.
    expect(b).not.toMatch(/name: '(hub-to-spoke1|afw-hub|afwp-hub|nva01|nva01-nic)'|virtualNetworkLinks@|ruleCollectionGroups@/);
    expect(b).toContain("remoteVirtualNetwork: { id: vnet_hub.id }");
    // The private endpoint sits on the hub's subnet: the scoped resourceId form.
    expect(b).toContain("subnet: { id: resourceId('00000000-0000-0000-0000-000000000000', 'rg-connectivity', 'Microsoft.Network/virtualNetworks/subnets', vnet_hub.name, 'snet-pe') }");
    expect(b).toMatch(/\/\/ {3}nsg-app \(rg-security\), vnet-hub \(rg-connectivity\), /);
    expect(b).toContain("//   az deployment group create -g rg-packetwalk -f main.bicep");
  });

  it("imports the existing references from the network it is deployed into, and redeploys with no changes", () => {
    const t = lab();
    const b = toBicep(t);
    const alone = parseBicep(b);
    expect(alone.errors.length).toBeGreaterThan(0); // the sandbox has no rg-connectivity to look in
    expect(alone.notes.join("\n")).toMatch(/"existing" resources aren't imported/);
    const r = parseBicep(b, { context: t });
    expect(r.errors).toEqual([]);
    expect(r.topology.vnets.map((v) => v.name)).toEqual(["vnet-spoke1", "vnet-spoke2"]);
    expect(r.topology.peerings.find((p) => p.name === "spoke1-to-hub")?.remoteVnetId).toBe("hub");
    expect(r.topology.vnets[1].subnets[0].nsgId).toBe("n1");
    for (const mode of ["Incremental", "Complete"] as const) {
      const d = deployTemplate(t, r.topology, { mode });
      expect(d.errors).toEqual([]);
      expect(d.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore").map((c) => `${c.change} ${c.name}`)).toEqual([]);
      expect(placementOf(d.after.vnets.find((v) => v.id === "hub")).resourceGroup).toBe("rg-connectivity");
      expect(d.after.peerings).toHaveLength(t.peerings.length);
    }
  });

  it("keeps placement when a pipeline changes a resource in rg-packetwalk", () => {
    const t = lab();
    const b = toBicep(t).replace("'10.1.1.0/24'", "'10.1.1.0/25'");
    const d = deployTemplate(t, parseBicep(b, { context: t }).topology);
    expect(d.errors).toEqual([]);
    expect(d.changes.filter((c) => c.change === "Modify").map((c) => c.name)).toEqual(["vnet-spoke1"]);
    expect(placementOf(d.after.nsgs[0]).resourceGroup).toBe("rg-security");
    expect(placementOf(d.after.firewalls![0]).resourceGroup).toBe("rg-connectivity");
  });

  it("refuses a template that would create a second resource with the name of one in another group", () => {
    const t = lab();
    const all = toBicep(rich()); // an export from before the hub moved: declares vnet-hub itself
    const d = deployTemplate(t, parseBicep(all, { context: t }).topology);
    expect(d.after).toBe(t);
    expect(d.errors.join("\n")).toMatch(/vnet-hub already exists in resource group rg-connectivity: .*declare it with "existing" and scope: resourceGroup\('rg-connectivity'\)/);
  });

  it("reports an existing resource that isn't in the named group", () => {
    const t = lab();
    const b = toBicep(t).replace("scope: resourceGroup('rg-security')", "scope: resourceGroup('rg-dns')");
    expect(parseBicep(b, { context: t }).errors.map((e) => e.message).join("\n")).toMatch(/ResourceNotFound: The Resource 'Microsoft.Network\/networkSecurityGroups\/nsg-app' under resource group 'rg-dns' was not found\./);
  });

  it("writes the subscription for groups in another subscription", () => {
    const t = lab();
    t.governance!.resourceGroups!.push({ subscriptionId: SUB_B, name: "rg-corp-net" });
    place(t.vnets.find((v) => v.id === "spoke2")!, "rg-corp-net", SUB_B);
    place(t.vms.find((v) => v.subnetId === "s2-app")!, "rg-corp-net", SUB_B);
    place(t.routeTables[1], "rg-corp-net", SUB_B);
    // Learn manage-subnet: a subnet's NSG is in the VNet's subscription, so spoke 2 gets its own copy of nsg-app.
    t.nsgs.push({ ...structuredClone(t.nsgs[0]), id: "n2", name: "nsg-app-corp", resourceGroup: "rg-corp-net", subscriptionId: SUB_B });
    t.vnets.find((v) => v.id === "spoke2")!.subnets[0].nsgId = "n2";
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).not.toMatch(/name: '(vnet-spoke2|app02)'/); // nothing in rg-packetwalk refers to them
    expect(b).toMatch(/vnet-spoke2 \(rg-corp-net, Corp\)/);
    const t2 = structuredClone(t);
    t2.peerings.push({ id: "s1s2", name: "spoke1-to-spoke2", localVnetId: "spoke1", remoteVnetId: "spoke2" });
    expect(toBicep(t2)).toContain(`scope: resourceGroup('${SUB_B}', 'rg-corp-net')`);
  });

  it("doesn't put role assignments on resources or groups the file doesn't deploy", () => {
    const t = lab();
    t.directory = defaultDirectory();
    const riley = t.directory.users.find((u) => u.userPrincipalName.startsWith("riley"))!.id;
    t.directory.roleAssignments.push(
      { id: "x1", principalId: riley, roleDefinitionId: roleByName("Reader").id, scope: `${rgScope(SUBSCRIPTION_ID, "rg-connectivity")}/providers/Microsoft.Network/virtualNetworks/vnet-hub` },
      { id: "x2", principalId: riley, roleDefinitionId: roleByName("Reader").id, scope: rgScope(SUBSCRIPTION_ID, "rg-dns") },
    );
    const b = toBicep(t);
    expect(b).toMatch(/Not exported: Reader at .*vnet-hub: vnet-hub is in another resource group/);
    expect(b).toMatch(/Not exported: Reader at .*rg-dns: it is on resource group rg-dns; only the file's own resource group's assignments are exported/);
    expect(b).not.toMatch(/scope: vnet_hub/);
  });
});

describe("placement in Terraform export", () => {
  it("names each resource's own group and subscription, and reads them back", () => {
    const t = lab();
    t.governance!.resourceGroups!.push({ subscriptionId: SUB_B, name: "rg-corp-net" });
    place(t.vnets.find((v) => v.id === "spoke2")!, "rg-corp-net", SUB_B);
    place(t.vms.find((v) => v.subnetId === "s2-app")!, "rg-corp-net", SUB_B);
    place(t.routeTables[1], "rg-corp-net", SUB_B);
    // Learn manage-subnet: a subnet's NSG is in the VNet's subscription, so spoke 2 gets its own copy of nsg-app.
    t.nsgs.push({ ...structuredClone(t.nsgs[0]), id: "n2", name: "nsg-app-corp", resourceGroup: "rg-corp-net", subscriptionId: SUB_B });
    t.vnets.find((v) => v.id === "spoke2")!.subnets[0].nsgId = "n2";
    const tf = toTerraform(t);
    expect(tf).toMatch(/resource "azurerm_virtual_network" "vnet_hub" \{\n  name +=  ?"vnet-hub"\n  resource_group_name = "rg-connectivity"/);
    // Children follow their parent: the hub's subnets and peerings, the zones' records and links.
    expect(tf).toMatch(/resource "azurerm_subnet" "[a-z_0-9]+" \{\n  name +=  ?"snet-nva"\n  resource_group_name +=  ?"rg-connectivity"/);
    expect(tf).toMatch(/resource "azurerm_private_dns_a_record" [^\n]+\n[^\n]+\n[^\n]+\n  resource_group_name = "rg-dns"/);
    expect(tf).toContain(`provider "azurerm" {\n  alias           = "sub_corp"\n  subscription_id = "${SUB_B}"\n  features {}\n}`);
    expect(tf).toMatch(/resource "azurerm_virtual_network" "vnet_spoke2" \{\n  provider = azurerm.sub_corp\n/);
    const r = parseTerraform(tf);
    expect(r.errors).toEqual([]);
    const pl = (kind: "vnets" | "nsgs" | "vms", name: string) => placementOf((r.topology[kind] as { name: string }[]).find((x) => x.name === name));
    expect(pl("vnets", "vnet-hub").resourceGroup).toBe("rg-connectivity");
    expect(pl("vnets", "vnet-spoke1").resourceGroup).toBe("rg-packetwalk");
    expect(pl("vnets", "vnet-spoke2")).toEqual({ subscriptionId: SUB_B, resourceGroup: "rg-corp-net" });
    expect(pl("nsgs", "nsg-app").resourceGroup).toBe("rg-security");
    expect(placementOf(r.topology.privateDnsZones![0]).resourceGroup).toBe("rg-dns");
    // A sandbox built from it gets the groups.
    expect(errorsOf(r.topology)).toEqual([]);
    // A pipeline apply of the same configuration changes nothing and moves nothing.
    const d = deployTemplate(t, r.topology);
    expect(d.errors).toEqual([]);
    expect(d.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore").map((c) => `${c.change} ${c.name}`)).toEqual([]);
  });

  it("keeps the old single-group behaviour for configurations without placement", () => {
    const tf = toTerraform(rich());
    expect(tf).not.toMatch(/resource_group_name = "|provider = azurerm\./);
    const r = parseTerraform(tf.replaceAll("azurerm_resource_group.lab.name", '"rg-demo"').replace(/resource "azurerm_resource_group" "lab" \{[^}]*\}/, ""));
    expect(r.errors).toEqual([]);
    expect(r.topology.vnets.every((v) => placementOf(v).resourceGroup === "rg-packetwalk")).toBe(true);
  });
});
