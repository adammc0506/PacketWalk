// Paste-back import: Bicep (as PacketWalk exports it, or hand-written in the same shape) becomes a
// Topology again. Like quick-build, the result goes through `validate` before it's used, so
// Azure's own rules apply. Resource ids are `bi-<kind>-<slug>`.
//
// What a template can't carry comes back as notes, not errors: VM listening ports, ICMP blocking
// and DNS server roles are guest configuration (not ARM properties); role assignments name
// principals by object ID parameters, so the lab tenant is left as it is; Azure assigns public IPs
// at deployment, so firewalls get simulated ones (203.0.113.x, like the portal's create blade).

import { parseBicepFile, show, BicepSyntaxError, type BicepFile, type BicepResource, type BicepValue } from "./bicep";
import { assignIps } from "./model";
import { nextPublicIp, usedPublicIps } from "./loadBalancer";
import { nextNatPublicIp } from "./natGateway";
import { nextRouteServerPublicIp } from "./routeServer";
import { nextVpnPublicIp, VPN_SKUS } from "./vpnGateway";
import { circuitServiceKey, ER_GATEWAY_SKUS } from "./expressRoute";
import { FD_DEFAULT_PRIORITY, FD_DEFAULT_WEIGHT } from "./frontDoor";
import { parseQuickBuild } from "./quickbuild";
import { parseTerraform } from "./terraformImport";
import { ruleSetFromArm, WAF_MANDATORY_RULE } from "./waf";
import { WAF_ACTIONS, WAF_EXCLUSION_OPERATORS, WAF_EXCLUSION_VARIABLES, WAF_OPERATORS, WAF_TRANSFORMS, WAF_VARIABLES } from "./wafNames";
import type {
  FdOrigin, FdOriginGroup, FdRoute, FrontDoorProfile,
  WafCustomRule, WafExclusion, WafMatchCondition, WafPolicy,
  AgwProtocol, AppGateway, DnsRecordSet, Firewall, LbInboundNatRule, LbProbeProtocol, LoadBalancer, NatGateway, FirewallApplicationRule, FirewallNatRule, FirewallNetworkRule, FirewallPolicy, FirewallRuleCollection, FwNetProtocol, NextHopType, Nsg,
  DnsForwardingRuleset, DnsResolver, ResolverOutboundEndpoint, RouteServer, LocalNetworkGateway, VpnConnection, VpnGateway, VpnGatewaySku,
  ErCircuitFamily, ErCircuitTier, ErConnection, ErGateway, ErGatewaySku, ErPrivatePeering, ExpressRouteCircuit,
  NsgProtocol, NsgRule, PeeringLink, PrivateDnsZone, PrivateEndpoint, PrivateEndpointNetworkPolicies, RouteTable, StorageAccount, Subnet, Topology, Vm, VNet,
} from "./types";
import { emptyTopology } from "./types";
import { applyImportedMeta, kindOfArmType } from "./armMeta";
import { definitionFromArmId, importedGovernance, parametersFromArm } from "./governanceIac";
import { LAB_RESOURCE_GROUP, LAB_SUBSCRIPTION_ID, mgScope, placementOf } from "./governance";
import type { PlacementRef } from "./placementIac";

const samePlacement = (a: PlacementRef, b: PlacementRef) => a.subscriptionId.toLowerCase() === b.subscriptionId.toLowerCase() && a.resourceGroup.toLowerCase() === b.resourceGroup.toLowerCase();
import { policyResources, type PolicyAssignment } from "./policy";

export interface ImportIssue {
  line: number;
  message: string;
}

export interface ImportResult {
  topology: Topology;
  /**
   * Bicep with a `context` only: network interfaces in the file that join a backend pool of a load balancer
   * (`lbId`) or an application gateway (`agwId`) in another resource group. That resource isn't part of the
   * deployment, but the NIC's pool reference is (ARM keeps pool membership on the NIC's IP configuration), so
   * deployTemplate adds these memberships.
   */
  existingPoolJoins?: { lbId?: string; agwId?: string; pool: string; vmId: string }[];
  /** Problems that stop the import (the topology holds whatever mapped cleanly). */
  errors: ImportIssue[];
  /** Things that were read but not imported, or were filled in. */
  notes: string[];
}

export type NetworkTextFormat = "quick-build" | "bicep" | "terraform";

/** Terraform if it has HCL resource/variable/terraform blocks, Bicep if it declares a typed resource or param, else quick-build. */
export function detectFormat(text: string): NetworkTextFormat {
  if (/^\s*(resource|data|variable|provider|terraform|locals|module)\s*("[^"]*"\s*)*\{/m.test(text)) return "terraform";
  return /^\s*resource\s+\w+\s+'[^']+@[^']+'/m.test(text) || /^\s*param\s+\w+\s+\w+/m.test(text) ? "bicep" : "quick-build";
}

/** Quick-build text or Bicep, whichever the text is: the sandbox's "Build from text". */
export function parseNetworkText(text: string): ImportResult & { format: NetworkTextFormat } {
  const format = detectFormat(text);
  if (format === "bicep") return { format, ...parseBicep(text) };
  if (format === "terraform") return { format, ...parseTerraform(text) };
  const r = parseQuickBuild(text);
  return { format, topology: r.topology, errors: r.errors.map((e) => ({ line: e.line, message: e.message })), notes: [] };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
type Obj = Extract<BicepValue, { k: "obj" }>;

class Fail extends Error {
  constructor(message: string, public line: number) { super(message); }
}

// ---- Reading values

/**
 * Params with a literal default and vars with a literal value, so `name: vnetName` and
 * '${prefix}-hub' work. Set by mapBicep for the file being read (the mapping is synchronous).
 */
let consts = new Map<string, BicepValue>();

/** The resource group a resourceId() call names (deref keeps it as `scopedTo`), else the lab's. */
function resourceIdScope(v: BicepValue): PlacementRef {
  return (v as { scopedTo?: PlacementRef }).scopedTo ?? { subscriptionId: LAB_SUBSCRIPTION_ID, resourceGroup: LAB_RESOURCE_GROUP };
}

function deref(v: BicepValue | undefined, seen = 0): BicepValue | undefined {
  if (!v || seen > 20) return v;
  // resourceId('<subscription>', '<resource group>', '<type>', ...) names a resource in another group (the
  // export writes it for resources referenced with `existing`): the importer matches by type and names.
  if (v.k === "call" && v.fn === "resourceId" && v.args.length >= 4) {
    const a0 = deref(v.args[0], seen + 1);
    const a2 = deref(v.args[2], seen + 1);
    const a1 = deref(v.args[1], seen + 1);
    // The resource group is kept aside (`scopedTo`) for lookups in the network the file is deployed into.
    if (a0?.k === "str" && !a0.v.includes("/") && a2?.k === "str" && a2.v.includes("/") && a1?.k === "str") return Object.assign({ ...v, args: v.args.slice(2) }, { scopedTo: { subscriptionId: a0.v, resourceGroup: a1.v } });
    if (a0?.k === "str" && !a0.v.includes("/") && a1?.k === "str" && a1.v.includes("/")) return Object.assign({ ...v, args: v.args.slice(1) }, { scopedTo: { subscriptionId: LAB_SUBSCRIPTION_ID, resourceGroup: a0.v } });
  }
  if (v.k === "ref" && v.path.length === 1 && consts.has(String(v.path[0]))) return deref(consts.get(String(v.path[0])), seen + 1);
  if (v.k === "str" && v.interpolated) {
    let ok = true;
    const out = v.v.replace(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (_m, n: string) => {
      const c = deref(consts.get(n), seen + 1);
      if (c?.k === "str" && !c.interpolated) return c.v;
      if (c?.k === "num") return String(c.v);
      ok = false;
      return _m;
    });
    if (ok && !out.includes("${")) return { k: "str", v: out, interpolated: false, line: v.line };
  }
  return v;
}

const get = (o: Obj | undefined, ...path: string[]): BicepValue | undefined => {
  let cur: BicepValue | undefined = o;
  for (const k of path) {
    if (!cur || cur.k !== "obj") return undefined;
    // Bicep property names are case-insensitive in ARM; match ours exactly first, then loosely.
    cur = deref(cur.props.get(k) ?? [...cur.props.entries()].find(([n]) => n.toLowerCase() === k.toLowerCase())?.[1]);
  }
  return cur;
};

function str(v0: BicepValue | undefined, what: string, line: number): string {
  const v = deref(v0);
  if (!v) throw new Fail(`${what} is missing.`, line);
  if (v.k === "str" && !v.interpolated) return v.v;
  throw new Fail(`${what} must be a plain string, not ${show(v)}.`, v.line);
}
const optStr = (v: BicepValue | undefined, what: string, line: number) => (v === undefined ? undefined : str(v, what, line));
function num(v0: BicepValue | undefined, what: string, line: number): number {
  const v = deref(v0);
  if (v?.k === "num") return v.v;
  if (v?.k === "str" && /^\d+$/.test(v.v)) return Number(v.v);
  throw new Fail(`${what} must be a number${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
}
function bool(v0: BicepValue | undefined, what: string): boolean | undefined {
  const v = deref(v0);
  if (v === undefined) return undefined;
  if (v.k === "bool") return v.v;
  throw new Fail(`${what} must be true or false, not ${show(v)}.`, v.line);
}
function strs(v0: BicepValue | undefined, what: string, line: number): string[] {
  const v = deref(v0);
  if (v === undefined) return [];
  if (v.k !== "arr") throw new Fail(`${what} must be an array.`, v.line);
  return v.items.map((x) => str(x, what, line));
}
function objs(v0: BicepValue | undefined, what: string): Obj[] {
  const v = deref(v0);
  if (v === undefined) return [];
  if (v.k !== "arr") throw new Fail(`${what} must be an array.`, v.line);
  return v.items.map((x) => {
    if (x.k !== "obj") throw new Fail(`Each item in ${what} must be an object.`, x.line);
    return x;
  });
}

/** One of the allowed values (ARM enums are case-insensitive), in its canonical spelling. */
function oneOf<T extends string>(v: string, allowed: readonly T[], what: string, line: number): T {
  const m = allowed.find((x) => x.toLowerCase() === v.toLowerCase());
  if (!m) throw new Fail(`${what}: ${v} isn't simulated (${allowed.join(", ")}).`, line);
  return m;
}

const firstItem = (v: BicepValue | undefined) => (v?.k === "arr" ? (v.items.length === 1 ? v.items[0] : undefined) : v);

// ---- The import

/** Read Bicep into a Topology. */
/**
 * `context` is the network the template will be deployed into: `existing` resources (with an optional
 * `scope: resourceGroup(...)`) are looked up there, so the file can refer to resources in other resource
 * groups (governance slice 4c). They're used for references only and aren't part of the result.
 */
export function parseBicep(text: string, opts: { context?: Topology } = {}): ImportResult {
  let file: BicepFile;
  try {
    file = parseBicepFile(text);
  } catch (e) {
    if (e instanceof BicepSyntaxError) return { topology: emptyTopology(), errors: [{ line: e.line, message: e.message }], notes: [] };
    throw e;
  }
  return mapBicep(file, opts.context);
}

const TYPES = {
  nsg: "microsoft.network/networksecuritygroups",
  nsgRule: "microsoft.network/networksecuritygroups/securityrules",
  rt: "microsoft.network/routetables",
  route: "microsoft.network/routetables/routes",
  vnet: "microsoft.network/virtualnetworks",
  subnet: "microsoft.network/virtualnetworks/subnets",
  peering: "microsoft.network/virtualnetworks/virtualnetworkpeerings",
  nic: "microsoft.network/networkinterfaces",
  vm: "microsoft.compute/virtualmachines",
  pip: "microsoft.network/publicipaddresses",
  policy: "microsoft.network/firewallpolicies",
  rcg: "microsoft.network/firewallpolicies/rulecollectiongroups",
  fw: "microsoft.network/azurefirewalls",
  zone: "microsoft.network/privatednszones",
  zoneA: "microsoft.network/privatednszones/a",
  zoneCname: "microsoft.network/privatednszones/cname",
  zoneLink: "microsoft.network/privatednszones/virtualnetworklinks",
  storage: "microsoft.storage/storageaccounts",
  pe: "microsoft.network/privateendpoints",
  zoneGroup: "microsoft.network/privateendpoints/privatednszonegroups",
  lb: "microsoft.network/loadbalancers",
  ng: "microsoft.network/natgateways",
  agw: "microsoft.network/applicationgateways",
  waf: "microsoft.network/applicationgatewaywebapplicationfirewallpolicies",
  resolver: "microsoft.network/dnsresolvers",
  resolverIn: "microsoft.network/dnsresolvers/inboundendpoints",
  resolverOut: "microsoft.network/dnsresolvers/outboundendpoints",
  ruleset: "microsoft.network/dnsforwardingrulesets",
  rulesetRule: "microsoft.network/dnsforwardingrulesets/forwardingrules",
  rulesetLink: "microsoft.network/dnsforwardingrulesets/virtualnetworklinks",
  rs: "microsoft.network/virtualhubs",
  rsIp: "microsoft.network/virtualhubs/ipconfigurations",
  rsBgp: "microsoft.network/virtualhubs/bgpconnections",
  vgw: "microsoft.network/virtualnetworkgateways",
  lgw: "microsoft.network/localnetworkgateways",
  conn: "microsoft.network/connections",
  erc: "microsoft.network/expressroutecircuits",
  ercPeering: "microsoft.network/expressroutecircuits/peerings",
  fd: "microsoft.cdn/profiles",
  fdEndpoint: "microsoft.cdn/profiles/afdendpoints",
  fdGroup: "microsoft.cdn/profiles/origingroups",
  fdOrigin: "microsoft.cdn/profiles/origingroups/origins",
  fdRoute: "microsoft.cdn/profiles/afdendpoints/routes",
  roleAssignment: "microsoft.authorization/roleassignments",
  mg: "microsoft.management/managementgroups",
  mgSub: "microsoft.management/managementgroups/subscriptions",
  policyAssignment: "microsoft.authorization/policyassignments",
} as const;

const PROTOCOLS: Record<string, NsgProtocol> = { tcp: "Tcp", udp: "Udp", icmp: "Icmp", "*": "*" };
const HOPS: Record<string, NextHopType> = { virtualappliance: "VirtualAppliance", internet: "Internet", none: "None", vnetlocal: "VnetLocal", virtualnetworkgateway: "VirtualNetworkGateway" };
const PE_POLICIES: PrivateEndpointNetworkPolicies[] = ["Disabled", "Enabled", "NetworkSecurityGroupEnabled", "RouteTableEnabled"];

const isLiteral = (v: BicepValue): boolean =>
  v.k === "str" || v.k === "num" || v.k === "bool" || (v.k === "arr" && v.items.every(isLiteral)) || (v.k === "ref" && v.path.length === 1);

function mapBicep(file: BicepFile, ctx?: Topology): ImportResult {
  const t = emptyTopology();
  const errors: ImportIssue[] = [];
  const notes: string[] = [];
  consts = new Map();
  for (const p of file.params) if (p.default && isLiteral(p.default)) consts.set(p.name, p.default);
  for (const v of file.vars) if (isLiteral(v.value)) consts.set(v.name, v.value);
  const bySym = new Map<string, BicepResource>();
  for (const r of file.resources) {
    if (bySym.has(r.symbol)) errors.push({ line: r.line, message: `The symbolic name "${r.symbol}" is declared twice.` });
    bySym.set(r.symbol, r);
  }
  const typeOf = (r: BicepResource) => r.type.toLowerCase();
  const ofType = (ty: string | string[]) => file.resources.filter((r) => [ty].flat().includes(typeOf(r)) && !r.existing && !r.loop && r.body);
  /** Run one resource's mapping, turning a Fail into an error so the rest still imports. */
  const each = (ty: string | string[], fn: (r: BicepResource, body: Obj) => void) => {
    for (const r of ofType(ty)) {
      try { fn(r, r.body!); } catch (e) {
        if (e instanceof Fail) errors.push({ line: e.line, message: `${r.symbol}: ${e.message}` });
        else throw e;
      }
    }
  };
  const nameOf = (r: BicepResource, body: Obj) => str(get(body, "name"), "name", r.line);
  /** The resource a `sym.id` / `sym.name` reference points to, checked against the expected type. */
  const refTo = (v: BicepValue | undefined, ty: string, what: string, line: number): BicepResource => {
    if (v?.k !== "ref") throw new Fail(`${what} should reference a resource declared in this file (e.g. symbol.id)${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
    const target = bySym.get(String(v.path[0]));
    if (!target) throw new Fail(`${what} references "${v.path[0]}", which isn't declared in this file.`, v.line);
    if (typeOf(target) !== ty) throw new Fail(`${what} references ${target.symbol}, a ${target.type}, not a ${ty.split("/").pop()}.`, v.line);
    return target;
  };
  /** A child resource's parent: `parent: sym`, or a 'parent/child' name. */
  const parentOf = (r: BicepResource, body: Obj, parentType: string): { parent?: BicepResource; parentName?: string; name: string } => {
    const name = nameOf(r, body);
    const pv = get(body, "parent");
    if (pv) return { parent: refTo(pv, parentType, "parent", r.line), name };
    const parts = name.split("/");
    if (parts.length === 2) return { parentName: parts[0], name: parts[1] };
    throw new Fail(`a child resource needs "parent: <symbol>" or a name like '<parent>/<child>'.`, r.line);
  };
  const resolveParent = <T extends { name: string }>(r: BicepResource, body: Obj, parentType: string, list: T[], symMap: Map<string, T>, what: string) => {
    const p = parentOf(r, body, parentType);
    const found = p.parent ? symMap.get(p.parent.symbol) : list.find((x) => x.name.toLowerCase() === p.parentName!.toLowerCase());
    if (!found) throw new Fail(`its parent ${what} ${p.parent?.symbol ?? p.parentName} wasn't imported.`, r.line);
    return { parent: found, name: p.name };
  };

  // `existing` resources, looked up in the network the file is deployed into (Learn bicep/existing-resource:
  // "To reference a resource that's outside the current scope, use the scope property").
  const adopted = new Set<string>();
  const adoptedSyms = new Set<string>();
  const scopeOf = (r: BicepResource): PlacementRef | undefined => {
    const v = deref(get(r.body, "scope"));
    if (!v) return { subscriptionId: LAB_SUBSCRIPTION_ID, resourceGroup: LAB_RESOURCE_GROUP };
    if (v.k !== "call" || v.fn !== "resourceGroup" || !v.args.length || v.args.length > 2) return undefined;
    const a = v.args.map((x) => deref(x));
    if (!a.every((x) => x?.k === "str" && !x.interpolated)) return undefined;
    const vals = a.map((x) => (x as { v: string }).v);
    return vals.length === 1 ? { subscriptionId: LAB_SUBSCRIPTION_ID, resourceGroup: vals[0] } : { subscriptionId: vals[0], resourceGroup: vals[1] };
  };
  /** Each `existing` resource of type `ty`: `find` looks it up by name and placement and handles it (false = not found). */
  const eachExisting = (ty: string, find: (r: BicepResource, name: string, sc: PlacementRef) => boolean) => {
    if (!ctx) return;
    for (const r of file.resources) {
      if (!r.existing || typeOf(r) !== ty || !r.body) continue;
      adoptedSyms.add(r.symbol);
      try {
        const name = nameOf(r, r.body);
        const sc = scopeOf(r);
        if (!sc) throw new Fail("scope must be resourceGroup('<name>') or resourceGroup('<subscription id>', '<name>') with literal values.", r.line);
        if (!find(r, name, sc)) throw new Fail(`ResourceNotFound: The Resource '${r.type}/${name}' under resource group '${sc.resourceGroup}' was not found.`, r.line);
      } catch (e) {
        if (e instanceof Fail) errors.push({ line: e.line, message: `${r.symbol}: ${e.message}` });
        else throw e;
      }
    }
  };
  /** Look one up in `from(context)`; a copy joins `list()` (for references by name) and `map` (by symbol). */
  const lookIn = <T extends { id: string; name: string }>(r: BicepResource, name: string, sc: PlacementRef, list: () => T[], from: (c: Topology) => T[] | undefined, map: Map<string, T>) => {
    const found = (from(ctx!) ?? []).find((x) => x.name.toLowerCase() === name.toLowerCase() && samePlacement(placementOf(x), sc));
    if (!found) return false;
    const c = structuredClone(found);
    list().push(c);
    map.set(r.symbol, c);
    adopted.add(c.id);
    return true;
  };
  const adopt = <T extends { id: string; name: string }>(ty: string, list: () => T[], from: (c: Topology) => T[] | undefined, map: Map<string, T>) =>
    eachExisting(ty, (r, name, sc) => lookIn(r, name, sc, list, from, map));
  // Existing public IPs: the simulated address of whatever owns one with that name (exports name them
  // <firewall>-pip, <lb>-<frontend>-pip, <gateway>-pip1 ...: policyResources), so `pip.properties.ipAddress` resolves.
  const existingPip = new Map<string, string>();
  eachExisting(TYPES.pip, (r, name, sc) => {
    const ip = existingPublicIp(ctx!, name, sc);
    if (ip) existingPip.set(r.symbol, ip);
    return !!ip;
  });
  // Simulated addresses for the file's own public IPs stay clear of the existing ones it refers to, so a
  // reference by address (DNAT destination, LNG gatewayIpAddress) can't be mistaken for one of the file's.
  const usedIps = (x: Topology) => new Set([...usedPublicIps(x), ...existingPip.values()]);

  // NSGs
  const nsgBySym = new Map<string, Nsg>();
  const nsgRule = (o: Obj, name: string, line: number): NsgRule => {
    const props = get(o, "properties");
    if (props?.k !== "obj") throw new Fail(`rule ${name} has no properties.`, line);
    const pl = (single: string, multi: string, what: string) => {
      const many = strs(get(props, multi), what, line);
      return many.length ? many.join(",") : optStr(get(props, single), what, line);
    };
    const proto = PROTOCOLS[str(get(props, "protocol"), `rule ${name} protocol`, line).toLowerCase()];
    if (!proto) throw new Fail(`rule ${name}: protocol must be Tcp, Udp, Icmp or * (other protocols, like Esp and Ah, aren't simulated).`, line);
    const direction = str(get(props, "direction"), `rule ${name} direction`, line);
    const access = str(get(props, "access"), `rule ${name} access`, line);
    if (direction !== "Inbound" && direction !== "Outbound") throw new Fail(`rule ${name}: direction must be Inbound or Outbound.`, line);
    if (access !== "Allow" && access !== "Deny") throw new Fail(`rule ${name}: access must be Allow or Deny.`, line);
    if (get(props, "sourceApplicationSecurityGroups") || get(props, "destinationApplicationSecurityGroups")) throw new Fail(`rule ${name}: application security groups aren't simulated yet.`, line);
    const rule: NsgRule = {
      name, priority: num(get(props, "priority"), `rule ${name} priority`, line), direction, access, protocol: proto,
      source: pl("sourceAddressPrefix", "sourceAddressPrefixes", `rule ${name} source`) ?? "*",
      destination: pl("destinationAddressPrefix", "destinationAddressPrefixes", `rule ${name} destination`) ?? "*",
      destinationPorts: pl("destinationPortRange", "destinationPortRanges", `rule ${name} destination ports`) ?? "*",
    };
    const sp = pl("sourcePortRange", "sourcePortRanges", `rule ${name} source ports`);
    if (sp && sp !== "*") rule.sourcePorts = sp;
    return rule;
  };
  each(TYPES.nsg, (r, body) => {
    const name = nameOf(r, body);
    const nsg: Nsg = { id: `bi-nsg-${slug(name)}`, name, rules: [] };
    for (const o of objs(get(body, "properties", "securityRules"), "securityRules")) nsg.rules.push(nsgRule(o, str(get(o, "name"), "rule name", o.line), o.line));
    t.nsgs.push(nsg);
    nsgBySym.set(r.symbol, nsg);
  });
  adopt(TYPES.nsg, () => t.nsgs, (c) => c.nsgs, nsgBySym);
  each(TYPES.nsgRule, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.nsg, t.nsgs, nsgBySym, "NSG");
    parent.rules.push(nsgRule(body, name, r.line));
  });

  // Route tables
  const rtBySym = new Map<string, RouteTable>();
  const route = (o: Obj, name: string, line: number) => {
    const props = get(o, "properties");
    if (props?.k !== "obj") throw new Fail(`route ${name} has no properties.`, line);
    const hop = HOPS[str(get(props, "nextHopType"), `route ${name} nextHopType`, line).toLowerCase()];
    if (!hop) throw new Fail(`route ${name}: nextHopType must be VirtualAppliance, Internet, None, VnetLocal or VirtualNetworkGateway.`, line);
    const x = { name, prefix: str(get(props, "addressPrefix"), `route ${name} addressPrefix`, line), nextHopType: hop } as RouteTable["routes"][number];
    const ip = optStr(get(props, "nextHopIpAddress"), `route ${name} nextHopIpAddress`, line);
    if (ip) x.nextHopIp = ip;
    return x;
  };
  each(TYPES.rt, (r, body) => {
    const name = nameOf(r, body);
    const rt: RouteTable = { id: `bi-rt-${slug(name)}`, name, routes: [] };
    if (bool(get(body, "properties", "disableBgpRoutePropagation"), "disableBgpRoutePropagation")) rt.disableBgpRoutePropagation = true;
    for (const o of objs(get(body, "properties", "routes"), "routes")) rt.routes.push(route(o, str(get(o, "name"), "route name", o.line), o.line));
    t.routeTables.push(rt);
    rtBySym.set(r.symbol, rt);
  });
  adopt(TYPES.rt, () => t.routeTables, (c) => c.routeTables, rtBySym);
  each(TYPES.route, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.rt, t.routeTables, rtBySym, "route table");
    parent.routes.push(route(body, name, r.line));
  });

  // VNets and subnets
  const vnetBySym = new Map<string, VNet>();
  const subnetBySym = new Map<string, Subnet>();
  // Subnet -> NAT gateway symbol; resolved once the NAT gateways are read (they're mapped last).
  const natPending: { subnet: Subnet; symbol: string; line: number }[] = [];
  const subnet = (vnet: VNet, name: string, props: BicepValue | undefined, line: number): Subnet => {
    if (props?.k !== "obj") throw new Fail(`subnet ${name} has no properties.`, line);
    const prefixes = strs(get(props, "addressPrefixes"), `subnet ${name} addressPrefixes`, line);
    if (prefixes.length > 1) throw new Fail(`subnet ${name}: more than one address prefix isn't simulated.`, line);
    const s: Subnet = { id: `bi-snet-${slug(vnet.name)}-${slug(name)}`, name, prefix: prefixes[0] ?? str(get(props, "addressPrefix"), `subnet ${name} addressPrefix`, line) };
    const nsg = get(props, "networkSecurityGroup", "id");
    if (nsg) s.nsgId = nsgBySym.get(refTo(nsg, TYPES.nsg, `subnet ${name} networkSecurityGroup`, line).symbol)?.id;
    const rt = get(props, "routeTable", "id");
    if (rt) s.routeTableId = rtBySym.get(refTo(rt, TYPES.rt, `subnet ${name} routeTable`, line).symbol)?.id;
    const ngRef = get(props, "natGateway", "id");
    if (ngRef) natPending.push({ subnet: s, symbol: refTo(ngRef, TYPES.ng, `subnet ${name} natGateway`, line).symbol, line });
    const doa = bool(get(props, "defaultOutboundAccess"), "defaultOutboundAccess");
    if (doa !== undefined) s.defaultOutboundAccess = doa;
    // Learn dns-private-resolver-get-started-bicep: delegations [{ name, properties.serviceName }].
    const dels = objs(get(props, "delegations"), `subnet ${name} delegations`).map((d) => str(get(d, "properties", "serviceName"), `subnet ${name} delegation serviceName`, d.line));
    if (dels.length) s.delegations = dels;
    const pen = optStr(get(props, "privateEndpointNetworkPolicies"), "privateEndpointNetworkPolicies", line);
    if (pen) {
      const v = PE_POLICIES.find((x) => x.toLowerCase() === pen.toLowerCase());
      if (!v) throw new Fail(`subnet ${name}: privateEndpointNetworkPolicies must be one of ${PE_POLICIES.join(", ")}.`, line);
      if (v !== "Disabled") s.privateEndpointNetworkPolicies = v;
    }
    return s;
  };
  each(TYPES.vnet, (r, body) => {
    const name = nameOf(r, body);
    const spaces = strs(get(body, "properties", "addressSpace", "addressPrefixes"), "addressSpace.addressPrefixes", r.line);
    if (!spaces.length) throw new Fail("a virtual network needs addressSpace.addressPrefixes.", r.line);
    const v: VNet = { id: `bi-vnet-${slug(name)}`, name, addressSpaces: spaces, subnets: [] };
    const dns = strs(get(body, "properties", "dhcpOptions", "dnsServers"), "dhcpOptions.dnsServers", r.line);
    if (dns.length) v.dnsServers = dns;
    for (const o of objs(get(body, "properties", "subnets"), "subnets")) v.subnets.push(subnet(v, str(get(o, "name"), "subnet name", o.line), get(o, "properties"), o.line));
    t.vnets.push(v);
    vnetBySym.set(r.symbol, v);
  });
  adopt(TYPES.vnet, () => t.vnets, (c) => c.vnets, vnetBySym);
  each(TYPES.subnet, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.vnet, t.vnets, vnetBySym, "virtual network");
    const s = subnet(parent, name, get(body, "properties"), r.line);
    parent.subnets.push(s);
    subnetBySym.set(r.symbol, s);
  });
  each(TYPES.peering, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.vnet, t.vnets, vnetBySym, "virtual network");
    const remote = vnetBySym.get(refTo(get(body, "properties", "remoteVirtualNetwork", "id"), TYPES.vnet, "remoteVirtualNetwork", r.line).symbol);
    if (!remote) throw new Fail("the remote virtual network wasn't imported.", r.line);
    const p: PeeringLink = { id: `bi-peer-${slug(parent.name)}-${slug(remote.name)}`, name, localVnetId: parent.id, remoteVnetId: remote.id };
    if (bool(get(body, "properties", "allowVirtualNetworkAccess"), "allowVirtualNetworkAccess") === false) p.allowVirtualNetworkAccess = false;
    if (bool(get(body, "properties", "allowForwardedTraffic"), "allowForwardedTraffic")) p.allowForwardedTraffic = true;
    if (bool(get(body, "properties", "allowGatewayTransit"), "allowGatewayTransit")) p.allowGatewayTransit = true;
    if (bool(get(body, "properties", "useRemoteGateways"), "useRemoteGateways")) p.useRemoteGateways = true;
    t.peerings.push(p);
  });

  /**
   * A subnet reference: resourceId('Microsoft.Network/virtualNetworks/subnets', vnet.name, 'snet'),
   * a subnet resource's .id, or vnet.properties.subnets[i].id.
   */
  const subnetRef = (v: BicepValue | undefined, what: string, line: number): { vnet: VNet; subnet: Subnet } => {
    if (v?.k === "call" && v.fn === "resourceId" && v.args.length === 3 && v.args[0].k === "str" && v.args[0].v.toLowerCase() === TYPES.subnet) {
      const [, vn, sn] = v.args;
      let vnet: VNet | undefined;
      if (vn.k === "ref") vnet = vnetBySym.get(refTo(vn, TYPES.vnet, what, line).symbol);
      else if (vn.k === "str" && !vn.interpolated) vnet = t.vnets.find((x) => x.name.toLowerCase() === vn.v.toLowerCase());
      if (!vnet) throw new Fail(`${what}: virtual network ${show(vn)} isn't in this file.`, v.line);
      const name = str(sn, `${what} subnet name`, line);
      const s = vnet.subnets.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!s) throw new Fail(`${what}: ${vnet.name} has no subnet called ${name}.`, v.line);
      return { vnet, subnet: s };
    }
    // '${vnet.id}/subnets/<name>', the form Learn's DNS Private Resolver quickstart uses.
    const m = v?.k === "str" && v.interpolated ? /^\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\.id\s*\}\/subnets\/(.+)$/.exec(v.v) : null;
    if (m && v?.k === "str") {
      const target = bySym.get(m[1]);
      const vnet = target && typeOf(target) === TYPES.vnet ? vnetBySym.get(target.symbol) : undefined;
      if (!vnet) throw new Fail(`${what}: ${m[1]} isn't a virtual network declared in this file.`, v.line);
      const name = str({ k: "str", v: m[2], interpolated: m[2].includes("${"), line: v.line }, `${what} subnet name`, line);
      const s = vnet.subnets.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!s) throw new Fail(`${what}: ${vnet.name} has no subnet called ${name}.`, v.line);
      return { vnet, subnet: s };
    }
    if (v?.k === "ref") {
      const target = bySym.get(String(v.path[0]));
      if (target && typeOf(target) === TYPES.subnet) {
        const s = subnetBySym.get(target.symbol);
        const vnet = t.vnets.find((x) => x.subnets.includes(s!));
        if (s && vnet) return { vnet, subnet: s };
      }
      if (target && typeOf(target) === TYPES.vnet && v.path[1] === "properties" && v.path[2] === "subnets" && typeof v.path[3] === "number") {
        const vnet = vnetBySym.get(target.symbol);
        const s = vnet?.subnets[v.path[3]];
        if (vnet && s) return { vnet, subnet: s };
      }
    }
    throw new Fail(`${what} should be resourceId('Microsoft.Network/virtualNetworks/subnets', <vnet>.name, '<subnet>') or a subnet declared in this file${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
  };

  // NICs and VMs. A NIC on its own isn't a test machine; it becomes one through the VM that uses it.
  const nicBySym = new Map<string, { name: string; vm: Omit<Vm, "id" | "name">; pools: BicepValue[]; agwPools: BicepValue[]; natRules: BicepValue[] }>();
  each(TYPES.nic, (r, body) => {
    const name = nameOf(r, body);
    const cfgs = objs(get(body, "properties", "ipConfigurations"), "ipConfigurations");
    if (cfgs.length !== 1) throw new Fail(`network interface ${name}: exactly one IP configuration is simulated (found ${cfgs.length}).`, r.line);
    const ip = get(cfgs[0], "properties");
    if (ip?.k !== "obj") throw new Fail(`network interface ${name}: the IP configuration has no properties.`, r.line);
    if (get(ip, "publicIPAddress")) notes.push(`${name}: public IP addresses on VMs aren't simulated, so it was left off.`);
    const vm: Omit<Vm, "id" | "name"> = { os: "Linux", subnetId: subnetRef(get(ip, "subnet", "id"), `network interface ${name} subnet`, r.line).subnet.id };
    if (optStr(get(ip, "privateIPAllocationMethod"), "privateIPAllocationMethod", r.line)?.toLowerCase() === "static") vm.privateIp = str(get(ip, "privateIPAddress"), `network interface ${name} privateIPAddress`, r.line);
    if (bool(get(body, "properties", "enableIPForwarding"), "enableIPForwarding")) vm.ipForwarding = true;
    const nsg = get(body, "properties", "networkSecurityGroup", "id");
    if (nsg) vm.nicNsgId = nsgBySym.get(refTo(nsg, TYPES.nsg, `network interface ${name} networkSecurityGroup`, r.line).symbol)?.id;
    const dns = strs(get(body, "properties", "dnsSettings", "dnsServers"), "dnsSettings.dnsServers", r.line);
    if (dns.length) vm.nicDnsServers = dns;
    const pv = deref(get(ip, "loadBalancerBackendAddressPools"));
    if (pv !== undefined && pv.k !== "arr") throw new Fail(`network interface ${name}: loadBalancerBackendAddressPools must be an array.`, pv.line);
    const pools = (pv?.k === "arr" ? pv.items : []).map((x) => {
      if (x.k !== "obj" || !get(x, "id")) throw new Fail(`network interface ${name}: each load balancer pool needs an id.`, x.line);
      return get(x, "id")!;
    });
    const av = deref(get(ip, "applicationGatewayBackendAddressPools"));
    if (av !== undefined && av.k !== "arr") throw new Fail(`network interface ${name}: applicationGatewayBackendAddressPools must be an array.`, av.line);
    const agwPools = (av?.k === "arr" ? av.items : []).map((x) => {
      if (x.k !== "obj" || !get(x, "id")) throw new Fail(`network interface ${name}: each application gateway pool needs an id.`, x.line);
      return get(x, "id")!;
    });
    const nv = deref(get(ip, "loadBalancerInboundNatRules"));
    if (nv !== undefined && nv.k !== "arr") throw new Fail(`network interface ${name}: loadBalancerInboundNatRules must be an array.`, nv.line);
    const natRules = (nv?.k === "arr" ? nv.items : []).map((x) => {
      if (x.k !== "obj" || !get(x, "id")) throw new Fail(`network interface ${name}: each inbound NAT rule needs an id.`, x.line);
      return get(x, "id")!;
    });
    nicBySym.set(r.symbol, { name, vm, pools, agwPools, natRules });
  });
  const usedNics = new Set<string>();
  const vmByNic = new Map<string, Vm>();
  each(TYPES.vm, (r, body) => {
    const name = nameOf(r, body);
    const nics = objs(get(body, "properties", "networkProfile", "networkInterfaces"), "networkInterfaces");
    if (nics.length !== 1) throw new Fail(`virtual machine ${name}: exactly one network interface is simulated (found ${nics.length}).`, r.line);
    const nicRes = refTo(get(nics[0], "id"), TYPES.nic, `virtual machine ${name} network interface`, r.line);
    const nic = nicBySym.get(nicRes.symbol);
    if (!nic) throw new Fail(`its network interface ${nicRes.symbol} wasn't imported.`, r.line);
    if (usedNics.has(nicRes.symbol)) throw new Fail(`network interface ${nic.name} is already attached to another VM.`, r.line);
    usedNics.add(nicRes.symbol);
    const publisher = get(body, "properties", "storageProfile", "imageReference", "publisher");
    const windows = (publisher?.k === "str" && /windows/i.test(publisher.v)) || !!get(body, "properties", "osProfile", "windowsConfiguration");
    const vm: Vm = { id: `bi-vm-${slug(name)}`, name, ...nic.vm, os: windows ? "Windows" : "Linux" };
    t.vms.push(vm);
    vmByNic.set(nicRes.symbol, vm);
  });
  for (const [sym, nic] of nicBySym) if (!usedNics.has(sym)) notes.push(`Network interface ${nic.name} isn't attached to a VM, so it wasn't imported.`);

  // Firewall policies, rule collection groups and firewalls
  const policyBySym = new Map<string, FirewallPolicy>();
  const pips = new Set(ofType(TYPES.pip).map((r) => r.symbol));
  const dnatDest = new Map<string, { policy: FirewallPolicy; rule: FirewallNatRule; pipSym: string }[]>();
  each(TYPES.policy, (r, body) => {
    const name = nameOf(r, body);
    const p: FirewallPolicy = { id: `bi-afwp-${slug(name)}`, name, ruleCollectionGroups: [] };
    const tier = get(body, "properties", "sku", "tier");
    if (tier?.k === "str" && tier.v !== "Standard") notes.push(`${name}: the ${tier.v} tier isn't simulated; imported as Standard.`);
    const dns = get(body, "properties", "dnsSettings");
    if (dns?.k === "obj") {
      const servers = strs(get(dns, "servers"), "dnsSettings.servers", r.line);
      const proxy = bool(get(dns, "enableProxy"), "dnsSettings.enableProxy");
      if (servers.length || proxy) p.dnsSettings = { ...(servers.length ? { servers } : {}), ...(proxy ? { enableProxy: true } : {}) };
    }
    t.firewallPolicies!.push(p);
    policyBySym.set(r.symbol, p);
  });
  adopt(TYPES.policy, () => (t.firewallPolicies ??= []), (c) => c.firewallPolicies, policyBySym);
  const protos = <T extends string>(v: BicepValue | undefined, allowed: T[], what: string, line: number): T[] =>
    strs(v, what, line).map((x) => {
      const m = allowed.find((a) => a.toLowerCase() === x.toLowerCase());
      if (!m) throw new Fail(`${what}: ${x} isn't one of ${allowed.join(", ")}.`, line);
      return m;
    });
  each(TYPES.rcg, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.policy, t.firewallPolicies!, policyBySym, "firewall policy");
    const collections: FirewallRuleCollection[] = [];
    for (const c of objs(get(body, "properties", "ruleCollections"), "ruleCollections")) {
      const cname = str(get(c, "name"), "rule collection name", c.line);
      const priority = num(get(c, "priority"), `${cname} priority`, c.line);
      const ctype = str(get(c, "ruleCollectionType"), `${cname} ruleCollectionType`, c.line);
      const action = str(get(c, "action", "type"), `${cname} action`, c.line);
      const rules = objs(get(c, "rules"), `${cname} rules`);
      if (ctype === "FirewallPolicyNatRuleCollection") {
        const nat: FirewallNatRule[] = rules.map((x) => {
          const rn = str(get(x, "name"), "rule name", x.line);
          const dests = get(x, "destinationAddresses");
          const destItem = dests?.k === "arr" && dests.items.length === 1 ? dests.items[0] : undefined;
          if (!destItem) throw new Fail(`DNAT rule ${rn} needs exactly one destination address (the firewall's public IP).`, x.line);
          const rule: FirewallNatRule = {
            name: rn, sourceAddresses: strs(get(x, "sourceAddresses"), `${rn} sourceAddresses`, x.line), protocols: protos(get(x, "ipProtocols"), ["Tcp", "Udp"], `${rn} ipProtocols`, x.line),
            destinationAddress: "", destinationPort: num(firstItem(get(x, "destinationPorts")), `${rn} destinationPorts`, x.line),
            translatedAddress: str(get(x, "translatedAddress"), `${rn} translatedAddress`, x.line), translatedPort: num(get(x, "translatedPort"), `${rn} translatedPort`, x.line),
          };
          if (destItem.k === "ref" && (pips.has(String(destItem.path[0])) || existingPip.has(String(destItem.path[0])))) {
            const list = dnatDest.get(String(destItem.path[0])) ?? [];
            list.push({ policy: parent, rule, pipSym: String(destItem.path[0]) });
            dnatDest.set(String(destItem.path[0]), list);
          } else rule.destinationAddress = str(destItem, `${rn} destination address`, x.line);
          return rule;
        });
        collections.push({ kind: "Dnat", name: cname, priority, rules: nat });
        continue;
      }
      if (ctype !== "FirewallPolicyFilterRuleCollection") throw new Fail(`${cname}: ruleCollectionType ${ctype} isn't known.`, c.line);
      if (action !== "Allow" && action !== "Deny") throw new Fail(`${cname}: action must be Allow or Deny.`, c.line);
      const kinds = new Set(rules.map((x) => str(get(x, "ruleType"), "ruleType", x.line)));
      if (kinds.size > 1) throw new Fail(`${cname}: a rule collection holds one rule type (found ${[...kinds].join(", ")}).`, c.line);
      if (kinds.has("ApplicationRule")) {
        const app: FirewallApplicationRule[] = rules.map((x) => {
          const rn = str(get(x, "name"), "rule name", x.line);
          return {
            name: rn, sourceAddresses: strs(get(x, "sourceAddresses"), `${rn} sourceAddresses`, x.line), targetFqdns: strs(get(x, "targetFqdns"), `${rn} targetFqdns`, x.line),
            protocols: objs(get(x, "protocols"), `${rn} protocols`).map((pr) => {
              const type = str(get(pr, "protocolType"), "protocolType", pr.line);
              if (type !== "Http" && type !== "Https") throw new Fail(`${rn}: protocolType ${type} isn't simulated (Http or Https).`, pr.line);
              return { type, port: num(get(pr, "port"), "port", pr.line) };
            }),
          };
        });
        collections.push({ kind: "Application", name: cname, priority, action, rules: app });
      } else {
        const net: FirewallNetworkRule[] = rules.map((x) => {
          const rn = str(get(x, "name"), "rule name", x.line);
          if (kinds.size && !kinds.has("NetworkRule")) throw new Fail(`${rn}: ruleType must be NetworkRule or ApplicationRule.`, x.line);
          const rule: FirewallNetworkRule = {
            name: rn, protocols: protos<FwNetProtocol>(get(x, "ipProtocols"), ["Tcp", "Udp", "Icmp", "Any"], `${rn} ipProtocols`, x.line),
            sourceAddresses: strs(get(x, "sourceAddresses"), `${rn} sourceAddresses`, x.line), destinationAddresses: strs(get(x, "destinationAddresses"), `${rn} destinationAddresses`, x.line),
            destinationPorts: strs(get(x, "destinationPorts"), `${rn} destinationPorts`, x.line),
          };
          const fqdns = strs(get(x, "destinationFqdns"), `${rn} destinationFqdns`, x.line);
          if (fqdns.length) rule.destinationFqdns = fqdns;
          return rule;
        });
        collections.push({ kind: "Network", name: cname, priority, action, rules: net });
      }
    }
    parent.ruleCollectionGroups.push({ name, priority: num(get(body, "properties", "priority"), "priority", r.line), collections });
  });
  const pipFor = new Map<string, string>();
  let nextPip = 10;
  each(TYPES.fw, (r, body) => {
    const name = nameOf(r, body);
    const cfgs = objs(get(body, "properties", "ipConfigurations"), "ipConfigurations");
    if (cfgs.length !== 1) throw new Fail(`firewall ${name}: exactly one IP configuration is simulated (found ${cfgs.length}).`, r.line);
    const loc = subnetRef(get(cfgs[0], "properties", "subnet", "id"), `firewall ${name} subnet`, r.line);
    const pipRef = get(cfgs[0], "properties", "publicIPAddress", "id");
    const pipSym = pipRef ? refTo(pipRef, TYPES.pip, `firewall ${name} publicIPAddress`, r.line).symbol : undefined;
    const fw: Firewall = { id: `bi-afw-${slug(name)}`, name, subnetId: loc.subnet.id, publicIp: (() => { while (usedIps(t).has(`203.0.113.${nextPip}`)) nextPip++; return `203.0.113.${nextPip++}`; })() };
    const pol = get(body, "properties", "firewallPolicy", "id");
    if (pol) fw.policyId = policyBySym.get(refTo(pol, TYPES.policy, `firewall ${name} firewallPolicy`, r.line).symbol)?.id;
    else notes.push(`Firewall ${name} has no firewall policy (classic rules aren't simulated), so it denies everything.`);
    if (pipSym) pipFor.set(pipSym, fw.publicIp);
    t.firewalls!.push(fw);
  });
  if (t.firewalls!.length) notes.push(`Azure assigns public IPs at deployment, so the firewall(s) got simulated ones: ${t.firewalls!.map((f) => `${f.name} ${f.publicIp}`).join(", ")}.`);
  adopt(TYPES.fw, () => t.firewalls!, (c) => c.firewalls, new Map<string, Firewall>());
  for (const [pipSym, list] of dnatDest) {
    const ip = pipFor.get(pipSym) ?? existingPip.get(pipSym);
    for (const x of list) {
      if (ip) x.rule.destinationAddress = ip;
      else errors.push({ line: bySym.get(pipSym)!.line, message: `DNAT rule ${x.rule.name} in ${x.policy.name} points at public IP ${pipSym}, which no firewall in this file uses.` });
    }
  }

  // Private DNS
  const zoneBySym = new Map<string, PrivateDnsZone>();
  each(TYPES.zone, (r, body) => {
    const name = nameOf(r, body);
    const z: PrivateDnsZone = { id: `bi-pdz-${slug(name)}`, name, records: [], links: [] };
    t.privateDnsZones!.push(z);
    zoneBySym.set(r.symbol, z);
  });
  adopt(TYPES.zone, () => (t.privateDnsZones ??= []), (c) => c.privateDnsZones, zoneBySym);
  // A and CNAME record sets in file order.
  const record = (r: BicepResource, body: Obj) => {
    const type = typeOf(r) === TYPES.zoneA ? "A" : "CNAME";
    const { parent, name } = resolveParent(r, body, TYPES.zone, t.privateDnsZones!, zoneBySym, "private DNS zone");
    const rec: DnsRecordSet = { name, type, values: [] };
    const ttl = get(body, "properties", "ttl");
    if (ttl) rec.ttl = num(ttl, "ttl", r.line);
    if (type === "A") rec.values = objs(get(body, "properties", "aRecords"), "aRecords").map((a) => str(get(a, "ipv4Address"), "ipv4Address", a.line));
    else rec.values = [str(get(body, "properties", "cnameRecord", "cname"), "cnameRecord.cname", r.line)];
    parent.records.push(rec);
  };
  each([TYPES.zoneA, TYPES.zoneCname], record);
  each(TYPES.zoneLink, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.zone, t.privateDnsZones!, zoneBySym, "private DNS zone");
    const vnet = vnetBySym.get(refTo(get(body, "properties", "virtualNetwork", "id"), TYPES.vnet, "virtualNetwork", r.line).symbol);
    if (!vnet) throw new Fail("its virtual network wasn't imported.", r.line);
    const link: PrivateDnsZone["links"][number] = { name, vnetId: vnet.id };
    if (bool(get(body, "properties", "registrationEnabled"), "registrationEnabled")) link.registrationEnabled = true;
    const rp = optStr(get(body, "properties", "resolutionPolicy"), "resolutionPolicy", r.line);
    if (rp && rp !== "Default" && rp !== "NxDomainRedirect") throw new Fail("resolutionPolicy must be Default or NxDomainRedirect.", r.line);
    if (rp === "NxDomainRedirect") link.resolutionPolicy = rp;
    parent.links.push(link);
  });

  // Storage and private endpoints
  const stBySym = new Map<string, StorageAccount>();
  each(TYPES.storage, (r, body) => {
    const name = nameOf(r, body);
    const sa: StorageAccount = { id: `bi-st-${slug(name)}`, name };
    const pna = optStr(get(body, "properties", "publicNetworkAccess"), "publicNetworkAccess", r.line);
    if (pna && pna !== "Enabled" && pna !== "Disabled") throw new Fail("publicNetworkAccess must be Enabled or Disabled.", r.line);
    if (pna === "Disabled") sa.publicNetworkAccess = "Disabled";
    t.storageAccounts!.push(sa);
    stBySym.set(r.symbol, sa);
  });
  adopt(TYPES.storage, () => (t.storageAccounts ??= []), (c) => c.storageAccounts, stBySym);
  const peBySym = new Map<string, PrivateEndpoint>();
  each(TYPES.pe, (r, body) => {
    const name = nameOf(r, body);
    const loc = subnetRef(get(body, "properties", "subnet", "id"), `private endpoint ${name} subnet`, r.line);
    const conns = objs(get(body, "properties", "privateLinkServiceConnections"), "privateLinkServiceConnections");
    if (conns.length !== 1) throw new Fail(`private endpoint ${name}: exactly one private link service connection is simulated.`, r.line);
    const sa = stBySym.get(refTo(get(conns[0], "properties", "privateLinkServiceId"), TYPES.storage, "privateLinkServiceId", r.line).symbol);
    if (!sa) throw new Fail("its storage account wasn't imported.", r.line);
    const groups = strs(get(conns[0], "properties", "groupIds"), "groupIds", r.line);
    if (groups.length !== 1 || groups[0] !== "blob") throw new Fail(`private endpoint ${name}: only the blob sub-resource is simulated (groupIds: [ 'blob' ]).`, r.line);
    const pe: PrivateEndpoint = { id: `bi-pe-${slug(name)}`, name, subnetId: loc.subnet.id, storageAccountId: sa.id, subresource: "blob" };
    const ipc = objs(get(body, "properties", "ipConfigurations"), "ipConfigurations")[0];
    const ip = ipc ? optStr(get(ipc, "properties", "privateIPAddress"), "privateIPAddress", r.line) : undefined;
    if (ip) pe.privateIp = ip;
    t.privateEndpoints!.push(pe);
    peBySym.set(r.symbol, pe);
  });
  each(TYPES.zoneGroup, (r, body) => {
    const { parent } = resolveParent(r, body, TYPES.pe, t.privateEndpoints!, peBySym, "private endpoint");
    parent.privateDnsZoneIds = objs(get(body, "properties", "privateDnsZoneConfigs"), "privateDnsZoneConfigs").map((c) => {
      const z = zoneBySym.get(refTo(get(c, "properties", "privateDnsZoneId"), TYPES.zone, "privateDnsZoneId", c.line).symbol);
      if (!z) throw new Fail("its private DNS zone wasn't imported.", c.line);
      return z.id;
    });
  });

  // Load balancers (Standard, internal frontends). Rules and NICs name the load balancer's children
  // by resourceId('Microsoft.Network/loadBalancers/<child>', '<lb>', '<name>') or <lb>.properties.<child>[i].id.
  const lbBySym = new Map<string, LoadBalancer>();
  const lbChild = (v0: BicepValue | undefined, child: string, what: string, line: number, self?: LoadBalancer): { lb: LoadBalancer; name: string } => {
    const v = deref(v0);
    const childList = (lb: LoadBalancer) => (child === "frontendIPConfigurations" ? lb.frontends : child === "backendAddressPools" ? lb.backendPools : child === "inboundNatRules" ? lb.inboundNatRules ?? [] : lb.probes) as { name: string }[];
    if (v?.k === "call" && v.fn === "resourceId" && v.args.length === 3 && deref(v.args[0])?.k === "str" && (deref(v.args[0]) as { v: string }).v.toLowerCase() === `microsoft.network/loadbalancers/${child.toLowerCase()}`) {
      const lbArg = v.args[1];
      let lb: LoadBalancer | undefined;
      if (lbArg.k === "ref" && lbBySym.has(String(lbArg.path[0])) && lbArg.path[1] === "name") lb = lbBySym.get(String(lbArg.path[0]));
      else {
        const lbName = str(lbArg, `${what} load balancer name`, line);
        lb = self && self.name.toLowerCase() === lbName.toLowerCase() ? self : t.loadBalancers!.find((x) => x.name.toLowerCase() === lbName.toLowerCase());
        // resourceId('<sub>', '<group>', ...) names one in another resource group (exports write it for NICs whose
        // load balancer is elsewhere): with a context, it's looked up there like an `existing` resource.
        const sc = resourceIdScope(v);
        if (!lb && ctx) {
          const found = (ctx.loadBalancers ?? []).find((x) => x.name.toLowerCase() === lbName.toLowerCase() && samePlacement(placementOf(x), sc));
          if (!found) throw new Fail(`ResourceNotFound: The Resource 'Microsoft.Network/loadBalancers/${lbName}' under resource group '${sc.resourceGroup}' was not found.`, v.line);
          lb = structuredClone(found);
          t.loadBalancers!.push(lb);
          adopted.add(lb.id);
        }
        if (!lb) throw new Fail(`${what}: load balancer ${lbName} isn't in this file.`, v.line);
      }
      const name = str(v.args[2], `${what} name`, line);
      const found = childList(lb!).find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!found) throw new Fail(`${what}: ${lb!.name} has no ${child} entry called ${name}.`, v.line);
      return { lb: lb!, name: found.name };
    }
    if (v?.k === "ref" && lbBySym.has(String(v.path[0])) && v.path[1] === "properties" && String(v.path[2]).toLowerCase() === child.toLowerCase() && typeof v.path[3] === "number") {
      const lb = lbBySym.get(String(v.path[0]))!;
      const found = childList(lb)[v.path[3]];
      if (!found) throw new Fail(`${what}: ${lb.name} has no ${child}[${v.path[3]}].`, v.line);
      return { lb, name: found.name };
    }
    throw new Fail(`${what} should be resourceId('Microsoft.Network/loadBalancers/${child}', '<load balancer>', '<name>')${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
  };
  each(TYPES.lb, (r, body) => {
    const name = nameOf(r, body);
    const sku = get(body, "sku", "name");
    if (sku?.k === "str" && sku.v !== "Standard") notes.push(`${name}: the ${sku.v} SKU isn't simulated (Basic was retired in September 2025); imported as Standard.`);
    const props = get(body, "properties");
    const lb: LoadBalancer = { id: `bi-lb-${slug(name)}`, name, frontends: [], backendPools: [], probes: [], rules: [] };
    for (const f of objs(get(props as Obj, "frontendIPConfigurations"), "frontendIPConfigurations")) {
      const fname = str(get(f, "name"), "frontend name", f.line);
      const fp = get(f, "properties");
      if (fp?.k !== "obj") throw new Fail(`frontend ${fname} has no properties.`, f.line);
      const pipRef = get(fp, "publicIPAddress", "id");
      if (pipRef) {
        const pipSym = refTo(pipRef, TYPES.pip, `frontend ${fname} publicIPAddress`, f.line).symbol;
        const used = usedIps(t);
        lb.frontends.forEach((x) => x.publicIp && used.add(x.publicIp));
        lb.frontends.push({ name: fname, publicIp: nextPublicIp(used) });
        pipFor.set(pipSym, lb.frontends[lb.frontends.length - 1].publicIp!);
        continue;
      }
      if (get(fp, "publicIPAddress")) throw new Fail(`frontend ${fname}: publicIPAddress should be { id: <public IP resource>.id }.`, f.line);
      const loc = subnetRef(get(fp, "subnet", "id"), `frontend ${fname} subnet`, f.line);
      const fe: LoadBalancer["frontends"][number] = { name: fname, subnetId: loc.subnet.id };
      if (optStr(get(fp, "privateIPAllocationMethod"), "privateIPAllocationMethod", f.line)?.toLowerCase() === "static") fe.privateIp = str(get(fp, "privateIPAddress"), `frontend ${fname} privateIPAddress`, f.line);
      lb.frontends.push(fe);
    }
    for (const p of objs(get(props as Obj, "backendAddressPools"), "backendAddressPools")) {
      if (objs(get(p, "properties", "loadBalancerBackendAddresses"), "loadBalancerBackendAddresses").length) throw new Fail("IP-based backend pools aren't simulated: put the pool on each VM's network interface.", p.line);
      lb.backendPools.push({ name: str(get(p, "name"), "backend pool name", p.line), vmIds: [] });
    }
    for (const p of objs(get(props as Obj, "probes"), "probes")) {
      const pname = str(get(p, "name"), "probe name", p.line);
      const proto = str(get(p, "properties", "protocol"), `probe ${pname} protocol`, p.line);
      const protocol = (["Tcp", "Http", "Https"] as LbProbeProtocol[]).find((x) => x.toLowerCase() === proto.toLowerCase());
      if (!protocol) throw new Fail(`probe ${pname}: protocol must be Tcp, Http or Https.`, p.line);
      const probe: LoadBalancer["probes"][number] = { name: pname, protocol, port: num(get(p, "properties", "port"), `probe ${pname} port`, p.line) };
      const path = optStr(get(p, "properties", "requestPath"), "requestPath", p.line);
      if (path && protocol !== "Tcp") probe.requestPath = path;
      lb.probes.push(probe);
    }
    for (const x of objs(get(props as Obj, "loadBalancingRules"), "loadBalancingRules")) {
      const rname = str(get(x, "name"), "rule name", x.line);
      const rp = get(x, "properties");
      if (rp?.k !== "obj") throw new Fail(`rule ${rname} has no properties.`, x.line);
      const proto = str(get(rp, "protocol"), `rule ${rname} protocol`, x.line);
      const protocol = (["Tcp", "Udp", "All"] as const).find((y) => y.toLowerCase() === proto.toLowerCase());
      if (!protocol) throw new Fail(`rule ${rname}: protocol must be Tcp, Udp or All.`, x.line);
      if (bool(get(rp, "enableFloatingIP"), "enableFloatingIP")) notes.push(`${name}/${rname}: floating IP isn't simulated yet, so it was left off.`);
      const probe = get(rp, "probe", "id");
      if (!probe) throw new Fail(`rule ${rname}: a health probe is required in the simulator.`, x.line);
      lb.rules.push({
        name: rname, protocol,
        frontend: lbChild(get(rp, "frontendIPConfiguration", "id"), "frontendIPConfigurations", `rule ${rname} frontendIPConfiguration`, x.line, lb).name,
        backendPool: lbChild(get(rp, "backendAddressPool", "id"), "backendAddressPools", `rule ${rname} backendAddressPool`, x.line, lb).name,
        probe: lbChild(probe, "probes", `rule ${rname} probe`, x.line, lb).name,
        frontendPort: num(get(rp, "frontendPort"), `rule ${rname} frontendPort`, x.line), backendPort: num(get(rp, "backendPort"), `rule ${rname} backendPort`, x.line),
        ...(bool(get(rp, "disableOutboundSnat"), "disableOutboundSnat") ? { disableOutboundSnat: true } : {}),
      });
    }
    // Outbound rules (template reference: allocatedOutboundPorts 0 = default allocation, idle timeout default 4).
    for (const x of objs(get(props as Obj, "outboundRules"), "outboundRules")) {
      const oname = str(get(x, "name"), "outbound rule name", x.line);
      const op = get(x, "properties");
      if (op?.k !== "obj") throw new Fail(`outbound rule ${oname} has no properties.`, x.line);
      const proto = str(get(op, "protocol"), `outbound rule ${oname} protocol`, x.line);
      const protocol = (["Tcp", "Udp", "All"] as const).find((y) => y.toLowerCase() === proto.toLowerCase());
      if (!protocol) throw new Fail(`outbound rule ${oname}: protocol must be Tcp, Udp or All.`, x.line);
      const ports = get(op, "allocatedOutboundPorts") ? num(get(op, "allocatedOutboundPorts"), `outbound rule ${oname} allocatedOutboundPorts`, x.line) : 0;
      const idle = get(op, "idleTimeoutInMinutes") ? num(get(op, "idleTimeoutInMinutes"), `outbound rule ${oname} idleTimeoutInMinutes`, x.line) : 4;
      (lb.outboundRules ??= []).push({
        name: oname, protocol,
        frontends: objs(get(op, "frontendIPConfigurations"), "frontendIPConfigurations").map((f) => lbChild(get(f, "id"), "frontendIPConfigurations", `outbound rule ${oname} frontendIPConfigurations`, f.line, lb).name),
        backendPool: lbChild(get(op, "backendAddressPool", "id"), "backendAddressPools", `outbound rule ${oname} backendAddressPool`, x.line, lb).name,
        ...(ports ? { allocatedOutboundPorts: ports } : {}),
        ...(idle !== 4 ? { idleTimeoutMinutes: idle } : {}),
        ...(bool(get(op, "enableTcpReset"), "enableTcpReset") ? { enableTcpReset: true } : {}),
      });
    }
    // Inbound NAT rules (template reference loadBalancers inboundNatRules; idleTimeoutInMinutes default 4). A single-VM rule
    // gets its target from the NIC that lists it in loadBalancerInboundNatRules (below); a pool rule has backendAddressPool
    // and frontendPortRangeStart/End.
    for (const x of objs(get(props as Obj, "inboundNatRules"), "inboundNatRules")) {
      const nname = str(get(x, "name"), "inbound NAT rule name", x.line);
      const np = get(x, "properties");
      if (np?.k !== "obj") throw new Fail(`inbound NAT rule ${nname} has no properties.`, x.line);
      const proto = str(get(np, "protocol"), `inbound NAT rule ${nname} protocol`, x.line);
      const protocol = (["Tcp", "Udp"] as const).find((y) => y.toLowerCase() === proto.toLowerCase());
      if (!protocol) throw new Fail(`inbound NAT rule ${nname}: protocol must be Tcp or Udp in the simulator.`, x.line);
      if (bool(get(np, "enableFloatingIP"), "enableFloatingIP")) notes.push(`${name}/${nname}: floating IP isn't simulated yet, so it was left off.`);
      const idle = get(np, "idleTimeoutInMinutes") ? num(get(np, "idleTimeoutInMinutes"), `inbound NAT rule ${nname} idleTimeoutInMinutes`, x.line) : 4;
      const rule: LbInboundNatRule = {
        name: nname, protocol,
        frontend: lbChild(get(np, "frontendIPConfiguration", "id"), "frontendIPConfigurations", `inbound NAT rule ${nname} frontendIPConfiguration`, x.line, lb).name,
        backendPort: num(get(np, "backendPort"), `inbound NAT rule ${nname} backendPort`, x.line),
        ...(idle !== 4 ? { idleTimeoutMinutes: idle } : {}),
        ...(bool(get(np, "enableTcpReset"), "enableTcpReset") ? { enableTcpReset: true } : {}),
      };
      if (get(np, "backendAddressPool")) {
        rule.backendPool = lbChild(get(np, "backendAddressPool", "id"), "backendAddressPools", `inbound NAT rule ${nname} backendAddressPool`, x.line, lb).name;
        rule.frontendPortRangeStart = num(get(np, "frontendPortRangeStart"), `inbound NAT rule ${nname} frontendPortRangeStart`, x.line);
        rule.frontendPortRangeEnd = num(get(np, "frontendPortRangeEnd"), `inbound NAT rule ${nname} frontendPortRangeEnd`, x.line);
      } else rule.frontendPort = num(get(np, "frontendPort"), `inbound NAT rule ${nname} frontendPort`, x.line);
      (lb.inboundNatRules ??= []).push(rule);
    }
    if (get(props as Obj, "inboundNatPools")) notes.push(`${name}: inbound NAT pools (the virtual machine scale set form) aren't simulated, so they were left off.`);
    t.loadBalancers!.push(lb);
    const pubs = lb.frontends.filter((x) => x.publicIp);
    if (pubs.length) notes.push(`Azure assigns public IPs at deployment, so ${name}'s public frontend(s) got simulated ones: ${pubs.map((x) => `${x.name} ${x.publicIp}`).join(", ")}.`);
    lbBySym.set(r.symbol, lb);
  });
  adopt(TYPES.lb, () => t.loadBalancers!, (c) => c.loadBalancers, lbBySym);
  // NIC pool memberships, now the load balancers exist.
  const poolJoins: NonNullable<ImportResult["existingPoolJoins"]> = [];
  for (const [sym, nic] of nicBySym) {
    const vm = vmByNic.get(sym);
    if (!vm) continue;
    for (const v of nic.pools) {
      try {
        const { lb, name } = lbChild(v, "backendAddressPools", `network interface ${nic.name} loadBalancerBackendAddressPools`, v.line);
        const pool = lb.backendPools.find((p) => p.name === name)!;
        if (!pool.vmIds.includes(vm.id)) pool.vmIds.push(vm.id);
        if (adopted.has(lb.id)) poolJoins.push({ lbId: lb.id, pool: pool.name, vmId: vm.id });
      } catch (e) {
        if (e instanceof Fail) errors.push({ line: e.line, message: `${sym}: ${e.message}` });
        else throw e;
      }
    }
  }
  // Single-VM inbound NAT rules name their VM from its NIC (loadBalancerInboundNatRules).
  for (const [sym, nic] of nicBySym) {
    const vm = vmByNic.get(sym);
    if (!vm) continue;
    for (const v of nic.natRules) {
      try {
        const { lb, name } = lbChild(v, "inboundNatRules", `network interface ${nic.name} loadBalancerInboundNatRules`, v.line);
        const rule = (lb.inboundNatRules ?? []).find((n) => n.name === name)!;
        if (rule.backendPool) throw new Fail(`${lb.name}/${name} targets a backend pool, so a network interface can't list it.`, v.line);
        if (rule.vmId && rule.vmId !== vm.id) throw new Fail(`${lb.name}/${name} already targets another network interface: a single-VM inbound NAT rule has one target.`, v.line);
        rule.vmId = vm.id;
        if (adopted.has(lb.id)) notes.push(`${nic.name}: ${lb.name}/${name} belongs to a load balancer this file doesn't deploy, so the NAT rule's target isn't changed.`);
      } catch (e) {
        if (e instanceof Fail) errors.push({ line: e.line, message: `${sym}: ${e.message}` });
        else throw e;
      }
    }
  }
  // A single-VM rule no NIC lists has no target; in a sandbox it's dropped (a pipeline keeps it for the current target).
  if (!ctx) for (const lb of t.loadBalancers!) {
    const orphans = (lb.inboundNatRules ?? []).filter((n) => !n.backendPool && !n.vmId);
    if (!orphans.length) continue;
    notes.push(`${lb.name}: no network interface in this file uses inbound NAT rule(s) ${orphans.map((n) => n.name).join(", ")}, so they were left off.`);
    lb.inboundNatRules = (lb.inboundNatRules ?? []).filter((n) => !orphans.includes(n));
    if (!lb.inboundNatRules.length) delete lb.inboundNatRules;
  }

  // WAF policies (before the gateways that point at them). Only the parts the simulator inspects are kept;
  // the rest comes back as notes (Learn azure/templates applicationgatewaywebapplicationfirewallpolicies).
  const wafBySym = new Map<string, WafPolicy>();
  each(TYPES.waf, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties");
    if (props?.k !== "obj") throw new Fail(`WAF policy ${name} has no properties.`, r.line);
    const ps = get(props, "policySettings");
    const mode = optStr(get(ps as Obj, "mode"), `${name} policySettings.mode`, r.line);
    const state = optStr(get(ps as Obj, "state"), `${name} policySettings.state`, r.line);
    // Learn (ag/policy-overview, create-waf-policy-ag): a new policy starts in Detection mode.
    const pol: WafPolicy = { id: `bi-waf-${slug(name)}`, name, mode: mode ? oneOf(mode, ["Detection", "Prevention"] as const, `${name} mode`, r.line) : "Detection", ruleSet: "DRS 2.2", customRules: [] };
    if (state && oneOf(state, ["Enabled", "Disabled"] as const, `${name} state`, r.line) === "Disabled") pol.state = "Disabled";
    const mr = get(props, "managedRules");
    let found = false;
    for (const set of objs(get(mr as Obj, "managedRuleSets"), "managedRuleSets")) {
      const type = str(get(set, "ruleSetType"), `${name} ruleSetType`, set.line);
      const version = str(get(set, "ruleSetVersion"), `${name} ruleSetVersion`, set.line);
      const rs = ruleSetFromArm(type, version);
      if (!rs || found) { notes.push(`${name}: rule set ${type} ${version} isn't simulated, so it was left off.`); continue; }
      found = true;
      pol.ruleSet = rs;
      const disabled: string[] = [];
      for (const g of objs(get(set, "ruleGroupOverrides"), "ruleGroupOverrides")) {
        const rules = objs(get(g, "rules"), "ruleGroupOverrides rules");
        if (!rules.length) notes.push(`${name}: overriding a whole rule group isn't simulated; list its rules instead.`);
        for (const x of rules) {
          const id = str(get(x, "ruleId"), `${name} ruleId`, x.line);
          // Learn: a rule override's state defaults to Disabled when it isn't given.
          const st = optStr(get(x, "state"), `${name} rule ${id} state`, x.line) ?? "Disabled";
          if (st.toLowerCase() === "disabled") disabled.push(id);
          const action = optStr(get(x, "action"), `${name} rule ${id} action`, x.line);
          if (action && action !== "AnomalyScoring" && st.toLowerCase() !== "disabled") notes.push(`${name}: rule ${id}'s ${action} action override isn't simulated; it scores like the other rules.`);
        }
      }
      if (disabled.includes(WAF_MANDATORY_RULE)) throw new Fail(`${name}: rule ${WAF_MANDATORY_RULE} is a mandatory rule and can't be disabled.`, set.line);
      if (disabled.length) pol.disabledRules = disabled;
    }
    if (!found) throw new Fail(`WAF policy ${name}: it needs a managed rule set the simulator knows (Microsoft_DefaultRuleSet 2.2 or 2.1, or OWASP 3.2).`, r.line);
    const exclusions: WafExclusion[] = [];
    for (const e of objs(get(mr as Obj, "exclusions"), "exclusions")) {
      const variable = str(get(e, "matchVariable"), `${name} exclusion matchVariable`, e.line);
      const v = WAF_EXCLUSION_VARIABLES.find((x) => x.toLowerCase() === variable.toLowerCase());
      if (!v) { notes.push(`${name}: ${variable} exclusions aren't simulated (only ${WAF_EXCLUSION_VARIABLES.join(", ")}), so it was left off.`); continue; }
      exclusions.push({ variable: v, operator: oneOf(str(get(e, "selectorMatchOperator"), `${name} exclusion selectorMatchOperator`, e.line), WAF_EXCLUSION_OPERATORS, `${name} exclusion selectorMatchOperator`, e.line), selector: optStr(get(e, "selector"), `${name} exclusion selector`, e.line) ?? "" });
      if (get(e, "exclusionManagedRuleSets")) notes.push(`${name}: exclusions scoped to rule groups or rules aren't simulated; the ${v} exclusion applies to every managed rule.`);
    }
    if (exclusions.length) pol.exclusions = exclusions;
    if (get(mr as Obj, "exceptions")) notes.push(`${name}: WAF exceptions aren't simulated, so they were left off.`);
    for (const c of objs(get(props, "customRules"), "customRules")) {
      const rname = str(get(c, "name"), `${name} custom rule name`, c.line);
      const ruleType = optStr(get(c, "ruleType"), `${rname} ruleType`, c.line) ?? "MatchRule";
      if (ruleType !== "MatchRule") throw new Fail(`custom rule ${rname}: ${ruleType} rules aren't simulated yet (MatchRule only).`, c.line);
      const rule: WafCustomRule = { name: rname, priority: num(get(c, "priority"), `${rname} priority`, c.line), action: oneOf(str(get(c, "action"), `${rname} action`, c.line), WAF_ACTIONS, `custom rule ${rname} action`, c.line), conditions: [] };
      if (optStr(get(c, "state"), `${rname} state`, c.line)?.toLowerCase() === "disabled") rule.enabled = false;
      for (const m of objs(get(c, "matchConditions"), `${rname} matchConditions`)) {
        const vars = objs(get(m, "matchVariables"), `${rname} matchVariables`);
        if (vars.length !== 1) throw new Fail(`custom rule ${rname}: each match condition needs exactly one matchVariables entry in the simulator (add a condition per variable).`, m.line);
        const cond: WafMatchCondition = {
          variable: oneOf(str(get(vars[0], "variableName"), `${rname} variableName`, vars[0].line), WAF_VARIABLES, `custom rule ${rname} variableName`, vars[0].line),
          operator: oneOf(str(get(m, "operator"), `${rname} operator`, m.line), WAF_OPERATORS, `custom rule ${rname} operator`, m.line),
          values: strs(get(m, "matchValues"), `${rname} matchValues`, m.line),
        };
        const sel = optStr(get(vars[0], "selector"), `${rname} selector`, vars[0].line);
        if (sel) cond.selector = sel;
        // The ARM property really is spelled negationConditon; take the correct spelling too.
        if (bool(get(m, "negationConditon") ?? get(m, "negationCondition"), `${rname} negationConditon`)) cond.negate = true;
        const tr = strs(get(m, "transforms"), `${rname} transforms`, m.line).map((x) => oneOf(x, WAF_TRANSFORMS, `custom rule ${rname} transforms`, m.line));
        if (tr.length) cond.transforms = tr;
        rule.conditions.push(cond);
      }
      if (get(c, "groupByUserSession") || get(c, "rateLimitThreshold")) notes.push(`${name}/${rname}: rate limiting isn't simulated, so it was left off.`);
      pol.customRules.push(rule);
    }
    (t.wafPolicies ??= []).push(pol);
    wafBySym.set(r.symbol, pol);
  });
  adopt(TYPES.waf, () => (t.wafPolicies ??= []), (c) => c.wafPolicies, wafBySym);
  const wafRef = (v: BicepValue | undefined, what: string, line: number) => {
    const target = refTo(v, TYPES.waf, what, line);
    const pol = wafBySym.get(target.symbol);
    if (!pol) throw new Fail(`${what}: WAF policy ${target.symbol} wasn't imported.`, line);
    return pol.id;
  };

  // Application gateways (Standard_v2). Children reference each other (and NICs reference pools) with
  // resourceId('Microsoft.Network/applicationGateways/<child>', '<gateway>', '<name>'), as Learn's
  // quickstart template does. The public frontend gets a simulated address, like the portal's create blade.
  const agwBySym = new Map<string, AppGateway>();
  const AGW_CHILD: Record<string, (g: AppGateway, fe: Map<string, unknown>, ports: Map<string, unknown>) => string[]> = {
    frontendipconfigurations: (_g, fe) => [...fe.keys()],
    frontendports: (_g, _fe, ports) => [...ports.keys()],
    backendaddresspools: (g) => g.backendPools.map((x) => x.name),
    probes: (g) => g.probes.map((x) => x.name),
    backendhttpsettingscollection: (g) => g.backendSettings.map((x) => x.name),
    httplisteners: (g) => g.listeners.map((x) => x.name),
  };
  const agwChild = (v0: BicepValue | undefined, child: string, what: string, line: number, self?: { gw: AppGateway; fe: Map<string, unknown>; ports: Map<string, unknown> }): { gw: AppGateway; name: string } => {
    const v = deref(v0);
    const ty = v?.k === "call" && v.fn === "resourceId" && v.args.length === 3 ? deref(v.args[0]) : undefined;
    if (v?.k === "call" && ty?.k === "str" && ty.v.toLowerCase() === `microsoft.network/applicationgateways/${child.toLowerCase()}`) {
      const gwArg = v.args[1];
      const gwName = gwArg.k === "ref" && gwArg.path[1] === "name" && agwBySym.has(String(gwArg.path[0])) ? agwBySym.get(String(gwArg.path[0]))!.name : str(gwArg, `${what} gateway name`, line);
      let gw = self && self.gw.name.toLowerCase() === gwName.toLowerCase() ? self.gw : t.appGateways!.find((g) => g.name.toLowerCase() === gwName.toLowerCase());
      // resourceId('<sub>', '<group>', ...) names one in another resource group (exports write it for NICs whose
      // gateway is elsewhere): with a context, it's looked up there like an `existing` resource (as for load balancers).
      if (!gw && !self && ctx) {
        const sc = resourceIdScope(v);
        const found = (ctx.appGateways ?? []).find((g) => g.name.toLowerCase() === gwName.toLowerCase() && samePlacement(placementOf(g), sc));
        if (!found) throw new Fail(`ResourceNotFound: The Resource 'Microsoft.Network/applicationGateways/${gwName}' under resource group '${sc.resourceGroup}' was not found.`, v.line);
        gw = structuredClone(found);
        t.appGateways!.push(gw);
        adopted.add(gw.id);
      }
      if (!gw) throw new Fail(`${what}: application gateway ${gwName} isn't in this file.`, v.line);
      if (self && gw !== self.gw) throw new Fail(`${what} points at application gateway ${gwName}, not ${self.gw.name}.`, v.line);
      const name = str(v.args[2], `${what} name`, line);
      const found = AGW_CHILD[child.toLowerCase()](gw, self?.fe ?? new Map(), self?.ports ?? new Map()).find((x) => x.toLowerCase() === name.toLowerCase());
      if (!found) throw new Fail(`${what}: ${gw.name} has no ${child} entry called ${name}.`, v.line);
      return { gw, name: found };
    }
    throw new Fail(`${what} should be resourceId('Microsoft.Network/applicationGateways/${child}', '<gateway>', '<name>')${v ? `, not ${show(v)}` : ""}.`, v?.line ?? line);
  };
  const agwProto = (v: BicepValue | undefined, what: string, line: number): AgwProtocol => {
    const p = str(v, what, line);
    const m = (["Http", "Https"] as AgwProtocol[]).find((x) => x.toLowerCase() === p.toLowerCase());
    if (!m) throw new Fail(`${what}: ${p} isn't simulated (Http or Https).`, line);
    return m;
  };
  each(TYPES.agw, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties");
    if (props?.k !== "obj") throw new Fail(`application gateway ${name} has no properties.`, r.line);
    const skuName = optStr(get(props, "sku", "name"), "sku.name", r.line);
    if (skuName && skuName !== "Standard_v2" && skuName !== "WAF_v2") notes.push(`${name}: the ${skuName} SKU isn't simulated yet; imported as Standard_v2.`);
    const gics = objs(get(props, "gatewayIPConfigurations"), "gatewayIPConfigurations");
    if (gics.length !== 1) throw new Fail(`application gateway ${name}: exactly one gatewayIPConfigurations entry (its subnet) is needed (found ${gics.length}).`, r.line);
    const loc = subnetRef(get(gics[0], "properties", "subnet", "id"), `application gateway ${name} subnet`, gics[0].line);
    const gw: AppGateway = { id: `bi-agw-${slug(name)}`, name, sku: skuName === "WAF_v2" ? "WAF_v2" : "Standard_v2", subnetId: loc.subnet.id, listeners: [], backendPools: [], backendSettings: [], probes: [], rules: [] };
    const fp = get(props, "firewallPolicy", "id");
    if (fp) gw.wafPolicyId = wafRef(fp, `${name} firewallPolicy`, r.line);
    const cap = get(props, "sku", "capacity");
    const auto = get(props, "autoscaleConfiguration");
    if (cap) gw.instances = num(cap, "sku.capacity", r.line);
    else if (auto?.k === "obj") {
      const min = get(auto, "minCapacity");
      if (min) gw.instances = Math.max(1, num(min, "autoscaleConfiguration.minCapacity", r.line));
      notes.push(`${name}: autoscaling isn't simulated, so it runs ${gw.instances ?? 2} fixed instance(s).`);
    }
    const fe = new Map<string, "Public" | "Private">();
    for (const f of objs(get(props, "frontendIPConfigurations"), "frontendIPConfigurations")) {
      const fname = str(get(f, "name"), "frontend name", f.line);
      const fp = get(f, "properties");
      if (fp?.k !== "obj") throw new Fail(`frontend ${fname} has no properties.`, f.line);
      const pipRef = get(fp, "publicIPAddress", "id");
      if (pipRef) {
        const pipSym = refTo(pipRef, TYPES.pip, `frontend ${fname} publicIPAddress`, f.line).symbol;
        if (gw.publicIp) throw new Fail(`frontend ${fname}: an application gateway has one public frontend IP.`, f.line);
        gw.publicIp = nextPublicIp(usedIps(t), 60);
        pipFor.set(pipSym, gw.publicIp);
        fe.set(fname.toLowerCase(), "Public");
        continue;
      }
      if (optStr(get(fp, "privateIPAllocationMethod"), "privateIPAllocationMethod", f.line)?.toLowerCase() !== "static") throw new Fail(`frontend ${fname}: a private frontend needs privateIPAllocationMethod 'Static' and a privateIPAddress in the simulator.`, f.line);
      if (gw.privateIp) throw new Fail(`frontend ${fname}: an application gateway has one private frontend IP.`, f.line);
      const sub = get(fp, "subnet", "id");
      if (sub && subnetRef(sub, `frontend ${fname} subnet`, f.line).subnet.id !== gw.subnetId) throw new Fail(`frontend ${fname}: the private frontend IP must be in the gateway's own subnet.`, f.line);
      gw.privateIp = str(get(fp, "privateIPAddress"), `frontend ${fname} privateIPAddress`, f.line);
      fe.set(fname.toLowerCase(), "Private");
    }
    const ports = new Map<string, number>();
    for (const p of objs(get(props, "frontendPorts"), "frontendPorts")) ports.set(str(get(p, "name"), "frontend port name", p.line).toLowerCase(), num(get(p, "properties", "port"), "frontend port", p.line));
    // Child lookups are case-insensitive by name; the maps above keep lower-case keys.
    const self = { gw, fe: new Map([...fe.keys()].map((k) => [k, k])), ports: new Map([...ports.keys()].map((k) => [k, k])) };
    for (const p of objs(get(props, "backendAddressPools"), "backendAddressPools")) {
      const pname = str(get(p, "name"), "backend pool name", p.line);
      const addresses = objs(get(p, "properties", "backendAddresses"), `${pname} backendAddresses`).map((a) => {
        if (get(a, "fqdn")) throw new Fail(`backend pool ${pname}: FQDN targets aren't simulated yet (use IP addresses or VM network interfaces).`, a.line);
        return str(get(a, "ipAddress"), `${pname} ipAddress`, a.line);
      });
      gw.backendPools.push({ name: pname, ...(addresses.length ? { addresses } : {}) });
    }
    for (const p of objs(get(props, "probes"), "probes")) {
      const pname = str(get(p, "name"), "probe name", p.line);
      const probe: AppGateway["probes"][number] = { name: pname, protocol: agwProto(get(p, "properties", "protocol"), `probe ${pname} protocol`, p.line), path: optStr(get(p, "properties", "path"), `probe ${pname} path`, p.line) ?? "/" };
      const port = get(p, "properties", "port");
      if (port) probe.port = num(port, `probe ${pname} port`, p.line);
      gw.probes.push(probe);
    }
    for (const s of objs(get(props, "backendHttpSettingsCollection"), "backendHttpSettingsCollection")) {
      const sname = str(get(s, "name"), "backend settings name", s.line);
      const set: AppGateway["backendSettings"][number] = { name: sname, protocol: agwProto(get(s, "properties", "protocol"), `backend settings ${sname} protocol`, s.line), port: num(get(s, "properties", "port"), `backend settings ${sname} port`, s.line) };
      const probe = get(s, "properties", "probe", "id");
      if (probe) set.probe = agwChild(probe, "probes", `backend settings ${sname} probe`, s.line, self).name;
      gw.backendSettings.push(set);
    }
    let certNote = false;
    for (const l of objs(get(props, "httpListeners"), "httpListeners")) {
      const lname = str(get(l, "name"), "listener name", l.line);
      const lp = get(l, "properties");
      if (lp?.k !== "obj") throw new Fail(`listener ${lname} has no properties.`, l.line);
      const feName = agwChild(get(lp, "frontendIPConfiguration", "id"), "frontendIPConfigurations", `listener ${lname} frontendIPConfiguration`, l.line, self).name;
      const portName = agwChild(get(lp, "frontendPort", "id"), "frontendPorts", `listener ${lname} frontendPort`, l.line, self).name;
      const listener: AppGateway["listeners"][number] = { name: lname, frontend: fe.get(feName)!, protocol: agwProto(get(lp, "protocol"), `listener ${lname} protocol`, l.line), port: ports.get(portName)! };
      const hosts = strs(get(lp, "hostNames"), `listener ${lname} hostNames`, l.line);
      const host = optStr(get(lp, "hostName"), `listener ${lname} hostName`, l.line);
      if (hosts.length || host) listener.hostNames = hosts.length ? hosts : [host!];
      if (get(lp, "sslCertificate")) certNote = true;
      const lfp = get(lp, "firewallPolicy", "id");
      if (lfp) listener.wafPolicyId = wafRef(lfp, `listener ${lname} firewallPolicy`, l.line);
      gw.listeners.push(listener);
    }
    if (certNote || objs(get(props, "sslCertificates"), "sslCertificates").length) notes.push(`${name}: certificates aren't simulated; Https listeners accept connections without one.`);
    for (const x of objs(get(props, "requestRoutingRules"), "requestRoutingRules")) {
      const rname = str(get(x, "name"), "rule name", x.line);
      const rp = get(x, "properties");
      if (rp?.k !== "obj") throw new Fail(`rule ${rname} has no properties.`, x.line);
      const type = optStr(get(rp, "ruleType"), `rule ${rname} ruleType`, x.line) ?? "Basic";
      if (type !== "Basic") throw new Fail(`rule ${rname}: ${type} rules aren't simulated yet (Basic only).`, x.line);
      if (get(rp, "redirectConfiguration")) throw new Fail(`rule ${rname}: redirects aren't simulated yet.`, x.line);
      if (!get(rp, "priority")) throw new Fail(`rule ${rname}: a priority (1-20000) is required in the simulator.`, x.line);
      gw.rules.push({
        name: rname, priority: num(get(rp, "priority"), `rule ${rname} priority`, x.line),
        listener: agwChild(get(rp, "httpListener", "id"), "httpListeners", `rule ${rname} httpListener`, x.line, self).name,
        backendPool: agwChild(get(rp, "backendAddressPool", "id"), "backendAddressPools", `rule ${rname} backendAddressPool`, x.line, self).name,
        backendSettings: agwChild(get(rp, "backendHttpSettings", "id"), "backendHttpSettingsCollection", `rule ${rname} backendHttpSettings`, x.line, self).name,
      });
      if (get(rp, "rewriteRuleSet")) notes.push(`${name}/${rname}: rewrite rules aren't simulated yet, so they were left off.`);
    }
    const extras = ["urlPathMaps", "redirectConfigurations", "rewriteRuleSets", "webApplicationFirewallConfiguration"].filter((k) => get(props, k));
    if (extras.length) notes.push(`${name}: ${extras.join(", ")} aren't simulated yet, so they were left off.`);
    t.appGateways!.push(gw);
    agwBySym.set(r.symbol, gw);
    if (gw.publicIp) notes.push(`Azure assigns public IPs at deployment, so ${name}'s public frontend got a simulated one: ${gw.publicIp}.`);
  });
  adopt(TYPES.agw, () => t.appGateways!, (c) => c.appGateways, agwBySym);
  for (const [sym, nic] of nicBySym) {
    const vm = vmByNic.get(sym);
    if (!vm) continue;
    for (const v of nic.agwPools) {
      try {
        const { gw, name } = agwChild(v, "backendAddressPools", `network interface ${nic.name} applicationGatewayBackendAddressPools`, v.line);
        const pool = gw.backendPools.find((p) => p.name === name)!;
        pool.vmIds = [...new Set([...(pool.vmIds ?? []), vm.id])];
        if (adopted.has(gw.id)) poolJoins.push({ agwId: gw.id, pool: pool.name, vmId: vm.id });
      } catch (e) {
        if (e instanceof Fail) errors.push({ line: e.line, message: `${sym}: ${e.message}` });
        else throw e;
      }
    }
  }

  // NAT gateways (Standard). Public IPs get simulated addresses, like firewalls and LB frontends.
  const ngBySym = new Map<string, NatGateway>();
  each(TYPES.ng, (r, body) => {
    const name = nameOf(r, body);
    const sku = get(body, "sku", "name");
    if (sku?.k === "str" && sku.v !== "Standard") notes.push(`${name}: the ${sku.v} SKU isn't simulated; imported as Standard.`);
    const props = get(body, "properties");
    const ng: NatGateway = { id: `bi-ng-${slug(name)}`, name, publicIps: [] };
    const idle = get(props as Obj, "idleTimeoutInMinutes");
    if (idle) ng.idleTimeoutMinutes = num(idle, "idleTimeoutInMinutes", r.line);
    for (const o of objs(get(props as Obj, "publicIpAddresses"), "publicIpAddresses")) {
      refTo(get(o, "id"), TYPES.pip, `${name} publicIpAddresses`, o.line);
      const used = usedIps(t);
      ng.publicIps.forEach((x) => used.add(x));
      ng.publicIps.push(nextNatPublicIp(used));
    }
    if (objs(get(props as Obj, "publicIpPrefixes"), "publicIpPrefixes").length) notes.push(`${name}: public IP prefixes aren't simulated, so they were left off (add public IPs instead).`);
    t.natGateways!.push(ng);
    if (ng.publicIps.length) notes.push(`Azure assigns public IPs at deployment, so ${name} got simulated ones: ${ng.publicIps.join(", ")}.`);
    ngBySym.set(r.symbol, ng);
  });
  adopt(TYPES.ng, () => (t.natGateways ??= []), (c) => c.natGateways, ngBySym);
  for (const p of natPending) {
    const ng = ngBySym.get(p.symbol);
    if (ng) p.subnet.natGatewayId = ng.id;
    else errors.push({ line: p.line, message: `subnet ${p.subnet.name}: its NAT gateway ${p.symbol} wasn't imported.` });
  }

  // DNS Private Resolver (Learn dns-private-resolver-get-started-bicep). Dynamic inbound IPs stay unset
  // (the subnet's fifth address, like Azure).
  const resolverBySym = new Map<string, DnsResolver>();
  const outBySym = new Map<string, ResolverOutboundEndpoint>();
  const resolvers: DnsResolver[] = [];
  each(TYPES.resolver, (r, body) => {
    const name = nameOf(r, body);
    const vnet = vnetBySym.get(refTo(get(body, "properties", "virtualNetwork", "id"), TYPES.vnet, `${name} virtualNetwork`, r.line).symbol);
    if (!vnet) throw new Fail("its virtual network wasn't imported.", r.line);
    const x: DnsResolver = { id: `bi-dnspr-${slug(name)}`, name, vnetId: vnet.id, inboundEndpoints: [], outboundEndpoints: [] };
    resolvers.push(x);
    resolverBySym.set(r.symbol, x);
  });
  each(TYPES.resolverIn, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.resolver, resolvers, resolverBySym, "DNS private resolver");
    const cfgs = objs(get(body, "properties", "ipConfigurations"), "ipConfigurations");
    if (cfgs.length !== 1) throw new Fail(`inbound endpoint ${name}: exactly one IP configuration is supported.`, r.line);
    const loc = subnetRef(get(cfgs[0], "subnet", "id"), `inbound endpoint ${name} subnet`, r.line);
    const ep: DnsResolver["inboundEndpoints"][number] = { id: `bi-dnsprin-${slug(parent.name)}-${slug(name)}`, name, subnetId: loc.subnet.id };
    const method = optStr(get(cfgs[0], "privateIpAllocationMethod"), "privateIpAllocationMethod", cfgs[0].line) ?? "Dynamic";
    if (method !== "Dynamic" && method !== "Static") throw new Fail(`inbound endpoint ${name}: privateIpAllocationMethod must be Dynamic or Static.`, cfgs[0].line);
    if (method === "Static") ep.privateIp = str(get(cfgs[0], "privateIpAddress"), `inbound endpoint ${name} privateIpAddress`, cfgs[0].line);
    parent.inboundEndpoints.push(ep);
  });
  each(TYPES.resolverOut, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.resolver, resolvers, resolverBySym, "DNS private resolver");
    const loc = subnetRef(get(body, "properties", "subnet", "id"), `outbound endpoint ${name} subnet`, r.line);
    const ep: ResolverOutboundEndpoint = { id: `bi-dnsprout-${slug(parent.name)}-${slug(name)}`, name, subnetId: loc.subnet.id };
    parent.outboundEndpoints.push(ep);
    outBySym.set(r.symbol, ep);
  });
  const rulesetBySym = new Map<string, DnsForwardingRuleset>();
  const rulesets: DnsForwardingRuleset[] = [];
  each(TYPES.ruleset, (r, body) => {
    const name = nameOf(r, body);
    const rs: DnsForwardingRuleset = { id: `bi-dnsfrs-${slug(name)}`, name, outboundEndpointIds: [], rules: [], vnetLinks: [] };
    for (const o of objs(get(body, "properties", "dnsResolverOutboundEndpoints"), "dnsResolverOutboundEndpoints")) {
      const ep = outBySym.get(refTo(get(o, "id"), TYPES.resolverOut, `${name} dnsResolverOutboundEndpoints`, o.line).symbol);
      if (!ep) throw new Fail("its outbound endpoint wasn't imported.", o.line);
      rs.outboundEndpointIds.push(ep.id);
    }
    rulesets.push(rs);
    rulesetBySym.set(r.symbol, rs);
  });
  adopt(TYPES.ruleset, () => (t.dnsForwardingRulesets ??= []), (c) => c.dnsForwardingRulesets, rulesetBySym);
  each(TYPES.rulesetRule, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.ruleset, rulesets, rulesetBySym, "forwarding ruleset");
    const props = get(body, "properties");
    const rule: DnsForwardingRuleset["rules"][number] = {
      name, domainName: str(get(props as Obj, "domainName"), `rule ${name} domainName`, r.line),
      targetDnsServers: objs(get(props as Obj, "targetDnsServers"), "targetDnsServers").map((o) => {
        const x: { ipAddress: string; port?: number } = { ipAddress: str(get(o, "ipAddress"), "ipAddress", o.line) };
        const port = get(o, "port");
        if (port) { const n = num(port, "port", o.line); if (n !== 53) x.port = n; }
        return x;
      }),
    };
    const st = optStr(get(props as Obj, "forwardingRuleState"), "forwardingRuleState", r.line);
    if (st && st !== "Enabled" && st !== "Disabled") throw new Fail(`rule ${name}: forwardingRuleState must be Enabled or Disabled.`, r.line);
    if (st === "Disabled") rule.state = "Disabled";
    parent.rules.push(rule);
  });
  each(TYPES.rulesetLink, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.ruleset, rulesets, rulesetBySym, "forwarding ruleset");
    const vnet = vnetBySym.get(refTo(get(body, "properties", "virtualNetwork", "id"), TYPES.vnet, "virtualNetwork", r.line).symbol);
    if (!vnet) throw new Fail("its virtual network wasn't imported.", r.line);
    parent.vnetLinks.push({ name, vnetId: vnet.id });
  });
  if (resolvers.length) t.dnsResolvers = resolvers;
  if (rulesets.length) t.dnsForwardingRulesets = rulesets;

  // Route Server: a virtualHubs resource with an ipConfigurations child in RouteServerSubnet (Learn
  // quickstart-create-route-server-template). A hub with properties.virtualWan is a Virtual WAN hub.
  const rsBySym = new Map<string, RouteServer & { hasIp?: boolean; line: number }>();
  const rsList: (RouteServer & { hasIp?: boolean; line: number })[] = [];
  each(TYPES.rs, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties");
    if (get(props as Obj, "virtualWan")) { notes.push(`${name} is a Virtual WAN hub, which isn't simulated, so it wasn't imported.`); return; }
    const sku = optStr(get(props as Obj, "sku"), "sku", r.line);
    if (sku && sku !== "Standard") notes.push(`${name}: Route Server only comes as Standard; imported as Standard.`);
    const x = { id: `bi-rs-${slug(name)}`, name, subnetId: "", publicIp: "", peers: [], line: r.line } as RouteServer & { hasIp?: boolean; line: number };
    if (bool(get(props as Obj, "allowBranchToBranchTraffic"), "allowBranchToBranchTraffic")) x.branchToBranch = true;
    rsList.push(x);
    rsBySym.set(r.symbol, x);
  });
  each(TYPES.rsIp, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.rs, rsList, rsBySym, "Route Server");
    if (parent.hasIp) throw new Fail(`${parent.name} already has an IP configuration; a Route Server has one.`, r.line);
    const loc = subnetRef(get(body, "properties", "subnet", "id"), `${parent.name} ${name} subnet`, r.line);
    parent.subnetId = loc.subnet.id;
    const pipRef = get(body, "properties", "publicIPAddress", "id");
    if (pipRef) refTo(pipRef, TYPES.pip, `${parent.name} ${name} publicIPAddress`, r.line);
    parent.hasIp = true;
  });
  each(TYPES.rsBgp, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.rs, rsList, rsBySym, "Route Server");
    const props = get(body, "properties");
    parent.peers.push({ name, peerIp: str(get(props as Obj, "peerIp"), `BGP connection ${name} peerIp`, r.line), peerAsn: num(get(props as Obj, "peerAsn"), `BGP connection ${name} peerAsn`, r.line) });
  });
  const keptRs: RouteServer[] = [];
  for (const x of rsList) {
    const { hasIp, line, ...rs } = x;
    if (!hasIp) { errors.push({ line, message: `${rs.name}: a Route Server needs a virtualHubs/ipConfigurations child in RouteServerSubnet (subnet and publicIPAddress).` }); continue; }
    rs.publicIp = nextRouteServerPublicIp(usedIps({ ...t, routeServers: keptRs }));
    notes.push(`Azure assigns public IPs at deployment, so ${rs.name} got a simulated one: ${rs.publicIp}.`);
    keptRs.push(rs);
  }
  if (keptRs.length) t.routeServers = keptRs;

  // VPN gateways (Learn azure/templates/microsoft.network/virtualnetworkgateways, localnetworkgateways,
  // connections). Route-based Vpn gateways only; each ipConfiguration gets a simulated public IP, and a
  // local network gateway whose gatewayIpAddress is `pip.properties.ipAddress` points at that address.
  // Absent enableBgp / activeActive mean false; absent bgpSettings.asn means the default 65515.
  // ExpressRoute circuits (Learn quickstart-create-expressroute-vnet-bicep): sku tier + family,
  // serviceProviderProperties, and Azure private peering as an expressRouteCircuits/peerings child (or inline
  // properties.peerings). The provider's provisioning state isn't a template property: the simulated provider
  // provisions imported circuits so their peering and connections work (a note says so).
  const ercBySym = new Map<string, ExpressRouteCircuit>();
  const circuits: ExpressRouteCircuit[] = [];
  const erPeering = (c: ExpressRouteCircuit, o: Obj, name: string, line: number) => {
    const props = get(o, "properties") as Obj | undefined;
    const type = optStr(get(props, "peeringType"), `${c.name} peering peeringType`, line) ?? name;
    if (type.toLowerCase() !== "azureprivatepeering") throw new Fail(`${c.name}: ${type} isn't simulated (only AzurePrivatePeering; Microsoft peering isn't simulated yet).`, line);
    if (c.privatePeering) throw new Fail(`${c.name} already has Azure private peering.`, line);
    const pp: ErPrivatePeering = {
      peerAsn: num(get(props, "peerASN"), `${c.name} peerASN`, line),
      primaryPrefix: str(get(props, "primaryPeerAddressPrefix"), `${c.name} primaryPeerAddressPrefix`, line),
      secondaryPrefix: str(get(props, "secondaryPeerAddressPrefix"), `${c.name} secondaryPeerAddressPrefix`, line),
      vlanId: num(get(props, "vlanId"), `${c.name} vlanId`, line),
    };
    const st = optStr(get(props, "state"), `${c.name} peering state`, line);
    if (st && st.toLowerCase() === "disabled") pp.state = "Disabled";
    if (get(props, "ipv6PeeringConfig")) notes.push(`${c.name}: IPv6 private peering isn't simulated, so it was left off.`);
    c.privatePeering = pp;
  };
  each(TYPES.erc, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties") as Obj | undefined;
    const sp = get(props, "serviceProviderProperties") as Obj | undefined;
    if (props?.k !== "obj" || sp?.k !== "obj") throw new Fail(`${name}: serviceProviderProperties is missing (ExpressRoute Direct ports aren't simulated).`, r.line);
    const tier = oneOf(str(get(body, "sku", "tier"), `${name} sku.tier`, r.line), ["Local", "Standard", "Premium"] as ErCircuitTier[], `${name} sku.tier`, r.line);
    const family = oneOf(str(get(body, "sku", "family"), `${name} sku.family`, r.line), ["MeteredData", "UnlimitedData"] as ErCircuitFamily[], `${name} sku.family`, r.line);
    const c: ExpressRouteCircuit = {
      id: `bi-erc-${slug(name)}`, name, tier, family,
      serviceProvider: str(get(sp, "serviceProviderName"), `${name} serviceProviderName`, r.line),
      peeringLocation: str(get(sp, "peeringLocation"), `${name} peeringLocation`, r.line),
      bandwidthMbps: num(get(sp, "bandwidthInMbps"), `${name} bandwidthInMbps`, r.line),
      serviceKey: circuitServiceKey(`bi-erc-${slug(name)}`), providerState: "Provisioned",
    };
    for (const o of objs(get(props, "peerings"), "peerings")) erPeering(c, o, str(get(o, "name"), "peering name", o.line), o.line);
    if (get(props, "expressRoutePort")) notes.push(`${name}: ExpressRoute Direct isn't simulated, so expressRoutePort was left off.`);
    notes.push(`${name}: the provider's provisioning isn't in a template, so the simulated provider provisioned it.`);
    circuits.push(c);
    ercBySym.set(r.symbol, c);
  });
  adopt(TYPES.erc, () => (t.erCircuits ??= []), (c) => c.erCircuits, ercBySym);
  each(TYPES.ercPeering, (r, body) => {
    const { parent, name } = resolveParent(r, body, TYPES.erc, circuits, ercBySym, "ExpressRoute circuit");
    erPeering(parent, body, name, r.line);
  });
  if (circuits.length) t.erCircuits = circuits;

  const vgwBySym = new Map<string, VpnGateway>();
  const ergwBySym = new Map<string, ErGateway>();
  const erGws: ErGateway[] = [];
  const vpnPip = new Map<string, string>();
  const gws: VpnGateway[] = [];
  each(TYPES.vgw, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties") as Obj | undefined;
    if (props?.k !== "obj") throw new Fail(`${name} has no properties.`, r.line);
    const type = optStr(get(props, "gatewayType"), "gatewayType", r.line) ?? "Vpn";
    if (type.toLowerCase() === "expressroute") {
      // An ExpressRoute gateway: sku name + one ipConfiguration in GatewaySubnet (its public IP isn't simulated).
      const skuName = str(get(props, "sku", "name"), `${name} sku.name`, r.line);
      const sku = (Object.keys(ER_GATEWAY_SKUS) as ErGatewaySku[]).find((k) => k.toLowerCase() === skuName.toLowerCase());
      if (!sku) throw new Fail(`${name}: sku ${skuName} isn't a simulated ExpressRoute gateway SKU (${Object.keys(ER_GATEWAY_SKUS).join(", ")}).`, r.line);
      const cfg = objs(get(props, "ipConfigurations"), "ipConfigurations")[0];
      if (!cfg) throw new Fail(`${name}: an ExpressRoute gateway needs an ipConfigurations entry in GatewaySubnet.`, r.line);
      const loc = subnetRef(get(cfg, "properties", "subnet", "id"), `${name} ipConfigurations subnet`, cfg.line);
      const gw: ErGateway = { id: `bi-ergw-${slug(name)}`, name, vnetId: loc.vnet.id, sku };
      erGws.push(gw);
      ergwBySym.set(r.symbol, gw);
      return;
    }
    if (type.toLowerCase() !== "vpn") throw new Fail(`${name}: ${type} gateways aren't simulated (gatewayType 'Vpn' or 'ExpressRoute').`, r.line);
    const vpnType = optStr(get(props, "vpnType"), "vpnType", r.line) ?? "RouteBased";
    if (vpnType.toLowerCase() !== "routebased") throw new Fail(`${name}: policy-based VPN gateways aren't simulated (use vpnType 'RouteBased').`, r.line);
    const skuName = str(get(props, "sku", "name"), `${name} sku.name`, r.line);
    const sku = (Object.keys(VPN_SKUS) as VpnGatewaySku[]).find((k) => k.toLowerCase() === skuName.toLowerCase());
    if (!sku) throw new Fail(`${name}: sku ${skuName} isn't a VPN gateway SKU (${Object.keys(VPN_SKUS).join(", ")}).`, r.line);
    const cfgs = objs(get(props, "ipConfigurations"), "ipConfigurations");
    if (!cfgs.length) throw new Fail(`${name}: a VPN gateway needs an ipConfigurations entry in GatewaySubnet.`, r.line);
    let vnetId = "";
    const publicIps: string[] = [];
    for (const c of cfgs) {
      const loc = subnetRef(get(c, "properties", "subnet", "id"), `${name} ipConfigurations subnet`, c.line);
      if (vnetId && loc.vnet.id !== vnetId) throw new Fail(`${name}: every IP configuration must be in the same GatewaySubnet.`, c.line);
      vnetId = loc.vnet.id;
      const ip = nextVpnPublicIp(new Set([...usedIps({ ...t, vpnGateways: gws }), ...publicIps]));
      publicIps.push(ip);
      const pipRef = get(c, "properties", "publicIPAddress", "id");
      if (pipRef) vpnPip.set(refTo(pipRef, TYPES.pip, `${name} publicIPAddress`, c.line).symbol, ip);
    }
    const gw: VpnGateway = { id: `bi-vgw-${slug(name)}`, name, vnetId, sku, publicIps };
    if (bool(get(props, "activeActive"), "activeActive")) gw.activeActive = true;
    if (bool(get(props, "enableBgp"), "enableBgp")) gw.enableBgp = true;
    const asn = get(props, "bgpSettings", "asn");
    if (asn) gw.asn = num(asn, `${name} bgpSettings.asn`, r.line);
    if (get(props, "vpnClientConfiguration")) notes.push(`${name}: point-to-site (vpnClientConfiguration) isn't simulated, so it was left off.`);
    if (get(props, "natRules")) notes.push(`${name}: NAT rules aren't simulated, so they were left off.`);
    notes.push(`Azure assigns public IPs at deployment, so ${name} got simulated ones: ${publicIps.join(", ")}.`);
    gws.push(gw);
    vgwBySym.set(r.symbol, gw);
  });
  if (gws.length) t.vpnGateways = gws;
  if (erGws.length) t.erGateways = erGws;
  // An existing virtualNetworkGateways resource is a VPN or an ExpressRoute gateway, whichever has that name.
  eachExisting(TYPES.vgw, (r, name, sc) =>
    lookIn(r, name, sc, () => (t.vpnGateways ??= []), (c) => c.vpnGateways, vgwBySym)
    || lookIn(r, name, sc, () => (t.erGateways ??= []), (c) => c.erGateways, ergwBySym));
  const lgwBySym = new Map<string, LocalNetworkGateway>();
  const lgws: LocalNetworkGateway[] = [];
  each(TYPES.lgw, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties") as Obj | undefined;
    if (props?.k !== "obj") throw new Fail(`${name} has no properties.`, r.line);
    if (get(props, "fqdn") && !get(props, "gatewayIpAddress")) throw new Fail(`${name}: an FQDN instead of gatewayIpAddress isn't simulated.`, r.line);
    const ipv = get(props, "gatewayIpAddress");
    let gatewayIp: string;
    if (ipv?.k === "ref" && ipv.path.length === 3 && String(ipv.path[1]).toLowerCase() === "properties" && String(ipv.path[2]).toLowerCase() === "ipaddress") {
      const sym = refTo({ ...ipv, path: [ipv.path[0]] }, TYPES.pip, `${name} gatewayIpAddress`, r.line).symbol;
      const ip = vpnPip.get(sym) ?? existingPip.get(sym);
      if (!ip) throw new Fail(`${name}: gatewayIpAddress points at public IP ${sym}, which no VPN gateway in this file uses.`, r.line);
      gatewayIp = ip;
    } else gatewayIp = str(ipv, `${name} gatewayIpAddress`, r.line);
    const lng: LocalNetworkGateway = { id: `bi-lgw-${slug(name)}`, name, gatewayIp, addressPrefixes: strs(get(props, "localNetworkAddressSpace", "addressPrefixes"), `${name} addressPrefixes`, r.line) };
    const bgp = get(props, "bgpSettings");
    if (bgp?.k === "obj") lng.bgp = { asn: num(get(bgp, "asn"), `${name} bgpSettings.asn`, r.line), peerIp: str(get(bgp, "bgpPeeringAddress"), `${name} bgpSettings.bgpPeeringAddress`, r.line) };
    lgws.push(lng);
    lgwBySym.set(r.symbol, lng);
  });
  adopt(TYPES.lgw, () => (t.localNetworkGateways ??= []), (c) => c.localNetworkGateways, lgwBySym);
  if (lgws.length) t.localNetworkGateways = lgws;
  const conns: VpnConnection[] = [];
  const erConns: ErConnection[] = [];
  each(TYPES.conn, (r, body) => {
    const name = nameOf(r, body);
    const props = get(body, "properties") as Obj | undefined;
    if (props?.k !== "obj") throw new Fail(`${name} has no properties.`, r.line);
    const type = str(get(props, "connectionType"), `${name} connectionType`, r.line);
    if (type.toLowerCase() === "expressroute") {
      const gw = ergwBySym.get(refTo(get(props, "virtualNetworkGateway1", "id"), TYPES.vgw, `${name} virtualNetworkGateway1`, r.line).symbol);
      const c = ercBySym.get(refTo(get(props, "peer", "id"), TYPES.erc, `${name} peer`, r.line).symbol);
      if (!gw || !c) throw new Fail(`${name}: virtualNetworkGateway1 must be an ExpressRoute gateway and peer an ExpressRoute circuit, both imported.`, r.line);
      if (get(props, "authorizationKey")) notes.push(`${name}: authorizationKey isn't simulated (circuit and gateway are in the same subscription here).`);
      for (const k of ["routingWeight", "expressRouteGatewayBypass", "enablePrivateLinkFastPath"]) if (get(props, k)) notes.push(`${name}: ${k} isn't simulated, so it was left off.`);
      erConns.push({ id: `bi-cn-${slug(name)}`, name, erGatewayId: gw.id, circuitId: c.id });
      return;
    }
    if (type.toLowerCase() !== "ipsec") throw new Fail(`${name}: ${type} connections aren't simulated yet (site-to-site 'IPsec' or 'ExpressRoute').`, r.line);
    const gw = vgwBySym.get(refTo(get(props, "virtualNetworkGateway1", "id"), TYPES.vgw, `${name} virtualNetworkGateway1`, r.line).symbol);
    const lng = lgwBySym.get(refTo(get(props, "localNetworkGateway2", "id"), TYPES.lgw, `${name} localNetworkGateway2`, r.line).symbol);
    if (!gw || !lng) throw new Fail(`${name}: its gateway or local network gateway wasn't imported.`, r.line);
    const kv = get(props, "sharedKey");
    if (!kv) throw new Fail(`${name}: sharedKey is missing.`, r.line);
    if (kv.k === "ref") throw new Fail(`${name}: sharedKey comes from parameter ${kv.path[0]}, which has no default value; give it one so the simulator knows the key.`, r.line);
    const c: VpnConnection = { id: `bi-cn-${slug(name)}`, name, vpnGatewayId: gw.id, localNetworkGatewayId: lng.id, sharedKey: str(kv, `${name} sharedKey`, r.line) };
    if (bool(get(props, "enableBgp"), "enableBgp")) c.enableBgp = true;
    for (const k of ["ipsecPolicies", "usePolicyBasedTrafficSelectors", "trafficSelectorPolicies", "connectionProtocol", "dpdTimeoutSeconds", "connectionMode", "ingressNatRules", "egressNatRules"]) {
      if (get(props, k)) notes.push(`${name}: ${k} isn't simulated, so it was left off.`);
    }
    conns.push(c);
  });
  if (conns.length) t.vpnConnections = conns;
  if (erConns.length) t.erConnections = erConns;

  // Front Door (Learn quickstart-create-front-door-bicep; azure/templates/microsoft.cdn/*). Profiles, then
  // endpoints and origin groups, origins, routes. ARM defaults: origin priority 1, weight 50, ports 80/443,
  // enabledState Enabled; route forwardingProtocol MatchRequest, supportedProtocols Http + Https,
  // linkToDefaultDomain Disabled, httpsRedirect Disabled. No healthProbeSettings = probes disabled.
  const fdBySym = new Map<string, FrontDoorProfile>();
  const fds: FrontDoorProfile[] = [];
  const fdEpBySym = new Map<string, { profile: FrontDoorProfile; name: string }>();
  const fdGroupBySym = new Map<string, { profile: FrontDoorProfile; group: FdOriginGroup }>();
  const enabledState = (v: BicepValue | undefined, what: string, line: number) => {
    const st = optStr(v, what, line);
    return st === undefined ? true : oneOf(st, ["Enabled", "Disabled"] as const, what, line) === "Enabled";
  };
  const fdParent = <T>(r: BicepResource, body: Obj, parentType: string, bySym: Map<string, T>, byName: (n: string) => T | undefined, what: string) => {
    const p = parentOf(r, body, parentType);
    const found = p.parent ? bySym.get(p.parent.symbol) : byName(p.parentName!);
    if (!found) throw new Fail(`its parent ${what} ${p.parent?.symbol ?? p.parentName} wasn't imported.`, r.line);
    return { parent: found, name: p.name };
  };
  each(TYPES.fd, (r, body) => {
    const name = nameOf(r, body);
    const skuName = str(get(body, "sku", "name"), `${name} sku.name`, r.line);
    if (/^(standard|premium)_(microsoft|verizon|akamai|chinacdn)|^standard_955bandwidth|^standard_avgbandwidth/i.test(skuName)) throw new Fail(`${name}: ${skuName} is an Azure CDN profile, not Front Door (Standard_AzureFrontDoor or Premium_AzureFrontDoor).`, r.line);
    const sku = oneOf(skuName, ["Standard_AzureFrontDoor", "Premium_AzureFrontDoor"] as const, `${name} sku.name`, r.line);
    const p: FrontDoorProfile = { id: `bi-afd-${slug(name)}`, name, sku, endpoints: [], originGroups: [], routes: [] };
    fds.push(p);
    fdBySym.set(r.symbol, p);
  });
  const fdByName = (n: string) => fds.find((x) => x.name.toLowerCase() === n.toLowerCase());
  each(TYPES.fdEndpoint, (r, body) => {
    const { parent, name } = fdParent(r, body, TYPES.fd, fdBySym, fdByName, "Front Door profile");
    if (!enabledState(get(body, "properties", "enabledState"), `${name} enabledState`, r.line)) notes.push(`${parent.name}/${name}: disabled endpoints aren't simulated; it was imported enabled.`);
    if (get(body, "properties", "autoGeneratedDomainNameLabelScope")) notes.push(`${parent.name}/${name}: autoGeneratedDomainNameLabelScope isn't simulated (the host name always comes from the endpoint name, like TenantReuse).`);
    parent.endpoints.push({ name });
    fdEpBySym.set(r.symbol, { profile: parent, name });
  });
  each(TYPES.fdGroup, (r, body) => {
    const { parent, name } = fdParent(r, body, TYPES.fd, fdBySym, fdByName, "Front Door profile");
    const props = get(body, "properties") as Obj | undefined;
    const lbs = get(props, "loadBalancingSettings") as Obj | undefined;
    const g: FdOriginGroup = { name, origins: [] };
    if (lbs?.k === "obj") {
      const n = get(lbs, "sampleSize"); if (n) g.sampleSize = num(n, `${name} sampleSize`, r.line);
      const x = get(lbs, "successfulSamplesRequired"); if (x) g.successfulSamplesRequired = num(x, `${name} successfulSamplesRequired`, r.line);
      const ms = get(lbs, "additionalLatencyInMilliseconds"); if (ms) { const v = num(ms, `${name} additionalLatencyInMilliseconds`, r.line); if (v) g.additionalLatencyMs = v; }
    }
    const hp = get(props, "healthProbeSettings");
    if (hp?.k === "obj") {
      g.probe = {
        path: optStr(get(hp, "probePath"), `${name} probePath`, r.line) ?? "/",
        method: oneOf(optStr(get(hp, "probeRequestType"), `${name} probeRequestType`, r.line) ?? "HEAD", ["HEAD", "GET"] as const, `${name} probeRequestType`, r.line),
        protocol: oneOf(optStr(get(hp, "probeProtocol"), `${name} probeProtocol`, r.line) ?? "Http", ["Http", "Https"] as const, `${name} probeProtocol`, r.line),
        intervalSeconds: get(hp, "probeIntervalInSeconds") ? num(get(hp, "probeIntervalInSeconds"), `${name} probeIntervalInSeconds`, r.line) : 100,
      };
    }
    const aff = optStr(get(props, "sessionAffinityState"), `${name} sessionAffinityState`, r.line);
    if (aff?.toLowerCase() === "enabled") notes.push(`${parent.name}/${name}: session affinity isn't simulated, so it was left off.`);
    parent.originGroups.push(g);
    fdGroupBySym.set(r.symbol, { profile: parent, group: g });
  });
  each(TYPES.fdOrigin, (r, body) => {
    const p = parentOf(r, body, TYPES.fdGroup);
    const found = p.parent ? fdGroupBySym.get(p.parent.symbol) : undefined;
    if (!found) throw new Fail(`an origin needs "parent: <origin group symbol>" pointing at an imported origin group.`, r.line);
    const name = p.name;
    const props = get(body, "properties") as Obj | undefined;
    if (props?.k !== "obj") throw new Fail(`${name} has no properties.`, r.line);
    /** A literal host, or a public IP resource's address (`pip.properties.ipAddress`). */
    const host = (v0: BicepValue | undefined, what: string): string => {
      const v = deref(v0);
      if (v?.k === "ref" && v.path.length === 3 && String(v.path[1]).toLowerCase() === "properties" && String(v.path[2]).toLowerCase() === "ipaddress") {
        const sym = refTo({ ...v, path: [v.path[0]] }, TYPES.pip, what, r.line).symbol;
        const ip = pipFor.get(sym) ?? existingPip.get(sym);
        if (!ip) throw new Fail(`${what} points at public IP ${sym}, which no load balancer, application gateway or firewall in this file uses.`, r.line);
        return ip;
      }
      if (v?.k === "ref") throw new Fail(`${what}: ${show(v)} isn't simulated; use a host name, an IP address or <public IP>.properties.ipAddress.`, v.line);
      return str(v, what, r.line);
    };
    const o: FdOrigin = { name, hostName: host(get(props, "hostName"), `${name} hostName`) };
    const hh = get(props, "originHostHeader");
    if (hh) { const h = host(hh, `${name} originHostHeader`); if (h !== o.hostName) o.originHostHeader = h; }
    const nOpt = (k: string) => { const v = get(props, k); return v === undefined ? undefined : num(v, `${name} ${k}`, r.line); };
    const hp = nOpt("httpPort"); if (hp !== undefined && hp !== 80) o.httpPort = hp;
    const sp = nOpt("httpsPort"); if (sp !== undefined && sp !== 443) o.httpsPort = sp;
    const pr = nOpt("priority"); if (pr !== undefined && pr !== FD_DEFAULT_PRIORITY) o.priority = pr;
    const w = nOpt("weight"); if (w !== undefined && w !== FD_DEFAULT_WEIGHT) o.weight = w;
    if (!enabledState(get(props, "enabledState"), `${name} enabledState`, r.line)) o.enabled = false;
    if (get(props, "sharedPrivateLinkResource")) notes.push(`${found.profile.name}/${name}: Private Link origins aren't simulated yet, so it connects over the internet.`);
    if (get(props, "originPath")) notes.push(`${found.profile.name}/${name}: an origin path isn't simulated, so it was left off.`);
    found.group.origins.push(o);
  });
  each(TYPES.fdRoute, (r, body) => {
    const p = parentOf(r, body, TYPES.fdEndpoint);
    const ep = p.parent ? fdEpBySym.get(p.parent.symbol) : undefined;
    if (!ep) throw new Fail(`a route needs "parent: <endpoint symbol>" pointing at an imported endpoint.`, r.line);
    const name = p.name;
    const props = get(body, "properties") as Obj | undefined;
    if (props?.k !== "obj") throw new Fail(`${name} has no properties.`, r.line);
    const g = fdGroupBySym.get(refTo(get(props, "originGroup", "id"), TYPES.fdGroup, `${name} originGroup`, r.line).symbol);
    if (!g || g.profile !== ep.profile) throw new Fail(`${name}: originGroup must be an origin group of the same profile.`, r.line);
    const protos = strs(get(props, "supportedProtocols"), `${name} supportedProtocols`, r.line).map((x) => oneOf(x, ["Http", "Https"] as const, `${name} supportedProtocols`, r.line));
    const route: FdRoute = {
      name, endpoint: ep.name, originGroup: g.group.name,
      patterns: strs(get(props, "patternsToMatch"), `${name} patternsToMatch`, r.line),
      protocols: protos.length ? protos : ["Http", "Https"],
      forwardingProtocol: oneOf(optStr(get(props, "forwardingProtocol"), `${name} forwardingProtocol`, r.line) ?? "MatchRequest", ["HttpOnly", "HttpsOnly", "MatchRequest"] as const, `${name} forwardingProtocol`, r.line),
    };
    if (!route.patterns.length) throw new Fail(`${name}: patternsToMatch is missing (e.g. [ '/*' ]).`, r.line);
    if (!enabledState(get(props, "enabledState"), `${name} enabledState`, r.line)) route.enabled = false;
    const link = optStr(get(props, "linkToDefaultDomain"), `${name} linkToDefaultDomain`, r.line);
    if (link?.toLowerCase() !== "enabled") notes.push(`${ep.profile.name}/${name}: linkToDefaultDomain isn't 'Enabled', so in Azure it only serves custom domains; custom domains aren't simulated, so it was imported on the endpoint's own domain.`);
    if (optStr(get(props, "httpsRedirect"), `${name} httpsRedirect`, r.line)?.toLowerCase() === "enabled") notes.push(`${ep.profile.name}/${name}: HTTPS redirect isn't simulated, so HTTP requests are served instead of redirected.`);
    const extras = ["customDomains", "ruleSets", "cacheConfiguration", "originPath"].filter((k) => get(props, k));
    if (extras.length) notes.push(`${ep.profile.name}/${name}: ${extras.join(", ")} aren't simulated yet, so they were left off.`);
    ep.profile.routes.push(route);
  });
  if (fds.length) t.frontDoors = fds;

  // Governance (slice 4b): management groups, subscription placement, management group policy assignments.
  const mgName = (v: BicepValue | undefined, what: string, line: number): string => {
    const x = deref(v);
    if (x?.k === "ref" && (x.path.length === 1 || (x.path.length === 2 && x.path[1] === "id"))) {
      const target = bySym.get(String(x.path[0]));
      if (target && typeOf(target) === TYPES.mg && target.body) return str(get(target.body, "name"), "name", target.line);
      throw new Fail(`${what}: ${String(x.path[0])} isn't a management group in this file.`, line);
    }
    if (x?.k === "call" && x.fn === "tenantResourceId" && x.args.length === 2) return str(x.args[1], what, line);
    const id = str(x, what, line);
    const m = /\/providers\/Microsoft\.Management\/managementGroups\/([^/]+)$/i.exec(id);
    if (!m) throw new Fail(`${what} must point at a management group.`, line);
    return m[1];
  };
  const groups: { id: string; displayName: string; parentId?: string }[] = [];
  const subParents: { id: string; parentId: string }[] = [];
  const pas: PolicyAssignment[] = [];
  each(TYPES.mg, (r, body) => {
    const id = nameOf(r, body);
    const parent = get(body, "properties", "details", "parent", "id");
    groups.push({ id, displayName: optStr(get(body, "properties", "displayName"), "displayName", r.line) ?? id, ...(parent ? { parentId: mgName(parent, "details.parent.id", r.line) } : {}) });
  });
  each(TYPES.mgSub, (r, body) => {
    const parent = body.props.get("parent");
    if (!parent) throw new Fail("a subscription placement needs parent: <management group>.", r.line);
    subParents.push({ id: nameOf(r, body), parentId: mgName(parent, "parent", r.line) });
  });
  each(TYPES.policyAssignment, (r, body) => {
    const id = nameOf(r, body);
    const scope = body.props.get("scope");
    if (!scope) throw new Fail("only policy assignments with scope: <management group> are imported (a resource group file's own assignments aren't simulated yet).", r.line);
    const defId = str(get(body, "properties", "policyDefinitionId"), "policyDefinitionId", r.line);
    const d = definitionFromArmId(defId);
    if (!d) throw new Fail(`policy definition ${defId} isn't simulated.`, r.line);
    const values: Record<string, string | string[]> = {};
    const pv = get(body, "properties", "parameters");
    if (pv?.k === "obj") for (const [k] of pv.props) {
      const v = deref(get(pv, k, "value"));
      if (v?.k === "arr") values[k] = strs(v, `parameters.${k}`, r.line);
      else values[k] = str(v, `parameters.${k}.value`, r.line);
    }
    const { parameters, unknown } = parametersFromArm(d.id, values);
    for (const u of unknown) notes.push(`${r.symbol}: parameter ${u} isn't one PacketWalk simulates for ${d.displayName}, so it was left out.`);
    const mode = optStr(get(body, "properties", "enforcementMode"), "enforcementMode", r.line);
    const notScopes = strs(get(body, "properties", "notScopes"), "notScopes", r.line);
    const description = optStr(get(body, "properties", "description"), "description", r.line);
    pas.push({ id, displayName: optStr(get(body, "properties", "displayName"), "displayName", r.line) ?? id, definitionId: d.id, scope: mgScope(mgName(scope, "scope", r.line)),
      ...(description ? { description } : {}), ...(notScopes.length ? { notScopes } : {}), ...(mode === "DoNotEnforce" ? { enforcementMode: "DoNotEnforce" as const } : {}), parameters });
  });
  const gov = importedGovernance(groups, subParents, pas);
  if (gov) t.governance = gov;

  // Regions and tags (governance slice 4): literal values only; `location: location` (the resource group's
  // region) means the lab region.
  for (const r of file.resources) {
    if (r.existing || r.loop || !r.body) continue;
    const kind = kindOfArmType(r.type);
    if (!kind) continue;
    const nv = deref(get(r.body, "name"));
    if (nv?.k !== "str" || nv.interpolated) continue;
    const lv = get(r.body, "location");
    const location = lv?.k === "str" && !lv.interpolated ? lv.v : undefined;
    const tv = get(r.body, "tags");
    let tags: Record<string, string> | undefined;
    if (tv?.k === "obj") {
      tags = {};
      for (const [k, v0] of tv.props) {
        const v = deref(v0);
        if (v?.k === "str" && !v.interpolated) tags[k] = v.v;
        else notes.push(`${r.symbol}: tag ${k} isn't a plain string, so it wasn't imported.`);
      }
    } else if (tv) notes.push(`${r.symbol}: tags must be an object of plain strings to be imported.`);
    if (location || tags) applyImportedMeta(t, kind, nv.v, location, tags);
  }

  // What wasn't imported
  const known = new Set<string>(Object.values(TYPES));
  const roleAssignments = file.resources.filter((r) => typeOf(r) === TYPES.roleAssignment);
  if (roleAssignments.length) notes.push(`${roleAssignments.length} role assignment(s) skipped: they name principals by object ID, so the lab tenant's own assignments are kept.`);
  for (const r of file.resources) {
    if (r.loop) errors.push({ line: r.line, message: `${r.symbol}: loops ([for ...]) aren't supported by the importer.` });
    else if (r.existing && typeOf(r) === TYPES.mg) continue;
    else if (r.existing && adoptedSyms.has(r.symbol)) continue;
    else if (r.existing && ctx) errors.push({ line: r.line, message: `${r.symbol}: referring to an existing ${r.type} isn't simulated yet; declare it in the file instead.` });
    else if (r.existing) notes.push(`${r.symbol}: "existing" resources aren't imported (only resources this file deploys); references to them work when the file is deployed by a pipeline.`);
    else if (!known.has(typeOf(r))) notes.push(`${r.symbol} (${r.type}) isn't simulated, so it wasn't imported.`);
    else if (r.condition && typeOf(r) !== TYPES.roleAssignment) notes.push(`${r.symbol} is deployed only if (${r.condition}); it was imported as if the condition were true.`);
  }
  if (t.vms.length) notes.push("VM listening ports, ICMP blocking, DNS server roles and BGP routers are guest settings, not template properties: set them on each VM's blade.");
  for (const x of file.other.filter((o) => o.kind === "module")) notes.push(`Module ${x.name} (line ${x.line}) isn't followed: paste its resources in directly.`);

  // Existing resources were only there to resolve references: the deployment doesn't touch them.
  if (adopted.size) {
    const rec = t as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) if (Array.isArray(v)) rec[k] = v.filter((x: { id?: string }) => !(x && typeof x === "object" && x.id && adopted.has(x.id)));
  }
  return { topology: assignIps(t), errors: errors.sort((a, b) => a.line - b.line), notes, ...(poolJoins.length ? { existingPoolJoins: poolJoins } : {}) };
}

/** The simulated address of a public IP named as exports name them, owned by a resource at that placement. */
function existingPublicIp(t: Topology, name: string, sc: PlacementRef): string | undefined {
  const r = policyResources(t).find((x) => x.type === "Microsoft.Network/publicIPAddresses" && x.name.toLowerCase() === name.toLowerCase());
  if (!r?.link) return undefined;
  const [kind, id] = r.link;
  const i = Number(r.key.split(":").pop());
  const own = (list: { id: string }[] | undefined) => (list ?? []).find((x) => x.id === id);
  const owner = own(({ firewalls: t.firewalls, appgateways: t.appGateways, routeservers: t.routeServers, loadbalancers: t.loadBalancers, natgateways: t.natGateways, vpngateways: t.vpnGateways } as Record<string, { id: string }[] | undefined>)[kind]);
  if (!owner || !samePlacement(placementOf(owner), sc)) return undefined;
  if (kind === "firewalls") return (owner as Firewall).publicIp;
  if (kind === "appgateways") return (owner as AppGateway).publicIp;
  if (kind === "routeservers") return (owner as RouteServer).publicIp;
  if (kind === "loadbalancers") return (owner as LoadBalancer).frontends[i]?.publicIp;
  if (kind === "natgateways") return (owner as NatGateway).publicIps[i];
  if (kind === "vpngateways") return (owner as VpnGateway).publicIps?.[i];
  return undefined;
}
