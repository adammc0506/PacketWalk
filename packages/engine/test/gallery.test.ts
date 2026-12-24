import { describe, expect, it } from "vitest";
import { INTERNET_SOURCE, resolveForVm, runCommand, toBicep, toTerraform, validate, walk, type Topology } from "../src/index";
// The web app's real gallery, so what ships is what's tested.
import { GALLERY } from "../../../apps/web/src/azure/gallery";
import { centralDnsTemplate, dnatWebTemplate, securedHubTemplate } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const vmId = (t: Topology, name: string) => t.vms.find((v) => v.name === name)!.id;
const vmIp = (t: Topology, name: string) => t.vms.find((v) => v.name === name)!.privateIp!;

describe("template gallery", () => {
  it("every template builds a valid network that exports", () => {
    const ids = new Set<string>();
    for (const g of GALLERY) {
      expect(ids.has(g.id), g.id).toBe(false);
      ids.add(g.id);
      const t = g.build();
      expect(errors(t), g.id).toEqual([]);
      expect(toBicep(t).length, g.id).toBeGreaterThan(0);
      expect(toTerraform(t).length, g.id).toBeGreaterThan(0);
    }
  });

  it("secured hub: spoke-to-spoke goes through the firewall, DNS through its proxy", () => {
    const t = securedHubTemplate();
    const ping = walk(t, { sourceVmId: vmId(t, "vm-spoke1"), destinationIp: vmIp(t, "vm-spoke2"), protocol: "Icmp" });
    expect(ping.ok).toBe(true);
    expect(ping.hops).toContain("afw-hub");
    const ssh = walk(t, { sourceVmId: vmId(t, "vm-spoke2"), destinationIp: vmIp(t, "vm-spoke1"), protocol: "Tcp", port: 22 });
    expect(ssh.ok).toBe(true);
    // Anything else between spokes hits the default deny.
    expect(walk(t, { sourceVmId: vmId(t, "vm-spoke1"), destinationIp: vmIp(t, "vm-spoke2"), protocol: "Tcp", port: 3389 }).ok).toBe(false);
    for (const name of ["vm-spoke1", "vm-spoke2"]) {
      const a = resolveForVm(t, t.vms.find((v) => v.name === name)!, "stpacketwalkfw.blob.core.windows.net")!;
      expect(a).toMatchObject({ ok: true, addresses: ["10.0.2.4"], server: "10.0.1.4" });
    }
    expect(runCommand(t, vmId(t, "vm-spoke1"), "curl https://stpacketwalkfw.blob.core.windows.net/").lines.join("\n")).not.toMatch(/403/);
  });

  it("web behind DNAT: published ports work, SSH only from the admin range, no lateral access", () => {
    const t = dnatWebTemplate();
    const http = walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.30", protocol: "Tcp", port: 80 });
    expect(http.ok).toBe(true);
    expect(http.delivered).toMatchObject({ srcIp: "10.0.1.4", dstIp: "10.1.1.4", port: 80 });
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.30", protocol: "Tcp", port: 443 }).ok).toBe(true);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, sourceIp: "198.51.100.10", destinationIp: "203.0.113.30", protocol: "Tcp", port: 2222 }).ok).toBe(true);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, sourceIp: "192.0.2.50", destinationIp: "203.0.113.30", protocol: "Tcp", port: 2222 }).ok).toBe(false);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.30", protocol: "Tcp", port: 22 }).ok).toBe(false);
  });

  it("central DNS: both spokes resolve the private endpoint and each other's VMs through dns01", () => {
    const t = centralDnsTemplate();
    for (const name of ["web01", "app02"]) {
      const vm = t.vms.find((v) => v.name === name)!;
      expect(resolveForVm(t, vm, "stpacketwalklab.blob.core.windows.net")).toMatchObject({ ok: true, addresses: ["10.0.3.4"], server: "10.0.4.4" });
    }
    const app02 = t.vms.find((v) => v.name === "app02")!;
    expect(resolveForVm(t, app02, "web01.packetwalk.internal")).toMatchObject({ ok: true, addresses: [vmIp(t, "web01")] });
    expect(t.routeTables).toEqual([]);
    expect(t.vms.some((v) => v.name === "nva01")).toBe(false);
  });
});
