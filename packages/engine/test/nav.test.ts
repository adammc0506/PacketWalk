import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LABS } from "../../../apps/web/src/azure/labs";
import { AZURE_MENU } from "../../../apps/web/src/azure/menu";
import { href, redirectFor, routeOf, sharedHref } from "../../../apps/web/src/shared/nav";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../../scripts/fixtures/${name}`, import.meta.url), "utf8"));

describe("addresses", () => {
  it("puts Azure pages under #/azure and shared pages at the top", () => {
    expect(href()).toBe("#/azure");
    expect(href("vnets", "vnet-hub", "subnets")).toBe("#/azure/vnets/vnet-hub/subnets");
    expect(sharedHref("labs")).toBe("#/labs");
  });

  it("gives pages the same route with and without the prefix", () => {
    for (const [hash, route] of [
      ["", []], ["#", []], ["#/", []], ["#/azure", []], ["#/azure/", []],
      ["#/vnets/vnet-hub/subnets", ["vnets", "vnet-hub", "subnets"]],
      ["#/azure/vnets/vnet-hub/subnets", ["vnets", "vnet-hub", "subnets"]],
      ["#/labs", ["labs"]],
      ["#/azure/resourcegroup/sub%2Frg/iam", ["resourcegroup", "sub%2Frg", "iam"]],
      // Only the first part is the prefix: a resource may be called azure.
      ["#/azure/vnets/azure", ["vnets", "azure"]], ["#/vnets/azure", ["vnets", "azure"]],
    ] as [string, string[]][]) expect(routeOf(hash), hash).toEqual(route);
  });

  it("redirects every old address, keeping the tab and encoded ids", () => {
    for (const [old, now] of [
      ["", "#/azure"], ["#/", "#/azure"],
      ["#/vnets", "#/azure/vnets"],
      ["#/vnets/vnet-hub/subnets", "#/azure/vnets/vnet-hub/subnets"],
      ["#/resourcegroup/sub%2Frg-a/iam", "#/azure/resourcegroup/sub%2Frg-a/iam"],
      ["#/devops/repos/modules%2Fhub.bicep", "#/azure/devops/repos/modules%2Fhub.bicep"],
      ["#/subscription/iam", "#/azure/subscription/iam"],
      ["#/azure/labs", "#/labs"], ["#/azure/welcome", "#/welcome"],
    ]) expect(redirectFor(old), old).toBe(now);
  });

  it("leaves right addresses alone, so a redirect never loops", () => {
    for (const h of ["#/azure", "#/azure/", "#/azure/vnets/vnet-hub", "#/labs", "#/welcome", "#/aws", "#/aws/vpcs"]) expect(redirectFor(h), h).toBeNull();
    const { menu } = fixture("expected.json") as { menu: { address: string }[] };
    for (const { address } of menu) {
      const to = redirectFor(address) ?? address;
      expect(redirectFor(to), address).toBeNull();
      expect(routeOf(to), address).toEqual(routeOf(address));
    }
  });

  it("menu and lab step links need no redirect", () => {
    for (const l of AZURE_MENU.flatMap((g) => g.links)) expect(redirectFor(l.to), l.label).toBeNull();
    for (const lab of LABS) for (const s of lab.steps) expect(redirectFor(s.link), `${lab.id}/${s.id}`).toBeNull();
  });

  it("a page a lab wants opened leaves the same mark as before the prefix", () => {
    // The mark is the route joined with "/" (markVisited in main.tsx); saves from 2026-12-24 hold them without a prefix.
    const step = LABS.flatMap((l) => l.steps).find((s) => s.link.endsWith("dnszones/pdz-blob/links"))!;
    expect(routeOf(step.link).join("/")).toBe("dnszones/pdz-blob/links");
    const saved = Object.values(fixture("save-lab-half-done.json") as Record<string, string>).flatMap((v) => { try { return (JSON.parse(v).visited ?? []) as string[]; } catch { return []; } });
    expect(saved).toContain("vnets/vnet-a/peerings");
    expect(saved.some((v) => v.startsWith("azure"))).toBe(false);
  });
});
