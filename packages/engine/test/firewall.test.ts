import { describe, expect, it } from "vitest";
import { INTERNET_SOURCE, validate, walk, type FirewallRuleCollection, type Topology } from "../src/index";
import { hubAndSpoke, peer } from "./fixtures";

/** Hub with Azure Firewall (10.0.2.4, public 203.0.113.10); both spokes default-route to it. */
function withFirewall(collections: FirewallRuleCollection[], opts: { spoke2Udr?: boolean } = {}): Topology {
  const t = hubAndSpoke();
  const spoke2Udr = opts.spoke2Udr ?? true;
  return {
    ...t,
    peerings: [...peer("hub", "spoke1", { allowForwardedTraffic: true }), ...peer("hub", "spoke2", { allowForwardedTraffic: true })],
    vnets: t.vnets.map((v) =>
      v.id === "hub"
        ? { ...v, subnets: [...v.subnets, { id: "hub-fw", name: "AzureFirewallSubnet", prefix: "10.0.2.0/26" }] }
        : {
            ...v,
            subnets: v.subnets.map((s) =>
              s.id === "s1-app" ? { ...s, routeTableId: "rt1" } : s.id === "s2-app" && spoke2Udr ? { ...s, routeTableId: "rt2" } : s,
            ),
          },
    ),
    routeTables: [
      { id: "rt1", name: "rt-spoke1", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.4" }] },
      { id: "rt2", name: "rt-spoke2", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.2.4" }] },
    ],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "hub-fw", publicIp: "203.0.113.10", policyId: "pol" }],
    firewallPolicies: [{ id: "pol", name: "afwp-hub", ruleCollectionGroups: [{ name: "rcg-main", priority: 200, collections }] }],
  };
}

const allowSpokes: FirewallRuleCollection = {
  kind: "Network", name: "rc-spokes", priority: 200, action: "Allow",
  rules: [{ name: "spoke1-to-spoke2-https", protocols: ["Tcp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: ["10.2.0.0/16"], destinationPorts: ["443"] }],
};

describe("Azure Firewall", () => {
  it("denies by default when no rule matches", () => {
    const tr = walk(withFirewall([]), { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/deny by default/);
  });

  it("allows spoke to spoke with a network rule, without SNAT", () => {
    const tr = walk(withFirewall([allowSpokes]), { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(true);
    expect(tr.hops).toEqual(["fw"]);
    expect(tr.delivered?.srcIp).toBe("10.1.1.4");
  });

  it("network rules don't SNAT private destinations, so the reply needs its own route back", () => {
    const tr = walk(withFirewall([allowSpokes], { spoke2Udr: false }), { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/can't get back/);
  });

  it("application rules always SNAT, so the same flow works without a return route", () => {
    const app: FirewallRuleCollection = {
      kind: "Application", name: "rc-web", priority: 300, action: "Allow",
      rules: [{ name: "app02", sourceAddresses: ["10.1.0.0/16"], protocols: [{ type: "Https", port: 443 }], targetFqdns: ["*.contoso.internal"] }],
    };
    const t = withFirewall([app], { spoke2Udr: false });
    const tr = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443, fqdn: "app02.contoso.internal" });
    expect(tr.ok).toBe(true);
    expect(tr.delivered?.srcIp).toBe("10.0.2.4");
    const noHost = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(noHost.ok).toBe(false);
    expect(noHost.steps.some((s) => s.detail.includes("need a host name"))).toBe(true);
  });

  it("processes network rules before application rules, whatever the priorities", () => {
    const denyNet: FirewallRuleCollection = {
      kind: "Network", name: "rc-deny", priority: 60000, action: "Deny",
      rules: [{ name: "deny-all", protocols: ["Any"], sourceAddresses: ["*"], destinationAddresses: ["*"], destinationPorts: ["*"] }],
    };
    const allowApp: FirewallRuleCollection = {
      kind: "Application", name: "rc-app", priority: 100, action: "Allow",
      rules: [{ name: "any", sourceAddresses: ["*"], protocols: [{ type: "Https", port: 443 }], targetFqdns: ["*"] }],
    };
    const tr = walk(withFirewall([allowApp, denyNet]), { sourceVmId: "web", destinationIp: "20.50.1.1", protocol: "Tcp", port: 443, fqdn: "www.example.com" });
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/deny-all/);
  });

  it("lower priority number wins between collections of the same type", () => {
    const deny: FirewallRuleCollection = { ...allowSpokes, name: "rc-block", priority: 100, action: "Deny" };
    const tr = walk(withFirewall([allowSpokes, deny]), { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/rc-block/);
  });

  it("egresses to the internet from the firewall's public IP", () => {
    const out: FirewallRuleCollection = {
      kind: "Network", name: "rc-out", priority: 200, action: "Allow",
      rules: [{ name: "dns", protocols: ["Udp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: ["*"], destinationPorts: ["53"] }],
    };
    const tr = walk(withFirewall([out]), { sourceVmId: "web", destinationIp: "8.8.8.8", protocol: "Udp", port: 53 });
    expect(tr.ok).toBe(true);
    expect(tr.steps.some((s) => s.detail.includes("203.0.113.10"))).toBe(true);
  });

  it("DNAT publishes a spoke server; inbound is SNATed so no return route is needed", () => {
    const dnat: FirewallRuleCollection = {
      kind: "Dnat", name: "rc-dnat", priority: 100,
      rules: [{ name: "app02-https", sourceAddresses: ["*"], protocols: ["Tcp"], destinationAddress: "203.0.113.10", destinationPort: 8443, translatedAddress: "10.2.1.4", translatedPort: 443 }],
    };
    const t = withFirewall([dnat], { spoke2Udr: false });
    const tr = walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.10", protocol: "Tcp", port: 8443 });
    expect(tr.ok).toBe(true);
    expect(tr.delivered).toMatchObject({ srcIp: "10.0.2.4", dstIp: "10.2.1.4", port: 443 });
    const wrongPort = walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.10", protocol: "Tcp", port: 22 });
    expect(wrongPort.ok).toBe(false);
  });

  it("validates firewall placement, subnet NSGs and the firewall subnet's default route", () => {
    const t = withFirewall([allowSpokes]);
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    const bad: Topology = {
      ...t,
      nsgs: [{ id: "n", name: "nsg-x", rules: [] }],
      routeTables: [...t.routeTables, { id: "rtfw", name: "rt-fw", routes: [{ name: "d", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] }],
      vnets: t.vnets.map((v) => ({ ...v, subnets: v.subnets.map((s) => (s.id === "hub-fw" ? { ...s, nsgId: "n", routeTableId: "rtfw" } : s)) })),
      firewalls: [...t.firewalls!, { id: "fw2", name: "afw-2", subnetId: "hub-nva", publicIp: "10.9.9.9" }],
    };
    const msgs = validate(bad).map((i) => i.message).join("\n");
    expect(msgs).toMatch(/NSGs can't be associated with AzureFirewallSubnet/);
    expect(msgs).toMatch(/direct internet access/);
    expect(msgs).toMatch(/subnet named AzureFirewallSubnet/);
    expect(msgs).toMatch(/private address/);
  });
});
