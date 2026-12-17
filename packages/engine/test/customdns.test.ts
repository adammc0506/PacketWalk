import { describe, expect, it } from "vitest";
import { assignIps, resolveForVnet, runCommand, toBicep, toTerraform, validate, type DnsServerRole, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

/**
 * Hub-and-spoke with a blob private endpoint in the hub, its privatelink zone linked to the hub
 * only, and a DNS server VM (dns01, 10.0.1.10) in the hub. spoke1 uses dns01 as its DNS server.
 */
function lab(role: DnsServerRole = { forwarders: ["168.63.129.16"] }, spokeServers = ["10.0.1.10"]): Topology {
  const t = hubAndSpoke();
  t.vnets[0].subnets.push({ id: "hub-pe", name: "snet-pe", prefix: "10.0.2.0/24" });
  t.vnets[1].dnsServers = spokeServers;
  t.vms.push({ id: "dns", name: "dns01", subnetId: "hub-nva", privateIp: "10.0.1.10", os: "Windows", dnsServer: role });
  t.storageAccounts = [{ id: "st1", name: "stlab01" }];
  t.privateDnsZones = [
    { id: "pl", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-hub", vnetId: "hub" }] },
    { id: "ci", name: "contoso.internal", records: [{ name: "api", type: "A", values: ["10.0.1.4"] }], links: [{ name: "link-spoke1", vnetId: "spoke1" }] },
  ];
  t.privateEndpoints = [{ id: "pe1", name: "pe-stlab01", subnetId: "hub-pe", storageAccountId: "st1", subresource: "blob", privateDnsZoneIds: ["pl"] }];
  return assignIps(t);
}

describe("custom DNS servers on a VNet", () => {
  it("forwards to 168.63.129.16 and answers from zones linked to the DNS server's VNet", () => {
    const a = resolveForVnet(lab(), "spoke1", "stlab01.blob.core.windows.net");
    expect(a).toMatchObject({ ok: true, addresses: ["10.0.2.4"], server: "10.0.1.10", source: "private-zone" });
    expect(a.path.join(" ")).toMatch(/dns01 sent it to 168\.63\.129\.16/);
  });

  it("no longer queries zones linked to the client's own VNet", () => {
    const a = resolveForVnet(lab(), "spoke1", "api.contoso.internal");
    expect(a.ok).toBe(false);
    // Without custom DNS, the same VNet resolves it from its linked zone.
    const t = lab();
    t.vnets[1].dnsServers = [];
    expect(resolveForVnet(t, "spoke1", "api.contoso.internal").addresses).toEqual(["10.0.1.4"]);
  });

  it("with no forwarder (root hints) answers the public endpoint, never the private zone", () => {
    const a = resolveForVnet(lab({}), "spoke1", "stlab01.blob.core.windows.net");
    expect(a).toMatchObject({ ok: true, addresses: ["192.0.2.10"], source: "public" });
    expect(a.cnames[0]).toEqual(["stlab01.blob.core.windows.net", "stlab01.privatelink.blob.core.windows.net"]);
    expect(a.note).toMatch(/doesn't forward/);
  });

  it("follows the public CNAME into a conditional forwarder for the privatelink zone", () => {
    const a = resolveForVnet(lab({ conditionalForwarders: [{ domain: "privatelink.blob.core.windows.net", servers: ["168.63.129.16"] }] }), "spoke1", "stlab01.blob.core.windows.net");
    expect(a).toMatchObject({ ok: true, addresses: ["10.0.2.4"] });
    expect(a.path.join(" ")).toMatch(/conditional forwarder for privatelink\.blob\.core\.windows\.net/);
  });

  it("the most specific conditional forwarder wins over the default forwarder", () => {
    const role = { forwarders: ["168.63.129.16"], conditionalForwarders: [{ domain: "blob.core.windows.net", servers: ["10.9.9.9"] }] };
    const a = resolveForVnet(lab(role), "spoke1", "stlab01.blob.core.windows.net");
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/SERVFAIL/);
  });

  it("a server that doesn't exist or can't be reached times out, then the next is tried", () => {
    expect(resolveForVnet(lab(undefined, ["10.5.5.5"]), "spoke1", "stlab01.blob.core.windows.net")).toMatchObject({ ok: false, timedOut: true });
    // spoke2 isn't peered with spoke1, so a DNS server there is unreachable.
    const t = lab(undefined, ["10.2.1.10", "10.0.1.10"]);
    t.vms.push({ id: "dns2", name: "dns02", subnetId: "s2-app", privateIp: "10.2.1.10", dnsServer: {} });
    const a = resolveForVnet(t, "spoke1", "stlab01.blob.core.windows.net");
    expect(a).toMatchObject({ ok: true, server: "10.0.1.10", addresses: ["10.0.2.4"] });
    expect(a.path[0]).toMatch(/dns02 isn't in this VNet or a directly peered one/);
  });

  it("bare hostnames get the reddog.microsoft.com placeholder suffix and fail", () => {
    const a = resolveForVnet(lab(), "spoke1", "web01");
    expect(a.ok).toBe(false);
    expect(a.name).toBe("web01.reddog.microsoft.com");
    expect(a.reason).toMatch(/placeholder suffix/);
  });

  it("168.63.129.16 in the list behaves like Azure-provided DNS for full names", () => {
    expect(resolveForVnet(lab(undefined, ["168.63.129.16"]), "spoke1", "api.contoso.internal").addresses).toEqual(["10.0.1.4"]);
  });

  it("the terminal shows the server, the path, resolv.conf and ipconfig /all", () => {
    const t = lab();
    const ns = runCommand(t, "web", "nslookup stlab01.blob.core.windows.net");
    expect(ns.lines.join("\n")).toMatch(/Address:  10\.0\.1\.10#53/);
    expect(ns.lookup?.addresses).toEqual(["10.0.2.4"]);
    expect(runCommand(t, "web", "cat /etc/resolv.conf").lines).toEqual(["# Generated from the DHCP lease", "nameserver 10.0.1.10", "search reddog.microsoft.com"]);
    t.vms.find((v) => v.id === "web")!.os = "Windows";
    expect(runCommand(t, "web", "ipconfig /all").lines.join("\n")).toMatch(/DNS Servers[ .]*: 10\.0\.1\.10/);
    const to = runCommand(lab(undefined, ["10.5.5.5"]), "web", "nslookup stlab01.blob.core.windows.net");
    expect(to.lines.join("\n")).toMatch(/DNS request timed out|connection timed out/);
    expect(runCommand(t, "web", "curl https://stlab01.blob.core.windows.net/").trace?.delivered?.dstIp).toBe("10.0.2.4");
  });

  it("validates addresses and warns about servers that won't answer", () => {
    expect(errors(lab(undefined, ["10.0.1"]))).toContain("DNS server 10.0.1 isn't a valid IP address.");
    expect(errors(lab({ conditionalForwarders: [{ domain: "bad..name", servers: ["168.63.129.16"] }] })).join(" ")).toMatch(/isn't a valid domain name/);
    expect(warnings(lab(undefined, ["10.5.5.5"])).join(" ")).toMatch(/No simulated DNS server has the address 10\.5\.5\.5/);
    expect(warnings(lab({ forwarders: ["10.7.7.7"] })).join(" ")).toMatch(/Forwarder 10\.7\.7\.7 won't answer/);
    expect(errors(lab())).toEqual([]);
  });

  it("exports dhcpOptions.dnsServers and dns_servers", () => {
    const t = lab();
    expect(toBicep(t)).toContain("dhcpOptions: { dnsServers: [ '10.0.1.10' ] }");
    expect(toBicep(t)).toContain("dns01 runs a DNS server");
    expect(toTerraform(t)).toContain('dns_servers         = ["10.0.1.10"]');
  });
});
