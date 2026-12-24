// Deploying a template into the lab network, the way Azure Resource Manager and Terraform do it.
// Everything works on PacketWalk's Topology: the template is read with parseNetworkText (Bicep or
// Terraform) into a Topology, then compared with, or merged into, the current network.
//
// Rules, from Learn:
// - azure-resource-manager/templates/deployment-modes: "In incremental mode, Resource Manager
//   leaves unchanged resources that exist in the resource group but aren't specified in the
//   template. Resources in the template are added to the resource group." And: "When redeploying
//   an existing resource in incremental mode, all properties are reapplied. The properties aren't
//   incrementally added." So a VNet redeployed without one of its inline subnets loses that subnet.
//   "In complete mode, Resource Manager deletes resources that exist in the resource group but
//   aren't specified in the template." Incremental is the default. And: "Parent resources are
//   automatically deleted when not in a template that's deployed in complete mode. Some child
//   resources aren't automatically deleted when not in the template. However, these child resources
//   are deleted if the parent resource is deleted" (the DNS zone / CNAME example). Per type, from
//   templates/deployment-complete-mode-deletion: privateDnsZones/virtualNetworkLinks is Yes, the
//   record types (A, CNAME...) are No. virtualNetworkPeerings, ruleCollectionGroups and
//   privateDnsZoneGroups aren't in that table; they're treated as children that complete mode
//   leaves alone (they still go with their parent). A peering whose remote VNet is deleted is
//   dropped here too (Azure leaves it Disconnected; the portal's VNet delete does the same tidy-up).
// - azure-resource-manager/bicep/deploy-what-if: change types Create, Delete, Ignore ("The
//   resource exists, but isn't defined in the Bicep file. The resource won't be deployed or
//   modified"), NoChange and Modify, printed with the symbols + - * = ~.
// - Deleting a subnet that still holds NICs fails with InUseSubnetCannotBeDeleted
//   (virtual-network-manage-subnet: "you can't delete a subnet that has resources in it"); NSGs and
//   route tables still associated with a subnet or NIC can't be deleted either
//   (manage-network-security-group / manage-route-table: "dissociate ... before you delete").
// Terraform (developer.hashicorp.com/terraform/language/state): Terraform changes only what its
// state tracks. A resource in the configuration but not in state is planned as a create; if it
// already exists in Azure the azurerm provider refuses it ("A resource with the ID ... already
// exists - to be managed via Terraform this resource needs to be imported into the State").
// Resources in state but no longer in the configuration are destroyed.
//
// Load balancers: NIC-based pool membership is a property of the NIC's IP configuration
// (loadBalancerBackendAddressPools; the pool's backendIPConfigurations are read-only), so a NIC the
// template redeploys has exactly the pools the template gives it, and NICs it doesn't mention keep
// theirs. The load balancer is one resource with its frontends, pools, probes and rules inline.
//
// NAT gateways: one resource (sku, idleTimeoutInMinutes, publicIpAddresses); subnets point at it
// with properties.natGateway, so a redeployed VNet's subnets get exactly the template's association.
// Deleting a NAT gateway a subnet still uses is refused (Learn nat-gateway manage-nat-gateway: remove
// the subnet associations before deleting it). Its public IPs, like firewalls', keep their addresses.
//
// Application gateways: one resource with its frontends, ports, pools, settings, probes, listeners and
// rules inline (Learn azure/templates/microsoft.network/applicationgateways). Like load balancers, NIC
// targets join a pool from the NIC's IP configuration (applicationGatewayBackendAddressPools), so a NIC
// the template redeploys has exactly the template's pools; IP targets are the gateway's own property.
// Its public IP keeps the address Azure gave it, and a subnet holding a gateway can't be deleted.
//
// WAF policies: their own top-level resource (ApplicationGatewayWebApplicationFirewallPolicies: policySettings,
// managedRules, customRules); the gateway and per-site listeners point at one with firewallPolicy { id }, so a
// redeployed gateway gets exactly the template's tier and associations.
//
// DNS Private Resolver: dnsResolvers (virtualNetwork) with inboundEndpoints / outboundEndpoints children, and
// dnsForwardingRulesets (dnsResolverOutboundEndpoints) with forwardingRules / virtualNetworkLinks children
// (Learn dns-private-resolver-get-started-bicep). Subnet delegations are a subnet property, so a redeployed
// VNet's subnets get exactly the template's delegations. Learn deployment-complete-mode-deletion: complete
// mode deletes dnsResolvers, dnsResolvers/inboundEndpoints, dnsResolvers/outboundEndpoints and
// dnsForwardingRulesets (Yes), not dnsForwardingRulesets/forwardingRules or /virtualNetworkLinks (No).
// A subnet holding a resolver endpoint can't be deleted.
//
// Route Server: virtualHubs (sku, allowBranchToBranchTraffic) with an ipConfigurations child (RouteServerSubnet,
// public IP) and bgpConnections children (peerIp, peerAsn) (Learn quickstart-create-route-server-template).
// Learn deployment-complete-mode-deletion lists virtualHubs as Yes; its children aren't in the table, so they
// only go with their parent, like peerings. Peering allowGatewayTransit / useRemoteGateways are peering
// properties. A RouteServerSubnet holding a Route Server can't be deleted; its public IP keeps its address.
//
// VPN gateway: virtualNetworkGateways (gatewayType, vpnType, sku, activeActive, enableBgp, bgpSettings.asn,
// ipConfigurations in GatewaySubnet), localNetworkGateways and connections are top-level resources (Learn
// deployment-complete-mode-deletion: Yes for all three). Gateways keep the public IPs Azure gave them; a local
// network gateway that named the template's simulated gateway address follows it. A GatewaySubnet holding a
// gateway can't be deleted; connections go when their gateway or local network gateway does.
//
// ExpressRoute: expressRouteCircuits (sku, serviceProviderProperties) with the AzurePrivatePeering child
// (expressRouteCircuits/peerings: not in Learn's complete-mode table, so it only goes with its circuit),
// virtualNetworkGateways with gatewayType ExpressRoute and connections with connectionType ExpressRoute + peer.
// deployment-complete-mode-deletion lists expressRouteCircuits, virtualNetworkGateways and connections as Yes.
// The service key and the provider's provisioning state are Azure's, not the template's: an existing circuit keeps
// them, and a circuit a deployment creates starts NotProvisioned (Learn quickstart-create-expressroute-vnet-bicep:
// "You will need to call the provider to complete the provisioning process before you can link the virtual
// network to the circuit"), so its peering and connections are refused until the provider has provisioned it.
//
// Front Door: Microsoft.Cdn/profiles (sku) with children afdEndpoints, afdEndpoints/routes, originGroups and
// originGroups/origins (Learn quickstart-create-front-door-bicep). deployment-complete-mode-deletion lists profiles and
// profiles/afdendpoints as Yes and routes, origin groups and origins as No, so those only go with their parent
// (an endpoint takes its routes with it). Incremental deployments keep the children a template doesn't name.
//
// Not modelled: guest settings (listening ports, ICMP blocking, DNS server roles, BGP routers) aren't ARM
// properties, so deployments keep them; Azure assigns public IPs, so firewalls keep theirs.

import { collection, RESOURCE_GROUP, RESOURCE_TYPES, RG_SCOPE, type ResourceKind } from "./identity";
import { inLabResourceGroup, placementOf } from "./governance";
import { policyResources } from "./policy";
import { WAF_ARM_RULE_SET, wafRuleGroupOverrides } from "./waf";
import { assignIps } from "./model";
import { nextPublicIp, usedPublicIps } from "./loadBalancer";
import type { AppGateway } from "./types";
import { nextNatPublicIp } from "./natGateway";
import { nextRouteServerPublicIp } from "./routeServer";
import { nextVpnPublicIp, vpnGatewayAsn } from "./vpnGateway";
import { circuitServiceKey } from "./expressRoute";
import { validate } from "./validate";
import type { ImportResult } from "./iacImport";
import type { DnsForwardingRuleset, DnsResolver, Firewall, FirewallPolicy, LoadBalancer, PeeringLink, PrivateDnsZone, RouteServer, Topology, VpnConnection, VpnGateway, LocalNetworkGateway, ErConnection, ErGateway, ExpressRouteCircuit, FrontDoorProfile } from "./types";

export type DeploymentMode = "Incremental" | "Complete";

/** One ARM resource as a flat list of property paths (references shown by name). */
export interface ArmResource {
  id: string;
  type: string;
  name: string;
  props: Record<string, string>;
}

export type ChangeType = "Create" | "Delete" | "Modify" | "NoChange" | "Ignore";

export interface PropertyChange {
  path: string;
  kind: "add" | "remove" | "modify";
  before?: string;
  after?: string;
}

export interface ResourceChange {
  id: string;
  type: string;
  name: string;
  change: ChangeType;
  props: PropertyChange[];
}

const NET = "Microsoft.Network";

/** Flatten an object into `a.b[name].c` paths. Arrays of named objects are keyed by name. */
function flatten(v: unknown, path: string, out: Record<string, string>) {
  if (v === undefined || v === null) return;
  if (Array.isArray(v)) {
    if (!v.length) return;
    if (v.every((x) => x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string")) {
      for (const x of v as { name: string }[]) {
        const { name, ...rest } = x;
        const p = `${path}[${name}]`;
        if (!Object.keys(rest).some((k) => (rest as Record<string, unknown>)[k] !== undefined)) out[p] = "{}";
        flatten(rest, p, out);
      }
    } else out[path] = JSON.stringify(v);
    return;
  }
  if (typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) flatten(x, path ? `${path}.${k}` : k, out);
    return;
  }
  out[path] = String(v);
}

const ref = (name: string | undefined) => (name === undefined ? undefined : { id: name });

/** The network as ARM resources, ids in RG_SCOPE. Child resources (peerings, records...) are separate. */
export function armResources(t: Topology): ArmResource[] {
  const out: ArmResource[] = [];
  const add = (type: string, name: string, props: unknown) => {
    const flat: Record<string, string> = {};
    flatten(props, "", flat);
    out.push({ id: `${RG_SCOPE}/providers/${type}/${name}`, type, name, props: flat });
  };
  const vnetName = (id: string) => t.vnets.find((v) => v.id === id)?.name;
  const subnetRef = (id: string) => {
    for (const v of t.vnets) for (const s of v.subnets) if (s.id === id) return `${v.name}/subnets/${s.name}`;
    return undefined;
  };
  const nsgName = (id?: string) => (id ? t.nsgs.find((n) => n.id === id)?.name ?? id : undefined);
  const rtName = (id?: string) => (id ? t.routeTables.find((r) => r.id === id)?.name ?? id : undefined);
  const pipOwner = new Map((t.firewalls ?? []).map((f) => [f.publicIp, `${f.name}-pip`]));

  for (const v of t.vnets) add(`${NET}/virtualNetworks`, v.name, { properties: {
    addressSpace: { addressPrefixes: v.addressSpaces },
    dhcpOptions: { dnsServers: v.dnsServers },
    subnets: v.subnets.map((s) => ({ name: s.name, properties: {
      addressPrefix: s.prefix,
      networkSecurityGroup: ref(nsgName(s.nsgId)),
      routeTable: ref(rtName(s.routeTableId)),
      natGateway: ref(s.natGatewayId ? (t.natGateways ?? []).find((n) => n.id === s.natGatewayId)?.name ?? s.natGatewayId : undefined),
      defaultOutboundAccess: !!s.defaultOutboundAccess,
      privateEndpointNetworkPolicies: s.privateEndpointNetworkPolicies ?? "Disabled",
      delegations: s.delegations?.length ? s.delegations.map((d) => ({ name: d.replace(/\//g, "."), properties: { serviceName: d } })) : undefined,
    } })),
  } });
  for (const p of t.peerings) add(`${NET}/virtualNetworks/${vnetName(p.localVnetId) ?? p.localVnetId}/virtualNetworkPeerings`, p.name, { properties: {
    remoteVirtualNetwork: ref(vnetName(p.remoteVnetId) ?? p.remoteVnetId),
    allowVirtualNetworkAccess: p.allowVirtualNetworkAccess !== false,
    allowForwardedTraffic: !!p.allowForwardedTraffic,
    allowGatewayTransit: !!p.allowGatewayTransit,
    useRemoteGateways: !!p.useRemoteGateways,
  } });
  for (const n of t.nsgs) add(`${NET}/networkSecurityGroups`, n.name, { properties: { securityRules: n.rules.map((r) => ({ name: r.name, properties: {
    priority: r.priority, direction: r.direction, access: r.access, protocol: r.protocol,
    sourceAddressPrefix: r.source, sourcePortRange: r.sourcePorts ?? "*",
    destinationAddressPrefix: r.destination, destinationPortRange: r.destinationPorts.replace(/\s+/g, ""),
  } })) } });
  for (const rt of t.routeTables) add(`${NET}/routeTables`, rt.name, { properties: {
    disableBgpRoutePropagation: !!rt.disableBgpRoutePropagation,
    routes: rt.routes.map((r) => ({ name: r.name, properties: { addressPrefix: r.prefix, nextHopType: r.nextHopType, nextHopIpAddress: r.nextHopIp } })),
  } });
  const lbs = t.loadBalancers ?? [];
  const agws = t.appGateways ?? [];
  for (const vm of t.vms) {
    const pools = lbs.flatMap((lb) => lb.backendPools.filter((p) => p.vmIds.includes(vm.id)).map((p) => `${lb.name}/backendAddressPools/${p.name}`));
    const agwPools = agws.flatMap((g) => g.backendPools.filter((p) => (p.vmIds ?? []).includes(vm.id)).map((p) => `${g.name}/backendAddressPools/${p.name}`));
    const natRules = lbs.flatMap((lb) => (lb.inboundNatRules ?? []).filter((n) => !n.backendPool && n.vmId === vm.id).map((n) => `${lb.name}/inboundNatRules/${n.name}`));
    add(`${NET}/networkInterfaces`, `${vm.name}-nic`, { properties: {
      ipConfigurations: [{ name: "ipconfig1", properties: { subnet: ref(subnetRef(vm.subnetId) ?? vm.subnetId), privateIPAddress: vm.privateIp, loadBalancerBackendAddressPools: pools.length ? pools : undefined, loadBalancerInboundNatRules: natRules.length ? natRules : undefined, applicationGatewayBackendAddressPools: agwPools.length ? agwPools : undefined } }],
      networkSecurityGroup: ref(nsgName(vm.nicNsgId)),
      dnsSettings: { dnsServers: vm.nicDnsServers },
      enableIPForwarding: !!vm.ipForwarding,
    } });
    add("Microsoft.Compute/virtualMachines", vm.name, { properties: { storageProfile: { osDisk: { osType: vm.os ?? "Linux" } }, networkProfile: { networkInterfaces: JSON.stringify([`${vm.name}-nic`]) } } });
  }
  for (const p of t.firewallPolicies ?? []) {
    add(`${NET}/firewallPolicies`, p.name, { properties: { sku: { tier: "Standard" }, dnsSettings: { servers: p.dnsSettings?.servers, enableProxy: !!p.dnsSettings?.enableProxy } } });
    for (const g of p.ruleCollectionGroups) add(`${NET}/firewallPolicies/${p.name}/ruleCollectionGroups`, g.name, { properties: {
      priority: g.priority,
      ruleCollections: g.collections.map((c) => ({ name: c.name, kind: c.kind, priority: c.priority, action: c.kind === "Dnat" ? "DNAT" : c.action,
        rules: (c.rules as { name: string }[]).map((r) => {
          const x = { ...r } as Record<string, unknown>;
          if (c.kind === "Dnat") x.destinationAddress = pipOwner.get(String(x.destinationAddress)) ?? x.destinationAddress;
          return x as { name: string };
        }) })),
    } });
  }
  for (const f of t.firewalls ?? []) add(`${NET}/azureFirewalls`, f.name, { properties: {
    sku: { tier: "Standard" },
    ipConfigurations: [{ name: "ipconfig1", properties: { subnet: ref(subnetRef(f.subnetId) ?? f.subnetId), publicIPAddress: ref(`${f.name}-pip`) } }],
    firewallPolicy: ref((t.firewallPolicies ?? []).find((p) => p.id === f.policyId)?.name ?? f.policyId),
  } });
  for (const z of t.privateDnsZones ?? []) {
    add(`${NET}/privateDnsZones`, z.name, { location: "global" });
    for (const r of z.records) add(`${NET}/privateDnsZones/${z.name}/${r.type}`, r.name, { properties: r.type === "A"
      ? { ttl: r.ttl ?? 3600, aRecords: r.values }
      : { ttl: r.ttl ?? 3600, cnameRecord: { cname: r.values[0] } } });
    for (const l of z.links) add(`${NET}/privateDnsZones/${z.name}/virtualNetworkLinks`, l.name, { properties: {
      virtualNetwork: ref(vnetName(l.vnetId) ?? l.vnetId), registrationEnabled: !!l.registrationEnabled, resolutionPolicy: l.resolutionPolicy ?? "Default",
    } });
  }
  for (const s of t.storageAccounts ?? []) add("Microsoft.Storage/storageAccounts", s.name, { properties: { publicNetworkAccess: s.publicNetworkAccess ?? "Enabled" } });
  for (const pe of t.privateEndpoints ?? []) {
    add(`${NET}/privateEndpoints`, pe.name, { properties: {
      subnet: ref(subnetRef(pe.subnetId) ?? pe.subnetId),
      privateLinkServiceConnections: [{ name: pe.name, properties: { privateLinkServiceId: (t.storageAccounts ?? []).find((s) => s.id === pe.storageAccountId)?.name ?? pe.storageAccountId, groupIds: [pe.subresource] } }],
      ipConfigurations: pe.privateIp ? [{ name: "ipconfig1", properties: { privateIPAddress: pe.privateIp } }] : undefined,
    } });
    if (pe.privateDnsZoneIds?.length) add(`${NET}/privateEndpoints/${pe.name}/privateDnsZoneGroups`, "default", { properties: {
      privateDnsZoneConfigs: pe.privateDnsZoneIds.map((id) => (t.privateDnsZones ?? []).find((z) => z.id === id)?.name ?? id),
    } });
  }
  for (const lb of lbs) add(`${NET}/loadBalancers`, lb.name, { sku: { name: "Standard" }, properties: {
    frontendIPConfigurations: lb.frontends.map((f) => ({ name: f.name, properties: f.publicIp
      ? { publicIPAddress: ref(`${lb.name}-${f.name}-pip`) }
      : { subnet: f.subnetId ? ref(subnetRef(f.subnetId) ?? f.subnetId) : undefined, privateIPAddress: f.privateIp } })),
    backendAddressPools: lb.backendPools.map((p) => p.name),
    probes: lb.probes.map((p) => ({ name: p.name, properties: { protocol: p.protocol, port: p.port, requestPath: p.protocol === "Tcp" ? undefined : p.requestPath ?? "/" } })),
    loadBalancingRules: lb.rules.map((r) => ({ name: r.name, properties: { frontendIPConfiguration: r.frontend, backendAddressPool: r.backendPool, probe: r.probe, protocol: r.protocol, frontendPort: r.frontendPort, backendPort: r.backendPort, disableOutboundSnat: r.disableOutboundSnat ? true : undefined } })),
    outboundRules: (lb.outboundRules ?? []).length ? (lb.outboundRules ?? []).map((o) => ({ name: o.name, properties: { frontendIPConfigurations: o.frontends, backendAddressPool: o.backendPool, protocol: o.protocol, allocatedOutboundPorts: o.allocatedOutboundPorts ?? 0, idleTimeoutInMinutes: o.idleTimeoutMinutes ?? 4, enableTcpReset: o.enableTcpReset ? true : undefined } })) : undefined,
    // A single-VM rule's target is a NIC property (loadBalancerInboundNatRules), as in ARM.
    inboundNatRules: (lb.inboundNatRules ?? []).length ? (lb.inboundNatRules ?? []).map((n) => ({ name: n.name, properties: { frontendIPConfiguration: n.frontend, protocol: n.protocol, frontendPort: n.backendPool ? undefined : n.frontendPort, backendAddressPool: n.backendPool, frontendPortRangeStart: n.backendPool ? n.frontendPortRangeStart : undefined, frontendPortRangeEnd: n.backendPool ? n.frontendPortRangeEnd : undefined, backendPort: n.backendPort, idleTimeoutInMinutes: n.idleTimeoutMinutes ?? 4, enableTcpReset: n.enableTcpReset ? true : undefined } })) : undefined,
  } });
  const wafName = (id?: string) => (id ? (t.wafPolicies ?? []).find((p) => p.id === id)?.name ?? id : undefined);
  for (const p of t.wafPolicies ?? []) add(`${NET}/ApplicationGatewayWebApplicationFirewallPolicies`, p.name, { properties: {
    policySettings: { state: p.state ?? "Enabled", mode: p.mode },
    managedRules: {
      managedRuleSets: [{ name: `${WAF_ARM_RULE_SET[p.ruleSet].type}_${WAF_ARM_RULE_SET[p.ruleSet].version}`, ruleGroupOverrides: wafRuleGroupOverrides(p).map((o) => ({ name: o.group, rules: o.ruleIds.map((id) => ({ name: id, state: "Disabled" })) })) }],
      exclusions: (p.exclusions ?? []).length ? (p.exclusions ?? []).map((e) => `${e.variable} ${e.operator} ${e.selector.trim() || "*"}`) : undefined,
    },
    customRules: p.customRules.map((r) => ({ name: r.name, priority: r.priority, action: r.action, state: r.enabled === false ? "Disabled" : "Enabled",
      matchConditions: r.conditions.map((c) => `${c.negate ? "not " : ""}${c.variable}${c.selector ? `[${c.selector}]` : ""} ${c.operator} ${JSON.stringify(c.values)}${c.transforms?.length ? ` (${c.transforms.join(", ")})` : ""}`) })),
  } });
  for (const g of agws) add(`${NET}/applicationGateways`, g.name, { properties: {
    sku: { name: g.sku ?? "Standard_v2", tier: g.sku ?? "Standard_v2", capacity: g.instances ?? 2 },
    firewallPolicy: ref(wafName(g.wafPolicyId)),
    gatewayIPConfigurations: [{ name: "appGatewayIpConfig", properties: { subnet: ref(subnetRef(g.subnetId) ?? g.subnetId) } }],
    frontendIPConfigurations: [
      ...(g.publicIp ? [{ name: "appGwPublicFrontendIp", properties: { publicIPAddress: ref(`${g.name}-pip`) } }] : []),
      ...(g.privateIp ? [{ name: "appGwPrivateFrontendIp", properties: { privateIPAddress: g.privateIp } }] : []),
    ],
    backendAddressPools: g.backendPools.map((p) => ({ name: p.name, properties: { backendAddresses: p.addresses?.length ? p.addresses : undefined } })),
    backendHttpSettingsCollection: g.backendSettings.map((x) => ({ name: x.name, properties: { protocol: x.protocol, port: x.port, probe: x.probe } })),
    probes: g.probes.map((x) => ({ name: x.name, properties: { protocol: x.protocol, path: x.path, port: x.port } })),
    httpListeners: g.listeners.map((l) => ({ name: l.name, properties: { frontendIPConfiguration: l.frontend === "Public" ? "appGwPublicFrontendIp" : "appGwPrivateFrontendIp", frontendPort: l.port, protocol: l.protocol, hostNames: l.hostNames?.length ? l.hostNames : undefined, firewallPolicy: ref(wafName(l.wafPolicyId)) } })),
    requestRoutingRules: g.rules.map((x) => ({ name: x.name, properties: { ruleType: "Basic", priority: x.priority, httpListener: x.listener, backendAddressPool: x.backendPool, backendHttpSettings: x.backendSettings } })),
  } });
  for (const ng of t.natGateways ?? []) add(`${NET}/natGateways`, ng.name, { sku: { name: "Standard" }, properties: {
    idleTimeoutInMinutes: ng.idleTimeoutMinutes ?? 4,
    publicIpAddresses: ng.publicIps.length ? ng.publicIps.map((_ip, i) => ref(`${ng.name}-pip${i + 1}`)) : undefined,
  } });
  for (const rs of t.routeServers ?? []) {
    add(`${NET}/virtualHubs`, rs.name, { properties: { sku: "Standard", allowBranchToBranchTraffic: !!rs.branchToBranch } });
    add(`${NET}/virtualHubs/${rs.name}/ipConfigurations`, "ipconfig1", { properties: { subnet: ref(subnetRef(rs.subnetId) ?? rs.subnetId), publicIPAddress: ref(`${rs.name}-pip`) } });
    for (const peer of rs.peers) add(`${NET}/virtualHubs/${rs.name}/bgpConnections`, peer.name, { properties: { peerIp: peer.peerIp, peerAsn: peer.peerAsn } });
  }
  const outRef = new Map<string, string>();
  for (const gw of t.vpnGateways ?? []) add(`${NET}/virtualNetworkGateways`, gw.name, { properties: {
    gatewayType: "Vpn", vpnType: "RouteBased", sku: { name: gw.sku, tier: gw.sku }, activeActive: !!gw.activeActive, enableBgp: !!gw.enableBgp,
    bgpSettings: { asn: vpnGatewayAsn(gw) },
    ipConfigurations: gw.publicIps.map((_ip, i) => ({ name: `vnetGatewayConfig${i + 1}`, properties: { subnet: ref(`${vnetName(gw.vnetId) ?? gw.vnetId}/subnets/GatewaySubnet`), publicIPAddress: ref(`${gw.name}-pip${i + 1}`) } })),
  } });
  for (const l of t.localNetworkGateways ?? []) add(`${NET}/localNetworkGateways`, l.name, { properties: {
    gatewayIpAddress: l.gatewayIp, localNetworkAddressSpace: { addressPrefixes: l.addressPrefixes }, bgpSettings: l.bgp ? { asn: l.bgp.asn, bgpPeeringAddress: l.bgp.peerIp } : undefined,
  } });
  for (const c of t.vpnConnections ?? []) add(`${NET}/connections`, c.name, { properties: {
    connectionType: "IPsec",
    virtualNetworkGateway1: ref((t.vpnGateways ?? []).find((g) => g.id === c.vpnGatewayId)?.name ?? c.vpnGatewayId),
    localNetworkGateway2: ref((t.localNetworkGateways ?? []).find((g) => g.id === c.localNetworkGatewayId)?.name ?? c.localNetworkGatewayId),
    sharedKey: c.sharedKey, enableBgp: !!c.enableBgp,
  } });
  for (const c of t.erCircuits ?? []) {
    add(`${NET}/expressRouteCircuits`, c.name, { sku: { name: `${c.tier}_${c.family}`, tier: c.tier, family: c.family }, properties: {
      serviceProviderProperties: { serviceProviderName: c.serviceProvider, peeringLocation: c.peeringLocation, bandwidthInMbps: String(c.bandwidthMbps) },
    } });
    const p = c.privatePeering;
    if (p) add(`${NET}/expressRouteCircuits/${c.name}/peerings`, "AzurePrivatePeering", { properties: {
      peeringType: "AzurePrivatePeering", peerASN: String(p.peerAsn), primaryPeerAddressPrefix: p.primaryPrefix, secondaryPeerAddressPrefix: p.secondaryPrefix,
      vlanId: String(p.vlanId), state: p.state ?? "Enabled",
    } });
  }
  for (const gw of t.erGateways ?? []) add(`${NET}/virtualNetworkGateways`, gw.name, { properties: {
    gatewayType: "ExpressRoute", sku: { name: gw.sku, tier: gw.sku },
    ipConfigurations: [{ name: "default", properties: { subnet: ref(`${vnetName(gw.vnetId) ?? gw.vnetId}/subnets/GatewaySubnet`), publicIPAddress: ref(`${gw.name}-pip`) } }],
  } });
  for (const c of t.erConnections ?? []) add(`${NET}/connections`, c.name, { properties: {
    connectionType: "ExpressRoute",
    virtualNetworkGateway1: ref((t.erGateways ?? []).find((g) => g.id === c.erGatewayId)?.name ?? c.erGatewayId),
    peer: ref((t.erCircuits ?? []).find((x) => x.id === c.circuitId)?.name ?? c.circuitId),
  } });
  for (const r of t.dnsResolvers ?? []) {
    add(`${NET}/dnsResolvers`, r.name, { properties: { virtualNetwork: ref(vnetName(r.vnetId) ?? r.vnetId) } });
    for (const ep of r.inboundEndpoints) add(`${NET}/dnsResolvers/${r.name}/inboundEndpoints`, ep.name, { properties: { ipConfigurations: [{
      privateIpAllocationMethod: ep.privateIp ? "Static" : "Dynamic", privateIpAddress: ep.privateIp, subnet: ref(subnetRef(ep.subnetId) ?? ep.subnetId),
    }] } });
    for (const ep of r.outboundEndpoints) {
      outRef.set(ep.id, `${r.name}/outboundEndpoints/${ep.name}`);
      add(`${NET}/dnsResolvers/${r.name}/outboundEndpoints`, ep.name, { properties: { subnet: ref(subnetRef(ep.subnetId) ?? ep.subnetId) } });
    }
  }
  for (const rs of t.dnsForwardingRulesets ?? []) {
    add(`${NET}/dnsForwardingRulesets`, rs.name, { properties: { dnsResolverOutboundEndpoints: rs.outboundEndpointIds.map((id) => ref(outRef.get(id) ?? id)) } });
    for (const rule of rs.rules) add(`${NET}/dnsForwardingRulesets/${rs.name}/forwardingRules`, rule.name, { properties: {
      domainName: rule.domainName, forwardingRuleState: rule.state ?? "Enabled",
      targetDnsServers: rule.targetDnsServers.map((x) => `${x.ipAddress}:${x.port ?? 53}`),
    } });
    for (const l of rs.vnetLinks) add(`${NET}/dnsForwardingRulesets/${rs.name}/virtualNetworkLinks`, l.name, { properties: { virtualNetwork: ref(vnetName(l.vnetId) ?? l.vnetId) } });
  }
  for (const p of t.frontDoors ?? []) {
    const CDN = "Microsoft.Cdn/profiles";
    add(CDN, p.name, { sku: { name: p.sku } });
    for (const e of p.endpoints) add(`${CDN}/${p.name}/afdEndpoints`, e.name, { properties: { enabledState: "Enabled" } });
    for (const g of p.originGroups) {
      add(`${CDN}/${p.name}/originGroups`, g.name, { properties: {
        loadBalancingSettings: { sampleSize: g.sampleSize ?? 4, successfulSamplesRequired: g.successfulSamplesRequired ?? 3, additionalLatencyInMilliseconds: g.additionalLatencyMs ?? 0 },
        healthProbeSettings: g.probe ? { probePath: g.probe.path, probeRequestType: g.probe.method, probeProtocol: g.probe.protocol, probeIntervalInSeconds: g.probe.intervalSeconds } : undefined,
      } });
      for (const o of g.origins) add(`${CDN}/${p.name}/originGroups/${g.name}/origins`, o.name, { properties: {
        hostName: o.hostName, httpPort: o.httpPort ?? 80, httpsPort: o.httpsPort ?? 443, originHostHeader: o.originHostHeader ?? o.hostName,
        priority: o.priority ?? 1, weight: o.weight ?? 50, enabledState: o.enabled === false ? "Disabled" : "Enabled",
      } });
    }
    for (const r of p.routes) add(`${CDN}/${p.name}/afdEndpoints/${r.endpoint}/routes`, r.name, { properties: {
      originGroup: ref(`${p.name}/originGroups/${r.originGroup}`), supportedProtocols: r.protocols, patternsToMatch: r.patterns,
      forwardingProtocol: r.forwardingProtocol, linkToDefaultDomain: "Enabled", enabledState: r.enabled === false ? "Disabled" : "Enabled",
    } });
  }
  // Region and tags of every resource that has them (governance slice 4): what-if shows tag changes, and a
  // redeploy replaces the tags (Learn deployment-modes: "all properties are reapplied").
  const meta = new Map(policyResources(t).filter((r) => r.indexed).map((r) => [`${r.type}|${r.name}`.toLowerCase(), r]));
  for (const r of out) {
    const m = meta.get(`${r.type}|${r.name}`.toLowerCase());
    if (!m) continue;
    if (m.location) r.props.location = m.location;
    for (const [k, v] of Object.entries(m.tags)) r.props[`tags.${k}`] = v;
  }
  return out;
}

const key = (id: string) => id.toLowerCase();

/** ARM ids (lower case) of everything in the network: Terraform's state after a full apply. */
export function armIds(t: Topology): string[] {
  return armResources(t).map((r) => key(r.id));
}

// ---- Merging a template into the network

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Same subscription and resource group (absent = rg-packetwalk). */
function samePlace(a: unknown, b: unknown): boolean {
  const x = placementOf(a);
  const y = placementOf(b);
  return same(x.subscriptionId, y.subscriptionId) && same(x.resourceGroup, y.resourceGroup);
}

/**
 * A template resource with the name of one in another resource group. In Azure the deployment would
 * create a second resource with that name in its own group; PacketWalk keeps names unique, so it's
 * refused with the way to refer to the other one instead (Learn bicep/existing-resource).
 */
function placementClashes(current: Topology, template: Topology): string[] {
  const errors: string[] = [];
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const x of collection(template, kind)) {
      const c = collection(current, kind).find((y) => same(y.name, x.name));
      if (!c || samePlace(c, x)) continue;
      const p = placementOf(c);
      errors.push(`${x.name} already exists in resource group ${p.resourceGroup}: this deployment would create another ${RESOURCE_TYPES[kind]} called ${x.name} in ${placementOf(x).resourceGroup}, and PacketWalk keeps resource names unique. To use the one in ${p.resourceGroup}, declare it with "existing" and scope: resourceGroup('${p.resourceGroup}').`);
    }
  }
  return errors;
}

/** Template id -> current id for resources that already exist (same type, name and resource group). */
function matchIds(current: Topology, tpl: Topology): Map<string, string> {
  const map = new Map<string, string>();
  const byName = <T extends { id: string; name: string }>(cur: T[] = [], tp: T[] = []) => {
    for (const x of tp) { const c = cur.find((y) => same(y.name, x.name) && samePlace(y, x)); if (c) map.set(x.id, c.id); }
  };
  byName(current.vnets, tpl.vnets);
  for (const tv of tpl.vnets) {
    const cv = current.vnets.find((v) => same(v.name, tv.name) && samePlace(v, tv));
    if (cv) for (const s of tv.subnets) { const cs = cv.subnets.find((x) => same(x.name, s.name)); if (cs) map.set(s.id, cs.id); }
  }
  byName(current.nsgs, tpl.nsgs);
  byName(current.routeTables, tpl.routeTables);
  byName(current.vms, tpl.vms);
  byName(current.firewalls, tpl.firewalls);
  byName(current.firewallPolicies, tpl.firewallPolicies);
  byName(current.privateDnsZones, tpl.privateDnsZones);
  byName(current.storageAccounts, tpl.storageAccounts);
  byName(current.privateEndpoints, tpl.privateEndpoints);
  byName(current.loadBalancers, tpl.loadBalancers);
  byName(current.natGateways, tpl.natGateways);
  byName(current.appGateways, tpl.appGateways);
  byName(current.wafPolicies, tpl.wafPolicies);
  byName(current.dnsResolvers, tpl.dnsResolvers);
  for (const tr of tpl.dnsResolvers ?? []) {
    const cr = (current.dnsResolvers ?? []).find((r) => same(r.name, tr.name));
    if (cr) {
      byName(cr.inboundEndpoints, tr.inboundEndpoints);
      byName(cr.outboundEndpoints, tr.outboundEndpoints);
    }
  }
  byName(current.dnsForwardingRulesets, tpl.dnsForwardingRulesets);
  byName(current.routeServers, tpl.routeServers);
  byName(current.vpnGateways, tpl.vpnGateways);
  byName(current.localNetworkGateways, tpl.localNetworkGateways);
  byName(current.vpnConnections, tpl.vpnConnections);
  byName(current.erCircuits, tpl.erCircuits);
  byName(current.erGateways, tpl.erGateways);
  byName(current.erConnections, tpl.erConnections);
  byName(current.frontDoors, tpl.frontDoors);
  for (const p of tpl.peerings) {
    const local = map.get(p.localVnetId) ?? p.localVnetId;
    const c = current.peerings.find((q) => q.localVnetId === local && same(q.name, p.name));
    if (c) map.set(p.id, c.id);
  }
  // New resources keep their template ids unless that id is already taken by something else.
  const taken = new Set(allIds(current));
  for (const id of allIds(tpl)) {
    if (map.has(id) || !taken.has(id)) continue;
    let n = 2;
    while (taken.has(`${id}-${n}`)) n++;
    map.set(id, `${id}-${n}`);
    taken.add(`${id}-${n}`);
  }
  return map;
}

function allIds(t: Topology): string[] {
  return [
    ...t.vnets.flatMap((v) => [v.id, ...v.subnets.map((s) => s.id)]), ...t.peerings.map((p) => p.id), ...t.nsgs.map((n) => n.id),
    ...t.routeTables.map((r) => r.id), ...t.vms.map((v) => v.id), ...(t.firewalls ?? []).map((f) => f.id),
    ...(t.firewallPolicies ?? []).map((p) => p.id), ...(t.privateDnsZones ?? []).map((z) => z.id),
    ...(t.storageAccounts ?? []).map((s) => s.id), ...(t.privateEndpoints ?? []).map((p) => p.id),
    ...(t.loadBalancers ?? []).map((l) => l.id), ...(t.natGateways ?? []).map((n) => n.id), ...(t.appGateways ?? []).map((g) => g.id),
    ...(t.wafPolicies ?? []).map((p) => p.id),
    ...(t.dnsResolvers ?? []).flatMap((r) => [r.id, ...r.inboundEndpoints.map((e) => e.id), ...r.outboundEndpoints.map((e) => e.id)]),
    ...(t.dnsForwardingRulesets ?? []).map((r) => r.id), ...(t.routeServers ?? []).map((r) => r.id),
    ...(t.vpnGateways ?? []).map((g) => g.id), ...(t.localNetworkGateways ?? []).map((g) => g.id), ...(t.vpnConnections ?? []).map((c) => c.id),
    ...(t.erCircuits ?? []).map((c) => c.id), ...(t.erGateways ?? []).map((g) => g.id), ...(t.erConnections ?? []).map((c) => c.id),
    ...(t.frontDoors ?? []).map((p) => p.id),
  ];
}

/** Replace ids in every `id` / `...Id` / `...Ids` field. */
function remap<T>(v: T, map: Map<string, string>, k = ""): T {
  if (typeof v === "string") return (/(^id$|Id$|Ids$)/.test(k) ? map.get(v) ?? v : v) as T;
  if (Array.isArray(v)) return v.map((x) => remap(x, map, k)) as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [kk, x] of Object.entries(v)) o[kk] = remap(x, map, kk);
    return o as T;
  }
  return v;
}

function mergeById<T extends { id: string }>(cur: T[] = [], tp: T[] = [], combine: (c: T, t: T) => T = (_c, t) => t): T[] {
  return [...cur.map((c) => { const t = tp.find((x) => x.id === c.id); return t ? combine(c, t) : c; }), ...tp.filter((t) => !cur.some((c) => c.id === t.id))];
}

/** Child resources: the template's, plus (incremental) the current ones it doesn't mention. */
function mergeChildren<T>(cur: T[], tp: T[], k: (x: T) => string): T[] {
  return [...tp, ...cur.filter((c) => !tp.some((t) => same(k(t), k(c))))];
}

/** What changes when the template is deployed into the network. `remove` picks resources to delete afterwards. */
type PoolJoins = NonNullable<ImportResult["existingPoolJoins"]>;
function merge(current: Topology, template: Topology, remove: (armId: string, inTemplate: boolean) => boolean, poolJoins: PoolJoins = []): Topology {
  const ids = matchIds(current, template);
  const tpl = remap(structuredClone(template), ids);
  const joins = remap(structuredClone(poolJoins), ids);
  // Firewalls keep the public IP Azure gave them; DNAT rules that named the template's simulated one follow.
  const pips = new Map<string, string>();
  const usedPips = usedPublicIps(current);
  for (const f of tpl.firewalls ?? []) {
    const c = (current.firewalls ?? []).find((x) => x.id === f.id);
    let pip = c?.publicIp ?? f.publicIp;
    if (!c && usedPips.has(pip)) { let n = 4; while (usedPips.has(`203.0.113.${n}`)) n++; pip = `203.0.113.${n}`; }
    usedPips.add(pip);
    if (pip !== f.publicIp) pips.set(f.publicIp, pip);
    f.publicIp = pip;
    if (c?.privateIp && !f.privateIp) f.privateIp = c.privateIp;
  }
  // Public load balancer frontends keep theirs too (the template's are simulated placeholders).
  for (const lb of tpl.loadBalancers ?? []) for (const f of lb.frontends) {
    if (!f.publicIp) continue;
    const c = (current.loadBalancers ?? []).find((x) => x.id === lb.id)?.frontends.find((x) => x.name === f.name)?.publicIp;
    f.publicIp = c ?? (usedPips.has(f.publicIp) ? nextPublicIp(usedPips) : f.publicIp);
    usedPips.add(f.publicIp);
  }
  // NAT gateways keep the addresses Azure gave their public IPs; extra IPs get new simulated ones.
  for (const ng of tpl.natGateways ?? []) {
    const c = (current.natGateways ?? []).find((x) => x.id === ng.id)?.publicIps ?? [];
    ng.publicIps = ng.publicIps.map((ip, i) => {
      const keep = c[i] ?? (usedPips.has(ip) ? nextNatPublicIp(usedPips) : ip);
      usedPips.add(keep);
      return keep;
    });
  }
  // Application gateways keep their public IP too.
  for (const g of tpl.appGateways ?? []) {
    if (!g.publicIp) continue;
    const c = (current.appGateways ?? []).find((x) => x.id === g.id)?.publicIp;
    g.publicIp = c ?? (usedPips.has(g.publicIp) ? nextPublicIp(usedPips, 60) : g.publicIp);
    usedPips.add(g.publicIp);
  }
  // Route Servers keep their public IP too.
  for (const rs of tpl.routeServers ?? []) {
    const c = (current.routeServers ?? []).find((x) => x.id === rs.id)?.publicIp;
    rs.publicIp = c ?? (usedPips.has(rs.publicIp) ? nextRouteServerPublicIp(usedPips) : rs.publicIp);
    usedPips.add(rs.publicIp);
  }
  // VPN gateways keep theirs too; local network gateways that named a template gateway's address follow it.
  const vpnPips = new Map<string, string>();
  for (const gw of tpl.vpnGateways ?? []) {
    const c = (current.vpnGateways ?? []).find((x) => x.id === gw.id)?.publicIps ?? [];
    gw.publicIps = gw.publicIps.map((ip, i) => {
      const keep = c[i] ?? (usedPips.has(ip) ? nextVpnPublicIp(usedPips) : ip);
      usedPips.add(keep);
      if (keep !== ip) vpnPips.set(ip, keep);
      return keep;
    });
  }
  for (const l of tpl.localNetworkGateways ?? []) l.gatewayIp = vpnPips.get(l.gatewayIp) ?? l.gatewayIp;
  for (const p of tpl.firewallPolicies ?? []) for (const g of p.ruleCollectionGroups) for (const c of g.collections) {
    if (c.kind === "Dnat") for (const r of c.rules) r.destinationAddress = pips.get(r.destinationAddress) ?? r.destinationAddress;
  }

  let t: Topology = {
    ...current,
    vnets: mergeById(current.vnets, tpl.vnets),
    peerings: mergeById<PeeringLink>(current.peerings, tpl.peerings),
    nsgs: mergeById(current.nsgs, tpl.nsgs),
    routeTables: mergeById(current.routeTables, tpl.routeTables),
    // Guest settings aren't in templates: the VM keeps them.
    vms: mergeById(current.vms, tpl.vms, (c, x) => ({ ...x, os: (x.os ?? "Linux") === (c.os ?? "Linux") ? c.os : x.os, listeners: c.listeners, blocksIcmp: c.blocksIcmp, dnsServer: c.dnsServer, bgp: c.bgp })),
    firewalls: mergeById<Firewall>(current.firewalls, tpl.firewalls),
    firewallPolicies: mergeById<FirewallPolicy>(current.firewallPolicies, tpl.firewallPolicies, (c, x) => ({ ...x, ruleCollectionGroups: mergeChildren(c.ruleCollectionGroups, x.ruleCollectionGroups, (g) => g.name) })),
    privateDnsZones: mergeById<PrivateDnsZone>(current.privateDnsZones, tpl.privateDnsZones, (c, x) => ({ ...x, records: mergeChildren(c.records, x.records, (r) => `${r.type}/${r.name}`), links: mergeChildren(c.links, x.links, (l) => l.name) })),
    storageAccounts: mergeById(current.storageAccounts, tpl.storageAccounts),
    privateEndpoints: mergeById(current.privateEndpoints, tpl.privateEndpoints),
    loadBalancers: mergeLoadBalancers(current, tpl, joins),
    ...(current.natGateways || tpl.natGateways?.length ? { natGateways: mergeById(current.natGateways, tpl.natGateways) } : {}),
    ...(current.appGateways || tpl.appGateways?.length ? { appGateways: mergeAppGateways(current, tpl, joins) } : {}),
    ...(current.wafPolicies || tpl.wafPolicies?.length ? { wafPolicies: mergeById(current.wafPolicies, tpl.wafPolicies) } : {}),
    // Endpoints, rules and links are child resources: incremental keeps the ones the template doesn't name.
    ...(current.dnsResolvers || tpl.dnsResolvers?.length ? { dnsResolvers: mergeById<DnsResolver>(current.dnsResolvers, tpl.dnsResolvers, (c, x) => ({ ...x,
      inboundEndpoints: mergeChildren(c.inboundEndpoints, x.inboundEndpoints, (e) => e.name), outboundEndpoints: mergeChildren(c.outboundEndpoints, x.outboundEndpoints, (e) => e.name) })) } : {}),
    ...(current.dnsForwardingRulesets || tpl.dnsForwardingRulesets?.length ? { dnsForwardingRulesets: mergeById<DnsForwardingRuleset>(current.dnsForwardingRulesets, tpl.dnsForwardingRulesets, (c, x) => ({ ...x,
      rules: mergeChildren(c.rules, x.rules, (r) => r.name), vnetLinks: mergeChildren(c.vnetLinks, x.vnetLinks, (l) => l.name) })) } : {}),
    // BGP connections are child resources: incremental keeps the ones the template doesn't name.
    ...(current.routeServers || tpl.routeServers?.length ? { routeServers: mergeById<RouteServer>(current.routeServers, tpl.routeServers, (c, x) => ({ ...x, peers: mergeChildren(c.peers, x.peers, (p) => p.name) })) } : {}),
    ...(current.vpnGateways || tpl.vpnGateways?.length ? { vpnGateways: mergeById<VpnGateway>(current.vpnGateways, tpl.vpnGateways) } : {}),
    ...(current.localNetworkGateways || tpl.localNetworkGateways?.length ? { localNetworkGateways: mergeById<LocalNetworkGateway>(current.localNetworkGateways, tpl.localNetworkGateways) } : {}),
    ...(current.vpnConnections || tpl.vpnConnections?.length ? { vpnConnections: mergeById<VpnConnection>(current.vpnConnections, tpl.vpnConnections) } : {}),
    // A circuit keeps Azure's service key and the provider's state; private peering is a child resource, so incremental keeps it.
    ...(current.erCircuits || tpl.erCircuits?.length ? { erCircuits: mergeById<ExpressRouteCircuit>(current.erCircuits,
      (tpl.erCircuits ?? []).map((x) => ({ ...x, serviceKey: circuitServiceKey(x.id), providerState: "NotProvisioned" as const })),
      (c, x) => ({ ...x, serviceKey: c.serviceKey, providerState: c.providerState, privatePeering: x.privatePeering ?? c.privatePeering })) } : {}),
    ...(current.erGateways || tpl.erGateways?.length ? { erGateways: mergeById<ErGateway>(current.erGateways, tpl.erGateways) } : {}),
    ...(current.erConnections || tpl.erConnections?.length ? { erConnections: mergeById<ErConnection>(current.erConnections, tpl.erConnections) } : {}),
    // Endpoints, origin groups, origins and routes are child resources: incremental keeps the ones the template doesn't name.
    ...(current.frontDoors || tpl.frontDoors?.length ? { frontDoors: mergeById<FrontDoorProfile>(current.frontDoors, tpl.frontDoors, (c, x) => ({ ...x,
      endpoints: mergeChildren(c.endpoints, x.endpoints, (e) => e.name),
      originGroups: mergeChildren(c.originGroups, x.originGroups, (g) => g.name).map((g) => {
        const cg = c.originGroups.find((y) => same(y.name, g.name));
        const tg = x.originGroups.find((y) => same(y.name, g.name));
        return cg && tg ? { ...tg, origins: mergeChildren(cg.origins, tg.origins, (o) => o.name) } : g;
      }),
      routes: mergeChildren(c.routes, x.routes, (r) => `${r.endpoint}/${r.name}`) })) } : {}),
  };
  const inTemplate = new Set(armIds(tpl));
  const drop = (id: string) => { const k = key(id); return remove(k, inTemplate.has(k)); };
  t = removeResources(t, drop);
  return assignIps(t);
}

/**
 * Load balancers in the template replace the current ones; pool membership is the NICs' to say:
 * VMs the template deploys are in the pools the template puts them in, others stay where they were.
 */
function mergeLoadBalancers(current: Topology, tpl: Topology, joins: PoolJoins): LoadBalancer[] | undefined {
  if (!current.loadBalancers && !tpl.loadBalancers?.length) return current.loadBalancers;
  const redeployed = new Set(tpl.vms.map((v) => v.id));
  return mergeById<LoadBalancer>(current.loadBalancers, tpl.loadBalancers).map((lb) => {
    const cur = (current.loadBalancers ?? []).find((x) => x.id === lb.id);
    const fromTpl = (tpl.loadBalancers ?? []).find((x) => x.id === lb.id);
    // A single-VM inbound NAT rule's target is the NIC's to say, like pool membership: a redeployed VM is the target
    // only if the template says so; a rule whose VM the template doesn't deploy keeps its current target.
    const nat = (lb.inboundNatRules ?? []).map((n) => {
      if (n.backendPool) return n;
      const given = fromTpl?.inboundNatRules?.find((c) => same(c.name, n.name))?.vmId;
      const kept = cur?.inboundNatRules?.find((c) => same(c.name, n.name) && !c.backendPool)?.vmId;
      const vmId = given ?? (kept && !redeployed.has(kept) ? kept : undefined);
      return { ...n, vmId };
    }).filter((n) => n.backendPool || n.vmId);
    const { inboundNatRules: _drop, ...rest } = lb;
    return { ...rest, ...(nat.length ? { inboundNatRules: nat } : {}), backendPools: lb.backendPools.map((p) => {
      const kept = (cur?.backendPools.find((c) => same(c.name, p.name))?.vmIds ?? []).filter((id) => !redeployed.has(id));
      // NICs in the template that join a pool of an `existing` load balancer (one the template doesn't deploy).
      const joined = joins.filter((j) => j.lbId === lb.id && same(j.pool, p.name)).map((j) => j.vmId);
      const given = fromTpl?.backendPools.find((c) => same(c.name, p.name))?.vmIds ?? [];
      return { ...p, vmIds: [...new Set([...kept, ...given, ...joined])] };
    }) } as LoadBalancer;
  });
}

/** Application gateways in the template replace the current ones; NIC targets follow the NICs, as for load balancers. */
function mergeAppGateways(current: Topology, tpl: Topology, joins: PoolJoins): AppGateway[] {
  const redeployed = new Set(tpl.vms.map((v) => v.id));
  return mergeById<AppGateway>(current.appGateways, tpl.appGateways).map((g) => {
    const cur = (current.appGateways ?? []).find((x) => x.id === g.id);
    const fromTpl = (tpl.appGateways ?? []).find((x) => x.id === g.id);
    return { ...g, backendPools: g.backendPools.map((p) => {
      const kept = (cur?.backendPools.find((c) => same(c.name, p.name))?.vmIds ?? []).filter((id) => !redeployed.has(id));
      const given = fromTpl?.backendPools.find((c) => same(c.name, p.name))?.vmIds ?? [];
      // NICs in the template that join a pool of a gateway in another resource group (not deployed by it).
      const joined = joins.filter((j) => j.agwId === g.id && same(j.pool, p.name)).map((j) => j.vmId);
      const vmIds = [...new Set([...kept, ...given, ...joined])];
      return { ...p, vmIds: vmIds.length ? vmIds : undefined };
    }) };
  });
}

/** Remove resources whose ARM id `drop` picks (children go with their parents). */
function removeResources(t: Topology, drop: (armId: string) => boolean): Topology {
  const idOf = (type: string, name: string) => `${RG_SCOPE}/providers/${type}/${name}`;
  const vnetName = (id: string) => t.vnets.find((v) => v.id === id)?.name ?? id;
  const vnets = t.vnets.filter((v) => !drop(idOf(`${NET}/virtualNetworks`, v.name)));
  const policies = (t.firewallPolicies ?? []).filter((p) => !drop(idOf(`${NET}/firewallPolicies`, p.name)))
    .map((p) => ({ ...p, ruleCollectionGroups: p.ruleCollectionGroups.filter((g) => !drop(idOf(`${NET}/firewallPolicies/${p.name}/ruleCollectionGroups`, g.name))) }));
  const zones = (t.privateDnsZones ?? []).filter((z) => !drop(idOf(`${NET}/privateDnsZones`, z.name)))
    .map((z) => ({ ...z,
      records: z.records.filter((r) => !drop(idOf(`${NET}/privateDnsZones/${z.name}/${r.type}`, r.name))),
      links: z.links.filter((l) => !drop(idOf(`${NET}/privateDnsZones/${z.name}/virtualNetworkLinks`, l.name))) }));
  const vmsLeft = new Set(t.vms.filter((v) => !drop(idOf("Microsoft.Compute/virtualMachines", v.name))).map((v) => v.id));
  const pes = (t.privateEndpoints ?? []).filter((p) => !drop(idOf(`${NET}/privateEndpoints`, p.name)))
    .map((p) => (p.privateDnsZoneIds?.length && drop(idOf(`${NET}/privateEndpoints/${p.name}/privateDnsZoneGroups`, "default")) ? { ...p, privateDnsZoneIds: undefined } : p));
  return {
    ...t,
    vnets,
    peerings: t.peerings.filter((p) => vnets.some((v) => v.id === p.localVnetId) && (vnets.some((v) => v.id === p.remoteVnetId) || !t.vnets.some((v) => v.id === p.remoteVnetId)) && !drop(idOf(`${NET}/virtualNetworks/${vnetName(p.localVnetId)}/virtualNetworkPeerings`, p.name))),
    nsgs: t.nsgs.filter((n) => !drop(idOf(`${NET}/networkSecurityGroups`, n.name))),
    routeTables: t.routeTables.filter((r) => !drop(idOf(`${NET}/routeTables`, r.name))),
    vms: t.vms.filter((v) => !drop(idOf("Microsoft.Compute/virtualMachines", v.name))),
    firewalls: (t.firewalls ?? []).filter((f) => !drop(idOf(`${NET}/azureFirewalls`, f.name))),
    firewallPolicies: policies,
    privateDnsZones: zones,
    storageAccounts: (t.storageAccounts ?? []).filter((s) => !drop(idOf("Microsoft.Storage/storageAccounts", s.name))),
    privateEndpoints: pes,
    ...(t.natGateways ? { natGateways: t.natGateways.filter((n) => !drop(idOf(`${NET}/natGateways`, n.name))) } : {}),
    ...(t.appGateways ? { appGateways: t.appGateways.filter((g) => !drop(idOf(`${NET}/applicationGateways`, g.name))).map((g) => ({ ...g, backendPools: g.backendPools.map((p) => (p.vmIds ? { ...p, vmIds: p.vmIds.filter((id) => vmsLeft.has(id)) } : p)) })) } : {}),
    ...(t.wafPolicies ? { wafPolicies: t.wafPolicies.filter((p) => !drop(idOf(`${NET}/ApplicationGatewayWebApplicationFirewallPolicies`, p.name))) } : {}),
    ...(t.dnsResolvers ? { dnsResolvers: t.dnsResolvers.filter((r) => !drop(idOf(`${NET}/dnsResolvers`, r.name))).map((r) => ({ ...r,
      inboundEndpoints: r.inboundEndpoints.filter((e) => !drop(idOf(`${NET}/dnsResolvers/${r.name}/inboundEndpoints`, e.name))),
      outboundEndpoints: r.outboundEndpoints.filter((e) => !drop(idOf(`${NET}/dnsResolvers/${r.name}/outboundEndpoints`, e.name))) })) } : {}),
    ...(t.dnsForwardingRulesets ? { dnsForwardingRulesets: t.dnsForwardingRulesets.filter((r) => !drop(idOf(`${NET}/dnsForwardingRulesets`, r.name))).map((r) => ({ ...r,
      rules: r.rules.filter((x) => !drop(idOf(`${NET}/dnsForwardingRulesets/${r.name}/forwardingRules`, x.name))),
      vnetLinks: r.vnetLinks.filter((x) => !drop(idOf(`${NET}/dnsForwardingRulesets/${r.name}/virtualNetworkLinks`, x.name))) })) } : {}),
    ...(t.routeServers ? { routeServers: t.routeServers.filter((r) => !drop(idOf(`${NET}/virtualHubs`, r.name))).map((r) => ({ ...r,
      peers: r.peers.filter((p) => !drop(idOf(`${NET}/virtualHubs/${r.name}/bgpConnections`, p.name))) })) } : {}),
    ...vpnLeft(t, (type, name) => drop(idOf(type, name))),
    ...erLeft(t, (type, name) => drop(idOf(type, name))),
    ...(t.frontDoors ? { frontDoors: t.frontDoors.filter((p) => !drop(idOf("Microsoft.Cdn/profiles", p.name))).map((p) => {
      const base = `Microsoft.Cdn/profiles/${p.name}`;
      const endpoints = p.endpoints.filter((e) => !drop(idOf(`${base}/afdEndpoints`, e.name)));
      return { ...p, endpoints,
        originGroups: p.originGroups.filter((g) => !drop(idOf(`${base}/originGroups`, g.name)))
          .map((g) => ({ ...g, origins: g.origins.filter((o) => !drop(idOf(`${base}/originGroups/${g.name}/origins`, o.name))) })),
        routes: p.routes.filter((r) => endpoints.some((e) => e.name === r.endpoint) && !drop(idOf(`${base}/afdEndpoints/${r.endpoint}/routes`, r.name))) };
    }) } : {}),
    ...(t.loadBalancers ? { loadBalancers: t.loadBalancers.filter((l) => !drop(idOf(`${NET}/loadBalancers`, l.name))).map((l) => {
      const nat = (l.inboundNatRules ?? []).filter((n) => n.backendPool || (n.vmId && vmsLeft.has(n.vmId)));
      const { inboundNatRules: _n, ...rest } = l;
      return { ...rest, ...(nat.length ? { inboundNatRules: nat } : {}), backendPools: l.backendPools.map((p) => ({ ...p, vmIds: p.vmIds.filter((id) => vmsLeft.has(id)) })) };
    }) } : {}),
  };
}

/** VPN gateways, local network gateways and connections left after `drop`; connections go with their gateways. */
function vpnLeft(t: Topology, drop: (type: string, name: string) => boolean): Partial<Topology> {
  const out: Partial<Topology> = {};
  const gws = t.vpnGateways?.filter((g) => !drop(`${NET}/virtualNetworkGateways`, g.name) && t.vnets.some((v) => v.id === g.vnetId));
  const lngs = t.localNetworkGateways?.filter((l) => !drop(`${NET}/localNetworkGateways`, l.name));
  if (gws) out.vpnGateways = gws;
  if (lngs) out.localNetworkGateways = lngs;
  if (t.vpnConnections) out.vpnConnections = t.vpnConnections.filter((c) => !drop(`${NET}/connections`, c.name) && (gws ?? []).some((g) => g.id === c.vpnGatewayId) && (lngs ?? []).some((l) => l.id === c.localNetworkGatewayId));
  return out;
}

/** ExpressRoute circuits, gateways and connections left after `drop`; connections go with their gateway or circuit. */
function erLeft(t: Topology, drop: (type: string, name: string) => boolean): Partial<Topology> {
  const out: Partial<Topology> = {};
  const circuits = t.erCircuits?.filter((c) => !drop(`${NET}/expressRouteCircuits`, c.name))
    .map((c) => (c.privatePeering && drop(`${NET}/expressRouteCircuits/${c.name}/peerings`, "AzurePrivatePeering") ? { ...c, privatePeering: undefined } : c));
  const gws = t.erGateways?.filter((g) => !drop(`${NET}/virtualNetworkGateways`, g.name) && t.vnets.some((v) => v.id === g.vnetId));
  if (circuits) out.erCircuits = circuits;
  if (gws) out.erGateways = gws;
  if (t.erConnections) out.erConnections = t.erConnections.filter((c) => !drop(`${NET}/connections`, c.name) && (gws ?? []).some((g) => g.id === c.erGatewayId) && (circuits ?? []).some((x) => x.id === c.circuitId));
  return out;
}

/**
 * Azure's refusals for a deployment: deleting things still in use (checked on the merged
 * network before resources are dropped, so a resource and its user deleted together is fine),
 * then any validation error the deployment adds.
 */
function deploymentErrors(before: Topology, after: Topology): string[] {
  const errors: string[] = [];
  const nicUsers = (subnetId: string) => [
    ...after.vms.filter((v) => v.subnetId === subnetId).map((v) => `${RG_SCOPE}/providers/${NET}/networkInterfaces/${v.name}-nic/ipConfigurations/ipconfig1`),
    ...(after.firewalls ?? []).filter((f) => f.subnetId === subnetId).map((f) => `${RG_SCOPE}/providers/${NET}/azureFirewalls/${f.name}/azureFirewallIpConfigurations/ipconfig1`),
    ...(after.privateEndpoints ?? []).filter((p) => p.subnetId === subnetId).map((p) => `${RG_SCOPE}/providers/${NET}/privateEndpoints/${p.name}`),
    ...(after.loadBalancers ?? []).flatMap((l) => l.frontends.filter((f) => f.subnetId === subnetId).map((f) => `${RG_SCOPE}/providers/${NET}/loadBalancers/${l.name}/frontendIPConfigurations/${f.name}`)),
    ...(after.appGateways ?? []).filter((g) => g.subnetId === subnetId).map((g) => `${RG_SCOPE}/providers/${NET}/applicationGateways/${g.name}/gatewayIPConfigurations/appGatewayIpConfig`),
    ...(after.dnsResolvers ?? []).flatMap((r) => [
      ...r.inboundEndpoints.filter((e) => e.subnetId === subnetId).map((e) => `${RG_SCOPE}/providers/${NET}/dnsResolvers/${r.name}/inboundEndpoints/${e.name}`),
      ...r.outboundEndpoints.filter((e) => e.subnetId === subnetId).map((e) => `${RG_SCOPE}/providers/${NET}/dnsResolvers/${r.name}/outboundEndpoints/${e.name}`),
    ]),
    ...(after.routeServers ?? []).filter((r) => r.subnetId === subnetId).map((r) => `${RG_SCOPE}/providers/${NET}/virtualHubs/${r.name}/ipConfigurations/ipconfig1`),
    ...(after.vpnGateways ?? []).filter((g) => after.vnets.some((v) => v.id === g.vnetId && v.subnets.some((x) => x.id === subnetId && x.name === "GatewaySubnet")) || before.vnets.some((v) => v.id === g.vnetId && v.subnets.some((x) => x.id === subnetId && x.name === "GatewaySubnet")))
      .map((g) => `${RG_SCOPE}/providers/${NET}/virtualNetworkGateways/${g.name}/ipConfigurations/vnetGatewayConfig1`),
    ...(after.erGateways ?? []).filter((g) => [...after.vnets, ...before.vnets].some((v) => v.id === g.vnetId && v.subnets.some((x) => x.id === subnetId && x.name === "GatewaySubnet")))
      .map((g) => `${RG_SCOPE}/providers/${NET}/virtualNetworkGateways/${g.name}/ipConfigurations/default`),
  ];
  for (const v of before.vnets) for (const s of v.subnets) {
    if (after.vnets.some((x) => x.subnets.some((y) => y.id === s.id))) continue;
    const users = nicUsers(s.id);
    if (users.length) errors.push(`InUseSubnetCannotBeDeleted: Subnet ${s.name} is in use by ${users[0]} and cannot be deleted. In order to delete the subnet, delete all the resources within the subnet. See aka.ms/deletesubnet.`);
  }
  for (const n of before.nsgs) {
    if (after.nsgs.some((x) => x.id === n.id)) continue;
    const users = [...after.vnets.flatMap((v) => v.subnets.filter((s) => s.nsgId === n.id).map((s) => `${v.name}/subnets/${s.name}`)), ...after.vms.filter((v) => v.nicNsgId === n.id).map((v) => `${v.name}-nic`)];
    if (users.length) errors.push(`InUseNetworkSecurityGroupCannotBeDeleted: Network security group ${n.name} cannot be deleted because it is in use by the following resources: ${users.join(", ")}. In order to delete the Network security group, remove the association with the resource(s).`);
  }
  for (const r of before.routeTables) {
    if (after.routeTables.some((x) => x.id === r.id)) continue;
    const users = after.vnets.flatMap((v) => v.subnets.filter((s) => s.routeTableId === r.id).map((s) => `${v.name}/subnets/${s.name}`));
    if (users.length) errors.push(`InUseRouteTableCannotBeDeleted: Route table ${r.name} is in use and cannot be deleted. In order to delete the route table, remove the association with the subnet(s): ${users.join(", ")}.`);
  }
  for (const p of before.firewallPolicies ?? []) {
    if ((after.firewallPolicies ?? []).some((x) => x.id === p.id)) continue;
    const users = (after.firewalls ?? []).filter((f) => f.policyId === p.id).map((f) => f.name);
    if (users.length) errors.push(`FirewallPolicyInUse: Firewall policy ${p.name} is associated with ${users.join(", ")} and cannot be deleted.`);
  }
  for (const n of before.natGateways ?? []) {
    if ((after.natGateways ?? []).some((x) => x.id === n.id)) continue;
    const users = after.vnets.flatMap((v) => v.subnets.filter((s) => s.natGatewayId === n.id).map((s) => `${v.name}/subnets/${s.name}`));
    if (users.length) errors.push(`NAT gateway ${n.name} is in use and cannot be deleted. Remove its association with the subnet(s) first: ${users.join(", ")}.`);
  }
  // A resource can't move region: ARM refuses the PUT with InvalidResourceLocation (the resource has to be
  // deleted and created again, or given a new name).
  const was = new Map(armResources(before).map((r) => [key(r.id), r]));
  for (const r of armResources(after)) {
    const b = was.get(key(r.id));
    if (b?.props.location && r.props.location && b.props.location.toLowerCase() !== r.props.location.toLowerCase()) {
      errors.push(`InvalidResourceLocation: The resource '${r.name}' already exists in location '${b.props.location}' in resource group '${RESOURCE_GROUP}'. A resource with the same name cannot be created in location '${r.props.location}'. Please select a new resource name.`);
    }
  }
  if (errors.length) return errors;
  const had = new Set(validate(before).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`));
  return validate(after).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`).filter((m) => !had.has(m));
}

export interface DeploymentResult {
  /** The network after the deployment (unchanged when it failed). */
  after: Topology;
  changes: ResourceChange[];
  errors: string[];
}

/**
 * Deploy a template (already read into a Topology) into the network. Complete mode deletes every
 * resource the template doesn't have; `deleteIds` (ARM ids) deletes just those, if the template
 * doesn't have them (Terraform destroying what left its configuration).
 */
export function deployTemplate(current: Topology, template: Topology, opts: { mode?: DeploymentMode; deleteIds?: Iterable<string>; existingPoolJoins?: ImportResult["existingPoolJoins"] } = {}): DeploymentResult {
  const del = new Set([...(opts.deleteIds ?? [])].map(key));
  // Complete mode only deletes resources in the deployment's own resource group (Learn deployment-modes: "deletes
  // resources that exist in the resource group but aren't specified in the template"). Pipelines deploy to
  // rg-packetwalk, so resources placed in other resource groups (governance slice 3) are left alone.
  const elsewhere = outsideLabGroup(current);
  const top = (id: string) => (id.toLowerCase().split("/providers/")[1] ?? "").split("/").slice(0, 3).join("/");
  const remove = (id: string, inTemplate: boolean) => !inTemplate && !elsewhere.has(top(id)) && ((opts.mode === "Complete" && completeModeDeletes(id)) || del.has(id));
  const clashes = placementClashes(current, template);
  if (clashes.length) return { after: current, changes: [], errors: clashes };
  const after = merge(current, template, remove, opts.existingPoolJoins);
  const errors = deploymentErrors(current, after);
  const tplIds = new Set(armIds(template));
  const changes = diffResources(current, after, tplIds);
  const acts = changes.some((c) => c.change === "Create" || c.change === "Modify" || c.change === "Delete");
  return { after: errors.length || !acts ? current : after, changes, errors };
}

/** `<namespace>/<type>/<name>` (lower case) of top-level resources outside rg-packetwalk, VM NICs included. */
function outsideLabGroup(t: Topology): Set<string> {
  const out = new Set<string>();
  for (const kind of Object.keys(RESOURCE_TYPES) as ResourceKind[]) {
    for (const r of collection(t, kind)) {
      if (inLabResourceGroup(r)) continue;
      out.add(`${RESOURCE_TYPES[kind]}/${r.name}`.toLowerCase());
      if (kind === "vms") out.add(`microsoft.network/networkinterfaces/${r.name}-nic`.toLowerCase());
    }
  }
  return out;
}

/**
 * Does complete mode delete this resource when the template lacks it? Top-level types (all of
 * PacketWalk's are Yes in Learn's table) and private DNS zone links; other child types only go with
 * their parent.
 */
export function completeModeDeletes(armId: string): boolean {
  const path = armId.toLowerCase().split("/providers/")[1] ?? "";
  const seg = path.split("/");
  if (seg.length === 3) return true;
  if (seg.length === 5 && seg[1] === "dnsresolvers") return seg[3] === "inboundendpoints" || seg[3] === "outboundendpoints";
  if (seg.length === 5 && seg[0] === "microsoft.cdn" && seg[1] === "profiles") return seg[3] === "afdendpoints";
  return seg.length === 5 && seg[1] === "privatednszones" && seg[3] === "virtualnetworklinks";
}

/** Compare two networks resource by resource. Resources in both that the template doesn't name are Ignore. */
export function diffResources(before: Topology, after: Topology, templateIds: Set<string>): ResourceChange[] {
  const a = new Map(armResources(before).map((r) => [key(r.id), r]));
  const b = new Map(armResources(after).map((r) => [key(r.id), r]));
  const ids = [...new Set([...a.keys(), ...b.keys()])].sort();
  return ids.map((id) => {
    const x = a.get(id);
    const y = b.get(id);
    const r = (y ?? x)!;
    if (!x) return { id: r.id, type: r.type, name: r.name, change: "Create" as const, props: Object.entries(y!.props).map(([path, v]) => ({ path, kind: "add" as const, after: v })) };
    if (!y) return { id: r.id, type: r.type, name: r.name, change: "Delete" as const, props: Object.entries(x.props).map(([path, v]) => ({ path, kind: "remove" as const, before: v })) };
    const props: PropertyChange[] = [];
    for (const path of [...new Set([...Object.keys(x.props), ...Object.keys(y.props)])].sort()) {
      const p = x.props[path];
      const q = y.props[path];
      if (p === q) continue;
      props.push(p === undefined ? { path, kind: "add", after: q } : q === undefined ? { path, kind: "remove", before: p } : { path, kind: "modify", before: p, after: q });
    }
    return { id: r.id, type: r.type, name: r.name, change: props.length ? "Modify" : templateIds.has(id) ? "NoChange" : "Ignore", props };
  });
}

const resourcePath = (c: ResourceChange) => c.id.slice(`${RG_SCOPE}/providers/`.length);

/** `az deployment group what-if` output. */
export function formatWhatIf(changes: ResourceChange[]): string[] {
  const sym: Record<ChangeType, string> = { Create: "+", Delete: "-", Modify: "~", NoChange: "=", Ignore: "*" };
  const L = [
    "Note: The result may contain false positive predictions (noise).",
    "",
    "Resource and property changes are indicated with these symbols:",
    "  - Delete",
    "  + Create",
    "  ~ Modify",
    "  = Nochange",
    "  * Ignore",
    "",
    "The deployment will update the following scope:",
    "",
    `Scope: ${RG_SCOPE}`,
    "",
  ];
  const order: ChangeType[] = ["Delete", "Create", "Modify", "NoChange", "Ignore"];
  for (const kind of order) for (const c of changes.filter((x) => x.change === kind)) {
    L.push(`  ${sym[kind]} ${resourcePath(c)}`);
    if (kind === "Create" || kind === "Delete" || kind === "Modify") {
      for (const p of c.props) {
        const s = p.kind === "add" ? "+" : p.kind === "remove" ? "-" : "~";
        L.push(`      ${s} ${p.path}: ${p.kind === "modify" ? `${p.before} => ${p.after}` : p.after ?? p.before}`);
      }
      L.push("");
    }
  }
  const n = (k: ChangeType) => changes.filter((c) => c.change === k).length;
  const parts = [n("Delete") && `${n("Delete")} to delete`, n("Create") && `${n("Create")} to create`, n("Modify") && `${n("Modify")} to modify`, n("NoChange") && `${n("NoChange")} no change`, n("Ignore") && `${n("Ignore")} to ignore`].filter(Boolean);
  L.push("", `Resource changes: ${parts.length ? parts.join(", ") : "no change"}.`);
  return L;
}

/** azurerm resource type for an ARM type, for Terraform's plan output. */
export function azurermType(c: { type: string; props?: PropertyChange[] }): string {
  const base = c.type.toLowerCase();
  if (base.endsWith("/virtualnetworkpeerings")) return "azurerm_virtual_network_peering";
  if (/^microsoft\.cdn\/profiles\/[^/]+\/afdendpoints\/[^/]+\/routes$/.test(base)) return "azurerm_cdn_frontdoor_route";
  if (/^microsoft\.cdn\/profiles\/[^/]+\/afdendpoints$/.test(base)) return "azurerm_cdn_frontdoor_endpoint";
  if (/^microsoft\.cdn\/profiles\/[^/]+\/origingroups\/[^/]+\/origins$/.test(base)) return "azurerm_cdn_frontdoor_origin";
  if (/^microsoft\.cdn\/profiles\/[^/]+\/origingroups$/.test(base)) return "azurerm_cdn_frontdoor_origin_group";
  if (/expressroutecircuits\/[^/]+\/peerings$/.test(base)) return "azurerm_express_route_circuit_peering";
  if (base.endsWith("/rulecollectiongroups")) return "azurerm_firewall_policy_rule_collection_group";
  if (/virtualhubs\/[^/]+\/ipconfigurations$/.test(base)) return "azurerm_route_server (ip configuration)";
  if (/virtualhubs\/[^/]+\/bgpconnections$/.test(base)) return "azurerm_route_server_bgp_connection";
  if (base.endsWith("/inboundendpoints")) return "azurerm_private_dns_resolver_inbound_endpoint";
  if (base.endsWith("/outboundendpoints")) return "azurerm_private_dns_resolver_outbound_endpoint";
  if (/dnsforwardingrulesets\/[^/]+\/forwardingrules$/.test(base)) return "azurerm_private_dns_resolver_forwarding_rule";
  if (/dnsforwardingrulesets\/[^/]+\/virtualnetworklinks$/.test(base)) return "azurerm_private_dns_resolver_virtual_network_link";
  if (base.endsWith("/virtualnetworklinks")) return "azurerm_private_dns_zone_virtual_network_link";
  if (base.endsWith("/privatednszonegroups")) return "azurerm_private_endpoint (private_dns_zone_group)";
  if (/privatednszones\/[^/]+\/a$/.test(base)) return "azurerm_private_dns_a_record";
  if (/privatednszones\/[^/]+\/cname$/.test(base)) return "azurerm_private_dns_cname_record";
  const map: Record<string, string> = {
    "microsoft.network/virtualnetworks": "azurerm_virtual_network",
    "microsoft.network/networksecuritygroups": "azurerm_network_security_group",
    "microsoft.network/routetables": "azurerm_route_table",
    "microsoft.network/networkinterfaces": "azurerm_network_interface",
    "microsoft.compute/virtualmachines": c.props?.some((p) => p.path === "properties.storageProfile.osDisk.osType" && (p.after ?? p.before) === "Windows") ? "azurerm_windows_virtual_machine" : "azurerm_linux_virtual_machine",
    "microsoft.network/azurefirewalls": "azurerm_firewall",
    "microsoft.network/firewallpolicies": "azurerm_firewall_policy",
    "microsoft.network/privatednszones": "azurerm_private_dns_zone",
    "microsoft.storage/storageaccounts": "azurerm_storage_account",
    "microsoft.network/privateendpoints": "azurerm_private_endpoint",
    "microsoft.network/loadbalancers": "azurerm_lb",
    "microsoft.network/natgateways": "azurerm_nat_gateway",
    "microsoft.network/virtualhubs": "azurerm_route_server",
    "microsoft.network/virtualnetworkgateways": "azurerm_virtual_network_gateway",
    "microsoft.network/localnetworkgateways": "azurerm_local_network_gateway",
    "microsoft.network/connections": "azurerm_virtual_network_gateway_connection",
    "microsoft.network/expressroutecircuits": "azurerm_express_route_circuit",
    "microsoft.network/dnsresolvers": "azurerm_private_dns_resolver",
    "microsoft.network/dnsforwardingrulesets": "azurerm_private_dns_resolver_dns_forwarding_ruleset",
    "microsoft.network/applicationgateways": "azurerm_application_gateway",
    "microsoft.cdn/profiles": "azurerm_cdn_frontdoor_profile",
    "microsoft.network/applicationgatewaywebapplicationfirewallpolicies": "azurerm_web_application_firewall_policy",
  };
  return map[base] ?? c.type;
}

export interface TerraformPlan {
  changes: ResourceChange[];
  /** Config resources that exist in Azure but not in state: apply refuses them. */
  unmanaged: ResourceChange[];
  add: number;
  change: number;
  destroy: number;
}

/**
 * Terraform's view: config resources missing from state are creates (even if Azure has them; apply
 * then refuses those), resources in state but not in config are destroyed, the rest are updates or
 * no-ops. Anything Azure has outside state and config is invisible to Terraform.
 */
export function terraformPlan(current: Topology, config: Topology, state: Iterable<string>): TerraformPlan & { after: Topology; errors: string[] } {
  const st = new Set([...state].map(key));
  const cfgIds = new Set(armIds(config));
  const cur = new Map(armResources(current).map((r) => [key(r.id), r]));
  const destroyIds = [...st].filter((id) => !cfgIds.has(id) && cur.has(id));
  const r = deployTemplate(current, config, { deleteIds: destroyIds });
  const cfg = new Map(armResources(config).map((x) => [key(x.id), x]));
  const changes: ResourceChange[] = [];
  const unmanaged: ResourceChange[] = [];
  for (const c of r.changes) {
    const id = key(c.id);
    if (cfgIds.has(id) && !st.has(id)) {
      const create = { ...c, change: "Create" as const, props: Object.entries(cfg.get(id)!.props).map(([path, v]) => ({ path, kind: "add" as const, after: v })) };
      changes.push(create);
      if (cur.has(id)) unmanaged.push(create);
    } else if (cfgIds.has(id) || destroyIds.includes(id)) changes.push(c);
  }
  const n = (k: ChangeType) => changes.filter((c) => c.change === k).length;
  return { ...r, changes, unmanaged, add: n("Create"), change: n("Modify"), destroy: n("Delete") };
}

/** Terraform's plan text. */
export function formatTerraformPlan(plan: TerraformPlan): string[] {
  const acting = plan.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore");
  if (!acting.length) return ["No changes. Your infrastructure matches the configuration.", "", "Terraform has compared your real infrastructure against your configuration and found no differences, so no changes are needed."];
  const L = ["Terraform used the selected providers to generate the following execution plan. Resource actions are indicated with the following symbols:"];
  if (plan.add) L.push("  + create");
  if (plan.change) L.push("  ~ update in-place");
  if (plan.destroy) L.push("  - destroy");
  L.push("", "Terraform will perform the following actions:", "");
  for (const c of acting) {
    const ty = azurermType(c);
    const label = c.name.replace(/[^A-Za-z0-9_-]/g, "_");
    const verb = c.change === "Create" ? "will be created" : c.change === "Delete" ? "will be destroyed" : "will be updated in-place";
    const s = c.change === "Create" ? "+" : c.change === "Delete" ? "-" : "~";
    L.push(`  # ${ty}.${label} ${verb}`, `  ${s} resource "${ty.split(" ")[0]}" "${label}" {`);
    for (const p of c.props) {
      const ps = p.kind === "add" ? "+" : p.kind === "remove" ? "-" : "~";
      L.push(`      ${ps} ${p.path} = ${p.kind === "modify" ? `${p.before} -> ${p.after}` : p.after ?? p.before}`);
    }
    L.push("    }", "");
  }
  L.push(`Plan: ${plan.add} to add, ${plan.change} to change, ${plan.destroy} to destroy.`);
  return L;
}
