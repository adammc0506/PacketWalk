import { describe, expect, it } from "vitest";
import { assignIps, effectiveSecurityRules, expandAddress, runCommand, securityVerdict, type Topology } from "../src/index";

/** Mirrors the web app's nsgLab() template. */
function lab(): Topology {
  return assignIps({
    vnets: [{
      id: "v", name: "vnet-shop", addressSpaces: ["10.50.0.0/16"], subnets: [
        { id: "web", name: "snet-web", prefix: "10.50.1.0/24" },
        { id: "app", name: "snet-app", prefix: "10.50.2.0/24", nsgId: "sub" },
      ],
    }],
    peerings: [],
    nsgs: [
      { id: "sub", name: "nsg-snet-app", rules: [
        { name: "Deny-Web-Tier", priority: 200, direction: "Inbound", access: "Deny", protocol: "*", source: "10.50.1.0/24", destination: "*", destinationPorts: "*" },
        { name: "Allow-Web-8080", priority: 300, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.50.1.0/24", destination: "10.50.2.0/24", destinationPorts: "8080" },
      ] },
      { id: "nic", name: "nsg-app01-nic", rules: [
        { name: "Allow-HTTPS", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "VirtualNetwork", destination: "*", destinationPorts: "443" },
        { name: "Deny-All-Inbound", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
      ] },
    ],
    routeTables: [],
    vms: [
      { id: "web01", name: "web01", os: "Linux", subnetId: "web" },
      { id: "app01", name: "app01", os: "Linux", subnetId: "app", nicNsgId: "nic", listeners: [{ protocol: "Tcp", port: 8080 }, { protocol: "Tcp", port: 443 }] },
    ],
  });
}
const flow = { srcIp: "10.50.1.4", dstIp: "10.50.2.4", protocol: "Tcp" as const, port: 8080 };
const app = (t: Topology) => t.vms.find((v) => v.id === "app01")!;
const rule = (t: Topology, nsg: string, name: string) => t.nsgs.find((n) => n.id === nsg)!.rules.find((r) => r.name === name)!;

describe("effective security rules", () => {
  it("lists the subnet NSG then the NIC NSG, inbound then outbound, defaults included", () => {
    const eff = effectiveSecurityRules(lab(), app(lab()));
    expect(eff.map((e) => [e.level, e.nsg.name])).toEqual([["Subnet", "nsg-snet-app"], ["Network interface", "nsg-app01-nic"]]);
    const names = eff[0].rules.map((r) => r.name);
    expect(names.slice(0, 5)).toEqual(["Deny-Web-Tier", "Allow-Web-8080", "AllowVnetInBound", "AllowAzureLoadBalancerInBound", "DenyAllInBound"]);
    expect(eff[0].rules.filter((r) => r.isDefault)).toHaveLength(6);
  });

  it("expands the VirtualNetwork tag to the VNet, peered VNets and UDR prefixes", () => {
    const t = lab();
    t.vnets.push({ id: "p", name: "vnet-peer", addressSpaces: ["10.60.0.0/16"], subnets: [] });
    t.peerings.push({ id: "a", name: "a", localVnetId: "v", remoteVnetId: "p" }, { id: "b", name: "b", localVnetId: "p", remoteVnetId: "v" });
    t.routeTables.push({ id: "rt", name: "rt", routes: [{ name: "d", prefix: "0.0.0.0/0", nextHopType: "Internet" }] });
    t.vnets[0].subnets[1].routeTableId = "rt";
    expect(expandAddress(t, "VirtualNetwork", "app")).toEqual(["10.50.0.0/16", "10.60.0.0/16", "0.0.0.0/0"]);
    expect(expandAddress(t, "10.1.1.1", "app")).toEqual(["10.1.1.1/32"]);
    expect(expandAddress(t, "AzureLoadBalancer", "app")).toEqual(["168.63.129.16/32"]);
  });

  it("no NSGs: everything allowed, nothing decisive", () => {
    const t = lab();
    expect(securityVerdict(t, t.vms[0], { ...flow, dstIp: "10.50.1.4" }, "Inbound")).toEqual({ allowed: true, checks: [] });
  });
});

describe("NSG lab scenario", () => {
  it("the subnet NSG's deny at 200 beats its allow at 300, before the NIC NSG is checked", () => {
    const t = lab();
    const v = securityVerdict(t, app(t), flow, "Inbound");
    expect(v.allowed).toBe(false);
    expect(v.checks).toHaveLength(1);
    expect(v.decisive).toMatchObject({ level: "Subnet", decision: { rule: { name: "Deny-Web-Tier" } } });
    const tr = runCommand(t, "web01", "nc -zv 10.50.2.4 8080").trace!;
    expect(tr.ok).toBe(false);
    expect(tr.steps.find((s) => s.verdict === "fail")?.resource).toMatch(/^nsg-snet-app \(subnet/);
  });

  it("lowering the allow's priority fixes the subnet; then the NIC's custom deny-all blocks it", () => {
    const t = lab();
    rule(t, "sub", "Allow-Web-8080").priority = 150;
    const v = securityVerdict(t, app(t), flow, "Inbound");
    expect(v.checks.map((c) => c.decision.access)).toEqual(["Allow", "Deny"]);
    expect(v.decisive).toMatchObject({ level: "Network interface", decision: { rule: { name: "Deny-All-Inbound" } } });
    // Port 443 is allowed by the NIC but still denied by the subnet's broad deny.
    expect(securityVerdict(t, app(t), { ...flow, port: 443 }, "Inbound").decisive?.decision.rule.name).toBe("Deny-Web-Tier");
    const tr = runCommand(t, "web01", "nc -zv 10.50.2.4 8080").trace!;
    expect(tr.steps.find((s) => s.verdict === "fail")?.resource).toMatch(/^nsg-app01-nic \(NIC/);
  });

  it("an allow on the NIC NSG under 4000 completes the path", () => {
    const t = lab();
    rule(t, "sub", "Allow-Web-8080").priority = 150;
    t.nsgs[1].rules.push({ name: "Allow-Web-8080", priority: 1100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.50.1.0/24", destination: "*", destinationPorts: "8080" });
    expect(securityVerdict(t, app(t), flow, "Inbound").allowed).toBe(true);
    expect(runCommand(t, "web01", "nc -zv 10.50.2.4 8080").trace?.ok).toBe(true);
  });

  it("deleting the broad deny also works for the subnet, but ICMP stays blocked by the NIC", () => {
    const t = lab();
    t.nsgs[0].rules = t.nsgs[0].rules.filter((r) => r.name !== "Deny-Web-Tier");
    expect(securityVerdict(t, app(t), flow, "Inbound").checks[0].decision.access).toBe("Allow");
    expect(securityVerdict(t, app(t), { ...flow, protocol: "Icmp", port: undefined }, "Inbound").decisive?.decision.rule.name).toBe("Deny-All-Inbound");
  });

  it("outbound checks the NIC NSG first", () => {
    const t = lab();
    t.nsgs[1].rules.push({ name: "Deny-Out", priority: 100, direction: "Outbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" });
    const v = securityVerdict(t, app(t), { srcIp: "10.50.2.4", dstIp: "10.50.1.4", protocol: "Tcp", port: 22 }, "Outbound");
    expect(v.checks.map((c) => c.level)).toEqual(["Network interface"]);
    expect(v.allowed).toBe(false);
  });
});
