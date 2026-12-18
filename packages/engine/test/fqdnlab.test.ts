import { describe, expect, it } from "vitest";
import { assignIps, evaluateFirewall, resolveForVnet, runCommand, validate, type FirewallNetworkRule, type Topology } from "../src/index";
import { peer } from "./fixtures";

const SFTP = "sftp.files.packetwalk.lab";

/**
 * Mirrors the web app's fqdnRuleLab() template: afw-hub (10.0.1.4) with both spokes routed through
 * it, the company zone packetwalk.lab linked to the hub (sftp.files -> 10.2.1.5, the new server)
 * and the pilot zone files.packetwalk.lab linked to spoke 1 (sftp -> 10.2.1.4, the old one).
 */
function lab(opts: { proxy?: boolean; spoke1Dns?: string[]; rule?: Partial<FirewallNetworkRule> } = {}): Topology {
  const rule: FirewallNetworkRule = { name: "allow-sftp", protocols: ["Tcp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: [], destinationFqdns: [SFTP], destinationPorts: ["22"], ...opts.rule };
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
      { id: "s1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], dnsServers: opts.spoke1Dns, subnets: [{ id: "w1", name: "snet-workload", prefix: "10.1.1.0/24", routeTableId: "rt1" }] },
      { id: "s2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "w2", name: "snet-workload", prefix: "10.2.1.0/24", routeTableId: "rt2" }] },
    ],
    peerings: [...peer("hub", "s1"), ...peer("hub", "s2")].map((p) => (p.localVnetId === "hub" ? p : { ...p, allowForwardedTraffic: true })),
    nsgs: [],
    routeTables: [
      { id: "rt1", name: "rt-spoke1", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
      { id: "rt2", name: "rt-spoke2", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] },
    ],
    vms: [
      { id: "vm1", name: "vm-spoke1", os: "Linux", subnetId: "w1" },
      { id: "old", name: "vm-sftp-pilot", os: "Linux", subnetId: "w2", privateIp: "10.2.1.4", listeners: [{ protocol: "Tcp", port: 22 }] },
      { id: "new", name: "vm-sftp01", os: "Linux", subnetId: "w2", privateIp: "10.2.1.5", listeners: [{ protocol: "Tcp", port: 22 }] },
    ],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.20", policyId: "pol" }],
    firewallPolicies: [{
      id: "pol", name: "afwp-hub", dnsSettings: opts.proxy ? { enableProxy: true } : undefined,
      ruleCollectionGroups: opts.proxy !== undefined && opts.rule !== undefined ? [{ name: "DefaultNetworkRuleCollectionGroup", priority: 200, collections: [{ kind: "Network", name: "allow-sftp", priority: 100, action: "Allow", rules: [rule] }] }] : [],
    }],
    privateDnsZones: [
      { id: "zc", name: "packetwalk.lab", records: [{ name: "sftp.files", type: "A", values: ["10.2.1.5"] }], links: [{ name: "link-vnet-hub", vnetId: "hub" }] },
      { id: "zp", name: "files.packetwalk.lab", records: [{ name: "sftp", type: "A", values: ["10.2.1.4"] }], links: [{ name: "link-vnet-spoke1", vnetId: "s1" }] },
    ],
  });
}

const run = (t: Topology, line: string) => runCommand(t, "vm1", line);
const fw = (t: Topology) => t.firewalls!.find((f) => f.id === "fw")!;

describe("lab: FQDNs in network rules, and why clients should use the DNS proxy", () => {
  it("starts valid; spoke 1 and the hub disagree about the name", () => {
    const t = lab();
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    expect(resolveForVnet(t, "s1", SFTP).addresses).toEqual(["10.2.1.4"]);
    expect(resolveForVnet(t, "hub", SFTP).addresses).toEqual(["10.2.1.5"]);
    const nc = run(t, `nc -zv ${SFTP} 22`);
    expect(nc.destinationIp).toBe("10.2.1.4");
    expect(nc.trace?.ok).toBe(false);
  });

  it("an FQDN rule needs DNS proxy (validation)", () => {
    const t = lab({ proxy: false, rule: {} });
    expect(validate(t).some((i) => i.severity === "error" && /DNS proxy/i.test(i.message))).toBe(true);
  });

  it("with proxy + FQDN rule, the firewall allows 10.2.1.5 but the client still goes to 10.2.1.4", () => {
    const t = lab({ proxy: true, rule: {} });
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    expect(evaluateFirewall(t, fw(t), { srcIp: "10.1.1.4", dstIp: "10.2.1.5", protocol: "Tcp", port: 22 }).action).toBe("Allow");
    const d = evaluateFirewall(t, fw(t), { srcIp: "10.1.1.4", dstIp: "10.2.1.4", protocol: "Tcp", port: 22 });
    expect(d.action).toBe("Deny");
    expect(d.log).toMatch(/didn't return 10\.2\.1\.4/);
    const nc = run(t, `nc -zv ${SFTP} 22`);
    expect(nc.destinationIp).toBe("10.2.1.4");
    expect(nc.trace?.ok).toBe(false);
    expect(nc.lines.join("\n")).toMatch(/didn't return 10\.2\.1\.4/);
  });

  it("pointing spoke 1 at the firewall makes them agree, and SSH passes through afw-hub", () => {
    const t = lab({ proxy: true, rule: {}, spoke1Dns: ["10.0.1.4"] });
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    expect(resolveForVnet(t, "s1", SFTP).addresses).toEqual(["10.2.1.5"]);
    const ns = run(t, `nslookup ${SFTP}`).lines.join("\n");
    expect(ns).toMatch(/10\.0\.1\.4/);
    expect(ns).toMatch(/10\.2\.1\.5/);
    const nc = run(t, `nc -zv ${SFTP} 22`);
    expect(nc.destinationIp).toBe("10.2.1.5");
    expect(nc.trace?.ok).toBe(true);
    expect(nc.trace?.hops).toContain("fw");
  });
});
