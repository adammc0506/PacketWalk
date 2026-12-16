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

describe("firewall export", () => {
  it("emits public IP, policy, rule collection groups and firewall in both languages", async () => {
    const { toBicep, toTerraform } = await import("../src/index");
    const { hubAndSpoke } = await import("./fixtures");
    const t = hubAndSpoke();
    t.vnets[0].subnets.push({ id: "fw-sn", name: "AzureFirewallSubnet", prefix: "10.0.2.0/26" });
    t.firewalls = [{ id: "fw", name: "afw-hub", subnetId: "fw-sn", publicIp: "203.0.113.10", policyId: "p" }];
    t.firewallPolicies = [{ id: "p", name: "afwp-hub", ruleCollectionGroups: [{ name: "rcg", priority: 200, collections: [
      { kind: "Dnat", name: "dnat", priority: 100, rules: [{ name: "web", sourceAddresses: ["*"], protocols: ["Tcp"], destinationAddress: "203.0.113.10", destinationPort: 8443, translatedAddress: "10.2.1.4", translatedPort: 443 }] },
      { kind: "Network", name: "net", priority: 200, action: "Allow", rules: [{ name: "n", protocols: ["Tcp"], sourceAddresses: ["10.1.0.0/16"], destinationAddresses: ["10.2.0.0/16"], destinationPorts: ["443"] }] },
      { kind: "Application", name: "app", priority: 300, action: "Allow", rules: [{ name: "a", sourceAddresses: ["*"], protocols: [{ type: "Https", port: 443 }], targetFqdns: ["*.example.com"] }] },
    ] }] }];
    const b = toBicep(t);
    expect(b).toContain("'Microsoft.Network/azureFirewalls@2024-05-01'");
    expect(b).toContain("destinationAddresses: [ pip_afw_hub.properties.ipAddress ]");
    expect(b).toContain("ruleType: 'ApplicationRule'");
    const tf = toTerraform(t);
    expect(tf).toContain('resource "azurerm_firewall" "afw_hub"');
    expect(tf).toContain("destination_address = azurerm_public_ip.pip_afw_hub.ip_address");
    expect(tf).toContain('sku_name            = "AZFW_VNet"');
    expect(tf).toContain("translated_port     = 443");
  });
});
