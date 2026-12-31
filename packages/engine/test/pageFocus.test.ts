import { describe, expect, it } from "vitest";
import { pageOf } from "../../../apps/web/src/shared/pageFocus";

describe("which page an address is about", () => {
  it("counts a resource's tabs as one page", () => {
    expect(pageOf("#/aws/vpcs/vpc-1/tags")).toBe(pageOf("#/aws/vpcs/vpc-1/subnets"));
    expect(pageOf("#/azure/vnets/vnet-a")).toBe(pageOf("#/azure/vnets/vnet-a/peerings"));
  });
  it("tells resources, lists, homes, clouds and shared pages apart", () => {
    const pages = ["#/aws", "#/azure", "#/aws/vpcs", "#/aws/vpcs/vpc-1", "#/aws/vpcs/vpc-2", "#/labs", "#/compare"].map(pageOf);
    expect(new Set(pages).size).toBe(pages.length);
  });
});
