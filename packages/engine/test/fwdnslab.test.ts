import { describe, expect, it } from "vitest";
import { assignIps, resolveForVnet, runCommand, validate, type Topology } from "../src/index";
import { peer } from "./fixtures";

const BLOB = "stpacketwalkfw.blob.core.windows.net";

/**
 * Mirrors the web app's firewallDnsLab() template: forcedTunnelLab's hub (afw-hub 10.0.1.4) plus a
 * blob private endpoint at 10.0.2.4 whose privatelink zone is linked to the hub only.
 */
function lab(opts: { proxy?: boolean; spoke1Dns?: string[] } = {}): Topology {
  return assignIps({
    vnets: [
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }, { id: "pe", name: "snet-pe", prefix: "10.0.2.0/24" }] },
      { id: "s1", name: "vnet-spoke1", addressSpaces: ["10.1.0.0/16"], dnsServers: opts.spoke1Dns, subnets: [{ id: "w1", name: "snet-workload", prefix: "10.1.1.0/24", defaultOutboundAccess: true }] },
      { id: "s2", name: "vnet-spoke2", addressSpaces: ["10.2.0.0/16"], subnets: [{ id: "w2", name: "snet-workload", prefix: "10.2.1.0/24", defaultOutboundAccess: true }] },
    ],
    peerings: [...peer("hub", "s1"), ...peer("hub", "s2")].map((p) => (p.localVnetId === "hub" ? p : { ...p, allowForwardedTraffic: true })),
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "vm1", name: "vm-spoke1", os: "Linux", subnetId: "w1" },
      { id: "vm2", name: "vm-spoke2", os: "Linux", subnetId: "w2" },
    ],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.20", policyId: "pol" }],
    firewallPolicies: [{ id: "pol", name: "afwp-hub", ruleCollectionGroups: [], dnsSettings: opts.proxy ? { enableProxy: true } : undefined }],
    storageAccounts: [{ id: "st", name: "stpacketwalkfw", publicNetworkAccess: "Disabled" }],
    privateEndpoints: [{ id: "pe1", name: "pe-stpacketwalkfw-blob", subnetId: "pe", privateIp: "10.0.2.4", storageAccountId: "st", subresource: "blob", privateDnsZoneIds: ["z"] }],
    privateDnsZones: [{ id: "z", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-vnet-hub", vnetId: "hub" }] }],
  });
}

const run = (t: Topology, line: string) => runCommand(t, "vm1", line);

describe("lab: resolve private endpoints through the firewall's DNS proxy", () => {
  it("starts valid, with spoke 1 getting the public endpoint and a 403", () => {
    const t = lab();
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    expect(resolveForVnet(t, "s1", BLOB).source).toBe("public");
    expect(run(t, `curl https://${BLOB}/`).lines.join("\n")).toMatch(/403/);
  });

  it("pointing the spoke at the firewall before turning the proxy on times out", () => {
    const t = lab({ spoke1Dns: ["10.0.1.4"] });
    expect(resolveForVnet(t, "s1", BLOB).timedOut).toBe(true);
    expect(run(t, `nslookup ${BLOB}`).lines.join("\n")).toMatch(/timed out|DNS proxy/i);
  });

  it("with the proxy on and spoke 1 using it, nslookup and curl go private", () => {
    const t = lab({ proxy: true, spoke1Dns: ["10.0.1.4"] });
    expect(validate(t).filter((i) => i.severity !== "error" && /DNS/.test(i.message))).toEqual([]);
    const ns = run(t, `nslookup ${BLOB}`);
    expect(ns.lines.join("\n")).toMatch(/10\.0\.1\.4/);
    expect(ns.lines.join("\n")).toMatch(/10\.0\.2\.4/);
    const curl = run(t, `curl https://${BLOB}/`);
    expect(curl.destinationIp).toBe("10.0.2.4");
    expect(curl.trace?.ok).toBe(true);
    expect(curl.lines.join("\n")).not.toMatch(/403/);
    // Spoke 2 still uses Azure-provided DNS.
    expect(resolveForVnet(t, "s2", BLOB).source).toBe("public");
  });
});
