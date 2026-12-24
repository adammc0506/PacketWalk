import { describe, expect, it } from "vitest";
import { outboundMethod, runCommand, validate, type Topology } from "../src/index";
// The web app's real lab templates.
import { natGatewayTemplate, natLab } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const curl = (t: Topology) => runCommand(t, "vm-app01", "curl ifconfig.me");

describe("lab: the app server can't reach the internet", () => {
  it("starts broken: snet-app is private, so curl ifconfig.me fails", () => {
    const t = natLab();
    expect(errors(t)).toEqual([]);
    expect(outboundMethod(t, "snet-app").kind).toBe("none");
    const r = curl(t);
    expect(r.trace?.ok).toBe(false);
  });

  it("a NAT gateway on snet-app gives it the NAT gateway's IP", () => {
    const t = natGatewayTemplate();
    expect(errors(t)).toEqual([]);
    expect(outboundMethod(t, "snet-app").kind).toBe("nat");
    const r = curl(t);
    expect(r.trace?.ok).toBe(true);
    expect(r.trace?.egressIp).toBe("203.0.113.150");
    expect(r.lines.join("\n")).toContain("203.0.113.150");
  });

  it("attaching rt-app sends it through the firewall instead (UDR beats NAT gateway), with a warning", () => {
    const t = natGatewayTemplate();
    t.vnets[1].subnets[0].routeTableId = "rt-app";
    expect(errors(t)).toEqual([]);
    expect(validate(t).some((i) => i.severity === "warning" && /takes precedence over the NAT gateway/.test(i.message))).toBe(true);
    const tr = curl(t).trace!;
    expect(tr.ok).toBe(true);
    expect(tr.hops).toContain("afw-hub");
    expect(tr.egressIp).toBe("203.0.113.20");
  });

  it("a NAT gateway on AzureFirewallSubnet gives the firewall's traffic its IP", () => {
    const t = natGatewayTemplate();
    t.vnets[1].subnets[0].routeTableId = "rt-app";
    t.natGateways!.push({ id: "ng-hub", name: "ng-hub", publicIps: ["203.0.113.151"] });
    t.vnets[0].subnets[0].natGatewayId = "ng-hub";
    expect(errors(t)).toEqual([]);
    const tr = curl(t).trace!;
    expect(tr.ok).toBe(true);
    expect(tr.hops).toContain("afw-hub");
    expect(tr.egressIp).toBe("203.0.113.151");
  });

  it("a NAT gateway can't serve both VNets", () => {
    const t = natGatewayTemplate();
    t.vnets[0].subnets[0].natGatewayId = "ng-app";
    expect(errors(t).join("\n")).toMatch(/can't span virtual networks/);
  });
});
