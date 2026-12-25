// A small YAML reader for pipeline files (azure-pipelines.yml). It covers the subset pipelines use:
// block mappings and sequences (including `- key: value` items), flow sequences (`[a, b]`, `[]`),
// flow mappings on one line (`{}`, `{ a: b }`), plain, single- and double-quoted scalars, literal
// (`|`) and folded (`>`) block scalars with `-`/`+` chomping, and `#` comments. Anchors, aliases,
// tags and multi-document files are refused with an error rather than guessed at. With `YamlOptions` a
// reader can take tags (CloudFormation's `!Ref`), and flow collections over several lines.
//
// YAML 1.2 rules kept: tabs can't indent (spec 6.1 "tab characters must not be used in
// indentation"), mapping keys must be unique (spec 3.2.1.1), and a comment needs whitespace
// before its `#`. Every node carries its 1-based line so pipeline errors can point at it.

export type YamlNode =
  | { kind: "map"; line: number; col: number; entries: YamlEntry[] }
  | { kind: "seq"; line: number; col: number; items: YamlNode[] }
  | { kind: "scalar"; line: number; col: number; value: string; quoted: boolean };

export interface YamlEntry { key: string; line: number; col: number; value: YamlNode }

export class YamlError extends Error {
  constructor(message: string, public line: number, public col = 1) { super(message); }
}

/** `tag`: makes the node for a tagged one, such as `!Ref x` ("Ref"). With it, flow collections may also run over several lines. Without it tags are refused, as pipelines have none. */
export interface YamlOptions { tag?: (name: string, value: YamlNode, line: number, col: number) => YamlNode }
/** A tag at the start of a value, and what comes after it. */
const TAG = /^!([A-Za-z][A-Za-z0-9:]*)(?:\s+(.*))?$/;

interface Line { n: number; indent: number; text: string; raw: string }

/** Strip a trailing comment: a `#` at the start or after whitespace, outside quotes. */
function stripComment(s: string): string {
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (q === "'" && c === "'" && s[i + 1] === "'") { i++; continue; }
      if (q === '"' && c === "\\") { i++; continue; }
      if (c === q) q = null;
    } else if (c === "'" || c === '"') {
      // Quotes only open a quoted scalar at the start of a value.
      const before = s.slice(0, i).trimEnd();
      if (before === "" || /[:\-[{,]$/.test(before) || /(^|[\s[{,])![A-Za-z][A-Za-z0-9:]*$/.test(before)) q = c;
    } else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

function unquote(s: string, line: number, col: number): { value: string; quoted: boolean } {
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new YamlError("Unterminated single-quoted string", line, col);
    return { value: s.slice(1, -1).replace(/''/g, "'"), quoted: true };
  }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new YamlError("Unterminated double-quoted string", line, col);
    const body = s.slice(1, -1).replace(/\\(["\\/nt])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
    return { value: body, quoted: true };
  }
  if (/^[&*!]/.test(s)) throw new YamlError(`Anchors, aliases and tags aren't supported here ('${s}')`, line, col);
  if (/^[%@`]/.test(s)) throw new YamlError(`A plain value can't start with '${s[0]}'; quote it`, line, col);
  return { value: s, quoted: false };
}

/** Split a flow collection's body on top-level commas. */
function splitFlow(body: string): string[] {
  const out: string[] = [];
  let depth = 0, q: string | null = null, cur = "";
  for (const c of body) {
    if (q) { if (c === q) q = null; cur += c; continue; }
    if (c === "'" || c === '"') q = c;
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function inlineValue(s: string, line: number, col: number, o: YamlOptions = {}): YamlNode {
  const tagged = o.tag && TAG.exec(s);
  if (tagged) return o.tag!(tagged[1], inlineValue(tagged[2] ?? "", line, col, o), line, col);
  if (s.startsWith("[")) {
    if (!s.endsWith("]")) throw new YamlError("Unterminated flow sequence", line, col);
    return { kind: "seq", line, col, items: splitFlow(s.slice(1, -1)).map((p) => inlineValue(p, line, col, o)) };
  }
  if (s.startsWith("{")) {
    if (!s.endsWith("}")) throw new YamlError("Unterminated flow mapping", line, col);
    const entries: YamlEntry[] = [];
    for (const p of splitFlow(s.slice(1, -1))) {
      // A quoted key or one with colons in it ("Fn::Sub") is read as in a block mapping.
      const kv = o.tag ? splitKey(p) : null;
      const m = kv ? ["", kv.key, kv.rest] : /^([^:]+?)\s*:\s*(.*)$/.exec(p);
      if (!m) throw new YamlError(`Expected 'key: value' in flow mapping, found '${p}'`, line, col);
      const key = unquote(m[1], line, col).value;
      if (entries.some((e) => e.key === key)) throw new YamlError(`Duplicate key '${key}'`, line, col);
      entries.push({ key, line, col, value: inlineValue(m[2], line, col, o) });
    }
    return { kind: "map", line, col, entries };
  }
  return { kind: "scalar", line, col, ...unquote(s, line, col) };
}

/** `key: rest` where key is plain or quoted; null when the text isn't a mapping entry. */
function splitKey(text: string): { key: string; rest: string } | null {
  let m = /^'((?:[^']|'')*)'\s*:(?:\s+(.*)|$)/.exec(text) ?? /^"((?:[^"\\]|\\.)*)"\s*:(?:\s+(.*)|$)/.exec(text);
  if (m) return { key: m[1], rest: (m[2] ?? "").trim() };
  if (/^[[{'"|>#]/.test(text)) return null;
  // A plain key ends at the first ':' followed by a space or the end of the line ("a:b: c" is key "a:b").
  m = /^(.*?):(?:\s+(.*)|$)/.exec(text);
  if (!m || !m[1].trim()) return null;
  return { key: m[1].trim(), rest: (m[2] ?? "").trim() };
}

/** How many brackets a flow collection still has open at the end of `s`, outside quotes. */
function openBrackets(s: string): number {
  let depth = 0, q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (q === '"' && c === "\\") i++; else if (c === q) q = ""; }
    else if (c === '"' || c === "'") q = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  return depth;
}

export function parseYaml(text: string, options: YamlOptions = {}): YamlNode | null {
  const src = text.replace(/\r\n?/g, "\n").split("\n");
  const lines: Line[] = [];
  src.forEach((raw, i) => {
    const n = i + 1;
    if (/^\s*(#.*)?$/.test(raw)) { lines.push({ n, indent: -1, text: "", raw }); return; }
    const lead = /^[ \t]*/.exec(raw)![0];
    if (lead.includes("\t")) throw new YamlError("Tabs can't be used for indentation in YAML; use spaces", n, lead.indexOf("\t") + 1);
    if (/^(---|\.\.\.)(\s|$)/.test(raw)) {
      if (lines.some((l) => l.indent >= 0)) throw new YamlError("Only one YAML document is supported in a pipeline file", n);
      lines.push({ n, indent: -1, text: "", raw });
      return;
    }
    lines.push({ n, indent: lead.length, text: stripComment(raw.slice(lead.length)), raw });
  });
  let pos = 0;
  const skipBlank = () => { while (pos < lines.length && lines[pos].indent < 0) pos++; };

  /** A block scalar after `|` or `>` on the previous line, indented deeper than `parent`. */
  const blockScalar = (header: string, parent: number, line: number, col: number): YamlNode => {
    const m = /^([|>])([+-]?)(\d?)([+-]?)$/.exec(header);
    if (!m) throw new YamlError(`Invalid block scalar header '${header}'`, line, col);
    const chomp = m[2] || m[4];
    const body: string[] = [];
    let indent = m[3] ? parent + Number(m[3]) : -1;
    while (pos < lines.length) {
      const l = lines[pos];
      const lead = /^ */.exec(l.raw)![0].length;
      if (l.raw.trim() === "") { body.push(""); pos++; continue; }
      if (indent < 0) indent = lead;
      if (lead < indent || lead <= parent) break;
      body.push(l.raw.slice(indent));
      pos++;
    }
    let trailing = 0;
    while (body.length && body[body.length - 1] === "") { body.pop(); trailing++; }
    let value = m[1] === "|" ? body.join("\n") : body.reduce((acc, s, i) => (i === 0 ? s : s === "" || body[i - 1] === "" || /^\s/.test(s) ? `${acc}\n${s}` : `${acc} ${s}`), "");
    if (chomp === "+") value += "\n".repeat(trailing + (body.length ? 1 : 0));
    else if (chomp !== "-" && body.length) value += "\n";
    return { kind: "scalar", line, col, value, quoted: true };
  };

  /** The value after `key:` or `- `: inline, a block scalar, or a nested block (deeper than parent). */
  const valueAfter = (rest: string, parent: number, line: number, col: number, inSequence = false): YamlNode => {
    const tagged = options.tag && TAG.exec(rest);
    if (tagged) {
      const after = tagged[2] ?? "";
      skipBlank();
      // In a sequence, the next `- ` at the same indent is the next item, not this tag's value.
      const alone = !after && inSequence && !(lines[pos] && lines[pos].indent > parent);
      return options.tag!(tagged[1], alone ? { kind: "scalar", line, col, value: "", quoted: false } : valueAfter(after, parent, line, col), line, col);
    }
    if (options.tag && /^[[{]/.test(rest)) while (openBrackets(rest) > 0 && pos < lines.length) rest += ` ${lines[pos++].text}`;
    if (rest === "") {
      skipBlank();
      const next = lines[pos];
      // A sequence may sit at the same indent as its parent key (`steps:\n- script: x`).
      if (next && (next.indent > parent || (next.indent === parent && next.text.startsWith("- ")) || (next.indent === parent && next.text === "-"))) return block(next.indent);
      return { kind: "scalar", line, col, value: "", quoted: false };
    }
    if (/^[|>]/.test(rest)) return blockScalar(rest, parent, line, col);
    return inlineValue(rest, line, col, options);
  };

  const block = (indent: number): YamlNode => {
    skipBlank();
    const first = lines[pos];
    if (first.text === "-" || first.text.startsWith("- ")) {
      const items: YamlNode[] = [];
      const node: YamlNode = { kind: "seq", line: first.n, col: indent + 1, items };
      while (pos < lines.length) {
        skipBlank();
        const l = lines[pos];
        if (!l || l.indent < indent) break;
        if (l.indent > indent) throw new YamlError("Bad indentation of a sequence entry", l.n, l.indent + 1);
        if (!(l.text === "-" || l.text.startsWith("- "))) break;
        const rest = l.text === "-" ? "" : l.text.slice(2).trimStart();
        const itemIndent = l.indent + (l.text.length - rest.length);
        if (rest && splitKey(rest) && !/^[[{]/.test(rest) && !(options.tag && TAG.test(rest))) {
          // `- key: value` starts a mapping whose keys line up with `key`.
          lines[pos] = { ...l, indent: itemIndent, text: rest };
          items.push(block(itemIndent));
        } else {
          pos++;
          items.push(valueAfter(rest, l.indent, l.n, itemIndent + 1, true));
        }
      }
      return node;
    }
    const entries: YamlEntry[] = [];
    const node: YamlNode = { kind: "map", line: first.n, col: indent + 1, entries };
    while (pos < lines.length) {
      skipBlank();
      const l = lines[pos];
      if (!l || l.indent < indent) break;
      if (l.indent > indent) throw new YamlError("Bad indentation of a mapping entry", l.n, l.indent + 1);
      if (l.text === "-" || l.text.startsWith("- ")) {
        if (entries.length && entries[entries.length - 1].value.kind === "scalar") throw new YamlError("A sequence entry can't follow a mapping entry at the same indent", l.n, l.indent + 1);
        break;
      }
      const kv = splitKey(l.text);
      if (!kv) {
        if (entries.length === 0 && lines.slice(pos + 1).every((x) => x.indent < 0 || x.indent < indent)) {
          pos++;
          return inlineValue(l.text, l.n, l.indent + 1, options);
        }
        throw new YamlError(`Expected 'key: value', found '${l.text}'`, l.n, l.indent + 1);
      }
      if (entries.some((e) => e.key === kv.key)) throw new YamlError(`Duplicate key '${kv.key}'`, l.n, l.indent + 1);
      pos++;
      entries.push({ key: kv.key, line: l.n, col: l.indent + 1, value: valueAfter(kv.rest, l.indent, l.n, l.indent + kv.key.length + 3) });
    }
    return node;
  };

  skipBlank();
  if (pos >= lines.length) return null;
  if (lines[pos].indent !== 0) throw new YamlError("The document must start at column 1", lines[pos].n, lines[pos].indent + 1);
  const root = block(0);
  skipBlank();
  if (pos < lines.length) throw new YamlError(`Unexpected content '${lines[pos].text}'`, lines[pos].n, lines[pos].indent + 1);
  return root;
}

/** Plain JavaScript value of a node (for tests and display). */
export function yamlToJs(n: YamlNode | null): unknown {
  if (!n) return null;
  if (n.kind === "scalar") return n.value;
  if (n.kind === "seq") return n.items.map(yamlToJs);
  return Object.fromEntries(n.entries.map((e) => [e.key, yamlToJs(e.value)]));
}
