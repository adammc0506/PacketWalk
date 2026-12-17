import { describe, expect, it } from "vitest";
import { assignIps, effectiveRoutes, lookupRoute, resolveDns, runCommand, toBicep, toTerraform, validate, walk, zoneRecords, type Topology } from "../src/index";
import { hubAndSpoke } from "./fixtures";

const out = (r: { lines: string[] }) => r.lines.join("\n");
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

/** Hub gets a private endpoint subnet with a blob endpoint for stlab01; the privatelink zone is linked to the hub only. */
function lab(opts: { zoneGroup?: boolean; endpoint?: boolean } = {}): Topology {
  const t = hubAndSpoke();
  t.vnets[0].subnets.push({ id: "hub-pe", name: "snet-pe", prefix: "10.0.2.0/24" });
  t.storageAccounts = [{ id: "st1", name: "stlab01" }];
  t.privateDnsZones = [{ id: "pl", name: "privatelink.blob.core.windows.net", records: [], links: [{ name: "link-hub", vnetId: "hub" }] }];
  t.privateEndpoints = opts.endpoint === false ? [] : [{ id: "pe1", name: "pe-stlab01", subnetId: "hub-pe", storageAccountId: "st1", subresource: "blob", privateDnsZoneIds: opts.zoneGroup === false ? [] : ["pl"] }];
  return assignIps(t);
}

describe("private endpoints", () => {
  it("take the next free address in their subnet without moving VMs", () => {
    const t = lab();
    expect(t.privateEndpoints![0].privateIp).toBe("10.0.2.4");
    expect(t.vms.map((v) => v.privateIp)).toEqual(["10.0.1.4", "10.1.1.4", "10.2.1.4"]);
    expect(errors(t)).toEqual([]);
  });

  it("add a /32 InterfaceEndpoint route in their VNet and peered VNets", () => {
    const t = lab();
    for (const subnet of ["hub-nva", "s1-app"]) {
      const r = lookupRoute(t, subnet, "10.0.2.4")!;
      expect(r.prefix).toBe("10.0.2.4/32");
      expect(r.nextHopType).toBe("InterfaceEndpoint");
    }
  });

  it("the zone group writes the A record, and the public name CNAMEs to privatelink", () => {
    const t = lab();
    expect(zoneRecords(t, t.privateDnsZones![0])).toEqual([{ name: "stlab01", type: "A", ttl: 10, values: ["10.0.2.4"], managedBy: "pe-stlab01" }]);
    const a = resolveDns(t, "hub", "stlab01.blob.core.windows.net");
    expect(a.ok).toBe(true);
    expect(a.addresses).toEqual(["10.0.2.4"]);
    expect(a.cnames).toEqual([["stlab01.blob.core.windows.net", "stlab01.privatelink.blob.core.windows.net"]]);
    expect(a.source).toBe("private-zone");
  });

  it("a VNet without the zone link gets the public endpoint, with a note saying why", () => {
    const t = lab();
    const a = resolveDns(t, "spoke1", "stlab01.blob.core.windows.net");
    expect(a.addresses).toEqual(["192.0.2.10"]);
    expect(a.source).toBe("public");
    expect(a.note).toMatch(/isn't linked/);
  });

  it("without a private endpoint the name is a plain public answer", () => {
    const t = lab({ endpoint: false });
    const a = resolveDns(t, "hub", "stlab01.blob.core.windows.net");
    expect(a).toMatchObject({ ok: true, addresses: ["192.0.2.10"], cnames: [], source: "public" });
  });

  it("a linked privatelink zone with no record answers NXDOMAIN", () => {
    const t = lab({ zoneGroup: false });
    const a = resolveDns(t, "hub", "stlab01.blob.core.windows.net");
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/authoritative/);
  });
});

describe("traffic to a private endpoint", () => {
  it("answers TCP 443 but not ping", () => {
    const t = lab();
    const ok = walk(t, { sourceVmId: "web", destinationIp: "10.0.2.4", protocol: "Tcp", port: 443 });
    expect(ok.ok).toBe(true);
    expect(ok.service).toEqual({ account: "stlab01", via: "private-endpoint" });
    const ping = walk(t, { sourceVmId: "web", destinationIp: "10.0.2.4", protocol: "Icmp" });
    expect(ping.ok).toBe(false);
    expect(ping.summary).toMatch(/doesn't answer ping/);
  });

  it("skips the subnet NSG until network policies are enabled", () => {
    const t = lab();
    t.nsgs.push({ id: "deny", name: "nsg-pe", rules: [{ name: "deny-all", priority: 100, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" }] });
    const sn = t.vnets[0].subnets.find((s) => s.id === "hub-pe")!;
    sn.nsgId = "deny";
    const req = { sourceVmId: "nva", destinationIp: "10.0.2.4", protocol: "Tcp" as const, port: 443 };
    const a = walk(t, req);
    expect(a.ok).toBe(true);
    expect(a.steps.some((s) => s.kind === "nsg" && /Not applied/.test(s.detail))).toBe(true);
    sn.privateEndpointNetworkPolicies = "NetworkSecurityGroupEnabled";
    expect(walk(t, req).ok).toBe(false);
  });

  it("a UDR overrides the /32 only with route-table policies on and a prefix no wider than the VNet", () => {
    const t = lab();
    t.routeTables.push({ id: "rt1", name: "rt-spoke1", routes: [{ name: "pe", prefix: "10.0.2.0/24", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
    t.vnets[1].subnets[0].routeTableId = "rt1";
    expect(lookupRoute(t, "s1-app", "10.0.2.4")!.nextHopType).toBe("InterfaceEndpoint");
    const sn = t.vnets[0].subnets.find((s) => s.id === "hub-pe")!;
    sn.privateEndpointNetworkPolicies = "RouteTableEnabled";
    expect(effectiveRoutes(t, "s1-app").find((r) => r.prefix === "10.0.2.4/32")!.state).toBe("Invalid");
    expect(lookupRoute(t, "s1-app", "10.0.2.4")!.nextHopType).toBe("VirtualAppliance");
    // Through an NVA that doesn't SNAT, the endpoint's reply skips the NVA: asymmetric.
    const tr = walk(t, { sourceVmId: "web", destinationIp: "10.0.2.4", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(false);
    expect(tr.steps.at(-1)!.detail).toMatch(/must SNAT/);
    // A default route is wider than the VNet's space, so it never overrides the /32.
    t.routeTables[0].routes = [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }];
    expect(lookupRoute(t, "s1-app", "10.0.2.4")!.nextHopType).toBe("InterfaceEndpoint");
  });

  it("public network access disabled: the public endpoint refuses with 403", () => {
    const t = lab();
    t.storageAccounts![0].publicNetworkAccess = "Disabled";
    t.vnets[1].subnets[0].defaultOutboundAccess = true;
    const r = runCommand(t, "web", "curl https://stlab01.blob.core.windows.net/");
    expect(out(r)).toMatch(/AuthorizationFailure/);
    expect(r.trace!.service).toMatchObject({ via: "public" });
    // From the hub (zone linked) the same name goes through the private endpoint.
    const h = runCommand(t, "nva", "curl https://stlab01.blob.core.windows.net/");
    expect(out(h)).toMatch(/through private endpoint pe-stlab01/);
  });

  it("nslookup shows the CNAME chain", () => {
    const t = lab();
    const r = out(runCommand(t, "nva", "nslookup stlab01.blob.core.windows.net"));
    expect(r).toMatch(/canonical name = stlab01\.privatelink\.blob\.core\.windows\.net/);
    expect(r).toMatch(/Address: 10\.0\.2\.4/);
  });
});

describe("validation and export", () => {
  it("checks names, subnets and addresses", () => {
    const t = lab();
    t.storageAccounts!.push({ id: "st2", name: "Bad_Name" });
    t.vnets[0].subnets.push({ id: "fw", name: "AzureFirewallSubnet", prefix: "10.0.250.0/26" });
    t.privateEndpoints!.push({ id: "pe2", name: "pe-bad", subnetId: "fw", storageAccountId: "st1", subresource: "blob", privateIp: "10.0.250.4" });
    t.privateEndpoints!.push({ id: "pe3", name: "pe-dup", subnetId: "hub-nva", storageAccountId: "st1", subresource: "blob", privateIp: "10.0.1.4" });
    const e = errors(t);
    expect(e).toContain("Storage account names must be 3 to 24 characters, lowercase letters and numbers only.");
    expect(e.some((m) => /can't be placed in AzureFirewallSubnet/.test(m))).toBe(true);
    expect(e).toContain("10.0.1.4 is already used by nva01.");
  });

  it("exports storage, endpoints and zone groups", () => {
    const t = lab();
    t.vnets[0].subnets.find((s) => s.id === "hub-pe")!.privateEndpointNetworkPolicies = "Enabled";
    const b = toBicep(t);
    expect(b).toContain("'Microsoft.Storage/storageAccounts@2023-05-01'");
    expect(b).toContain("groupIds: [ 'blob' ]");
    expect(b).toContain("privateDnsZoneId: pdz_privatelink_blob_core_windows_net.id");
    expect(b).toContain("privateEndpointNetworkPolicies: 'Enabled'");
    const tf = toTerraform(t);
    expect(tf).toContain('resource "azurerm_private_endpoint" "pe_stlab01"');
    expect(tf).toContain("private_dns_zone_ids = [azurerm_private_dns_zone.pdz_privatelink_blob_core_windows_net.id]");
    expect(tf).toContain('private_endpoint_network_policies = "Enabled"');
  });
});
