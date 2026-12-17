import { describe, expect, it } from "vitest";
import { runCommand, storagePublicIp, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

/** Private endpoint in the hub, privatelink zone linked to the hub only, public access off. */
function scenario(linkSpoke: boolean): Topology {
  const t = hubAndSpoke();
  t.vnets[0].subnets.push({ id: "hub-pe", name: "snet-pe", prefix: "10.0.3.0/24" });
  t.storageAccounts = [{ id: "sa", name: "stpacketwalklab", publicNetworkAccess: "Disabled" }];
  t.privateEndpoints = [{ id: "pe", name: "pe-stpacketwalklab-blob", subnetId: "hub-pe", privateIp: "10.0.3.4", storageAccountId: "sa", subresource: "blob", privateDnsZoneIds: ["z"] }];
  t.privateDnsZones = [{ id: "z", name: "privatelink.blob.core.windows.net", records: [], links: [
    { name: "link-hub", vnetId: t.vnets[0].id },
    ...(linkSpoke ? [{ name: "link-spoke1", vnetId: t.vnets[1].id }] : []),
  ] }];
  return t;
}

const host = "stpacketwalklab.blob.core.windows.net";

describe("DNS lab scenario", () => {
  it("unlinked spoke gets the public IP and a 403; linking the zone fixes it", () => {
    const before = scenario(false);
    const pub = storagePublicIp(before, before.storageAccounts![0]);
    expect(runCommand(before, "web", `nslookup ${host}`).lookup?.addresses).toEqual([pub]);
    const denied = runCommand(before, "web", `curl https://${host}/`);
    expect(denied.trace?.ok).toBe(false);
    expect(denied.destinationIp).toBe(pub);

    const after = scenario(true);
    expect(runCommand(after, "web", `nslookup ${host}`).lookup?.addresses).toEqual(["10.0.3.4"]);
    const ok = runCommand(after, "web", `curl https://${host}/`);
    expect(ok.trace?.ok).toBe(true);
    expect(ok.destinationIp).toBe("10.0.3.4");
  });
});

describe("Custom DNS lab scenario", () => {
  /** Lab 3's zone linked to hub and spoke 1, but spoke 1 uses dns01 (hub) as its DNS server. */
  function custom(conditional: boolean): Topology {
    const t = scenario(true);
    t.vnets[0].subnets.push({ id: "hub-dns", name: "snet-dns", prefix: "10.0.4.0/24" });
    t.vms.push({ id: "dns", name: "dns01", subnetId: "hub-dns", privateIp: "10.0.4.4",
      dnsServer: conditional ? { conditionalForwarders: [{ domain: "blob.core.windows.net", servers: ["168.63.129.16"] }] } : {} });
    t.vnets[1].dnsServers = ["10.0.4.4"];
    return t;
  }

  it("a DNS server with no forwarder ignores the spoke's zone link; a conditional forwarder fixes it", () => {
    const before = custom(false);
    const pub = storagePublicIp(before, before.storageAccounts![0]);
    const a = runCommand(before, "web", `nslookup ${host}`);
    expect(a.lookup?.addresses).toEqual([pub]);

    const after = custom(true);
    expect(runCommand(after, "web", `nslookup ${host}`).lookup?.addresses).toEqual(["10.0.3.4"]);
    const ok = runCommand(after, "web", `curl https://${host}/`);
    expect(ok.trace?.ok).toBe(true);
    expect(ok.destinationIp).toBe("10.0.3.4");
  });
});
