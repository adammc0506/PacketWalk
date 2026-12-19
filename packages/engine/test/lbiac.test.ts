import { describe, expect, it } from "vitest";
import { deployTemplate, diffResources, formatWhatIf, parseBicep, parseQuickBuild, parseTerraform, toBicep, toQuickBuild, toTerraform, validate, type Topology } from "../src/index";
import { lbLab } from "./fixtures";

/** Load balancers with ids replaced by names. */
function lbs(t: Topology) {
  const subnet = (id: string) => {
    for (const v of t.vnets) for (const s of v.subnets) if (s.id === id) return `${v.name}/${s.name}`;
    return id;
  };
  const vm = (id: string) => t.vms.find((v) => v.id === id)?.name ?? id;
  return (t.loadBalancers ?? []).map((lb) => ({
    name: lb.name,
    frontends: lb.frontends.map((f) => ({ name: f.name, subnet: f.subnetId ? subnet(f.subnetId) : undefined, ip: f.privateIp, public: !!f.publicIp })),
    pools: lb.backendPools.map((p) => ({ name: p.name, vms: p.vmIds.map(vm).sort() })),
    probes: lb.probes.map((p) => ({ ...p, requestPath: p.protocol === "Tcp" ? undefined : p.requestPath ?? "/" })),
    rules: lb.rules,
  }));
}
const strip = (x: unknown) => JSON.parse(JSON.stringify(x));
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

/** The lab plus an HTTP probe and an HA ports rule on a second frontend. */
function richLb(): Topology {
  const t = lbLab();
  const lb = t.loadBalancers![0];
  lb.frontends.push({ name: "fe-all", subnetId: "snet-lb", privateIp: "10.70.2.20" });
  lb.probes.push({ name: "probe-http", protocol: "Http", port: 8080, requestPath: "/health" });
  lb.backendPools.push({ name: "pool-one", vmIds: ["web1"] });
  lb.rules.push({ name: "rule-ha", frontend: "fe-all", backendPool: "pool-one", probe: "probe-http", protocol: "All", frontendPort: 0, backendPort: 0 });
  return t;
}

describe("load balancer export", () => {
  it("writes Bicep with the load balancer's children inline and pools on the NICs", () => {
    const b = toBicep(richLb());
    expect(b).toMatch(/resource lb_web 'Microsoft\.Network\/loadBalancers@2024-05-01'/);
    expect(b).toMatch(/sku: \{ name: 'Standard', tier: 'Regional' \}/);
    expect(b).toMatch(/frontendIPConfiguration: \{ id: resourceId\('Microsoft\.Network\/loadBalancers\/frontendIPConfigurations', 'lb-web', 'fe-web'\) \}/);
    expect(b).toMatch(/protocol: 'All'\n\s+frontendPort: 0\n\s+backendPort: 0/);
    expect(b).toMatch(/requestPath: '\/health'/);
    // web1 is in two pools and waits for the load balancer; the client NIC isn't in any.
    const web1 = b.slice(b.indexOf("resource nic_web1"), b.indexOf("resource vm_web1"));
    expect(web1).toMatch(/dependsOn: \[ lb_web \]/);
    expect(web1).toMatch(/loadBalancerBackendAddressPools: \[ \{ id: resourceId\('Microsoft\.Network\/loadBalancers\/backendAddressPools', 'lb-web', 'pool-web'\) \}, \{ id: .*'pool-one'\) \} \]/);
    const client = b.slice(b.indexOf("resource nic_client"), b.indexOf("resource vm_client"));
    expect(client).not.toMatch(/loadBalancer/);
  });

  it("writes azurerm 4 resources: azurerm_lb, pools, probes, rules and NIC associations", () => {
    const tf = toTerraform(richLb());
    expect(tf).toMatch(/resource "azurerm_lb" "lb_web" \{[\s\S]*?sku\s+= "Standard"[\s\S]*?frontend_ip_configuration \{[\s\S]*?subnet_id\s+= azurerm_subnet\.snet_vnet_app_snet_lb\.id/);
    expect(tf).toMatch(/resource "azurerm_lb_backend_address_pool" "lbpool_lb_web_pool_web"/);
    expect(tf).toMatch(/resource "azurerm_lb_probe" "lbprobe_lb_web_probe_http" \{[\s\S]*?request_path\s+= "\/health"/);
    expect(tf).toMatch(/resource "azurerm_lb_rule" "lbrule_lb_web_rule_ha" \{[\s\S]*?protocol\s+= "All"/);
    expect(tf.match(/azurerm_network_interface_backend_address_pool_association/g)?.length).toBe(3);
  });

  it("round-trips through the Bicep and Terraform importers", () => {
    for (const t of [lbLab(), richLb()]) {
      const bi = parseBicep(toBicep(t));
      expect(bi.errors).toEqual([]);
      expect(strip(lbs(bi.topology))).toEqual(strip(lbs(t)));
      expect(errors(bi.topology)).toEqual([]);
      const tf = parseTerraform(toTerraform(t));
      expect(tf.errors).toEqual([]);
      expect(strip(lbs(tf.topology))).toEqual(strip(lbs(t)));
      expect(errors(tf.topology)).toEqual([]);
    }
  });

  it("exports role assignments scoped to a load balancer", () => {
    const t = lbLab();
    t.directory = { users: [{ id: "u1", displayName: "Ana", userPrincipalName: "ana@packetwalk.lab" }], groups: [], roleAssignments: [
      { id: "ra1", principalId: "u1", roleDefinitionId: "4d97b98b-1d4f-4787-a291-c67834d212e7", scope: "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-packetwalk/providers/Microsoft.Network/loadBalancers/lb-web" },
    ] } as unknown as Topology["directory"];
    const b = toBicep(t);
    expect(b).not.toMatch(/Not exported/);
    expect(b).toMatch(/scope: lb_web/);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_lb\.lb_web\.id/);
  });
});

describe("load balancer import", () => {
  it("reads hand-written Bicep: params in resourceId, pools by index on the NIC", () => {
    const src = `
param lbName string = 'lb-app'
resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-app'
  properties: {
    addressSpace: { addressPrefixes: [ '10.1.0.0/16' ] }
    subnets: [ { name: 'snet', properties: { addressPrefix: '10.1.1.0/24' } } ]
  }
}
resource lb 'Microsoft.Network/loadBalancers@2024-05-01' = {
  name: lbName
  sku: { name: 'Standard' }
  properties: {
    frontendIPConfigurations: [ { name: 'fe', properties: { subnet: { id: vnet.properties.subnets[0].id }, privateIPAllocationMethod: 'Dynamic' } } ]
    backendAddressPools: [ { name: 'be' } ]
    probes: [ { name: 'hp', properties: { protocol: 'Http', port: 80, requestPath: '/' } } ]
    loadBalancingRules: [ { name: 'http', properties: {
      frontendIPConfiguration: { id: resourceId('Microsoft.Network/loadBalancers/frontendIPConfigurations', lbName, 'fe') }
      backendAddressPool: { id: resourceId('Microsoft.Network/loadBalancers/backendAddressPools', lbName, 'be') }
      probe: { id: resourceId('Microsoft.Network/loadBalancers/probes', lbName, 'hp') }
      protocol: 'Tcp', frontendPort: 80, backendPort: 80, enableFloatingIP: true
    } } ]
  }
}
resource nic 'Microsoft.Network/networkInterfaces@2024-05-01' = {
  name: 'app1-nic'
  properties: { ipConfigurations: [ { name: 'ipconfig1', properties: { subnet: { id: vnet.properties.subnets[0].id }, privateIPAllocationMethod: 'Dynamic', loadBalancerBackendAddressPools: [ { id: lb.properties.backendAddressPools[0].id } ] } } ] }
}
resource vm 'Microsoft.Compute/virtualMachines@2024-07-01' = {
  name: 'app1'
  properties: { networkProfile: { networkInterfaces: [ { id: nic.id } ] } }
}`;
    const r = parseBicep(src);
    expect(r.errors).toEqual([]);
    const lb = r.topology.loadBalancers![0];
    expect(lb.name).toBe("lb-app");
    expect(lb.frontends[0].privateIp).toMatch(/^10\.1\.1\.\d+$/); // Dynamic: the next free address.
    expect(lb.backendPools[0].vmIds).toEqual([r.topology.vms[0].id]);
    expect(lb.rules[0]).toMatchObject({ frontend: "fe", backendPool: "be", probe: "hp", frontendPort: 80 });
    expect(r.notes.join("\n")).toMatch(/floating IP isn't simulated/);
  });

  it("refuses a public frontend whose public IP isn't in the file, and unknown children, with line numbers", () => {
    const src = `
resource lb 'Microsoft.Network/loadBalancers@2024-05-01' = {
  name: 'lb-pub'
  properties: {
    frontendIPConfigurations: [ { name: 'fe', properties: { publicIPAddress: { id: pip.id } } } ]
  }
}`;
    const r = parseBicep(src);
    expect(r.errors[0].message).toMatch(/frontend fe publicIPAddress/);
    expect(r.errors[0].line).toBe(5);
    const tf = parseTerraform(toTerraform(lbLab()).replace('frontend_ip_configuration_name = "fe-web"', 'frontend_ip_configuration_name = "fe-nope"'));
    expect(tf.errors[0].message).toMatch(/has no frontend called fe-nope/);
  });

  it("notes that azurerm_lb defaults to the Basic SKU when sku is left out", () => {
    const tf = parseTerraform(toTerraform(lbLab()).replace('  sku                 = "Standard"\n', ""));
    expect(tf.errors).toEqual([]);
    expect(tf.notes.join("\n")).toMatch(/no sku \(the provider default is Basic\)/);
  });
});

describe("deploying load balancers", () => {
  const bicepOf = (t: Topology) => parseBicep(toBicep(t)).topology;

  it("creates a load balancer from a template and shows it in what-if", () => {
    const t = lbLab();
    const bare: Topology = { ...t, loadBalancers: [] };
    const r = deployTemplate(bare, bicepOf(t));
    expect(r.errors).toEqual([]);
    expect(strip(lbs(r.after))).toEqual(strip(lbs(t)));
    const text = formatWhatIf(r.changes).join("\n");
    expect(text).toMatch(/\+ Microsoft\.Network\/loadBalancers\/lb-web/);
    expect(text).toMatch(/~ Microsoft\.Network\/networkInterfaces\/web1-nic[\s\S]*loadBalancerBackendAddressPools/);
  });

  it("takes pool membership from the NICs the template deploys and keeps the rest", () => {
    const t = lbLab();
    const tpl = bicepOf(t);
    tpl.loadBalancers![0].backendPools[0].vmIds = tpl.loadBalancers![0].backendPools[0].vmIds.filter((id) => !id.endsWith("web2"));
    const r = deployTemplate(t, tpl);
    expect(lbs(r.after)[0].pools[0].vms).toEqual(["web1"]);
    // A template with only the load balancer (no NICs) leaves both VMs in the pool.
    const lbOnly: Topology = { ...tpl, vms: [] };
    lbOnly.loadBalancers = structuredClone(bicepOf(t).loadBalancers);
    lbOnly.loadBalancers![0].backendPools[0].vmIds = [];
    expect(lbs(deployTemplate(t, lbOnly).after)[0].pools[0].vms).toEqual(["web1", "web2"]);
  });

  it("incremental mode leaves a load balancer the template lacks; complete mode deletes it", () => {
    const t = lbLab();
    const tpl: Topology = { ...bicepOf(t), loadBalancers: [] };
    const inc = deployTemplate(t, tpl);
    expect(inc.after.loadBalancers).toHaveLength(1);
    expect(inc.changes.find((c) => c.type.endsWith("loadBalancers"))?.change).toBe("Ignore");
    const all = deployTemplate(t, tpl, { mode: "Complete" });
    expect(all.errors).toEqual([]);
    expect(all.after.loadBalancers).toEqual([]);
  });

  it("refuses to delete a subnet that holds a load balancer frontend", () => {
    const t = lbLab();
    const tpl = bicepOf(t);
    tpl.vnets[0].subnets = tpl.vnets[0].subnets.filter((s) => s.name !== "snet-lb");
    tpl.loadBalancers = [];
    const r = deployTemplate(t, tpl);
    expect(r.errors[0]).toMatch(/InUseSubnetCannotBeDeleted: Subnet snet-lb is in use by .*loadBalancers\/lb-web\/frontendIPConfigurations\/fe-web/);
    expect(r.after).toBe(t);
  });

  it("drops a deleted VM from its pools", () => {
    const t = lbLab();
    const tpl: Topology = { ...bicepOf(t), loadBalancers: [] };
    tpl.vms = tpl.vms.filter((v) => v.name !== "web2");
    const r = deployTemplate(t, tpl, { mode: "Complete" });
    expect(r.errors).toEqual([]);
    expect(r.after.loadBalancers).toEqual([]);
    const keepLb = bicepOf(t);
    keepLb.vms = keepLb.vms.filter((v) => v.name !== "web2");
    keepLb.loadBalancers![0].backendPools[0].vmIds = keepLb.loadBalancers![0].backendPools[0].vmIds.filter((id) => keepLb.vms.some((v) => v.id === id));
    const r2 = deployTemplate(t, keepLb, { mode: "Complete" });
    expect(r2.errors).toEqual([]);
    expect(lbs(r2.after)[0].pools[0].vms).toEqual(["web1"]);
    expect(diffResources(t, r2.after, new Set()).find((c) => c.name === "web2")?.change).toBe("Delete");
  });
});

describe("quick-build lb statement", () => {
  it("builds an internal load balancer and round-trips it", () => {
    const text = [
      "vnet app 10.5.0.0/16",
      "subnet app/web 10.5.1.0/24",
      "subnet app/lb 10.5.2.0/24",
      "lb lb-web app/lb ip 10.5.2.10 backends web1,web2 probe http/8080/health rule tcp/80:8080 haports",
      "vm app/web web1 listen tcp/8080",
      "vm app/web web2 listen tcp/8080",
    ].join("\n");
    const r = parseQuickBuild(text);
    expect(r.errors).toEqual([]);
    expect(errors(r.topology)).toEqual([]);
    const lb = r.topology.loadBalancers![0];
    expect(lb.frontends[0]).toMatchObject({ name: "fe", privateIp: "10.5.2.10" });
    expect(lb.probes[0]).toEqual({ name: "probe", protocol: "Http", port: 8080, requestPath: "/health" });
    expect(lb.rules.map((x) => `${x.protocol}/${x.frontendPort}:${x.backendPort}`)).toEqual(["Tcp/80:8080", "All/0:0"]);
    const back = toQuickBuild(r.topology);
    expect(back).toMatch(/^lb lb-web app\/lb ip 10\.5\.2\.10 backends web1,web2 probe http\/8080\/health rule tcp\/80:8080 haports$/m);
    expect(strip(lbs(parseQuickBuild(back).topology))).toEqual(strip(lbs(r.topology)));
  });

  it("explains mistakes", () => {
    const base = "vnet app 10.5.0.0/16; subnet app/lb 10.5.2.0/24; ";
    expect(parseQuickBuild(base + "lb x app/lb backends nope probe tcp/80 rule tcp/80").errors[0].message).toMatch(/No VM called "nope"/);
    expect(parseQuickBuild(base + "lb x app/lb rule tcp/80").errors[0].message).toMatch(/needs a health probe/);
    expect(parseQuickBuild(base + "lb x app/lb probe tcp/80").errors[0].message).toMatch(/needs a rule/);
    expect(parseQuickBuild(base + "lb x app/lb probe tcp/80/x rule tcp/80").errors[0].message).toMatch(/TCP probe has no path/);
  });

  it("lists load balancers it can't write", () => {
    expect(toQuickBuild(richLb())).toMatch(/# {3}load balancer "lb-web" \(more than one frontend, pool or probe\)/);
  });
});
