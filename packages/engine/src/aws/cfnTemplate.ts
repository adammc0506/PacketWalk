// Reads a CloudFormation template in YAML: its sections, parameters, mappings, conditions and intrinsic functions. What the resources become is in cloudformationImport.ts.
// Every page named below without an address is in https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/
import { intToIp, parseCidr } from "../shared/ip";
import { parseYaml, YamlError, type YamlNode } from "../shared/yaml";
import { ACCOUNT_ID } from "./accounts";
import { canonicalCidr } from "./cidr";
import { entry, isEmpty, LeftOut, TemplateError, text, type MapNode } from "./properties";
import { AVAILABILITY_ZONES, REGION } from "./topology";

const list = (values: string[], line: number): YamlNode => ({ kind: "seq", line, col: 1, items: values.map((v) => text(v, line)) });

export interface TemplateResource { id: string; type: string; line: number; node: MapNode; properties?: YamlNode; dependsOn: string[]; condition?: string; /** The comments right above it. */ comment: string }
export interface TemplateParameter { id: string; type: string; line: number; default?: YamlNode; description: string; node: YamlNode }
export interface Template { resources: TemplateResource[]; parameters: Map<string, TemplateParameter>; conditions: Map<string, YamlNode>; mappings?: YamlNode; outputs?: YamlNode; description?: string; /** PacketWalk wrote it. */ ours: boolean; /** It has the transform AWS::LanguageExtensions, with which more functions can go into each other. */ extended: boolean; notes: string[] }

/** `!Ref x` is `Ref: x`, `!Condition x` is `Condition: x`, and `!Sub x` is `Fn::Sub: x`, and so on: "YAML syntax for the short form" on each function's page (intrinsic-function-reference-sub.html, -conditions.html). */
const tag = (name: string, value: YamlNode, line: number, col: number): YamlNode => ({ kind: "map", line, col, entries: [{ key: name === "Ref" || name === "Condition" ? name : `Fn::${name}`, line, col, value }] });

const SECTIONS = ["AWSTemplateFormatVersion", "Description", "Metadata", "Parameters", "Mappings", "Conditions", "Rules", "Transform", "Resources", "Outputs", "Hooks"];

/** The sections: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/template-anatomy.html, on which only Resources is "required". `stored`: the template of a stack that's there already, which may be older than some of the checks. */
export function readTemplate(source: string, stored = false): Template {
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
  const parameters = new Map((section("Parameters")?.entries ?? []).map((e) => {
    // "Each parameter must be given a logical name [...] that must be alphanumeric and unique among all logical names within the template", and "must be assigned a parameter type": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/parameters-section-structure.html
    if (!stored && !/^[A-Za-z0-9]+$/.test(e.key)) throw new TemplateError(`The name of the parameter ${e.key} can only have letters and digits.`, e.line);
    if (!stored && resources.some((r) => r.id === e.key)) throw new TemplateError(`${e.key} is the name of a parameter and of a resource. Each needs its own.`, e.line);
    const type = plain(entry(e.value, "Type"), "Type") ?? (stored ? "String" : undefined), description = plain(entry(e.value, "Description"), "Description") ?? "";
    if (!type) throw new TemplateError(`The parameter ${e.key} has no Type, such as String.`, e.line);
    // "A string of up to 4000 characters" (same page).
    if (!stored && description.length > 4000) throw new TemplateError(`The Description of the parameter ${e.key} has ${description.length} characters. It can have 4000 at most.`, e.line);
    return [e.key, { id: e.key, line: e.line, type, default: entry(e.value, "Default"), description, node: e.value }] as const;
  }));
  const known = new Set(resources.map((r) => r.id)), conditions = new Map((section("Conditions")?.entries ?? []).map((e) => [e.key, e.value]));
  for (const r of resources) {
    const gone = r.dependsOn.find((x) => !known.has(x));
    if (gone !== undefined) throw new TemplateError(`${r.id} depends on ${gone}, which isn't in the template.`, r.line);
    if (r.condition !== undefined && !conditions.has(r.condition)) throw new TemplateError(`${r.id} has the condition ${r.condition}, which isn't in the section Conditions.`, r.line);
  }
  // "You can't reference resource logical IDs or their attributes in conditions" (intrinsic-function-reference-condition.html).
  if (!stored) for (const [name, n] of conditions) {
    const made = referencesIn(n).find((x) => known.has(x));
    if (made !== undefined) throw new TemplateError(`The condition ${name} refers to the resource ${made}. Conditions are settled before anything is made, so they can only use parameters, mappings and other conditions.`, n.line);
  }
  const mappings = section("Mappings"), called = functionIn(mappings);
  // https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/mappings-section-structure.html
  if (called && !stored) throw new TemplateError(`${called.key} can't be used here: the section Mappings can't have parameters, pseudo parameters or functions in it.`, called.line);
  const transform = entry(root, "Transform"), extended = (transform?.kind === "seq" ? transform.items : [transform]).some((x) => x?.kind === "scalar" && x.value === "AWS::LanguageExtensions");
  return { extended, resources, parameters, conditions, mappings, outputs: section("Outputs"), description: plain(entry(root, "Description"), "Description"), ours: /^# Generated by PacketWalk/m.test(source), notes };
}

/** The first function in a value. */
function functionIn(n: YamlNode | undefined): { key: string; line: number } | undefined {
  if (!n || n.kind === "scalar") return undefined;
  if (n.kind === "map") { const e = n.entries.find((x) => x.key === "Ref" || x.key.startsWith("Fn::")); if (e) return e; }
  for (const x of n.kind === "seq" ? n.items : n.entries.map((e) => e.value)) { const found = functionIn(x); if (found) return found; }
  return undefined;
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
  /** Pseudo parameters with another value than for a template without a stack. */
  pseudo?: Record<string, string>;
}

/** Whether `Ref` gives a list: "a list of strings" for List<Number> too (parameters-section-structure.html). */
export const isListType = (type: string): boolean => type === "CommaDelimitedList" || type.startsWith("List<") || /<List<.*>>$/.test(type);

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
    if (id in PSEUDO) return node(around.pseudo?.[id] ?? PSEUDO[id], line);
    const p = template.parameters.get(id);
    if (!p) {
      if (around.isResource(id)) return node(around.resource(id, undefined, line), line);
      throw new TemplateError(`${id} is neither a resource nor a parameter of this template.`, line);
    }
    const given = around.given(p);
    if (given !== undefined) return isListType(p.type) ? list(given.split(",").map((x) => x.trim()), line) : text(given, line);
    if (!p.default) {
      // "If you omit the default attribute, users are required to specify a value for that parameter": https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/parameters-section-structure.html
      if (template.ours) throw new LeftOut(`the parameter ${id}, whose value comes from another account`, line);
      throw new TemplateError(`The parameter ${id} must have a value. PacketWalk doesn't ask for one: give it a Default.`, p.line);
    }
    if (p.default.kind !== "scalar") throw new TemplateError(`The Default of ${id} has to be a text or a number.`, p.default.line);
    // "each member string is space trimmed", and List<Number> gives "a list of strings" too (same page).
    return isListType(p.type) ? list(p.default.value.split(",").map((x) => x.trim()), line) : text(p.default.value, line);
  };
  /**
   * Which functions can stand in a place where only some can, or none. Only where a page says so outright: its lists of "supported functions" leave out some that AWS's own examples use, such as Fn::Cidr in Fn::Select.
   * With the transform AWS::LanguageExtensions more is allowed, so `Fn::GetAtt` and `Fn::FindInMap` aren't checked then.
   */
  const only = (n: YamlNode | undefined, allowed: string[], what: string): void => {
    const e = n?.kind === "map" && n.entries.length === 1 ? n.entries[0] : undefined;
    if (e && FUNCTIONS.includes(e.key) && !allowed.includes(e.key)) throw new TemplateError(`${what} can't come from ${e.key}. ${allowed.length ? `Only ${allowed.join(" and ")} can be used there` : "Write it out"}.`, e.line);
  };
  /** intrinsic-function-reference-getatt.html: "The Fn::GetAtt attribute name can only use the Ref function", and the logical name "can't use functions". */
  const attribute = (n: YamlNode): YamlNode => {
    const [id, name] = n.kind === "scalar" ? [n.value.split(".")[0], n.value.split(".").slice(1).join(".")] : (([a, b]) => { if (!template.extended) { only(a, [], "The resource in Fn::GetAtt"); only(b, ["Ref"], "The attribute in Fn::GetAtt"); } return [scalar(a, "A logical ID", n.line), scalar(b, "An attribute", n.line)]; })(items(n, "Fn::GetAtt", 2, 2));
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
    // "The delimiter will occur between fragments only", and "you can't use any functions" for it (intrinsic-function-reference-join.html, and -split.html about its own).
    if (key === "Fn::Join") { const [by, all] = items(n, key, 2, 2); only(by, [], "The delimiter of Fn::Join"); return text(values(all, key).map((x) => scalar(x, "What Fn::Join joins", line)).join(scalar(by, "The delimiter", line)), line); }
    if (key === "Fn::Split") { const [by, whole] = items(n, key, 2, 2); only(by, [], "The delimiter of Fn::Split"); return list(scalar(whole, "What Fn::Split splits", line).split(scalar(by, "The delimiter", line)), line); }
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
      // "To use intrinsic functions beyond Fn::FindInMap and Ref in the parameters [...], you must declare the AWS::LanguageExtensions transform" (same page).
      const [map, top, second, more] = items(n, key, 3, 4);
      if (!template.extended) for (const x of [map, top, second]) only(x, ["Ref", "Fn::FindInMap"], "A key of Fn::FindInMap");
      const names = [map, top, second].map((x) => scalar(x, "A key of Fn::FindInMap", line));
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
