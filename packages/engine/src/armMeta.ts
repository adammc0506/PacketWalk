// Tags and region in exported and imported templates (governance slice 4).
//
// Every resource that supports tags and location (Azure Policy's "Indexed" resources) is written with
// its region and tags: Bicep `location:` / `tags: { ... }`, Terraform `location =` / `tags = { ... }`.
// A resource in the lab region keeps `location: location` (the file's parameter, the resource group's
// region) so a template stays portable; one in another region gets the region as a literal, like a
// template exported from the portal. Public IPs and NICs carry their owner's tags, as PacketWalk's
// policy engine evaluates them (they're created with their owner), so a "Require a tag" Deny policy
// passes for them in real Azure too.
//
// Learn (azure-resource-manager/management/tag-resources): tags are name/value pairs on the resource;
// "Tags applied to the resource group or subscription aren't inherited by the resources", and a tag
// name is limited to 512 characters, a value to 256 (storage accounts: 128 / 256).
// Learn (azure-resource-manager/bicep/resource-declaration): `location` and `tags` are top-level
// resource properties. azurerm: `location` and `tags` (a map of strings) are arguments of every
// resource that supports them.

import type { Topology } from "./types";
import { collection, RESOURCE_TYPES, type ResourceKind } from "./identity";
import { LAB_LOCATION, policyResources, type Tags } from "./policy";

const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const tq = (s: string) => JSON.stringify(s);

export interface ArmMetaValue { location?: string; tags: Tags }

/** `<lower ARM type>|<lower name>` -> the region (only when it isn't the lab region) and tags to write. */
export function armMetaMap(t: Topology): Map<string, ArmMetaValue> {
  const out = new Map<string, ArmMetaValue>();
  for (const r of policyResources(t)) {
    if (!r.indexed) continue;
    const loc = r.location && r.location !== "global" && r.location.toLowerCase() !== LAB_LOCATION ? r.location : undefined;
    if (!loc && !Object.keys(r.tags).length) continue;
    out.set(`${r.type.toLowerCase()}|${r.name.toLowerCase()}`, { location: loc, tags: r.tags });
  }
  return out;
}

const bicepKey = (k: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : q(k));

/** Add regions and tags to Bicep the exporter wrote: every top-level `location: location` line of a resource with either. */
export function bicepWithMeta(text: string, t: Topology): string {
  const meta = armMetaMap(t);
  if (!meta.size) return text;
  const out: string[] = [];
  let type = "";
  let name: string | undefined;
  for (const line of text.split("\n")) {
    const head = /^resource \S+ '([^'@]+)@[^']*'/.exec(line);
    if (head) { type = head[1].toLowerCase(); name = undefined; }
    const n = /^ {2}name: '((?:[^'\\]|\\.)*)'$/.exec(line);
    if (n && name === undefined) name = n[1].replace(/\\(.)/g, "$1");
    if (line === "  location: location" && name !== undefined) {
      const m = meta.get(`${type}|${name.toLowerCase()}`);
      if (m) {
        out.push(m.location ? `  location: ${q(m.location)}` : line);
        const keys = Object.keys(m.tags);
        if (keys.length) out.push("  tags: {", ...keys.map((k) => `    ${bicepKey(k)}: ${q(m.tags[k])}`), "  }");
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

/** azurerm resource types PacketWalk writes, and the ARM type each one creates. */
export const AZURERM_ARM_TYPES: Record<string, string> = {
  azurerm_virtual_network: RESOURCE_TYPES.vnets,
  azurerm_linux_virtual_machine: RESOURCE_TYPES.vms,
  azurerm_windows_virtual_machine: RESOURCE_TYPES.vms,
  azurerm_virtual_machine: RESOURCE_TYPES.vms,
  azurerm_network_security_group: RESOURCE_TYPES.nsgs,
  azurerm_route_table: RESOURCE_TYPES.routetables,
  azurerm_firewall: RESOURCE_TYPES.firewalls,
  azurerm_firewall_policy: RESOURCE_TYPES.fwpolicies,
  azurerm_private_dns_zone: RESOURCE_TYPES.dnszones,
  azurerm_storage_account: RESOURCE_TYPES.storage,
  azurerm_private_endpoint: RESOURCE_TYPES.privateendpoints,
  azurerm_lb: RESOURCE_TYPES.loadbalancers,
  azurerm_nat_gateway: RESOURCE_TYPES.natgateways,
  azurerm_application_gateway: RESOURCE_TYPES.appgateways,
  azurerm_web_application_firewall_policy: RESOURCE_TYPES.wafpolicies,
  azurerm_private_dns_resolver: RESOURCE_TYPES.dnsresolvers,
  azurerm_private_dns_resolver_dns_forwarding_ruleset: RESOURCE_TYPES.dnsrulesets,
  azurerm_route_server: RESOURCE_TYPES.routeservers,
  azurerm_virtual_network_gateway: RESOURCE_TYPES.vpngateways,
  azurerm_local_network_gateway: RESOURCE_TYPES.localgateways,
  azurerm_virtual_network_gateway_connection: RESOURCE_TYPES.connections,
  azurerm_express_route_circuit: RESOURCE_TYPES.ercircuits,
  azurerm_cdn_frontdoor_profile: RESOURCE_TYPES.frontdoors,
  azurerm_public_ip: "Microsoft.Network/publicIPAddresses",
  azurerm_network_interface: "Microsoft.Network/networkInterfaces",
};

/** Add regions and tags to Terraform the exporter wrote: every `location = azurerm_resource_group.lab.location` line of a resource with either. */
export function terraformWithMeta(text: string, t: Topology): string {
  const meta = armMetaMap(t);
  if (!meta.size) return text;
  const out: string[] = [];
  let type = "";
  let name: string | undefined;
  for (const line of text.split("\n")) {
    const head = /^resource "([a-z0-9_]+)" "[^"]+" \{$/.exec(line);
    if (head) { type = (AZURERM_ARM_TYPES[head[1]] ?? "").toLowerCase(); name = undefined; }
    const n = /^ {2}name +=  ?(".*")$/.exec(line);
    if (n && name === undefined) { try { name = JSON.parse(n[1]) as string; } catch { /* not a literal name */ } }
    const loc = /^( {2}location +=  ?)azurerm_resource_group\.lab\.location$/.exec(line);
    if (loc && name !== undefined && type) {
      const m = meta.get(`${type}|${name.toLowerCase()}`);
      if (m) {
        out.push(m.location ? `${loc[1]}${tq(m.location)}` : line);
        const keys = Object.keys(m.tags);
        if (keys.length) {
          const width = loc[1].trimEnd().length - 4; // "  " + key + " ="
          out.push(`  ${"tags".padEnd(width)} = {`, ...keys.map((k) => `    ${tq(k)} = ${tq(m.tags[k])}`), "  }");
        }
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Normalise a region as templates write it ("UK South", "uksouth"). */
export const normaliseLocation = (s: string) => s.toLowerCase().replace(/\s+/g, "");

/** Kind of a top-level ARM type (lower case), for importers. */
export function kindOfArmType(type: string): ResourceKind | undefined {
  const lc = type.toLowerCase();
  return (Object.keys(RESOURCE_TYPES) as ResourceKind[]).find((k) => RESOURCE_TYPES[k].toLowerCase() === lc);
}

/**
 * Put an imported resource's region and tags on the object the importer made for it (found by kind and
 * name). Returns false when there's no such object (the resource didn't import).
 */
export function applyImportedMeta(t: Topology, kind: ResourceKind, name: string, location: string | undefined, tags: Tags | undefined): boolean {
  const o = collection(t, kind).find((r) => r.name.toLowerCase() === name.toLowerCase()) as { location?: string; tags?: Tags } | undefined;
  if (!o) return false;
  if (location && kind !== "frontdoors" && kind !== "dnszones") {
    const l = normaliseLocation(location);
    if (l !== LAB_LOCATION && l !== "global") o.location = l;
  }
  if (tags && Object.keys(tags).length) o.tags = { ...tags };
  return true;
}
