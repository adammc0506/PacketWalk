import { describe, expect, it } from "vitest";
import { runCommand, storagePublicIp, toBicep, toTerraform, validate, vmDnsServers, vmDnsSource, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

const host = "stpacketwalklab.blob.core.windows.net";

/** Blob private endpoint in the hub, zone linked to hub and spoke 1, and dns01 (no forwarders) in the hub. */
function scenario(): Topology {
  const t = hubAndSpoke();
  t.vnets[0].subnets.push({ id: "hub-pe", name: "snet-pe", prefix: "10.0.3.0/24" }, { id: "hub-dns", name: "snet-dns", prefix: "10.0.4.0/24" });
  t.storageAccounts = [{ id: "sa", name: "stpacketwalklab", publicNetworkAccess: "Disabled" }];
  t.privateEndpoints = [{ id: "pe", name: "pe-blob", subnetId: "hub-pe", privateIp: "10.0.3.4", storageAccountId: "sa", subresource: "blob", privateDnsZoneIds: ["z"] }];
  t.privateDnsZones = [{ id: "z", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "l-hub", vnetId: "hub" }, { name: "l-s1", vnetId: "spoke1" }] }];
  t.vms.push({ id: "dns", name: "dns01", subnetId: "hub-dns", privateIp: "10.0.4.4", dnsServer: {} });
  return t;
}
const web = (t: Topology) => t.vms.find((v) => v.id === "web")!;

describe("NIC DNS servers", () => {
  it("inherit the virtual network's setting by default", () => {
    const t = scenario();
    expect(vmDnsSource(t, web(t))).toBe("azure");
    expect(vmDnsServers(t, web(t))).toEqual(["168.63.129.16"]);
    t.vnets[1].dnsServers = ["10.0.4.4"];
    expect(vmDnsSource(t, web(t))).toBe("vnet");
    expect(vmDnsServers(t, web(t))).toEqual(["10.0.4.4"]);
  });

  it("override an Azure-provided VNet: the NIC's server is asked, so the spoke's zone link is skipped", () => {
    const t = scenario();
    expect(runCommand(t, "web", `nslookup ${host}`).lookup?.addresses).toEqual(["10.0.3.4"]);
    web(t).nicDnsServers = ["10.0.4.4"];
    expect(vmDnsSource(t, web(t))).toBe("nic");
    expect(runCommand(t, "web", `nslookup ${host}`).lookup?.addresses).toEqual([storagePublicIp(t, t.storageAccounts![0])]);
    // Other VMs in the same VNet keep the VNet's setting.
    t.vms.push({ id: "web2", name: "web02", subnetId: "s1-app", privateIp: "10.1.1.20" });
    expect(runCommand(t, "web2", `nslookup ${host}`).lookup?.addresses).toEqual(["10.0.3.4"]);
  });

  it("override a custom VNet setting: a NIC set to 168.63.129.16 uses the spoke's own zone links", () => {
    const t = scenario();
    t.vnets[1].dnsServers = ["10.0.4.4"];
    expect(runCommand(t, "web", `nslookup ${host}`).lookup?.addresses).toEqual([storagePublicIp(t, t.storageAccounts![0])]);
    web(t).nicDnsServers = ["168.63.129.16"];
    expect(runCommand(t, "web", `nslookup ${host}`).lookup?.addresses).toEqual(["10.0.3.4"]);
  });

  it("show up in ipconfig /all, resolv.conf and help", () => {
    const t = scenario();
    t.vms.push({ id: "win", name: "win01", os: "Windows", subnetId: "s1-app", privateIp: "10.1.1.21", nicDnsServers: ["10.0.4.4"] });
    t.vms.push({ id: "lin", name: "lin01", os: "Linux", subnetId: "s1-app", privateIp: "10.1.1.22", nicDnsServers: ["10.0.4.4"] });
    expect(runCommand(t, "win", "ipconfig /all").lines.join("\n")).toMatch(/DNS Servers[ .]*: 10\.0\.4\.4/);
    expect(runCommand(t, "win", "ipconfig /all").lines.join("\n")).toContain("reddog.microsoft.com");
    expect(runCommand(t, "lin", "cat /etc/resolv.conf").lines).toContain("nameserver 10.0.4.4");
    expect(runCommand(t, "lin", "help").lines.join("\n")).toContain("network interface's custom DNS servers");
  });

  it("are validated: bad IPs are errors, unreachable servers warnings", () => {
    const t = scenario();
    web(t).nicDnsServers = ["10.0.4"];
    expect(validate(t).some((i) => i.severity === "error" && i.resource === "web01" && /NIC DNS server 10\.0\.4 /.test(i.message))).toBe(true);
    web(t).nicDnsServers = ["10.9.9.9"];
    expect(validate(t).some((i) => i.severity === "warning" && i.resource === "web01" && /time out/.test(i.message))).toBe(true);
    // spoke2's dns VM isn't reachable from spoke1 (spokes aren't peered).
    t.vms.push({ id: "dns2", name: "dns02", subnetId: "s2-app", privateIp: "10.2.1.10", dnsServer: {} });
    web(t).nicDnsServers = ["10.2.1.10"];
    expect(validate(t).some((i) => i.severity === "warning" && /dns02 \(10\.2\.1\.10\) isn't in this VM's virtual network/.test(i.message))).toBe(true);
  });

  it("export to Bicep dnsSettings and Terraform dns_servers", () => {
    const t = scenario();
    web(t).nicDnsServers = ["10.0.4.4", "168.63.129.16"];
    expect(toBicep(t)).toContain("dnsSettings: { dnsServers: [ '10.0.4.4', '168.63.129.16' ] }");
    expect(toTerraform(t)).toMatch(/dns_servers\s+= \["10\.0\.4\.4", "168\.63\.129\.16"\]/);
  });
});
