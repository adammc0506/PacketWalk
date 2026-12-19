import { describe, expect, it } from "vitest";
import { poolHealth, requiredActions, ruleHealth, runCommand, validate, walk, type LoadBalancer, type Topology } from "../src/index";
import { lbLab as lab } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);

const tcp = (t: Topology, from: string, port = 80) => walk(t, { sourceVmId: from, destinationIp: "10.70.2.10", protocol: "Tcp", port });

describe("internal load balancer", () => {
  it("validates and sends a rule's port to a healthy backend's backend port, keeping the source IP", () => {
    const t = lab();
    expect(errors(t)).toEqual([]);
    const tr = tcp(t, "client");
    expect(tr.ok).toBe(true);
    expect(tr.delivered!.srcIp).toBe(t.vms.find((v) => v.id === "client")!.privateIp);
    expect(["10.70.1.4", "10.70.1.5"]).toContain(tr.delivered!.dstIp);
    expect(tr.delivered!.port).toBe(8080);
    expect(tr.steps.find((s) => s.kind === "loadbalancer")!.detail).toMatch(/2 of 2 instances healthy/);
    // Through global/regional peering too (Standard SKU).
    expect(tcp(t, "far").ok).toBe(true);
  });

  it("drops ports without a rule, and ping unless an HA ports rule carries ICMP", () => {
    const t = lab();
    expect(tcp(t, "client", 443).summary).toMatch(/No load-balancing rule/);
    expect(walk(t, { sourceVmId: "client", destinationIp: "10.70.2.10", protocol: "Icmp" }).ok).toBe(false);
    const ha = lab({ rules: [{ name: "ha", frontend: "fe-web", backendPool: "pool-web", probe: "probe-8080", protocol: "All", frontendPort: 0, backendPort: 0 }] });
    expect(errors(ha)).toEqual([]);
    expect(walk(ha, { sourceVmId: "client", destinationIp: "10.70.2.10", protocol: "Icmp" }).ok).toBe(true);
    const viaHa = walk(ha, { sourceVmId: "client", destinationIp: "10.70.2.10", protocol: "Tcp", port: 8080 });
    expect(viaHa.ok).toBe(true);
    expect(viaHa.delivered!.port).toBe(8080);
  });

  it("an NSG that blocks AzureLoadBalancer marks instances down, and new flows stop", () => {
    const t = lab();
    t.nsgs[0].rules.push(
      { name: "Allow-Clients", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "VirtualNetwork", destination: "*", destinationPorts: "8080" },
      { name: "Deny-All", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "*", destination: "*", destinationPorts: "*" },
    );
    // 168.63.129.16 isn't in VirtualNetwork, so the probe hits Deny-All before AllowAzureLoadBalancerInBound.
    const h = ruleHealth(t, t.loadBalancers![0], t.loadBalancers![0].rules[0]);
    expect(h.every((x) => !x.up)).toBe(true);
    expect(h[0].reason).toMatch(/denied by nsg-web rule Deny-All/);
    const tr = tcp(t, "client");
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/probed down/);
    t.nsgs[0].rules.push({ name: "Allow-Probe", priority: 200, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "AzureLoadBalancer", destination: "*", destinationPorts: "8080" });
    expect(tcp(t, "client").ok).toBe(true);
  });

  it("skips instances that don't listen on the probe port", () => {
    const t = lab();
    t.vms = t.vms.map((v) => (v.id === "web1" ? { ...v, listeners: [] } : v));
    const [{ results }] = poolHealth(t, t.loadBalancers![0], "pool-web");
    expect(results.map((r) => r.up)).toEqual([false, true]);
    const tr = tcp(t, "client");
    expect(tr.ok).toBe(true);
    expect(tr.delivered!.dstIp).toBe("10.70.1.5");
  });

  it("the backend NSG sees the client and the backend port", () => {
    const t = lab();
    t.nsgs[0].rules.push({ name: "Deny-Client", priority: 100, direction: "Inbound", access: "Deny", protocol: "Tcp", source: "10.70.3.0/24", destination: "*", destinationPorts: "8080" });
    const tr = tcp(t, "client");
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/Deny-Client/);
  });

  it("a backend VM can't reach its own internal load balancer's frontend", () => {
    const tr = tcp(lab(), "web1");
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/can't reach the frontend of its own internal load balancer/);
  });

  it("works from the terminal", () => {
    expect(runCommand(lab(), "client", "nc -zv 10.70.2.10 80").lines.join("\n")).toMatch(/succeeded|open/i);
  });

  it("assigns a dynamic frontend IP and validates Azure's rules", () => {
    const dyn = lab({ frontends: [{ name: "fe-web", subnetId: "snet-lb" }] });
    expect(dyn.loadBalancers![0].frontends[0].privateIp).toBe("10.70.2.4");
    const bad = lab({
      frontends: [{ name: "fe-web", subnetId: "snet-o", privateIp: "10.80.1.4" }],
      probes: [{ name: "probe-8080", protocol: "Http", port: 8080 }],
      rules: [
        { name: "r1", frontend: "fe-web", backendPool: "pool-web", probe: "probe-8080", protocol: "Tcp", frontendPort: 80, backendPort: 8080 },
        { name: "r2", frontend: "fe-web", backendPool: "pool-x", probe: "probe-8080", protocol: "Tcp", frontendPort: 80, backendPort: 8081 },
        { name: "r3", frontend: "fe-web", backendPool: "pool-web", probe: "probe-8080", protocol: "All", frontendPort: 80, backendPort: 80 },
      ],
    });
    const msgs = errors(bad).join("\n");
    expect(msgs).toMatch(/web1 is in vnet-app, but a load balancer's backend instances must be in its frontend's virtual network/);
    expect(msgs).toMatch(/path starting with \//);
    expect(msgs).toMatch(/Backend pool pool-x doesn't exist/);
    expect(msgs).toMatch(/Rule r1 already uses TCP 80/);
    expect(msgs).toMatch(/HA ports rule \(protocol All\) uses port 0/);
    const clash = lab({ frontends: [{ name: "fe-web", subnetId: "snet-web", privateIp: "10.70.1.4" }] });
    expect(errors(clash).join("\n")).toMatch(/10\.70\.1\.4 is already used by web1/);
  });

  it("maps edits to ARM operations: pool membership needs join on the pool and NIC write", () => {
    const before = lab({ backendPools: [{ name: "pool-web", vmIds: ["web1"] }] });
    const after = lab();
    const ops = requiredActions(before, after).map((o) => `${o.action} ${o.scope}`).join("\n");
    expect(ops).toMatch(/Microsoft\.Network\/loadBalancers\/write .*loadBalancers\/lb-web/);
    expect(ops).toMatch(/backendAddressPools\/join\/action .*lb-web\/backendAddressPools\/pool-web/);
    expect(ops).toMatch(/networkInterfaces\/write .*web2-nic/);
  });
});
