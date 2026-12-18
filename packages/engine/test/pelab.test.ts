import { describe, expect, it } from "vitest";
import { assignIps, runCommand, storagePublicIp, type Topology } from "../src/index";

const host = "stpacketwalkdata.blob.core.windows.net";

/** Mirrors the web app's privateEndpointLab() template, optionally with the learner's fix applied. */
function lab(opts: { pe?: boolean; zone?: boolean; disabled?: boolean } = {}): Topology {
  const t = assignIps({
    vnets: [{ id: "app", name: "vnet-app", addressSpaces: ["10.40.0.0/16"], subnets: [
      { id: "s-app", name: "snet-app", prefix: "10.40.1.0/24", defaultOutboundAccess: true },
      { id: "s-pe", name: "snet-pe", prefix: "10.40.2.0/24" },
    ] }],
    peerings: [], nsgs: [], routeTables: [],
    vms: [{ id: "app01", name: "app01", os: "Linux", subnetId: "s-app" }],
    storageAccounts: [{ id: "st", name: "stpacketwalkdata", publicNetworkAccess: opts.disabled ? "Disabled" : undefined }],
    privateEndpoints: opts.pe ? [{ id: "pe", name: "pe-stpacketwalkdata-blob", subnetId: "s-pe", storageAccountId: "st", subresource: "blob", privateDnsZoneIds: opts.zone ? ["z"] : undefined }] : [],
    privateDnsZones: opts.zone ? [{ id: "z", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-vnet-app", vnetId: "app" }] }] : [],
  });
  return t;
}

describe("Private endpoint from scratch lab", () => {
  it("before: the name resolves to the public IP and curl reaches the public endpoint", () => {
    const t = lab();
    const pub = storagePublicIp(t, t.storageAccounts![0]);
    expect(runCommand(t, "app01", `nslookup ${host}`).lookup?.addresses).toEqual([pub]);
    const r = runCommand(t, "app01", `curl https://${host}/`);
    expect(r.destinationIp).toBe(pub);
    expect(r.trace?.ok).toBe(true);
  });

  it("an endpoint without DNS still resolves publicly", () => {
    const t = lab({ pe: true });
    expect(t.privateEndpoints![0].privateIp).toBe("10.40.2.4");
    expect(runCommand(t, "app01", `nslookup ${host}`).lookup?.addresses).toEqual([storagePublicIp(t, t.storageAccounts![0])]);
  });

  it("with the zone group and link, the name resolves to the endpoint and curl stays private", () => {
    const t = lab({ pe: true, zone: true, disabled: true });
    expect(runCommand(t, "app01", `nslookup ${host}`).lookup?.addresses).toEqual(["10.40.2.4"]);
    const r = runCommand(t, "app01", `curl https://${host}/`);
    expect(r.destinationIp).toBe("10.40.2.4");
    expect(r.trace?.ok).toBe(true);
  });

  it("public access disabled refuses the public path (403)", () => {
    const t = lab({ pe: true, disabled: true });
    const r = runCommand(t, "app01", `curl https://${host}/`);
    expect(r.trace?.steps.at(-1)).toMatchObject({ kind: "service", verdict: "fail" });
    expect(r.lines.join("\n")).toContain("AuthorizationFailure");
  });
});
