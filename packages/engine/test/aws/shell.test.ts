import { describe, expect, it } from "vitest";
import { aws } from "../../src";
import { AWS_MENU } from "../../../../apps/web/src/aws/menu";
import { newGuide, newSandbox, parseGuide, parseSandbox, parseTopology } from "../../../../apps/web/src/aws/saves";
import { awsSearch } from "../../../../apps/web/src/aws/search";
import { awsHref, cloudOf, href, parseLastPages, redirectFor, withLastPage } from "../../../../apps/web/src/shared/nav";

describe("the AWS side's shell", () => {
  it("simulates London and its three Availability Zones", () => {
    expect(aws.REGION).toEqual({ code: "eu-west-2", name: "Europe (London)" });
    expect(aws.AVAILABILITY_ZONES).toEqual(["eu-west-2a", "eu-west-2b", "eu-west-2c"]);
  });

  it("knows which cloud an address belongs to", () => {
    expect(awsHref()).toBe("#/aws");
    expect(awsHref("vpcs", "vpc-a")).toBe("#/aws/vpcs/vpc-a");
    for (const h of ["#/aws", "#/aws/", "#/aws/vpcs"]) expect(cloudOf(h), h).toBe("aws");
    for (const h of ["", "#/", "#/azure", "#/labs", "#/vnets/aws", "#/azure/aws", "#/awsome"]) expect(cloudOf(h), h).toBe("azure");
  });

  it("menu links are AWS addresses that need no redirect, each once", () => {
    const links = AWS_MENU.flatMap((g) => g.links);
    for (const l of links) { expect(cloudOf(l.to), l.label).toBe("aws"); expect(redirectFor(l.to), l.label).toBeNull(); }
    expect(new Set(links.map((l) => l.key)).size).toBe(links.length);
  });

  it("search finds pages by name", () => {
    expect(awsSearch("home").map((h) => h.to)).toEqual(["#/aws"]);
    expect(awsSearch(" HOME ")).toHaveLength(1);
    expect(awsSearch("nothing like this")).toEqual([]);
  });
});

describe("the switch's last pages", () => {
  const home = { azure: href(), aws: awsHref() };

  it("keeps the last page of each cloud apart", () => {
    let last = withLastPage(home, "azure", "#/azure/vnets/vnet-a/peerings");
    last = withLastPage(last, "aws", "#/aws/vpcs");
    expect(last).toEqual({ azure: "#/azure/vnets/vnet-a/peerings", aws: "#/aws/vpcs" });
    expect(withLastPage(last, "azure", "#/labs").azure).toBe("#/labs");
    expect(parseLastPages(JSON.stringify(last))).toEqual(last);
  });

  it("skips old addresses and the welcome page", () => {
    for (const h of ["", "#/", "#/vnets/vnet-a", "#/welcome"]) expect(withLastPage(home, "azure", h), h).toBe(home);
  });

  it("falls back to each cloud's home when the save is damaged or not an address", () => {
    for (const raw of [null, "", "{", "null", "3", "[]", '{"azure":3}', '{"azure":"#/aws","aws":"#/azure"}', '{"azure":"javascript:alert(1)","aws":"https://example.com/#/aws"}']) expect(parseLastPages(raw), String(raw)).toEqual(home);
  });
});

describe("AWS saves", () => {
  it("start empty, in the sandbox, with no lab network", () => {
    expect(parseTopology(null)).toBeNull();
    expect(parseGuide(null)).toEqual(newGuide());
    expect(parseSandbox(null)).toEqual(newSandbox());
    expect(newGuide().mode).toBe("sandbox");
  });

  it("survive a round trip, keeping what this version doesn't know", () => {
    const sandbox = { ...newSandbox(), visited: ["vpcs"], topology: { ...aws.emptyTopology(), later: [1] } };
    expect(parseSandbox(JSON.stringify(sandbox))).toEqual(sandbox);
    expect(parseTopology('{"later":[1]}')).toEqual({ region: "eu-west-2", later: [1], vpcs: [], subnets: [], routeTables: [], securityGroups: [], networkAcls: [], prefixLists: [], dhcpOptions: [], hostedZones: [], internetGateways: [], natGateways: [], peeringConnections: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayVpnAttachments: [], transitGatewayDxAttachments: [], transitGatewayRouteTables: [], resourceShares: [], customerGateways: [], vpnGateways: [], vpnConnections: [], dxConnections: [], virtualInterfaces: [], dxGateways: [], instances: [], elasticIps: [], vpcEndpoints: [], buckets: [], resolverEndpoints: [], resolverRules: [], loadBalancers: [], targetGroups: [], webAcls: [], ipSets: [], distributions: [], networkFirewalls: [], firewallPolicies: [], firewallRuleGroups: [], iamUsers: [], iamPolicies: [], iamRoles: [], stacks: [], repositories: [], pipelines: [] });
    // A save from before there were VPCs (step 0.4) loads as an empty network.
    expect(parseSandbox('{"topology":{"region":"eu-west-2"},"startId":"empty","visited":["vpcs"]}')).toEqual({ ...newSandbox(), visited: ["vpcs"] });
  });

  it("ignore damage", () => {
    for (const raw of ["", "{", "null", "[]", "7", '"x"']) {
      expect(parseSandbox(raw), raw).toEqual(newSandbox());
      expect(parseGuide(raw), raw).toEqual(newGuide());
      expect(parseTopology(raw), raw).toBeNull();
    }
  });
});
