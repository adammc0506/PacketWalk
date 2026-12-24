// Paste-back import, Terraform: azurerm configurations (as PacketWalk exports them, or hand-written
// in the same shape) become a Topology. Resource ids are `tf-<kind>-<slug>`. Like the Bicep import,
// guest settings (listening ports, DNS server roles), role assignments and public IPs come back as
// notes; `validate` then applies Azure's rules.
//
// Defaults follow the azurerm provider docs (website/docs/r/*.html.markdown in
// hashicorp/terraform-provider-azurerm): azurerm_subnet default_outbound_access_enabled defaults to
// true and private_endpoint_network_policies to Disabled; azurerm_virtual_network_peering
// allow_virtual_network_access defaults to true and allow_forwarded_traffic to false;
// azurerm_route_table bgp_route_propagation_enabled defaults to true; azurerm_network_interface
// ip_forwarding_enabled defaults to false; azurerm_private_dns_zone_virtual_network_link
// registration_enabled defaults to false; azurerm_storage_account public network access defaults to
// enabled (public_network_access_enabled in 4.x, public_network_access = "Enabled" later).

import { parseHcl, show, HclSyntaxError, type HclBody, type HclValue } from "../shared/hcl";
import { assignIps } from "./model";
import { nextPublicIp, usedPublicIps } from "./loadBalancer";
import { nextNatPublicIp } from "./natGateway";
import { nextRouteServerPublicIp } from "./routeServer";
import { nextVpnPublicIp, VPN_SKUS } from "./vpnGateway";
import { circuitServiceKey, ER_GATEWAY_SKUS } from "./expressRoute";
import { FD_DEFAULT_PRIORITY, FD_DEFAULT_WEIGHT } from "./frontDoor";
import { ruleSetFromArm, WAF_MANDATORY_RULE } from "./waf";
import { WAF_ACTIONS, WAF_EXCLUSION_OPERATORS, WAF_EXCLUSION_VARIABLES, WAF_OPERATORS, WAF_TRANSFORMS, WAF_VARIABLES } from "./wafNames";
import type {
  FdOrigin, FdOriginGroup, FdRoute, FrontDoorProfile,
  WafCustomRule, WafExclusion, WafMatchCondition, WafPolicy,
  AgwProtocol, AppGateway, DnsRecordSet, Firewall, LbBackendPool, LbInboundNatRule, LbProbeProtocol, LoadBalancer, NatGateway, Vm, FirewallApplicationRule, FirewallNatRule, FirewallNetworkRule, FirewallPolicy, FirewallRuleCollection, FwNetProtocol, NextHopType, Nsg,
  DnsForwardingRuleset, DnsResolver, ResolverOutboundEndpoint, RouteServer, LocalNetworkGateway, VpnConnection, VpnGateway, VpnGatewaySku,
  ErCircuitFamily, ErCircuitTier, ErConnection, ErGateway, ErGatewaySku, ExpressRouteCircuit,
  NsgProtocol, NsgRule, PeeringLink, PrivateDnsZone, PrivateEndpoint, PrivateEndpointNetworkPolicies, Route, RouteTable, StorageAccount, Subnet, Topology, VNet,
} from "./types";
import { emptyTopology } from "./types";
import { applyImportedMeta, AZURERM_ARM_TYPES, kindOfArmType } from "./armMeta";
import { definitionFromArmId, importedGovernance, parametersFromArm } from "./governanceIac";
import { defaultGovernance, LAB_RESOURCE_GROUP, LAB_SUBSCRIPTION_ID, mgScope, resourceGroupsOf, subscriptionsOf } from "./governance";
import { collection } from "./identity";
import type { PolicyAssignment } from "./policy";
import type { ImportIssue, ImportResult } from "./iacImport";

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

class Fail extends Error {
  constructor(message: string, public line: number) { super(message); }
}

interface Res { type: string; label: string; key: string; body: HclBody; line: number }

/** Read Terraform (azurerm) into a Topology. */
export function parseTerraform(text: string): ImportResult {
  let root: HclBody;
  try {
    root = parseHcl(text);
  } catch (e) {
    if (e instanceof HclSyntaxError) return { topology: emptyTopology(), errors: [{ line: e.line, message: e.message }], notes: [] };
    throw e;
  }

  const t = emptyTopology();
  const errors: ImportIssue[] = [];
  const notes: string[] = [];

  // Variables with defaults and locals, so var.x / local.x / "${var.prefix}-hub" resolve.
  const vars = new Map<string, HclValue>();
  const locals = new Map<string, HclValue>();
  const resources: Res[] = [];
  const byKey = new Map<string, Res>();
  for (const b of root.blocks) {
    if (b.type === "variable" && b.labels[0]) { const d = b.body.attrs.get("default"); if (d) vars.set(b.labels[0], d); }
    else if (b.type === "locals") for (const [k, v] of b.body.attrs) locals.set(k, v);
    else if (b.type === "resource" && b.labels.length === 2) {
      const r: Res = { type: b.labels[0], label: b.labels[1], key: `${b.labels[0]}.${b.labels[1]}`, body: b.body, line: b.line };
      if (byKey.has(r.key)) errors.push({ line: b.line, message: `resource "${r.type}" "${r.label}" is declared twice.` });
      byKey.set(r.key, r);
      resources.push(r);
    } else if (b.type === "data" && !["azurerm_subscription", "azurerm_client_config"].includes(b.labels[0])) notes.push(`data "${b.labels.join('" "')}" (line ${b.line}) reads existing infrastructure, so it isn't imported.`);
    else if (b.type === "module") notes.push(`Module ${b.labels[0] ?? ""} (line ${b.line}) isn't followed: paste its resources in directly.`);
  }

  // ---- Reading values

  const deref = (v: HclValue | undefined, depth = 0): HclValue | undefined => {
    if (!v || depth > 20) return v;
    if (v.k === "ref" && v.path.length === 2 && (v.path[0] === "var" || v.path[0] === "local")) {
      const c = (v.path[0] === "var" ? vars : locals).get(String(v.path[1]));
      return c ? deref(c, depth + 1) : v;
    }
    if (v.k === "str" && v.interpolated) {
      let ok = true;
      const out = v.v.replace(/\$\{\s*(var|local)\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}/g, (m, kind: string, n: string) => {
        const c = deref((kind === "var" ? vars : locals).get(n), depth + 1);
        if (c?.k === "str" && !c.interpolated) return c.v;
        if (c?.k === "num") return String(c.v);
        ok = false;
        return m;
      });
      if (ok && !/[$%]\{/.test(out)) return { k: "str", v: out, interpolated: false, line: v.line };
    }
    return v;
  };
  const attr = (b: HclBody, name: string) => deref(b.attrs.get(name));
  const str = (b: HclBody, name: string, line: number, what = name): string => {
    const v = attr(b, name);
    if (!v) throw new Fail(`${what} is missing.`, line);
    if (v.k === "str" && !v.interpolated) return v.v;
    throw new Fail(`${what} must be a plain string, not ${show(v)}.`, v.line);
  };
  const optStr = (b: HclBody, name: string, line: number) => (b.attrs.has(name) ? str(b, name, line) : undefined);
  const num = (b: HclBody, name: string, line: number): number => {
    const v = attr(b, name);
    if (v?.k === "num") return v.v;
    if (v?.k === "str" && /^\d+$/.test(v.v)) return Number(v.v);
    throw new Fail(`${name} must be a number${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
  };
  const bool = (b: HclBody, name: string): boolean | undefined => {
    const v = attr(b, name);
    if (v === undefined) return undefined;
    if (v.k === "bool") return v.v;
    if (v.k === "str" && (v.v === "true" || v.v === "false")) return v.v === "true";
    throw new Fail(`${name} must be true or false, not ${show(v)}.`, v.line);
  };
  const list = (b: HclBody, name: string, line: number): HclValue[] => {
    const v = attr(b, name);
    if (v === undefined) return [];
    if (v.k !== "list") throw new Fail(`${name} must be a list, not ${show(v)}.`, v.line);
    return v.items.map((x) => deref(x)!);
  };
  const strs = (b: HclBody, name: string, line: number): string[] =>
    list(b, name, line).map((x) => {
      if (x.k === "str" && !x.interpolated) return x.v;
      if (x.k === "num") return String(x.v);
      throw new Fail(`${name} must hold plain strings, not ${show(x)}.`, x.line);
    });
  const blocks = (b: HclBody, type: string) => b.blocks.filter((x) => x.type === type);

  /** The resource a reference like azurerm_subnet.s.id points to, checked against the expected type(s). */
  const refTo = (v: HclValue | undefined, types: string[], what: string, line: number): Res => {
    if (v?.k !== "ref" || v.path.length < 2) throw new Fail(`${what} should reference a resource in this file (e.g. ${types[0]}.name.id)${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
    const key = `${v.path[0]}.${v.path[1]}`;
    if (v.path[0] === "data") throw new Fail(`${what} references a data source (${show(v)}); only resources this file creates can be imported.`, v.line);
    const r = byKey.get(key);
    if (!r) throw new Fail(`${what} references ${key}, which isn't declared in this file.`, v.line);
    if (!types.includes(r.type)) throw new Fail(`${what} references ${key}, not a ${types.join(" or ")}.`, v.line);
    return r;
  };
  /** A name attribute (virtual_network_name = azurerm_virtual_network.x.name, or a literal name). */
  const nameRef = <T extends { name: string }>(b: HclBody, attrName: string, type: string, byRes: Map<string, T>, list: T[], what: string, line: number): T => {
    const v = attr(b, attrName);
    if (v?.k === "str" && !v.interpolated) {
      const found = list.find((x) => x.name.toLowerCase() === v.v.toLowerCase());
      if (!found) throw new Fail(`${attrName}: there's no ${what} called ${v.v} in this file.`, v.line);
      return found;
    }
    const r = refTo(v, [type], attrName, line);
    const found = byRes.get(r.key);
    if (!found) throw new Fail(`${attrName}: ${r.key} wasn't imported.`, line);
    return found;
  };
  /** An id attribute that must point to an imported resource of one type. */
  const idRef = <T>(b: HclBody, attrName: string, types: string[], byRes: Map<string, T>, line: number): T => {
    const r = refTo(attr(b, attrName), types, attrName, line);
    const found = byRes.get(r.key);
    if (!found) throw new Fail(`${attrName}: ${r.key} wasn't imported.`, line);
    return found;
  };

  const ofType = (...types: string[]) => resources.filter((r) => types.includes(r.type));
  const each = (types: string | string[], fn: (r: Res) => void) => {
    for (const r of ofType(...[types].flat())) {
      try {
        if (r.body.attrs.has("count") || r.body.attrs.has("for_each")) throw new Fail("count and for_each aren't supported by the importer: write each resource out.", r.line);
        if (r.body.blocks.some((b) => b.type === "dynamic")) throw new Fail("dynamic blocks aren't supported by the importer: write each block out.", r.line);
        fn(r);
      } catch (e) {
        if (e instanceof Fail) errors.push({ line: e.line, message: `${r.key}: ${e.message}` });
        else throw e;
      }
    }
  };
  const nameOf = (r: Res) => str(r.body, "name", r.line);

  // ---- NSGs
  const PROTOCOLS: Record<string, NsgProtocol> = { tcp: "Tcp", udp: "Udp", icmp: "Icmp", "*": "*" };
  const nsgRule = (b: HclBody, line: number): NsgRule => {
    const name = str(b, "name", line, "rule name");
    const proto = PROTOCOLS[str(b, "protocol", line).toLowerCase()];
    if (!proto) throw new Fail(`rule ${name}: protocol must be Tcp, Udp, Icmp or * (other protocols aren't simulated).`, line);
    const direction = str(b, "direction", line);
    const access = str(b, "access", line);
    if (direction !== "Inbound" && direction !== "Outbound") throw new Fail(`rule ${name}: direction must be Inbound or Outbound.`, line);
    if (access !== "Allow" && access !== "Deny") throw new Fail(`rule ${name}: access must be Allow or Deny.`, line);
    if (b.attrs.has("source_application_security_group_ids") || b.attrs.has("destination_application_security_group_ids")) throw new Fail(`rule ${name}: application security groups aren't simulated yet.`, line);
    const pl = (single: string, multi: string) => {
      const many = strs(b, multi, line);
      return many.length ? many.join(",") : optStr(b, single, line);
    };
    const rule: NsgRule = {
      name, priority: num(b, "priority", line), direction, access, protocol: proto,
      source: pl("source_address_prefix", "source_address_prefixes") ?? "*",
      destination: pl("destination_address_prefix", "destination_address_prefixes") ?? "*",
      destinationPorts: pl("destination_port_range", "destination_port_ranges") ?? "*",
    };
    const sp = pl("source_port_range", "source_port_ranges");
    if (sp && sp !== "*") rule.sourcePorts = sp;
    return rule;
  };
  const nsgByKey = new Map<string, Nsg>();
  each("azurerm_network_security_group", (r) => {
    const name = nameOf(r);
    const nsg: Nsg = { id: `tf-nsg-${slug(name)}`, name, rules: blocks(r.body, "security_rule").map((b) => nsgRule(b.body, b.line)) };
    t.nsgs.push(nsg);
    nsgByKey.set(r.key, nsg);
  });
  each("azurerm_network_security_rule", (r) => {
    const nsg = nameRef(r.body, "network_security_group_name", "azurerm_network_security_group", nsgByKey, t.nsgs, "network security group", r.line);
    nsg.rules.push(nsgRule(r.body, r.line));
  });

  // ---- Route tables
  const HOPS: Record<string, NextHopType> = { virtualappliance: "VirtualAppliance", internet: "Internet", none: "None", vnetlocal: "VnetLocal", virtualnetworkgateway: "VirtualNetworkGateway" };
  const route = (b: HclBody, line: number): Route => {
    const name = str(b, "name", line, "route name");
    const hop = HOPS[str(b, "next_hop_type", line).toLowerCase()];
    if (!hop) throw new Fail(`route ${name}: next_hop_type must be VirtualAppliance, Internet, None, VnetLocal or VirtualNetworkGateway.`, line);
    const x: Route = { name, prefix: str(b, "address_prefix", line), nextHopType: hop };
    const ip = optStr(b, "next_hop_in_ip_address", line);
    if (ip) x.nextHopIp = ip;
    return x;
  };
  const rtByKey = new Map<string, RouteTable>();
  each("azurerm_route_table", (r) => {
    const name = nameOf(r);
    const rt: RouteTable = { id: `tf-rt-${slug(name)}`, name, routes: blocks(r.body, "route").map((b) => route(b.body, b.line)) };
    if (bool(r.body, "bgp_route_propagation_enabled") === false || bool(r.body, "disable_bgp_route_propagation") === true) rt.disableBgpRoutePropagation = true;
    t.routeTables.push(rt);
    rtByKey.set(r.key, rt);
  });
  each("azurerm_route", (r) => {
    const rt = nameRef(r.body, "route_table_name", "azurerm_route_table", rtByKey, t.routeTables, "route table", r.line);
    rt.routes.push(route(r.body, r.line));
  });

  // ---- VNets and subnets
  const PE_POLICIES: PrivateEndpointNetworkPolicies[] = ["Disabled", "Enabled", "NetworkSecurityGroupEnabled", "RouteTableEnabled"];
  const vnetByKey = new Map<string, VNet>();
  const subnetByKey = new Map<string, Subnet>();
  const subnetFrom = (vnet: VNet, b: HclBody, line: number): Subnet => {
    const name = str(b, "name", line, "subnet name");
    const prefixes = strs(b, "address_prefixes", line);
    if (prefixes.length !== 1) throw new Fail(`subnet ${name}: exactly one address prefix is simulated (found ${prefixes.length}).`, line);
    const s: Subnet = { id: `tf-snet-${slug(vnet.name)}-${slug(name)}`, name, prefix: prefixes[0] };
    if (bool(b, "default_outbound_access_enabled") !== false) s.defaultOutboundAccess = true;
    const pen = optStr(b, "private_endpoint_network_policies", line);
    if (pen) {
      const v = PE_POLICIES.find((x) => x.toLowerCase() === pen.toLowerCase());
      if (!v) throw new Fail(`subnet ${name}: private_endpoint_network_policies must be one of ${PE_POLICIES.join(", ")}.`, line);
      if (v !== "Disabled") s.privateEndpointNetworkPolicies = v;
    }
    // delegation { name, service_delegation { name, actions } } (azurerm_subnet docs).
    const dels = blocks(b, "delegation").map((d) => {
      const sd = blocks(d.body, "service_delegation")[0];
      if (!sd) throw new Fail(`subnet ${name}: a delegation block needs a service_delegation block.`, d.line);
      return str(sd.body, "name", sd.line, "service_delegation name");
    });
    if (dels.length) s.delegations = dels;
    return s;
  };
  each("azurerm_virtual_network", (r) => {
    const name = nameOf(r);
    const spaces = strs(r.body, "address_space", r.line);
    if (!spaces.length) throw new Fail("a virtual network needs address_space.", r.line);
    const v: VNet = { id: `tf-vnet-${slug(name)}`, name, addressSpaces: spaces, subnets: [] };
    const dns = strs(r.body, "dns_servers", r.line);
    if (dns.length) v.dnsServers = dns;
    for (const b of blocks(r.body, "subnet")) {
      const s = subnetFrom(v, b.body, b.line);
      if (b.body.attrs.has("security_group")) s.nsgId = idRef(b.body, "security_group", ["azurerm_network_security_group"], nsgByKey, b.line).id;
      if (b.body.attrs.has("route_table_id")) s.routeTableId = idRef(b.body, "route_table_id", ["azurerm_route_table"], rtByKey, b.line).id;
      v.subnets.push(s);
    }
    t.vnets.push(v);
    vnetByKey.set(r.key, v);
  });
  each("azurerm_subnet", (r) => {
    const vnet = nameRef(r.body, "virtual_network_name", "azurerm_virtual_network", vnetByKey, t.vnets, "virtual network", r.line);
    const s = subnetFrom(vnet, r.body, r.line);
    vnet.subnets.push(s);
    subnetByKey.set(r.key, s);
  });
  // Inline subnets can be referenced as azurerm_virtual_network.x.subnet[i].id: not supported, but say so.
  const subnetRef = (b: HclBody, attrName: string, line: number): Subnet => {
    const v = attr(b, attrName);
    if (v?.k === "ref" && v.path[0] === "azurerm_virtual_network") throw new Fail(`${attrName}: reference an azurerm_subnet resource (inline subnets can't be referenced by index here).`, v.line);
    return idRef(b, attrName, ["azurerm_subnet"], subnetByKey, line);
  };
  each("azurerm_subnet_network_security_group_association", (r) => {
    subnetRef(r.body, "subnet_id", r.line).nsgId = idRef(r.body, "network_security_group_id", ["azurerm_network_security_group"], nsgByKey, r.line).id;
  });
  each("azurerm_subnet_route_table_association", (r) => {
    subnetRef(r.body, "subnet_id", r.line).routeTableId = idRef(r.body, "route_table_id", ["azurerm_route_table"], rtByKey, r.line).id;
  });
  each("azurerm_virtual_network_peering", (r) => {
    const name = nameOf(r);
    const local = nameRef(r.body, "virtual_network_name", "azurerm_virtual_network", vnetByKey, t.vnets, "virtual network", r.line);
    const remote = idRef(r.body, "remote_virtual_network_id", ["azurerm_virtual_network"], vnetByKey, r.line);
    const p: PeeringLink = { id: `tf-peer-${slug(local.name)}-${slug(remote.name)}`, name, localVnetId: local.id, remoteVnetId: remote.id };
    if (bool(r.body, "allow_virtual_network_access") === false) p.allowVirtualNetworkAccess = false;
    if (bool(r.body, "allow_forwarded_traffic")) p.allowForwardedTraffic = true;
    if (bool(r.body, "allow_gateway_transit")) p.allowGatewayTransit = true;
    if (bool(r.body, "use_remote_gateways")) p.useRemoteGateways = true;
    t.peerings.push(p);
  });

  // ---- NICs and VMs
  type NicInfo = { name: string; subnetId: string; privateIp?: string; ipForwarding?: boolean; nicNsgId?: string; nicDnsServers?: string[] };
  const nicByKey = new Map<string, NicInfo>();
  each("azurerm_network_interface", (r) => {
    const name = nameOf(r);
    const cfgs = blocks(r.body, "ip_configuration");
    if (cfgs.length !== 1) throw new Fail(`exactly one ip_configuration is simulated (found ${cfgs.length}).`, r.line);
    const ip = cfgs[0].body;
    if (ip.attrs.has("public_ip_address_id")) notes.push(`${name}: public IP addresses on VMs aren't simulated, so it was left off.`);
    const nic: NicInfo = { name, subnetId: subnetRef(ip, "subnet_id", cfgs[0].line).id };
    if (str(ip, "private_ip_address_allocation", cfgs[0].line).toLowerCase() === "static") nic.privateIp = str(ip, "private_ip_address", cfgs[0].line);
    if (bool(r.body, "ip_forwarding_enabled") || bool(r.body, "enable_ip_forwarding")) nic.ipForwarding = true;
    const dns = strs(r.body, "dns_servers", r.line);
    if (dns.length) nic.nicDnsServers = dns;
    nicByKey.set(r.key, nic);
  });
  each("azurerm_network_interface_security_group_association", (r) => {
    idRef(r.body, "network_interface_id", ["azurerm_network_interface"], nicByKey, r.line).nicNsgId = idRef(r.body, "network_security_group_id", ["azurerm_network_security_group"], nsgByKey, r.line).id;
  });
  const usedNics = new Set<string>();
  const vmByNic = new Map<string, Vm>();
  each(["azurerm_linux_virtual_machine", "azurerm_windows_virtual_machine", "azurerm_virtual_machine"], (r) => {
    const name = nameOf(r);
    const ids = list(r.body, "network_interface_ids", r.line);
    if (ids.length !== 1) throw new Fail(`exactly one network interface is simulated (found ${ids.length}).`, r.line);
    const nicRes = refTo(ids[0], ["azurerm_network_interface"], "network_interface_ids", r.line);
    const nic = nicByKey.get(nicRes.key);
    if (!nic) throw new Fail(`its network interface ${nicRes.key} wasn't imported.`, r.line);
    if (usedNics.has(nicRes.key)) throw new Fail(`network interface ${nic.name} is already attached to another VM.`, r.line);
    usedNics.add(nicRes.key);
    const img = blocks(r.body, "source_image_reference")[0] ?? blocks(r.body, "storage_image_reference")[0];
    const publisher = img ? attr(img.body, "publisher") : undefined;
    const windows = r.type === "azurerm_windows_virtual_machine" || blocks(r.body, "os_profile_windows_config").length > 0 || (r.type === "azurerm_virtual_machine" && publisher?.k === "str" && /windows/i.test(publisher.v));
    const { name: _nicName, ...rest } = nic;
    const vm: Vm = { id: `tf-vm-${slug(name)}`, name, os: windows ? "Windows" : "Linux", ...rest };
    t.vms.push(vm);
    vmByNic.set(nicRes.key, vm);
  });
  for (const [key, nic] of nicByKey) if (!usedNics.has(key)) notes.push(`Network interface ${nic.name} isn't attached to a VM, so it wasn't imported.`);

  // ---- Firewall policies, rule collection groups, firewalls
  const policyByKey = new Map<string, FirewallPolicy>();
  each("azurerm_firewall_policy", (r) => {
    const name = nameOf(r);
    const p: FirewallPolicy = { id: `tf-afwp-${slug(name)}`, name, ruleCollectionGroups: [] };
    const sku = optStr(r.body, "sku", r.line);
    if (sku && sku !== "Standard") notes.push(`${name}: the ${sku} tier isn't simulated; imported as Standard.`);
    const dns = blocks(r.body, "dns")[0];
    if (dns) {
      const servers = strs(dns.body, "servers", dns.line);
      const proxy = bool(dns.body, "proxy_enabled");
      if (servers.length || proxy) p.dnsSettings = { ...(servers.length ? { servers } : {}), ...(proxy ? { enableProxy: true } : {}) };
    }
    t.firewallPolicies!.push(p);
    policyByKey.set(r.key, p);
  });
  const pick = <T extends string>(xs: string[], allowed: T[], what: string, line: number): T[] =>
    xs.map((x) => {
      const m = allowed.find((a) => a.toLowerCase() === x.toLowerCase());
      if (!m) throw new Fail(`${what}: ${x} isn't one of ${allowed.join(", ")}.`, line);
      return m;
    });
  const dnatPending: { rule: FirewallNatRule; pipKey: string; line: number }[] = [];
  each("azurerm_firewall_policy_rule_collection_group", (r) => {
    const policy = idRef(r.body, "firewall_policy_id", ["azurerm_firewall_policy"], policyByKey, r.line);
    const collections: FirewallRuleCollection[] = [];
    for (const c of r.body.blocks) {
      if (!["nat_rule_collection", "network_rule_collection", "application_rule_collection"].includes(c.type)) continue;
      const cname = str(c.body, "name", c.line, "rule collection name");
      const priority = num(c.body, "priority", c.line);
      const action = str(c.body, "action", c.line);
      const rules = blocks(c.body, "rule");
      if (c.type === "nat_rule_collection") {
        collections.push({ kind: "Dnat", name: cname, priority, rules: rules.map((x) => {
          const rn = str(x.body, "name", x.line, "rule name");
          const ports = strs(x.body, "destination_ports", x.line);
          if (ports.length !== 1) throw new Fail(`DNAT rule ${rn}: exactly one destination port is supported in a NAT rule.`, x.line);
          if (x.body.attrs.has("translated_fqdn")) throw new Fail(`DNAT rule ${rn}: translated_fqdn isn't simulated; use translated_address.`, x.line);
          const rule: FirewallNatRule = {
            name: rn, sourceAddresses: strs(x.body, "source_addresses", x.line), protocols: pick(strs(x.body, "protocols", x.line), ["Tcp", "Udp"], `${rn} protocols`, x.line),
            destinationAddress: "", destinationPort: Number(ports[0]), translatedAddress: str(x.body, "translated_address", x.line), translatedPort: num(x.body, "translated_port", x.line),
          };
          const dest = attr(x.body, "destination_address");
          if (dest?.k === "ref" && dest.path[0] === "azurerm_public_ip") dnatPending.push({ rule, pipKey: refTo(dest, ["azurerm_public_ip"], "destination_address", x.line).key, line: x.line });
          else rule.destinationAddress = str(x.body, "destination_address", x.line);
          return rule;
        }) });
        continue;
      }
      if (action !== "Allow" && action !== "Deny") throw new Fail(`${cname}: action must be Allow or Deny.`, c.line);
      if (c.type === "application_rule_collection") {
        collections.push({ kind: "Application", name: cname, priority, action, rules: rules.map((x): FirewallApplicationRule => {
          const rn = str(x.body, "name", x.line, "rule name");
          if (x.body.attrs.has("destination_fqdn_tags") || x.body.attrs.has("web_categories")) throw new Fail(`application rule ${rn}: FQDN tags and web categories aren't simulated.`, x.line);
          return {
            name: rn, sourceAddresses: strs(x.body, "source_addresses", x.line), targetFqdns: strs(x.body, "destination_fqdns", x.line),
            protocols: blocks(x.body, "protocols").map((pr) => {
              const type = str(pr.body, "type", pr.line);
              if (type !== "Http" && type !== "Https") throw new Fail(`${rn}: protocol type ${type} isn't simulated (Http or Https).`, pr.line);
              return { type, port: num(pr.body, "port", pr.line) };
            }),
          };
        }) });
      } else {
        collections.push({ kind: "Network", name: cname, priority, action, rules: rules.map((x): FirewallNetworkRule => {
          const rn = str(x.body, "name", x.line, "rule name");
          const rule: FirewallNetworkRule = {
            name: rn, protocols: pick<FwNetProtocol>(strs(x.body, "protocols", x.line), ["Tcp", "Udp", "Icmp", "Any"], `${rn} protocols`, x.line),
            sourceAddresses: strs(x.body, "source_addresses", x.line), destinationAddresses: strs(x.body, "destination_addresses", x.line), destinationPorts: strs(x.body, "destination_ports", x.line),
          };
          const fqdns = strs(x.body, "destination_fqdns", x.line);
          if (fqdns.length) rule.destinationFqdns = fqdns;
          return rule;
        }) });
      }
    }
    policy.ruleCollectionGroups.push({ name: nameOf(r), priority: num(r.body, "priority", r.line), collections });
  });
  const pipIp = new Map<string, string>();
  let nextPip = 10;
  each("azurerm_firewall", (r) => {
    const name = nameOf(r);
    const cfgs = blocks(r.body, "ip_configuration");
    if (cfgs.length !== 1) throw new Fail(`exactly one ip_configuration is simulated (found ${cfgs.length}).`, r.line);
    const sub = subnetRef(cfgs[0].body, "subnet_id", cfgs[0].line);
    const fw: Firewall = { id: `tf-afw-${slug(name)}`, name, subnetId: sub.id, publicIp: `203.0.113.${nextPip++}` };
    if (r.body.attrs.has("firewall_policy_id")) fw.policyId = idRef(r.body, "firewall_policy_id", ["azurerm_firewall_policy"], policyByKey, r.line).id;
    else notes.push(`Firewall ${name} has no firewall policy (classic rules aren't simulated), so it denies everything.`);
    const pipV = attr(cfgs[0].body, "public_ip_address_id");
    if (pipV) pipIp.set(refTo(pipV, ["azurerm_public_ip"], "public_ip_address_id", cfgs[0].line).key, fw.publicIp);
    t.firewalls!.push(fw);
  });
  if (t.firewalls!.length) notes.push(`Azure assigns public IPs at deployment, so the firewall(s) got simulated ones: ${t.firewalls!.map((f) => `${f.name} ${f.publicIp}`).join(", ")}.`);
  for (const d of dnatPending) {
    const ip = pipIp.get(d.pipKey);
    if (ip) d.rule.destinationAddress = ip;
    else errors.push({ line: d.line, message: `DNAT rule ${d.rule.name} points at ${d.pipKey}, which no firewall in this file uses.` });
  }

  // ---- Private DNS
  const zoneByKey = new Map<string, PrivateDnsZone>();
  each("azurerm_private_dns_zone", (r) => {
    const name = nameOf(r);
    const z: PrivateDnsZone = { id: `tf-pdz-${slug(name)}`, name, records: [], links: [] };
    t.privateDnsZones!.push(z);
    zoneByKey.set(r.key, z);
  });
  each(["azurerm_private_dns_a_record", "azurerm_private_dns_cname_record"], (r) => {
    const zone = nameRef(r.body, "zone_name", "azurerm_private_dns_zone", zoneByKey, t.privateDnsZones!, "private DNS zone", r.line);
    const a = r.type === "azurerm_private_dns_a_record";
    const rec: DnsRecordSet = { name: nameOf(r), type: a ? "A" : "CNAME", ttl: num(r.body, "ttl", r.line), values: a ? strs(r.body, "records", r.line) : [str(r.body, "record", r.line)] };
    zone.records.push(rec);
  });
  each("azurerm_private_dns_zone_virtual_network_link", (r) => {
    const zone = nameRef(r.body, "private_dns_zone_name", "azurerm_private_dns_zone", zoneByKey, t.privateDnsZones!, "private DNS zone", r.line);
    const vnet = idRef(r.body, "virtual_network_id", ["azurerm_virtual_network"], vnetByKey, r.line);
    const link: PrivateDnsZone["links"][number] = { name: nameOf(r), vnetId: vnet.id };
    if (bool(r.body, "registration_enabled")) link.registrationEnabled = true;
    const rp = optStr(r.body, "resolution_policy", r.line);
    if (rp && rp !== "Default" && rp !== "NxDomainRedirect") throw new Fail("resolution_policy must be Default or NxDomainRedirect.", r.line);
    if (rp === "NxDomainRedirect") link.resolutionPolicy = rp;
    zone.links.push(link);
  });

  // ---- Storage and private endpoints
  const stByKey = new Map<string, StorageAccount>();
  each("azurerm_storage_account", (r) => {
    const name = nameOf(r);
    const sa: StorageAccount = { id: `tf-st-${slug(name)}`, name };
    const pna = optStr(r.body, "public_network_access", r.line);
    if (bool(r.body, "public_network_access_enabled") === false || pna === "Disabled") sa.publicNetworkAccess = "Disabled";
    else if (pna && pna !== "Enabled") throw new Fail(`public_network_access ${pna} isn't simulated (Enabled or Disabled).`, r.line);
    t.storageAccounts!.push(sa);
    stByKey.set(r.key, sa);
  });
  each("azurerm_private_endpoint", (r) => {
    const name = nameOf(r);
    const sub = subnetRef(r.body, "subnet_id", r.line);
    const conns = blocks(r.body, "private_service_connection");
    if (conns.length !== 1) throw new Fail("exactly one private_service_connection is simulated.", r.line);
    const sa = idRef(conns[0].body, "private_connection_resource_id", ["azurerm_storage_account"], stByKey, conns[0].line);
    const sub2 = strs(conns[0].body, "subresource_names", conns[0].line);
    if (sub2.length !== 1 || sub2[0] !== "blob") throw new Fail('only the blob sub-resource is simulated (subresource_names = ["blob"]).', conns[0].line);
    const pe: PrivateEndpoint = { id: `tf-pe-${slug(name)}`, name, subnetId: sub.id, storageAccountId: sa.id, subresource: "blob" };
    const ipc = blocks(r.body, "ip_configuration")[0];
    const ip = ipc ? optStr(ipc.body, "private_ip_address", ipc.line) : undefined;
    if (ip) pe.privateIp = ip;
    const zg = blocks(r.body, "private_dns_zone_group")[0];
    if (zg) pe.privateDnsZoneIds = list(zg.body, "private_dns_zone_ids", zg.line).map((v) => {
      const z = zoneByKey.get(refTo(v, ["azurerm_private_dns_zone"], "private_dns_zone_ids", zg.line).key);
      if (!z) throw new Fail("its private DNS zone wasn't imported.", zg.line);
      return z.id;
    });
    t.privateEndpoints!.push(pe);
  });

  // ---- Load balancers (Standard, internal frontends). azurerm 4: azurerm_lb holds the frontends;
  // pools, probes and rules are their own resources; NICs join pools through
  // azurerm_network_interface_backend_address_pool_association. Probe interval defaults to 15 s
  // and request_path is required for Http/Https (azurerm lb_probe docs).
  const lbByKey = new Map<string, LoadBalancer>();
  each("azurerm_lb", (r) => {
    const name = nameOf(r);
    const sku = optStr(r.body, "sku", r.line);
    if (!sku || sku !== "Standard") notes.push(`${name}: ${sku ? `the ${sku} SKU` : "no sku (the provider default is Basic)"} isn't simulated (Basic was retired in September 2025); imported as Standard.`);
    const lb: LoadBalancer = { id: `tf-lb-${slug(name)}`, name, frontends: [], backendPools: [], probes: [], rules: [] };
    for (const f of blocks(r.body, "frontend_ip_configuration")) {
      const fname = str(f.body, "name", f.line, "frontend name");
      const pipV = attr(f.body, "public_ip_address_id");
      if (pipV) {
        const pipKey = refTo(pipV, ["azurerm_public_ip"], "public_ip_address_id", f.line).key;
        const used = usedPublicIps(t);
        lb.frontends.forEach((x) => x.publicIp && used.add(x.publicIp));
        lb.frontends.push({ name: fname, publicIp: nextPublicIp(used) });
        pipIp.set(pipKey, lb.frontends[lb.frontends.length - 1].publicIp!);
        continue;
      }
      const fe: LoadBalancer["frontends"][number] = { name: fname, subnetId: subnetRef(f.body, "subnet_id", f.line).id };
      if ((optStr(f.body, "private_ip_address_allocation", f.line) ?? "Dynamic").toLowerCase() === "static") fe.privateIp = str(f.body, "private_ip_address", f.line);
      lb.frontends.push(fe);
    }
    t.loadBalancers!.push(lb);
    const pubs = lb.frontends.filter((x) => x.publicIp);
    if (pubs.length) notes.push(`Azure assigns public IPs at deployment, so ${name}'s public frontend(s) got simulated ones: ${pubs.map((x) => `${x.name} ${x.publicIp}`).join(", ")}.`);
    lbByKey.set(r.key, lb);
  });
  const poolByKey = new Map<string, LbBackendPool>();
  const lbOf = (b: HclBody, line: number) => idRef(b, "loadbalancer_id", ["azurerm_lb"], lbByKey, line);
  each("azurerm_lb_backend_address_pool", (r) => {
    const pool: LbBackendPool = { name: nameOf(r), vmIds: [] };
    lbOf(r.body, r.line).backendPools.push(pool);
    poolByKey.set(r.key, pool);
  });
  const probeByKey = new Map<string, string>();
  each("azurerm_lb_probe", (r) => {
    const name = nameOf(r);
    const proto = optStr(r.body, "protocol", r.line) ?? "Tcp";
    const protocol = (["Tcp", "Http", "Https"] as LbProbeProtocol[]).find((x) => x.toLowerCase() === proto.toLowerCase());
    if (!protocol) throw new Fail(`protocol must be Tcp, Http or Https.`, r.line);
    const probe: LoadBalancer["probes"][number] = { name, protocol, port: num(r.body, "port", r.line) };
    const path = optStr(r.body, "request_path", r.line);
    if (protocol !== "Tcp") probe.requestPath = path ?? (() => { throw new Fail("request_path is required for an Http or Https probe.", r.line); })();
    lbOf(r.body, r.line).probes.push(probe);
    probeByKey.set(r.key, name);
  });
  each("azurerm_lb_rule", (r) => {
    const name = nameOf(r);
    const lb = lbOf(r.body, r.line);
    const proto = str(r.body, "protocol", r.line);
    const protocol = (["Tcp", "Udp", "All"] as const).find((x) => x.toLowerCase() === proto.toLowerCase());
    if (!protocol) throw new Fail("protocol must be Tcp, Udp or All.", r.line);
    const fe = str(r.body, "frontend_ip_configuration_name", r.line);
    if (!lb.frontends.some((f) => f.name === fe)) throw new Fail(`frontend_ip_configuration_name: ${lb.name} has no frontend called ${fe}.`, r.line);
    const pools = list(r.body, "backend_address_pool_ids", r.line);
    if (pools.length !== 1) throw new Fail(`exactly one backend pool is simulated per rule (found ${pools.length}).`, r.line);
    const pool = poolByKey.get(refTo(pools[0], ["azurerm_lb_backend_address_pool"], "backend_address_pool_ids", r.line).key);
    if (!pool || !lb.backendPools.includes(pool)) throw new Fail("backend_address_pool_ids: the pool isn't on this load balancer.", r.line);
    if (!r.body.attrs.has("probe_id")) throw new Fail("probe_id: a health probe is required in the simulator.", r.line);
    const probe = idRef(r.body, "probe_id", ["azurerm_lb_probe"], probeByKey, r.line);
    if (!lb.probes.some((p) => p.name === probe)) throw new Fail("probe_id: the probe isn't on this load balancer.", r.line);
    if (bool(r.body, "floating_ip_enabled") || bool(r.body, "enable_floating_ip")) notes.push(`${lb.name}/${name}: floating IP isn't simulated yet, so it was left off.`);
    lb.rules.push({ name, protocol, frontend: fe, backendPool: pool.name, probe, frontendPort: num(r.body, "frontend_port", r.line), backendPort: num(r.body, "backend_port", r.line), ...(bool(r.body, "disable_outbound_snat") ? { disableOutboundSnat: true } : {}) });
  });
  // azurerm_lb_outbound_rule (provider defaults: allocated_outbound_ports 1024, idle_timeout_in_minutes 4,
  // tcp_reset_enabled false; enable_tcp_reset is the deprecated 4.x name).
  each("azurerm_lb_outbound_rule", (r) => {
    const name = nameOf(r);
    const lb = lbOf(r.body, r.line);
    const proto = str(r.body, "protocol", r.line);
    const protocol = (["Tcp", "Udp", "All"] as const).find((x) => x.toLowerCase() === proto.toLowerCase());
    if (!protocol) throw new Fail("protocol must be Tcp, Udp or All.", r.line);
    const frontends = blocks(r.body, "frontend_ip_configuration").map((f) => {
      const fe = str(f.body, "name", f.line, "frontend name");
      if (!lb.frontends.some((x) => x.name === fe)) throw new Fail(`frontend_ip_configuration: ${lb.name} has no frontend called ${fe}.`, f.line);
      return fe;
    });
    const pool = idRef(r.body, "backend_address_pool_id", ["azurerm_lb_backend_address_pool"], poolByKey, r.line);
    if (!lb.backendPools.includes(pool)) throw new Fail("backend_address_pool_id: the pool isn't on this load balancer.", r.line);
    const ports = r.body.attrs.has("allocated_outbound_ports") ? num(r.body, "allocated_outbound_ports", r.line) : 1024;
    const idle = r.body.attrs.has("idle_timeout_in_minutes") ? num(r.body, "idle_timeout_in_minutes", r.line) : 4;
    (lb.outboundRules ??= []).push({
      name, protocol, frontends, backendPool: pool.name,
      ...(ports ? { allocatedOutboundPorts: ports } : {}),
      ...(idle !== 4 ? { idleTimeoutMinutes: idle } : {}),
      ...(bool(r.body, "tcp_reset_enabled") || bool(r.body, "enable_tcp_reset") ? { enableTcpReset: true } : {}),
    });
  });
  each("azurerm_network_interface_backend_address_pool_association", (r) => {
    const nicRes = refTo(attr(r.body, "network_interface_id"), ["azurerm_network_interface"], "network_interface_id", r.line);
    const vm = vmByNic.get(nicRes.key);
    if (!vm) throw new Fail(`network_interface_id: ${nicRes.key} isn't attached to an imported VM.`, r.line);
    const pool = idRef(r.body, "backend_address_pool_id", ["azurerm_lb_backend_address_pool"], poolByKey, r.line);
    if (!pool.vmIds.includes(vm.id)) pool.vmIds.push(vm.id);
  });
  // azurerm_lb_nat_rule (provider docs: frontend_port for one VM, joined by azurerm_network_interface_nat_rule_association;
  // frontend_port_start/end + backend_address_pool_id for a pool rule; idle_timeout_in_minutes defaults to 4;
  // enable_floating_ip / enable_tcp_reset are the deprecated 4.x names).
  const natByKey = new Map<string, { lb: LoadBalancer; rule: LbInboundNatRule }>();
  each("azurerm_lb_nat_rule", (r) => {
    const name = nameOf(r);
    const lb = lbOf(r.body, r.line);
    const proto = str(r.body, "protocol", r.line);
    const protocol = (["Tcp", "Udp"] as const).find((x) => x.toLowerCase() === proto.toLowerCase());
    if (!protocol) throw new Fail("protocol must be Tcp or Udp in the simulator.", r.line);
    const fe = str(r.body, "frontend_ip_configuration_name", r.line);
    if (!lb.frontends.some((f) => f.name === fe)) throw new Fail(`frontend_ip_configuration_name: ${lb.name} has no frontend called ${fe}.`, r.line);
    if (bool(r.body, "floating_ip_enabled") || bool(r.body, "enable_floating_ip")) notes.push(`${lb.name}/${name}: floating IP isn't simulated yet, so it was left off.`);
    const idle = r.body.attrs.has("idle_timeout_in_minutes") ? num(r.body, "idle_timeout_in_minutes", r.line) : 4;
    const rule: LbInboundNatRule = { name, protocol, frontend: fe, backendPort: num(r.body, "backend_port", r.line),
      ...(idle !== 4 ? { idleTimeoutMinutes: idle } : {}),
      ...(bool(r.body, "tcp_reset_enabled") || bool(r.body, "enable_tcp_reset") ? { enableTcpReset: true } : {}) };
    if (r.body.attrs.has("backend_address_pool_id")) {
      const pool = idRef(r.body, "backend_address_pool_id", ["azurerm_lb_backend_address_pool"], poolByKey, r.line);
      if (!lb.backendPools.includes(pool)) throw new Fail("backend_address_pool_id: the pool isn't on this load balancer.", r.line);
      rule.backendPool = pool.name;
      rule.frontendPortRangeStart = num(r.body, "frontend_port_start", r.line);
      rule.frontendPortRangeEnd = num(r.body, "frontend_port_end", r.line);
    } else rule.frontendPort = num(r.body, "frontend_port", r.line);
    (lb.inboundNatRules ??= []).push(rule);
    natByKey.set(r.key, { lb, rule });
  });
  each("azurerm_network_interface_nat_rule_association", (r) => {
    const nicRes = refTo(attr(r.body, "network_interface_id"), ["azurerm_network_interface"], "network_interface_id", r.line);
    const vm = vmByNic.get(nicRes.key);
    if (!vm) throw new Fail(`network_interface_id: ${nicRes.key} isn't attached to an imported VM.`, r.line);
    const { lb, rule } = idRef(r.body, "nat_rule_id", ["azurerm_lb_nat_rule"], natByKey, r.line);
    if (rule.backendPool) throw new Fail(`nat_rule_id: ${lb.name}/${rule.name} targets a backend pool, so a network interface can't be associated with it.`, r.line);
    if (rule.vmId && rule.vmId !== vm.id) throw new Fail(`nat_rule_id: ${lb.name}/${rule.name} is already associated with another network interface.`, r.line);
    rule.vmId = vm.id;
  });
  for (const { lb, rule } of natByKey.values()) {
    if (rule.backendPool || rule.vmId) continue;
    notes.push(`${lb.name}: no network interface is associated with inbound NAT rule ${rule.name}, so it was left off.`);
    lb.inboundNatRules = (lb.inboundNatRules ?? []).filter((n) => n !== rule);
    if (!lb.inboundNatRules.length) delete lb.inboundNatRules;
  }
  const lbExtras = ofType("azurerm_lb_nat_pool", "azurerm_lb_backend_address_pool_address").length;
  if (lbExtras) notes.push(`${lbExtras} load balancer NAT pool or IP-based pool address resource(s) skipped: not simulated.`);

  // ---- WAF policies (azurerm_web_application_firewall_policy). Defaults from the azurerm docs
  // (website/docs/r/web_application_firewall_policy.html.markdown): policy_settings enabled = true and
  // mode = "Prevention"; managed_rule_set type = "OWASP"; a rule_group_override rule's enabled defaults to
  // false (so listing a rule disables it); custom_rules enabled defaults to true.
  const wafByKey = new Map<string, WafPolicy>();
  const oneOf = <T extends string>(v: string, allowed: readonly T[], what: string, line: number): T => {
    const m = allowed.find((x) => x.toLowerCase() === v.toLowerCase());
    if (!m) throw new Fail(`${what}: ${v} isn't simulated (${allowed.join(", ")}).`, line);
    return m;
  };
  each("azurerm_web_application_firewall_policy", (r) => {
    const name = nameOf(r);
    const ps = blocks(r.body, "policy_settings")[0];
    const pol: WafPolicy = { id: `tf-waf-${slug(name)}`, name, mode: "Prevention", ruleSet: "DRS 2.2", customRules: [] };
    if (ps) {
      const mode = optStr(ps.body, "mode", ps.line);
      if (mode) pol.mode = oneOf(mode, ["Detection", "Prevention"] as const, `${name} mode`, ps.line);
      if (bool(ps.body, "enabled") === false) pol.state = "Disabled";
    }
    const mr = blocks(r.body, "managed_rules")[0];
    if (!mr) throw new Fail("a managed_rules block is required.", r.line);
    let found = false;
    for (const set of blocks(mr.body, "managed_rule_set")) {
      const type = optStr(set.body, "type", set.line) ?? "OWASP";
      const version = str(set.body, "version", set.line);
      const rs = ruleSetFromArm(type, version);
      if (!rs || found) { notes.push(`${name}: rule set ${type} ${version} isn't simulated, so it was left off.`); continue; }
      found = true;
      pol.ruleSet = rs;
      const disabled: string[] = [];
      for (const g of blocks(set.body, "rule_group_override")) {
        disabled.push(...strs(g.body, "disabled_rules", g.line));
        for (const x of blocks(g.body, "rule")) {
          const id = str(x.body, "id", x.line, "rule id");
          if (bool(x.body, "enabled") !== true) disabled.push(id);
          const action = optStr(x.body, "action", x.line);
          if (action && action !== "AnomalyScoring" && bool(x.body, "enabled") === true) notes.push(`${name}: rule ${id}'s ${action} action override isn't simulated; it scores like the other rules.`);
        }
      }
      if (disabled.includes(WAF_MANDATORY_RULE)) throw new Fail(`rule ${WAF_MANDATORY_RULE} is a mandatory rule and can't be disabled.`, set.line);
      if (disabled.length) pol.disabledRules = disabled;
    }
    if (!found) throw new Fail("it needs a managed_rule_set the simulator knows (Microsoft_DefaultRuleSet 2.2 or 2.1, or OWASP 3.2).", mr.line);
    const exclusions: WafExclusion[] = [];
    for (const e of blocks(mr.body, "exclusion")) {
      const variable = str(e.body, "match_variable", e.line);
      const v = WAF_EXCLUSION_VARIABLES.find((x) => x.toLowerCase() === variable.toLowerCase());
      if (!v) { notes.push(`${name}: ${variable} exclusions aren't simulated (only ${WAF_EXCLUSION_VARIABLES.join(", ")}), so it was left off.`); continue; }
      exclusions.push({ variable: v, operator: oneOf(str(e.body, "selector_match_operator", e.line), WAF_EXCLUSION_OPERATORS, `${name} exclusion selector_match_operator`, e.line), selector: optStr(e.body, "selector", e.line) ?? "" });
      if (blocks(e.body, "excluded_rule_set").length) notes.push(`${name}: exclusions scoped to rule groups or rules aren't simulated; the ${v} exclusion applies to every managed rule.`);
    }
    if (exclusions.length) pol.exclusions = exclusions;
    for (const c of blocks(r.body, "custom_rules")) {
      const rname = str(c.body, "name", c.line, "custom rule name");
      const ruleType = str(c.body, "rule_type", c.line);
      if (ruleType !== "MatchRule") throw new Fail(`custom rule ${rname}: ${ruleType} rules aren't simulated yet (MatchRule only).`, c.line);
      const rule: WafCustomRule = { name: rname, priority: num(c.body, "priority", c.line), action: oneOf(str(c.body, "action", c.line), WAF_ACTIONS, `custom rule ${rname} action`, c.line), conditions: [] };
      if (bool(c.body, "enabled") === false) rule.enabled = false;
      for (const m of blocks(c.body, "match_conditions")) {
        const vars = blocks(m.body, "match_variables");
        if (vars.length !== 1) throw new Fail(`custom rule ${rname}: each match_conditions block needs exactly one match_variables block in the simulator (add a condition per variable).`, m.line);
        const cond: WafMatchCondition = {
          variable: oneOf(str(vars[0].body, "variable_name", vars[0].line), WAF_VARIABLES, `custom rule ${rname} variable_name`, vars[0].line),
          operator: oneOf(str(m.body, "operator", m.line), WAF_OPERATORS, `custom rule ${rname} operator`, m.line),
          values: strs(m.body, "match_values", m.line),
        };
        const sel = optStr(vars[0].body, "selector", vars[0].line);
        if (sel) cond.selector = sel;
        if (bool(m.body, "negation_condition")) cond.negate = true;
        const tr = strs(m.body, "transforms", m.line).map((x) => oneOf(x, WAF_TRANSFORMS, `custom rule ${rname} transforms`, m.line));
        if (tr.length) cond.transforms = tr;
        rule.conditions.push(cond);
      }
      if (c.body.attrs.has("rate_limit_threshold")) notes.push(`${name}/${rname}: rate limiting isn't simulated, so it was left off.`);
      pol.customRules.push(rule);
    }
    (t.wafPolicies ??= []).push(pol);
    wafByKey.set(r.key, pol);
  });
  const wafRef = (b: HclBody, line: number) => {
    const res = refTo(attr(b, "firewall_policy_id"), ["azurerm_web_application_firewall_policy"], "firewall_policy_id", line);
    const pol = wafByKey.get(res.key);
    if (!pol) throw new Fail(`firewall_policy_id: ${res.key} wasn't imported.`, line);
    return pol.id;
  };

  // ---- Application gateways (azurerm 4: azurerm_application_gateway with nested blocks; children are
  // referenced by name. NICs join pools with
  // azurerm_network_interface_application_gateway_backend_address_pool_association, whose
  // backend_address_pool_id is the pool's ARM id: "${azurerm_application_gateway.x.id}/backendAddressPools/<name>",
  // or tolist/one(azurerm_application_gateway.x.backend_address_pool)[0].id for a single pool.)
  const agwByKey = new Map<string, AppGateway>();
  const agwProto = (b: HclBody, name: string, line: number, what: string): AgwProtocol => {
    const p = str(b, name, line, what);
    const m = (["Http", "Https"] as AgwProtocol[]).find((x) => x.toLowerCase() === p.toLowerCase());
    if (!m) throw new Fail(`${what}: ${p} isn't simulated (Http or Https).`, line);
    return m;
  };
  const byName = (names: string[], n: string, what: string, line: number) => {
    const f = names.find((x) => x.toLowerCase() === n.toLowerCase());
    if (!f) throw new Fail(`${what}: there's no ${n} on this application gateway.`, line);
    return f;
  };
  each("azurerm_application_gateway", (r) => {
    const name = nameOf(r);
    const sku = blocks(r.body, "sku")[0];
    if (!sku) throw new Fail("a sku block is required.", r.line);
    const skuName = str(sku.body, "name", sku.line, "sku name");
    if (skuName !== "Standard_v2" && skuName !== "WAF_v2") notes.push(`${name}: the ${skuName} SKU isn't simulated yet; imported as Standard_v2.`);
    const gics = blocks(r.body, "gateway_ip_configuration");
    if (gics.length !== 1) throw new Fail(`exactly one gateway_ip_configuration (its subnet) is needed (found ${gics.length}).`, r.line);
    const gw: AppGateway = { id: `tf-agw-${slug(name)}`, name, sku: skuName === "WAF_v2" ? "WAF_v2" : "Standard_v2", subnetId: subnetRef(gics[0].body, "subnet_id", gics[0].line).id, listeners: [], backendPools: [], backendSettings: [], probes: [], rules: [] };
    if (r.body.attrs.has("firewall_policy_id")) gw.wafPolicyId = wafRef(r.body, r.line);
    if (sku.body.attrs.has("capacity")) gw.instances = num(sku.body, "capacity", sku.line);
    const auto = blocks(r.body, "autoscale_configuration")[0];
    if (auto) {
      if (!sku.body.attrs.has("capacity") && auto.body.attrs.has("min_capacity")) gw.instances = Math.max(1, num(auto.body, "min_capacity", auto.line));
      notes.push(`${name}: autoscaling isn't simulated, so it runs ${gw.instances ?? 2} fixed instance(s).`);
    }
    const fe = new Map<string, "Public" | "Private">();
    for (const f of blocks(r.body, "frontend_ip_configuration")) {
      const fname = str(f.body, "name", f.line, "frontend name");
      if (f.body.attrs.has("public_ip_address_id")) {
        const pipKey = refTo(attr(f.body, "public_ip_address_id"), ["azurerm_public_ip"], "public_ip_address_id", f.line).key;
        if (gw.publicIp) throw new Fail(`frontend ${fname}: an application gateway has one public frontend IP.`, f.line);
        gw.publicIp = nextPublicIp(usedPublicIps(t), 60);
        pipIp.set(pipKey, gw.publicIp);
        fe.set(fname, "Public");
        continue;
      }
      if ((optStr(f.body, "private_ip_address_allocation", f.line) ?? "Dynamic").toLowerCase() !== "static") throw new Fail(`frontend ${fname}: a private frontend needs private_ip_address_allocation = "Static" and a private_ip_address in the simulator.`, f.line);
      if (gw.privateIp) throw new Fail(`frontend ${fname}: an application gateway has one private frontend IP.`, f.line);
      if (f.body.attrs.has("subnet_id") && subnetRef(f.body, "subnet_id", f.line).id !== gw.subnetId) throw new Fail(`frontend ${fname}: the private frontend IP must be in the gateway's own subnet.`, f.line);
      gw.privateIp = str(f.body, "private_ip_address", f.line);
      fe.set(fname, "Private");
    }
    const ports = new Map<string, number>();
    for (const p of blocks(r.body, "frontend_port")) ports.set(str(p.body, "name", p.line, "frontend port name"), num(p.body, "port", p.line));
    for (const p of blocks(r.body, "backend_address_pool")) {
      if (strs(p.body, "fqdns", p.line).length) throw new Fail("backend_address_pool: FQDN targets aren't simulated yet (use ip_addresses or VM network interfaces).", p.line);
      const addresses = strs(p.body, "ip_addresses", p.line);
      gw.backendPools.push({ name: str(p.body, "name", p.line, "backend pool name"), ...(addresses.length ? { addresses } : {}) });
    }
    for (const p of blocks(r.body, "probe")) {
      const pname = str(p.body, "name", p.line, "probe name");
      const probe: AppGateway["probes"][number] = { name: pname, protocol: agwProto(p.body, "protocol", p.line, `probe ${pname} protocol`), path: str(p.body, "path", p.line) };
      if (p.body.attrs.has("port")) probe.port = num(p.body, "port", p.line);
      gw.probes.push(probe);
    }
    for (const s of blocks(r.body, "backend_http_settings")) {
      const sname = str(s.body, "name", s.line, "backend settings name");
      const set: AppGateway["backendSettings"][number] = { name: sname, protocol: agwProto(s.body, "protocol", s.line, `backend settings ${sname} protocol`), port: num(s.body, "port", s.line) };
      const probe = optStr(s.body, "probe_name", s.line);
      if (probe) set.probe = byName(gw.probes.map((x) => x.name), probe, `backend settings ${sname} probe_name`, s.line);
      gw.backendSettings.push(set);
    }
    let cert = blocks(r.body, "ssl_certificate").length > 0;
    for (const l of blocks(r.body, "http_listener")) {
      const lname = str(l.body, "name", l.line, "listener name");
      const feName = byName([...fe.keys()], str(l.body, "frontend_ip_configuration_name", l.line), `listener ${lname} frontend_ip_configuration_name`, l.line);
      const portName = byName([...ports.keys()], str(l.body, "frontend_port_name", l.line), `listener ${lname} frontend_port_name`, l.line);
      const listener: AppGateway["listeners"][number] = { name: lname, frontend: fe.get(feName)!, protocol: agwProto(l.body, "protocol", l.line, `listener ${lname} protocol`), port: ports.get(portName)! };
      const hosts = strs(l.body, "host_names", l.line);
      const host = optStr(l.body, "host_name", l.line);
      if (hosts.length || host) listener.hostNames = hosts.length ? hosts : [host!];
      if (l.body.attrs.has("ssl_certificate_name")) cert = true;
      if (l.body.attrs.has("firewall_policy_id")) listener.wafPolicyId = wafRef(l.body, l.line);
      gw.listeners.push(listener);
    }
    if (cert) notes.push(`${name}: certificates aren't simulated; Https listeners accept connections without one.`);
    for (const x of blocks(r.body, "request_routing_rule")) {
      const rname = str(x.body, "name", x.line, "rule name");
      const type = str(x.body, "rule_type", x.line);
      if (type !== "Basic") throw new Fail(`rule ${rname}: ${type} rules aren't simulated yet (Basic only).`, x.line);
      if (x.body.attrs.has("redirect_configuration_name")) throw new Fail(`rule ${rname}: redirects aren't simulated yet.`, x.line);
      if (!x.body.attrs.has("priority")) throw new Fail(`rule ${rname}: a priority (1-20000) is required in the simulator.`, x.line);
      gw.rules.push({
        name: rname, priority: num(x.body, "priority", x.line),
        listener: byName(gw.listeners.map((y) => y.name), str(x.body, "http_listener_name", x.line), `rule ${rname} http_listener_name`, x.line),
        backendPool: byName(gw.backendPools.map((y) => y.name), str(x.body, "backend_address_pool_name", x.line), `rule ${rname} backend_address_pool_name`, x.line),
        backendSettings: byName(gw.backendSettings.map((y) => y.name), str(x.body, "backend_http_settings_name", x.line), `rule ${rname} backend_http_settings_name`, x.line),
      });
      if (x.body.attrs.has("rewrite_rule_set_name")) notes.push(`${name}/${rname}: rewrite rules aren't simulated yet, so they were left off.`);
    }
    const extras = ["url_path_map", "redirect_configuration", "rewrite_rule_set", "waf_configuration"].filter((k) => blocks(r.body, k).length);
    if (extras.length) notes.push(`${name}: ${extras.join(", ")} aren't simulated yet, so they were left off.`);
    t.appGateways!.push(gw);
    agwByKey.set(r.key, gw);
    if (gw.publicIp) notes.push(`Azure assigns public IPs at deployment, so ${name}'s public frontend got a simulated one: ${gw.publicIp}.`);
  });
  /** A pool id: "${azurerm_application_gateway.x.id}/backendAddressPools/<name>", or one()/tolist() of the pools. */
  const agwPoolRef = (b: HclBody, line: number): { gw: AppGateway; pool: string } => {
    const v = b.attrs.get("backend_address_pool_id");
    const raw = v?.k === "str" ? v.v : v?.k === "expr" ? v.text : v?.k === "ref" || v?.k === "call" ? show(v) : "";
    const m = /azurerm_application_gateway\.([A-Za-z0-9_-]+)\.id\s*\}\/backendAddressPools\/([^"/\s]+)$/.exec(raw) ?? /azurerm_application_gateway\.([A-Za-z0-9_-]+)\.backend_address_pool\b/.exec(raw);
    if (!m) throw new Fail(`backend_address_pool_id should be "\${azurerm_application_gateway.<name>.id}/backendAddressPools/<pool>"${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
    const gw = agwByKey.get(`azurerm_application_gateway.${m[1]}`);
    if (!gw) throw new Fail(`backend_address_pool_id: azurerm_application_gateway.${m[1]} wasn't imported.`, line);
    if (!m[2]) {
      if (gw.backendPools.length !== 1) throw new Fail(`backend_address_pool_id: ${gw.name} has ${gw.backendPools.length} pools; name one with "\${azurerm_application_gateway.${m[1]}.id}/backendAddressPools/<pool>".`, line);
      return { gw, pool: gw.backendPools[0].name };
    }
    return { gw, pool: byName(gw.backendPools.map((p) => p.name), m[2], "backend_address_pool_id", line) };
  };
  each("azurerm_network_interface_application_gateway_backend_address_pool_association", (r) => {
    const nicRes = refTo(attr(r.body, "network_interface_id"), ["azurerm_network_interface"], "network_interface_id", r.line);
    const vm = vmByNic.get(nicRes.key);
    if (!vm) throw new Fail(`network_interface_id: ${nicRes.key} isn't attached to an imported VM.`, r.line);
    const { gw, pool } = agwPoolRef(r.body, r.line);
    const p = gw.backendPools.find((x) => x.name === pool)!;
    p.vmIds = [...new Set([...(p.vmIds ?? []), vm.id])];
  });

  // ---- NAT gateways (azurerm 4: azurerm_nat_gateway, sku_name defaults to Standard and
  // idle_timeout_in_minutes to 4; public IPs and subnets join through association resources).
  const ngByKey = new Map<string, NatGateway>();
  each("azurerm_nat_gateway", (r) => {
    const name = nameOf(r);
    const sku = optStr(r.body, "sku_name", r.line);
    if (sku && sku !== "Standard") notes.push(`${name}: the ${sku} SKU isn't simulated; imported as Standard.`);
    const ng: NatGateway = { id: `tf-ng-${slug(name)}`, name, publicIps: [] };
    if (r.body.attrs.has("idle_timeout_in_minutes")) ng.idleTimeoutMinutes = num(r.body, "idle_timeout_in_minutes", r.line);
    t.natGateways!.push(ng);
    ngByKey.set(r.key, ng);
  });
  each("azurerm_nat_gateway_public_ip_association", (r) => {
    const ng = idRef(r.body, "nat_gateway_id", ["azurerm_nat_gateway"], ngByKey, r.line);
    refTo(attr(r.body, "public_ip_address_id"), ["azurerm_public_ip"], "public_ip_address_id", r.line);
    const used = usedPublicIps(t);
    ng.publicIps.push(nextNatPublicIp(used));
  });
  each("azurerm_subnet_nat_gateway_association", (r) => {
    subnetRef(r.body, "subnet_id", r.line).natGatewayId = idRef(r.body, "nat_gateway_id", ["azurerm_nat_gateway"], ngByKey, r.line).id;
  });
  for (const ng of t.natGateways!) if (ng.publicIps.length) notes.push(`Azure assigns public IPs at deployment, so ${ng.name} got simulated ones: ${ng.publicIps.join(", ")}.`);
  const prefixes = ofType("azurerm_nat_gateway_public_ip_prefix_association").length;
  if (prefixes) notes.push(`${prefixes} NAT gateway public IP prefix association(s) skipped: prefixes aren't simulated (add public IPs instead).`);

  // ---- DNS Private Resolver (azurerm 4 docs: private_ip_allocation_method defaults to Dynamic,
  // forwarding rule enabled defaults to true, target_dns_servers port defaults to 53).
  const resolverByKey = new Map<string, DnsResolver>();
  const outByKey = new Map<string, ResolverOutboundEndpoint>();
  const resolvers: DnsResolver[] = [];
  each("azurerm_private_dns_resolver", (r) => {
    const name = nameOf(r);
    const x: DnsResolver = { id: `tf-dnspr-${slug(name)}`, name, vnetId: idRef(r.body, "virtual_network_id", ["azurerm_virtual_network"], vnetByKey, r.line).id, inboundEndpoints: [], outboundEndpoints: [] };
    resolvers.push(x);
    resolverByKey.set(r.key, x);
  });
  each("azurerm_private_dns_resolver_inbound_endpoint", (r) => {
    const name = nameOf(r);
    const res = idRef(r.body, "private_dns_resolver_id", ["azurerm_private_dns_resolver"], resolverByKey, r.line);
    const cfgs = blocks(r.body, "ip_configurations");
    if (cfgs.length !== 1) throw new Fail(`inbound endpoint ${name}: exactly one ip_configurations block is supported.`, r.line);
    const c = cfgs[0].body;
    const ep: DnsResolver["inboundEndpoints"][number] = { id: `tf-dnsprin-${slug(res.name)}-${slug(name)}`, name, subnetId: subnetRef(c, "subnet_id", cfgs[0].line).id };
    const method = optStr(c, "private_ip_allocation_method", cfgs[0].line) ?? "Dynamic";
    if (method !== "Dynamic" && method !== "Static") throw new Fail(`inbound endpoint ${name}: private_ip_allocation_method must be Dynamic or Static.`, cfgs[0].line);
    if (method === "Static") ep.privateIp = str(c, "private_ip_address", cfgs[0].line);
    res.inboundEndpoints.push(ep);
  });
  each("azurerm_private_dns_resolver_outbound_endpoint", (r) => {
    const name = nameOf(r);
    const res = idRef(r.body, "private_dns_resolver_id", ["azurerm_private_dns_resolver"], resolverByKey, r.line);
    const ep: ResolverOutboundEndpoint = { id: `tf-dnsprout-${slug(res.name)}-${slug(name)}`, name, subnetId: subnetRef(r.body, "subnet_id", r.line).id };
    res.outboundEndpoints.push(ep);
    outByKey.set(r.key, ep);
  });
  const rulesetByKey = new Map<string, DnsForwardingRuleset>();
  const rulesets: DnsForwardingRuleset[] = [];
  each("azurerm_private_dns_resolver_dns_forwarding_ruleset", (r) => {
    const name = nameOf(r);
    const rs: DnsForwardingRuleset = { id: `tf-dnsfrs-${slug(name)}`, name, outboundEndpointIds: [], rules: [], vnetLinks: [] };
    for (const v of list(r.body, "private_dns_resolver_outbound_endpoint_ids", r.line)) {
      const target = refTo(v, ["azurerm_private_dns_resolver_outbound_endpoint"], "private_dns_resolver_outbound_endpoint_ids", r.line);
      const ep = outByKey.get(target.key);
      if (!ep) throw new Fail(`private_dns_resolver_outbound_endpoint_ids: ${target.key} wasn't imported.`, r.line);
      rs.outboundEndpointIds.push(ep.id);
    }
    rulesets.push(rs);
    rulesetByKey.set(r.key, rs);
  });
  each("azurerm_private_dns_resolver_forwarding_rule", (r) => {
    const name = nameOf(r);
    const rs = idRef(r.body, "dns_forwarding_ruleset_id", ["azurerm_private_dns_resolver_dns_forwarding_ruleset"], rulesetByKey, r.line);
    const rule: DnsForwardingRuleset["rules"][number] = {
      name, domainName: str(r.body, "domain_name", r.line),
      targetDnsServers: blocks(r.body, "target_dns_servers").map((b) => {
        const x: { ipAddress: string; port?: number } = { ipAddress: str(b.body, "ip_address", b.line) };
        if (b.body.attrs.has("port")) { const n = num(b.body, "port", b.line); if (n !== 53) x.port = n; }
        return x;
      }),
    };
    if (bool(r.body, "enabled") === false) rule.state = "Disabled";
    rs.rules.push(rule);
  });
  each("azurerm_private_dns_resolver_virtual_network_link", (r) => {
    const rs = idRef(r.body, "dns_forwarding_ruleset_id", ["azurerm_private_dns_resolver_dns_forwarding_ruleset"], rulesetByKey, r.line);
    rs.vnetLinks.push({ name: nameOf(r), vnetId: idRef(r.body, "virtual_network_id", ["azurerm_virtual_network"], vnetByKey, r.line).id });
  });
  if (resolvers.length) t.dnsResolvers = resolvers;
  if (rulesets.length) t.dnsForwardingRulesets = rulesets;

  // ---- Route Server (azurerm 4: azurerm_route_server with sku "Standard", public_ip_address_id and
  // subnet_id; branch_to_branch_traffic_enabled defaults to false; azurerm_route_server_bgp_connection).
  const rsByKey = new Map<string, RouteServer>();
  const rsList: RouteServer[] = [];
  each("azurerm_route_server", (r) => {
    const name = nameOf(r);
    const sku = optStr(r.body, "sku", r.line);
    if (sku && sku !== "Standard") notes.push(`${name}: Route Server only comes as Standard; imported as Standard.`);
    refTo(attr(r.body, "public_ip_address_id"), ["azurerm_public_ip"], "public_ip_address_id", r.line);
    const rs: RouteServer = { id: `tf-rs-${slug(name)}`, name, subnetId: subnetRef(r.body, "subnet_id", r.line).id, publicIp: nextRouteServerPublicIp(usedPublicIps({ ...t, routeServers: rsList })), peers: [] };
    if (bool(r.body, "branch_to_branch_traffic_enabled")) rs.branchToBranch = true;
    notes.push(`Azure assigns public IPs at deployment, so ${name} got a simulated one: ${rs.publicIp}.`);
    rsList.push(rs);
    rsByKey.set(r.key, rs);
  });
  each("azurerm_route_server_bgp_connection", (r) => {
    const rs = idRef(r.body, "route_server_id", ["azurerm_route_server"], rsByKey, r.line);
    rs.peers.push({ name: nameOf(r), peerIp: str(r.body, "peer_ip", r.line), peerAsn: num(r.body, "peer_asn", r.line) });
  });
  if (rsList.length) t.routeServers = rsList;

  // ---- VPN gateways (azurerm 4: azurerm_virtual_network_gateway type "Vpn", vpn_type defaults to
  // "RouteBased", active_active and bgp_enabled default to false (enable_bgp is the deprecated
  // spelling), bgp_settings { asn } defaults to 65515; azurerm_local_network_gateway gateway_address,
  // address_space, bgp_settings { asn, bgp_peering_address }; azurerm_virtual_network_gateway_connection
  // type "IPsec", shared_key, bgp_enabled). Each ip_configuration gets a simulated public IP, and a
  // gateway_address of azurerm_public_ip.<x>.ip_address points at it.
  // ---- ExpressRoute (azurerm 4: azurerm_express_route_circuit service_provider_name, peering_location,
  // bandwidth_in_mbps, sku { tier, family }; azurerm_express_route_circuit_peering peering_type, peer_asn,
  // primary/secondary_peer_address_prefix, vlan_id, ipv4_enabled (default true); azurerm_virtual_network_gateway
  // type "ExpressRoute"; azurerm_virtual_network_gateway_connection type "ExpressRoute" + express_route_circuit_id).
  // Provisioning is the provider's, not Terraform's: the simulated provider provisions imported circuits.
  const ercByKey = new Map<string, ExpressRouteCircuit>();
  const circuits: ExpressRouteCircuit[] = [];
  each("azurerm_express_route_circuit", (r) => {
    const name = nameOf(r);
    if (r.body.attrs.has("express_route_port_id")) throw new Fail("ExpressRoute Direct (express_route_port_id) isn't simulated.", r.line);
    const sku = blocks(r.body, "sku")[0];
    if (!sku) throw new Fail("a circuit needs a sku block (tier, family).", r.line);
    const tierS = str(sku.body, "tier", sku.line);
    const famS = str(sku.body, "family", sku.line);
    const tier = (["Local", "Standard", "Premium"] as ErCircuitTier[]).find((x) => x.toLowerCase() === tierS.toLowerCase());
    const family = (["MeteredData", "UnlimitedData"] as ErCircuitFamily[]).find((x) => x.toLowerCase() === famS.toLowerCase());
    if (!tier) throw new Fail(`sku tier ${tierS} isn't simulated (Local, Standard, Premium).`, sku.line);
    if (!family) throw new Fail(`sku family ${famS} isn't simulated (MeteredData, UnlimitedData).`, sku.line);
    const id = `tf-erc-${slug(name)}`;
    const c: ExpressRouteCircuit = {
      id, name, tier, family, serviceProvider: str(r.body, "service_provider_name", r.line), peeringLocation: str(r.body, "peering_location", r.line),
      bandwidthMbps: num(r.body, "bandwidth_in_mbps", r.line), serviceKey: circuitServiceKey(id), providerState: "Provisioned",
    };
    notes.push(`${name}: the provider's provisioning isn't in Terraform, so the simulated provider provisioned it.`);
    circuits.push(c);
    ercByKey.set(r.key, c);
  });
  each("azurerm_express_route_circuit_peering", (r) => {
    const type = str(r.body, "peering_type", r.line);
    if (type !== "AzurePrivatePeering") throw new Fail(`${type} isn't simulated (only AzurePrivatePeering; Microsoft peering isn't simulated yet).`, r.line);
    const c = nameRef(r.body, "express_route_circuit_name", "azurerm_express_route_circuit", ercByKey, circuits, "ExpressRoute circuit", r.line);
    if (c.privatePeering) throw new Fail(`${c.name} already has Azure private peering.`, r.line);
    c.privatePeering = {
      peerAsn: num(r.body, "peer_asn", r.line), primaryPrefix: str(r.body, "primary_peer_address_prefix", r.line),
      secondaryPrefix: str(r.body, "secondary_peer_address_prefix", r.line), vlanId: num(r.body, "vlan_id", r.line),
    };
    if (bool(r.body, "ipv4_enabled") === false) c.privatePeering.state = "Disabled";
    if (blocks(r.body, "ipv6").length) notes.push(`${c.name}: IPv6 private peering isn't simulated, so it was left off.`);
  });
  if (circuits.length) t.erCircuits = circuits;

  const vgwByKey = new Map<string, VpnGateway>();
  const ergwByKey = new Map<string, ErGateway>();
  const erGws: ErGateway[] = [];
  const vpnPip = new Map<string, string>();
  const gws: VpnGateway[] = [];
  const bgpFlag = (b: HclBody) => bool(b, "bgp_enabled") ?? bool(b, "enable_bgp");
  each("azurerm_virtual_network_gateway", (r) => {
    const name = nameOf(r);
    const type = str(r.body, "type", r.line);
    if (type.toLowerCase() === "expressroute") {
      const skuName = str(r.body, "sku", r.line);
      const sku = (Object.keys(ER_GATEWAY_SKUS) as ErGatewaySku[]).find((k) => k.toLowerCase() === skuName.toLowerCase());
      if (!sku) throw new Fail(`sku ${skuName} isn't a simulated ExpressRoute gateway SKU (${Object.keys(ER_GATEWAY_SKUS).join(", ")}).`, r.line);
      const cfg = blocks(r.body, "ip_configuration")[0];
      if (!cfg) throw new Fail("an ExpressRoute gateway needs an ip_configuration block in GatewaySubnet.", r.line);
      const sn = subnetRef(cfg.body, "subnet_id", cfg.line);
      const gw: ErGateway = { id: `tf-ergw-${slug(name)}`, name, vnetId: t.vnets.find((v) => v.subnets.includes(sn))!.id, sku };
      erGws.push(gw);
      ergwByKey.set(r.key, gw);
      return;
    }
    if (type.toLowerCase() !== "vpn") throw new Fail(`${type} gateways aren't simulated (type "Vpn" or "ExpressRoute").`, r.line);
    const vpnType = optStr(r.body, "vpn_type", r.line) ?? "RouteBased";
    if (vpnType.toLowerCase() !== "routebased") throw new Fail(`policy-based VPN gateways aren't simulated (use vpn_type "RouteBased").`, r.line);
    const skuName = str(r.body, "sku", r.line);
    const sku = (Object.keys(VPN_SKUS) as VpnGatewaySku[]).find((k) => k.toLowerCase() === skuName.toLowerCase());
    if (!sku) throw new Fail(`sku ${skuName} isn't a VPN gateway SKU (${Object.keys(VPN_SKUS).join(", ")}).`, r.line);
    const cfgs = blocks(r.body, "ip_configuration");
    if (!cfgs.length) throw new Fail("a VPN gateway needs an ip_configuration block in GatewaySubnet.", r.line);
    let vnetId = "";
    const publicIps: string[] = [];
    for (const c of cfgs) {
      const sn = subnetRef(c.body, "subnet_id", c.line);
      const vnet = t.vnets.find((v) => v.subnets.includes(sn))!;
      if (vnetId && vnet.id !== vnetId) throw new Fail("every ip_configuration must be in the same GatewaySubnet.", c.line);
      vnetId = vnet.id;
      const ip = nextVpnPublicIp(new Set([...usedPublicIps({ ...t, vpnGateways: gws }), ...publicIps]));
      publicIps.push(ip);
      if (c.body.attrs.has("public_ip_address_id")) vpnPip.set(refTo(attr(c.body, "public_ip_address_id"), ["azurerm_public_ip"], "public_ip_address_id", c.line).key, ip);
    }
    const gw: VpnGateway = { id: `tf-vgw-${slug(name)}`, name, vnetId, sku, publicIps };
    if (bool(r.body, "active_active")) gw.activeActive = true;
    if (bgpFlag(r.body)) gw.enableBgp = true;
    const bs = blocks(r.body, "bgp_settings")[0];
    if (bs?.body.attrs.has("asn")) gw.asn = num(bs.body, "asn", bs.line);
    if (blocks(r.body, "vpn_client_configuration").length) notes.push(`${name}: point-to-site (vpn_client_configuration) isn't simulated, so it was left off.`);
    notes.push(`Azure assigns public IPs at deployment, so ${name} got simulated ones: ${publicIps.join(", ")}.`);
    gws.push(gw);
    vgwByKey.set(r.key, gw);
  });
  if (gws.length) t.vpnGateways = gws;
  if (erGws.length) t.erGateways = erGws;
  const lgwByKey = new Map<string, LocalNetworkGateway>();
  const lgws: LocalNetworkGateway[] = [];
  each("azurerm_local_network_gateway", (r) => {
    const name = nameOf(r);
    const v = attr(r.body, "gateway_address");
    if (!v && r.body.attrs.has("gateway_fqdn")) throw new Fail("gateway_fqdn instead of gateway_address isn't simulated.", r.line);
    let gatewayIp: string;
    if (v?.k === "ref" && v.path.length === 3 && v.path[0] === "azurerm_public_ip" && v.path[2] === "ip_address") {
      const key = refTo(v, ["azurerm_public_ip"], "gateway_address", r.line).key;
      const ip = vpnPip.get(key);
      if (!ip) throw new Fail(`gateway_address points at ${key}, which no VPN gateway in this file uses.`, r.line);
      gatewayIp = ip;
    } else gatewayIp = str(r.body, "gateway_address", r.line);
    const lng: LocalNetworkGateway = { id: `tf-lgw-${slug(name)}`, name, gatewayIp, addressPrefixes: strs(r.body, "address_space", r.line) };
    const bs = blocks(r.body, "bgp_settings")[0];
    if (bs) lng.bgp = { asn: num(bs.body, "asn", bs.line), peerIp: str(bs.body, "bgp_peering_address", bs.line) };
    lgws.push(lng);
    lgwByKey.set(r.key, lng);
  });
  if (lgws.length) t.localNetworkGateways = lgws;
  const conns: VpnConnection[] = [];
  const erConns: ErConnection[] = [];
  each("azurerm_virtual_network_gateway_connection", (r) => {
    const name = nameOf(r);
    const type = str(r.body, "type", r.line);
    if (type.toLowerCase() === "expressroute") {
      const gw = idRef(r.body, "virtual_network_gateway_id", ["azurerm_virtual_network_gateway"], ergwByKey, r.line);
      const c = idRef(r.body, "express_route_circuit_id", ["azurerm_express_route_circuit"], ercByKey, r.line);
      if (r.body.attrs.has("authorization_key")) notes.push(`${name}: authorization_key isn't simulated (circuit and gateway are in the same subscription here).`);
      for (const k of ["routing_weight", "express_route_gateway_bypass", "private_link_fast_path_enabled"]) if (r.body.attrs.has(k)) notes.push(`${name}: ${k} isn't simulated, so it was left off.`);
      erConns.push({ id: `tf-cn-${slug(name)}`, name, erGatewayId: gw.id, circuitId: c.id });
      return;
    }
    if (type.toLowerCase() !== "ipsec") throw new Fail(`${type} connections aren't simulated yet (site-to-site "IPsec" or "ExpressRoute").`, r.line);
    const gw = idRef(r.body, "virtual_network_gateway_id", ["azurerm_virtual_network_gateway"], vgwByKey, r.line);
    const lng = idRef(r.body, "local_network_gateway_id", ["azurerm_local_network_gateway"], lgwByKey, r.line);
    const kv = attr(r.body, "shared_key");
    if (kv?.k === "ref" && kv.path[0] === "var") throw new Fail(`shared_key comes from var.${kv.path[1]}, which has no default; give it one so the simulator knows the key.`, r.line);
    const c: VpnConnection = { id: `tf-cn-${slug(name)}`, name, vpnGatewayId: gw.id, localNetworkGatewayId: lng.id, sharedKey: str(r.body, "shared_key", r.line) };
    if (bgpFlag(r.body)) c.enableBgp = true;
    for (const k of ["ipsec_policy", "traffic_selector_policy", "custom_bgp_addresses"]) if (blocks(r.body, k).length) notes.push(`${name}: ${k} isn't simulated, so it was left off.`);
    for (const k of ["use_policy_based_traffic_selectors", "connection_protocol", "dpd_timeout_seconds", "connection_mode", "ingress_nat_rule_ids", "egress_nat_rule_ids"]) if (r.body.attrs.has(k)) notes.push(`${name}: ${k} isn't simulated, so it was left off.`);
    conns.push(c);
  });
  if (conns.length) t.vpnConnections = conns;
  if (erConns.length) t.erConnections = erConns;

  // ---- Front Door (azurerm 4, website/docs/r/cdn_frontdoor_*.html.markdown). Provider defaults: origin
  // enabled true, http_port 80, https_port 443, priority 1, weight 500; origin group load_balancing
  // sample_size 4, successful_samples_required 3, additional_latency_in_milliseconds 50, session_affinity_enabled
  // true, health_probe request_type HEAD and path "/"; route enabled true, forwarding_protocol MatchRequest,
  // https_redirect_enabled true, link_to_default_domain true.
  const fdByKey = new Map<string, FrontDoorProfile>();
  const fds: FrontDoorProfile[] = [];
  const fdEpByKey = new Map<string, { profile: FrontDoorProfile; name: string }>();
  const fdGroupByKey = new Map<string, { profile: FrontDoorProfile; group: FdOriginGroup }>();
  const fdOriginByKey = new Map<string, { group: FdOriginGroup; origin: FdOrigin }>();
  const pick1 = <T extends string>(v: string, allowed: readonly T[], what: string, line: number): T => {
    const m = allowed.find((x) => x.toLowerCase() === v.toLowerCase());
    if (!m) throw new Fail(`${what}: ${v} isn't simulated (${allowed.join(", ")}).`, line);
    return m;
  };
  each("azurerm_cdn_frontdoor_profile", (r) => {
    const name = nameOf(r);
    const p: FrontDoorProfile = { id: `tf-afd-${slug(name)}`, name, sku: pick1(str(r.body, "sku_name", r.line), ["Standard_AzureFrontDoor", "Premium_AzureFrontDoor"] as const, "sku_name", r.line), endpoints: [], originGroups: [], routes: [] };
    if (r.body.attrs.has("response_timeout_seconds")) notes.push(`${name}: response_timeout_seconds isn't simulated, so it was left off.`);
    fds.push(p);
    fdByKey.set(r.key, p);
  });
  each("azurerm_cdn_frontdoor_endpoint", (r) => {
    const name = nameOf(r);
    const p = idRef(r.body, "cdn_frontdoor_profile_id", ["azurerm_cdn_frontdoor_profile"], fdByKey, r.line);
    if (bool(r.body, "enabled") === false) notes.push(`${p.name}/${name}: disabled endpoints aren't simulated; it was imported enabled.`);
    p.endpoints.push({ name });
    fdEpByKey.set(r.key, { profile: p, name });
  });
  each("azurerm_cdn_frontdoor_origin_group", (r) => {
    const name = nameOf(r);
    const p = idRef(r.body, "cdn_frontdoor_profile_id", ["azurerm_cdn_frontdoor_profile"], fdByKey, r.line);
    const g: FdOriginGroup = { name, origins: [] };
    const lbs = blocks(r.body, "load_balancing")[0];
    if (!lbs) throw new Fail("load_balancing is missing (it's required).", r.line);
    if (lbs.body.attrs.has("sample_size")) g.sampleSize = num(lbs.body, "sample_size", lbs.line);
    if (lbs.body.attrs.has("successful_samples_required")) g.successfulSamplesRequired = num(lbs.body, "successful_samples_required", lbs.line);
    const ms = lbs.body.attrs.has("additional_latency_in_milliseconds") ? num(lbs.body, "additional_latency_in_milliseconds", lbs.line) : 50;
    if (ms) g.additionalLatencyMs = ms;
    const hp = blocks(r.body, "health_probe")[0];
    if (hp) g.probe = {
      path: optStr(hp.body, "path", hp.line) ?? "/",
      method: pick1(optStr(hp.body, "request_type", hp.line) ?? "HEAD", ["HEAD", "GET"] as const, "request_type", hp.line),
      protocol: pick1(str(hp.body, "protocol", hp.line), ["Http", "Https"] as const, "protocol", hp.line),
      intervalSeconds: num(hp.body, "interval_in_seconds", hp.line),
    };
    if (bool(r.body, "session_affinity_enabled") !== false) notes.push(`${p.name}/${name}: session affinity (session_affinity_enabled defaults to true) isn't simulated, so it was left off.`);
    p.originGroups.push(g);
    fdGroupByKey.set(r.key, { profile: p, group: g });
  });
  each("azurerm_cdn_frontdoor_origin", (r) => {
    const name = nameOf(r);
    const g = idRef(r.body, "cdn_frontdoor_origin_group_id", ["azurerm_cdn_frontdoor_origin_group"], fdGroupByKey, r.line);
    /** A literal host or azurerm_public_ip.x.ip_address. */
    const host = (a: string): string => {
      const v = attr(r.body, a);
      if (v?.k === "ref" && v.path.length === 3 && v.path[0] === "azurerm_public_ip" && v.path[2] === "ip_address") {
        const key = refTo(v, ["azurerm_public_ip"], a, r.line).key;
        const ip = pipIp.get(key);
        if (!ip) throw new Fail(`${a} points at ${key}, which no load balancer, application gateway or firewall in this file uses.`, r.line);
        return ip;
      }
      if (v?.k === "ref") throw new Fail(`${a}: ${show(v)} isn't simulated; use a host name, an IP address or azurerm_public_ip.<name>.ip_address.`, v.line);
      return str(r.body, a, r.line);
    };
    const o: FdOrigin = { name, hostName: host("host_name") };
    if (r.body.attrs.has("origin_host_header")) { const h = host("origin_host_header"); if (h !== o.hostName) o.originHostHeader = h; }
    const n = (a: string) => (r.body.attrs.has(a) ? num(r.body, a, r.line) : undefined);
    const hp = n("http_port"); if (hp !== undefined && hp !== 80) o.httpPort = hp;
    const sp = n("https_port"); if (sp !== undefined && sp !== 443) o.httpsPort = sp;
    const pr = n("priority"); if (pr !== undefined && pr !== FD_DEFAULT_PRIORITY) o.priority = pr;
    const w = n("weight") ?? 500; if (w !== FD_DEFAULT_WEIGHT) o.weight = w;
    if (bool(r.body, "enabled") === false) o.enabled = false;
    if (blocks(r.body, "private_link").length) notes.push(`${g.profile.name}/${name}: Private Link origins aren't simulated yet, so it connects over the internet.`);
    g.group.origins.push(o);
    fdOriginByKey.set(r.key, { group: g.group, origin: o });
  });
  each("azurerm_cdn_frontdoor_route", (r) => {
    const name = nameOf(r);
    const ep = idRef(r.body, "cdn_frontdoor_endpoint_id", ["azurerm_cdn_frontdoor_endpoint"], fdEpByKey, r.line);
    const g = idRef(r.body, "cdn_frontdoor_origin_group_id", ["azurerm_cdn_frontdoor_origin_group"], fdGroupByKey, r.line);
    if (g.profile !== ep.profile) throw new Fail("the endpoint and origin group must be in the same profile.", r.line);
    for (const v of list(r.body, "cdn_frontdoor_origin_ids", r.line)) {
      const o = fdOriginByKey.get(refTo(v, ["azurerm_cdn_frontdoor_origin"], "cdn_frontdoor_origin_ids", r.line).key);
      if (o && o.group !== g.group) throw new Fail(`cdn_frontdoor_origin_ids lists ${o.origin.name}, which isn't in origin group ${g.group.name}.`, r.line);
    }
    const route: FdRoute = {
      name, endpoint: ep.name, originGroup: g.group.name,
      patterns: strs(r.body, "patterns_to_match", r.line),
      protocols: strs(r.body, "supported_protocols", r.line).map((x) => pick1(x, ["Http", "Https"] as const, "supported_protocols", r.line)),
      forwardingProtocol: pick1(optStr(r.body, "forwarding_protocol", r.line) ?? "MatchRequest", ["HttpOnly", "HttpsOnly", "MatchRequest"] as const, "forwarding_protocol", r.line),
    };
    if (!route.patterns.length) throw new Fail("patterns_to_match is missing (it's required).", r.line);
    if (!route.protocols.length) throw new Fail("supported_protocols is missing (it's required).", r.line);
    if (bool(r.body, "enabled") === false) route.enabled = false;
    if (bool(r.body, "link_to_default_domain") === false) notes.push(`${ep.profile.name}/${name}: link_to_default_domain is false, so in Azure it only serves custom domains; custom domains aren't simulated, so it was imported on the endpoint's own domain.`);
    if (bool(r.body, "https_redirect_enabled") !== false && route.protocols.includes("Http")) notes.push(`${ep.profile.name}/${name}: HTTPS redirect (https_redirect_enabled defaults to true) isn't simulated, so HTTP requests are served instead of redirected.`);
    const extras = ["cdn_frontdoor_custom_domain_ids", "cdn_frontdoor_rule_set_ids", "cdn_frontdoor_origin_path"].filter((k) => r.body.attrs.has(k));
    if (blocks(r.body, "cache").length) extras.push("cache");
    if (extras.length) notes.push(`${ep.profile.name}/${name}: ${extras.join(", ")} aren't simulated yet, so they were left off.`);
    ep.profile.routes.push(route);
  });
  if (fds.length) t.frontDoors = fds;

  // ---- What wasn't imported
  const known = new Set([
    "azurerm_resource_group", "azurerm_network_security_group", "azurerm_network_security_rule", "azurerm_route_table", "azurerm_route", "azurerm_virtual_network", "azurerm_subnet",
    "azurerm_subnet_network_security_group_association", "azurerm_subnet_route_table_association", "azurerm_virtual_network_peering", "azurerm_network_interface",
    "azurerm_network_interface_security_group_association", "azurerm_linux_virtual_machine", "azurerm_windows_virtual_machine", "azurerm_virtual_machine", "azurerm_public_ip",
    "azurerm_firewall_policy", "azurerm_firewall_policy_rule_collection_group", "azurerm_firewall", "azurerm_private_dns_zone", "azurerm_private_dns_a_record",
    "azurerm_private_dns_cname_record", "azurerm_private_dns_zone_virtual_network_link", "azurerm_storage_account", "azurerm_private_endpoint", "azurerm_role_assignment",
    "azurerm_lb", "azurerm_lb_backend_address_pool", "azurerm_lb_probe", "azurerm_lb_rule", "azurerm_network_interface_backend_address_pool_association",
    "azurerm_lb_nat_rule", "azurerm_network_interface_nat_rule_association", "azurerm_lb_outbound_rule", "azurerm_lb_nat_pool", "azurerm_lb_backend_address_pool_address",
    "azurerm_nat_gateway", "azurerm_nat_gateway_public_ip_association", "azurerm_subnet_nat_gateway_association", "azurerm_nat_gateway_public_ip_prefix_association",
    "azurerm_application_gateway", "azurerm_network_interface_application_gateway_backend_address_pool_association", "azurerm_web_application_firewall_policy",
    "azurerm_private_dns_resolver", "azurerm_private_dns_resolver_inbound_endpoint", "azurerm_private_dns_resolver_outbound_endpoint",
    "azurerm_private_dns_resolver_dns_forwarding_ruleset", "azurerm_private_dns_resolver_forwarding_rule", "azurerm_private_dns_resolver_virtual_network_link",
    "azurerm_route_server", "azurerm_route_server_bgp_connection",
    "azurerm_virtual_network_gateway", "azurerm_local_network_gateway", "azurerm_virtual_network_gateway_connection",
    "azurerm_express_route_circuit", "azurerm_express_route_circuit_peering",
    "azurerm_cdn_frontdoor_profile", "azurerm_cdn_frontdoor_endpoint", "azurerm_cdn_frontdoor_origin_group", "azurerm_cdn_frontdoor_origin", "azurerm_cdn_frontdoor_route",
    "azurerm_management_group", "azurerm_management_group_subscription_association", "azurerm_management_group_policy_assignment", "azurerm_subscription_policy_assignment", "azurerm_resource_group_policy_assignment",
  ]);
  // Governance (slice 4b): management groups (with subscription_ids) and policy assignments at any scope.
  const MG = "azurerm_management_group";
  const mgIdOf = (b: HclBody, name: string, line: number): string => {
    const v = attr(b, name);
    if (v?.k === "ref") return str(refTo(v, [MG], name, line).body, "name", line);
    const id = str(b, name, line);
    const m = /\/providers\/Microsoft\.Management\/managementGroups\/([^/]+)$/i.exec(id);
    if (!m) throw new Fail(`${name} must be a management group id.`, line);
    return m[1];
  };
  const groups: { id: string; displayName: string; parentId?: string }[] = [];
  const subParents: { id: string; parentId: string }[] = [];
  const pas: PolicyAssignment[] = [];
  each(MG, (r) => {
    const id = nameOf(r);
    groups.push({ id, displayName: optStr(r.body, "display_name", r.line) ?? id, ...(r.body.attrs.has("parent_management_group_id") ? { parentId: mgIdOf(r.body, "parent_management_group_id", r.line) } : {}) });
    for (const sub of strs(r.body, "subscription_ids", r.line)) subParents.push({ id: sub.replace(/^\/subscriptions\//i, ""), parentId: id });
  });
  if (ofType("azurerm_management_group_subscription_association").length) notes.push("azurerm_management_group_subscription_association isn't read: list subscriptions in the group's subscription_ids.");
  const PA_TYPES = ["azurerm_management_group_policy_assignment", "azurerm_subscription_policy_assignment", "azurerm_resource_group_policy_assignment"];
  each(PA_TYPES, (r) => {
    const id = nameOf(r);
    const scope = r.type === PA_TYPES[0] ? mgScope(mgIdOf(r.body, "management_group_id", r.line)) : r.type === PA_TYPES[1] ? str(r.body, "subscription_id", r.line) : str(r.body, "resource_group_id", r.line);
    const defId = str(r.body, "policy_definition_id", r.line);
    const d = definitionFromArmId(defId);
    if (!d) throw new Fail(`policy definition ${defId} isn't simulated.`, r.line);
    const values: Record<string, string | string[]> = {};
    const pv = attr(r.body, "parameters");
    if (pv) {
      const m = pv.k === "call" && pv.fn === "jsonencode" && pv.args.length === 1 ? deref(pv.args[0]) : undefined;
      if (m?.k !== "map") throw new Fail("parameters must be jsonencode({ name = { value = ... } }).", r.line);
      for (const [k, e0] of m.entries) {
        const e = deref(e0);
        const v = e?.k === "map" ? deref(e.entries.get("value")) : undefined;
        if (v?.k === "list") values[k] = v.items.map((x) => { const y = deref(x); if (y?.k === "str" && !y.interpolated) return y.v; throw new Fail(`parameters.${k} must hold plain strings.`, r.line); });
        else if (v?.k === "str" && !v.interpolated) values[k] = v.v;
        else throw new Fail(`parameters.${k} must be { value = <string or list> }.`, r.line);
      }
    }
    const { parameters, unknown } = parametersFromArm(d.id, values);
    for (const u of unknown) notes.push(`${r.key}: parameter ${u} isn't one PacketWalk simulates for ${d.displayName}, so it was left out.`);
    const notScopes = strs(r.body, "not_scopes", r.line);
    const description = optStr(r.body, "description", r.line);
    pas.push({ id, displayName: optStr(r.body, "display_name", r.line) ?? id, definitionId: d.id, scope,
      ...(description ? { description } : {}), ...(notScopes.length ? { notScopes } : {}), ...(bool(r.body, "enforce") === false ? { enforcementMode: "DoNotEnforce" as const } : {}), parameters });
  });
  const gov = importedGovernance(groups, subParents, pas);
  if (gov) t.governance = gov;

  // Placement (governance slice 4c). The configuration's own resource group (an azurerm_resource_group it
  // declares, or else the group most resources name) stands for rg-packetwalk; a resource naming another
  // group with a literal resource_group_name is placed there, and `provider = azurerm.<alias>` puts it in
  // that aliased provider's subscription_id.
  const providerSubs = new Map<string, string>();
  for (const b of root.blocks) {
    if (b.type !== "provider" || b.labels[0] !== "azurerm") continue;
    const al = deref(b.body.attrs.get("alias"));
    const sid = deref(b.body.attrs.get("subscription_id"));
    if (al?.k === "str" && !al.interpolated && sid?.k === "str" && !sid.interpolated) providerSubs.set(al.v, sid.v);
  }
  const litRg = (r: Res) => { const v = attr(r.body, "resource_group_name"); return v?.k === "str" && !v.interpolated ? v.v : undefined; };
  const ownGroups = new Set(ofType("azurerm_resource_group").map((r) => { const n = attr(r.body, "name"); return n?.k === "str" && !n.interpolated ? n.v.toLowerCase() : ""; }).filter(Boolean));
  if (!ownGroups.size) {
    const counts = new Map<string, number>();
    for (const r of resources) { const g = litRg(r)?.toLowerCase(); if (g) counts.set(g, (counts.get(g) ?? 0) + 1); }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top) ownGroups.add(top[0]);
  }
  const extraGroups: { subscriptionId: string; name: string }[] = [];
  for (const r of resources) {
    const armType = AZURERM_ARM_TYPES[r.type];
    const kind = armType ? kindOfArmType(armType) : undefined;
    if (!kind) continue;
    const nv = attr(r.body, "name");
    if (nv?.k !== "str" || nv.interpolated) continue;
    const pv = r.body.attrs.get("provider");
    let sub: string | undefined;
    if (pv?.k === "ref" && pv.path[0] === "azurerm" && pv.path.length === 2) {
      sub = providerSubs.get(String(pv.path[1]));
      if (!sub) { notes.push(`${r.key}: provider azurerm.${pv.path[1]} has no literal subscription_id, so it was placed in the lab subscription.`); }
    }
    const g = litRg(r);
    const otherGroup = g && !ownGroups.has(g.toLowerCase()) ? g : undefined;
    if (!otherGroup && !sub) continue;
    const o = collection(t, kind).find((x) => x.name.toLowerCase() === nv.v.toLowerCase()) as { subscriptionId?: string; resourceGroup?: string } | undefined;
    if (!o) continue;
    if (sub && sub.toLowerCase() !== LAB_SUBSCRIPTION_ID) o.subscriptionId = sub;
    o.resourceGroup = otherGroup ?? LAB_RESOURCE_GROUP;
    const sid = o.subscriptionId ?? LAB_SUBSCRIPTION_ID;
    if (!extraGroups.some((x) => x.subscriptionId.toLowerCase() === sid.toLowerCase() && x.name.toLowerCase() === o.resourceGroup!.toLowerCase())) extraGroups.push({ subscriptionId: sid, name: o.resourceGroup });
  }
  // The groups aren't in the configuration: a sandbox built from it gets them (a pipeline deploy needs them to exist).
  if (extraGroups.length) {
    const g = t.governance ?? defaultGovernance();
    const groups = resourceGroupsOf({ ...t, governance: g });
    const subs = subscriptionsOf({ ...t, governance: g });
    for (const x of extraGroups) {
      if (!subs.some((s) => s.id.toLowerCase() === x.subscriptionId.toLowerCase())) {
        const alias = [...providerSubs.entries()].find(([, v]) => v.toLowerCase() === x.subscriptionId.toLowerCase())?.[0];
        subs.push({ id: x.subscriptionId, name: alias ? alias.replace(/^sub_/, "") : `Subscription ${x.subscriptionId.slice(0, 8)}` });
      }
      if (!groups.some((y) => y.subscriptionId.toLowerCase() === x.subscriptionId.toLowerCase() && y.name.toLowerCase() === x.name.toLowerCase())) groups.push(x);
    }
    t.governance = { ...g, subscriptions: subs, resourceGroups: groups };
    notes.push(`Placed in other resource groups: ${extraGroups.map((x) => x.name).join(", ")} (for a sandbox, the groups are created; a pipeline deploy needs them to exist).`);
  }

  // Regions and tags (governance slice 4): literal values only; azurerm_resource_group.lab.location means the lab region.
  for (const r of resources) {
    const armType = AZURERM_ARM_TYPES[r.type];
    const kind = armType ? kindOfArmType(armType) : undefined;
    if (!kind) continue;
    const nv = attr(r.body, "name");
    if (nv?.k !== "str" || nv.interpolated) continue;
    const lv = attr(r.body, "location");
    const location = lv?.k === "str" && !lv.interpolated ? lv.v : undefined;
    const tv = attr(r.body, "tags");
    let tags: Record<string, string> | undefined;
    if (tv?.k === "map") {
      tags = {};
      for (const [k, v0] of tv.entries) {
        const v = deref(v0);
        if (v?.k === "str" && !v.interpolated) tags[k] = v.v;
        else notes.push(`${r.key}: tag ${k} isn't a plain string, so it wasn't imported.`);
      }
    } else if (tv) notes.push(`${r.key}: tags must be a map of plain strings to be imported.`);
    if (location || tags) applyImportedMeta(t, kind, nv.v, location, tags);
  }
  const ras = ofType("azurerm_role_assignment").length;
  if (ras) notes.push(`${ras} role assignment(s) skipped: they name principals by object ID, so the lab tenant's own assignments are kept.`);
  for (const r of resources) if (!known.has(r.type)) notes.push(`${r.key} isn't simulated, so it wasn't imported.`);
  if (t.vms.length) notes.push("VM listening ports, ICMP blocking, DNS server roles and BGP routers are guest settings, not resource arguments: set them on each VM's blade.");

  return { topology: assignIps(t), errors: errors.sort((a, b) => a.line - b.line), notes };
}

