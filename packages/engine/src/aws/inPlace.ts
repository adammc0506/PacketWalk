// Updating a resource of a stack in place, whatever its type. The template's handlers only make things, so the resource is made twice on the side, with the properties it had and with the new ones, and what differs between
// the two is what the update changes. That's done to the real one, and everything else about it stays: "CloudFormation updates the resource without disrupting operation of that resource and without changing the resource's physical ID"
// (https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-update-behaviors.html).
// PacketWalk: so an update is refused by the rules for making the resource, and by `validate` at the end.
import { nodeSource, Properties, toJson } from "./properties";
import { Refused, Stack, type Json, type Made } from "./deployment";
import type { Handler } from "./cloudformationImport";
import type { TemplateResource } from "./cfnTemplate";
import { updateRepository } from "./codeCommit";
import { updatePipeline } from "./codePipeline";
import { setEndpointSubnets } from "./interfaceEndpoints";
import { setLoadBalancerSubnets } from "./loadBalancers";
import { associateFirewallPolicy, setFirewallSubnets } from "./networkFirewall";
import { deleteResource } from "./stackDeletion";
import { resizePrefixList } from "./prefixLists";
import type { AwsTopology, StackResource } from "./topology";
import { modifyVpnConnection } from "./vpn";
import type { YamlNode } from "../shared/yaml";

type Value = unknown;
type Obj = Record<string, Value>;
const isObj = (x: Value): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);

/** The same whatever the order of the keys. `given`: ids that someone chose, such as an origin's. The others are made up, and say nothing about the content. */
export function canonical(x: Value, given: (id: string) => boolean): string {
  if (Array.isArray(x)) return `[${x.map((y) => canonical(y, given)).join()}]`;
  if (isObj(x)) return `{${Object.keys(x).filter((k) => x[k] !== undefined && !(madeUp(k) && !given(String(x[k])))).sort().map((k) => `${k}:${canonical(x[k], given)}`).join()}}`;
  return JSON.stringify(x) ?? "";
}
const madeUp = (key: string): boolean => key === "id" || key === "endpointId";

/** Three versions of the same thing: what's there, and what the old and the new properties make. What's the same in those two stays as it is. */
export function merge(live: Value, was: Value, now: Value, given: (id: string) => boolean): Value {
  const same = (a: Value, b: Value) => a === b || canonical(a, given) === canonical(b, given);
  if (same(was, now)) return live;
  if (Array.isArray(live) && Array.isArray(was) && Array.isArray(now)) return mergeLists(live, was, now, given);
  if (!isObj(live) || !isObj(was) || !isObj(now)) return now;
  const out: Obj = { ...live };
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (madeUp(k) && !given(String(now[k]))) continue;
    if (same(was[k], now[k])) continue;
    if (now[k] === undefined) delete out[k];
    else out[k] = live[k] === undefined ? now[k] : merge(live[k], was[k], now[k], given);
  }
  return out;
}
function mergeLists(live: Value[], was: Value[], now: Value[], given: (id: string) => boolean): Value[] {
  const ids = new Set(live.flatMap((x) => (isObj(x) && typeof x.id === "string" ? [x.id] : [])));
  /** What makes two of them the same one: an id that's there already, the subnet of a network interface, or else everything about it. */
  const keyed = (list: Value[], byId: boolean) => {
    const seen = new Map<string, number>();
    return list.map((x) => {
      const key = byId && isObj(x) && ids.has(String(x.id)) ? `id ${String(x.id)}` : isObj(x) && typeof x.subnetId === "string" && "privateIp" in x ? `subnet ${x.subnetId}` : canonical(x, given);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      return { key: `${n} ${key}`, x };
    });
  };
  const [before, after] = [keyed(was, true), keyed(now, true)], old = new Map(before.map((e) => [e.key, e.x])), next = new Map(after.map((e) => [e.key, e.x]));
  const byId = keyed(live, true), byContent = keyed(live, false);
  /** Which one of `old` something that's there is, if it's one of them. */
  const keys = live.map((_, i) => [byId[i].key, byContent[i].key].find((k) => old.has(k)));
  const there = new Map(keys.flatMap((k, i) => (k ? [[k, live[i]] as const] : [])));
  const updated = (k: string) => merge(there.get(k), old.get(k), next.get(k), given);
  // Nobody touched the list: then it's in the order of the template, which can matter.
  if (keys.length === before.length && keys.every((k, i) => k === before[i].key)) return after.map((e) => (there.has(e.key) ? updated(e.key) : e.x));
  return [...live.flatMap((x, i) => { const k = keys[i]; return k === undefined ? [x] : next.has(k) ? [updated(k)] : []; }), ...after.filter((e) => !old.has(e.key) && !byId.some((l) => l.key === e.key)).map((e) => e.x)];
}

/** Puts one id in the place of another, everywhere. */
function renamed(x: Value, from: string, to: string): Value {
  if (typeof x === "string") return x.includes(from) ? x.replaceAll(from, to) : x;
  if (Array.isArray(x)) { const y = x.map((v) => renamed(v, from, to)); return y.some((v, i) => v !== x[i]) ? y : x; }
  if (!isObj(x)) return x;
  const entries = Object.entries(x).map(([k, v]) => [k, renamed(v, from, to)] as const);
  return entries.some(([k, v]) => v !== x[k]) ? Object.fromEntries(entries) : x;
}

/** The network without a resource. When AWS wouldn't delete it, because something needs it, or keeps it for a while, as an account that's closed, it's only taken out of the lists. */
export function without(t: AwsTopology, r: StackResource): AwsTopology {
  const { signedInAs, assumedRole, acting } = t, done = deleteResource({ ...t, signedInAs: undefined, assumedRole: undefined, acting: undefined }, r);
  if (!done.error && !(r.id && isThere(done.topology, r.id))) return { ...done.topology, signedInAs, assumedRole, ...(acting ? { acting } : {}) };
  const not = <T extends { id: string }>(list: T[]) => list.filter((x) => x.id !== r.id), o = t.organization;
  return {
    ...(Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Array.isArray(v) ? not(v as { id: string }[]) : (v as unknown)])) as unknown as AwsTopology),
    ...(o ? { organization: { ...o, units: not(o.units), accounts: not(o.accounts), policies: not(o.policies) } } : {}),
  };
}

/** Whether something has this id. What only names it, such as a blackhole route, doesn't count. */
export function isThere(t: AwsTopology, id: string): boolean {
  const { stacks: _none, whole: _all, organization: o, ...lists } = t, listeners = t.loadBalancers.flatMap((l) => l.listeners);
  return [...Object.values(lists).filter((x) => Array.isArray(x)), listeners, ...listeners.map((l) => l.rules), ...(o ? [[o], o.units, o.accounts, o.policies] : [])].some((list) => (list as { id: string }[]).some((x) => x.id === id));
}

/** Runs two things that make up ids with the same luck, so that they make up the same ones. */
function alike<A, B>(first: () => A, second: () => B): [A, B] {
  const real = Math.random, drawn: number[] = [];
  let at = 0;
  try {
    Math.random = () => { const v = real(); drawn.push(v); return v; };
    const a = first();
    Math.random = () => (at < drawn.length ? drawn[at++] : real());
    return [a, second()];
  } finally { Math.random = real; }
}

/** From properties as a stack keeps them. */
export function fromJson(x: unknown, line: number): YamlNode {
  if (Array.isArray(x)) return { kind: "seq", line, col: 1, items: x.map((y) => fromJson(y, line)) };
  if (isObj(x)) return { kind: "map", line, col: 1, entries: Object.entries(x).map(([key, v]) => ({ key, line, col: 1, value: fromJson(v, line) })) };
  return { kind: "scalar", line, col: 1, value: String(x), quoted: typeof x === "string" };
}

/** What gives a list of subnets a network interface in each. The new ones' addresses can't be picked on the side, where the old ones aren't: so these go through the action that changes the subnets. */
const SUBNETS: Record<string, { keys: string[]; list: "loadBalancers" | "vpcEndpoints" | "networkFirewalls" }> = {
  "AWS::ElasticLoadBalancingV2::LoadBalancer": { keys: ["Subnets", "SubnetMappings"], list: "loadBalancers" },
  "AWS::EC2::VPCEndpoint": { keys: ["SubnetIds"], list: "vpcEndpoints" },
  "AWS::NetworkFirewall::Firewall": { keys: ["SubnetMappings"], list: "networkFirewalls" },
};
function changeSubnets(s: Stack, r: StackResource, p: Properties): void {
  const mappings = p.each("SubnetMappings"), id = r.id!, subnets = mappings.length ? mappings.map((m) => m.need("SubnetId")) : p.texts(r.type === "AWS::EC2::VPCEndpoint" ? "SubnetIds" : "Subnets");
  const by = (key: string) => Object.fromEntries(mappings.flatMap((m) => { const v = m.text(key); return v ? [[m.need("SubnetId"), v]] : []; }));
  if (r.type === "AWS::EC2::VPCEndpoint") s.act((t) => setEndpointSubnets(t, id, subnets));
  else if (r.type === "AWS::NetworkFirewall::Firewall") s.act((t) => setFirewallSubnets(t, id, subnets));
  else s.act((t) => setLoadBalancerSubnets(t, id, subnets, { allocationIds: by("AllocationId"), privateIps: by("PrivateIPv4Address") }));
}

/** "The name of the record", and "the ID of the VPN gateway": both can change in place, and the Ref with them (aws-resource-route53-recordset.html, aws-resource-ec2-vpngatewayroutepropagation.html). */
export const refFollows = (type: string): boolean => type === "AWS::Route53::RecordSet" || type === "AWS::EC2::VPNGatewayRoutePropagation";

type Attributes = NonNullable<StackResource["attributes"]>;
/** Every attribute that has a value now. */
export function attributesNow(m: Made): Attributes {
  return Object.fromEntries(Object.entries(m.attributes ?? {}).flatMap(([k, get]) => { let v: Json | undefined; try { v = get(); } catch { /* It's gone. */ } return typeof v === "string" || Array.isArray(v) ? [[k, v as string | string[]]] : []; }));
}

/**
 * Changes a resource from its old properties to new ones, in `s`. `changed`: which ones differ. Gives the properties that nobody read, and the attributes and the Ref it has afterwards.
 * The Ref stays, except for the types of `refFollows`.
 */
export function updateInPlace(s: Stack, r: StackResource, item: TemplateResource, handler: Handler, properties: YamlNode, changed: string[]): { unread: string[]; attributes: Attributes; ref: string } {
  const base = without(s.t, r), asked = JSON.stringify([r.properties, toJson(properties)]), given = (id: string) => asked.includes(JSON.stringify(id));
  if (r.id && !isThere(s.t, r.id)) throw new Refused(`NotFound: ${r.physicalId} isn't there any more. It was deleted outside the stack.`);
  const record = refFollows(r.type);
  // "You can't modify the entries and the size of a prefix list at the same time": https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-prefixlist.html
  if (r.type === "AWS::EC2::PrefixList" && changed.includes("Entries") && changed.includes("MaxEntries")) throw new Refused("InvalidParameterCombination: You can't change the entries and the size of a prefix list at the same time. Change one of them first, and the other in a second update.");
  const make = (node: YamlNode, notes: Set<string>) => {
    const own = Object.assign(new Stack(s.where, s.named), { t: base, notes, account: s.account, live: true, aside: true, byArn: new Map(s.byArn), controls: new Set(s.controls) }), p = new Properties(nodeSource(node, (n) => n), item.line);
    const done = handler(own, p, item), from = done.id ?? done.ref, to = record ? from : r.id ?? r.physicalId;
    const name = <T>(x: T): T => (from && from !== to ? (renamed(x, from, to) as T) : x);
    return { t: name({ ...own.t, whole: undefined }), attributes: name(attributesNow(done)), unread: p.unread(), ref: record ? done.ref : r.physicalId };
  };
  const [was, now] = alike(() => make(fromJson(r.properties, item.line), new Set()), () => make(properties, s.notes));

  const subnets = SUBNETS[r.type], byAction = !!subnets?.keys.some((k) => changed.includes(k)) && s.t[subnets.list].some((x) => x.id === r.id && "interfaces" in x);
  if (byAction) changeSubnets(s, r, new Properties(nodeSource(properties, (n) => n), item.line));
  // Its change protection counts, which a new firewall doesn't have yet.
  if (r.type === "AWS::NetworkFirewall::Firewall" && changed.includes("FirewallPolicyArn")) s.act((t) => associateFirewallPolicy(t, r.id!, s.id(new Properties(nodeSource(properties, (n) => n), item.line).need("FirewallPolicyArn"))));
  // These have actions of their own, with their own permissions, and editing a pipeline is more than changing what it says: see `updatePipeline`.
  const repository = r.type === "AWS::CodeCommit::Repository" && now.t.repositories.find((x) => x.id === r.id), pipeline = r.type === "AWS::CodePipeline::Pipeline" && now.t.pipelines.find((x) => x.id === r.id);
  if (repository && changed.some((k) => k !== "Tags")) s.act((t) => updateRepository(t, r.id!, repository));
  if (pipeline && changed.some((k) => k !== "Tags")) s.act((t) => updatePipeline(t, r.id!, pipeline));
  if (r.type === "AWS::EC2::PrefixList" && changed.includes("MaxEntries")) s.act((t) => resizePrefixList(t, r.id!, now.t.prefixLists.find((x) => x.id === r.id)!.maxEntries));
  const moved = r.type === "AWS::EC2::VPNConnection" && changed.some((k) => ["CustomerGatewayId", "VpnGatewayId", "TransitGatewayId"].includes(k)) && now.t.vpnConnections.find((x) => x.id === r.id);
  if (moved) {
    s.act((t) => modifyVpnConnection(t, r.id!, moved));
    // The action did all of it, the attachment to a transit gateway too. Only the tags are left.
    was.t = { ...now.t, vpnConnections: now.t.vpnConnections.map((x) => (x.id === r.id ? { ...x, tags: was.t.vpnConnections.find((y) => y.id === r.id)!.tags } : x)) };
  }
  const old = (repository || pipeline) && { ...was.t, repositories: was.t.repositories.map((x) => (repository && x.id === r.id ? { ...repository, tags: x.tags } : x)), pipelines: was.t.pipelines.map((x) => (pipeline && x.id === r.id ? { ...pipeline, tags: x.tags } : x)) };
  const { whole, ...mine } = s.t, there = subnets ? (s.t[subnets.list] as { id: string; interfaces?: unknown }[]).find((x) => x.id === r.id)?.interfaces : undefined;
  let t = merge(mine, old || was.t, now.t, given) as AwsTopology;
  if (there) t = { ...t, [subnets.list]: (t[subnets.list] as { id: string }[]).map((x) => (x.id === r.id ? { ...x, interfaces: there } : x)) };
  // A change of the entries makes a new version: see `setPrefixListEntries`.
  if (r.type === "AWS::EC2::PrefixList" && changed.includes("Entries")) t = { ...t, prefixLists: t.prefixLists.map((x) => (x.id === r.id ? { ...x, version: x.version + 1 } : x)) };
  s.t = { ...t, ...(whole ? { whole } : {}) };
  return { ref: now.ref, unread: now.unread, attributes: merge(r.attributes ?? {}, was.attributes, now.attributes, given) as Attributes };
}
