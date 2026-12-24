import { describe, expect, it } from "vitest";
import { deployTemplate, INTERNET_SOURCE, parseBicep, parseQuickBuild, parseTerraform, matchNatRule, natPortMappings, requiredActions, toBicep, toQuickBuild, toTerraform, validate, walk, type LbInboundNatRule, type Topology } from "../src/index";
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

  it("exports both rule kinds to Bicep and Terraform and imports them back", () => {
    const t = sshLab([{ ...v1, idleTimeoutMinutes: 15, enableTcpReset: true }, v2]);
    expect(errors(t)).toEqual([]);
    const bicep = toBicep(t);
    expect(bicep).not.toMatch(/Not exported yet/);
    expect(bicep).toMatch(/inboundNatRules: \[\n\s+\{\n\s+name: 'ssh-web1'/);
    expect(bicep).toMatch(/frontendPort: 2201\n\s+backendPort: 22\n\s+enableFloatingIP: false\n\s+idleTimeoutInMinutes: 15\n\s+enableTcpReset: true/);
    expect(bicep).toMatch(/backendAddressPool: \{ id: resourceId\('Microsoft.Network\/loadBalancers\/backendAddressPools', 'lb-pub', 'pool-web'\) \}\n\s+frontendPortRangeStart: 5000\n\s+frontendPortRangeEnd: 5009/);
    expect(bicep).toContain("loadBalancerInboundNatRules: [ { id: resourceId('Microsoft.Network/loadBalancers/inboundNatRules', 'lb-pub', 'ssh-web1') } ]");
    const tf = toTerraform(t);
    expect(tf).not.toMatch(/Not exported yet/);
    expect(tf).toMatch(/resource "azurerm_lb_nat_rule" "\w+" \{\n\s+name\s+= "ssh-web1"\n\s+resource_group_name\s+= azurerm_resource_group.lab.name/);
    expect(tf).toMatch(/frontend_port_start\s+= 5000\n\s+frontend_port_end\s+= 5009\n\s+backend_address_pool_id/);
    expect(tf).toContain('resource "azurerm_network_interface_nat_rule_association"');
    for (const back of [parseBicep(bicep), parseTerraform(tf)]) {
      expect(back.errors).toEqual([]);
      expect(back.notes.some((n) => /NAT rule/i.test(n))).toBe(false);
      const b = back.topology!;
      const rules = b.loadBalancers![0].inboundNatRules!;
      expect(rules.map((n) => ({ ...n, vmId: n.vmId ? b.vms.find((v) => v.id === n.vmId)?.name : undefined }))).toEqual([
        { name: "ssh-web1", frontend: "fe-pub", protocol: "Tcp", vmId: "web1", frontendPort: 2201, backendPort: 22, idleTimeoutMinutes: 15, enableTcpReset: true },
        { name: "ssh-pool", frontend: "fe-pub", protocol: "Tcp", vmId: undefined, backendPool: "pool-web", frontendPortRangeStart: 5000, frontendPortRangeEnd: 5009, backendPort: 22 },
      ]);
      expect(errors(b)).toEqual([]);
      // Listeners are guest settings, so they aren't in templates.
      for (const vm of b.vms) vm.listeners = [{ protocol: "Tcp", port: 22 }];
      expect(fromInternet(b, 2201).ok).toBe(true);
    }
    // A single-VM rule no network interface uses has no target: dropped with a note.
    const orphan = parseBicep(bicep.replace(/\n\s+loadBalancerInboundNatRules: .*\n/, "\n"));
    expect(orphan.topology!.loadBalancers![0].inboundNatRules!.map((n) => n.name)).toEqual(["ssh-pool"]);
    expect(orphan.notes.some((n) => /ssh-web1/.test(n))).toBe(true);
    const tfOrphan = parseTerraform(tf.replace(/resource "azurerm_network_interface_nat_rule_association"[^}]*\}/, ""));
    expect(tfOrphan.topology!.loadBalancers![0].inboundNatRules!.map((n) => n.name)).toEqual(["ssh-pool"]);
  });

  it("pipeline deploys carry the rules: same template = no change, the NIC decides a single-VM rule's target", () => {
    const t = sshLab([v1, v2]);
    const same = deployTemplate(t, parseBicep(toBicep(t)).topology!, { mode: "Incremental" });
    expect(same.errors).toEqual([]);
    expect(same.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore")).toEqual([]);
    expect(same.after.loadBalancers![0].inboundNatRules!.map((n) => `${n.name}:${n.vmId ?? n.backendPool}`)).toEqual(["ssh-web1:web1", "ssh-pool:pool-web"]);
    // A template without the rules removes them (load balancer properties are replaced), and what-if says Modify.
    const gone = deployTemplate(t, parseBicep(toBicep(sshLab([]))).topology!, { mode: "Incremental" });
    expect(gone.errors).toEqual([]);
    expect(gone.changes.some((c) => c.change === "Modify" && c.name === "lb-pub")).toBe(true);
    expect(gone.after.loadBalancers![0].inboundNatRules).toBeUndefined();
    // Retargeting ssh-web1 to web2 from the template: web2's NIC lists it, web1's doesn't.
    const moved = sshLab([{ ...v1, vmId: "web2" }]);
    const r = deployTemplate(t, parseBicep(toBicep(moved)).topology!, { mode: "Incremental" });
    expect(r.errors).toEqual([]);
    expect(r.after.loadBalancers![0].inboundNatRules![0].vmId).toBe("web2");
    expect(r.changes.some((c) => c.change === "Modify" && c.name === "web1-nic")).toBe(true);
  });

  it("quick-build writes and reads natrule and natpool", () => {
    const text = "vnet v 10.1.0.0/16\nsubnet v/s 10.1.1.0/24 nsg n\nnsg n\nvm v/s w1 listen tcp/80\nvm v/s w2 listen tcp/80\nlb lbp public backends w1,w2 probe tcp/80 rule tcp/80 natrule tcp/2201:22@w1 natpool tcp/5000-5009:22";
    const r = parseQuickBuild(text);
    expect(r.errors).toEqual([]);
    const lb = r.topology.loadBalancers![0];
    expect(lb.inboundNatRules).toEqual([
      { name: "nat-w1-2201", frontend: "fe", protocol: "Tcp", vmId: r.topology.vms[0].id, frontendPort: 2201, backendPort: 22 },
      { name: "natpool-5000", frontend: "fe", protocol: "Tcp", backendPool: "pool", frontendPortRangeStart: 5000, frontendPortRangeEnd: 5009, backendPort: 22 },
    ]);
    expect(errors(r.topology)).toEqual([]);
    expect(toQuickBuild(r.topology)).toMatch(/rule tcp\/80 natrule tcp\/2201:22@w1 natpool tcp\/5000-5009:22/);
    expect(parseQuickBuild(text.replace("@w1", "@nobody")).errors[0].message).toMatch(/No VM called "nobody"/);
    // Rules quick-build can't name are listed instead.
    expect(toQuickBuild(sshLab([v1]))).toMatch(/load balancer "lb-pub" \(inbound NAT rules/);
  });
});
