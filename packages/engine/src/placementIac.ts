// Placement in exported templates (governance slice 4c).
//
// main.bicep is a resource group deployment: `az deployment group create -g rg-packetwalk` creates every
// resource it declares in that one group. Resources the lab has placed in other resource groups (or other
// subscriptions) therefore aren't declared as resources the file deploys. When something in rg-packetwalk
// refers to one of them (a spoke peered to a hub VNet in rg-connectivity, a subnet using an NSG in
// rg-security, a private endpoint's zone group writing to a zone in rg-dns), the file declares it as an
// `existing` resource with `scope: resourceGroup(...)`, and subnet ids use the scoped resourceId form.
//
// Learn (azure-resource-manager/bicep/existing-resource): "To reference a resource that's outside the
// current scope, use the scope property", e.g. `scope: resourceGroup(exampleRG)`; the resource isn't
// redeployed. Learn (azure-resource-manager/templates/template-functions-resource#resourceid):
// resourceId([subscriptionId], [resourceGroupName], resourceType, resourceName1, ...) "Use this function
// when the resource name is ambiguous or not provisioned within the same template"; without the first two
// it is the current deployment's subscription and resource group. Learn (bicep/scope-extension-resources):
// an extension resource such as a role assignment can only use `scope:` a resource in the file's own
// target scope, so role assignments on resources in other groups are listed as not exported.
// Learn (bicep/child-resource-name-type): a child resource lives in its parent's resource group, so the
// children of a resource in another group (peerings, records, rule collection groups ...) go with it.

import { LAB_RESOURCE_GROUP, LAB_SUBSCRIPTION_ID, subscriptionName } from "./governance";
import { AZURERM_ARM_TYPES } from "./armMeta";
import { policyResources } from "./policy";
import type { Topology } from "./types";

export interface PlacementRef { subscriptionId: string; resourceGroup: string }

const lc = (s: string) => s.toLowerCase();
const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** `<lower ARM type>|<lower name>` -> placement, for every resource (NICs and public IPs included) outside rg-packetwalk. */
export function outsidePlacements(t: Topology): Map<string, PlacementRef> {
  const out = new Map<string, PlacementRef>();
  for (const r of policyResources(t)) {
    if (r.key.startsWith("subnet:") || r.key.startsWith("peering:")) continue;
    const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\//i.exec(r.id);
    if (!m) continue;
    if (lc(m[1]) === lc(LAB_SUBSCRIPTION_ID) && lc(m[2]) === lc(LAB_RESOURCE_GROUP)) continue;
    out.set(`${lc(r.type)}|${lc(r.name)}`, { subscriptionId: m[1], resourceGroup: m[2] });
  }
  return out;
}

/** The Bicep scope expression for a resource group: `resourceGroup('rg')`, with the subscription id when it isn't the lab's. */
export function bicepRgScope(p: PlacementRef): string {
  return lc(p.subscriptionId) === lc(LAB_SUBSCRIPTION_ID) ? `resourceGroup(${q(p.resourceGroup)})` : `resourceGroup(${q(p.subscriptionId)}, ${q(p.resourceGroup)})`;
}

interface Block { head: string; sym: string; type: string; api: string; lines: string[]; name?: string; parent?: string; scope?: string }

const HEAD = /^resource (\S+) '([^'@]+)@([^']+)'( existing)? = (?:if \(.*\) )?\{$/;

/**
 * Rewrite Bicep the exporter wrote so it only deploys rg-packetwalk's resources: resources placed
 * elsewhere become `existing` references (only if something still refers to them), their child resources
 * are left out, dependsOn entries on them are dropped and resourceId() calls naming them get the
 * subscription and resource group.
 */
export function bicepWithPlacement(text: string, t: Topology): string {
  const outside = outsidePlacements(t);
  if (!outside.size) return text;
  // Split into top-level resource blocks and everything else.
  const parts: (string | Block)[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = HEAD.exec(lines[i]);
    if (!m) { parts.push(lines[i]); continue; }
    const b: Block = { head: lines[i], sym: m[1], type: m[2], api: m[3], lines: [] };
    while (++i < lines.length && lines[i] !== "}") {
      b.lines.push(lines[i]);
      const n = /^ {2}name: '((?:[^'\\]|\\.)*)'$/.exec(lines[i]);
      if (n && b.name === undefined) b.name = n[1].replace(/\\(.)/g, "$1");
      const p = /^ {2}parent: (\S+)$/.exec(lines[i]);
      if (p) b.parent = p[1];
      const s = /^ {2}scope: (\S+)$/.exec(lines[i]);
      if (s) b.scope = s[1];
    }
    parts.push(b);
  }
  const placeOf = new Map<string, PlacementRef>(); // symbol -> placement, for resources in other groups
  const dropped = new Set<string>();
  const skipped: string[] = [];
  for (const b of parts) {
    if (typeof b === "string") continue;
    if ((b.parent && (placeOf.has(b.parent) || dropped.has(b.parent))) || (b.scope && (placeOf.has(b.scope) || dropped.has(b.scope)))) { dropped.add(b.sym); continue; }
    const p = b.name !== undefined && !b.parent ? outside.get(`${lc(b.type)}|${lc(b.name)}`) : undefined;
    if (p) {
      placeOf.set(b.sym, p);
      if (!/^Microsoft\.Network\/(networkInterfaces|publicIPAddresses)$/i.test(b.type)) skipped.push(`${b.name} (${p.resourceGroup}${lc(p.subscriptionId) === lc(LAB_SUBSCRIPTION_ID) ? "" : `, ${subscriptionName(t, p.subscriptionId)}`})`);
    }
  }
  if (!placeOf.size && !dropped.size) return text;
  const gone = (s: string) => placeOf.has(s) || dropped.has(s);
  // resourceId('<Namespace>/<type>/...', <first name>, ...) for a resource in another group gets its subscription and group.
  const nameToSym = new Map<string, string>();
  for (const b of parts) if (typeof b !== "string" && b.name !== undefined && placeOf.has(b.sym)) nameToSym.set(`${lc(b.type)}|${lc(b.name)}`, b.sym);
  const fixLine = (line: string): string | undefined => {
    const dep = /^(\s*dependsOn: \[ )(.*)( \])$/.exec(line);
    if (dep) {
      const keep = dep[2].split(",").map((s) => s.trim()).filter((s) => s && !gone(s));
      return keep.length ? `${dep[1]}${keep.join(", ")}${dep[3]}` : undefined;
    }
    return line.replace(/resourceId\('([A-Za-z.]+\/[A-Za-z]+)((?:\/[A-Za-z]+)*)', ([A-Za-z_][A-Za-z0-9_]*\.name|'(?:[^'\\]|\\.)*')/g, (all, top: string, rest: string, first: string) => {
      const sym = first.endsWith(".name") ? first.slice(0, -5) : nameToSym.get(`${lc(top)}|${lc(first.slice(1, -1).replace(/\\(.)/g, "$1"))}`);
      const p = sym ? placeOf.get(sym) : undefined;
      return p ? `resourceId(${q(p.subscriptionId)}, ${q(p.resourceGroup)}, '${top}${rest}', ${first}` : all;
    });
  };
  const body: string[] = [];
  for (const b of parts) {
    if (typeof b === "string") { const f = fixLine(b); if (f !== undefined) body.push(f); continue; }
    if (dropped.has(b.sym)) continue;
    const p = placeOf.get(b.sym);
    if (p) {
      body.push(`resource ${b.sym} '${b.type}@${b.api}' existing = {`, `  name: ${q(b.name!)}`, `  scope: ${bicepRgScope(p)}`, "}");
      continue;
    }
    body.push(b.head);
    for (const l of b.lines) { const f = fixLine(l); if (f !== undefined) body.push(f); }
    body.push("}");
  }
  // Leave out `existing` declarations nothing refers to (with the blank line before them).
  const out: string[] = [];
  const all = body.join("\n");
  for (let i = 0; i < body.length; i++) {
    const m = /^resource (\S+) '[^']+' existing = \{$/.exec(body[i]);
    if (m && placeOf.has(m[1])) {
      const uses = all.split(new RegExp(`\\b${m[1]}\\b`)).length - 1;
      if (uses <= 1) {
        if (out.length && out[out.length - 1] === "") out.pop();
        i += 3;
        continue;
      }
    }
    out.push(body[i]);
  }
  // Say so near the top, after the deploy command.
  const at = out.findIndex((l) => l.startsWith("//   az deployment group create"));
  if (at >= 0) out[at] = out[at].replace("-g <resource-group>", `-g ${LAB_RESOURCE_GROUP}`);
  if (skipped.length) {
    out.splice(at + 1, 0, "// It deploys the resources in rg-packetwalk only. These are in other resource groups, so they aren't",
      "// deployed here; the ones this file refers to are declared `existing` with scope: resourceGroup(...):",
      ...wrap(skipped, "//   "));
  }
  return out.join("\n");
}

/** Items joined with ", ", wrapped between items. */
function wrap(items: string[], prefix: string, width = 110): string[] {
  const out: string[] = [];
  let cur = "";
  for (const w of items) {
    if (cur && (prefix + cur + ", " + w).length > width) { out.push(prefix + cur + ","); cur = w; } else cur = cur ? `${cur}, ${w}` : w;
  }
  if (cur) out.push(prefix + cur);
  return out;
}

/** Terraform provider alias for a subscription: `sub_<name>`. */
export function providerAlias(t: Topology, subscriptionId: string): string {
  return `sub_${subscriptionName(t, subscriptionId).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || subscriptionId.slice(0, 8)}`;
}

const TF_HEAD = /^resource "([a-z0-9_]+)" "([^"]+)" \{$/;
const TF_RG = /^( {2}resource_group_name +=  ?)azurerm_resource_group\.lab\.name$/;
const TF_REF = /^ {2}([a-z_]+) += (azurerm_[a-z0-9_]+)\.([A-Za-z0-9_]+)\.(?:name|id)$/;

/**
 * Terraform isn't scoped to one resource group: each resource names its own. Resources the lab placed in
 * other groups get that group's name (a literal: the group itself is managed outside this configuration),
 * and those in other subscriptions an aliased azurerm provider with that subscription_id (azurerm docs:
 * "provider" meta-argument and `alias`; the provider's subscription_id argument). Child resources follow
 * their parent (the first reference in the block, other than a remote_* one).
 */
export function terraformWithPlacement(text: string, t: Topology): string {
  const outside = outsidePlacements(t);
  if (!outside.size) return text;
  const lab: PlacementRef = { subscriptionId: LAB_SUBSCRIPTION_ID, resourceGroup: LAB_RESOURCE_GROUP };
  const lines = text.split("\n");
  const placed = new Map<string, PlacementRef>(); // "<type>.<label>" -> placement
  const out: string[] = [];
  const subs = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = TF_HEAD.exec(lines[i]);
    if (!m) { out.push(lines[i]); continue; }
    const block: string[] = [];
    while (++i < lines.length && lines[i] !== "}") block.push(lines[i]);
    let name: string | undefined;
    for (const l of block) { const n = /^ {2}name +=  ?(".*")$/.exec(l); if (n) { try { name = JSON.parse(n[1]) as string; } catch { /* not a literal */ } break; } }
    const armType = AZURERM_ARM_TYPES[m[1]];
    let p: PlacementRef | undefined = armType && name !== undefined ? outside.get(`${lc(armType)}|${lc(name)}`) ?? lab : undefined;
    if (!p) {
      for (const l of block) {
        const r = TF_REF.exec(l);
        if (!r || r[1] === "resource_group_name" || r[1].startsWith("remote_")) continue;
        const q2 = placed.get(`${r[2]}.${r[3]}`);
        if (q2) { p = q2; break; }
      }
    }
    p ??= lab;
    placed.set(`${m[1]}.${m[2]}`, p);
    const otherSub = lc(p.subscriptionId) !== lc(LAB_SUBSCRIPTION_ID);
    out.push(lines[i - block.length - 1]);
    if (otherSub) { out.push(`  provider = azurerm.${providerAlias(t, p.subscriptionId)}`); subs.add(p.subscriptionId); }
    for (const l of block) {
      const rg = TF_RG.exec(l);
      out.push(rg && lc(p.resourceGroup) !== lc(LAB_RESOURCE_GROUP) || rg && otherSub ? `${rg![1]}${JSON.stringify(p.resourceGroup)}` : l);
    }
    out.push("}");
  }
  // Aliased providers after the default one.
  const prov = out.findIndex((l) => l === 'provider "azurerm" {');
  const at = prov < 0 ? -1 : out.findIndex((l, i) => i > prov && l === "}");
  const extra: string[] = [];
  for (const s of subs) extra.push("", "provider \"azurerm\" {", `  alias           = ${JSON.stringify(providerAlias(t, s))}`, `  subscription_id = ${JSON.stringify(s)}`, "  features {}", "}");
  if (at >= 0) out.splice(at + 1, 0, ...extra);
  const head = out.findIndex((l) => l.startsWith("# Generated by PacketWalk"));
  const names = [...new Set([...outside.values()].map((x) => x.resourceGroup))];
  out.splice(head + 1, 0, `# Resources in other resource groups (${names.join(", ")}) name their group, which must already exist;`, "# resources in other subscriptions use an aliased azurerm provider.");
  return out.join("\n");
}
