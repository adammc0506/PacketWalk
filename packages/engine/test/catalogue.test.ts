import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LAB_ORDER, nextLab } from "../../../apps/web/src/shared/labCatalogue";
import { lzChildren, lzNode, lzReaches, lzRulesAt, LZ_ASSIGNMENTS, LZ_JOURNEYS, LZ_NODES, LZ_SCENARIOS } from "../../../apps/web/src/azure/landingZoneMap";
import { landingZoneTemplate } from "../../../apps/web/src/azure/templates";

describe("lab catalogue", () => {
  it("lists every lab in labs.ts exactly once", () => {
    // labs.ts imports the React store, so read its ids from the source.
    const src = readFileSync(new URL("../../../apps/web/src/azure/labs.ts", import.meta.url), "utf8");
    const ids = [...src.matchAll(/^export const \w+: Lab = \{\n {2}id: "([^"]+)"/gm)].map((m) => m[1]);
    expect(ids.length).toBe(/LABS: Lab\[\] = \[(.*?)\]/.exec(src)![1].split(",").length);
    expect([...LAB_ORDER].sort()).toEqual(ids.sort());
  });
  it("suggests the next unfinished lab, wrapping round", () => {
    expect(nextLab(LAB_ORDER[0], [LAB_ORDER[0]])).toBe(LAB_ORDER[1]);
    expect(nextLab(LAB_ORDER.at(-1)!, [LAB_ORDER.at(-1)!])).toBe(LAB_ORDER[0]);
    expect(nextLab(LAB_ORDER[0], LAB_ORDER)).toBeUndefined();
  });
});

describe("landing zones explained", () => {
  it("has a sound tree, and scopes, answers and labs that exist", () => {
    for (const n of LZ_NODES) if (n.parent) expect(lzNode(n.parent)).toBeDefined();
    for (const a of LZ_ASSIGNMENTS) for (const s of a.scopes) expect(lzNode(s)).toBeDefined();
    for (const s of LZ_SCENARIOS) expect(lzChildren(s.answer).some((c) => c.kind === "subscription"), s.text).toBe(true);
    for (const j of LZ_JOURNEYS) if (j.lab) expect(LAB_ORDER).toContain(j.lab.id);
  });
  it("inherits downwards only", () => {
    expect(lzReaches("landingzones", "sub-hr-prod")).toBe(true);
    expect(lzReaches("corp", "landingzones")).toBe(false);
    expect(lzRulesAt("sub-shop").map((r) => r.assignment.id)).toEqual(["nsg", "platform-owner"]);
  });
  it("assigns policies where the landing zone starter does", () => {
    const at = (def: RegExp) => landingZoneTemplate().governance!.policyAssignments!.filter((a) => def.test(a.id)).map((a) => a.scope.split("/").pop()).sort();
    const mine = (id: string) => [...LZ_ASSIGNMENTS.find((a) => a.id === id)!.scopes].sort();
    expect(mine("nsg")).toEqual(at(/Subnet-Without-Nsg/));
    expect(mine("hybrid")).toEqual(at(/HybridNetworking/));
    expect(mine("public-ip")).toEqual(at(/Public-IP/));
    expect(mine("sandbox")).toEqual(at(/Sandbox/));
  });
});
