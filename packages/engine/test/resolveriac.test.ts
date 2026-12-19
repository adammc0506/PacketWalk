import { describe, expect, it } from "vitest";
import { completeModeDeletes, resourceScopeByName, defaultDirectory, deployTemplate, exportedRoleAssignments, parseBicep, parseQuickBuild, parseTerraform, resolveForVm, toBicep, toQuickBuild, toTerraform, validate, type Topology } from "../src/index";
import { resolverNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);

/** Resolvers and rulesets by name, ids replaced by names, so different importers compare equal. */
function shape(t: Topology) {
  const sub = (id: string) => { for (const v of t.vnets) for (const s of v.subnets) if (s.id === id) return `${v.name}/${s.name}`; return id; };
  const vn = (id: string) => t.vnets.find((v) => v.id === id)?.name ?? id;
  const outName = (id: string) => { for (const r of t.dnsResolvers ?? []) for (const e of r.outboundEndpoints) if (e.id === id) return `${r.name}/${e.name}`; return id; };
  return {
    delegated: t.vnets.flatMap((v) => v.subnets.filter((s) => s.delegations?.length).map((s) => `${v.name}/${s.name}=${s.delegations!.join(",")}`)),
    resolvers: (t.dnsResolvers ?? []).map((r) => ({ name: r.name, vnet: vn(r.vnetId),
      inbound: r.inboundEndpoints.map((e) => `${e.name}@${sub(e.subnetId)}${e.privateIp ? `=${e.privateIp}` : ""}`),
      outbound: r.outboundEndpoints.map((e) => `${e.name}@${sub(e.subnetId)}`) })),
    rulesets: (t.dnsForwardingRulesets ?? []).map((r) => ({ name: r.name, outs: r.outboundEndpointIds.map(outName),
      rules: r.rules.map((x) => `${x.name} ${x.domainName} ${x.targetDnsServers.map((s) => `${s.ipAddress}:${s.port ?? 53}`).join(",")} ${x.state ?? "Enabled"}`),
      links: r.vnetLinks.map((l) => `${l.name}->${vn(l.vnetId)}`) })),
  };
}

/** resolverNet with a static second inbound endpoint, a disabled rule and a non-53 port. */
function richResolver(): Topology {
  const t = resolverNet();
  t.vnets[0].subnets.push({ id: "dns-in2", name: "snet-dns-in2", prefix: "10.0.0.32/28", delegations: ["Microsoft.Network/dnsResolvers"] });
  t.dnsResolvers![0].inboundEndpoints.push({ id: "in-02", name: "in-02", subnetId: "dns-in2", privateIp: "10.0.0.40" });
  t.dnsForwardingRulesets![0].rules.push({ name: "legacy", domainName: "legacy.contoso.com.", targetDnsServers: [{ ipAddress: "10.100.1.4", port: 5353 }, { ipAddress: "10.100.1.5" }], state: "Disabled" });
  return t;
}

describe("DNS Private Resolver export", () => {
  it("writes Bicep from Learn's quickstart shape", () => {
    const b = toBicep(richResolver());
    expect(b).not.toMatch(/Not exported yet/);
    expect(b).toMatch(/delegations: \[\n\s+\{\n\s+name: 'Microsoft\.Network\.dnsResolvers'\n\s+properties: \{ serviceName: 'Microsoft\.Network\/dnsResolvers' \}/);
    expect(b).toMatch(/resource dnspr_hub 'Microsoft\.Network\/dnsResolvers@2022-07-01' = \{\n\s+name: 'dnspr-hub'\n\s+location: location\n\s+properties: \{\n\s+virtualNetwork: \{ id: vnet_hub\.id \}/);
    expect(b).toMatch(/'Microsoft\.Network\/dnsResolvers\/inboundEndpoints@2022-07-01' = \{\n\s+parent: dnspr_hub\n\s+name: 'in-01'/);
    expect(b).toMatch(/privateIpAllocationMethod: 'Dynamic'/);
    expect(b).toMatch(/privateIpAllocationMethod: 'Static'\n\s+privateIpAddress: '10\.0\.0\.40'/);
    expect(b).toMatch(/dnsResolverOutboundEndpoints: \[ \{ id: dnsprout_dnspr_hub_out_01\.id \} \]/);
    expect(b).toMatch(/domainName: 'corp\.contoso\.com\.'\n\s+targetDnsServers: \[ \{ ipAddress: '10\.100\.1\.4', port: 53 \} \]\n\s+forwardingRuleState: 'Enabled'/);
    expect(b).toMatch(/forwardingRuleState: 'Disabled'/);
    expect(b).toMatch(/'Microsoft\.Network\/dnsForwardingRulesets\/virtualNetworkLinks@2022-07-01' = \{\n\s+parent: dnsfrs_frs_hub\n\s+name: 'link-spoke1'\n\s+properties: \{\n\s+virtualNetwork: \{ id: vnet_spoke1\.id \}/);
  });

  it("writes Terraform with azurerm_private_dns_resolver resources and subnet delegation blocks", () => {
    const tf = toTerraform(richResolver());
    expect(tf).toMatch(/delegation \{\n\s+name = "Microsoft\.Network\.dnsResolvers"\n\n\s+service_delegation \{\n\s+name\s+= "Microsoft\.Network\/dnsResolvers"\n\s+actions = \["Microsoft\.Network\/virtualNetworks\/subnets\/join\/action"\]/);
    expect(tf).toMatch(/resource "azurerm_private_dns_resolver" "dnspr_hub" \{[^}]*virtual_network_id\s+= azurerm_virtual_network\.vnet_hub\.id/);
    expect(tf).toMatch(/resource "azurerm_private_dns_resolver_inbound_endpoint" "dnsprin_dnspr_hub_in_02"[\s\S]*?private_ip_allocation_method = "Static"[\s\S]*?private_ip_address\s+= "10\.0\.0\.40"/);
    expect(tf).toMatch(/private_dns_resolver_outbound_endpoint_ids = \[azurerm_private_dns_resolver_outbound_endpoint\.dnsprout_dnspr_hub_out_01\.id\]/);
    expect(tf).toMatch(/resource "azurerm_private_dns_resolver_forwarding_rule" "dnsfr_frs_hub_legacy" \{[\s\S]*?enabled\s+= false[\s\S]*?port\s+= 5353/);
    expect(tf).toMatch(/resource "azurerm_private_dns_resolver_virtual_network_link" "dnsfrslink_frs_hub_link_spoke1"/);
  });

  it("exports role assignments on resolvers and rulesets", () => {
    const t = resolverNet();
    const d = defaultDirectory();
    d.roleAssignments.push({ id: "ra-x", principalId: d.users[1].id, roleDefinitionId: d.roleAssignments[0].roleDefinitionId, scope: resourceScopeByName("dnsresolvers", "dnspr-hub") });
    t.directory = d;
    const { assignments, skipped } = exportedRoleAssignments(t);
    expect(skipped.join("\n")).not.toMatch(/dnspr-hub/);
    expect(assignments.some((a) => a.scope.level === "Resource" && a.scope.kind === "dnsresolvers")).toBe(true);
    expect(toTerraform(t)).toMatch(/scope\s+= azurerm_private_dns_resolver\.dnspr_hub\.id/);
    expect(toBicep(t)).toMatch(/scope: dnspr_hub/);
  });
});

describe("DNS Private Resolver import", () => {
  it("round-trips through Bicep, Terraform and quick-build", () => {
    const t = richResolver();
    const want = shape(t);
    for (const [label, res] of [["bicep", parseBicep(toBicep(t))], ["terraform", parseTerraform(toTerraform(t))], ["quick-build", parseQuickBuild(toQuickBuild(t))]] as const) {
      expect(res.errors, label).toEqual([]);
      expect(errors(res.topology), label).toEqual([]);
      expect(shape(res.topology), label).toEqual(want);
    }
    expect(toQuickBuild(t)).not.toMatch(/resolver\(s\)|ruleset\(s\)|delegation/i);
  });

  it("reads Learn's quickstart Bicep (subnet ids as '${vnet.id}/subnets/<name>', params)", () => {
    const text = `
param location string = 'uksouth'
param inboundSubnet string = 'snet-inbound'
param outboundSubnet string = 'snet-outbound'
param targetDNS array = [
  {
    ipAddress: '10.0.0.4'
    port: 53
  }
]
resource resolver 'Microsoft.Network/dnsResolvers@2022-07-01' = {
  name: 'dnsResolver'
  location: location
  properties: {
    virtualNetwork: {
      id: resolverVnet.id
    }
  }
}
resource inEndpoint 'Microsoft.Network/dnsResolvers/inboundEndpoints@2022-07-01' = {
  parent: resolver
  name: inboundSubnet
  location: location
  properties: {
    ipConfigurations: [
      {
        privateIpAllocationMethod: 'Dynamic'
        subnet: {
          id: '\${resolverVnet.id}/subnets/\${inboundSubnet}'
        }
      }
    ]
  }
}
resource outEndpoint 'Microsoft.Network/dnsResolvers/outboundEndpoints@2022-07-01' = {
  parent: resolver
  name: outboundSubnet
  location: location
  properties: {
    subnet: {
      id: '\${resolverVnet.id}/subnets/\${outboundSubnet}'
    }
  }
}
resource fwruleSet 'Microsoft.Network/dnsForwardingRulesets@2022-07-01' = {
  name: 'forwardingRule'
  location: location
  properties: {
    dnsResolverOutboundEndpoints: [
      {
        id: outEndpoint.id
      }
    ]
  }
}
resource resolverLink 'Microsoft.Network/dnsForwardingRulesets/virtualNetworkLinks@2022-07-01' = {
  parent: fwruleSet
  name: 'vnetlink'
  properties: {
    virtualNetwork: {
      id: resolverVnet.id
    }
  }
}
resource fwRules 'Microsoft.Network/dnsForwardingRulesets/forwardingRules@2022-07-01' = {
  parent: fwruleSet
  name: 'contosocom'
  properties: {
    domainName: 'contoso.com.'
    targetDnsServers: [
      {
        ipAddress: '10.0.0.4'
        port: 53
      }
    ]
  }
}
resource resolverVnet 'Microsoft.Network/virtualNetworks@2022-01-01' = {
  name: 'dnsresolverVNET'
  location: location
  properties: {
    addressSpace: {
      addressPrefixes: [
        '10.7.0.0/24'
      ]
    }
    subnets: [
      {
        name: inboundSubnet
        properties: {
          addressPrefix: '10.7.0.0/28'
          delegations: [
            {
              name: 'Microsoft.Network.dnsResolvers'
              properties: {
                serviceName: 'Microsoft.Network/dnsResolvers'
              }
            }
          ]
        }
      }
      {
        name: outboundSubnet
        properties: {
          addressPrefix: '10.7.0.16/28'
          delegations: [
            {
              name: 'Microsoft.Network.dnsResolvers'
              properties: {
                serviceName: 'Microsoft.Network/dnsResolvers'
              }
            }
          ]
        }
      }
    ]
  }
}
`;
    const res = parseBicep(text);
    expect(res.errors).toEqual([]);
    expect(shape(res.topology)).toEqual({
      delegated: ["dnsresolverVNET/snet-inbound=Microsoft.Network/dnsResolvers", "dnsresolverVNET/snet-outbound=Microsoft.Network/dnsResolvers"],
      resolvers: [{ name: "dnsResolver", vnet: "dnsresolverVNET", inbound: ["snet-inbound@dnsresolverVNET/snet-inbound"], outbound: ["snet-outbound@dnsresolverVNET/snet-outbound"] }],
      rulesets: [{ name: "forwardingRule", outs: ["dnsResolver/snet-outbound"], rules: ["contosocom contoso.com. 10.0.0.4:53 Enabled"], links: ["vnetlink->dnsresolverVNET"] }],
    });
    expect(errors(res.topology)).toEqual([]);
  });

  it("quick-build delegates endpoint subnets and names rules after their domain", () => {
    const res = parseQuickBuild(`vnet hub 10.0.0.0/16
subnet hub/snet-in 10.0.0.0/28
subnet hub/snet-out 10.0.0.16/28
vnet spoke 10.1.0.0/16
peer hub spoke
resolver pr hub in snet-in@10.0.0.10 out ob:snet-out
ruleset frs pr/ob link spoke
fwd frs onprem.example 192.168.1.4,192.168.1.5:5353
fwd frs . 192.168.1.4 name all disabled`);
    expect(res.errors).toEqual([]);
    expect(shape(res.topology)).toEqual({
      delegated: ["hub/snet-in=Microsoft.Network/dnsResolvers", "hub/snet-out=Microsoft.Network/dnsResolvers"],
      resolvers: [{ name: "pr", vnet: "hub", inbound: ["snet-in@hub/snet-in=10.0.0.10"], outbound: ["ob@hub/snet-out"] }],
      rulesets: [{ name: "frs", outs: ["pr/ob"], rules: ["onprem-example onprem.example. 192.168.1.4:53,192.168.1.5:5353 Enabled", "all . 192.168.1.4:53 Disabled"], links: ["link-spoke->spoke"] }],
    });
    expect(errors(res.topology)).toEqual([]);
    expect(parseQuickBuild("vnet hub 10.0.0.0/16\nresolver pr hub in nope").errors[0].message).toMatch(/no subnet called "nope"/);
    expect(parseQuickBuild("fwd nope x 1.2.3.4").errors[0].message).toMatch(/No forwarding ruleset/);
  });

  it("reports bad Terraform arguments with line numbers", () => {
    const tf = toTerraform(resolverNet()).replace('private_ip_allocation_method = "Dynamic"', 'private_ip_allocation_method = "Sometimes"');
    const res = parseTerraform(tf);
    expect(res.errors.map((e) => e.message).join("\n")).toMatch(/private_ip_allocation_method must be Dynamic or Static/);
    expect(res.errors[0].line).toBeGreaterThan(0);
  });
});

describe("DNS Private Resolver deployments", () => {
  it("a pipeline redeploy of the exported Bicep is a no-op and keeps delegations", () => {
    const t = resolverNet();
    const tpl = parseBicep(toBicep(t)).topology;
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    expect(r.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore")).toEqual([]);
    expect(r.after).toBe(t);
  });

  it("a template without the delegations is refused (the endpoints need them)", () => {
    const t = resolverNet();
    const tpl = parseBicep(toBicep(t)).topology;
    for (const s of tpl.vnets[0].subnets) delete s.delegations;
    const r = deployTemplate(t, tpl);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.after).toBe(t);
  });

  it("adds a forwarding rule from the template, and resolution uses it", () => {
    const t = resolverNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.dnsForwardingRulesets![0].rules.push({ name: "other", domainName: "other.contoso.com.", targetDnsServers: [{ ipAddress: "10.100.1.4" }] });
    const r = deployTemplate(t, tpl);
    expect(r.errors).toEqual([]);
    const ch = r.changes.find((c) => c.name === "other");
    expect(ch?.change).toBe("Create");
    expect(ch?.type).toMatch(/dnsForwardingRulesets\/frs-hub\/forwardingRules/);
    expect(r.after.dnsForwardingRulesets![0].rules.map((x) => x.name)).toEqual(["corp", "other"]);
    const app = (x: Topology) => x.vms.find((v) => v.name === "app01")!;
    expect(resolveForVm(r.after, app(r.after), "srv.corp.contoso.com")).toEqual(resolveForVm(t, app(t), "srv.corp.contoso.com"));
  });

  it("refuses to delete a subnet that holds an endpoint", () => {
    const t = resolverNet();
    const tpl = parseBicep(toBicep(t)).topology;
    tpl.vnets[0].subnets = tpl.vnets[0].subnets.filter((s) => s.name !== "snet-dns-in");
    tpl.dnsResolvers![0].inboundEndpoints = [];
    const r = deployTemplate(t, tpl);
    expect(r.errors[0]).toMatch(/InUseSubnetCannotBeDeleted: Subnet snet-dns-in is in use by .*dnsResolvers\/dnspr-hub\/inboundEndpoints\/in-01/);
  });

  it("complete mode deletes endpoints but not ruleset rules or links (Learn's table)", () => {
    const base = "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network";
    expect(completeModeDeletes(`${base}/dnsResolvers/pr`)).toBe(true);
    expect(completeModeDeletes(`${base}/dnsResolvers/pr/inboundEndpoints/in`)).toBe(true);
    expect(completeModeDeletes(`${base}/dnsResolvers/pr/outboundEndpoints/out`)).toBe(true);
    expect(completeModeDeletes(`${base}/dnsForwardingRulesets/frs`)).toBe(true);
    expect(completeModeDeletes(`${base}/dnsForwardingRulesets/frs/forwardingRules/r`)).toBe(false);
    expect(completeModeDeletes(`${base}/dnsForwardingRulesets/frs/virtualNetworkLinks/l`)).toBe(false);
  });
});
