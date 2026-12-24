import { describe, expect, it } from "vitest";
import { agwBackendHealth, agwInstanceIps, INTERNET_SOURCE, parseBicep, runCommand, securityVerdict, toBicep, validate, walk, type Topology } from "../src/index";
// The web app's real lab templates.
import { agwHealthyTemplate, agwLab } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const gw = (t: Topology) => t.appGateways![0];
const health = (t: Topology) => agwBackendHealth(t, gw(t), "pool-web", "settings-http-80");
const curl = (t: Topology) => runCommand(t, "vm-client01", "curl http://10.80.0.10");

describe("lab: the application gateway returns 502", () => {
  it("starts broken: TCP connects, both backends are unhealthy, curl gets 502", () => {
    const t = agwLab();
    expect(errors(t)).toEqual([]);
    expect(agwInstanceIps(t, gw(t))).toEqual(["10.80.0.4", "10.80.0.5"]);
    const h = health(t);
    expect(h.map((x) => x.healthy)).toEqual([false, false]);
    expect(h[0].reason).toContain("Deny-VNet-Inbound");
    const r = curl(t);
    expect(r.trace?.ok).toBe(true);
    expect(r.trace?.gateway?.status).toBe(502);
    expect(r.lines.join("\n")).toContain("502 Bad Gateway");
  });

  it("the question's answer: Deny-VNet-Inbound decides TCP 80 from a gateway instance", () => {
    const t = agwLab();
    const web01 = t.vms.find((v) => v.id === "vm-web01")!;
    const v = securityVerdict(t, web01, { srcIp: "10.80.0.4", dstIp: "10.80.1.4", protocol: "Tcp", port: 80 }, "Inbound");
    expect(v.allowed).toBe(false);
    expect(v.decisive).toMatchObject({ level: "Subnet", decision: { rule: { name: "Deny-VNet-Inbound" } } });
    // The client itself is allowed: the problem is the gateway's own connection.
    expect(securityVerdict(t, web01, { srcIp: "10.80.2.4", dstIp: "10.80.1.4", protocol: "Tcp", port: 80 }, "Inbound").allowed).toBe(true);
  });

  it("allowing the gateway subnet makes both healthy: 200 from client01 and from the internet", () => {
    const t = agwHealthyTemplate();
    expect(errors(t)).toEqual([]);
    expect(health(t).every((x) => x.healthy)).toBe(true);
    const r = curl(t);
    expect(r.trace?.gateway?.status).toBe(200);
    expect(r.lines.join("\n")).toMatch(/served by web0[12]/);
    const pub = walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.60", protocol: "Tcp", port: 80 });
    expect(pub.gateway?.status).toBe(200);
    expect(["10.80.0.4", "10.80.0.5"]).toContain(pub.delivered?.srcIp);
  });

  it("allowing single instance IPs only covers those instances", () => {
    const t = agwLab();
    t.nsgs[0].rules.push({ name: "Allow-One", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.80.0.5", destination: "*", destinationPorts: "80" });
    // Probes come from the first instance (10.80.0.4), so this still fails.
    expect(health(t).every((x) => !x.healthy)).toBe(true);
  });

  it("the finished network round-trips through Bicep", () => {
    const r = parseBicep(toBicep(agwHealthyTemplate()));
    expect(r.errors).toEqual([]);
    expect(errors(r.topology)).toEqual([]);
    expect(r.topology.appGateways![0].rules.map((x) => x.name)).toEqual(["rule-public", "rule-private"]);
  });
});
