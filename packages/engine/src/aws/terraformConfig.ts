// Works out the expressions of a Terraform configuration: variables, locals, references, functions, count, for_each and dynamic blocks. What the resources become is in terraformImport.ts, the syntax in shared/hclSyntax.ts.
// Every page named below without an address is in https://developer.hashicorp.com/terraform/language/, and a function's is functions/<its name>.
import { intToIp, parseCidr } from "../shared/ip";
import { HclError, ITEM, parseConfiguration, type Expr, type HclBlockNode, type HclContent } from "../shared/hclSyntax";
import type { YamlNode } from "../shared/yaml";
import { canonicalCidr } from "./cidr";
import { Waiting } from "./deployment";
import { LeftOut, TemplateError, text, type Source } from "./properties";

/** An instance of a resource, as in aws_vpc.main without an attribute. */
export class Handle { constructor(public id: string) {} }
/** "Set elements are unordered" (functions/tolist). Kept without doubles and in lexical order, as `for` goes through one of strings (expressions/for). */
export class SetValue { items: Value[]; constructor(items: Value[]) { const by = new Map<string, Value>(items.map((x): [string, Value] => [stable(x), x])); this.items = [...by.values()].sort((a, b) => order(String(a), String(b))); } }
/** What AWS only knows once it's made: "(known after apply)" (expressions/references). */
const LATER: unique symbol = Symbol("known after apply");
export class Unknown extends Error {}
/** "Expressions that can be proven to be invalid for any input", such as a name that isn't declared, which `try` doesn't catch (functions/try). */
class Undeclared extends TemplateError {}
/** What `each` is in an instance. `again` works its value out once everything it needs is there. */
class Each extends Map<string, Value> {
  constructor(key: string, value: Value, private again?: () => Value) { super([["key", key], ["value", value]]); }
  get(name: string): Value | undefined { return name === "value" && this.again ? this.again() : super.get(name); }
  /** As it was before anything was made. */
  plain = (): Map<string, Value> => new Map(this);
}
export type Value = string | number | boolean | null | Value[] | Map<string, Value> | SetValue | Handle | typeof LATER;

/** "The sort is in terms of Unicode codepoints" (functions/sort). */
const order = (a: string, b: string): number => { const [x, y] = [[...a], [...b]].map((s) => s.map((c) => c.codePointAt(0)!)); for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i]; return x.length - y.length; };
const stable = (v: Value): string => (v instanceof Map ? `{${[...v].sort(([a], [b]) => order(a, b)).map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`).join()}}` : v instanceof SetValue ? `set${stable(v.items)}` : Array.isArray(v) ? `[${v.map(stable).join()}]` : v instanceof Handle ? `(${v.id})` : typeof v === "symbol" ? "(later)" : JSON.stringify(v));
const kind = (v: Value): string => (v === null ? "null" : Array.isArray(v) ? "a list" : v instanceof Map ? "a map" : v instanceof SetValue ? "a set" : v instanceof Handle ? `the whole resource ${v.id}` : typeof v === "symbol" ? "unknown" : `the ${typeof v} ${JSON.stringify(v)}`);

/** Names that are only there in part of the text: each, count, the symbols of `for`, a dynamic block's iterator. `planning`: before anything is made. */
export interface Scope { names: Map<string, Value>; planning: boolean }

export interface ResourceBlock { address: string; type: string; name: string; line: number; body: HclContent }
export interface ResourceInstance { id: string; block: ResourceBlock; scope: Scope }
export interface Configuration { resources: Map<string, ResourceBlock>; data: Map<string, ResourceBlock>; variables: Map<string, HclBlockNode>; locals: Map<string, { value: Expr; line: number }>; providers: HclBlockNode[]; /** PacketWalk wrote it. */ ours: boolean; notes: string[] }

/** The arguments every resource has (block/resource): the language's own, not the provider's. */
const META = ["count", "for_each", "depends_on", "provider", "lifecycle", "timeouts", "provisioner", "connection"];
const IGNORED = ["terraform", "output"];

export function readConfiguration(source: string): Configuration {
  if (!source.trim()) throw new TemplateError("There's no configuration here yet.", 1);
  if (/^\s*\{/.test(source)) throw new TemplateError("This looks like JSON. PacketWalk reads configurations in Terraform's own language.", 1);
  if (/^(Resources|AWSTemplateFormatVersion):/m.test(source)) throw new TemplateError("This looks like a CloudFormation template. Choose CloudFormation above.", 1);
  let root: HclContent;
  try { root = parseConfiguration(source); } catch (e) { if (e instanceof HclError) throw new TemplateError(e.message, e.line); throw e; }
  const [stray] = root.attributes;
  if (stray) throw new TemplateError(`${stray.name} = ... has to be inside a block, such as locals { ... }.`, stray.line);
  const c: Configuration = { resources: new Map(), data: new Map(), variables: new Map(), locals: new Map(), providers: [], ours: /^# Generated by PacketWalk/m.test(source), notes: [] };
  const once = <T>(map: Map<string, T>, key: string, value: T, what: string, line: number) => { if (map.has(key)) throw new TemplateError(`${what} is there twice.`, line); map.set(key, value); };
  for (const b of root.blocks) {
    const labels = (n: number, example: string) => { if (b.labels.length !== n) throw new TemplateError(`A ${b.type} block looks like this: ${example} { ... }.`, b.line); };
    if (b.type === "resource" || b.type === "data") {
      labels(2, `${b.type} "aws_vpc" "main"`);
      const [type, name] = b.labels, address = `${type}.${name}`;
      once(b.type === "data" ? c.data : c.resources, address, { address, type, name, line: b.line, body: b.body }, `${b.type === "data" ? "data." : ""}${address}`, b.line);
      if (b.body.blocks.some((x) => x.type === "provisioner")) c.notes.push(`${address} (line ${b.line}): provisioners aren't run.`);
    } else if (b.type === "variable") { labels(1, 'variable "name"'); once(c.variables, b.labels[0], b, `The variable ${b.labels[0]}`, b.line); }
    else if (b.type === "locals") for (const a of b.body.attributes) once(c.locals, a.name, a, `The local value ${a.name}`, a.line);
    else if (b.type === "provider") { labels(1, 'provider "aws"'); c.providers.push(b); }
    else if (b.type === "module") c.notes.push(`Left out: the module ${b.labels[0] ?? ""} (line ${b.line}). PacketWalk reads one file, and can't fetch modules. Put its resources in this file.`);
    else if (["import", "moved", "removed", "check", "ephemeral", "action"].includes(b.type)) c.notes.push(`The ${b.type} block (line ${b.line}) isn't simulated.`);
    else if (!IGNORED.includes(b.type)) throw new TemplateError(`A configuration has no blocks called ${b.type}. It has resource, data, variable, locals, output, module, provider and terraform.`, b.line);
  }
  if ([...c.variables.values()].some((v) => v.body.blocks.some((x) => x.type === "validation"))) c.notes.push("The validation rules of variables aren't checked.");
  return c;
}

/** Every expression in a body. */
const expressionsIn = (b: HclContent): Expr[] => [...b.attributes.map((a) => a.value), ...b.blocks.flatMap((x) => expressionsIn(x.body))];
function partsOf(e: Expr): Expr[] {
  switch (e.k) {
    case "template": return e.parts.filter((p): p is Expr => typeof p !== "string");
    case "list": return e.items;
    case "object": return e.entries.flatMap((x) => [x.key, x.value]);
    case "attr": case "unary": return [e.of];
    case "index": return [e.of, e.at];
    case "splat": return [e.of, e.each];
    case "call": return e.args;
    case "binary": return [e.a, e.b];
    case "if": return [e.test, e.yes, e.no];
    case "for": return [e.over, e.value, ...(e.key ? [e.key] : []), ...(e.test ? [e.test] : [])];
    default: return [];
  }
}

/** The resources that expressions refer to, also by way of locals and data sources. */
export function resourcesIn(c: Configuration, expressions: Expr[], seen = new Set<string>()): string[] {
  const follow = (key: string, list: () => Expr[]) => { if (seen.has(key)) return []; seen.add(key); return resourcesIn(c, list(), seen); };
  return expressions.flatMap((e): string[] => {
    if (e.k === "attr" && e.of.k === "name") {
      const [a, b] = [e.of.name, e.name], local = a === "local" ? c.locals.get(b) : undefined;
      if (local) return follow(`local.${b}`, () => [local.value]);
      if (c.resources.has(`${a}.${b}`)) return [`${a}.${b}`];
    }
    if (e.k === "attr" && e.of.k === "attr" && e.of.of.k === "name" && e.of.of.name === "data") { const d = c.data.get(`${e.of.name}.${e.name}`); if (d) return follow(`data.${d.address}`, () => expressionsIn(d.body)); }
    return resourcesIn(c, partsOf(e), seen);
  });
}
export const neededBy = (c: Configuration, b: ResourceBlock): string[] => [...new Set(resourcesIn(c, expressionsIn({ attributes: b.body.attributes.filter((a) => a.name !== "depends_on"), blocks: b.body.blocks })))];
/** depends_on names whole resources, "an upstream resource that the resource depends on" (block/resource). */
export function waitsOf(c: Configuration, b: ResourceBlock): string[] {
  const a = b.body.attributes.find((x) => x.name === "depends_on");
  if (!a) return [];
  if (a.value.k !== "list") throw new TemplateError("depends_on is a list of resources, such as [aws_internet_gateway.main].", a.line);
  for (const e of a.value.items) if (e.k === "attr" && e.of.k === "name" && !["module", "data"].includes(e.of.name) && !c.resources.has(`${e.of.name}.${e.name}`)) throw new TemplateError(`${b.address} depends on ${e.of.name}.${e.name}, which isn't in this configuration.`, e.line);
  return [...new Set(resourcesIn(c, a.value.items))];
}

/** What the expressions need to know about what's made. */
export interface World {
  /** An attribute of a resource that's there. Undefined: PacketWalk doesn't have it. */
  attribute(id: string, name: string): Value | undefined;
  /** What a data source finds. */
  data(d: ResourceBlock, read: Source): Map<string, Value>;
}

export function evaluator(c: Configuration, world: World) {
  const instances = new Map<string, ResourceInstance[]>(), byId = new Map<string, ResourceInstance>(), settled = new Map<string, Value>(), busy = new Set<string>();
  const PLAN: Scope = { names: new Map(), planning: true };

  const string = (v: Value, line: number, what = "This"): string => {
    if (v === LATER) throw new Unknown();
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    throw new TemplateError(`${what} has to be a text, and it's ${kind(v)}.${v instanceof Handle ? " Add an attribute, such as .id." : ""}`, line);
  };
  /** "Terraform converts strings to numbers or bools if the string holds a valid representation" (expressions/types). */
  const number = (v: Value, line: number, what = "This"): number => {
    if (v === LATER) throw new Unknown();
    if (typeof v === "number") return v;
    if (typeof v === "string" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return Number(v);
    throw new TemplateError(`${what} has to be a number, and it's ${kind(v)}.`, line);
  };
  const flag = (v: Value, line: number, what = "This"): boolean => {
    if (v === LATER) throw new Unknown();
    if (v === true || v === "true") return true;
    if (v === false || v === "false") return false;
    throw new TemplateError(`${what} has to be true or false, and it's ${kind(v)}.`, line);
  };
  const items = (v: Value, line: number, what = "This"): Value[] => {
    if (v === LATER) throw new Unknown();
    if (Array.isArray(v)) return v;
    if (v instanceof SetValue) return v.items;
    throw new TemplateError(`${what} has to be a list, and it's ${kind(v)}.`, line);
  };
  const map = (v: Value, line: number, what = "This"): Map<string, Value> => {
    if (v === LATER) throw new Unknown();
    if (v instanceof Map) return v;
    throw new TemplateError(`${what} has to be a map, and it's ${kind(v)}.`, line);
  };
  /** Keys in lexical order (expressions/for, functions/keys). */
  const sorted = (m: Map<string, Value>): [string, Value][] => [...m].sort(([a], [b]) => order(a, b));
  /** An element that isn't known yet leaves the rest of the list known. */
  const later = (e: Expr, scope: Scope): Value => { try { return evaluate(e, scope); } catch (x) { if (x instanceof Unknown) return LATER; throw x; } };
  const within = (scope: Scope, add: [string, Value][]): Scope => ({ ...scope, names: new Map([...scope.names, ...add]) });

  /** A value as the type that `type` in a variable asks for: "the default must convert to that type" (block/variable). */
  const convert = (v: Value, type: Expr): Value => {
    if (v === null) return null;
    const [name, of] = type.k === "name" ? [type.name] : type.k === "call" ? [type.fn, type.args[0]] : [""], line = type.line;
    if (name === "string") return string(v, line, "The default");
    if (name === "number") return number(v, line, "The default");
    if (name === "bool") return flag(v, line, "The default");
    if (name === "list" || name === "set") { const all = items(v, line, "The default").map((x) => (of ? convert(x, of) : x)); return name === "set" ? new SetValue(all) : all; }
    if (name === "map") return new Map([...map(v, line, "The default")].map(([k, x]) => [k, of ? convert(x, of) : x]));
    if (name === "tuple" && of?.k === "list") return items(v, line, "The default").map((x, i) => (of.items[i] ? convert(x, of.items[i]) : x));
    if (name === "object" && of?.k === "object") {
      const given = map(v, line, "The default");
      return new Map(of.entries.map(({ key, value }): [string, Value] => {
        const k = string(evaluate(key, PLAN), key.line), optional = value.k === "call" && value.fn === "optional", has = given.get(k);
        if (has === undefined && !optional) throw new TemplateError(`The default has no ${k}, which its type asks for.`, line);
        if (!optional) return [k, convert(has!, value)];
        const [inner, other] = value.args;
        return [k, has !== undefined && has !== null ? convert(has, inner) : other ? convert(evaluate(other, PLAN), inner) : null];
      }));
    }
    return v;
  };

  const named = (key: string, line: number, work: () => Value): Value => {
    const known = settled.get(key);
    if (known !== undefined) return known;
    if (busy.has(key)) throw new TemplateError(`${key} depends on itself.`, line);
    busy.add(key);
    try { return work(); } finally { busy.delete(key); }
  };
  function variable(name: string, line: number): Value {
    const b = c.variables.get(name);
    if (!b) throw new Undeclared(`The variable ${name} isn't in this configuration.`, line);
    return named(`var.${name}`, line, () => {
      const standard = b.body.attributes.find((a) => a.name === "default"), type = b.body.attributes.find((a) => a.name === "type");
      if (!standard) {
        // "Variables without a default value are required to define a value argument" (block/variable).
        if (c.ours) throw new LeftOut(`the variable ${name}, whose value comes from another account`, line);
        throw new TemplateError(`The variable ${name} must have a value. PacketWalk doesn't ask for one: give it a default.`, b.line);
      }
      const v = evaluate(standard.value, PLAN), done = type ? convert(v, type.value) : v;
      settled.set(`var.${name}`, done);
      return done;
    });
  }
  function local(name: string, scope: Scope, line: number): Value {
    const l = c.locals.get(name);
    if (!l) throw new Undeclared(`The local value ${name} isn't in this configuration.`, line);
    return named(`local.${name}`, line, () => evaluate(l.value, { names: new Map(), planning: scope.planning }));
  }
  function dataSource(address: string, scope: Scope, line: number): Value {
    const d = c.data.get(address);
    if (!d) throw new Undeclared(`data.${address} isn't in this configuration.`, line);
    if (d.body.attributes.some((a) => ["count", "for_each"].includes(a.name))) throw new LeftOut(`data.${address}: a data source with count or for_each`, d.line);
    return named(`data.${address}`, line, () => world.data(d, source(d.body, { names: new Map(), planning: scope.planning }, true)));
  }

  /** "When the count argument is set, the reference's value is a list of objects representing its instances", and with for_each a map (expressions/references). */
  function resource(address: string, line: number): Value {
    const b = c.resources.get(address);
    if (!b) throw new Undeclared(`${address} isn't in this configuration.`, line);
    const all = expand(b), has = (name: string) => b.body.attributes.some((a) => a.name === name);
    if (has("count")) return all.map((i) => new Handle(i.id));
    if (has("for_each")) return new Map(all.map((i) => [(i.scope.names.get("each") as Each).get("key") as string, new Handle(i.id)]));
    return new Handle(address);
  }

  /** Resources whose count or for_each can't be read. It's told once, not again by everything that needs them. */
  const broken = new Map<string, unknown>();
  /** The instances of a resource. */
  function expand(b: ResourceBlock): ResourceInstance[] {
    const known = instances.get(b.address);
    if (known) return known;
    const wrong = broken.get(b.address);
    if (wrong) throw wrong instanceof LeftOut ? new LeftOut(`${b.address}, which was left out`, b.line) : new Waiting();
    if (busy.has(b.address)) throw new TemplateError(`${b.address} depends on itself.`, b.line);
    busy.add(b.address);
    try {
      const count = b.body.attributes.find((a) => a.name === "count"), each = b.body.attributes.find((a) => a.name === "for_each");
      if (count && each) throw new TemplateError("count and for_each can't both be in the same block.", each.line);
      const early = (a: { value: Expr; line: number; name: string }): Value => {
        // "count cannot be unknown" (expressions/references).
        try { const v = evaluate(a.value, PLAN); if (v === LATER || (v instanceof SetValue && v.items.includes(LATER))) throw new Unknown(); return v; } catch (e) { if (e instanceof Unknown) throw new TemplateError(`${a.name} depends on something that's only known once it's made. Terraform needs to know ${a.name === "count" ? "it" : "its keys"} before that.`, a.line); throw e; }
      };
      let all: ResourceInstance[];
      if (count) {
        const n = number(early(count), count.line, "count");
        if (!Number.isInteger(n) || n < 0) throw new TemplateError(`count has to be a whole number from 0, not ${n}.`, count.line);
        if (n > MOST) throw new TemplateError(`count is ${n}, and PacketWalk makes at most ${MOST} of one resource.`, count.line);
        all = Array.from({ length: n }, (_, i) => ({ id: `${b.address}[${i}]`, block: b, scope: { names: new Map([["count", new Map([["index", i]])]]), planning: false } }));
      } else if (each) {
        // "for_each accepts a map or a set of strings" (block/resource).
        const over = early(each);
        if (!(over instanceof Map) && !(over instanceof SetValue)) throw new TemplateError(`for_each has to be a map or a set of texts, and it's ${kind(over)}.${Array.isArray(over) ? " Put toset( ) around the list." : ""}`, each.line);
        const entries = over instanceof Map ? sorted(over) : over.items.map((x): [string, Value] => [string(x, each.line, "Each value of the set in for_each"), x]);
        if (entries.length > MOST) throw new TemplateError(`for_each has ${entries.length} elements, and PacketWalk makes at most ${MOST} of one resource.`, each.line);
        all = entries.map(([key, value]) => {
          const again = hasLater(value) ? () => (evaluate(each.value, { names: new Map(), planning: false }) as Map<string, Value>).get(key)! : undefined;
          const scope: Scope = { names: new Map([["each", new Each(key, value, again)]]), planning: false };
          return { id: `${b.address}[${JSON.stringify(key)}]`, block: b, scope };
        });
      } else all = [{ id: b.address, block: b, scope: { names: new Map(), planning: false } }];
      instances.set(b.address, all);
      for (const i of all) byId.set(i.id, i);
      return all;
    } catch (e) { broken.set(b.address, e); throw e; } finally { busy.delete(b.address); }
  }

  /** An attribute of an instance. "All arguments" of a resource can be read back too, which is how a value can be known before it's made. */
  function attributeOf(h: Handle, name: string, scope: Scope, line: number): Value {
    const i = byId.get(h.id)!, each = i.scope.names.get("each");
    const own = source(i.block.body, !scope.planning ? i.scope : { names: each instanceof Each ? new Map([["each", each.plain()]]) : i.scope.names, planning: true }, true);
    if (!scope.planning) { const v = world.attribute(h.id, name); if (v !== undefined) return v; }
    if (own.keys().includes(name)) { const v = own.read(name); if (v !== null) return v; }
    if (scope.planning) throw new Unknown();
    throw new LeftOut(`the attribute ${name} of ${h.id}, which PacketWalk doesn't have`, line);
  }

  function get(v: Value, name: string, scope: Scope, line: number): Value {
    if (v === LATER) throw new Unknown();
    if (v instanceof Handle) return attributeOf(v, name, scope, line);
    if (v instanceof Map) { const x = v.get(name); if (x === LATER) throw new Unknown(); if (x === undefined) throw new TemplateError(`There's no ${name} here. It has ${[...v.keys()].join(", ") || "nothing"}.`, line); return x; }
    throw new TemplateError(`${name} is asked of ${kind(v)}, which has no attributes.${Array.isArray(v) ? " Say which element, as in [0], or use [*] for all of them." : ""}`, line);
  }
  function at(v: Value, index: Value, scope: Scope, line: number): Value {
    if (v === LATER || index === LATER) throw new Unknown();
    if (v instanceof Map || v instanceof Handle) return get(v, string(index, line, "A key"), scope, line);
    if (!Array.isArray(v)) throw new TemplateError(`${kind(v)[0].toUpperCase()}${kind(v).slice(1)} can't have an index.`, line);
    const n = number(index, line, "An index"), x = v[n];
    if (x === undefined) throw new TemplateError(`There's no number ${n}: the list has ${v.length} element${v.length === 1 ? "" : "s"}, counted from 0.`, line);
    if (x === LATER) throw new Unknown();
    return x;
  }

  function evaluate(e: Expr, scope: Scope): Value {
    switch (e.k) {
      case "value": return e.v;
      case "template": return e.parts.map((p) => (typeof p === "string" ? p : string(evaluate(p, scope), p.line, "A value in a text"))).join("");
      case "list": return e.items.map((x) => later(x, scope));
      case "object": return new Map(e.entries.map((x) => [string(evaluate(x.key, scope), x.key.line, "A key"), later(x.value, scope)]));
      case "unknown": throw new LeftOut(e.what, e.line);
      case "name": {
        const v = scope.names.get(e.name);
        if (v === undefined) throw new TemplateError(["each", "count"].includes(e.name) ? `${e.name} is only there in a resource with ${e.name === "each" ? "for_each" : "count"}.` : `${e.name} on its own isn't a value. A text needs quotes, and a reference a name after a dot, such as aws_vpc.main.id.`, e.line);
        return v;
      }
      case "attr": {
        const { of, name } = e;
        if (of.k === "name" && !scope.names.has(of.name)) {
          if (of.name === "var") return variable(name, e.line);
          if (of.name === "local") return local(name, scope, e.line);
          if (of.name === "module") throw new LeftOut(`the module ${name}`, e.line);
          if (["path", "terraform", "self"].includes(of.name)) throw new LeftOut(`${of.name}.${name}`, e.line);
          if (!["each", "count", "data"].includes(of.name)) return resource(`${of.name}.${name}`, e.line);
        }
        if (of.k === "attr" && of.of.k === "name" && of.of.name === "data") return dataSource(`${of.name}.${name}`, scope, e.line);
        return get(evaluate(of, scope), name, scope, e.line);
      }
      case "index": return at(evaluate(e.of, scope), evaluate(e.at, scope), scope, e.line);
      case "splat": {
        // "If the value is anything other than a null value then the splat expression will transform it into a single-element list", and "if the value is null then [it] will return an empty tuple" (expressions/splat).
        const v = evaluate(e.of, scope), all = v === null ? [] : Array.isArray(v) || v instanceof SetValue || v === LATER ? items(v, e.line) : [v];
        return all.map((x) => later(e.each, within(scope, [[ITEM, x]])));
      }
      case "unary": { const v = evaluate(e.of, scope); return e.op === "!" ? !flag(v, e.line, "What ! is about") : -number(v, e.line, "What - is about"); }
      case "if": return evaluate(flag(evaluate(e.test, scope), e.test.line, "What's before ?") ? e.yes : e.no, scope);
      case "binary": {
        if (e.op === "&&" || e.op === "||") { const a = flag(evaluate(e.a, scope), e.line, `What's before ${e.op}`); return a === (e.op === "||") ? a : flag(evaluate(e.b, scope), e.line, `What's after ${e.op}`); }
        const a = evaluate(e.a, scope), b = evaluate(e.b, scope);
        if (a === LATER || b === LATER) throw new Unknown();
        // "a == b is true only if both values have the same type and value" (expressions/operators).
        if (e.op === "==" || e.op === "!=") return (stable(a) === stable(b)) === (e.op === "==");
        const [x, y] = [number(a, e.line, `What's before ${e.op}`), number(b, e.line, `What's after ${e.op}`)];
        if ((e.op === "/" || e.op === "%") && y === 0) throw new TemplateError("This divides by zero.", e.line);
        return ({ "+": () => x + y, "-": () => x - y, "*": () => x * y, "/": () => x / y, "%": () => x % y, ">": () => x > y, "<": () => x < y, ">=": () => x >= y, "<=": () => x <= y } as Record<string, () => Value>)[e.op]();
      }
      case "for": {
        const over = evaluate(e.over, scope), pairs: [Value, Value][] = over instanceof Map ? sorted(over) : over instanceof SetValue ? over.items.map((x): [Value, Value] => [x, x]) : items(over, e.line, "What for goes through").map((x, i): [Value, Value] => [i, x]);
        const scopes = pairs.map(([k, v]) => within(scope, e.names.length > 1 ? [[e.names[0], k], [e.names[1], v]] : [[e.names[0], v]])).filter((s) => !e.test || flag(evaluate(e.test, s), e.test.line, "What's after if"));
        if (!e.key) return scopes.map((s) => later(e.value, s));
        const out = new Map<string, Value>();
        for (const s of scopes) {
          const key = string(evaluate(e.key, s), e.key.line, "A key"), v = later(e.value, s), was = out.get(key);
          // "Normally the given key expression must be unique across all elements in the result", and ... makes lists (expressions/for).
          if (!e.group && was !== undefined) throw new TemplateError(`The key ${JSON.stringify(key)} comes up twice. Put ... after the value to get a list for each key.`, e.line);
          out.set(key, e.group ? [...((was as Value[] | undefined) ?? []), v] : v);
        }
        return out;
      }
      case "call": return call(e, scope);
    }
  }

  function call(e: Extract<Expr, { k: "call" }>, scope: Scope): Value {
    const { fn, line } = e;
    if (fn === "try" || fn === "can") {
      // "Evaluates its arguments in order and returns the first one that doesn't error" (functions/try).
      for (const a of e.args) try { const v = evaluate(a, scope); return fn === "can" ? true : v; } catch (x) { if (!(x instanceof TemplateError) || x instanceof Undeclared) throw x; }
      if (fn === "can") return false;
      throw new TemplateError("None of the expressions in try works.", line);
    }
    const work = FUNCTIONS[fn];
    if (!work) throw new LeftOut(`the function ${fn}`, line);
    const plain = e.args.map((a) => evaluate(a, scope)), args = e.spread ? [...plain.slice(0, -1), ...items(plain[plain.length - 1], line, "What's before ...")] : plain;
    const wants = (least: number, most = least) => { if (args.length < least || args.length > most) throw new TemplateError(`${fn} takes ${least === most ? least : most === Infinity ? `at least ${least}` : `${least} to ${most}`} value${most === 1 ? "" : "s"}, not ${args.length}.`, line); };
    if (args.includes(LATER)) throw new Unknown();
    return work({ args, wants, line, string: (i) => string(args[i], line, `Value ${i + 1} of ${fn}`), number: (i) => number(args[i], line, `Value ${i + 1} of ${fn}`), items: (i) => items(args[i], line, `Value ${i + 1} of ${fn}`), map: (i) => map(args[i], line, `Value ${i + 1} of ${fn}`), fail: (m) => { throw new TemplateError(m, line); }, equal: (a, b) => stable(a) === stable(b), sorted, text: (v) => string(v, line, `A value of ${fn}`), json: (v) => json(v, line), flag: (v) => flag(v, line, `Value 1 of ${fn}`) });
  }

  /** As JavaScript has it, for JSON. */
  const json = (v: Value, line: number): unknown => (v === LATER ? (() => { throw new Unknown(); })() : v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, json(x, line)])) : v instanceof SetValue ? v.items.map((x) => json(x, line)) : Array.isArray(v) ? v.map((x) => json(x, line)) : v instanceof Handle ? string(v, line, "A value in JSON") : v);

  /** `whole`: a resource's own, without the arguments that every resource has. A block's arguments and blocks, worked out one by one when they're asked for. `read` gives the value itself, `value` one for `Properties`. */
  function source(body: HclContent, scope: Scope, whole = false): Source & { read(key: string): Value } {
    /** The blocks of one type, with what `dynamic` makes: "one nested block per element" (expressions/dynamic-blocks). */
    const blocks = (type: string): { body: HclContent; scope: Scope; line: number }[] => body.blocks.flatMap((b) => {
      if (b.type === type) return [{ body: b.body, scope, line: b.line }];
      if (b.type !== "dynamic" || b.labels[0] !== type) return [];
      const find = (name: string) => b.body.attributes.find((a) => a.name === name), each = find("for_each"), iterator = find("iterator"), content = b.body.blocks.find((x) => x.type === "content");
      if (!each || !content) throw new TemplateError("A dynamic block needs for_each and a content block.", b.line);
      const over = evaluate(each.value, scope), name = iterator?.value.k === "name" ? iterator.value.name : type;
      const pairs: [Value, Value][] = over instanceof Map ? sorted(over) : over instanceof SetValue ? over.items.map((x): [Value, Value] => [x, x]) : items(over, each.line, "for_each").map((x, i): [Value, Value] => [i, x]);
      return pairs.map(([key, value]) => ({ body: content.body, line: b.line, scope: within(scope, [[name, new Map([["key", key], ["value", value]])]]) }));
    });
    const inner = (b: { body: HclContent; scope: Scope; line: number }): YamlNode => { const s = source(b.body, b.scope); return { kind: "map", line: b.line, col: 1, entries: s.keys().flatMap((key) => { const value = s.value(key); return value ? [{ key, value, line: s.line(key)!, col: 1 }] : []; }) }; };
    const value = (b: { body: HclContent; scope: Scope }): Value => { const s = source(b.body, b.scope); return new Map(s.keys().map((k) => [k, s.read(k)])); };
    const find = (key: string) => body.attributes.find((a) => a.name === key);
    return {
      keys: () => [...new Set([...body.attributes.map((a) => a.name), ...body.blocks.map((b) => (b.type === "dynamic" ? b.labels[0] : b.type))])].filter((k) => !whole || !META.includes(k)),
      line: (key) => find(key)?.line ?? body.blocks.find((b) => b.type === key || (b.type === "dynamic" && b.labels[0] === key))?.line,
      value(key) { const a = find(key); if (a) return node(evaluate(a.value, scope), a.value.line); const all = blocks(key); return all.length ? { kind: "seq", line: all[0].line, col: 1, items: all.map(inner) } : undefined; },
      read(key) { const a = find(key); return a ? evaluate(a.value, scope) : blocks(key).map(value); },
    };
  }

  /** "Setting a resource argument to null makes Terraform act as if the argument were omitted" (expressions/types). */
  function node(v: Value, line: number): YamlNode | undefined {
    if (v === LATER) throw new Unknown();
    if (v === null) return undefined;
    if (Array.isArray(v) || v instanceof SetValue) return { kind: "seq", line, col: 1, items: (Array.isArray(v) ? v : v.items).flatMap((x) => node(x, line) ?? []) };
    if (v instanceof Map) return { kind: "map", line, col: 1, entries: [...v].flatMap(([key, x]) => { const value = node(x, line); return value ? [{ key, value, line, col: 1 }] : []; }) };
    return text(string(v, line), line, typeof v === "string");
  }
  return { evaluate, expand, source };
}
const MOST = 200;
const hasLater = (v: Value): boolean => v === LATER || (Array.isArray(v) ? v.some(hasLater) : v instanceof Map ? [...v.values()].some(hasLater) : false);

interface Call { args: Value[]; wants(least: number, most?: number): void; line: number; string(i: number): string; number(i: number): number; items(i: number): Value[]; map(i: number): Map<string, Value>; fail(message: string): never; equal(a: Value, b: Value): boolean; sorted(m: Map<string, Value>): [string, Value][]; text(v: Value): string; json(v: Value): unknown; flag(v: Value): boolean }
const block = (x: Call, i: number): { network: number; bits: number; size: number } => { const given = x.string(i), whole = canonicalCidr(given); if (!whole) x.fail(`'${given}' isn't an IPv4 CIDR block. IPv6 isn't simulated.`); const { network, size } = parseCidr(whole); return { network, size, bits: Number(whole.split("/")[1]) }; };
const whole = (x: Call, i: number): number => { const n = x.number(i); if (!Number.isInteger(n)) x.fail(`${n} has to be a whole number.`); return n; };
/** One bigger prefix and which one of them it is. */
const smaller = (x: Call, from: { network: number; bits: number }, more: number, start: number): { cidr: string; size: number } => { const bits = from.bits + more; if (more < 0 || bits > 32) x.fail(`There's no room to extend a /${from.bits} by ${more} bits.`); return { cidr: `${intToIp(start)}/${bits}`, size: 2 ** (32 - bits) }; };

/** Each is on its own page, functions/<name>, with these examples among the tests. A function that isn't here leaves out what needs it. */
const FUNCTIONS: Record<string, (x: Call) => Value> = {
  // "cidrsubnet("172.16.0.0/12", 4, 2)" is 172.18.0.0/16.
  cidrsubnet(x) { x.wants(3); const b = block(x, 0), more = whole(x, 1), n = whole(x, 2); if (n < 0 || n >= 2 ** more) x.fail(`${more} more bits make ${2 ** Math.max(more, 0)} blocks, counted from 0, so there's no number ${n}.`); return smaller(x, b, more, b.network + n * 2 ** (32 - b.bits - more)).cidr; },
  // "a sequence of consecutive IP address ranges within a particular CIDR prefix": each starts at the next place where one of its size can.
  cidrsubnets(x) { x.wants(1, Infinity); const b = block(x, 0); let at = b.network; return x.args.slice(1).map((_, i) => { const size = smaller(x, b, whole(x, i + 1), at).size; at = Math.ceil(at / size) * size; const one = smaller(x, b, whole(x, i + 1), at); at += size; if (at > b.network + b.size) x.fail("There's no room for so many blocks."); return one.cidr; }); },
  // "If hostnum is negative, the count starts from the end of the range."
  cidrhost(x) { x.wants(2); const b = block(x, 0), n = whole(x, 1); if (n >= b.size || n < -b.size) x.fail(`A /${b.bits} has no address number ${n}.`); return intToIp(b.network + (n < 0 ? b.size + n : n)); },
  cidrnetmask(x) { x.wants(1); return intToIp(2 ** 32 - block(x, 0).size); },
  // "wrapped around" by taking the index modulo the length of the list. An empty list is an error.
  element(x) { x.wants(2); const all = x.items(0), n = whole(x, 1); if (!all.length) x.fail("element can't take anything from an empty list."); return all[((n % all.length) + all.length) % all.length]; },
  length(x) { x.wants(1); const [v] = x.args; return typeof v === "string" ? [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(v)].length : v instanceof Map ? v.size : x.items(0).length; },
  concat(x) { return x.args.flatMap((_, i) => x.items(i)); },
  // "the one that is later in the argument sequence takes precedence".
  merge(x) { return new Map(x.args.flatMap((v, i) => (v === null ? [] : [...x.map(i)]))); },
  lookup(x) { x.wants(2, 3); const v = x.map(0).get(x.string(1)); return v ?? (x.args.length > 2 ? x.args[2] : x.fail(`The map has no ${x.string(1)}.`)); },
  keys(x) { x.wants(1); return x.sorted(x.map(0)).map(([k]) => k); },
  values(x) { x.wants(1); return x.sorted(x.map(0)).map(([, v]) => v); },
  zipmap(x) { x.wants(2); const [k, v] = [x.items(0), x.items(1)]; if (k.length !== v.length) x.fail(`zipmap has ${k.length} keys and ${v.length} values.`); return new Map(k.map((key, i) => [x.text(key), v[i]])); },
  // Also "converts mixed types to the most general type": toset(["a", "b", 3]) has "3".
  toset(x) { x.wants(1); return new SetValue(alike(x.items(0))); },
  tolist(x) { x.wants(1); return alike(x.items(0)); },
  upper(x) { x.wants(1); return x.string(0).toUpperCase(); },
  lower(x) { x.wants(1); return x.string(0).toLowerCase(); },
  // "takes one or more numbers and returns the smallest number from the set". max, "the greatest", is described there too.
  min(x) { x.wants(1, Infinity); return Math.min(...x.args.map((_, i) => x.number(i))); },
  max(x) { x.wants(1, Infinity); return Math.max(...x.args.map((_, i) => x.number(i))); },
  // "If all of the given arguments are lists then the result is a list, preserving the ordering of the given lists", and otherwise a set.
  setproduct(x) { x.wants(2, Infinity); const all = x.args.map((_, i) => alike(x.items(i))).reduce<Value[][]>((rows, list) => rows.flatMap((row) => list.map((v) => [...row, v])), [[]]); return x.args.every(Array.isArray) ? all : new SetValue(all); },
  tostring(x) { x.wants(1); return x.args[0] === null ? null : x.string(0); },
  tonumber(x) { x.wants(1); return x.args[0] === null ? null : x.number(0); },
  format(x) { x.wants(1, Infinity); return format(x); },
  join(x) { x.wants(2); return x.items(1).map(x.text).join(x.string(0)); },
  split(x) { x.wants(2); return x.string(1).split(x.string(0)); },
  replace(x) { x.wants(3); const [all, what, by] = [0, 1, 2].map(x.string); if (/^\/.+\/$/.test(what)) throw new LeftOut("replace with a regular expression", x.line); return all.replaceAll(what, () => by); },
  jsonencode(x) { x.wants(1); return JSON.stringify(x.json(x.args[0])); },
  // "If the collection is empty, one returns null", and two or more are an error.
  one(x) { x.wants(1); const all = x.items(0); if (all.length > 1) x.fail(`one takes a list with one element or none, and this has ${all.length}.`); return all[0] ?? null; },
  flatten(x) { x.wants(1); const flat = (v: Value): Value[] => (Array.isArray(v) ? v.flatMap(flat) : v instanceof SetValue ? v.items.flatMap(flat) : [v]); return flat(x.items(0)); },
  compact(x) { x.wants(1); return x.items(0).filter((v) => v !== null && v !== ""); },
  distinct(x) { x.wants(1); const all = x.items(0); return all.filter((v, i) => all.findIndex((y) => x.equal(v, y)) === i); },
  contains(x) { x.wants(2); return x.items(0).some((v) => x.equal(v, x.args[1])); },
  // "the first one that isn't null or an empty string".
  coalesce(x) { return x.args.find((v) => v !== null && v !== "") ?? x.fail("coalesce has no value that isn't null or empty."); },
  slice(x) { x.wants(3); const all = x.items(0), from = whole(x, 1), to = whole(x, 2); if (from < 0 || to > all.length || from > to) x.fail(`slice can't go from ${from} to ${to}: the list has ${all.length} elements.`); return all.slice(from, to); },
  range(x) {
    x.wants(1, 3);
    const n = x.args.map((_, i) => x.number(i)), [start, limit] = n.length > 1 ? n : [0, n[0]], step = n[2] ?? (limit < start ? -1 : 1), out: number[] = [];
    if (!step || (limit < start) === step > 0 && limit !== start) x.fail("The step of range goes the wrong way.");
    for (let v = start; step > 0 ? v < limit : v > limit; v += step) { if (out.length >= 1024) x.fail("range makes at most 1024 numbers."); out.push(v); }
    return out;
  },
  sort(x) { x.wants(1); return x.items(0).map(x.text).sort(order); },
};
/** Mixed elements become "the most general type", as for tolist and toset. */
const alike = (all: Value[]): Value[] => (all.some((v) => typeof v === "string") && all.every((v) => ["string", "number", "boolean"].includes(typeof v)) ? all.map(String) : all);

/** The verbs %s, %d, %v, %q, %t and %%, with a width and the flags - and 0 (functions/format). Others leave out what needs them. */
function format(x: Call): string {
  let next = 1;
  const out = x.string(0).replace(/%(%|([-0]*)(\d*)([A-Za-z#[+ .]))/g, (all, sign: string, flags: string, width: string, verb: string) => {
    if (sign === "%") return "%";
    if (!"sdvqt".includes(verb)) throw new LeftOut(`${all} in format`, x.line);
    if (next >= x.args.length) x.fail(`format has no value for ${all}.`);
    const i = next++, v = x.args[i], shown = verb === "d" ? String(whole(x, i)) : verb === "q" ? JSON.stringify(x.string(i)) : verb === "t" ? String(x.flag(v)) : verb === "v" && typeof v === "object" ? JSON.stringify(x.json(v)) : x.string(i);
    if (flags.includes("-")) return shown.padEnd(Number(width));
    return flags.includes("0") && shown.startsWith("-") ? `-${shown.slice(1).padStart(Number(width) - 1, "0")}` : shown.padStart(Number(width), flags.includes("0") ? "0" : " ");
  });
  if (next < x.args.length) x.fail("format has more values than its text asks for.");
  return out;
}
/** For the page. */
export const TERRAFORM_FUNCTIONS: string[] = [...Object.keys(FUNCTIONS), "try", "can"].sort();
