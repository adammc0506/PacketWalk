import { describe, expect, it } from "vitest";
import { AWS_MENU } from "../../../apps/web/src/aws/menu";
import { awsSearch } from "../../../apps/web/src/aws/search";
import { AZURE_MENU } from "../../../apps/web/src/azure/menu";
import { compareHref, CROSS_ROWS, CROSSWALK, isBuilt, pageHref, rowsFor, stateOf, type CrossRow } from "../../../apps/web/src/shared/crosswalk";
import { AWS_LAB_GROUPS, LAB_GROUPS, nextLab, pairedLab, type LabGroup } from "../../../apps/web/src/shared/labCatalogue";
import { frameOf, isShared, parseCloud, parseLastPages, redirectFor, routeOf, sharedHref, withLastPage } from "../../../apps/web/src/shared/nav";

const keys = (menu: typeof AZURE_MENU) => menu.flatMap((g) => g.links.map((l) => l.key));

describe("the Azure and AWS crosswalk", () => {
  it("only links to pages that exist, at their address in the menu", () => {
    const links = [...AZURE_MENU, ...AWS_MENU].flatMap((g) => g.links.map((l) => l.to));
    for (const r of CROSS_ROWS) for (const c of ["azure", "aws"] as const) {
      const to = pageHref(r, c);
      if (to) { expect(links, `${r.id} ${c}`).toContain(to); expect(redirectFor(to), to).toBeNull(); }
    }
    for (const r of CROSS_ROWS) if (r.azure.page) expect(keys(AZURE_MENU), r.id).toContain(r.azure.page);
  });

  it("marks an AWS page built exactly when the AWS menu has it", () => {
    for (const r of CROSS_ROWS) expect(isBuilt(r, "aws"), r.id).toBe(!!r.aws.page && keys(AWS_MENU).includes(r.aws.page));
  });

  it("has a row for every kind of Azure page", () => {
    // Pages about PacketWalk itself or this network as a whole have no equivalent to name.
    const own = ["", "labs", "landingzones", "topology", "all"];
    for (const k of keys(AZURE_MENU).filter((x) => !own.includes(x))) expect(rowsFor("azure", k).length, k).toBeGreaterThan(0);
  });

  it("gives each row its own id, a difference and vendor sources", () => {
    expect(new Set(CROSS_ROWS.map((r) => r.id)).size).toBe(CROSS_ROWS.length);
    expect(new Set(CROSSWALK.map((t) => t.id)).size).toBe(CROSSWALK.length);
    for (const r of CROSS_ROWS) {
      expect(r.difference.length, r.id).toBeGreaterThan(40);
      expect(r.sources.length, r.id).toBeGreaterThan(0);
      for (const s of r.sources) expect(s, r.id).toMatch(/^https:\/\/(learn\.microsoft\.com\/en-us\/azure|docs\.aws\.amazon\.com)\/\S+$/);
      expect(routeOf(compareHref(r))).toEqual(["compare", r.id]);
    }
  });

  it("says coming, or nothing planned, when there's no page", () => {
    const row: CrossRow = { id: "x", azure: { name: "A" }, aws: { name: "B", page: "b" }, difference: "", sources: [] };
    expect([stateOf(row, "azure"), stateOf(row, "aws")]).toEqual(["none", "coming"]);
    expect(pageHref(row, "aws")).toBeUndefined();
    const built = { ...row, aws: { ...row.aws, built: true } };
    expect(stateOf(built, "aws")).toBe("built");
    expect(pageHref(built, "aws")).toBe("#/aws/b");
  });
});

describe("shared pages", () => {
  it("have addresses of their own, and old ones under azure/ are corrected", () => {
    expect(sharedHref("compare", "vpc")).toBe("#/compare/vpc");
    expect(redirectFor("#/compare/vpc")).toBeNull();
    expect(redirectFor("#/azure/compare/vpc")).toBe("#/compare/vpc");
    for (const h of ["#/labs", "#/compare", "#/compare/vpc", "#/welcome"]) expect(isShared(h), h).toBe(true);
    for (const h of ["", "#/azure", "#/aws/labs", "#/azure/vnets/labs", "#/vnets"]) expect(isShared(h), h).toBe(false);
  });

  it("appear in the frame of the cloud last used; other pages in their own", () => {
    for (const last of ["azure", "aws"] as const) {
      expect(frameOf("#/labs", last)).toBe(last);
      expect(frameOf("#/compare/vpc", last)).toBe(last);
      expect(frameOf("#/aws", last)).toBe("aws");
      for (const h of ["#/azure/vnets", "#/vnets", ""]) expect(frameOf(h, last), h).toBe("azure");
    }
    expect(["aws", "azure", null, "", "gcp"].map(parseCloud)).toEqual(["aws", "azure", "azure", "azure", "azure"]);
  });

  it("can be the last page of either cloud", () => {
    const home = parseLastPages(null);
    const last = withLastPage(home, "aws", "#/compare/vpc");
    expect(last).toEqual({ azure: "#/azure", aws: "#/compare/vpc" });
    expect(parseLastPages(JSON.stringify(last))).toEqual(last);
    expect(withLastPage(home, "aws", "#/welcome")).toBe(home);
    expect(withLastPage(home, "aws", "#/azure/vnets")).toBe(home);
  });

  it("are found by the AWS search", () => {
    expect(awsSearch("compare").map((h) => h.to)).toEqual(["#/compare"]);
    expect(awsSearch("labs").map((h) => h.to)).toEqual(["#/labs"]);
  });
});

describe("paired labs", () => {
  const group = (labs: LabGroup["labs"]): LabGroup[] => [{ id: "g", title: "G", icon: "i", blurb: "", labs }];
  const azure = group([{ id: "peer-two-vnets", level: "Starter", skill: "" }, { id: "alone", level: "Starter", skill: "" }]);
  const aws = group([{ id: "peer-two-vpcs", level: "Starter", skill: "", pair: "peer-two-vnets" }, { id: "only-aws", level: "Starter", skill: "" }, { id: "lost", level: "Starter", skill: "", pair: "gone" }]);

  it("link both ways, and only to labs that exist", () => {
    expect(pairedLab("peer-two-vnets", azure, aws)).toEqual({ cloud: "aws", id: "peer-two-vpcs" });
    expect(pairedLab("peer-two-vpcs", azure, aws)).toEqual({ cloud: "azure", id: "peer-two-vnets" });
    for (const id of ["alone", "only-aws", "lost"]) expect(pairedLab(id, azure, aws), id).toBeUndefined();
  });

  it("in the real catalogue: unique ids, and every pair exists", () => {
    const ids = [...LAB_GROUPS, ...AWS_LAB_GROUPS].flatMap((g) => g.labs.map((l) => l.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const l of AWS_LAB_GROUPS.flatMap((g) => g.labs)) if (l.pair) expect(pairedLab(l.id), l.id).toBeDefined();
  });

  it("next lab keeps to the order it's given", () => {
    expect(nextLab("a", ["a"], ["a", "b"])).toBe("b");
    expect(nextLab("b", ["b"], ["a", "b"])).toBe("a");
    expect(nextLab("a", ["a", "b"], ["a", "b"])).toBeUndefined();
  });
});
