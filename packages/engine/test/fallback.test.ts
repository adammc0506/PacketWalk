import { describe, expect, it } from "vitest";
import { assignIps, resolveDns, runCommand, toBicep, toTerraform, validate, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

/** stlab01 has a private endpoint but no zone group, so the linked privatelink zone has no record. */
function lab(policy?: "Default" | "NxDomainRedirect"): Topology {
  const t = hubAndSpoke();
  t.vnets[0].subnets.push({ id: "hub-pe", name: "snet-pe", prefix: "10.0.2.0/24" });
  t.storageAccounts = [{ id: "st1", name: "stlab01" }, { id: "st2", name: "stlab02" }];
  t.privateDnsZones = [{ id: "pl", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-hub", vnetId: "hub", resolutionPolicy: policy }] }];
  t.privateEndpoints = [{ id: "pe1", name: "pe-stlab01", subnetId: "hub-pe", storageAccountId: "st1", subresource: "blob", privateDnsZoneIds: [] }];
  return assignIps(t);
}

describe("fallback to internet (NxDomainRedirect)", () => {
  it("is off by default: a missing record is NXDOMAIN", () => {
    for (const p of [undefined, "Default" as const]) {
      const a = resolveDns(lab(p), "hub", "stlab01.blob.core.windows.net");
      expect(a.ok).toBe(false);
      expect(a.reason).toMatch(/fallback to internet/);
    }
  });

  it("retries the public name and returns the public endpoint, keeping the CNAME chain", () => {
    const a = resolveDns(lab("NxDomainRedirect"), "hub", "stlab01.blob.core.windows.net");
    expect(a).toMatchObject({ ok: true, addresses: ["192.0.2.10"], source: "public", zone: "privatelink.blob.core.windows.net" });
    expect(a.cnames).toEqual([["stlab01.blob.core.windows.net", "stlab01.privatelink.blob.core.windows.net"]]);
    expect(a.note).toMatch(/NxDomainRedirect/);
  });

  it("works when the privatelink name is asked for directly", () => {
    const a = resolveDns(lab("NxDomainRedirect"), "hub", "stlab02.privatelink.blob.core.windows.net");
    expect(a.addresses).toEqual(["192.0.2.11"]);
  });

  it("still fails when public DNS has no answer either", () => {
    const a = resolveDns(lab("NxDomainRedirect"), "hub", "nobody.privatelink.blob.core.windows.net");
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/public DNS has no answer/);
  });

  it("never overrides a record that exists", () => {
    const t = lab("NxDomainRedirect");
    t.privateEndpoints![0].privateDnsZoneIds = ["pl"];
    expect(resolveDns(t, "hub", "stlab01.blob.core.windows.net").addresses).toEqual(["10.0.2.4"]);
  });

  it("applies per link: other linked VNets keep NXDOMAIN", () => {
    const t = lab("NxDomainRedirect");
    t.privateDnsZones![0].links.push({ name: "link-spoke1", vnetId: "spoke1" });
    expect(resolveDns(t, "spoke1", "stlab01.blob.core.windows.net").ok).toBe(false);
    expect(runCommand(t, "nva", "nslookup stlab01.blob.core.windows.net").lines.join("\n")).toMatch(/192\.0\.2\.10/);
  });

  it("is only valid on Private Link zones", () => {
    expect(errors(lab("NxDomainRedirect"))).toEqual([]);
    const t = hubAndSpoke();
    t.privateDnsZones = [{ id: "z", name: "contoso.internal", records: [], links: [{ name: "l", vnetId: "hub", resolutionPolicy: "NxDomainRedirect" }] }];
    expect(errors(t).join()).toMatch(/only available on Private Link zones/);
  });

  it("exports resolutionPolicy in Bicep (API 2024-06-01) and resolution_policy in Terraform", () => {
    const t = lab("NxDomainRedirect");
    const b = toBicep(t);
    expect(b).toContain("'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01'");
    expect(b).toContain("resolutionPolicy: 'NxDomainRedirect'");
    expect(toTerraform(t)).toContain('resolution_policy     = "NxDomainRedirect"');
    expect(toBicep(lab())).not.toContain("resolutionPolicy");
  });
});
