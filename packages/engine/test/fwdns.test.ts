import { describe, expect, it } from "vitest";
import { assignIps, toBicep, toTerraform, resolveForFirewall, resolveForVm, runCommand, validate, walk, type FirewallNetworkRule, type Topology } from "../src/index";
import { hubAndSpoke, peer } from "./fixtures";

const issues = (t: Topology, sev: "error" | "warning") => validate(t).filter((i) => i.severity === sev).map((i) => i.message);
const BLOB = "stlab01.blob.core.windows.net";

/**
 * Hub: nva01 (10.0.1.4), blob private endpoint (10.0.2.4), afw-hub (10.0.3.4). The privatelink
 * zone and contoso.internal (app -> app02) are linked to the hub only. Spokes use the firewall as
 * their DNS server and send everything else through it.
 */
function lab(opts: { proxy?: boolean; servers?: string[]; rules?: FirewallNetworkRule[] } = {}): Topology {
  const t = hubAndSpoke();
  t.vnets[0].subnets.push({ id: "hub-pe", name: "snet-pe", prefix: "10.0.2.0/24" }, { id: "hub-fw", name: "AzureFirewallSubnet", prefix: "10.0.3.0/26" });
  t.vnets[1].dnsServers = ["10.0.3.4"];
  t.vnets[1].subnets[0].routeTableId = "rt1";
  t.vnets[2].subnets[0].routeTableId = "rt2";
  t.peerings = [...peer("hub", "spoke1", { allowForwardedTraffic: true }), ...peer("hub", "spoke2", { allowForwardedTraffic: true })];
  t.routeTables = [{ id: "rt1", name: "rt-spoke1", routes: [{ name: "to-spoke2", prefix: "10.2.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.3.4" }] },
    { id: "rt2", name: "rt-spoke2", routes: [{ name: "to-spoke1", prefix: "10.1.0.0/16", nextHopType: "VirtualAppliance", nextHopIp: "10.0.3.4" }] }];
  t.storageAccounts = [{ id: "st1", name: "stlab01" }];
  t.privateDnsZones = [
    { id: "pl", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-hub", vnetId: "hub" }] },
    { id: "ci", name: "contoso.internal", records: [{ name: "app", type: "A", values: ["10.2.1.4"] }], links: [{ name: "link-hub", vnetId: "hub" }] },
  ];
  t.privateEndpoints = [{ id: "pe1", name: "pe-stlab01", subnetId: "hub-pe", storageAccountId: "st1", subresource: "blob", privateDnsZoneIds: ["pl"] }];
  t.firewalls = [{ id: "fw", name: "afw-hub", subnetId: "hub-fw", publicIp: "203.0.113.10", policyId: "pol" }];
  t.firewallPolicies = [{
    id: "pol", name: "afwp-hub",
    dnsSettings: { enableProxy: opts.proxy ?? true, servers: opts.servers },
    ruleCollectionGroups: opts.rules ? [{ name: "rcg", priority: 200, collections: [{ kind: "Network", name: "rc-net", priority: 200, action: "Allow", rules: opts.rules }] }] : [],
  }];
  return assignIps(t);
}

const web = (t: Topology) => t.vms.find((v) => v.id === "web")!;

describe("Azure Firewall DNS proxy", () => {
  it("answers spoke clients with the zones linked to the firewall's VNet", () => {
    const t = lab();
    expect(issues(t, "error")).toEqual([]);
    const a = resolveForVm(t, web(t), BLOB)!;
    expect(a.ok).toBe(true);
    expect(a.addresses).toEqual(["10.0.2.4"]);
    expect(a.server).toBe("10.0.3.4");
    expect(a.path.join(" ")).toMatch(/afw-hub.*DNS proxy/);
    expect(a.path.join(" ")).toMatch(/168\.63\.129\.16.*vnet-hub/);
    expect(a.trace?.ok).toBe(true);
  });

  it("times out when DNS proxy is off, and validation warns", () => {
    const t = lab({ proxy: false });
    const a = resolveForVm(t, web(t), BLOB)!;
    expect(a.ok).toBe(false);
    expect(a.timedOut).toBe(true);
    expect(a.path.join(" ")).toMatch(/DNS proxy off/);
    expect(issues(t, "warning").join(" ")).toMatch(/DNS proxy off/);
    const tr = walk(t, { sourceVmId: "web", destinationIp: "10.0.3.4", protocol: "Udp", port: 53 });
    expect(tr.ok).toBe(false);
  });

  it("the proxied query is an ordinary UDP 53 packet: a client NSG can block it", () => {
    const t = lab();
    t.nsgs = [{ id: "n1", name: "nsg-web", rules: [{ name: "no-dns", priority: 100, direction: "Outbound", access: "Deny", protocol: "Udp", source: "*", sourcePorts: "*", destination: "10.0.3.4", destinationPorts: "53" }] }];
    t.vms = t.vms.map((v) => (v.id === "web" ? { ...v, nicNsgId: "n1" } : v));
    const a = resolveForVm(t, web(t), BLOB)!;
    expect(a.ok).toBe(false);
    expect(a.path.join(" ")).toMatch(/no-dns/);
  });

  it("a spoke on Azure-provided DNS gets the public endpoint (the zone isn't linked to it)", () => {
    const t = lab();
    const app = t.vms.find((v) => v.id === "app")!;
    const a = resolveForVm(t, app, BLOB)!;
    expect(a.source).toBe("public");
  });

  it("forwards to the policy's custom DNS servers instead of Azure DNS", () => {
    let t = lab({ servers: ["10.0.1.4"] });
    t.vms = t.vms.map((v) => (v.id === "nva" ? { ...v, dnsServer: {} } : v));
    // nva01 has no forwarders: root hints, so only the public answer.
    let a = resolveForVm(t, web(t), BLOB)!;
    expect(a.source).toBe("public");
    expect(a.path.join(" ")).toMatch(/afw-hub forwarded it to nva01/);
    t = { ...t, vms: t.vms.map((v) => (v.id === "nva" ? { ...v, dnsServer: { forwarders: ["168.63.129.16"] } } : v)) };
    a = resolveForVm(t, web(t), BLOB)!;
    expect(a.addresses).toEqual(["10.0.2.4"]);
  });

  it("doesn't fall back when its custom DNS servers don't answer", () => {
    const t = lab({ servers: ["10.0.1.200"] });
    const a = resolveForFirewall(t, t.firewalls![0], BLOB);
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/doesn't fall back/);
  });

  it("nslookup from the terminal names the firewall as the server", () => {
    const t = lab();
    const out = runCommand(t, "web", `nslookup ${BLOB}`).lines.join("\n");
    expect(out).toMatch(/10\.0\.3\.4/);
    expect(out).toMatch(/10\.0\.2\.4/);
  });
});

describe("FQDNs in network rules", () => {
  const rule: FirewallNetworkRule = { name: "to-app", protocols: ["Tcp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: [], destinationFqdns: ["app.contoso.internal"], destinationPorts: ["443"] };

  it("match the IPs the firewall resolves with its own DNS settings", () => {
    const t = lab({ rules: [rule] });
    expect(issues(t, "error")).toEqual([]);
    const tr = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(true);
    expect(tr.steps.some((s) => s.kind === "firewall" && /to-app/.test(s.detail))).toBe(true);
  });

  it("don't match an address the FQDN doesn't resolve to", () => {
    const t = lab({ rules: [{ ...rule, destinationFqdns: ["stlab01.blob.core.windows.net"] }] });
    const tr = walk(t, { sourceVmId: "web", destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(false);
    expect(tr.steps.map((s) => s.detail).join(" ")).toMatch(/names FQDNs/);
  });

  it("need DNS proxy, and don't take wildcards", () => {
    expect(issues(lab({ proxy: false, rules: [rule] }), "error").join(" ")).toMatch(/need DNS proxy/);
    expect(issues(lab({ rules: [{ ...rule, destinationFqdns: ["*.contoso.internal"] }] }), "error").join(" ")).toMatch(/doesn't support wildcards/);
  });
});

describe("firewall policy DNS settings validation", () => {
  it("allows at most 15 servers, valid IPs, none inside AzureFirewallSubnet", () => {
    const many = Array.from({ length: 16 }, (_, i) => `10.0.1.${i + 10}`);
    expect(issues(lab({ servers: many }), "error").join(" ")).toMatch(/at most 15/);
    expect(issues(lab({ servers: ["10.0.3.10"] }), "error").join(" ")).toMatch(/AzureFirewallSubnet/);
    expect(issues(lab({ servers: ["nope"] }), "error").join(" ")).toMatch(/isn't a valid IP/);
  });
});

describe("DNS settings in IaC export", () => {
  it("writes dnsSettings / dns {} and network rule FQDNs", () => {
    const t = lab({ servers: ["10.0.1.4"], rules: [{ name: "to-app", protocols: ["Tcp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: [], destinationFqdns: ["app.contoso.internal"], destinationPorts: ["443"] }] });
    const b = toBicep(t);
    expect(b).toContain("dnsSettings: { enableProxy: true, servers: [ '10.0.1.4' ] }");
    expect(b).toContain("destinationFqdns: [ 'app.contoso.internal' ]");
    const tf = toTerraform(t);
    expect(tf).toMatch(/dns \{\s+proxy_enabled = true\s+servers       = \["10.0.1.4"\]/);
    expect(tf).toContain('destination_fqdns     = ["app.contoso.internal"]');
    expect(tf).not.toMatch(/destination_addresses = \[\]/);
  });
});
