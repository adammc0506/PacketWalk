import { describe, expect, it } from "vitest";
import { resolveDns, runCommand, toBicep, toTerraform, validate, zoneRecords, type PrivateDnsZone, type Topology } from "../src/index";
import { hubAndSpoke, withSpokeRouting } from "./fixtures";

const out = (r: { lines: string[] }) => r.lines.join("\n");
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

function withZone(t: Topology, zone: Partial<PrivateDnsZone> = {}): Topology {
  t.privateDnsZones = [{ id: "z1", name: "contoso.internal", records: [], links: [], ...zone }];
  return t;
}

describe("private DNS resolution", () => {
  it("answers only for VNets linked to the zone (peering doesn't share links)", () => {
    const t = withZone(hubAndSpoke(), { records: [{ name: "api", type: "A", values: ["10.2.1.4"] }], links: [{ name: "link-spoke1", vnetId: "spoke1" }] });
    const a = resolveDns(t, "spoke1", "api.contoso.internal");
    expect(a.ok).toBe(true);
    expect(a.addresses).toEqual(["10.2.1.4"]);
    expect(a.source).toBe("private-zone");
    const b = resolveDns(t, "hub", "api.contoso.internal");
    expect(b.ok).toBe(false);
    expect(b.reason).toMatch(/isn't linked/);
  });

  it("is authoritative: a missing record in a linked zone is NXDOMAIN", () => {
    const t = withZone(hubAndSpoke(), { links: [{ name: "l", vnetId: "spoke1" }] });
    const a = resolveDns(t, "spoke1", "nothing.contoso.internal");
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/authoritative/);
  });

  it("autoregisters A records for VMs in VNets linked with registration", () => {
    const t = withZone(hubAndSpoke(), { links: [{ name: "l2", vnetId: "spoke2", registrationEnabled: true }, { name: "l1", vnetId: "spoke1" }] });
    expect(zoneRecords(t, t.privateDnsZones![0])).toEqual([{ name: "app02", type: "A", values: ["10.2.1.4"], auto: true }]);
    expect(resolveDns(t, "spoke1", "app02.contoso.internal").addresses).toEqual(["10.2.1.4"]);
  });

  it("follows CNAMEs and wildcard records, and the most specific zone wins", () => {
    const t = withZone(hubAndSpoke(), {
      records: [{ name: "www", type: "CNAME", values: ["app.contoso.internal"] }, { name: "*.apps", type: "A", values: ["10.1.1.4"] }, { name: "app", type: "A", values: ["10.2.1.4"] }],
      links: [{ name: "l", vnetId: "spoke1" }],
    });
    t.privateDnsZones!.push({ id: "z2", name: "dev.contoso.internal", records: [{ name: "app", type: "A", values: ["10.0.1.4"] }], links: [{ name: "l", vnetId: "spoke1" }] });
    const c = resolveDns(t, "spoke1", "www.contoso.internal");
    expect(c.addresses).toEqual(["10.2.1.4"]);
    expect(c.cnames).toEqual([["www.contoso.internal", "app.contoso.internal"]]);
    expect(resolveDns(t, "spoke1", "x.y.apps.contoso.internal").addresses).toEqual(["10.1.1.4"]);
    expect(resolveDns(t, "spoke1", "app.dev.contoso.internal").addresses).toEqual(["10.0.1.4"]);
  });

  it("stops on CNAME loops", () => {
    const t = withZone(hubAndSpoke(), { records: [{ name: "a", type: "CNAME", values: ["b.contoso.internal"] }, { name: "b", type: "CNAME", values: ["a.contoso.internal"] }], links: [{ name: "l", vnetId: "spoke1" }] });
    expect(resolveDns(t, "spoke1", "a.contoso.internal").reason).toMatch(/loop/);
  });

  it("drives the terminal: nslookup and curl by zone name", () => {
    const t = withZone(withSpokeRouting(hubAndSpoke()), { records: [{ name: "api", type: "A", values: ["10.2.1.4"] }], links: [{ name: "l", vnetId: "spoke1" }] });
    const ns = out(runCommand(t, "web", "nslookup api.contoso.internal"));
    expect(ns).toMatch(/Address: 10\.2\.1\.4/);
    expect(ns).toMatch(/private DNS zone contoso\.internal/);
    expect(out(runCommand(t, "web", "curl https://api.contoso.internal/"))).toMatch(/Hello from app02/);
    expect(out(runCommand(t, "nva", "curl https://api.contoso.internal/"))).toMatch(/Could not resolve host[\s\S]*isn't linked/);
  });
});

describe("private DNS validation", () => {
  it("rejects single-label and reserved zone names", () => {
    expect(errors(withZone(hubAndSpoke(), { name: "contoso" })).join()).toMatch(/Single-label/);
    expect(errors(withZone(hubAndSpoke(), { name: "core.windows.net" })).join()).toMatch(/reserved/);
    expect(errors(withZone(hubAndSpoke(), { name: "privatelink.blob.core.windows.net" }))).toEqual([]);
  });

  it("allows autoregistration on only one zone per VNet", () => {
    const t = withZone(hubAndSpoke(), { links: [{ name: "l", vnetId: "spoke1", registrationEnabled: true }] });
    t.privateDnsZones!.push({ id: "z2", name: "fabrikam.internal", records: [], links: [{ name: "l", vnetId: "spoke1", registrationEnabled: true }] });
    expect(errors(t).join()).toMatch(/only one private DNS zone/);
  });

  it("refuses duplicate links and CNAME conflicts", () => {
    expect(errors(withZone(hubAndSpoke(), { links: [{ name: "a", vnetId: "hub" }, { name: "b", vnetId: "hub" }] })).join()).toMatch(/already linked/);
    const t = withZone(hubAndSpoke(), { records: [{ name: "www", type: "A", values: ["10.0.0.4"] }, { name: "www", type: "CNAME", values: ["x.contoso.internal"] }] });
    expect(errors(t).join()).toMatch(/can't coexist/);
    expect(errors(withZone(hubAndSpoke(), { records: [{ name: "@", type: "CNAME", values: ["x.example"] }] })).join()).toMatch(/zone apex/);
    expect(errors(withZone(hubAndSpoke(), { records: [{ name: "x", type: "A", values: ["10.0.0.999"] }] })).join()).toMatch(/valid IPv4/);
  });
});

describe("private DNS export", () => {
  const t = withZone(hubAndSpoke(), { records: [{ name: "api", type: "A", ttl: 300, values: ["10.2.1.4"] }, { name: "www", type: "CNAME", values: ["api.contoso.internal"] }], links: [{ name: "link-hub", vnetId: "hub", registrationEnabled: true }] });
  it("writes zones, records and links in Bicep", () => {
    const b = toBicep(t);
    expect(b).toContain("'Microsoft.Network/privateDnsZones@2020-06-01'");
    expect(b).toContain("aRecords: [ { ipv4Address: '10.2.1.4' } ]");
    expect(b).toContain("cnameRecord: { cname: 'api.contoso.internal' }");
    expect(b).toContain("registrationEnabled: true");
    expect(b).toContain("virtualNetwork: { id: vnet_hub.id }");
  });
  it("writes zones, records and links in Terraform", () => {
    const tf = toTerraform(t);
    expect(tf).toContain('resource "azurerm_private_dns_zone" "pdz_contoso_internal"');
    expect(tf).toMatch(/azurerm_private_dns_a_record[\s\S]*ttl\s+= 300/);
    expect(tf).toContain("registration_enabled  = true");
  });
});
