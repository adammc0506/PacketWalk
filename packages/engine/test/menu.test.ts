import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AZURE_MENU } from "../../../apps/web/src/azure/menu";
import { groupOf, parseOpenGroups, withGroup } from "../../../apps/web/src/shared/menu";

const links = AZURE_MENU.flatMap((g) => g.links);

describe("side menu", () => {
  it("holds every link the flat menu had, once, under the same address (with or without azure/)", () => {
    const { menu } = JSON.parse(readFileSync(new URL("../../../scripts/fixtures/expected.json", import.meta.url), "utf8")) as { menu: { label: string; address: string }[] };
    const before = menu.filter((m) => m.label !== "About PacketWalk"); // stays below the groups
    expect(links.map((l) => `${l.label} ${l.to.replace(/^#\/azure\/?/, "#/")}`).sort()).toEqual(before.map((m) => `${m.label} ${m.address}`).sort());
    expect(new Set(links.map((l) => l.key)).size).toBe(links.length);
  });

  it("has the nine groups in order, each with a different id", () => {
    expect(AZURE_MENU.map((g) => g.label)).toEqual(["Start", "Networking", "Security", "DNS", "Hybrid", "Delivery", "Governance", "Identity", "Code"]);
    expect(new Set(AZURE_MENU.map((g) => g.id)).size).toBe(9);
  });

  it("finds the current page's group", () => {
    expect(groupOf(AZURE_MENU, "")).toBe("start");
    expect(groupOf(AZURE_MENU, "wafpolicies")).toBe("security");
    expect(groupOf(AZURE_MENU, "nosuchpage")).toBeUndefined();
  });

  it("remembers opened groups and ignores a damaged save", () => {
    expect(parseOpenGroups(AZURE_MENU, '["dns","hybrid"]')).toEqual(["dns", "hybrid"]);
    expect(parseOpenGroups(AZURE_MENU, '["dns","gone",3]')).toEqual(["dns"]);
    for (const raw of [null, "", "{", "null", '{"dns":true}', '"dns"']) expect(parseOpenGroups(AZURE_MENU, raw)).toEqual([]);
    expect(withGroup(["dns"], "dns", true)).toEqual(["dns"]);
    expect(withGroup(["dns"], "hybrid", true)).toEqual(["dns", "hybrid"]);
    expect(withGroup(["dns", "hybrid"], "dns", false)).toEqual(["hybrid"]);
  });
});
