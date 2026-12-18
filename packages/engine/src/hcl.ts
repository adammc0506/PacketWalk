// A small HCL reader (Terraform's configuration language): enough to read back the Terraform
// PacketWalk exports, and hand-written azurerm configurations in the same shape. The mapping to a
// Topology lives in terraformImport.ts.
//
// HCL native syntax (hashicorp/hcl, hclsyntax spec): a body holds attributes (`name = expr`, one
// per line) and blocks (`type "label" ... { body }`). Identifiers may contain letters, digits,
// "_" and "-". Strings use double quotes with \" \\ \n \r \t escapes and ${...} / %{...} templates;
// heredocs are <<EOT / <<-EOT. Comments are #, // and /* */. Object constructors take `key = value`
// or `key: value`, separated by new lines or commas.

export type HclValue =
  | { k: "str"; v: string; interpolated: boolean; line: number }
  | { k: "num"; v: number; line: number }
  | { k: "bool"; v: boolean; line: number }
  | { k: "null"; line: number }
  | { k: "list"; items: HclValue[]; line: number }
  | { k: "map"; entries: Map<string, HclValue>; line: number }
  /** A traversal: var.x, azurerm_subnet.s.id, local.names[0]. */
  | { k: "ref"; path: (string | number)[]; line: number }
  | { k: "call"; fn: string; args: HclValue[]; line: number }
  /** Anything else (operators, conditionals, for expressions, splats): kept as text. */
  | { k: "expr"; text: string; line: number };

export interface HclBody {
  attrs: Map<string, HclValue>;
  blocks: HclBlock[];
}

export interface HclBlock {
  type: string;
  labels: string[];
  body: HclBody;
  line: number;
}

export class HclSyntaxError extends Error {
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
    if (c === "#" || (c === "/" && src[i + 1] === "/")) { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new HclSyntaxError("Unterminated /* comment.", line);
      for (let j = i; j < end; j++) if (src[j] === "\n") line++;
      i = end + 2;
      continue;
    }
    if (c === "<" && src[i + 1] === "<" && /[-A-Za-z]/.test(src[i + 2] ?? "")) {
      const m = /^<<(-?)([A-Za-z_][A-Za-z0-9_]*)\r?\n/.exec(src.slice(i));
      if (m) {
        const start = line;
        const bodyStart = i + m[0].length;
        const lines = src.slice(bodyStart).split("\n");
        const body: string[] = [];
        let consumed = 0;
        let closed = false;
        for (const l of lines) {
          consumed += l.length + 1;
          if (l.trim() === m[2]) { closed = true; break; }
          body.push(l);
        }
        if (!closed) throw new HclSyntaxError(`Heredoc <<${m[2]} isn't closed.`, start);
        line += body.length + 1;
        let text = body.join("\n");
        if (m[1]) {
          const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length));
          text = body.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join("\n");
        }
        out.push({ t: "str", v: text, line: start, interp: text.includes("${") });
        out.push({ t: "nl", v: "\n", line: line - 1 });
        i = bodyStart + consumed - 1;
        continue;
      }
    }
    if (c === '"') {
      const start = line;
      let v = "";
      let interp = false;
      i++;
      for (;;) {
        if (i >= src.length || src[i] === "\n") throw new HclSyntaxError("Unterminated string.", start);
        const ch = src[i];
        if (ch === '"') { i++; break; }
        if (ch === "\\") {
          const e = src[i + 1];
          const map: Record<string, string> = { '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t" };
          if (!(e in map)) throw new HclSyntaxError(`Unknown escape \\${e} in a string.`, line);
          v += map[e];
          i += 2;
          continue;
        }
        if ((ch === "$" || ch === "%") && src[i + 1] === "{") {
          if (src[i - 1] === ch && src[i - 2] !== ch) { v = v.slice(0, -1) + ch; i++; continue; } // $${ escapes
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
      while (j < src.length && /[0-9.eE]/.test(src[j])) j++;
      out.push({ t: "num", v: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_-]/.test(src[j])) j++;
      out.push({ t: "id", v: src.slice(i, j), line });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||", "=>", ".."].includes(two)) {
      if (two === ".." && src[i + 2] === ".") { out.push({ t: "p", v: "...", line }); i += 3; continue; }
      out.push({ t: "p", v: two, line });
      i += 2;
      continue;
    }
    if ("{}[]():,.=!?<>+-*/%".includes(c)) { out.push({ t: "p", v: c, line }); i++; continue; }
    throw new HclSyntaxError(`Unexpected character "${c}".`, line);
  }
  out.push({ t: "nl", v: "\n", line });
  return out;
}

const OPS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "+", "-", "*", "/", "%", "?"];

/** Parse an HCL file into its top-level body. Throws HclSyntaxError (with a line). */
export function parseHcl(src: string): HclBody {
  const toks = tokenize(src);
  let p = 0;
  const peek = (o = 0) => toks[Math.min(p + o, toks.length - 1)];
  const eof = () => p >= toks.length - 1;
  const isP = (v: string, o = 0) => peek(o).t === "p" && peek(o).v === v;
  const skipNl = () => { while (!eof() && peek().t === "nl") p++; };
  const expectP = (v: string) => {
    const t = peek();
    if (t.t !== "p" || t.v !== v) throw new HclSyntaxError(`Expected "${v}" but found "${t.t === "nl" ? "end of line" : t.v}".`, t.line);
    p++;
    return t;
  };
  const tokText = (t: Tok) => (t.t === "str" ? JSON.stringify(t.v) : t.v);

  /** Raw text up to the end of the expression (a separator or closing bracket at depth 0). */
  function rawExpr(stopAtNl = true): string {
    const parts: string[] = [];
    let depth = 0;
    while (!eof()) {
      const t = peek();
      if (depth === 0 && ((t.t === "nl" && stopAtNl) || (t.t === "p" && (t.v === "," || "}])".includes(t.v))))) break;
      if (t.t === "p" && "{[(".includes(t.v)) depth++;
      if (t.t === "p" && "}])".includes(t.v)) depth--;
      if (t.t !== "nl") parts.push(tokText(t));
      p++;
    }
    return parts.join(" ");
  }

  function value(): HclValue {
    const v = primary();
    if (peek().t === "p" && OPS.includes(peek().v)) return { k: "expr", text: `${show(v)} ${rawExpr()}`, line: v.line };
    return v;
  }

  function primary(): HclValue {
    const t = peek();
    if (t.t === "str") { p++; return { k: "str", v: t.v, interpolated: !!t.interp, line: t.line }; }
    if (t.t === "num") { p++; return { k: "num", v: Number(t.v), line: t.line }; }
    if (isP("[")) {
      if (peek(1).t === "id" && peek(1).v === "for") { p++; const text = rawExpr(false); expectP("]"); return { k: "expr", text: `[${text}]`, line: t.line }; }
      return list();
    }
    if (isP("{")) {
      if (peek(1).t === "id" && peek(1).v === "for") { p++; const text = rawExpr(false); expectP("}"); return { k: "expr", text: `{${text}}`, line: t.line }; }
      return map();
    }
    if (isP("!") || isP("-")) {
      p++;
      const inner = primary();
      if (t.v === "-" && inner.k === "num") return { k: "num", v: -inner.v, line: t.line };
      return { k: "expr", text: `${t.v}${show(inner)}`, line: t.line };
    }
    if (isP("(")) { p++; const text = rawExpr(false); expectP(")"); return postfix({ k: "expr", text: `(${text})`, line: t.line }); }
    if (t.t === "id") {
      p++;
      if (t.v === "true" || t.v === "false") return { k: "bool", v: t.v === "true", line: t.line };
      if (t.v === "null") return { k: "null", line: t.line };
      if (isP("(")) {
        p++;
        const args: HclValue[] = [];
        skipNl();
        while (!isP(")")) {
          if (eof()) throw new HclSyntaxError(`Missing ")" for ${t.v}(...).`, t.line);
          args.push(value());
          skipNl();
          if (isP("...")) { p++; skipNl(); }
          if (isP(",")) { p++; skipNl(); }
          else if (!isP(")")) throw new HclSyntaxError(`Expected "," or ")" in ${t.v}(...).`, peek().line);
        }
        p++;
        return postfix({ k: "call", fn: t.v, args, line: t.line });
      }
      return postfix({ k: "ref", path: [t.v], line: t.line });
    }
    throw new HclSyntaxError(`Unexpected "${t.t === "nl" ? "end of line" : t.v}".`, t.line);
  }

  function postfix(node: HclValue): HclValue {
    for (;;) {
      if (isP(".") && peek(1).t === "id") {
        p += 2;
        const prop = peek(-1).v;
        if (node.k === "ref") node.path.push(prop);
        else node = { k: "expr", text: `${show(node)}.${prop}`, line: node.line };
        continue;
      }
      if (isP(".") && peek(1).t === "num") { // legacy index: list.0
        p += 2;
        if (node.k === "ref") node.path.push(Number(peek(-1).v));
        else node = { k: "expr", text: `${show(node)}.${peek(-1).v}`, line: node.line };
        continue;
      }
      if (isP(".") && peek(1).t === "p" && peek(1).v === "*") { p += 2; node = { k: "expr", text: `${show(node)}.*`, line: node.line }; continue; }
      if (isP("[") && peek().line === peek(-1).line) {
        p++;
        if (isP("*")) { p++; expectP("]"); node = { k: "expr", text: `${show(node)}[*]`, line: node.line }; continue; }
        const idx = value();
        expectP("]");
        if (node.k === "ref" && idx.k === "num") node.path.push(idx.v);
        else if (node.k === "ref" && idx.k === "str" && !idx.interpolated) node.path.push(idx.v);
        else node = { k: "expr", text: `${show(node)}[${show(idx)}]`, line: node.line };
        continue;
      }
      return node;
    }
  }

  function list(): HclValue {
    const open = expectP("[");
    const items: HclValue[] = [];
    skipNl();
    while (!isP("]")) {
      if (eof()) throw new HclSyntaxError('Missing "]" for this list.', open.line);
      items.push(value());
      skipNl();
      if (isP(",")) { p++; skipNl(); }
      else if (!isP("]")) throw new HclSyntaxError(`Expected "," or "]" in a list but found "${peek().v}".`, peek().line);
    }
    p++;
    return { k: "list", items, line: open.line };
  }

  function map(): HclValue {
    const open = expectP("{");
    const entries = new Map<string, HclValue>();
    skipNl();
    while (!isP("}")) {
      if (eof()) throw new HclSyntaxError('Missing "}" for this object.', open.line);
      const k = peek();
      let key: string;
      if (k.t === "id" || (k.t === "str" && !k.interp)) { key = k.v; p++; }
      else if (isP("(")) { p++; key = rawExpr(false); expectP(")"); }
      else throw new HclSyntaxError(`Expected an object key but found "${k.v}".`, k.line);
      if (isP("=") || isP(":")) p++;
      else throw new HclSyntaxError(`Expected "=" after "${key}".`, peek().line);
      entries.set(key, value());
      if (isP(",")) p++;
      skipNl();
    }
    p++;
    return { k: "map", entries, line: open.line };
  }

  function body(top: boolean): HclBody {
    const out: HclBody = { attrs: new Map(), blocks: [] };
    skipNl();
    while (top ? !eof() : !isP("}")) {
      if (eof()) throw new HclSyntaxError('Missing "}" for a block.', peek().line);
      const name = peek();
      if (name.t !== "id") throw new HclSyntaxError(`Expected an attribute or block name but found "${name.v}".`, name.line);
      p++;
      if (isP("=")) {
        p++;
        if (out.attrs.has(name.v)) throw new HclSyntaxError(`Attribute "${name.v}" is set twice.`, name.line);
        const v = value();
        out.attrs.set(name.v, v);
        if (!(peek().t === "nl" || (!top && isP("}")))) throw new HclSyntaxError(`Unexpected "${peek().v}" after ${name.v} = ...`, peek().line);
      } else {
        const labels: string[] = [];
        while (peek().t === "str" || peek().t === "id") { labels.push(peek().v); p++; }
        expectP("{");
        const b = body(false);
        expectP("}");
        out.blocks.push({ type: name.v, labels, body: b, line: name.line });
        if (!(peek().t === "nl" || (!top && isP("}")))) throw new HclSyntaxError(`Unexpected "${peek().v}" after a block.`, peek().line);
      }
      skipNl();
    }
    return out;
  }

  return body(true);
}

/** Short text for a value, for messages. */
export function show(v: HclValue): string {
  switch (v.k) {
    case "str": return JSON.stringify(v.v);
    case "num": return String(v.v);
    case "bool": return String(v.v);
    case "null": return "null";
    case "list": return `[${v.items.map(show).join(", ")}]`;
    case "map": return "{ ... }";
    case "ref": return v.path.map((x, i) => (typeof x === "number" ? `[${x}]` : i ? `.${x}` : x)).join("");
    case "call": return `${v.fn}(${v.args.map(show).join(", ")})`;
    case "expr": return v.text;
  }
}
