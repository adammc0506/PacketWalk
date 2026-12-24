import { describe, expect, it } from "vitest";
import { deployTemplate, parseBicep, placementOf, SUBSCRIPTION_ID, toBicep, validate, type Topology } from "../src/index";
import { agwNet, erNet, lbLab, rich, vpnNet } from "./fixtures";

// `existing` lookups in Bicep import for load balancers, firewalls, VPN/ExpressRoute gateways and their
// public IPs (Learn bicep/existing-resource: "To reference a resource that's outside the current scope, use the
// scope property"). The export writes them when something in rg-packetwalk refers to one in another group.

const withGroups = (t: Topology, ...groups: string[]) => {
  t.governance = {
    managementGroups: [],
    subscriptions: [{ id: SUBSCRIPTION_ID, name: "PacketWalk Lab" }],
    resourceGroups: ["rg-packetwalk", ...groups].map((name) => ({ subscriptionId: SUBSCRIPTION_ID, name })),
  };
  return t;
};
const place = (o: object, resourceGroup: string) => Object.assign(o, { resourceGroup });
const errorsOf = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const changed = (d: ReturnType<typeof deployTemplate>) => d.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore").map((c) => `${c.change} ${c.name}`);

/** lb-web lives in rg-shared; its backends web1/web2 (and their VNet) stay in rg-packetwalk. */
function sharedLb(): Topology {
  const t = withGroups(lbLab(), "rg-shared");
  place(t.loadBalancers![0], "rg-shared");
  return t;
}

describe("existing load balancers", () => {
  it("exports the NICs' pool references against an existing load balancer and imports them back", () => {
    const t = sharedLb();
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).not.toContain("name: 'lb-web'");
    expect(b).toContain(`loadBalancerBackendAddressPools: [ { id: resourceId('${SUBSCRIPTION_ID}', 'rg-shared', 'Microsoft.Network/loadBalancers/backendAddressPools', 'lb-web', 'pool-web') } ]`);
    const r = parseBicep(b, { context: t });
    expect(r.errors).toEqual([]);
    expect(r.topology.loadBalancers ?? []).toEqual([]); // not part of the deployment
    expect(r.existingPoolJoins?.map((j) => `${j.lbId}/${j.pool}/${j.vmId}`).sort()).toEqual(["lb/pool-web/bi-vm-web1", "lb/pool-web/bi-vm-web2"]);
  });

  it("redeploys with no changes and keeps the pool members", () => {
    const t = sharedLb();
    const r = parseBicep(toBicep(t), { context: t });
    for (const mode of ["Incremental", "Complete"] as const) {
      const d = deployTemplate(t, r.topology, { mode, existingPoolJoins: r.existingPoolJoins });
      expect(d.errors).toEqual([]);
      expect(changed(d)).toEqual([]);
      expect(d.after.loadBalancers![0].backendPools[0].vmIds.sort()).toEqual(["web1", "web2"]);
      expect(placementOf(d.after.loadBalancers![0]).resourceGroup).toBe("rg-shared");
    }
    // Without the joins, the redeployed NICs would leave the pool.
    const without = deployTemplate(t, r.topology);
    expect(without.after.loadBalancers![0].backendPools[0].vmIds).toEqual([]);
  });

  it("adds a NIC to the existing pool when the template references it", () => {
    const t = sharedLb();
    t.loadBalancers![0].backendPools[0].vmIds = ["web1"];
    const b = toBicep(t);
    // Copy web1's pool reference onto web2's NIC.
    const ref = /loadBalancerBackendAddressPools: \[[^\]]*\]/.exec(b)![0];
    const web2 = b.indexOf("name: 'web2-nic'");
    const at = b.indexOf("privateIPAllocationMethod", web2);
    const edited = `${b.slice(0, at)}${ref}\n          ${b.slice(at)}`;
    const r = parseBicep(edited, { context: t });
    expect(r.errors).toEqual([]);
    const d = deployTemplate(t, r.topology, { existingPoolJoins: r.existingPoolJoins });
    expect(d.errors).toEqual([]);
    expect(d.after.loadBalancers![0].backendPools[0].vmIds.sort()).toEqual(["web1", "web2"]);
    expect(changed(d)).toEqual(["Modify web2-nic"]);
  });

  it("reports an existing load balancer that isn't in the named group", () => {
    const t = sharedLb();
    const b = toBicep(t).replaceAll("'rg-shared'", "'rg-other'");
    expect(parseBicep(b, { context: t }).errors.map((e) => e.message).join("\n"))
      .toMatch(/ResourceNotFound: The Resource 'Microsoft.Network\/loadBalancers\/lb-web' under resource group 'rg-other' was not found\./);
  });
});

describe("existing firewalls and their public IPs", () => {
  it("resolves a DNAT rule's destination through the existing firewall's public IP", () => {
    const t = withGroups(rich(), "rg-connectivity");
    place(t.firewalls![0], "rg-connectivity");
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).toMatch(/'Microsoft\.Network\/publicIPAddresses@[^']+' existing = \{\n {2}name: 'afw-hub-pip'\n {2}scope: resourceGroup\('rg-connectivity'\)/);
    const r = parseBicep(b, { context: t });
    expect(r.errors).toEqual([]);
    expect(r.topology.firewalls ?? []).toEqual([]);
    const dnat = r.topology.firewallPolicies![0].ruleCollectionGroups.flatMap((g) => g.collections).find((c) => c.kind === "Dnat")!;
    expect(dnat.rules[0]).toMatchObject({ destinationAddress: t.firewalls![0].publicIp });
    const d = deployTemplate(t, r.topology, { mode: "Complete" });
    expect(d.errors).toEqual([]);
    expect(changed(d)).toEqual([]);
    expect(d.after.firewalls).toHaveLength(1);
  });

  it("lets a file declare an existing firewall without an error", () => {
    const t = withGroups(rich(), "rg-connectivity");
    place(t.firewalls![0], "rg-connectivity");
    const b = `${toBicep(t)}\nresource afw 'Microsoft.Network/azureFirewalls@2024-05-01' existing = {\n  name: 'afw-hub'\n  scope: resourceGroup('rg-connectivity')\n}\n`;
    expect(parseBicep(b, { context: t }).errors).toEqual([]);
  });
});

describe("existing VPN gateways", () => {
  /** vgw-hub and its VNet live in rg-connectivity; the local network gateways and connections stay in rg-packetwalk. */
  function sharedVpn(): Topology {
    const t = withGroups(vpnNet(), "rg-connectivity");
    place(t.vpnGateways!.find((g) => g.id === "vgw-hub")!, "rg-connectivity");
    place(t.vnets.find((v) => v.id === "hub")!, "rg-connectivity");
    place(t.vms.find((v) => v.id === "hub01")!, "rg-connectivity");
    return t;
  }

  it("imports a connection on an existing gateway and an LNG that names its public IP", () => {
    const t = sharedVpn();
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).toMatch(/'Microsoft\.Network\/virtualNetworkGateways@[^']+' existing = \{\n {2}name: 'vgw-hub'\n {2}scope: resourceGroup\('rg-connectivity'\)/);
    const r = parseBicep(b, { context: t });
    expect(r.errors).toEqual([]);
    expect(r.topology.vpnGateways?.map((g) => g.name)).toEqual(["vgw-onprem"]);
    expect(r.topology.vpnConnections?.find((c) => c.name === "cn-hub-to-onprem")?.vpnGatewayId).toBe("vgw-hub");
    expect(r.topology.localNetworkGateways?.find((l) => l.name === "lgw-azure")?.gatewayIp).toBe("203.0.113.220");
    for (const mode of ["Incremental", "Complete"] as const) {
      const d = deployTemplate(t, r.topology, { mode });
      expect(d.errors).toEqual([]);
      expect(changed(d)).toEqual([]);
      expect(d.after.vpnGateways).toHaveLength(2);
    }
  });

  it("finds an existing ExpressRoute gateway under the same resource type", () => {
    const t = withGroups(erNet(), "rg-connectivity");
    for (const x of [t.erGateways![0], t.vnets.find((v) => v.id === "hub")!, t.vms.find((v) => v.id === "hub01")!]) place(x, "rg-connectivity");
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).toMatch(/'Microsoft\.Network\/virtualNetworkGateways@[^']+' existing = \{\n {2}name: 'ergw-hub'/);
    const r = parseBicep(b, { context: t });
    expect(r.errors).toEqual([]);
    expect(r.topology.erGateways ?? []).toEqual([]);
    expect(r.topology.erConnections?.[0].erGatewayId).toBe("ergw-hub");
    const d = deployTemplate(t, r.topology, { mode: "Complete" });
    expect(d.errors).toEqual([]);
    expect(changed(d)).toEqual([]);
  });
});

/** agw-web lives in rg-shared; its backends web01/web02 (and their VNet) stay in rg-packetwalk. */
function sharedAgw(): Topology {
  const t = withGroups(agwNet(), "rg-shared");
  place(t.appGateways![0], "rg-shared");
  return t;
}

describe("existing application gateways", () => {
  it("exports the NICs' pool references against a gateway in another group and imports them back", () => {
    const t = sharedAgw();
    expect(errorsOf(t)).toEqual([]);
    const b = toBicep(t);
    expect(b).not.toContain("name: 'agw-web'");
    expect(b).toContain(`applicationGatewayBackendAddressPools: [ { id: resourceId('${SUBSCRIPTION_ID}', 'rg-shared', 'Microsoft.Network/applicationGateways/backendAddressPools', 'agw-web', 'web') } ]`);
    const r = parseBicep(b, { context: t });
    expect(r.errors).toEqual([]);
    expect(r.topology.appGateways ?? []).toEqual([]);
    expect(r.existingPoolJoins?.map((j) => `${j.agwId}/${j.pool}/${j.vmId}`).sort()).toEqual(["agw/web/bi-vm-web01", "agw/web/bi-vm-web02"]);
  });

  it("redeploys with no changes and keeps the pool members", () => {
    const t = sharedAgw();
    const r = parseBicep(toBicep(t), { context: t });
    for (const mode of ["Incremental", "Complete"] as const) {
      const d = deployTemplate(t, r.topology, { mode, existingPoolJoins: r.existingPoolJoins });
      expect(d.errors).toEqual([]);
      expect(changed(d)).toEqual([]);
      expect([...(d.after.appGateways![0].backendPools[0].vmIds ?? [])].sort()).toEqual(["web01", "web02"]);
      expect(placementOf(d.after.appGateways![0]).resourceGroup).toBe("rg-shared");
    }
    const without = deployTemplate(t, r.topology);
    expect(without.after.appGateways![0].backendPools[0].vmIds).toBeUndefined();
  });

  it("refuses a pool reference to a gateway that isn't in the named group", () => {
    const t = sharedAgw();
    const b = toBicep(t).replaceAll("'rg-shared', 'Microsoft.Network/applicationGateways", "'rg-other', 'Microsoft.Network/applicationGateways");
    const r = parseBicep(b, { context: t });
    expect(r.errors.map((e) => e.message).join("\n")).toContain("ResourceNotFound: The Resource 'Microsoft.Network/applicationGateways/agw-web' under resource group 'rg-other' was not found.");
  });

  it("without a context (sandbox) it is still an error naming the missing gateway", () => {
    const r = parseBicep(toBicep(sharedAgw()));
    expect(r.errors.map((e) => e.message).join("\n")).toContain("application gateway agw-web isn't in this file");
  });
});
