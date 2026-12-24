import { describe, expect, it } from "vitest";
import { deployTemplate, INTERNET_SOURCE, matchNatRule, natPortMappings, requiredActions, toBicep, toQuickBuild, toTerraform, validate, walk, type LbInboundNatRule, type Topology } from "../src/index";
import { lbLab, publicLbLab } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const fromInternet = (t: Topology, port: number) =>
  walk(t, { sourceVmId: INTERNET_SOURCE, sourceIp: "198.51.100.10", destinationIp: "203.0.113.100", protocol: "Tcp", port });

/** publicLbLab with SSH listening on both VMs and an NSG rule allowing it from the office range. */
function sshLab(nat: LbInboundNatRule[]): Topology {
  const t = publicLbLab({ inboundNatRules: nat });
  for (const vm of t.vms) vm.listeners = [...(vm.listeners ?? []), { protocol: "Tcp", port: 22 }];
  t.nsgs[0].rules.push({ name: "Allow-SSH-Office", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "198.51.100.0/24", destination: "*", destinationPorts: "22" });
  return t;
}

const v1: LbInboundNatRule = { name: "ssh-web1", frontend: "fe-pub", protocol: "Tcp", vmId: "web1", frontendPort: 2201, backendPort: 22 };
const v2: LbInboundNatRule = { name: "ssh-pool", frontend: "fe-pub", protocol: "Tcp", backendPool: "pool-web", frontendPortRangeStart: 5000, frontendPortRangeEnd: 5009, backendPort: 22 };

describe("load balancer inbound NAT rules", () => {
  it("a single-VM rule forwards one frontend port to the VM's backend port", () => {
    const t = sshLab([v1]);
    expect(errors(t)).toEqual([]);
    const tr = fromInternet(t, 2201);
    expect(tr.ok).toBe(true);
    expect(tr.delivered).toMatchObject({ dstIp: "10.90.1.4", port: 22, srcIp: "198.51.100.10" });
    expect(tr.steps.some((s) => s.kind === "loadbalancer" && /Inbound NAT rule ssh-web1/.test(s.detail))).toBe(true);
    // No rule on 2202.
    expect(fromInternet(t, 2202).ok).toBe(false);
  });

  it("a backend pool rule gives each VM its own frontend port from the range, in pool order", () => {
    const t = sshLab([v2]);
    expect(errors(t)).toEqual([]);
    const lb = t.loadBalancers![0];
    expect(natPortMappings(t, lb, v2).map((m) => `${m.vm.name}:${m.frontendPort}`)).toEqual(["web1:5000", "web2:5001"]);
    expect(fromInternet(t, 5000).delivered?.dstIp).toBe("10.90.1.4");
    expect(fromInternet(t, 5001).delivered?.dstIp).toBe("10.90.1.5");
    // 5002 is in the range but no VM has it.
    expect(fromInternet(t, 5002).ok).toBe(false);
    expect(matchNatRule(t, lb, "fe-pub", { protocol: "Udp", port: 5000 })).toBeUndefined();
  });

  it("uses no health probe, but the backend's NSG still decides", () => {
    const t = sshLab([v1]);
    // Probe port 80 down on every instance: the load-balancing rule stops, NAT still forwards.
    for (const vm of t.vms) vm.listeners = [{ protocol: "Tcp", port: 22 }];
    expect(fromInternet(t, 80).ok).toBe(false);
    expect(fromInternet(t, 2201).ok).toBe(true);
    // Without the SSH allow rule, DenyAllInBound drops it.
    t.nsgs[0].rules = t.nsgs[0].rules.filter((r) => r.name !== "Allow-SSH-Office");
    const denied = fromInternet(t, 2201);
    expect(denied.ok).toBe(false);
    expect(denied.steps.some((s) => s.kind === "nsg" && s.verdict === "fail")).toBe(true);
  });

  it("works on an internal load balancer, except from the target itself", () => {
    const t = lbLab({ inboundNatRules: [{ name: "ssh-web1", frontend: "fe-web", protocol: "Tcp", vmId: "web1", frontendPort: 2222, backendPort: 22 }] });
    t.vms.find((v) => v.id === "web1")!.listeners!.push({ protocol: "Tcp", port: 22 });
    expect(errors(t)).toEqual([]);
    const ok = walk(t, { sourceVmId: "client", destinationIp: "10.70.2.10", protocol: "Tcp", port: 2222 });
    expect(ok.ok).toBe(true);
    expect(ok.delivered).toMatchObject({ dstIp: t.vms.find((v) => v.id === "web1")!.privateIp, port: 22 });
    const self = walk(t, { sourceVmId: "web1", destinationIp: "10.70.2.10", protocol: "Tcp", port: 2222 });
    expect(self.ok).toBe(false);
    expect(self.summary).toMatch(/own internal load balancer/);
  });

  it("validates ports, targets, overlaps and the port range size", () => {
    expect(errors(sshLab([{ ...v1, frontendPort: 80 }])).join("\n")).toMatch(/overlaps load-balancing rule rule-http/);
    expect(errors(sshLab([v1, { ...v1, name: "ssh-again", vmId: "web2" }])).join("\n")).toMatch(/overlaps inbound NAT rule ssh-web1/);
    expect(errors(sshLab([v1, { ...v2, frontendPortRangeStart: 2200, frontendPortRangeEnd: 2205 }])).join("\n")).toMatch(/ports 2200-2205 .* overlap inbound NAT rule ssh-web1/);
    // UDP on the same port is a different listener.
    expect(errors(sshLab([v1, { ...v1, name: "udp", protocol: "Udp" }]))).toEqual([]);
    expect(errors(sshLab([{ ...v2, frontendPortRangeEnd: 5000 }])).join("\n")).toMatch(/give 1 port mapping, but backend pool pool-web has 2 machines/);
    expect(errors(sshLab([{ ...v2, frontendPortRangeEnd: 4000 }])).join("\n")).toMatch(/end can't be lower/);
    expect(errors(sshLab([{ ...v1, frontendPort: 65535 }])).join("\n")).toMatch(/frontend port must be between 1 and 65534/);
    expect(errors(sshLab([{ ...v1, backendPool: "pool-web" }])).join("\n")).toMatch(/not both/);
    expect(errors(sshLab([{ ...v1, vmId: "nope" }])).join("\n")).toMatch(/no longer exists/);
    expect(errors(sshLab([{ ...v1, frontend: "nope" }])).join("\n")).toMatch(/Frontend nope doesn't exist/);
    expect(errors(sshLab([{ ...v1, idleTimeoutMinutes: 101 }])).join("\n")).toMatch(/4 to 100 minutes/);
    const noNsg = sshLab([v1]);
    noNsg.vnets[0].subnets[0].nsgId = undefined;
    expect(warnings(noNsg).join("\n")).toMatch(/inbound NAT rule ssh-web1 forwards nothing/);
  });

  it("pointing a rule at a VM needs inboundNatRules/join/action and NIC write", () => {
    const before = publicLbLab();
    const after = sshLab([v1]);
    const ops = requiredActions(before, after).map((o) => o.action);
    expect(ops).toContain("Microsoft.Network/loadBalancers/inboundNatRules/join/action");
    expect(ops).toContain("Microsoft.Network/networkInterfaces/write");
    // A pool rule only writes the load balancer.
    expect(requiredActions(before, sshLab([v2])).map((o) => o.action)).not.toContain("Microsoft.Network/loadBalancers/inboundNatRules/join/action");
  });

  it("isn't exported yet, and pipeline deploys keep the rules", () => {
    const t = sshLab([v1]);
    expect(toBicep(t)).toMatch(/Not exported yet: lb-pub's inbound NAT rules \(ssh-web1\)/);
    expect(toTerraform(t)).toMatch(/Not exported yet: lb-pub's inbound NAT rules/);
    expect(toQuickBuild(t)).toMatch(/inbound NAT rules/);
    const tpl = sshLab([]);
    delete tpl.loadBalancers![0].inboundNatRules;
    const deployed = deployTemplate(t, tpl, { mode: "Incremental" });
    expect(deployed.errors).toEqual([]);
    expect(deployed.after.loadBalancers?.[0].inboundNatRules?.map((n) => n.name)).toEqual(["ssh-web1"]);
  });
});
