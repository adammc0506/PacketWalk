import { describe, expect, it } from "vitest";
import { inboundEndpointIp, resolveForVnet, runCommand, validate, type Topology } from "../src/index";
// The web app's real lab templates.
import { resolverLab, resolverTemplate } from "../../../apps/web/src/azure/templates";

const issues = (t: Topology, sev: "error" | "warning") => validate(t).filter((i) => i.severity === sev).map((i) => `${i.resource}: ${i.message}`);
const API = "api.internal.contoso.com";
const SRV = "srv.corp.contoso.com";
const lookup = (t: Topology, name: string) => runCommand(t, "vm-app01", `nslookup ${name}`);

describe("lab: the spokes can't resolve hub or on-premises names", () => {
  it("starts valid, with the inbound endpoint on the subnet's fifth address", () => {
    const t = resolverLab();
    expect(issues(t, "error")).toEqual([]);
    expect(inboundEndpointIp(t, t.dnsResolvers![0].inboundEndpoints[0])).toBe("10.0.0.4");
  });

  it("starts broken: Azure DNS in the spoke sees neither the hub's zone nor dc01's", () => {
    const t = resolverLab();
    expect(resolveForVnet(t, "vnet-spoke1", API).ok).toBe(false);
    expect(resolveForVnet(t, "vnet-spoke1", SRV).ok).toBe(false);
    expect(lookup(t, API).lookup?.addresses).toEqual([]);
    // The hub itself resolves the zone it's linked to.
    expect(resolveForVnet(t, "vnet-hub", API).addresses).toEqual(["10.0.1.4"]);
  });

  it("pointing the spoke at the inbound endpoint answers the hub's private zone", () => {
    const t = resolverLab();
    t.vnets[1].dnsServers = ["10.0.0.4"];
    expect(issues(t, "error")).toEqual([]);
    expect(resolveForVnet(t, "vnet-spoke1", API).addresses).toEqual(["10.0.1.4"]);
    const r = lookup(t, API);
    expect(r.lookup?.addresses).toEqual(["10.0.1.4"]);
    expect(r.lines.join("\n")).toContain("10.0.0.4");
    expect(resolveForVnet(t, "vnet-spoke1", SRV).ok).toBe(false);
  });

  it("a ruleset linked to the spoke instead is ignored: the spoke uses custom DNS (with a warning)", () => {
    const t = resolverTemplate();
    t.dnsForwardingRulesets![0].vnetLinks = [{ name: "link-spoke1", vnetId: "vnet-spoke1" }];
    expect(resolveForVnet(t, "vnet-spoke1", SRV).ok).toBe(false);
    expect(issues(t, "warning").join("\n")).toMatch(/vnet-spoke1/);
  });

  it("the finished template: the hub's ruleset forwards corp.contoso.com to dc01 for queries at the inbound endpoint", () => {
    const t = resolverTemplate();
    expect(issues(t, "error")).toEqual([]);
    expect(resolveForVnet(t, "vnet-spoke1", SRV).addresses).toEqual(["10.100.1.20"]);
    expect(resolveForVnet(t, "vnet-spoke1", API).addresses).toEqual(["10.0.1.4"]);
    expect(lookup(t, SRV).lookup?.addresses).toEqual(["10.100.1.20"]);
    // The ruleset is linked to the hub, so hub VMs on Azure DNS use it directly (and the hub is peered to on-prem).
    expect(resolveForVnet(t, "vnet-hub", SRV).addresses).toEqual(["10.100.1.20"]);
    expect(runCommand(t, "vm-api01", `nc -zv ${SRV} 443`).trace?.ok).toBe(true);
    // Public names still resolve through Azure DNS.
    expect(resolveForVnet(t, "vnet-spoke1", "ifconfig.me").ok).toBe(true);
  });
});
