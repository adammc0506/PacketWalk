// Reads a CloudFormation template in YAML: its sections, parameters, mappings, conditions and intrinsic functions. What the resources become is in cloudformationImport.ts.
// Every page named below without an address is in https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/
import { intToIp, parseCidr } from "../shared/ip";
import { parseYaml, YamlError, type YamlNode } from "../shared/yaml";
import { ACCOUNT_ID } from "./accounts";
import { canonicalCidr } from "./cidr";
import { AVAILABILITY_ZONES, REGION } from "./topology";

/** Something wrong with the template, at a line. */
export class TemplateError extends Error { constructor(message: string, public line: number) { super(message); } }
/** Something that can't be brought in because PacketWalk doesn't have it, or doesn't know its value. What needs it is left out, with a note. */
export class LeftOut extends Error { constructor(message: string, public line: number) { super(message); } }

export type MapNode = Extract<YamlNode, { kind: "map" }>;
export const text = (value: string, line: number, quoted = true): YamlNode => ({ kind: "scalar", line, col: 1, value, quoted });
const list = (values: string[], line: number): YamlNode => ({ kind: "seq", line, col: 1, items: values.map((v) => text(v, line)) });
export const entry = (n: YamlNode | undefined, key: string): YamlNode | undefined => (n?.kind === "map" ? n.entries.find((e) => e.key === key)?.value : undefined);
const isEmpty = (n: YamlNode): boolean => n.kind === "scalar" && !n.quoted && !n.value;

export interface TemplateResource { id: string; type: string; line: number; node: MapNode; properties?: YamlNode; dependsOn: string[]; condition?: string; /** The comments right above it. */ comment: string }
export interface TemplateParameter { id: string; type: string; line: number; default?: YamlNode; description: string }
export interface Template { resources: TemplateResource[]; parameters: Map<string, TemplateParameter>; conditions: Map<string, YamlNode>; mappings?: YamlNode; outputs?: YamlNode; /** PacketWalk wrote it. */ ours: boolean; notes: string[] }

/** `!Ref x` is `Ref: x`, `!Condition x` is `Condition: x`, and `!Sub x` is `Fn::Sub: x`, and so on: "YAML syntax for the short form" on each function's page (intrinsic-function-reference-sub.html, -conditions.html). */
const tag = (name: string, value: YamlNode, line: number, col: number): YamlNode => ({ kind: "map", line, col, entries: [{ key: name === "Ref" || name === "Condition" ? name : `Fn::${name}`, line, col, value }] });

const SECTIONS = ["AWSTemplateFormatVersion", "Description", "Metadata", "Parameters", "Mappings", "Conditions", "Rules", "Transform", "Resources", "Outputs", "Hooks"];

/** The sections: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/template-anatomy.html, on which only Resources is "required". */
export function readTemplate(source: string): Template {
  let root: YamlNode | null;
  if (/^\s*\{/.test(source)) throw new TemplateError("This looks like JSON. PacketWalk reads templates in YAML.", 1);
  try { root = parseYaml(source, { tag }); } catch (e) {
    if (e instanceof YamlError) throw new TemplateError(e.message, e.line);
    throw e;
  }
  if (!root) throw new TemplateError("There's no template here yet.", 1);
  if (root.kind !== "map") throw new TemplateError("A template starts with sections, such as Resources:.", root.line);
  const notes: string[] = [];
  for (const e of root.entries) {
    if (!SECTIONS.includes(e.key)) throw new TemplateError(`A template has no section called ${e.key}. The sections are ${SECTIONS.slice(0, -1).join(", ")}.`, e.line);
    if (e.key === "Transform" || e.key === "Rules") notes.push(`The section ${e.key} (line ${e.line}) isn't simulated: ${e.key === "Transform" ? "macros aren't run, so what they would add or change is missing" : "the parameters aren't checked"}.`);
  }
  const section = (name: string) => { const n = entry(root, name); if (n && !isEmpty(n) && n.kind !== "map") throw new TemplateError(`${name} has names with a value each, such as Name: value.`, n.line); return n?.kind === "map" ? n : undefined; };
  if (!entry(root, "Resources")) throw new TemplateError("The section Resources is missing. It's the only one that a template has to have.", root.line);
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const above = (line: number) => { const found: string[] = []; for (let n = line - 2; n >= 0 && /^\s*#/.test(lines[n]); n--) found.unshift(lines[n].replace(/^\s*#\s?/, "")); return found.join("\n"); };
  const plain = (n: YamlNode | undefined, what: string): string | undefined => { if (!n) return undefined; if (n.kind !== "scalar") throw new TemplateError(`${what} has to be plain text here.`, n.line); return n.value; };
  const resources = (section("Resources")?.entries ?? []).map((e): TemplateResource => {
    // "These names must be alphanumeric (A-Za-z0-9) and unique within the template": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/resources-section-structure.html
    if (!/^[A-Za-z0-9]+$/.test(e.key)) throw new TemplateError(e.key.startsWith("Fn::ForEach") ? "Loops (Fn::ForEach) aren't simulated. Write the resources out." : `The logical ID ${e.key} can only have letters and digits.`, e.line);
    if (e.value.kind !== "map") throw new TemplateError(`${e.key} needs a Type and its Properties.`, e.line);
    const type = plain(entry(e.value, "Type"), "Type");
    if (!type) throw new TemplateError(`${e.key} has no Type, such as AWS::EC2::VPC.`, e.line);
    const waits = entry(e.value, "DependsOn"), properties = entry(e.value, "Properties");
    if (properties && !isEmpty(properties) && properties.kind !== "map") throw new TemplateError(`The Properties of ${e.key} have names with a value each.`, properties.line);
    return { id: e.key, type, line: e.line, node: e.value, properties: properties && !isEmpty(properties) ? properties : undefined, dependsOn: (waits?.kind === "seq" ? waits.items : waits ? [waits] : []).map((x) => plain(x, "DependsOn")!), condition: plain(entry(e.value, "Condition"), "Condition"), comment: above(e.line) };
  });
  const parameters = new Map((section("Parameters")?.entries ?? []).map((e) => [e.key, { id: e.key, line: e.line, type: plain(entry(e.value, "Type"), "Type") ?? "String", default: entry(e.value, "Default"), description: plain(entry(e.value, "Description"), "Description") ?? "" }]));
  const known = new Set(resources.map((r) => r.id)), conditions = new Map((section("Conditions")?.entries ?? []).map((e) => [e.key, e.value]));
  for (const r of resources) {
    const gone = r.dependsOn.find((x) => !known.has(x));
    if (gone !== undefined) throw new TemplateError(`${r.id} depends on ${gone}, which isn't in the template.`, r.line);
    if (r.condition !== undefined && !conditions.has(r.condition)) throw new TemplateError(`${r.id} has the condition ${r.condition}, which isn't in the section Conditions.`, r.line);
  }
  return { resources, parameters, conditions, mappings: section("Mappings"), outputs: section("Outputs"), ours: /^# Generated by PacketWalk/m.test(source), notes };
}

/** The logical IDs that a value refers to: "Dependent stacks also have implicit dependencies in the form of target properties !Ref, !GetAtt, and !Sub" (aws-attribute-dependson.html). */
export function referencesIn(n: YamlNode | undefined): string[] {
  if (!n || n.kind === "scalar") return [];
  if (n.kind === "seq") return n.items.flatMap(referencesIn);
  return n.entries.flatMap(({ key, value }) => {
    if (key === "Ref" && value.kind === "scalar") return [value.value];
    if (key === "Fn::GetAtt") return value.kind === "scalar" ? [value.value.split(".")[0]] : value.kind === "seq" && value.items[0]?.kind === "scalar" ? [value.items[0].value] : [];
    if (key === "Fn::Sub") {
      const [body, own] = value.kind === "seq" ? value.items : [value];
      return [...(body?.kind === "scalar" ? [...body.value.matchAll(/\$\{([^!}][^}]*)\}/g)].map((m) => m[1].trim().split(".")[0]) : []).filter((x) => !entry(own, x)), ...referencesIn(own)];
    }
    return referencesIn(value);
  });
}

/** What the functions need to know about the stack so far. */
export interface Surroundings {
  /** What `Ref` gives for a resource, or `Fn::GetAtt` with an attribute. */
  resource(id: string, attribute: string | undefined, line: number): string | string[];
  isResource(id: string): boolean;
  /** Another value than its default for a parameter. */
  given(p: TemplateParameter): string | undefined;
}

const FUNCTIONS = ["Ref", "Fn::GetAtt", "Fn::Sub", "Fn::Join", "Fn::Select", "Fn::Split", "Fn::GetAZs", "Fn::Cidr", "Fn::FindInMap", "Fn::If", "Fn::Base64"];
const CONDITION_FUNCTIONS = ["Fn::Equals", "Fn::Not", "Fn::And", "Fn::Or", "Condition"];

/** pseudo-parameter-reference.html, in the user guide: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/pseudo-parameter-reference.html. AWS::NoValue is dealt with in `evaluate`. */
const PSEUDO: Record<string, string | string[]> = {
  "AWS::AccountId": ACCOUNT_ID, "AWS::Region": REGION.code, "AWS::Partition": "aws", "AWS::URLSuffix": "amazonaws.com", "AWS::StackName": "packetwalk", "AWS::NotificationARNs": [],
  "AWS::StackId": `arn:aws:cloudformation:${REGION.code}:${ACCOUNT_ID}:stack/packetwalk/00000000-0000-0000-0000-000000000000`,
};

export function evaluator(template: Template, around: Surroundings) {
  const settled = new Map<string, boolean>();

  const scalar = (n: YamlNode | undefined, what: string, line: number): string => {
    const v = n && evaluate(n);
    if (v?.kind !== "scalar") throw new TemplateError(`${what} has to be a text or a number.`, n?.line ?? line);
    return v.value;
  };
  const items = (n: YamlNode, what: string, least: number, most: number): YamlNode[] => {
    if (n.kind !== "seq" || n.items.length < least || n.items.length > most) throw new TemplateError(`${what} takes a list of ${least === most ? least : `${least} to ${most}`} values.`, n.line);
    return n.items;
  };
  const values = (n: YamlNode, what: string): YamlNode[] => { const v = evaluate(n); if (v?.kind !== "seq") throw new TemplateError(`${what} needs a list.`, n.line); return v.items; };
  const node = (v: string | string[], line: number): YamlNode => (typeof v === "string" ? text(v, line) : list(v, line));

  /** intrinsic-function-reference-ref.html: "When you specify a parameter's logical name, it returns the value of the parameter", and for a resource "a value that you use to identify that resource". */
  const reference = (id: string, line: number): YamlNode => {
    if (id in PSEUDO) return node(PSEUDO[id], line);
    const p = template.parameters.get(id);
    if (!p) {
      if (around.isResource(id)) return node(around.resource(id, undefined, line), line);
      throw new TemplateError(`${id} is neither a resource nor a parameter of this template.`, line);
    }
    const given = around.given(p);
    if (given !== undefined) return text(given, line);
    if (!p.default) {
      // "If you omit the default attribute, users are required to specify a value for that parameter": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/parameters-section-structure.html
      if (template.ours) throw new LeftOut(`the parameter ${id}, whose value comes from another account`, line);
      throw new TemplateError(`The parameter ${id} must have a value. PacketWalk doesn't ask for one: give it a Default.`, p.line);
    }
    if (p.default.kind !== "scalar") throw new TemplateError(`The Default of ${id} has to be a text or a number.`, p.default.line);
    // "each member string is space trimmed", and List<Number> gives "a list of strings" too (same page).
    return p.type === "CommaDelimitedList" || p.type.startsWith("List<") || /<List<.*>>$/.test(p.type) ? list(p.default.value.split(",").map((x) => x.trim()), line) : text(p.default.value, line);
  };
  /** intrinsic-function-reference-getatt.html. Without the language extensions the attribute's name can only have `Ref` in it. */
  const attribute = (n: YamlNode): YamlNode => {
    const [id, name] = n.kind === "scalar" ? [n.value.split(".")[0], n.value.split(".").slice(1).join(".")] : (([a, b]) => [scalar(a, "A logical ID", n.line), scalar(b, "An attribute", n.line)])(items(n, "Fn::GetAtt", 2, 2));
    if (!name) throw new TemplateError("Fn::GetAtt needs a resource and an attribute, such as Vpc.CidrBlock.", n.line);
    if (!around.isResource(id)) throw new TemplateError(`${id} isn't a resource of this template.`, n.line);
    return node(around.resource(id, name, n.line), n.line);
  };
  /** intrinsic-function-reference-sub.html: names as with `Ref`, names with a dot as with `Fn::GetAtt`, and "add an exclamation point (!) after the open curly brace, such as ${!Literal}. CloudFormation resolves this text as ${Literal}". */
  const substitute = (n: YamlNode): YamlNode => {
    const [body, own] = n.kind === "seq" ? items(n, "Fn::Sub", 1, 2) : [n];
    if (body.kind !== "scalar") throw new TemplateError("Fn::Sub needs a text.", body.line);
    return text(body.value.replace(/\$\{(!?)([^}]*)\}/g, (_, literal: string, inside: string) => {
      if (literal) return `\${${inside}}`;
      const name = inside.trim(), mine = entry(own, name);
      const v = mine ? evaluate(mine) : name.includes(".") ? attribute(text(name, body.line)) : reference(name, body.line);
      if (v?.kind !== "scalar") throw new TemplateError(`\${${name}} in Fn::Sub isn't a single value.`, body.line);
      return v.value;
    }), body.line);
  };

  /** intrinsic-function-reference-conditions.html. "The minimum number of conditions that you can include is 2, and the maximum is 10" for And and Or. */
  const holds = (n: YamlNode): boolean => {
    const e = n.kind === "map" && n.entries.length === 1 ? n.entries[0] : undefined;
    if (!e || !CONDITION_FUNCTIONS.includes(e.key)) throw new TemplateError(`A condition is one of ${CONDITION_FUNCTIONS.join(", ")}.`, n.line);
    if (e.key === "Condition") return condition(scalar(e.value, "The name of a condition", e.line), e.line);
    if (e.key === "Fn::Equals") { const [a, b] = items(e.value, e.key, 2, 2).map((x) => scalar(x, "A value to compare", e.line)); return a === b; }
    if (e.key === "Fn::Not") return !holds(items(e.value, e.key, 1, 1)[0]);
    const all = items(e.value, e.key, 2, 10).map(holds);
    return e.key === "Fn::And" ? all.every(Boolean) : all.some(Boolean);
  };
  const busy = new Set<string>();
  const condition = (name: string, line: number): boolean => {
    const known = settled.get(name), n = template.conditions.get(name);
    if (known !== undefined) return known;
    if (!n) throw new TemplateError(`The condition ${name} isn't in the section Conditions.`, line);
    if (busy.has(name)) throw new TemplateError(`The condition ${name} depends on itself.`, n.line);
    busy.add(name);
    try { const v = holds(n); settled.set(name, v); return v; } finally { busy.delete(name); }
  };

  const call = (key: string, n: YamlNode, line: number): YamlNode | undefined => {
    if (key === "Ref") { const id = scalar(n, "Ref", line); return id === "AWS::NoValue" ? undefined : reference(id, line); }
    if (key === "Fn::GetAtt") return attribute(n);
    if (key === "Fn::Sub") return substitute(n);
    if (key === "Fn::Base64") return text(btoa(unescape(encodeURIComponent(scalar(n, key, line)))), line);
    // "The delimiter will occur between fragments only" (intrinsic-function-reference-join.html).
    if (key === "Fn::Join") { const [by, all] = items(n, key, 2, 2); return text(values(all, key).map((x) => scalar(x, "What Fn::Join joins", line)).join(scalar(by, "The delimiter", line)), line); }
    if (key === "Fn::Split") { const [by, whole] = items(n, key, 2, 2); return list(scalar(whole, "What Fn::Split splits", line).split(scalar(by, "The delimiter", line)), line); }
    if (key === "Fn::Select") {
      // "a value from zero to N-1". An index out of bounds is a stack error (intrinsic-function-reference-select.html).
      const [index, all] = items(n, key, 2, 2), at = scalar(index, "The index of Fn::Select", line), from = values(all, key), picked = /^\d+$/.test(at) ? from[Number(at)] : undefined;
      if (!picked) throw new TemplateError(`Fn::Select can't take number ${at}: the list has ${from.length} value${from.length === 1 ? "" : "s"}, counted from 0.`, line);
      return evaluate(picked);
    }
    if (key === "Fn::GetAZs") {
      // "Specifying an empty string is equivalent to specifying AWS::Region." There are no default subnets here, so "all Availability Zones are returned" (intrinsic-function-reference-getavailabilityzones.html).
      const region = scalar(n, key, line);
      if (region && region !== REGION.code) throw new LeftOut(`the Availability Zones of ${region}: PacketWalk simulates ${REGION.code} only`, line);
      return list(AVAILABILITY_ZONES, line);
    }
    if (key === "Fn::Cidr") {
      // "specifying a value "8" for this parameter will create a CIDR with a mask of "/24"", and a count "between 1 and 256" (intrinsic-function-reference-cidr.html).
      const [block, count, bits] = items(n, key, 2, 3).map((x) => scalar(x, "A value of Fn::Cidr", line)), whole = canonicalCidr(block), many = Number(count);
      if (!whole) throw new TemplateError(`Fn::Cidr can't split '${block}': it isn't an IPv4 CIDR block.`, line);
      if (bits === undefined) throw new TemplateError("Fn::Cidr needs the number of subnet bits as its third value here.", line);
      if (!Number.isInteger(many) || many < 1 || many > 256) throw new TemplateError("Fn::Cidr can make 1 to 256 blocks.", line);
      const size = 2 ** Number(bits), { network, size: room } = parseCidr(whole);
      if (!/^\d+$/.test(bits) || Number(bits) > 32 || many * size > room) throw new TemplateError(`${whole} has no room for ${many} blocks of /${32 - Number(bits)}.`, line);
      return list(Array.from({ length: many }, (_, i) => `${intToIp(network + i * size)}/${32 - Number(bits)}`), line);
    }
    if (key === "Fn::FindInMap") {
      // "raises an error when a key is not found", unless there's a DefaultValue (intrinsic-function-reference-findinmap.html).
      const [map, top, second, more] = items(n, key, 3, 4), names = [map, top, second].map((x) => scalar(x, "A key of Fn::FindInMap", line));
      const found = names.reduce<YamlNode | undefined>((at, name) => entry(at, name), template.mappings), other = entry(more, "DefaultValue");
      if (!found && !other) throw new TemplateError(`The section Mappings has nothing at ${names.join(", ")}.`, line);
      return evaluate(found ?? other!);
    }
    // "Returns one value if the specified condition evaluates to true and another value if [it] evaluates to false" (-conditions.html).
    const [name, yes, no] = items(n, key, 3, 3);
    return evaluate(condition(scalar(name, "The name of a condition", line), line) ? yes : no);
  };

  /** A value with its functions worked out. Undefined for AWS::NoValue, which "removes the corresponding resource property". */
  function evaluate(n: YamlNode): YamlNode | undefined {
    if (n.kind === "scalar") return n;
    if (n.kind === "seq") return { ...n, items: n.items.flatMap((x) => evaluate(x) ?? []) };
    const e = n.entries.length === 1 ? n.entries[0] : undefined;
    if (e && FUNCTIONS.includes(e.key)) return call(e.key, e.value, e.line);
    if (e?.key === "Fn::ImportValue") throw new LeftOut("a value from another stack (Fn::ImportValue)", e.line);
    const strange = n.entries.find((x) => x.key.startsWith("Fn::"));
    if (strange) throw new TemplateError(`${strange.key} isn't ${n.entries.length > 1 ? "alone, and a function has to be" : "a function that PacketWalk knows"}.`, strange.line);
    return { ...n, entries: n.entries.flatMap((x) => { const value = evaluate(x.value); return value ? [{ ...x, value }] : []; }) };
  }
  return { evaluate, condition, scalar };
}

/**
 * A resource's properties, or a part of them. Functions are worked out when a property is read, and `unread` tells which ones nobody asked for: those aren't simulated.
 */
export class Properties {
  private read = new Set<string>();
  private parts: Properties[] = [];
  constructor(private node: YamlNode | undefined, private evaluate: (n: YamlNode) => YamlNode | undefined, public line: number, private path = "") {
    if (node && node.kind !== "map") throw new TemplateError(`${path || "Properties"} has names with a value each.`, node.line);
  }
  private name = (key: string) => (this.path ? `${this.path}.${key}` : key);
  has = (key: string): boolean => !!this.raw(key, false);
  raw(key: string, count = true): YamlNode | undefined { if (count) this.read.add(key); const n = entry(this.node, key); return n && this.evaluate(n); }
  lineOf = (key: string): number => entry(this.node, key)?.line ?? this.line;
  text(key: string): string | undefined {
    const v = this.raw(key);
    if (v && v.kind !== "scalar") throw new TemplateError(`${this.name(key)} has to be a single value.`, v.line);
    return v?.value;
  }
  need(key: string): string {
    const v = this.text(key);
    if (v === undefined || v === "") throw new TemplateError(`The property ${this.name(key)} is missing.`, this.lineOf(key));
    return v;
  }
  number(key: string): number | undefined {
    const v = this.text(key);
    if (v === undefined) return undefined;
    if (!/^-?\d+$/.test(v)) throw new TemplateError(`${this.name(key)} has to be a whole number, not '${v}'.`, this.lineOf(key));
    return Number(v);
  }
  needNumber(key: string): number { this.need(key); return this.number(key)!; }
  flag(key: string): boolean | undefined {
    const v = this.text(key)?.toLowerCase();
    if (v === undefined) return undefined;
    if (v !== "true" && v !== "false") throw new TemplateError(`${this.name(key)} has to be true or false, not '${v}'.`, this.lineOf(key));
    return v === "true";
  }
  /** One of a few words. A word that AWS has and PacketWalk doesn't leaves the resource out. */
  choice<T extends string>(key: string, words: readonly T[]): T | undefined {
    const v = this.text(key);
    if (v === undefined) return undefined;
    if (!words.includes(v as T)) throw new LeftOut(`${this.name(key)} '${v}'. PacketWalk has ${words.join(", ")}`, this.lineOf(key));
    return v as T;
  }
  private list(key: string): YamlNode[] { const v = this.raw(key); return !v || isEmpty(v) ? [] : v.kind === "seq" ? v.items : [v]; }
  texts = (key: string): string[] => this.list(key).map((v) => { if (v.kind !== "scalar") throw new TemplateError(`${this.name(key)} is a list of single values.`, v.line); return v.value; });
  private part(n: YamlNode, path: string): Properties { const p = new Properties(n, (x) => x, n.line, path); this.parts.push(p); return p; }
  inside(key: string): Properties | undefined { const v = this.raw(key); return v && !isEmpty(v) ? this.part(v, this.name(key)) : undefined; }
  each = (key: string): Properties[] => this.list(key).map((v) => this.part(v, this.name(key)));
  /** A policy or the like. Plain true, false and numbers are that in JSON too, and everything else is text. */
  json(key: string): string {
    const v = this.raw(key);
    if (!v) throw new TemplateError(`The property ${this.name(key)} is missing.`, this.line);
    // Types of "Json" also take the JSON as a text.
    return v.kind === "scalar" ? v.value : JSON.stringify(toJson(v), null, 2);
  }
  keys = (): string[] => (this.node?.kind === "map" ? this.node.entries.map((e) => e.key) : []);
  unread = (): string[] => [...new Set([...this.keys().filter((k) => !this.read.has(k)).map(this.name), ...this.parts.flatMap((p) => p.unread())])];
}
export function toJson(n: YamlNode): unknown {
  if (n.kind === "seq") return n.items.map(toJson);
  if (n.kind === "map") return Object.fromEntries(n.entries.map((e) => [e.key, toJson(e.value)]));
  return n.quoted ? n.value : /^(true|false)$/i.test(n.value) ? n.value.toLowerCase() === "true" : /^-?\d+(\.\d+)?$/.test(n.value) ? Number(n.value) : n.value;
}
