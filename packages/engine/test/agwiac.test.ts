import { describe, expect, it } from "vitest";
import { defaultDirectory, deployTemplate, diffResources, exportedRoleAssignments, parseQuickBuild, toQuickBuild, parseBicep, parseTerraform, toBicep, toTerraform, validate, walk, type Topology } from "../src/index";
import { agwNet } from "./fixtures";

/** agwNet with a custom probe, a multi-site listener on 8080, an IP pool and three instances. */
function richAgw(): Topology {
  const t = agwNet();
  const gw = t.appGateways![0];
  gw.instances = 3;
  gw.probes.push({ name: "health", protocol: "Http", path: "/health", port: 80 });
  gw.backendSettings.push({ name: "http-80-probe", protocol: "Http", port: 80, probe: "health" });
  gw.backendPools.push({ name: "static", addresses: ["10.70.1.4"] });
  gw.listeners.push({ name: "shop-8080", frontend: "Public", protocol: "Http", port: 8080, hostNames: ["shop.contoso.com", "*.shop.contoso.com"] });
  gw.rules.push({ name: "rule-shop", priority: 50, listener: "shop-8080", backendPool: "static", backendSettings: "http-80-probe" });
  return t;
}

/** The gateway with VM ids replaced by names, so imports with new ids compare equal. */
function shape(t: Topology) {
  return (t.appGateways ?? []).map((g) => ({
    ...g, id: undefined, subnetId: t.vnets.flatMap((v) => v.subnets.map((s) => ({ v, s }))).find((x) => x.s.id === g.subnetId)?.s.name,
    publicIp: !!g.publicIp, sku: "Standard_v2", instances: g.instances ?? 2,
    backendPools: g.backendPools.map((p) => ({ name: p.name, addresses: p.addresses ?? [], vms: (p.vmIds ?? []).map((id) => t.vms.find((v) => v.id === id)?.name).sort() })),
  }));
}
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);

describe("Application gateway export", () => {
  it("writes Bicep: public IP, the gateway with its children, and NIC pool membership", () => {
    const b = toBicep(richAgw());
    expect(b).not.toMatch(/Not exported yet/);
    expect(b).toMatch(/resource pip_agw_web_pip 'Microsoft\.Network\/publicIPAddresses@2024-05-01'/);
    expect(b).toMatch(/resource agw_web 'Microsoft\.Network\/applicationGateways@2024-05-01' = \{/);
    expect(b).toMatch(/sku: \{ name: 'Standard_v2', tier: 'Standard_v2', capacity: 3 \}/);
    expect(b).toMatch(/gatewayIPConfigurations: \[ \{ name: 'appGatewayIpConfig', properties: \{ subnet: \{ id: resourceId\('Microsoft\.Network\/virtualNetworks\/subnets', vnet_web\.name, 'snet-agw'\) \} \} \} \]/);
    expect(b).toMatch(/privateIPAllocationMethod: 'Static'\n\s+privateIPAddress: '10\.70\.0\.10'/);
    expect(b).toMatch(/frontendPorts: \[ \{ name: 'port_80', properties: \{ port: 80 \} \}, \{ name: 'port_8080', properties: \{ port: 8080 \} \} \]/);
    expect(b).toMatch(/\{ name: 'static', properties: \{ backendAddresses: \[ \{ ipAddress: '10\.70\.1\.4' \} \] \} \}/);
    expect(b).toMatch(/probe: \{ id: resourceId\('Microsoft\.Network\/applicationGateways\/probes', 'agw-web', 'health'\) \}/);
    expect(b).toMatch(/hostNames: \[ 'shop\.contoso\.com', '\*\.shop\.contoso\.com' \]/);
    expect(b).toMatch(/ruleType: 'Basic'\n\s+priority: 50/);
    expect(b).toMatch(/applicationGatewayBackendAddressPools: \[ \{ id: resourceId\('Microsoft\.Network\/applicationGateways\/backendAddressPools', 'agw-web', 'web'\) \} \]/);
    expect(b).toMatch(/resource nic_web01 [^\n]+\n\s+name: 'web01-nic'\n\s+location: location\n\s+dependsOn: \[ agw_web \]/);
  });

  it("writes Terraform: azurerm_application_gateway blocks and NIC pool associations", () => {
    const tf = toTerraform(richAgw());
    expect(tf).toMatch(/resource "azurerm_application_gateway" "agw_web" \{/);
    expect(tf).toMatch(/sku \{\n\s+name\s+= "Standard_v2"\n\s+tier\s+= "Standard_v2"\n\s+capacity = 3/);
    expect(tf).toMatch(/gateway_ip_configuration \{\n\s+name\s+= "appGatewayIpConfig"\n\s+subnet_id = azurerm_subnet\.snet_vnet_web_snet_agw\.id/);
    expect(tf).toMatch(/host_names\s+= \["shop\.contoso\.com", "\*\.shop\.contoso\.com"\]/);
    expect(tf).toMatch(/probe_name\s+= "health"/);
    expect(tf.match(/resource "azurerm_network_interface_application_gateway_backend_address_pool_association"/g)).toHaveLength(2);
    expect(tf).toContain('backend_address_pool_id = "${azurerm_application_gateway.agw_web.id}/backendAddressPools/web"');
  });

  it("notes that Https listeners need a certificate", () => {
    const t = agwNet();
    t.appGateways![0].listeners.push({ name: "https", frontend: "Public", protocol: "Https", port: 443 });
    expect(toBicep(t)).toMatch(/Https listeners need a certificate/);
    expect(toTerraform(t)).toMatch(/Https listeners need a certificate/);
  });

  it("exports role assignments on an application gateway", () => {
    const t = agwNet();
    const d = defaultDirectory();
    d.roleAssignments = [{ id: "ra1", principalId: d.users[0].id, roleDefinitionId: "4d97b98b-1d4f-4787-a291-c67834d212e7", scope: "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-packetwalk/providers/Microsoft.Network/applicationGateways/agw-web" }];
    t.directory = d;
    const { assignments, skipped } = exportedRoleAssignments(t);
    expect(skipped).toEqual([]);
    expect(assignments[0].scope).toMatchObject({ level: "Resource", kind: "appgateways", name: "agw-web" });
    expect(toBicep(t)).toMatch(/scope: agw_web\n/);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_application_gateway\.agw_web\.id/);
  });
});

describe("Application gateway import", () => {
  it("round-trips Bicep and Terraform", () => {
    for (const parse of [(t: Topology) => parseBicep(toBicep(t)), (t: Topology) => parseTerraform(toTerraform(t))]) {
      const r = parse(richAgw());
      expect(r.errors).toEqual([]);
      expect(shape(r.topology)).toEqual(shape(richAgw()));
      expect(r.topology.appGateways![0].publicIp).toBe("203.0.113.60");
      expect(r.notes.join("\n")).toMatch(/agw-web's public frontend got a simulated one: 203\.0\.113\.60/);
      expect(errors(r.topology)).toEqual([]);
      // The imported gateway still serves the private listener from client01 (listening ports are guest settings).
      for (const vm of r.topology.vms) if (vm.name.startsWith("web")) vm.listeners = [{ protocol: "Tcp", port: 80 }];
      const client = r.topology.vms.find((v) => v.name === "client01")!;
      expect(walk(r.topology, { sourceVmId: client.id, destinationIp: "10.70.0.10", protocol: "Tcp", port: 80 }).gateway?.status).toBe(200);
    }
  });

  it("reads hand-written Bicep in the Learn quickstart's shape", () => {
    const r = parseBicep(`
param applicationGatewayName string = 'myAppGateway'
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'myVNet'
  location: 'uksouth'
  properties: {
    addressSpace: { addressPrefixes: [ '10.0.0.0/16' ] }
    subnets: [
      { name: 'myAGSubnet', properties: { addressPrefix: '10.0.0.0/24' } }
      { name: 'myBackendSubnet', properties: { addressPrefix: '10.0.1.0/24' } }
    ]
  }
}
resource pip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'myAGPublicIPAddress'
  location: 'uksouth'
  sku: { name: 'Standard' }
  properties: { publicIPAllocationMethod: 'Static' }
}
resource applicationGateWay 'Microsoft.Network/applicationGateways@2024-05-01' = {
  name: applicationGatewayName
  location: 'uksouth'
  properties: {
    sku: { name: 'Standard_v2', tier: 'Standard_v2' }
    autoscaleConfiguration: { minCapacity: 1, maxCapacity: 10 }
    gatewayIPConfigurations: [
      { name: 'appGatewayIpConfig', properties: { subnet: { id: resourceId('Microsoft.Network/virtualNetworks/subnets', 'myVNet', 'myAGSubnet') } } }
    ]
    frontendIPConfigurations: [
      { name: 'appGwPublicFrontendIp', properties: { privateIPAllocationMethod: 'Dynamic', publicIPAddress: { id: pip.id } } }
    ]
    frontendPorts: [ { name: 'port_80', properties: { port: 80 } } ]
    backendAddressPools: [ { name: 'myBackendPool', properties: {} } ]
    backendHttpSettingsCollection: [
      { name: 'myHTTPSetting', properties: { port: 80, protocol: 'Http', cookieBasedAffinity: 'Disabled', pickHostNameFromBackendAddress: false, requestTimeout: 20 } }
    ]
    httpListeners: [
      {
        name: 'myListener'
        properties: {
          frontendIPConfiguration: { id: resourceId('Microsoft.Network/applicationGateways/frontendIPConfigurations', applicationGatewayName, 'appGwPublicFrontendIp') }
          frontendPort: { id: resourceId('Microsoft.Network/applicationGateways/frontendPorts', applicationGatewayName, 'port_80') }
          protocol: 'Http'
          requireServerNameIndication: false
        }
      }
    ]
    requestRoutingRules: [
      {
        name: 'myRoutingRule'
        properties: {
          ruleType: 'Basic'
          priority: 1
          httpListener: { id: resourceId('Microsoft.Network/applicationGateways/httpListeners', applicationGatewayName, 'myListener') }
          backendAddressPool: { id: resourceId('Microsoft.Network/applicationGateways/backendAddressPools', applicationGatewayName, 'myBackendPool') }
          backendHttpSettings: { id: resourceId('Microsoft.Network/applicationGateways/backendHttpSettingsCollection', applicationGatewayName, 'myHTTPSetting') }
        }
      }
    ]
  }
}
resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: 'myVM1-nic'
  location: 'uksouth'
  properties: {
    ipConfigurations: [
      {
        name: 'ipconfig1'
        properties: {
          privateIPAllocationMethod: 'Dynamic'
          subnet: { id: resourceId('Microsoft.Network/virtualNetworks/subnets', 'myVNet', 'myBackendSubnet') }
          applicationGatewayBackendAddressPools: [ { id: resourceId('Microsoft.Network/applicationGateways/backendAddressPools', applicationGatewayName, 'myBackendPool') } ]
        }
      }
    ]
  }
}
resource vm 'Microsoft.Compute/virtualMachines@2024-07-01' = {
  name: 'myVM1'
  location: 'uksouth'
  properties: { networkProfile: { networkInterfaces: [ { id: nic.id } ] } }
}
`);
    expect(r.errors).toEqual([]);
    const gw = r.topology.appGateways![0];
    expect(gw).toMatchObject({ name: "myAppGateway", instances: 1, publicIp: "203.0.113.60" });
    expect(gw.listeners).toEqual([{ name: "myListener", frontend: "Public", protocol: "Http", port: 80 }]);
    expect(gw.rules[0]).toEqual({ name: "myRoutingRule", priority: 1, listener: "myListener", backendPool: "myBackendPool", backendSettings: "myHTTPSetting" });
    expect(gw.backendPools[0].vmIds).toEqual(["bi-vm-myvm1"]);
    expect(r.notes.join("\n")).toMatch(/autoscaling isn't simulated/);
  });

  it("refuses what isn't simulated with line numbers", () => {
    const b = toBicep(agwNet()).replace("ruleType: 'Basic'", "ruleType: 'PathBasedRouting'");
    const r = parseBicep(b);
    expect(r.errors.map((e) => e.message).join("\n")).toMatch(/PathBasedRouting rules aren't simulated yet/);
    expect(r.errors[0].line).toBeGreaterThan(0);
    const tf = toTerraform(agwNet()).replace('ip_configuration_name   = "ipconfig1"\n  backend_address_pool_id = "${azurerm_application_gateway.agw_web.id}/backendAddressPools/web"', 'ip_configuration_name   = "ipconfig1"\n  backend_address_pool_id = "${azurerm_application_gateway.agw_web.id}/backendAddressPools/nope"');
    expect(parseTerraform(tf).errors.map((e) => e.message).join("\n")).toMatch(/there's no nope on this application gateway/);
  });

  it("reads one(azurerm_application_gateway.x.backend_address_pool).id for a single pool", () => {
    const tf = toTerraform(agwNet()).split('"${azurerm_application_gateway.agw_web.id}/backendAddressPools/web"').join("one(azurerm_application_gateway.agw_web.backend_address_pool).id");
    const r = parseTerraform(tf);
    expect(r.errors).toEqual([]);
    expect(r.topology.appGateways![0].backendPools[0].vmIds).toHaveLength(2);
  });
});

describe("Application gateway quick-build", () => {
  it("builds a gateway from one agw statement and writes it back", () => {
    const text = [
      "vnet web 10.70.0.0/16",
      "subnet web/snet-agw 10.70.0.0/24",
      "subnet web/snet-web 10.70.1.0/24",
      "vm web/snet-web web01 listen tcp/80",
      "agw agw-web web/snet-agw private 10.70.0.10 backends web01,10.70.1.9 probe /health listen http/80@shop.contoso.com listen private:http/80",
    ].join("\n");
    const r = parseQuickBuild(text);
    expect(r.errors).toEqual([]);
    const gw = r.topology.appGateways![0];
    expect(gw).toMatchObject({ name: "agw-web", privateIp: "10.70.0.10", publicIp: "203.0.113.60" });
    expect(gw.backendPools).toEqual([{ name: "pool", vmIds: ["qb-vm-web01"], addresses: ["10.70.1.9"] }]);
    expect(gw.backendSettings).toEqual([{ name: "settings", protocol: "Http", port: 80, probe: "probe" }]);
    expect(gw.listeners.map((l) => [l.frontend, l.port, l.hostNames])).toEqual([["Public", 80, ["shop.contoso.com"]], ["Private", 80, undefined]]);
    expect(gw.rules.map((x) => x.priority)).toEqual([100, 110]);
    expect(errors(r.topology)).toEqual([]);
    const back = toQuickBuild(r.topology);
    expect(back).toContain("agw agw-web web/snet-agw private 10.70.0.10 public 203.0.113.60 backends web01,10.70.1.9 probe /health listen http/80@shop.contoso.com listen private:http/80");
    expect(parseQuickBuild(back).topology.appGateways).toEqual(r.topology.appGateways);
  });

  it("explains a bad agw statement and lists gateways it can't write", () => {
    expect(parseQuickBuild("vnet a 10.0.0.0/16\nsubnet a/s 10.0.0.0/24\nagw g a/s backends nope listen http/80").errors[0].message).toMatch(/No VM called "nope"/);
    expect(parseQuickBuild("vnet a 10.0.0.0/16\nsubnet a/s 10.0.0.0/24\nagw g a/s").errors[0].message).toMatch(/needs a listener/);
    expect(toQuickBuild(richAgw())).toMatch(/# {3}application gateway "agw-web"/);
  });
});

describe("Application gateway deployments", () => {
  it("redeploying the exported Bicep changes nothing; complete mode without it deletes the gateway", () => {
    const t = agwNet();
    const tpl = parseBicep(toBicep(t)).topology;
    const same = deployTemplate(t, tpl);
    expect(same.errors).toEqual([]);
    expect(same.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore")).toEqual([]);
    expect(same.after.appGateways![0].publicIp).toBe("203.0.113.60");
    expect(same.after.appGateways![0].backendPools[0].vmIds).toEqual(["web01", "web02"]);
    const without = parseBicep(toBicep({ ...t, appGateways: [] })).topology;
    const gone = deployTemplate(t, without, { mode: "Complete" });
    expect(gone.errors).toEqual([]);
    expect(gone.after.appGateways).toEqual([]);
    expect(gone.changes.find((c) => c.name === "agw-web")?.change).toBe("Delete");
  });

  it("a template change to the gateway shows as Modify and a gateway's subnet can't be deleted", () => {
    const t = agwNet();
    const changed = structuredClone(t);
    changed.appGateways![0].rules[0].priority = 90;
    const d = diffResources(t, changed, new Set());
    expect(d.find((c) => c.name === "agw-web")).toMatchObject({ change: "Modify" });
    const noSubnet = parseBicep(toBicep({ ...t, appGateways: [], vnets: [{ ...t.vnets[0], subnets: t.vnets[0].subnets.filter((s) => s.name !== "snet-agw") }] })).topology;
    const r = deployTemplate(t, noSubnet);
    expect(r.errors.join("\n")).toMatch(/InUseSubnetCannotBeDeleted: Subnet snet-agw is in use by .*applicationGateways\/agw-web/);
  });
});
