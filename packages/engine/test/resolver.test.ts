import { describe, expect, it } from "vitest";
import { inboundEndpointIp, matchForwardingRule, requiredActions, resolveDns, resolveForVm, runCommand, toBicep, toQuickBuild, validate, walk, type Topology } from "../src/index";
import { resolverNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const vm = (t: Topology, name: string) => t.vms.find((v) => v.name === name)!;
const clone = (t: Topology): Topology => JSON.parse(JSON.stringify(t));

describe("DNS private resolver", () => {
  it("validates the sample network", () => {
    expect(errors(resolverNet())).toEqual([]);
    expect(warnings(resolverNet())).toEqual([]);
  });

  it("gives a dynamic inbound endpoint the subnet's fifth address", () => {
    const t = resolverNet();
    expect(inboundEndpointIp(t, t.dnsResolvers![0].inboundEndpoints[0])).toBe("10.0.0.4");
  });

  it("forwards a linked VNet's queries by rule through the outbound endpoint", () => {
    const t = resolverNet();
    const a = resolveForVm(t, vm(t, "app01"), "srv.corp.contoso.com")!;
    expect(a).toMatchObject({ ok: true, addresses: ["10.100.1.20"], server: "168.63.129.16" });
    expect(a.path.join(" ")).toMatch(/rule corp .*frs-hub.*out-01/);
    expect(a.path.join(" ")).toMatch(/dc01/);
    // hub01's VNet isn't linked to the ruleset, and corp.contoso.com isn't linked to the hub.
    expect(resolveForVm(t, vm(t, "hub01"), "srv.corp.contoso.com")!.ok).toBe(false);
  });

  it("consults private DNS zones linked to the VNet before the ruleset", () => {
    const t = resolverNet();
    t.privateDnsZones!.push({ id: "corp2", name: "corp.contoso.com", records: [{ name: "srv", type: "A", values: ["10.1.1.99"] }], links: [{ name: "l", vnetId: "spoke1" }] });
    const a = resolveDns(t, "spoke1", "srv.corp.contoso.com");
    expect(a).toMatchObject({ ok: true, addresses: ["10.1.1.99"], source: "private-zone" });
  });

  it("uses the longest matching enabled rule, and the wildcard skips Azure's reserved domains", () => {
    const rs = resolverNet().dnsForwardingRulesets![0];
    rs.rules.push({ name: "all", domainName: ".", targetDnsServers: [{ ipAddress: "10.100.1.4" }] });
    rs.rules.push({ name: "deep", domainName: "eu.corp.contoso.com.", targetDnsServers: [{ ipAddress: "10.100.1.4" }], state: "Disabled" });
    expect(matchForwardingRule(rs, "x.eu.corp.contoso.com")?.name).toBe("corp");
    rs.rules[2].state = "Enabled";
    expect(matchForwardingRule(rs, "x.eu.corp.contoso.com")?.name).toBe("deep");
    expect(matchForwardingRule(rs, "example.org")?.name).toBe("all");
    expect(matchForwardingRule(rs, "stlab.blob.core.windows.net")).toBeUndefined();
  });

  it("answers at the inbound endpoint like Azure DNS from the resolver's VNet", () => {
    const t = resolverNet();
    expect(resolveForVm(t, vm(t, "app01"), "api.internal.contoso.com")!.ok).toBe(false);
    t.vnets[1].dnsServers = ["10.0.0.4"];
    const a = resolveForVm(t, vm(t, "app01"), "api.internal.contoso.com")!;
    expect(a).toMatchObject({ ok: true, addresses: ["10.0.1.50"], server: "10.0.0.4", source: "private-zone" });
    expect(a.path.join(" ")).toMatch(/inbound endpoint dnspr-hub\/in-01 \(10\.0\.0\.4\)/);
    // spoke1 now uses custom DNS: its ruleset link no longer applies to its VMs (validation warns).
    expect(warnings(t).join(" ")).toMatch(/uses custom DNS servers/);
    expect(resolveForVm(t, vm(t, "app01"), "srv.corp.contoso.com")!.ok).toBe(false);
  });

  it("walks UDP 53 to the inbound endpoint, so its subnet's NSG applies", () => {
    const t = resolverNet();
    t.vnets[1].dnsServers = ["10.0.0.4"];
    t.nsgs.push({ id: "n", name: "nsg-dns-in", rules: [{ name: "Deny-Spoke", priority: 100, direction: "Inbound", access: "Deny", protocol: "*", source: "10.1.0.0/16", destination: "*", destinationPorts: "*" }] });
    t.vnets[0].subnets[0].nsgId = "n";
    const a = resolveForVm(t, vm(t, "app01"), "api.internal.contoso.com")!;
    expect(a.timedOut).toBe(true);
    expect(a.path.join(" ")).toMatch(/nsg-dns-in/);
  });

  it("only answers DNS: ping gets no reply", () => {
    const t = resolverNet();
    const tr = walk(t, { sourceVmId: "app01", destinationIp: "10.0.0.4", protocol: "Icmp" });
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/only answers DNS/);
    expect(walk(t, { sourceVmId: "app01", destinationIp: "10.0.0.4", protocol: "Udp", port: 53 }).ok).toBe(true);
  });

  it("nslookup <name> <server> asks that server", () => {
    const t = resolverNet();
    const out = runCommand(t, "app01", "nslookup api.internal.contoso.com 10.0.0.4").lines.join("\n");
    expect(out).toMatch(/10\.0\.1\.50/);
    expect(out).toMatch(/Address:\s+10\.0\.0\.4/);
  });

  it("detects a forwarding loop through the inbound endpoint", () => {
    const t = resolverNet();
    t.dnsForwardingRulesets![0].rules.push({ name: "internal", domainName: "partner.example.", targetDnsServers: [{ ipAddress: "10.0.0.4" }] });
    t.dnsForwardingRulesets![0].vnetLinks.push({ name: "link-hub", vnetId: "hub" });
    expect(warnings(t).join(" ")).toMatch(/DNS resolution loop/);
    const a = resolveForVm(t, vm(t, "app01"), "x.partner.example")!;
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/loop/);
  });

  it("fails with SERVFAIL when no destination answers", () => {
    const t = resolverNet();
    t.dnsForwardingRulesets![0].rules[0].targetDnsServers = [{ ipAddress: "192.168.50.10" }];
    const out = runCommand(t, "app01", "nslookup srv.corp.contoso.com").lines.join("\n");
    expect(out).toMatch(/SERVFAIL/);
    expect(out).toMatch(/on-premises servers aren't simulated/);
  });

  it("enforces Learn's rules", () => {
    const sized = resolverNet(); sized.vnets[0].subnets[2].delegations = ["Microsoft.Network/dnsResolvers"]; sized.dnsResolvers![0].inboundEndpoints[0].subnetId = "hub-vm"; sized.vms = sized.vms.filter((v) => v.id !== "hub01"); sized.vnets[0].subnets[2].prefix = "10.0.2.0/23";
    expect(errors(sized).join(" ")).toMatch(/between \/28 and \/24/);
    const undelegated = resolverNet(); delete undelegated.vnets[0].subnets[1].delegations;
    expect(errors(undelegated).join(" ")).toMatch(/must be delegated to Microsoft\.Network\/dnsResolvers/);
    const shared = resolverNet(); shared.dnsResolvers![0].outboundEndpoints[0].subnetId = "dns-in";
    expect(errors(shared).join(" ")).toMatch(/can't share a subnet/);
    const busy = resolverNet(); busy.vms.push({ id: "x", name: "x01", subnetId: "dns-out" });
    expect(errors(busy).join(" ")).toMatch(/can't be used for other services/);
    const two = resolverNet(); two.dnsResolvers!.push({ id: "r2", name: "dnspr-2", vnetId: "hub", inboundEndpoints: [], outboundEndpoints: [] });
    expect(errors(two).join(" ")).toMatch(/can't share a virtual network/);
    const azdns = resolverNet(); azdns.dnsForwardingRulesets![0].rules[0].targetDnsServers = [{ ipAddress: "168.63.129.16" }];
    expect(errors(azdns).join(" ")).toMatch(/168\.63\.129\.16/);
    const dot = resolverNet(); dot.dnsForwardingRulesets![0].rules[0].domainName = "corp.contoso.com";
    expect(errors(dot).join(" ")).toMatch(/dot-terminated/);
    const twice = resolverNet(); twice.dnsForwardingRulesets!.push({ id: "f2", name: "frs-2", outboundEndpointIds: ["out-01"], rules: [], vnetLinks: [{ name: "l", vnetId: "spoke1" }] });
    expect(errors(twice).join(" ")).toMatch(/already linked to ruleset frs-hub/);
    const reserved = resolverNet(); reserved.dnsResolvers![0].inboundEndpoints[0].privateIp = "10.0.0.2";
    expect(errors(reserved).join(" ")).toMatch(/reserves/);
    const gone = resolverNet(); gone.dnsResolvers![0].outboundEndpoints = [];
    expect(errors(gone).join(" ")).toMatch(/outbound endpoint can't be deleted until the rulesets using it are deleted/);
    const name = resolverNet(); name.dnsForwardingRulesets![0].rules[0].name = "1corp";
    expect(errors(name).join(" ")).toMatch(/must begin with a letter/);
  });

  it("needs RBAC on the resolver, the subnets it joins and VNets a ruleset links", () => {
    const before = resolverNet();
    const after = clone(before);
    after.dnsForwardingRulesets![0].vnetLinks.push({ name: "link-onprem", vnetId: "onprem" });
    const acts = requiredActions(before, after).map((a) => a.action);
    expect(acts).toContain("Microsoft.Network/dnsForwardingRulesets/write");
    expect(acts).toContain("Microsoft.Network/virtualNetworks/join/action");
  });

  it("is noted as not exported yet", () => {
    expect(toBicep(resolverNet())).toMatch(/Not exported yet: 1 DNS private resolver, 1 forwarding ruleset/);
    expect(toQuickBuild(resolverNet())).toMatch(/1 DNS private resolver\(s\)/);
  });
});
