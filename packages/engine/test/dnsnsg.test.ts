import { describe, expect, it } from "vitest";
import { assignIps, resolveForVm, runCommand, type NsgRule, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

/**
 * Hub-and-spoke. dns01 (10.0.1.10) in the hub runs a DNS server forwarding to 168.63.129.16.
 * The zone contoso.internal is linked to the hub (where dns01 lives) and to spoke2.
 * spoke1 (web01) uses dns01; spoke2 (app02) uses Azure-provided DNS.
 */
function lab(): Topology {
  const t = hubAndSpoke();
  t.vnets[1].dnsServers = ["10.0.1.10"];
  t.vms.push({ id: "dns", name: "dns01", subnetId: "hub-nva", privateIp: "10.0.1.10", dnsServer: { forwarders: ["168.63.129.16"] } });
  t.privateDnsZones = [{ id: "ci", name: "contoso.internal", records: [{ name: "api", type: "A", values: ["10.0.1.4"] }], links: [{ name: "hub", vnetId: "hub" }, { name: "spoke2", vnetId: "spoke2" }] }];
  return assignIps(t);
}

const rule = (r: Partial<NsgRule> & Pick<NsgRule, "name" | "priority" | "direction" | "access">): NsgRule =>
  ({ protocol: "*", source: "*", destination: "*", destinationPorts: "*", ...r });

/** Attach an NSG to a subnet. */
function withNsg(t: Topology, subnetId: string, rules: NsgRule[]): Topology {
  t.nsgs.push({ id: `nsg-${subnetId}`, name: `nsg-${subnetId}`, rules });
  for (const v of t.vnets) for (const s of v.subnets) if (s.id === subnetId) s.nsgId = `nsg-${subnetId}`;
  return t;
}

const vm = (t: Topology, id: string) => t.vms.find((v) => v.id === id)!;

describe("NSGs and Azure-provided DNS (168.63.129.16)", () => {
  it("a deny-all outbound rule doesn't block Azure DNS", () => {
    const t = withNsg(lab(), "s2-app", [rule({ name: "deny-all-out", priority: 100, direction: "Outbound", access: "Deny" })]);
    expect(resolveForVm(t, vm(t, "app"), "api.contoso.internal")).toMatchObject({ ok: true, addresses: ["10.0.1.4"] });
    // ...but the same rule blocks ordinary traffic.
    expect(runCommand(t, "app", "nc -zv 10.0.1.4 22").trace?.ok).toBe(false);
  });

  it("a deny rule to 168.63.129.16 by IP doesn't block it either; only AzurePlatformDNS does", () => {
    const byIp = withNsg(lab(), "s2-app", [rule({ name: "deny-dns-ip", priority: 100, direction: "Outbound", access: "Deny", destination: "168.63.129.16" })]);
    expect(resolveForVm(byIp, vm(byIp, "app"), "api.contoso.internal")?.ok).toBe(true);
    const byTag = withNsg(lab(), "s2-app", [rule({ name: "deny-azure-dns", priority: 100, direction: "Outbound", access: "Deny", destination: "AzurePlatformDNS" })]);
    const a = resolveForVm(byTag, vm(byTag, "app"), "api.contoso.internal")!;
    expect(a).toMatchObject({ ok: false, timedOut: true });
    expect(a.path.join(" ")).toMatch(/deny-azure-dns.*AzurePlatformDNS/);
    expect(runCommand(byTag, "app", "nslookup api.contoso.internal").lines.join("\n")).toMatch(/timed out/);
  });

  it("an AzurePlatformDNS deny on the NIC NSG blocks too, and a higher-priority allow wins", () => {
    const t = lab();
    t.nsgs.push({ id: "nic", name: "nsg-nic", rules: [
      rule({ name: "allow-dns", priority: 100, direction: "Outbound", access: "Allow", destination: "AzurePlatformDNS", protocol: "Udp", destinationPorts: "53" }),
      rule({ name: "deny-dns", priority: 200, direction: "Outbound", access: "Deny", destination: "AzurePlatformDNS" }),
    ] });
    vm(t, "app").nicNsgId = "nic";
    expect(resolveForVm(t, vm(t, "app"), "api.contoso.internal")?.ok).toBe(true);
    t.nsgs[t.nsgs.length - 1].rules[0].priority = 300;
    expect(resolveForVm(t, vm(t, "app"), "api.contoso.internal")?.ok).toBe(false);
  });

  it("a UDR sending everything to a broken appliance doesn't affect Azure DNS", () => {
    const t = lab();
    t.routeTables.push({ id: "rt", name: "rt-spoke2", routes: [{ name: "all", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.9.9" }] });
    t.vnets[2].subnets[0].routeTableId = "rt";
    expect(resolveForVm(t, vm(t, "app"), "api.contoso.internal")?.ok).toBe(true);
  });
});

describe("NSGs and custom DNS servers (ordinary UDP 53 traffic)", () => {
  it("works through the default rules", () => {
    const t = lab();
    const a = resolveForVm(t, vm(t, "web"), "api.contoso.internal")!;
    expect(a).toMatchObject({ ok: true, server: "10.0.1.10", addresses: ["10.0.1.4"] });
    expect(a.trace?.ok).toBe(true);
  });

  it("an inbound deny on the DNS server's subnet times the query out", () => {
    const t = withNsg(lab(), "hub-nva", [rule({ name: "deny-dns-in", priority: 100, direction: "Inbound", access: "Deny", protocol: "Udp", destinationPorts: "53" })]);
    const a = resolveForVm(t, vm(t, "web"), "api.contoso.internal")!;
    expect(a).toMatchObject({ ok: false, timedOut: true });
    expect(a.path[0]).toMatch(/UDP 53 from web01 to dns01: .*deny-dns-in/);
    const out = runCommand(t, "web", "nslookup api.contoso.internal");
    expect(out.lines.join("\n")).toMatch(/connection timed out/);
  });

  it("an outbound deny-all on the client's subnet blocks the custom server (unlike Azure DNS)", () => {
    const t = withNsg(lab(), "s1-app", [rule({ name: "deny-all-out", priority: 100, direction: "Outbound", access: "Deny" })]);
    expect(resolveForVm(t, vm(t, "web"), "api.contoso.internal")).toMatchObject({ ok: false, timedOut: true });
  });

  it("an allow for UDP 53 above the deny fixes it", () => {
    const t = withNsg(lab(), "hub-nva", [
      rule({ name: "allow-dns", priority: 100, direction: "Inbound", access: "Allow", protocol: "Udp", source: "10.1.0.0/16", destinationPorts: "53" }),
      rule({ name: "deny-all-in", priority: 200, direction: "Inbound", access: "Deny" }),
    ]);
    expect(resolveForVm(t, vm(t, "web"), "api.contoso.internal")?.ok).toBe(true);
  });

  it("the DNS server's own forward to 168.63.129.16 is only blocked by AzurePlatformDNS on its NSG", () => {
    const denyAll = withNsg(lab(), "hub-nva", [rule({ name: "deny-all-out", priority: 100, direction: "Outbound", access: "Deny" })]);
    expect(resolveForVm(denyAll, vm(denyAll, "web"), "api.contoso.internal")?.ok).toBe(true);
    const tag = withNsg(lab(), "hub-nva", [rule({ name: "no-azure-dns", priority: 100, direction: "Outbound", access: "Deny", destination: "AzurePlatformDNS" })]);
    const a = resolveForVm(tag, vm(tag, "web"), "api.contoso.internal")!;
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/SERVFAIL/);
    expect(a.path.join(" ")).toMatch(/no-azure-dns/);
    expect(runCommand(tag, "web", "nslookup api.contoso.internal").lines.join("\n")).toMatch(/SERVFAIL/);
  });
});

describe("AzurePlatformDNS validation", () => {
  it("warns when the tag is used inbound or as a source", async () => {
    const { validate } = await import("../src/index");
    const t = withNsg(lab(), "s2-app", [rule({ name: "odd", priority: 100, direction: "Inbound", access: "Deny", source: "AzurePlatformDNS" })]);
    expect(validate(t).some((i) => i.severity === "warning" && /AzurePlatformDNS only works/.test(i.message))).toBe(true);
  });
});
