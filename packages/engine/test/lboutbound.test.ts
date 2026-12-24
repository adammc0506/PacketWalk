import { describe, expect, it } from "vitest";
import { defaultSnatPorts, lbOutboundFor, outboundMethod, snatPortsPerInstance, validate, walk, type Topology } from "../src/index";
import { publicLbLab as lab } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const out = (t: Topology, vm = "web1", protocol: "Tcp" | "Udp" | "Icmp" = "Tcp") =>
  walk(t, { sourceVmId: vm, destinationIp: "192.0.2.250", protocol, port: protocol === "Icmp" ? undefined : 80 });

/** lab() with a second public frontend for outbound and the rule's implicit SNAT turned off. */
const withOutboundRule = (protocol: "Tcp" | "Udp" | "All" = "All") => lab({
  frontends: [{ name: "fe-pub", publicIp: "203.0.113.100" }, { name: "fe-out", publicIp: "203.0.113.101" }],
  rules: [{ name: "rule-http", frontend: "fe-pub", backendPool: "pool-web", probe: "probe-80", protocol: "Tcp", frontendPort: 80, backendPort: 80, disableOutboundSnat: true }],
  outboundRules: [{ name: "out-web", frontends: ["fe-out"], backendPool: "pool-web", protocol }],
});

describe("load balancer outbound connectivity", () => {
  it("a load-balancing rule's implicit SNAT uses its frontend IP, for its own protocol only", () => {
    const t = lab();
    t.vnets[0].subnets[0].defaultOutboundAccess = true;
    const tr = out(t);
    expect(tr.ok).toBe(true);
    expect(tr.egressIp).toBe("203.0.113.100");
    expect(tr.steps.some((s) => s.kind === "loadbalancer" && /implicit outbound SNAT/.test(s.detail))).toBe(true);
    // The rule is TCP, so UDP falls through to default outbound access.
    const udp = out(t, "web1", "Udp");
    expect(udp.ok && udp.egressIp === undefined).toBe(true);
    // ICMP isn't supported for load balancer outbound NAT.
    const ping = out(t, "web1", "Icmp");
    expect(ping.ok).toBe(false);
    expect(ping.summary).toMatch(/doesn't support ICMP/);
    expect(outboundMethod(t, "snet-web", "web1").kind).toBe("loadbalancer");
    expect(outboundMethod(t, "snet-web").kind).toBe("default");
  });

  it("disableOutboundSnat turns the implicit SNAT off", () => {
    const t = lab();
    t.loadBalancers![0].rules[0].disableOutboundSnat = true;
    t.vnets[0].subnets[0].defaultOutboundAccess = true;
    expect(lbOutboundFor(t, "web1", { protocol: "Tcp", dstIp: "192.0.2.250" })).toBeUndefined();
    expect(out(t).ok && !out(t).egressIp).toBe(true); // default outbound access
    t.vnets[0].subnets[0].defaultOutboundAccess = false;
    expect(out(t).ok).toBe(false);
  });

  it("an outbound rule SNATs the pool to its frontend and beats default outbound access in a private subnet", () => {
    const t = withOutboundRule();
    t.vnets[0].subnets[0].defaultOutboundAccess = false;
    expect(errors(t)).toEqual([]);
    const tr = out(t, "web2", "Udp");
    expect(tr.ok).toBe(true);
    expect(tr.egressIp).toBe("203.0.113.101");
    expect(out(t, "web1", "Icmp").summary).toMatch(/doesn't support ICMP/);
    const tcpOnly = withOutboundRule("Tcp");
    expect(out(tcpOnly).egressIp).toBe("203.0.113.101");
    expect(out(tcpOnly, "web1", "Udp").egressIp).toBeUndefined();
  });

  it("a NAT gateway takes precedence over the load balancer", () => {
    const t = withOutboundRule();
    t.natGateways = [{ id: "ng", name: "ng-web", publicIps: ["203.0.113.150"] }];
    t.vnets[0].subnets[0].natGatewayId = "ng";
    expect(out(t).egressIp).toBe("203.0.113.150");
    expect(warnings(t).some((w) => /NAT gateway, which takes precedence/.test(w))).toBe(true);
  });

  it("validates outbound rules like Azure", () => {
    const shared = withOutboundRule();
    shared.loadBalancers![0].outboundRules![0].frontends = ["fe-pub"];
    shared.loadBalancers![0].rules[0].disableOutboundSnat = false;
    expect(errors(shared).some((e) => /must disable outbound SNAT/.test(e))).toBe(true);
    shared.loadBalancers![0].rules[0].disableOutboundSnat = true;
    expect(errors(shared)).toEqual([]);

    const bad = withOutboundRule();
    Object.assign(bad.loadBalancers![0].outboundRules![0], { allocatedOutboundPorts: 1001, idleTimeoutMinutes: 2 });
    expect(errors(bad)).toEqual(expect.arrayContaining([expect.stringMatching(/multiple of 8/), expect.stringMatching(/4 to 120/)]));
    bad.loadBalancers![0].outboundRules![0].allocatedOutboundPorts = 40000;
    expect(errors(bad).some((e) => /more than the 64000 SNAT ports/.test(e))).toBe(true);
    bad.loadBalancers![0].outboundRules![0].frontends.push("fe-missing");
    expect(errors(bad).some((e) => /fe-missing doesn't exist/.test(e))).toBe(true);
  });

  it("computes SNAT ports per instance", () => {
    expect(defaultSnatPorts(2)).toBe(1024);
    expect(defaultSnatPorts(100)).toBe(512);
    expect(defaultSnatPorts(1000)).toBe(32);
    const t = withOutboundRule();
    const lb = t.loadBalancers![0];
    expect(snatPortsPerInstance(lb, lb.outboundRules![0])).toBe(1024);
    lb.outboundRules![0].allocatedOutboundPorts = 32000;
    expect(snatPortsPerInstance(lb, lb.outboundRules![0])).toBe(32000);
  });
});
