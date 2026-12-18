import { describe, expect, it } from "vitest";
import { parseQuickBuild, toQuickBuild, validate, walk } from "../src/index";
import { hubAndSpoke, withSpokeRouting } from "./fixtures";

const HUB_SPOKE = `
# hub and spoke through an NVA
vnet hub 10.0.0.0/16
subnet hub/snet-nva 10.0.1.0/24
vm hub/snet-nva nva01 linux forwarding
vnet spoke1 10.1.0.0/16; subnet spoke1/snet-web 10.1.1.0/24 rt rt-spoke1
vnet spoke2 10.2.0.0/16
subnet spoke2/snet-app 10.2.1.0/24 rt rt-spoke2 nsg nsg-app
vm spoke1/snet-web web01 windows listen tcp/80
vm spoke2/snet-app app02 listen tcp/443,udp/53
peer hub spoke1 forwarded
peer hub spoke2 forwarded
rt rt-spoke1
route rt-spoke1 to-spoke2 10.2.0.0/16 appliance 10.0.1.4
rt rt-spoke2
route rt-spoke2 to-spoke1 10.1.0.0/16 appliance 10.0.1.4
nsg nsg-app
rule nsg-app allow-https 100 in allow tcp 10.1.0.0/16 * 443
`;

describe("quick-build text", () => {
  it("builds a working hub and spoke in any statement order", () => {
    const { topology: t, errors } = parseQuickBuild(HUB_SPOKE);
    expect(errors).toEqual([]);
    expect(t.vnets.map((v) => v.name)).toEqual(["hub", "spoke1", "spoke2"]);
    expect(t.peerings).toHaveLength(4);
    expect(t.peerings.every((p) => p.allowForwardedTraffic)).toBe(true);
    // Dynamic IPs from .4, like Azure.
    expect(t.vms.map((v) => v.privateIp)).toEqual(["10.0.1.4", "10.1.1.4", "10.2.1.4"]);
    expect(t.vms[2].listeners).toEqual([{ protocol: "Tcp", port: 443 }, { protocol: "Udp", port: 53 }]);
    expect(validate(t).filter((i) => i.severity === "error")).toEqual([]);
    const trace = walk(t, { sourceVmId: t.vms[1].id, destinationIp: "10.2.1.4", protocol: "Tcp", port: 443 });
    expect(trace.ok).toBe(true);
    expect(trace.hops).toEqual(["qb-vm-nva01"]);
  });

  it("reports errors with line numbers and keeps the rest", () => {
    const { topology: t, errors } = parseQuickBuild("vnet hub 10.0.0.0/16\nsubnet hub/a 10.0.300.0/24\nvm nowhere/x vm1\nfrobnicate\npeer hub hub\nvnet hub 10.9.0.0/16");
    expect(errors.map((e) => e.line)).toEqual([2, 3, 4, 5, 6]);
    expect(errors[0].message).toMatch(/CIDR/);
    expect(errors[1].message).toMatch(/No vnet called "nowhere"/);
    expect(errors[2].message).toMatch(/Unknown statement/);
    expect(t.vnets).toHaveLength(1);
  });

  it("leaves Azure's rules to validate", () => {
    const { topology: t, errors } = parseQuickBuild("vnet a 10.0.0.0/16\nvnet b 10.0.128.0/17\npeer a b");
    expect(errors).toEqual([]);
    expect(validate(t).some((i) => i.severity === "error")).toBe(true);
  });

  it("one-way peerings stay Initiated", () => {
    const { topology: t } = parseQuickBuild("vnet a 10.0.0.0/16\nvnet b 10.1.0.0/16\npeer a b oneway");
    expect(t.peerings).toHaveLength(1);
  });

  it("round-trips through toQuickBuild", () => {
    const first = parseQuickBuild(HUB_SPOKE).topology;
    const text = toQuickBuild(first);
    const again = parseQuickBuild(text);
    expect(again.errors).toEqual([]);
    expect(again.topology).toEqual(first);
  });

  it("writes an existing topology and notes what it leaves out", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.firewalls = [{ id: "afw", name: "afw", subnetId: "hub-nva", publicIp: "203.0.113.10" }];
    const text = toQuickBuild(t);
    expect(text).toContain("vm vnet-hub/snet-nva nva01 linux forwarding");
    expect(text).toContain("peer vnet-hub vnet-spoke1 forwarded");
    expect(text).toContain("#   1 firewall(s)");
    const back = parseQuickBuild(text);
    expect(back.errors).toEqual([]);
    expect(back.topology.vms.map((v) => v.privateIp)).toEqual(t.vms.map((v) => v.privateIp));
  });
});
