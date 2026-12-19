import { describe, expect, it } from "vitest";
import { assignIps, outboundMethod, requiredActions, runCommand, validate, walk, type Topology } from "../src/index";
import { peer } from "./fixtures";

/** One VNet, two private subnets, a NAT gateway on snet-app only; a hub with a firewall peered to it. */
function natNet(): Topology {
  return assignIps({
    vnets: [
      { id: "app", name: "vnet-app", addressSpaces: ["10.10.0.0/16"], subnets: [
        { id: "s-app", name: "snet-app", prefix: "10.10.1.0/24", natGatewayId: "ng" },
        { id: "s-db", name: "snet-db", prefix: "10.10.2.0/24" },
      ] },
      { id: "hub", name: "vnet-hub", addressSpaces: ["10.0.0.0/16"], subnets: [{ id: "afw", name: "AzureFirewallSubnet", prefix: "10.0.1.0/26" }] },
    ],
    peerings: [...peer("app", "hub", { allowForwardedTraffic: true })],
    nsgs: [],
    routeTables: [],
    vms: [
      { id: "web", name: "web01", os: "Linux", subnetId: "s-app" },
      { id: "db", name: "db01", os: "Linux", subnetId: "s-db" },
    ],
    natGateways: [{ id: "ng", name: "ng-app", publicIps: ["203.0.113.150"] }],
    firewalls: [{ id: "fw", name: "afw-hub", subnetId: "afw", publicIp: "203.0.113.10", policyId: "pol" }],
    firewallPolicies: [{ id: "pol", name: "afwp", ruleCollectionGroups: [{ name: "rcg", priority: 100, collections: [
      { kind: "Network", name: "out", priority: 100, action: "Allow", rules: [{ name: "any", protocols: ["Any"], sourceAddresses: ["*"], destinationAddresses: ["*"], destinationPorts: ["*"] }] },
    ] }] }],
  });
}

const web = (t: Topology) => walk(t, { sourceVmId: "web", destinationIp: "192.0.2.250", protocol: "Tcp", port: 443 });

describe("NAT gateway", () => {
  it("SNATs a subnet's internet traffic to its public IP", () => {
    const tr = web(natNet());
    expect(tr.ok).toBe(true);
    expect(tr.egressIp).toBe("203.0.113.150");
    expect(tr.summary).toContain("ng-app");
  });

  it("a private subnet without one has no outbound access", () => {
    const tr = walk(natNet(), { sourceVmId: "db", destinationIp: "192.0.2.250", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(false);
    expect(tr.summary).toContain("NAT gateway");
  });

  it("takes precedence over default outbound access", () => {
    const t = natNet();
    t.vnets[0].subnets[0].defaultOutboundAccess = true;
    expect(web(t).egressIp).toBe("203.0.113.150");
  });

  it("with no public IP, nothing gets out", () => {
    const t = natNet();
    t.natGateways![0].publicIps = [];
    expect(web(t).ok).toBe(false);
    expect(validate(t).some((i) => i.severity === "warning" && i.message.includes("no public IP"))).toBe(true);
  });

  it("a 0.0.0.0/0 UDR to the firewall bypasses it; the firewall's own IP is used", () => {
    const t = natNet();
    t.routeTables.push({ id: "rt", name: "rt-app", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
    t.vnets[0].subnets[0].routeTableId = "rt";
    const tr = web(t);
    expect(tr.ok).toBe(true);
    expect(tr.egressIp).toBe("203.0.113.10");
    expect(tr.hops).toEqual(["fw"]);
    expect(validate(t).some((i) => i.message.includes("takes precedence over the NAT gateway"))).toBe(true);
  });

  it("a UDR with next hop Internet still uses it", () => {
    const t = natNet();
    t.routeTables.push({ id: "rt", name: "rt-app", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "Internet" }] });
    t.vnets[0].subnets[0].routeTableId = "rt";
    expect(web(t).egressIp).toBe("203.0.113.150");
  });

  it("on AzureFirewallSubnet the firewall leaves from the NAT gateway's IP", () => {
    const t = natNet();
    t.natGateways!.push({ id: "ng-hub", name: "ng-hub", publicIps: ["203.0.113.151", "203.0.113.152"] });
    t.vnets[1].subnets[0].natGatewayId = "ng-hub";
    t.routeTables.push({ id: "rt", name: "rt-db", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
    t.vnets[0].subnets[1].routeTableId = "rt";
    const tr = walk(t, { sourceVmId: "db", destinationIp: "192.0.2.250", protocol: "Tcp", port: 443 });
    expect(tr.ok).toBe(true);
    expect(["203.0.113.151", "203.0.113.152"]).toContain(tr.egressIp);
    expect(tr.steps.some((s) => s.detail.includes("SNAT") && s.detail.includes(tr.egressIp!))).toBe(true);
  });

  it("curl ifconfig.me shows the egress IP", () => {
    const out = runCommand(natNet(), "web", "curl ifconfig.me");
    expect(out.lines[0]).toBe("203.0.113.150");
  });

  it("validation follows Learn's limits", () => {
    const t = natNet();
    const msgs = () => validate(t).filter((i) => i.severity === "error").map((i) => i.message).join("\n");
    expect(msgs()).toBe("");
    t.natGateways![0].publicIps = Array.from({ length: 17 }, (_, i) => `203.0.113.${150 + i}`);
    expect(msgs()).toContain("up to 16");
    t.natGateways![0].publicIps = ["10.0.0.1", "203.0.113.10"];
    expect(msgs()).toContain("private address");
    expect(msgs()).toContain("already used by afw-hub");
    t.natGateways![0].publicIps = ["203.0.113.150"];
    t.natGateways![0].idleTimeoutMinutes = 121;
    expect(msgs()).toContain("idle timeout");
    t.natGateways![0].idleTimeoutMinutes = 10;
    t.vnets[1].subnets.push({ id: "gw", name: "GatewaySubnet", prefix: "10.0.2.0/27", natGatewayId: "ng" });
    expect(msgs()).toContain("GatewaySubnet");
    expect(msgs()).toContain("can't span virtual networks");
  });

  it("outboundMethod follows the precedence", () => {
    const t = natNet();
    expect(outboundMethod(t, "s-app").kind).toBe("nat");
    expect(outboundMethod(t, "s-db").kind).toBe("none");
    t.routeTables.push({ id: "rt", name: "rt-app", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
    t.vnets[0].subnets[0].routeTableId = "rt";
    expect(outboundMethod(t, "s-app").kind).toBe("appliance");
  });

  it("associating a subnet needs natGateways/join/action", () => {
    const before = natNet();
    const after = structuredClone(before);
    after.vnets[0].subnets[1].natGatewayId = "ng";
    expect(requiredActions(before, after).map((a) => a.action)).toContain("Microsoft.Network/natGateways/join/action");
  });
});
