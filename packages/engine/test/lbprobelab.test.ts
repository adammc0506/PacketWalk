import { describe, expect, it } from "vitest";
import { INTERNET_SOURCE, probeInstance, runCommand, securityVerdict, validate, walk, type Topology } from "../src/index";
// The web app's real lab templates.
import { lbHealthyTemplate, lbProbeLab, publicLbTemplate } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const FE = "10.40.2.10";

describe("lab: the load balancer has no healthy backends", () => {
  it("starts broken: the deny-all rule blocks the probe, so the load balancer drops new flows", () => {
    const t = lbProbeLab();
    expect(errors(t)).toEqual([]);
    const tr = runCommand(t, "vm-client01", `nc -zv ${FE} 80`).trace!;
    expect(tr.ok).toBe(false);
    expect(tr.steps.at(-1)!.kind).toBe("loadbalancer");
    expect(tr.summary).toMatch(/probed down/);
    const web01 = t.vms.find((v) => v.id === "vm-web01")!;
    const v = securityVerdict(t, web01, { srcIp: "168.63.129.16", dstIp: "10.40.1.4", protocol: "Tcp", port: 8080 }, "Inbound");
    expect(v.decisive!.decision.rule.name).toBe("Deny-All-Inbound");
    expect(probeInstance(t, t.loadBalancers![0].probes[0], web01).reason).toMatch(/Deny-All-Inbound/);
  });

  it("an AzureLoadBalancer allow fixes it; a backend still can't use its own internal load balancer", () => {
    const t = lbHealthyTemplate();
    expect(errors(t)).toEqual([]);
    const tr = runCommand(t, "vm-client01", `nc -zv ${FE} 80`).trace!;
    expect(tr.ok).toBe(true);
    expect(tr.delivered!.port).toBe(8080);
    const hair = runCommand(t, "vm-web01", `nc -zv ${FE} 80`).trace!;
    expect(hair.ok).toBe(false);
    expect(hair.steps.at(-1)!.kind).toBe("loadbalancer");
    expect(hair.summary).toMatch(/own internal load balancer/);
  });
});

describe("gallery: public load balancer", () => {
  it("serves HTTP from the internet and answers ping", () => {
    const t = publicLbTemplate();
    expect(errors(t)).toEqual([]);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.100", protocol: "Tcp", port: 80 }).ok).toBe(true);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.100", protocol: "Icmp" }).ok).toBe(true);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.100", protocol: "Tcp", port: 22 }).ok).toBe(false);
  });
});
