// The shape of a landing zone page's facts, and how they hang together. No React here, so the engine's tests can use it.
export interface LzNode {
  id: string;
  name: string;
  /** A subscription in Azure, an account in AWS. */
  kind: "root" | "group" | "subscription";
  parent?: string;
  /** Who looks after it. */
  owner: string;
  what: string;
  holds: string[];
  tip?: string;
}
/** Things assigned at one or more scopes, to show inheritance. */
export interface LzAssignment {
  id: string; kind: string; label: string; scopes: string[]; effect: string; why: string;
  /** Below a scope, and not reached all the same. */
  except?: string[];
}
/** "Where does it go?": each answer is a group that holds subscriptions or accounts. */
export interface LzScenario { text: string; answer: string; why: string }
/** The levels, widest first. */
export interface LzLevel { name: string; example: string; what: string; use: string; remember: string }
export interface LzStep { title: string; who: string; text: string }
export interface LzJourney { id: string; label: string; path: string[]; blocked?: boolean; /** Where the cross goes. */ stop?: [number, number]; steps: string[]; lab?: { id: string; label: string } }

export type LzMap = ReturnType<typeof lzMap>;
export function lzMap(nodes: LzNode[], assignments: LzAssignment[], scenarios: LzScenario[]) {
  const node = (id: string) => nodes.find((n) => n.id === id)!;
  /** The node's parents, nearest first. */
  const ancestors = (id: string): string[] => { const out: string[] = []; for (let n = node(id); n.parent; n = node(n.parent)) out.push(n.parent); return out; };
  /** Is `id` the scope, or below it? */
  const reaches = (scope: string, id: string) => scope === id || ancestors(id).includes(scope);
  const applies = (a: LzAssignment, id: string) => !a.except?.includes(id) && a.scopes.some((s) => reaches(s, id));
  return {
    nodes, assignments, scenarios, node, ancestors, reaches, applies, childrenOf: (id: string) => nodes.filter((n) => n.parent === id),
    /** What applies at a node, and where each one is assigned. */
    rulesAt: (id: string) => assignments.filter((a) => applies(a, id)).flatMap((a) => a.scopes.filter((s) => reaches(s, id)).map((s) => ({ assignment: a, from: s }))),
  };
}
