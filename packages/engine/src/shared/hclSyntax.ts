// The whole expression syntax of Terraform's language as a tree, for a reader that works expressions out. (hcl.ts keeps operators, conditionals and `for` as text: enough for Azure's import, which this doesn't touch.)
// Pages, under https://developer.hashicorp.com/terraform/language/: expressions/strings (escapes, heredocs, interpolation), expressions/operators (which one goes first), expressions/for, expressions/splat, expressions/types (keys), expressions/conditionals.

export class HclError extends Error { constructor(message: string, public line: number) { super(message); } }

export type Expr = { line: number } & (
  | { k: "value"; v: string | number | boolean | null }
  /** Text with values in it. */
  | { k: "template"; parts: (string | Expr)[] }
  | { k: "list"; items: Expr[] }
  | { k: "object"; entries: { key: Expr; value: Expr }[] }
  | { k: "name"; name: string }
  | { k: "attr"; of: Expr; name: string }
  | { k: "index"; of: Expr; at: Expr }
  /** `each` is what's done with each element, which is called ITEM there. */
  | { k: "splat"; of: Expr; each: Expr }
  | { k: "call"; fn: string; args: Expr[]; /** The last one is a list of arguments: `...` */ spread: boolean }
  | { k: "unary"; op: "!" | "-"; of: Expr }
  | { k: "binary"; op: string; a: Expr; b: Expr }
  | { k: "if"; test: Expr; yes: Expr; no: Expr }
  | { k: "for"; names: string[]; over: Expr; key?: Expr; value: Expr; test?: Expr; group: boolean }
  /** Part of the language, but not read here. */
  | { k: "unknown"; what: string });
export const ITEM = "(item)";

export interface HclAttribute { name: string; line: number; value: Expr }
export interface HclBlockNode { type: string; labels: string[]; line: number; body: HclContent }
export interface HclContent { attributes: HclAttribute[]; blocks: HclBlockNode[] }

/** "Without parentheses, higher levels will be evaluated first" (expressions/operators). */
const LEVELS = [["||"], ["&&"], ["==", "!="], [">=", "<=", ">", "<"], ["+", "-"], ["*", "/", "%"]];
const WORD = /[A-Za-z_][\w-]*/y;

export function parseConfiguration(source: string): HclContent {
  return new Reader(source.replace(/\r\n?/g, "\n"), 1).file();
}

class Reader {
  private at = 0;
  /** Where each new line is. */
  private ends: number[];
  constructor(private text: string, private first: number) { this.ends = [...text.matchAll(/\n/g)].map((m) => m.index); }

  private get line(): number { let low = 0, high = this.ends.length; while (low < high) { const mid = (low + high) >> 1; if (this.ends[mid] < this.at) low = mid + 1; else high = mid; } return this.first + low; }
  private fail(message: string, line = this.line): never { throw new HclError(message, line); }
  private sees = (s: string): boolean => this.text.startsWith(s, this.at);
  private take(s: string): boolean { if (!this.sees(s)) return false; this.at += s.length; return true; }
  private get next(): string { const c = this.text[this.at]; return c === undefined ? "the end" : c === "\n" ? "the end of the line" : `"${c}"`; }
  private word(): string | undefined { WORD.lastIndex = this.at; const m = WORD.exec(this.text); if (m) this.at += m[0].length; return m?.[0]; }

  /** Over spaces and comments. `lines`: over new lines too. */
  private skip(lines: boolean): void {
    for (;;) {
      const c = this.text[this.at];
      if (c === " " || c === "\t" || (lines && c === "\n")) this.at++;
      else if (c === "#" || this.sees("//")) { const end = this.text.indexOf("\n", this.at); this.at = end < 0 ? this.text.length : end; }
      else if (this.sees("/*")) { const end = this.text.indexOf("*/", this.at + 2); if (end < 0) this.fail("This comment has no end: */ is missing."); this.at = end + 2; }
      else return;
    }
  }

  file(): HclContent {
    const all = this.content();
    if (this.at < this.text.length) this.fail(`There's a ${this.next} here that nothing opened.`);
    return all;
  }

  /** Arguments and blocks, up to a closing brace or the end. */
  private content(): HclContent {
    const attributes: HclAttribute[] = [], blocks: HclBlockNode[] = [];
    for (this.skip(true); this.at < this.text.length && !this.sees("}"); this.skip(true)) {
      const line = this.line, name = this.word();
      if (!name) this.fail(`Expected the name of an argument or a block, and found ${this.next}.`);
      this.skip(false);
      if (this.sees("=") && !this.sees("==")) {
        this.at++;
        this.skip(false);
        if (attributes.some((a) => a.name === name)) this.fail(`The argument ${name} is there twice.`, line);
        attributes.push({ name, line, value: this.expression(false) });
      } else {
        const labels: string[] = [];
        for (this.skip(false); !this.sees("{"); this.skip(false)) {
          const label = this.sees('"') ? this.quoted() : undefined, plain = label ? undefined : this.word();
          if (label && label.k !== "value") this.fail(`The name of a block is plain text.`, line);
          if (!label && !plain) this.fail(`Expected = or { after ${[name, ...labels].join(" ")}, and found ${this.next}.`);
          labels.push(plain ?? String((label as { v: string }).v));
        }
        this.at++;
        const body = this.content();
        if (!this.take("}")) this.fail(`The block ${[name, ...labels].join(" ")} isn't closed: } is missing.`, line);
        blocks.push({ type: name, labels, line, body });
      }
      this.skip(false);
      if (this.at < this.text.length && !this.sees("\n") && !this.sees("}")) this.fail(`Expected a new line after ${name}, and found ${this.next}.`);
    }
    return { attributes, blocks };
  }

  /** `lines`: inside parentheses or square brackets, where a new line is just space. */
  private expression(lines: boolean): Expr {
    const line = this.line, test = this.binary(0, lines);
    this.skip(lines);
    if (!this.take("?")) return test;
    this.skip(lines);
    const yes = this.expression(lines);
    this.skip(lines);
    if (!this.take(":")) this.fail(`Expected : and a second value after ?, and found ${this.next}.`);
    this.skip(lines);
    return { k: "if", test, yes, no: this.expression(lines), line };
  }

  private binary(level: number, lines: boolean): Expr {
    if (level === LEVELS.length) return this.unary(lines);
    let a = this.binary(level + 1, lines);
    for (;;) {
      this.skip(lines);
      const op = LEVELS[level].find((x) => this.sees(x));
      if (!op) return a;
      const line = this.line;
      this.at += op.length;
      this.skip(lines);
      a = { k: "binary", op, a, b: this.binary(level + 1, lines), line };
    }
  }

  private unary(lines: boolean): Expr {
    const line = this.line, op = this.sees("!") ? "!" : this.sees("-") ? "-" : undefined;
    if (!op) return this.after(this.primary(), lines);
    this.at++;
    this.skip(lines);
    return { k: "unary", op, of: this.unary(lines), line };
  }

  private primary(): Expr {
    const line = this.line, digits = /\d+(\.\d+)?([eE][+-]?\d+)?/y;
    if (this.sees('"')) return this.quoted();
    if (this.sees("<<")) return this.heredoc();
    digits.lastIndex = this.at;
    const number = digits.exec(this.text)?.[0];
    if (number) { this.at += number.length; return { k: "value", v: Number(number), line }; }
    if (this.take("(")) { this.skip(true); const inner = this.expression(true); this.close(")", line); return inner; }
    if (this.take("[")) return this.loop("]", line) ?? this.list(line);
    if (this.take("{")) return this.loop("}", line) ?? this.object(line);
    let name = this.word();
    if (!name) this.fail(`Expected a value, and found ${this.next}.`);
    while (this.take("::")) name += `::${this.word() ?? ""}`;
    if (this.take("(")) {
      const args: Expr[] = [];
      let spread = false;
      for (this.skip(true); !this.sees(")"); this.skip(true)) {
        args.push(this.expression(true));
        this.skip(true);
        if (this.take("...")) { spread = true; break; }
        if (!this.take(",")) break;
      }
      this.close(")", line);
      return { k: "call", fn: name, args, spread, line };
    }
    if (name === "true" || name === "false") return { k: "value", v: name === "true", line };
    if (name === "null") return { k: "value", v: null, line };
    return { k: "name", name, line };
  }

  private close(mark: string, opened: number): void {
    this.skip(true);
    if (!this.take(mark)) this.fail(this.at < this.text.length ? `Expected ${mark}, and found ${this.next}.` : `What starts here isn't closed: ${mark} is missing.`, this.at < this.text.length ? this.line : opened);
  }

  private list(line: number): Expr {
    const items: Expr[] = [];
    for (this.skip(true); !this.sees("]"); this.skip(true)) { items.push(this.expression(true)); this.skip(true); if (!this.take(",")) break; }
    this.close("]", line);
    return { k: "list", items, line };
  }

  /** "Keys must be strings. Unquoted keys are allowed only if they are valid identifiers", and others go in parentheses (expressions/types). */
  private object(line: number): Expr {
    const entries: { key: Expr; value: Expr }[] = [];
    for (this.skip(true); !this.sees("}"); this.skip(true)) {
      const from = this.at, at = this.line, plain = this.word();
      this.skip(false);
      let key: Expr | undefined = plain !== undefined && (this.sees("=") || this.sees(":")) && !this.sees("==") ? { k: "value", v: plain, line: at } : undefined;
      if (!key) { this.at = from; key = this.expression(false); this.skip(false); }
      if (!this.take("=") && !this.take(":")) this.fail(`Expected = after a key, and found ${this.next}.`);
      this.skip(false);
      entries.push({ key, value: this.expression(false) });
      this.skip(false);
      if (!this.take(",") && !this.sees("\n") && !this.sees("}")) this.fail(`Expected a new line, a comma or }, and found ${this.next}.`);
    }
    this.close("}", line);
    return { k: "object", entries, line };
  }

  /** `for`, in the brackets that are open already. */
  private loop(end: "]" | "}", line: number): Expr | undefined {
    const from = this.at;
    this.skip(true);
    if (this.word() !== "for" || !/\s/.test(this.text[this.at] ?? "")) { this.at = from; return undefined; }
    this.skip(true);
    const names = [this.word() ?? ""];
    this.skip(true);
    if (this.take(",")) { this.skip(true); names.push(this.word() ?? ""); this.skip(true); }
    if (this.word() !== "in" || names.includes("")) this.fail("A for expression starts like this: for x in list : ...");
    this.skip(true);
    const over = this.expression(true);
    this.skip(true);
    if (!this.take(":")) this.fail(`Expected : in the for expression, and found ${this.next}.`);
    this.skip(true);
    let key: Expr | undefined, value = this.expression(true), group = false, test: Expr | undefined;
    this.skip(true);
    if (end === "}") {
      if (!this.take("=>")) this.fail("A for expression in braces needs a key and a value: key => value.");
      this.skip(true);
      key = value;
      value = this.expression(true);
      this.skip(true);
      group = this.take("...");
      this.skip(true);
    }
    const back = this.at;
    if (this.word() === "if") { this.skip(true); test = this.expression(true); } else this.at = back;
    this.close(end, line);
    return { k: "for", names, over, key, value, test, group, line };
  }

  /** What follows a value: .name, [index], [*]. `only`: names alone, for the older splat. */
  private after(of: Expr, lines: boolean, only = false): Expr {
    for (;;) {
      const from = this.at;
      if (lines) this.skip(true);
      const line = this.line;
      if (this.sees(".") && !this.sees("..")) {
        this.at++;
        // "The legacy "attribute-only" splat expressions": [for o in var.list : o.interfaces][0] (expressions/splat).
        if (this.take("*")) { of = { k: "splat", of, each: this.after({ k: "name", name: ITEM, line }, lines, true), line }; continue; }
        const number = /\d+/y;
        number.lastIndex = this.at;
        const index = number.exec(this.text)?.[0];
        if (index) { this.at += index.length; of = { k: "index", of, at: { k: "value", v: Number(index), line }, line }; continue; }
        const name = this.word();
        if (!name) this.fail(`Expected a name after the dot, and found ${this.next}.`);
        of = { k: "attr", of, name, line };
        continue;
      }
      // A bracket on another line isn't about this value.
      if (only || !this.sees("[") || this.text.slice(from, this.at).includes("\n")) { this.at = from; return of; }
      this.at++;
      this.skip(true);
      if (this.take("*")) { this.close("]", line); of = { k: "splat", of, each: this.after({ k: "name", name: ITEM, line }, lines), line }; continue; }
      const at = this.expression(true);
      this.close("]", line);
      of = { k: "index", of, at, line };
    }
  }

  private quoted(): Expr {
    const line = this.line;
    this.at++;
    return this.template(line, true);
  }

  /** Text up to the closing quote, or for a heredoc up to the end. */
  private template(line: number, quotes: boolean): Expr {
    const parts: (string | Expr)[] = [];
    let plain = "", trim = false;
    const flush = () => { if (trim) plain = plain.replace(/^\s+/, ""); if (plain) parts.push(plain); plain = ""; };
    for (;;) {
      const c = this.text[this.at];
      if (c === undefined || (quotes && c === "\n")) { if (quotes) this.fail("This text isn't closed: a \" is missing.", line); break; }
      if (quotes && c === '"') { this.at++; break; }
      // "$${" and "%%{": "Literal ${, without beginning an interpolation sequence".
      if (this.sees("$${") || this.sees("%%{")) { plain += `${c}{`; this.at += 3; continue; }
      if (this.sees("${") || this.sees("%{")) {
        const from = this.line;
        this.at += 2;
        if (this.take("~")) plain = plain.replace(/\s+$/, "");
        flush();
        if (c === "%") {
          for (let depth = 1; depth; this.at++) { const x = this.text[this.at]; if (x === undefined) this.fail("%{ isn't closed.", from); if (x === "{") depth++; if (x === "}") depth--; }
          parts.push({ k: "unknown", what: "a directive in a text (%{ ... })", line: from });
          trim = false;
          continue;
        }
        this.skip(true);
        parts.push(this.expression(true));
        this.skip(true);
        trim = this.take("~");
        this.close("}", from);
        continue;
      }
      // "Backslash sequences are not interpreted as escapes in a heredoc string expression."
      if (quotes && c === "\\") {
        const e = this.text[this.at + 1], one = ({ n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" } as Record<string, string>)[e], code = /^(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/.exec(this.text.slice(this.at + 1, this.at + 10));
        if (one === undefined && !code) this.fail(`\\${e} isn't an escape sequence. For a backslash, write \\\\.`);
        plain += one ?? String.fromCodePoint(parseInt(code![1] ?? code![2], 16));
        this.at += one !== undefined ? 2 : 1 + code![0].length;
        continue;
      }
      plain += c;
      this.at++;
    }
    flush();
    // A text that is only one value is that value, whatever its type.
    if (parts.length === 1 && typeof parts[0] !== "string") return parts[0];
    return parts.length <= 1 ? { k: "value", v: (parts[0] as string | undefined) ?? "", line } : { k: "template", parts, line };
  }

  private heredoc(): Expr {
    const line = this.line, m = /<<(-?)([A-Za-z_][\w-]*)[ \t]*\n/y;
    m.lastIndex = this.at;
    const start = m.exec(this.text);
    if (!start) this.fail("A heredoc starts with << and a word, at the end of the line.");
    const from = this.at + start[0].length, lines = this.text.slice(from).split("\n"), end = lines.findIndex((l) => l.trim() === start[2]);
    if (end < 0) this.fail(`This heredoc has no end: a line with only ${start[2]} is missing.`, line);
    let body = lines.slice(0, end);
    this.at = from + body.reduce((n, l) => n + l.length + 1, 0) + lines[end].length;
    // <<- "finds the line with the fewest leading spaces and removes that many from every line".
    if (start[1]) { const indent = Math.min(...body.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length)); body = body.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)); }
    return new Reader(body.map((l) => `${l}\n`).join(""), line + 1).template(line, false);
  }
}
