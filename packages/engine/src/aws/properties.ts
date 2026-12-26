// The properties of a resource in a template or configuration, whatever its format: read one by one, with an error at the right line, and a list of the ones nobody read.
import type { YamlNode } from "../shared/yaml";
import type { Tag } from "./topology";

/** Something wrong with the template, at a line. */
export class TemplateError extends Error { constructor(message: string, public line: number) { super(message); } }
/** Something that can't be brought in because PacketWalk doesn't have it, or doesn't know its value. What needs it is left out, with a note. */
export class LeftOut extends Error { constructor(message: string, public line: number) { super(message); } }

export type MapNode = Extract<YamlNode, { kind: "map" }>;
export const text = (value: string, line: number, quoted = true): YamlNode => ({ kind: "scalar", line, col: 1, value, quoted });
export const entry = (n: YamlNode | undefined, key: string): YamlNode | undefined => (n?.kind === "map" ? n.entries.find((e) => e.key === key)?.value : undefined);
export const isEmpty = (n: YamlNode): boolean => n.kind === "scalar" && !n.quoted && !n.value;

/** Where properties come from. `value` is worked out when it's asked for, so what can't be worked out does no harm as long as nobody needs it. */
export interface Source { keys(): string[]; value(key: string): YamlNode | undefined; line(key: string): number | undefined }
export function nodeSource(node: YamlNode | undefined, evaluate: (n: YamlNode) => YamlNode | undefined, path = ""): Source {
  if (node && node.kind !== "map") throw new TemplateError(`${path || "Properties"} has names with a value each.`, node.line);
  return { keys: () => (node?.kind === "map" ? node.entries.map((e) => e.key) : []), value: (key) => { const n = entry(node, key); return n && evaluate(n); }, line: (key) => entry(node, key)?.line };
}

/**
 * A resource's properties, or a part of them. Functions are worked out when a property is read, and `unread` tells which ones nobody asked for: those aren't simulated.
 */
export class Properties {
  private read = new Set<string>();
  private parts: Properties[] = [];
  constructor(protected source: Source, public line: number, protected path = "") {}
  /** What the format calls one. */
  protected what = "property";
  protected name(key: string): string { return this.path ? `${this.path}.${key}` : key; }
  /** The name of a property on its own, for a message. */
  called(key: string): string { return key; }
  missing = (key: string): TemplateError => new TemplateError(`The ${this.what} ${this.name(key)} is missing.`, this.line);
  has = (key: string): boolean => !!this.raw(key, false);
  raw(key: string, count = true): YamlNode | undefined { if (count) this.read.add(key); return this.source.value(key); }
  lineOf(key: string): number { return this.source.line(key) ?? this.line; }
  text(key: string): string | undefined {
    const v = this.raw(key);
    if (v && v.kind !== "scalar") throw new TemplateError(`${this.name(key)} has to be a single value.`, v.line);
    return v?.value;
  }
  need(key: string): string {
    const v = this.text(key);
    if (v === undefined || v === "") throw new TemplateError(`The ${this.what} ${this.name(key)} is missing.`, this.lineOf(key));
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
  protected list(key: string): YamlNode[] { const v = this.raw(key); return !v || isEmpty(v) ? [] : v.kind === "seq" ? v.items : [v]; }
  texts = (key: string): string[] => this.list(key).map((v) => { if (v.kind !== "scalar") throw new TemplateError(`${this.name(key)} is a list of single values.`, v.line); return v.value; });
  protected make(n: YamlNode, path: string): Properties { return new Properties(nodeSource(n, (x) => x, path), n.line, path); }
  protected part(n: YamlNode, path: string): Properties { const p = this.make(n, path); this.parts.push(p); return p; }
  inside(key: string): Properties | undefined { const v = this.raw(key); return v && !isEmpty(v) ? this.part(v, this.name(key)) : undefined; }
  each = (key: string): Properties[] => this.list(key).map((v) => this.part(v, this.name(key)));
  /** A policy or the like. Plain true, false and numbers are that in JSON too, and everything else is text. */
  json(key: string): string {
    const v = this.raw(key);
    if (!v) throw new TemplateError(`The ${this.what} ${this.name(key)} is missing.`, this.line);
    // Types of "Json" also take the JSON as a text.
    return v.kind === "scalar" ? v.value : JSON.stringify(toJson(v), null, 2);
  }
  /** The values of a named set of addresses, such as HOME_NET, in the part `key`. */
  namedSet(key: string, name: string): string[] | undefined { return this.inside(key)?.inside(name)?.texts("Definition"); }
  /** The tags in `key`. */
  tags(key: string): Tag[] { return this.each(key).map((x) => ({ key: x.need("Key"), value: x.text("Value") ?? "" })); }
  keys(): string[] { return this.source.keys(); }
  unread = (): string[] => [...new Set([...this.source.keys().filter((k) => !this.read.has(k)).map((k) => this.name(k)), ...this.parts.flatMap((p) => p.unread())])];
}
export function toJson(n: YamlNode): unknown {
  if (n.kind === "seq") return n.items.map(toJson);
  if (n.kind === "map") return Object.fromEntries(n.entries.map((e) => [e.key, toJson(e.value)]));
  return n.quoted ? n.value : /^(true|false)$/i.test(n.value) ? n.value.toLowerCase() === "true" : /^-?\d+(\.\d+)?$/.test(n.value) ? Number(n.value) : n.value;
}
