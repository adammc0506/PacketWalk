// A small Bicep reader: enough of the language to read back the templates PacketWalk exports
// (and hand-written ones in the same style). It produces a syntax tree of declarations; the
// mapping to a Topology lives in iacImport.ts.
//
// Learn (azure-resource-manager/bicep/file): a Bicep file holds targetScope, metadata, type, func,
// param, var, resource, module and output declarations, each optionally preceded by decorators.
// Learn (bicep/data-types): strings use single quotes with \' \\ \n \r \t \$ escapes and ${}
// interpolation; objects put each property on its own line, or on one line separated by commas
// (Bicep 0.27+); arrays likewise.

export type BicepValue =
  | { k: "str"; v: string; interpolated: boolean; line: number }
  | { k: "num"; v: number; line: number }
  | { k: "bool"; v: boolean; line: number }
  | { k: "null"; line: number }
  | { k: "obj"; props: Map<string, BicepValue>; line: number }
  | { k: "arr"; items: BicepValue[]; line: number }
  /** A symbol with property / index access, e.g. vnet_hub.id or pip.properties.ipAddress. */
  | { k: "ref"; path: (string | number)[]; line: number }
  | { k: "call"; fn: string; args: BicepValue[]; line: number }
  /** Anything else (operators, conditions, lambdas): kept as text. */
  | { k: "expr"; text: string; line: number };

export interface BicepResource {
  symbol: string;
  type: string;
  apiVersion: string;
  existing: boolean;
  /** `= if (...)` condition text, when present. */
  condition?: string;
  /** `= [for ...]` loops aren't supported: body is undefined and loop is true. */
  loop?: boolean;
  body?: Extract<BicepValue, { k: "obj" }>;
  line: number;
}

export interface BicepFile {
  resources: BicepResource[];
  params: { name: string; line: number; default?: BicepValue }[];
  vars: { name: string; line: number; value: BicepValue }[];
  other: { kind: string; name: string; line: number }[];
}

export class BicepSyntaxError extends Error {
  constructor(message: string, public line: number) { super(message); }
}

type Tok = { t: "id" | "str" | "num" | "p" | "nl"; v: string; line: number; interp?: boolean };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let line = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") { out.push({ t: "nl", v: "\n", line }); line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new BicepSyntaxError("Unterminated /* comment.", line);
      for (let j = i; j < end; j++) if (src[j] === "\n") line++;
      i = end + 2;
      continue;
    }
    if (c === "'") {
      const start = line;
      // Multi-line strings: '''...''' with no escapes or interpolation.
      if (src.startsWith("'''", i)) {
        const end = src.indexOf("'''", i + 3);
        if (end < 0) throw new BicepSyntaxError("Unterminated ''' string.", line);
        const v = src.slice(i + 3, end);
        line += (v.match(/\n/g) ?? []).length;
        out.push({ t: "str", v: v.replace(/^\r?\n/, ""), line: start });
        i = end + 3;
        continue;
      }
      let v = "";
      let interp = false;
      i++;
      for (;;) {
        if (i >= src.length || src[i] === "\n") throw new BicepSyntaxError("Unterminated string.", start);
        const ch = src[i];
        if (ch === "'") { i++; break; }
        if (ch === "\\") {
          const e = src[i + 1];
          const map: Record<string, string> = { "'": "'", "\\": "\\", n: "\n", r: "\r", t: "\t", $: "$" };
          if (!(e in map)) throw new BicepSyntaxError(`Unknown escape \\${e} in a string.`, line);
          v += map[e];
          i += 2;
          continue;
        }
        if (ch === "$" && src[i + 1] === "{") {
          interp = true;
          let depth = 0;
          for (; i < src.length; i++) {
            v += src[i];
            if (src[i] === "{") depth++;
            if (src[i] === "}" && --depth === 0) { i++; break; }
          }
          continue;
        }
        v += ch;
        i++;
      }
      out.push({ t: "str", v, line: start, interp });
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      out.push({ t: "num", v: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      out.push({ t: "id", v: src.slice(i, j), line });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||", "??", "?.", "=>"].includes(two)) { out.push({ t: "p", v: two, line }); i += 2; continue; }
    if ("{}[]():,.=!?@<>+-*/%".includes(c)) { out.push({ t: "p", v: c, line }); i++; continue; }
    throw new BicepSyntaxError(`Unexpected character "${c}".`, line);
  }
  out.push({ t: "nl", v: "\n", line });
  return out;
}

/** Parse a Bicep file. Throws BicepSyntaxError (with a line) on anything it can't read. */
export function parseBicepFile(src: string): BicepFile {
  const toks = tokenize(src);
  let p = 0;
  const peek = (o = 0) => toks[Math.min(p + o, toks.length - 1)];
  const eof = () => p >= toks.length - 1;
  const skipNl = () => { while (!eof() && peek().t === "nl") p++; };
  const expectP = (v: string) => {
    const t = peek();
    if (t.t !== "p" || t.v !== v) throw new BicepSyntaxError(`Expected "${v}" but found "${t.t === "nl" ? "end of line" : t.v}".`, t.line);
    p++;
    return t;
  };

  // Raw text of a balanced span, for expressions we keep as text.
  const rawUntilLineEnd = (): string => {
    const parts: string[] = [];
    let depth = 0;
    while (!eof()) {
      const t = peek();
      if (t.t === "nl" && depth === 0) break;
      if (t.t === "p" && "{[(".includes(t.v)) depth++;
      if (t.t === "p" && "}])".includes(t.v)) { if (depth === 0) break; depth--; }
      parts.push(t.t === "str" ? `'${t.v}'` : t.v);
      p++;
    }
    return parts.join(" ");
  };

  function value(): BicepValue {
    const v = primary();
    // Binary / ternary operators: keep the whole expression as text.
    const t = peek();
    if (t.t === "p" && ["==", "!=", "<=", ">=", "&&", "||", "??", "<", ">", "+", "-", "*", "/", "%", "?"].includes(t.v)) {
      return { k: "expr", text: `${show(v)} ${rawExpr()}`, line: v.line };
    }
    return v;
  }

  // The rest of an expression on this line (stops at a separator or a closing bracket).
  function rawExpr(): string {
    const parts: string[] = [];
    let depth = 0;
    while (!eof()) {
      const t = peek();
      if (depth === 0 && (t.t === "nl" || (t.t === "p" && (t.v === "," || "}])".includes(t.v))))) break;
      if (t.t === "p" && "{[(".includes(t.v)) depth++;
      if (t.t === "p" && "}])".includes(t.v)) depth--;
      parts.push(t.t === "str" ? `'${t.v}'` : t.v);
      p++;
    }
    return parts.join(" ");
  }

  function primary(): BicepValue {
    const t = peek();
    if (t.t === "str") { p++; return { k: "str", v: t.v, interpolated: !!t.interp, line: t.line }; }
    if (t.t === "num") { p++; return { k: "num", v: Number(t.v), line: t.line }; }
    if (t.t === "p" && t.v === "{") return object();
    if (t.t === "p" && t.v === "[") {
      if (peek(1).t === "id" && peek(1).v === "for") throw new BicepSyntaxError("Loops ([for ...]) aren't supported by the importer.", t.line);
      return array();
    }
    if (t.t === "p" && t.v === "!") { p++; const inner = primary(); return { k: "expr", text: `!${show(inner)}`, line: t.line }; }
    if (t.t === "p" && t.v === "-" && peek(1).t === "num") { p += 2; return { k: "num", v: -Number(peek(-1).v), line: t.line }; }
    if (t.t === "p" && t.v === "(") { p++; const text = rawExpr(); expectP(")"); return { k: "expr", text: `(${text})`, line: t.line }; }
    if (t.t === "id") {
      p++;
      if (t.v === "true" || t.v === "false") return { k: "bool", v: t.v === "true", line: t.line };
      if (t.v === "null") return { k: "null", line: t.line };
      let node: BicepValue;
      if (peek().t === "p" && peek().v === "(") {
        p++;
        const args: BicepValue[] = [];
        skipNl();
        while (!(peek().t === "p" && peek().v === ")")) {
          args.push(value());
          skipNl();
          if (peek().t === "p" && peek().v === ",") { p++; skipNl(); }
          else if (!(peek().t === "p" && peek().v === ")")) throw new BicepSyntaxError(`Expected "," or ")" in ${t.v}(...).`, peek().line);
        }
        p++;
        node = { k: "call", fn: t.v, args, line: t.line };
      } else {
        node = { k: "ref", path: [t.v], line: t.line };
      }
      // Member and index access, only on the same line.
      for (;;) {
        const n = peek();
        if (n.t === "p" && (n.v === "." || n.v === "?.") && peek(1).t === "id") {
          p += 2;
          const prop = peek(-1).v;
          if (node.k === "ref") node.path.push(prop);
          else node = { k: "expr", text: `${show(node)}.${prop}`, line: node.line };
          continue;
        }
        if (n.t === "p" && n.v === "[" && n.line === peek(-1).line) {
          p++;
          const idx = value();
          expectP("]");
          if (node.k === "ref" && idx.k === "num") node.path.push(idx.v);
          else if (node.k === "ref" && idx.k === "str" && !idx.interpolated) node.path.push(idx.v);
          else node = { k: "expr", text: `${show(node)}[${show(idx)}]`, line: node.line };
          continue;
        }
        break;
      }
      return node;
    }
    throw new BicepSyntaxError(`Unexpected "${t.t === "nl" ? "end of line" : t.v}".`, t.line);
  }

  function object(): Extract<BicepValue, { k: "obj" }> {
    const open = expectP("{");
    const props = new Map<string, BicepValue>();
    skipNl();
    while (!(peek().t === "p" && peek().v === "}")) {
      if (eof()) throw new BicepSyntaxError("Missing \"}\" for this object.", open.line);
      while (peek().t === "p" && peek().v === "@") { p++; primary(); skipNl(); } // decorators on properties
      const k = peek();
      if (k.t !== "id" && k.t !== "str") throw new BicepSyntaxError(`Expected a property name but found "${k.v}".`, k.line);
      p++;
      expectP(":");
      const v = value();
      if (props.has(k.v)) throw new BicepSyntaxError(`Property "${k.v}" is set twice.`, k.line);
      props.set(k.v, v);
      if (peek().t === "p" && peek().v === ",") p++;
      else if (!(peek().t === "nl" || (peek().t === "p" && peek().v === "}"))) throw new BicepSyntaxError(`Expected a new line, "," or "}" after "${k.v}".`, peek().line);
      skipNl();
    }
    p++;
    return { k: "obj", props, line: open.line };
  }

  function array(): BicepValue {
    const open = expectP("[");
    const items: BicepValue[] = [];
    skipNl();
    while (!(peek().t === "p" && peek().v === "]")) {
      if (eof()) throw new BicepSyntaxError("Missing \"]\" for this array.", open.line);
      items.push(value());
      if (peek().t === "p" && peek().v === ",") p++;
      skipNl();
    }
    p++;
    return { k: "arr", items, line: open.line };
  }

  const file: BicepFile = { resources: [], params: [], vars: [], other: [] };
  skipNl();
  while (!eof()) {
    const t = peek();
    if (t.t === "p" && t.v === "@") { p++; primary(); skipNl(); continue; } // decorators
    if (t.t !== "id") throw new BicepSyntaxError(`Expected a declaration (param, var, resource...) but found "${t.v}".`, t.line);
    p++;
    switch (t.v) {
      case "resource": {
        const sym = peek();
        if (sym.t !== "id") throw new BicepSyntaxError("Expected a symbolic name after \"resource\".", sym.line);
        p++;
        const ty = peek();
        if (ty.t !== "str") throw new BicepSyntaxError(`Expected the resource type, e.g. 'Microsoft.Network/virtualNetworks@2024-05-01'.`, ty.line);
        p++;
        const [type, apiVersion] = ty.v.split("@");
        if (!apiVersion) throw new BicepSyntaxError(`Resource type '${ty.v}' needs an API version (type@version).`, ty.line);
        let existing = false;
        if (peek().t === "id" && peek().v === "existing") { existing = true; p++; }
        expectP("=");
        const res: BicepResource = { symbol: sym.v, type, apiVersion, existing, line: t.line };
        if (peek().t === "id" && peek().v === "if") {
          p++;
          expectP("(");
          res.condition = rawExpr();
          expectP(")");
        }
        if (peek().t === "p" && peek().v === "[") {
          res.loop = true;
          rawUntilLineEnd();
        } else {
          res.body = object();
        }
        file.resources.push(res);
        break;
      }
      case "param": {
        const name = peek().v;
        p++;
        rawTypeUntil();
        let def: BicepValue | undefined;
        if (peek().t === "p" && peek().v === "=") { p++; def = value(); }
        file.params.push({ name, line: t.line, default: def });
        break;
      }
      case "var": {
        const name = peek().v;
        p++;
        expectP("=");
        file.vars.push({ name, line: t.line, value: value() });
        break;
      }
      case "targetScope": case "metadata": case "output": case "type": case "func": case "module": case "import": case "using": case "extension": case "provider":
        file.other.push({ kind: t.v, name: peek().t === "id" ? peek().v : "", line: t.line });
        // Skip the declaration: to the end of its line, through any brackets.
        rawUntilLineEnd();
        break;
      default:
        throw new BicepSyntaxError(`Unknown declaration "${t.v}".`, t.line);
    }
    if (!(peek().t === "nl")) throw new BicepSyntaxError(`Unexpected "${peek().v}" after the declaration.`, peek().line);
    skipNl();
  }
  return file;

  // A param's type: an identifier (string, int, object...), possibly a literal union or array type.
  function rawTypeUntil() {
    while (!eof() && peek().t !== "nl" && !(peek().t === "p" && peek().v === "=")) {
      if (peek().t === "p" && "{[(".includes(peek().v)) { rawExprBalanced(); continue; }
      p++;
    }
  }
  function rawExprBalanced() {
    let depth = 0;
    do {
      const t = peek();
      if (t.t === "p" && "{[(".includes(t.v)) depth++;
      if (t.t === "p" && "}])".includes(t.v)) depth--;
      p++;
    } while (depth > 0 && !eof());
  }
}

/** Short text for a value, used in messages and for expressions kept as text. */
export function show(v: BicepValue): string {
  switch (v.k) {
    case "str": return `'${v.v}'`;
    case "num": return String(v.v);
    case "bool": return String(v.v);
    case "null": return "null";
    case "obj": return "{ ... }";
    case "arr": return `[ ${v.items.map(show).join(", ")} ]`;
    case "ref": return v.path.map((x, i) => (typeof x === "number" ? `[${x}]` : i ? `.${x}` : x)).join("");
    case "call": return `${v.fn}(${v.args.map(show).join(", ")})`;
    case "expr": return v.text;
  }
}
