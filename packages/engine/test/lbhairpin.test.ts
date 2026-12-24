import { describe, expect, it } from "vitest";
import { DEFAULT_OUTBOUND_IP, validate, walk, type Topology } from "../src/index";
import { publicLbLab } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

/** publicLbLab plus snet-client with client01; the client subnet's outbound method is set per test. */
function lab(client: { nat?: boolean; defaultOutbound?: boolean } = {}): Topology {
  const t = publicLbLab();
  t.vnets[0].subnets.push({ id: "snet-client", name: "snet-client", prefix: "10.90.2.0/24", ...(client.nat ? { natGatewayId: "ng" } : {}), ...(client.defaultOutbound ? { defaultOutboundAccess: true } : {}) });
  t.vms.push({ id: "client01", name: "client01", os: "Linux", subnetId: "snet-client", privateIp: "10.90.2.4" });
  if (client.nat) t.natGateways = [{ id: "ng", name: "ng-client", publicIps: ["203.0.113.150"] }];
  return t;
}
const fromClient = (t: Topology, vm = "client01", protocol: "Tcp" | "Icmp" = "Tcp") => walk(t, { sourceVmId: vm, destinationIp: "203.0.113.100", protocol, port: protocol === "Tcp" ? 80 : 0 });

describe("a VM reaching a public load balancer frontend (hairpin)", () => {
  it("goes out through the subnet's NAT gateway and back in: the backend sees the NAT gateway's IP", () => {
    const t = lab({ nat: true });
    expect(errors(t)).toEqual([]);
    const tr = fromClient(t);
    expect(tr.ok).toBe(true);
    expect(tr.egressIp).toBe("203.0.113.150");
    expect(tr.delivered).toMatchObject({ srcIp: "203.0.113.150", port: 80 });
    expect(["10.90.1.4", "10.90.1.5"]).toContain(tr.delivered?.dstIp);
    expect(tr.steps.some((s) => s.kind === "internet" && /Comes back in from the internet from 203\.0\.113\.150/.test(s.detail))).toBe(true);
    expect(tr.steps.some((s) => s.kind === "loadbalancer" && s.verdict === "pass")).toBe(true);
  });

  it("the backend's NSG judges the egress IP, not the VM's private address", () => {
    const t = lab({ nat: true });
    t.nsgs[0].rules = [{ name: "Allow-Office", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "198.51.100.0/24", destination: "*", destinationPorts: "80" }];
    const denied = fromClient(t);
    expect(denied.ok).toBe(false);
    expect(denied.steps.some((s) => s.kind === "nsg" && s.verdict === "fail")).toBe(true);
    // Allowing the client's private range doesn't help: the traffic comes in from the internet.
    t.nsgs[0].rules.push({ name: "Allow-Client-Subnet", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.90.2.0/24", destination: "*", destinationPorts: "80" });
    expect(fromClient(t).ok).toBe(false);
    t.nsgs[0].rules.push({ name: "Allow-Client-NAT", priority: 120, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "203.0.113.150", destination: "*", destinationPorts: "80" });
    expect(fromClient(t).ok).toBe(true);
  });

  it("a backend can use its own public frontend, through the load balancer's outbound rule", () => {
    const t = publicLbLab({
      frontends: [{ name: "fe-pub", publicIp: "203.0.113.100" }, { name: "fe-out", publicIp: "203.0.113.101" }],
      outboundRules: [{ name: "out-web", frontends: ["fe-out"], backendPool: "pool-web", protocol: "All" }],
    });
    t.loadBalancers![0].rules[0].disableOutboundSnat = true;
    expect(errors(t)).toEqual([]);
    const tr = fromClient(t, "web1");
    expect(tr.ok).toBe(true);
    expect(tr.egressIp).toBe("203.0.113.101");
    expect(tr.delivered?.srcIp).toBe("203.0.113.101");
  });

  it("default outbound access works with an Azure-chosen IP; a private subnet has no way out", () => {
    const open = fromClient(lab({ defaultOutbound: true }));
    expect(open.ok).toBe(true);
    expect(open.delivered?.srcIp).toBe(DEFAULT_OUTBOUND_IP);
    expect(open.steps.some((s) => /Azure-chosen default outbound IP/.test(s.detail))).toBe(true);
    const shut = fromClient(lab());
    expect(shut.ok).toBe(false);
    expect(shut.summary).toMatch(/No outbound internet/);
  });

  it("ping is answered by the load balancer itself once the VM gets out", () => {
    const tr = fromClient(lab({ nat: true }), "client01", "Icmp");
    expect(tr.ok).toBe(true);
    expect(tr.summary).toMatch(/lb-pub answers ping itself/);
  });

  it("a reply routed to a firewall still breaks (asymmetric routing)", () => {
    const t = lab({ nat: true });
    t.routeTables.push({ id: "rt-web", name: "rt-web", routes: [{ name: "default", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: "10.0.1.4" }] });
    t.vnets[0].subnets[0].routeTableId = "rt-web";
    const tr = fromClient(t);
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/Asymmetric routing/);
  });
});
