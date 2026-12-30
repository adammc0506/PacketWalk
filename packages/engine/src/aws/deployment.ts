// Making what a template or configuration describes, whatever its format: in the order of what needs what, each with the action that makes it in the console. For CloudFormation see cloudformationImport.ts, for Terraform terraformImport.ts.
import { ACCOUNT_ID, inAccount } from "./accounts";
import { newUuid } from "./common";
import { startNew } from "./codePipeline";
import type { Result } from "./errors";
import { LeftOut, TemplateError, type Properties } from "./properties";
import { emptyTopology, type AwsTopology, type Resource } from "./topology";
import { setTags, validate } from "./vpc";

export interface ImportIssue { /** Which file: absent for main.yaml. */ file?: string; line: number; message: string }
export interface ImportResult { topology: AwsTopology; errors: ImportIssue[]; /** What was left out, filled in or can't be known from a template. */ notes: string[] }

/** AWS said no. */
export class Refused extends Error {}
/** It needs something that failed for a reason of its own, which is told there. */
export class Waiting extends Error {}

export type Json = string | number | boolean | Json[] | { [key: string]: Json };
/** A resource that was made: what `Ref` gives, and its attributes. `id`: its id here. */
export interface Made { ref: string; id?: string; attributes?: Record<string, () => Json | undefined> }

export class Stack {
  t = emptyTopology();
  /** `where`: what the notes call the text that was given. `named`: the name in a property, or the one that the format makes up when there is none, at most so long. */
  constructor(public where: string, public named: (p: Properties, key: string, r: Named, most?: number) => string) {}
  notes = new Set<string>();
  /** Whose resources they are. */
  account = ACCOUNT_ID;
  /** It's a stack in a network that's there already, and not a network of its own. */
  live = false;
  /** Something is made on the side, to compare it: that's no request to AWS, so nobody needs permission for it. */
  aside = false;
  /** What has to wait until everything is there. */
  last: (() => void)[] = [];
  /** What an ARN stands for here. */
  byArn = new Map<string, string>();
  /** Origin access controls, by id. */
  controls = new Set<string>();
  /** Turns ids into the names of the template. */
  naming: ((message: string) => string)[] = [];

  /** Do something, and give the new thing's id. */
  act(action: (t: AwsTopology) => Result): string {
    const r = action(this.t);
    if (r.error) throw new Refused(`${r.error.code}: ${r.error.message}`);
    this.t = r.topology;
    return r.id ?? "";
  }
  tag(id: string, p: Properties, key = "Tags"): void {
    const tags = p.tags(key);
    if (tags.length) this.act((t) => setTags(t, id, tags));
  }
  /** An id from an ARN, or what was given. */
  id = (value: string): string => this.byArn.get(value) ?? (this.account === ACCOUNT_ID ? undefined : this.byArn.get(value.replace(`:${this.account}:`, `:${ACCOUNT_ID}:`))) ?? value;
  /** `byArn` and the handlers write the first account's number. */
  here = (value: string): string => (value === ACCOUNT_ID ? this.account : inAccount(value, this.account));
  change<K extends keyof AwsTopology>(list: K, id: string, to: (x: AwsTopology[K] extends (infer R)[] ? R : never) => unknown): void {
    this.t = { ...this.t, [list]: (this.t[list] as unknown as Resource[]).map((x) => (x.id === id ? to(x as never) : x)) };
  }
}

export const randomPart = (): string => newUuid().replace(/-/g, "").slice(0, 12);

export interface Named { id: string; line: number }
/** Something to make. `needs`: the ids of what it refers to. `waits`: of what it only says comes first. */
export interface DeployItem extends Named { needs: string[]; waits: string[]; /** It asks for an address of its own. */ picksAddress: boolean; /** What it's called in a note. */ label: string }
export interface Deployment<R extends DeployItem> {
  items: R[];
  /** Make one, and say which properties nobody read. Undefined when it isn't to be made. */
  make(r: R): { made: Made; unread: string[] } | undefined;
  /** Why one that isn't to be made can't be needed either. */
  skipped(r: R): string;
  /** How to say what comes first. */
  advice: string;
}

/** How it went. `order`: what was made, in that order. `refused`: what AWS said no to, and why. */
export interface Outcome<R> { skipped: R[]; order: { item: R; made: Made }[]; refused: Map<string, string>; leftOut: string[] }

/** Makes everything on top of what's in `s`, each thing after what it needs. `settle` gives one that something else asks for. */
export function deployer<R extends DeployItem>(s: Stack, issue: (line: number, message: string, refused?: true) => void, how: () => Deployment<R>): { settle: (id: string) => Made; run: () => Outcome<R> } {
  type State = "made" | "busy" | "failed" | "waiting" | "skipped" | "left out";
  const states = new Map<string, State>(), there = new Map<string, Made>();
  /** Why something waits, until it works. */
  const refusals = new Map<string, string>();
  const order: string[] = [], leftOut: string[] = [];
  const names = new Map<string, string>();
  /** AWS's messages name things by id. Nobody knows those yet, so they get the names in the template. */
  const readable = (message: string) => [...names].reduce((m, [id, name]) => m.replaceAll(id, name), message);
  let byId: Map<string, R> | undefined;
  const all = () => (byId ??= new Map(how().items.map((r) => [r.id, r])));

  function settle(id: string): Made {
    const r = all().get(id)!;
    make(r);
    const m = there.get(id), state = states.get(id);
    if (m) return m;
    if (state === "skipped") throw new TemplateError(how().skipped(r), r.line);
    if (state === "left out") throw new LeftOut(`${id}, which was left out`, r.line);
    throw new Waiting();
  }

  function make(r: R): void {
    const state = states.get(r.id);
    if (state === "busy") { states.set(r.id, "failed"); issue(r.line, `${r.id} and what it depends on form a circle, so none of them can come first.`); return; }
    if (state && state !== "waiting") return;
    states.set(r.id, "busy");
    const stop = (as: State) => { if (states.get(r.id) !== "failed") states.set(r.id, as); };
    let before = s.t;
    try {
      // What it needs comes first, also what it only waits for.
      for (const id of [...r.waits, ...r.needs]) { const x = all().get(id); if (x) make(x); }
      if (states.get(r.id) === "failed") return;
      if (r.waits.some((id) => ["failed", "waiting"].includes(states.get(id) ?? ""))) throw new Waiting();
      before = s.t;
      const done = how().make(r);
      if (!done) { stop("skipped"); return; }
      there.set(r.id, done.made);
      order.push(r.id);
      if (done.made.id) names.set(done.made.id, r.id);
      stop("made");
      if (done.unread.length) s.notes.add(`${r.id} (line ${r.line}): not simulated, so left out: ${done.unread.join(", ")}.`);
    } catch (e) {
      // Nothing of a resource stays when it fails halfway. What it needs is made before `before`.
      s.t = before;
      if (e instanceof LeftOut) { stop("left out"); leftOut.push(`${r.label}. Not here: ${e.message}.`); s.notes.add(`Left out: ${leftOut[leftOut.length - 1]}`); }
      else if (e instanceof TemplateError) { stop("failed"); issue(e.line, `${r.id}: ${e.message}`); }
      else if (e instanceof Refused) { stop("waiting"); refusals.set(r.id, e.message); }
      else if (e instanceof Waiting) stop("waiting");
      else throw e;
    }
  }

  function run() {
    const items = [...all().values()], queue = [...items.filter((r) => r.picksAddress), ...items.filter((r) => !r.picksAddress)];
    for (const r of queue) make(r);
    // What was refused may only have been too early: AWS makes resources side by side, unless the template says what comes first.
    const early = new Set<string>();
    for (let again = true; again;) {
      again = false;
      for (const r of queue) if (states.get(r.id) === "waiting") {
        const refused = refusals.has(r.id);
        refusals.delete(r.id);
        make(r);
        if (states.get(r.id) === "made") { again = true; if (refused) early.add(r.id); }
      }
    }
    if (early.size) s.notes.add(`${[...early].join(", ")}: this needs something in ${s.where} that it doesn't refer to, such as the attachment of a gateway. PacketWalk made that first, but AWS may not: add ${how().advice}.`);
    for (const [id, message] of refusals) issue(all().get(id)!.line, `${id}: ${readable(message)}`, true);
    for (const f of s.last.splice(0)) f();
    // In the order of the template, whatever was made first.
    const at = new Map(items.flatMap((r, i) => { const id = there.get(r.id)?.id; return id ? [[id, i] as const] : []; }));
    // What the template doesn't name, such as a VPC's defaults, keeps its place.
    const inOrder = (list: Resource[]) => { const named = list.filter((x) => at.has(x.id)).sort((a, b) => at.get(a.id)! - at.get(b.id)!); return list.map((x) => (at.has(x.id) ? named.shift()! : x)); };
    s.t = Object.fromEntries(Object.entries(s.t).map(([k, x]) => [k, Array.isArray(x) ? inOrder(x as Resource[]) : (x as unknown)])) as unknown as AwsTopology;
    s.naming.push(readable);
    return { skipped: items.filter((r) => states.get(r.id) === "skipped"), order: order.map((id) => ({ item: all().get(id)!, made: there.get(id)! })), refused: new Map([...refusals].map(([id, m]) => [id, readable(m)])), leftOut };
  }
  return { settle, run };
}

/** What no single resource shows. */
export function finished(s: Stack, errors: ImportIssue[]): ImportResult {
  if (!errors.length) for (const e of validate(s.t)) errors.push({ line: 1, message: s.naming.reduce((m, f) => f(m), `${e.code}: ${e.message}`) });
  errors.sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "") || a.line - b.line);
  return { topology: errors.length ? s.t : startNew(s.t), errors, notes: [...s.notes] };
}
