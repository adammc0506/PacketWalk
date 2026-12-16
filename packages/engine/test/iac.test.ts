import { describe, expect, it } from "vitest";
import { toBicep, toTerraform } from "../src/index";
import { hubAndSpoke, withSpokeRouting } from "./fixtures";

function balanced(s: string, open: string, close: string) {
  let depth = 0;
  for (const ch of s) {
    if (ch === open) depth++;
    if (ch === close) depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

describe("Bicep export", () => {
  const t = withSpokeRouting(hubAndSpoke());
  t.nsgs.push({ id: "nsg", name: "nsg-app", rules: [
    { name: "allow-web", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.1.0.0/16", destination: "*", destinationPorts: "80,443" },
  ] });
  t.vnets[2].subnets[0].nsgId = "nsg";
  const b = toBicep(t);

  it("declares every resource once", () => {
    expect(b.match(/Microsoft\.Network\/virtualNetworks@/g)?.length).toBe(3);
    expect(b.match(/virtualNetworkPeerings@/g)?.length).toBe(4);
    expect(b.match(/Microsoft\.Network\/routeTables@/g)?.length).toBe(2);
    expect(b.match(/Microsoft\.Compute\/virtualMachines@/g)?.length).toBe(3);
  });

  it("keeps settings that matter to routing", () => {
    expect(b).toContain("allowForwardedTraffic: true");
    expect(b).toContain("enableIPForwarding: true");
    expect(b).toContain("nextHopIpAddress: '10.0.1.4'");
    expect(b).toContain("routeTable: { id: rt_spoke1.id }");
    expect(b).toContain("privateIPAddress: '10.2.1.4'");
  });

  it("uses plural fields for multiple ports", () => {
    expect(b).toContain("destinationPortRanges: [ '80', '443' ]");
  });

  it("has balanced braces and brackets and a secure password parameter", () => {
    expect(balanced(b, "{", "}")).toBe(true);
    expect(balanced(b, "[", "]")).toBe(true);
    expect(b).toContain("@secure()\nparam adminPassword string");
  });

  it("produces unique resource symbols", () => {
    const names = [...b.matchAll(/^resource (\S+) /gm)].map((m) => m[1]);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("Terraform export", () => {
  const t = withSpokeRouting(hubAndSpoke());
  const tf = toTerraform(t);

  it("uses azurerm 4 resource and argument names", () => {
    expect(tf).toContain('version = "~> 4.0"');
    expect(tf).toContain("ip_forwarding_enabled = true");
    expect(tf).toContain("bgp_route_propagation_enabled = true");
    expect(tf).toContain('resource "azurerm_subnet_route_table_association"');
    expect(tf.match(/resource "azurerm_virtual_network_peering"/g)?.length).toBe(4);
  });

  it("has balanced braces and unique resource addresses", () => {
    expect(balanced(tf, "{", "}")).toBe(true);
    const addrs = [...tf.matchAll(/^resource "(\S+)" "(\S+)"/gm)].map((m) => `${m[1]}.${m[2]}`);
    expect(new Set(addrs).size).toBe(addrs.length);
  });

  it("references only resources it declares", () => {
    const declared = new Set([...tf.matchAll(/^resource "(\S+)" "(\S+)"/gm)].map((m) => `${m[1]}.${m[2]}`));
    const refs = [...tf.matchAll(/\b(azurerm_[a-z_]+)\.([A-Za-z0-9_]+)\.(id|name|location)\b/g)].map((m) => `${m[1]}.${m[2]}`);
    for (const r of refs) expect(declared.has(r), r).toBe(true);
  });
});
