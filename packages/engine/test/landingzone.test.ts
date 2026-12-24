import { describe, expect, it } from "vitest";
import {
  authorizationErrors, canRead, evaluateRequest, hierarchyRows, INTERNET_SOURCE, mgScope, parseBicep, scopeCompliance, scopeInherits, subscriptionParent,
  toBicep, toGovernanceBicep, toGovernanceTerraform, toTerraform, validate, walk, type Topology,
} from "../src/index";
// The web app's real template.
import { landingZoneTemplate, LZ_SUBS } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const lz = () => landingZoneTemplate();
const edit = (t: Topology, fn: (x: Topology) => void) => { const x = structuredClone(t); fn(x); return x; };
const vmId = (t: Topology, name: string) => t.vms.find((v) => v.name === name)!.id;

describe("gallery: Azure landing zone starter", () => {
  it("builds the Azure landing zones hierarchy with one subscription per area", () => {
    const t = lz();
    expect(errors(t)).toEqual([]);
    const rows = hierarchyRows(t).map((r) => `${"  ".repeat(r.depth)}${r.name}`);
    expect(rows).toContain("  Azure Landing Zones");
    expect(rows).toContain("        sub-corp-app1");
    expect(subscriptionParent(t, LZ_SUBS.corp)).toBe("corp");
    expect(subscriptionParent(t, LZ_SUBS.connectivity)).toBe("connectivity");
    expect(scopeInherits(t, mgScope("landingzones"), `/subscriptions/${LZ_SUBS.online}`)).toBe(true);
    expect(scopeInherits(t, mgScope("landingzones"), `/subscriptions/${LZ_SUBS.identity}`)).toBe(false);
  });

  it("Lab Admin owns every landing zone from the intermediate root; nobody has the root", () => {
    const t = lz();
    const corpVnet = edit(t, (x) => { x.nsgs.find((n) => n.id === "nsg-snet-app")!.rules.push({ name: "Allow-SSH", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.10.0.0/16", destination: "*", destinationPorts: "22" }); });
    expect(authorizationErrors(t, corpVnet, "user-admin")).toEqual([]);
    expect(authorizationErrors(t, corpVnet, "user-riley")[0]).toMatch(/AuthorizationFailed/);
    expect(canRead(t, "user-riley", "vnets", "vnet-online-app1")).toBe(true);
  });

  it("starts compliant with every assignment", () => {
    const t = lz();
    for (const mg of ["alz", "corp", "identity", "online"]) expect(scopeCompliance(t, mgScope(mg)).nonCompliant, mg).toBe(0);
    expect(scopeCompliance(t, mgScope("corp")).byAssignment.map((b) => b.assignment.id).sort()).toEqual(["Deny-HybridNetworking", "Deny-Subnet-Without-Nsg"]);
  });

  it("Corp reaches Identity through the hub firewall; Online is published by its load balancer", () => {
    const t = lz();
    const ping = walk(t, { sourceVmId: vmId(t, "app01"), destinationIp: "10.10.1.4", protocol: "Icmp" });
    expect(ping.ok).toBe(true);
    expect(ping.hops).toContain("afw-hub");
    expect(walk(t, { sourceVmId: vmId(t, "app01"), destinationIp: "10.10.1.4", protocol: "Tcp", port: 389 }).ok).toBe(true);
    // Identity doesn't start connections to Corp (no rule), and Online isn't connected at all.
    expect(walk(t, { sourceVmId: vmId(t, "dc01"), destinationIp: "10.20.1.4", protocol: "Tcp", port: 22 }).ok).toBe(false);
    expect(walk(t, { sourceVmId: vmId(t, "app01"), destinationIp: "10.30.1.4", protocol: "Tcp", port: 80 }).ok).toBe(false);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.100", protocol: "Tcp", port: 80 }).ok).toBe(true);
  });

  it("enforces the landing zone policies on new resources", () => {
    const t = lz();
    const corp = { subscriptionId: LZ_SUBS.corp, resourceGroup: "rg-corp-app1-network" };
    // A subnet without an NSG in Corp (Landing zones) is refused.
    const bare = edit(t, (x) => x.vnets.push({ id: "v2", name: "vnet-corp-app2", addressSpaces: ["10.21.0.0/16"], ...corp, subnets: [{ id: "s2", name: "snet-app", prefix: "10.21.1.0/24" }] }));
    expect(evaluateRequest(t, bare).deniedBy).toEqual(["Deny-Subnet-Without-Nsg"]);
    // The same in Online too (inherited from Landing zones), but not in the Sandbox.
    const inOnline = edit(t, (x) => x.vnets.push({ id: "v2", name: "vnet-online-app2", addressSpaces: ["10.31.0.0/16"], subscriptionId: LZ_SUBS.online, resourceGroup: "rg-online-app1", subnets: [{ id: "s2", name: "snet-web", prefix: "10.31.1.0/24" }] }));
    expect(evaluateRequest(t, inOnline).deniedBy).toEqual(["Deny-Subnet-Without-Nsg"]);
    const inSandbox = edit(t, (x) => x.vnets.push({ id: "v2", name: "vnet-sandbox", addressSpaces: ["10.99.0.0/16"], subscriptionId: LZ_SUBS.sandbox, resourceGroup: "rg-sandbox", subnets: [{ id: "s2", name: "snet-test", prefix: "10.99.1.0/24" }] }));
    expect(evaluateRequest(t, inSandbox).errors).toEqual([]);
    // A VPN gateway in Corp is refused by Deny-HybridNetworking (GatewaySubnet itself is exempt from the NSG rule).
    const vpn = edit(t, (x) => {
      x.vnets.find((v) => v.id === "vnet-corp-app1")!.subnets.push({ id: "gw", name: "GatewaySubnet", prefix: "10.20.255.0/27" });
      x.vpnGateways = [{ id: "vgw", name: "vgw-corp", vnetId: "vnet-corp-app1", sku: "VpnGw1AZ", activeActive: false, enableBgp: false, publicIps: ["203.0.113.220"], ...corp }];
    });
    const r = evaluateRequest(t, vpn);
    expect(r.deniedBy).toContain("Deny-HybridNetworking");
    expect(r.errors.join("\n")).toMatch(/Resource 'vgw-corp' was disallowed by policy/);
    // A public load balancer in Identity needs a public IP: Deny-Public-IP.
    const pipInIdentity = edit(t, (x) => x.loadBalancers!.push({ ...structuredClone(x.loadBalancers![0]), id: "lb2", name: "lb-identity", subscriptionId: LZ_SUBS.identity, resourceGroup: "rg-identity-network", frontends: [{ name: "fe", publicIp: "203.0.113.101" }], backendPools: [{ name: "pool-web", vmIds: [] }] } as never));
    expect(evaluateRequest(t, pipInIdentity).deniedBy).toContain("Deny-Public-IP");
  });

  it("exports the network and the governance", () => {
    const t = lz();
    const bicep = toBicep(t);
    expect(bicep).toContain("resource afw_hub");
    expect(parseBicep(bicep, { context: t }).errors).toEqual([]);
    expect(toTerraform(t)).toContain("azurerm_firewall");
    const gov = toGovernanceBicep(t);
    expect(gov).toContain("Deny-HybridNetworking");
    expect(toGovernanceTerraform(t)).toContain("azurerm_management_group");
  });
});
