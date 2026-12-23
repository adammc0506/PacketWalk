import { describe, expect, it } from "vitest";
import {
  azurermType, completeModeDeletes, defaultDirectory, deployTemplate, exportedRoleAssignments, fdEndpointHost, FRONT_DOOR_IP, INTERNET_SOURCE, parseBicep, parseQuickBuild,
  parseTerraform, resourceScopeByName, terraformPlan, armIds, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology,
} from "../src/index";
import { fdNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const host = fdEndpointHost("shop");
const get = (t: Topology, path = "/") => walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Tcp", port: 80, fqdn: host, http: { method: "GET", uri: path, headers: { host } } });

/** Front Door profiles without ids, with defaults filled in, so importers compare equal. */
function shape(t: Topology) {
  return (t.frontDoors ?? []).map((p) => ({
    name: p.name, sku: p.sku, endpoints: p.endpoints.map((e) => e.name),
    groups: p.originGroups.map((g) => ({
      name: g.name, probe: g.probe, n: g.sampleSize ?? 4, x: g.successfulSamplesRequired ?? 3, ms: g.additionalLatencyMs ?? 0,
      origins: g.origins.map((o) => ({ name: o.name, host: o.hostName, hh: o.originHostHeader ?? o.hostName, http: o.httpPort ?? 80, https: o.httpsPort ?? 443, pr: o.priority ?? 1, w: o.weight ?? 50, on: o.enabled !== false })),
    })),
    routes: p.routes.map((r) => ({ ...r, enabled: r.enabled !== false })),
  }));
}

/** fdNet with a few non-default settings, so the round trips carry them. */
function richFd(): Topology {
  const t = fdNet();
  const p = t.frontDoors![0];
  p.sku = "Premium_AzureFrontDoor";
  p.endpoints.push({ name: "shop-api" });
  const g = p.originGroups[0];
  g.sampleSize = 5; g.successfulSamplesRequired = 2; g.additionalLatencyMs = 40;
  g.probe = { path: "/health", protocol: "Http", method: "GET", intervalSeconds: 30 };
  g.origins[1].weight = 200;
  g.origins[1].httpsPort = 8443;
  g.origins.push({ name: "spare", hostName: "203.0.113.100", priority: 3, enabled: false, originHostHeader: "www.contoso.com" });
  p.routes.push({ name: "route-api", endpoint: "shop-api", originGroup: "og-web", patterns: ["/api/*", "/v1"], protocols: ["Https"], forwardingProtocol: "MatchRequest", enabled: false });
  return t;
}

describe("Front Door export", () => {
  it("writes Bicep profiles, endpoints, origin groups, origins and routes from Learn's quickstart", () => {
    const b = toBicep(fdNet());
    expect(b).not.toMatch(/Not exported/);
    expect(b).toMatch(/resource afd_shop 'Microsoft\.Cdn\/profiles@2024-02-01' = \{\n\s+name: 'afd-shop'\n\s+location: 'global'\n\s+sku: \{ name: 'Standard_AzureFrontDoor' \}/);
    expect(b).toMatch(/resource fde_afd_shop_shop 'Microsoft\.Cdn\/profiles\/afdEndpoints@2024-02-01' = \{\n\s+parent: afd_shop\n\s+name: 'shop'\n\s+location: 'global'/);
    expect(b).toMatch(/resource fdog_afd_shop_og_web 'Microsoft\.Cdn\/profiles\/originGroups@2024-02-01' = \{[^]*?loadBalancingSettings: \{ sampleSize: 4, successfulSamplesRequired: 3, additionalLatencyInMilliseconds: 0 \}\n\s+healthProbeSettings: \{ probePath: '\/', probeRequestType: 'HEAD', probeProtocol: 'Http', probeIntervalInSeconds: 30 \}/);
    // Lab public IPs point at the public IP resources; storage hosts are written as they are.
    expect(b).toMatch(/name: 'lb-uksouth'\n\s+properties: \{\n\s+hostName: pip_lb_pub_fe_pub\.properties\.ipAddress/);
    expect(b).toMatch(/name: 'agw-ukwest'[^}]*hostName: pip_agw_web_pip\.properties\.ipAddress[^}]*priority: 2/);
    expect(b).toMatch(/hostName: 'stfdassets\.blob\.core\.windows\.net'/);
    expect(b).toMatch(/resource fdr_afd_shop_route_web 'Microsoft\.Cdn\/profiles\/afdEndpoints\/routes@2024-02-01' = \{\n\s+parent: fde_afd_shop_shop\n\s+name: 'route-web'\n\s+dependsOn: \[ fdo_afd_shop_og_web_lb_uksouth, fdo_afd_shop_og_web_agw_ukwest \]\n\s+properties: \{\n\s+originGroup: \{ id: fdog_afd_shop_og_web\.id \}\n\s+supportedProtocols: \[ 'Http', 'Https' \]\n\s+patternsToMatch: \[ '\/\*' \]\n\s+forwardingProtocol: 'HttpOnly'\n\s+linkToDefaultDomain: 'Enabled'/);
    // The assets group has probes off: no healthProbeSettings.
    expect(b).toMatch(/name: 'og-assets'\n\s+properties: \{\n\s+loadBalancingSettings: [^\n]*\n\s+\/\/ Health probes disabled/);
  });

  it("writes Terraform azurerm_cdn_frontdoor_* with the provider defaults that differ written out", () => {
    const tf = toTerraform(fdNet());
    expect(tf).not.toMatch(/Not exported/);
    expect(tf).toMatch(/resource "azurerm_cdn_frontdoor_profile" "afd_shop" \{\n\s+name\s+= "afd-shop"\n\s+resource_group_name = azurerm_resource_group\.lab\.name\n\s+sku_name\s+= "Standard_AzureFrontDoor"/);
    expect(tf).toMatch(/resource "azurerm_cdn_frontdoor_origin_group" "fdog_afd_shop_og_web" \{[^]*?session_affinity_enabled = false[^]*?additional_latency_in_milliseconds = 0[^]*?health_probe \{\n\s+path\s+= "\/"\n\s+request_type\s+= "HEAD"\n\s+protocol\s+= "Http"\n\s+interval_in_seconds = 30/);
    expect(tf).toMatch(/resource "azurerm_cdn_frontdoor_origin" "fdo_afd_shop_og_web_lb_uksouth" \{[^}]*certificate_name_check_enabled = true\n\s+host_name\s+= azurerm_public_ip\.pip_lb_pub_fe_pub\.ip_address[^}]*weight\s+= 50/);
    expect(tf).toMatch(/resource "azurerm_cdn_frontdoor_route" "fdr_afd_shop_route_assets" \{[^}]*cdn_frontdoor_origin_ids\s+= \[azurerm_cdn_frontdoor_origin\.fdo_afd_shop_og_assets_blob\.id\][^}]*supported_protocols\s+= \["Https"\]\n\s+patterns_to_match\s+= \["\/assets\/\*"\]\n\s+forwarding_protocol\s+= "HttpsOnly"\n\s+link_to_default_domain\s+= true\n\s+https_redirect_enabled\s+= false/);
  });

  it("exports role assignments on Front Door profiles", () => {
    const t = fdNet();
    const d = defaultDirectory();
    d.roleAssignments.push({ id: "ra-fd", principalId: d.users[1].id, roleDefinitionId: d.roleAssignments[0].roleDefinitionId, scope: resourceScopeByName("frontdoors", "afd-shop") });
    t.directory = d;
    expect(exportedRoleAssignments(t).skipped.join("\n")).not.toMatch(/afd-shop/);
    expect(toBicep(t)).toMatch(/scope: afd_shop\n/);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_cdn_frontdoor_profile\.afd_shop\.id/);
  });
});

describe("Front Door import", () => {
  it("round-trips Bicep, Terraform and quick-build", () => {
    const t = richFd();
    const b = parseBicep(toBicep(t));
    expect(b.errors).toEqual([]);
    expect(shape(b.topology)).toEqual(shape(t));
    expect(errors(b.topology)).toEqual([]);
    const tf = parseTerraform(toTerraform(t));
    expect(tf.errors).toEqual([]);
    expect(shape(tf.topology)).toEqual(shape(t));
    expect(errors(tf.topology)).toEqual([]);
    const q = parseQuickBuild(toQuickBuild(t));
    expect(q.errors).toEqual([]);
    expect(shape(q.topology)).toEqual(shape(t));
    expect(toQuickBuild(t)).not.toMatch(/Front Door profile/);
  });

  it("serves requests after a round trip (origins point at the same simulated public IPs)", () => {
    // Listening ports are guest settings, not template properties: put them back from the original network.
    const orig = fdNet();
    const guest = (t: Topology): Topology => ({ ...t, vms: t.vms.map((v) => ({ ...v, listeners: orig.vms.find((x) => x.name === v.name)?.listeners })) });
    for (const net of [parseBicep(toBicep(orig)).topology, parseTerraform(toTerraform(orig)).topology].map(guest)) {
      const r = get(net);
      expect(r.ok).toBe(true);
      expect(r.gateway?.status).toBe(200);
      expect(r.gateway?.frontDoor?.origin).toBe("lb-uksouth");
    }
  });

  it("reads Learn's quickstart shape and applies ARM defaults", () => {
    const text = `
param frontDoorSkuName string = 'Standard_AzureFrontDoor'
var originHost = '203.0.113.9'
resource frontDoorProfile 'Microsoft.Cdn/profiles@2021-06-01' = {
  name: 'MyFrontDoor'
  location: 'global'
  sku: { name: frontDoorSkuName }
}
resource frontDoorEndpoint 'Microsoft.Cdn/profiles/afdEndpoints@2021-06-01' = {
  name: 'afd-endpoint'
  parent: frontDoorProfile
  location: 'global'
  properties: { enabledState: 'Enabled' }
}
resource frontDoorOriginGroup 'Microsoft.Cdn/profiles/originGroups@2021-06-01' = {
  name: 'MyOriginGroup'
  parent: frontDoorProfile
  properties: {
    loadBalancingSettings: { sampleSize: 4, successfulSamplesRequired: 3 }
    healthProbeSettings: { probePath: '/', probeRequestType: 'HEAD', probeProtocol: 'Http', probeIntervalInSeconds: 100 }
  }
}
resource frontDoorOrigin 'Microsoft.Cdn/profiles/originGroups/origins@2021-06-01' = {
  name: 'MyAppServiceOrigin'
  parent: frontDoorOriginGroup
  properties: {
    hostName: originHost
    originHostHeader: originHost
    priority: 1
    weight: 1000
  }
}
resource frontDoorRoute 'Microsoft.Cdn/profiles/afdEndpoints/routes@2021-06-01' = {
  name: 'MyRoute'
  parent: frontDoorEndpoint
  dependsOn: [ frontDoorOrigin ]
  properties: {
    originGroup: { id: frontDoorOriginGroup.id }
    supportedProtocols: [ 'Http', 'Https' ]
    patternsToMatch: [ '/*' ]
    forwardingProtocol: 'HttpsOnly'
    linkToDefaultDomain: 'Enabled'
    httpsRedirect: 'Enabled'
  }
}`;
    const r = parseBicep(text);
    expect(r.errors).toEqual([]);
    const p = r.topology.frontDoors![0];
    expect(p).toMatchObject({ name: "MyFrontDoor", sku: "Standard_AzureFrontDoor", endpoints: [{ name: "afd-endpoint" }] });
    expect(p.originGroups[0].origins[0]).toEqual({ name: "MyAppServiceOrigin", hostName: "203.0.113.9", weight: 1000 });
    expect(p.routes[0]).toEqual({ name: "MyRoute", endpoint: "afd-endpoint", originGroup: "MyOriginGroup", patterns: ["/*"], protocols: ["Http", "Https"], forwardingProtocol: "HttpsOnly" });
    expect(r.notes.join("\n")).toMatch(/HTTPS redirect isn't simulated/);
    // A CDN profile isn't Front Door.
    expect(parseBicep(text.replace("param frontDoorSkuName string = 'Standard_AzureFrontDoor'", "param frontDoorSkuName string = 'Standard_Microsoft'")).errors[0].message).toMatch(/Azure CDN profile/);
  });

  it("applies the azurerm defaults (weight 500, latency 50 ms, session affinity, HTTPS redirect)", () => {
    const text = `
resource "azurerm_resource_group" "rg" {
  name     = "rg"
  location = "uksouth"
}
resource "azurerm_cdn_frontdoor_profile" "p" {
  name                = "afd"
  resource_group_name = azurerm_resource_group.rg.name
  sku_name            = "Standard_AzureFrontDoor"
}
resource "azurerm_cdn_frontdoor_endpoint" "e" {
  name                     = "web"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.p.id
}
resource "azurerm_cdn_frontdoor_origin_group" "g" {
  name                     = "g"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.p.id
  load_balancing {}
  health_probe {
    protocol            = "Https"
    interval_in_seconds = 60
  }
}
resource "azurerm_cdn_frontdoor_origin" "o" {
  name                           = "o"
  cdn_frontdoor_origin_group_id  = azurerm_cdn_frontdoor_origin_group.g.id
  certificate_name_check_enabled = true
  host_name                      = "203.0.113.9"
}
resource "azurerm_cdn_frontdoor_route" "r" {
  name                          = "r"
  cdn_frontdoor_endpoint_id     = azurerm_cdn_frontdoor_endpoint.e.id
  cdn_frontdoor_origin_group_id = azurerm_cdn_frontdoor_origin_group.g.id
  cdn_frontdoor_origin_ids      = [azurerm_cdn_frontdoor_origin.o.id]
  supported_protocols           = ["Http", "Https"]
  patterns_to_match             = ["/*"]
}`;
    const r = parseTerraform(text);
    expect(r.errors).toEqual([]);
    const g = r.topology.frontDoors![0].originGroups[0];
    expect(g).toMatchObject({ additionalLatencyMs: 50, probe: { path: "/", method: "HEAD", protocol: "Https", intervalSeconds: 60 } });
    expect(g.origins[0]).toEqual({ name: "o", hostName: "203.0.113.9", weight: 500 });
    expect(r.topology.frontDoors![0].routes[0].forwardingProtocol).toBe("MatchRequest");
    const notes = r.notes.join("\n");
    expect(notes).toMatch(/session affinity/);
    expect(notes).toMatch(/HTTPS redirect/);
    expect(notes).not.toMatch(/isn't simulated, so it wasn't imported/);
  });

  it("refuses an origin pointing at a public IP nothing in the file uses", () => {
    const b = toBicep(fdNet()).replace(/hostName: pip_lb_pub_fe_pub\.properties\.ipAddress/, "hostName: pip_unused.properties.ipAddress")
      + "\nresource pip_unused 'Microsoft.Network/publicIPAddresses@2024-05-01' = {\n  name: 'unused'\n  location: location\n}\n";
    expect(parseBicep(b).errors.map((e) => e.message).join("\n")).toMatch(/pip_unused, which no load balancer, application gateway or firewall/);
  });
});

describe("Front Door deployments", () => {
  it("redeploying the exported template changes nothing", () => {
    const t = fdNet();
    const r = deployTemplate(t, parseBicep(toBicep(t)).topology);
    expect(r.errors).toEqual([]);
    expect(r.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore").map((c) => c.id)).toEqual([]);
    expect(r.changes.some((c) => c.id.endsWith("/afdEndpoints/shop/routes/route-web") && c.change === "NoChange")).toBe(true);
  });

  it("incremental keeps children the template doesn't name; complete mode follows Learn's table", () => {
    const t = fdNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.frontDoors![0].originGroups[0].origins.pop(); // agw-ukwest
    tpl.frontDoors![0].routes.pop(); // route-assets
    const inc = deployTemplate(t, tpl);
    expect(inc.errors).toEqual([]);
    expect(inc.after.frontDoors![0].originGroups[0].origins.map((o) => o.name)).toEqual(["lb-uksouth", "agw-ukwest"]);
    expect(inc.after.frontDoors![0].routes.map((r) => r.name)).toEqual(["route-web", "route-assets"]);
    // Origins and routes are "No" in the complete-mode table: they stay. A missing endpoint goes, with its routes.
    const com = deployTemplate(t, tpl, { mode: "Complete" });
    expect(com.after.frontDoors![0].originGroups[0].origins).toHaveLength(2);
    expect(completeModeDeletes("/subscriptions/x/resourceGroups/rg/providers/Microsoft.Cdn/profiles/afd-shop/afdEndpoints/shop")).toBe(true);
    expect(completeModeDeletes("/subscriptions/x/resourceGroups/rg/providers/Microsoft.Cdn/profiles/afd-shop/originGroups/og-web")).toBe(false);
    expect(completeModeDeletes("/subscriptions/x/resourceGroups/rg/providers/Microsoft.Cdn/profiles/afd-shop/afdEndpoints/shop/routes/route-web")).toBe(false);
    const noFd = { ...tpl, frontDoors: [] };
    const gone = deployTemplate(t, noFd, { mode: "Complete" });
    expect(gone.errors).toEqual([]);
    expect(gone.after.frontDoors).toEqual([]);
    expect(gone.changes.filter((c) => c.change === "Delete").map((c) => c.name)).toEqual(expect.arrayContaining(["afd-shop", "shop", "og-web", "lb-uksouth", "route-web"]));
  });

  it("a template that changes an origin is a Modify, and Terraform names the azurerm types", () => {
    const t = fdNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.frontDoors![0].originGroups[0].origins[0].priority = 3;
    const r = deployTemplate(t, tpl);
    const mod = r.changes.filter((c) => c.change === "Modify");
    expect(mod.map((c) => c.name)).toEqual(["lb-uksouth"]);
    expect(mod[0].props).toEqual([{ path: "properties.priority", kind: "modify", before: "1", after: "3" }]);
    expect(r.after.frontDoors![0].originGroups[0].origins[0].priority).toBe(3);
    const plan = terraformPlan(t, tpl, armIds(t));
    expect(plan.changes.filter((c) => c.change === "Modify").map((c) => azurermType(c))).toEqual(["azurerm_cdn_frontdoor_origin"]);
    expect(azurermType({ type: "Microsoft.Cdn/profiles" })).toBe("azurerm_cdn_frontdoor_profile");
    expect(azurermType({ type: "Microsoft.Cdn/profiles/afd-shop/afdEndpoints" })).toBe("azurerm_cdn_frontdoor_endpoint");
    expect(azurermType({ type: "Microsoft.Cdn/profiles/afd-shop/afdEndpoints/shop/routes" })).toBe("azurerm_cdn_frontdoor_route");
    expect(azurermType({ type: "Microsoft.Cdn/profiles/afd-shop/originGroups" })).toBe("azurerm_cdn_frontdoor_origin_group");
  });
});

describe("Front Door quick-build", () => {
  it("builds a profile from afd / afdgroup / afdorigin / afdroute", () => {
    const r = parseQuickBuild(`
afd afd-x endpoint web
afdorigin afd-x/og a 203.0.113.100
afdorigin afd-x/og b 203.0.113.60 priority 2 weight 10
afdroute afd-x/r web og patterns /*,/img/* protocols https forward https
`);
    expect(r.errors).toEqual([]);
    const p = r.topology.frontDoors![0];
    expect(p.originGroups[0].probe).toEqual({ path: "/", protocol: "Http", method: "HEAD", intervalSeconds: 100 });
    expect(p.originGroups[0].origins[1]).toEqual({ name: "b", hostName: "203.0.113.60", priority: 2, weight: 10 });
    expect(p.routes[0]).toEqual({ name: "r", endpoint: "web", originGroup: "og", patterns: ["/*", "/img/*"], protocols: ["Https"], forwardingProtocol: "HttpsOnly" });
    const bad = parseQuickBuild("afd afd-x\nafdroute afd-x/r nope og\nafdgroup afd-x/g noprobe interval 5\nafdorigin afd-y/g o 1.2.3.4");
    expect(bad.errors.map((e) => e.message).join("\n")).toMatch(/no endpoint called "nope"[^]*noprobe" can't go with[^]*No Front Door profile called "afd-y"/);
  });
});
