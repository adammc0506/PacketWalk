import { describe, expect, it } from "vitest";
import { agwBackendHealth, agwInstanceIps, hostMatches, INTERNET_SOURCE, requiredActions, routeRequest, runCommand, validate, walk, type Topology } from "../src/index";
import { agwNet } from "./fixtures";

const gw = (t: Topology) => t.appGateways![0];
const fromInternet = (t: Topology, port = 80) => walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.60", protocol: "Tcp", port });
const fromClient = (t: Topology, port = 80, fqdn?: string) => walk(t, { sourceVmId: "client01", destinationIp: "10.70.0.10", protocol: "Tcp", port, fqdn });
const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);

describe("Application Gateway", () => {
  it("validates, and instances take subnet addresses around the private frontend", () => {
    const t = agwNet();
    expect(errors(t)).toEqual([]);
    expect(agwInstanceIps(t, gw(t))).toEqual(["10.70.0.4", "10.70.0.5"]);
  });

  it("proxies an internet client to a healthy backend, which sees an instance IP as the source", () => {
    const tr = fromInternet(agwNet());
    expect(tr.ok).toBe(true);
    expect(tr.gateway?.status).toBe(200);
    expect(["10.70.0.4", "10.70.0.5"]).toContain(tr.delivered?.srcIp);
    expect(["10.70.1.4", "10.70.1.5"]).toContain(tr.delivered?.dstIp);
    expect(tr.steps.some((s) => s.kind === "appgateway" && s.detail.includes("X-Forwarded-For"))).toBe(true);
  });

  it("serves a VM through the private frontend; no listener on a port = timeout", () => {
    const t = agwNet();
    expect(fromClient(t).gateway?.status).toBe(200);
    const tr = fromClient(t, 8080);
    expect(tr.ok).toBe(false);
    expect(tr.summary).toContain("no listener on port 8080");
  });

  it("an NSG that only allows clients makes every backend unhealthy: TCP connects, HTTP gets 502", () => {
    const t = agwNet();
    t.nsgs.push({ id: "nsg-web", name: "nsg-web", rules: [
      { name: "Allow-Clients-80", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.70.2.0/24", destination: "*", destinationPorts: "80" },
      { name: "Deny-VNet", priority: 4000, direction: "Inbound", access: "Deny", protocol: "*", source: "VirtualNetwork", destination: "*", destinationPorts: "*" },
    ] });
    t.vnets[0].subnets[1].nsgId = "nsg-web";
    const h = agwBackendHealth(t, gw(t), "web", "http-80");
    expect(h.every((x) => !x.healthy)).toBe(true);
    expect(h[0].reason).toContain("Deny-VNet");
    const tr = fromClient(t);
    expect(tr.ok).toBe(true);
    expect(tr.gateway?.status).toBe(502);
    const out = runCommand(t, "client01", "curl http://10.70.0.10/");
    expect(out.lines.join("\n")).toContain("502 Bad Gateway");
    // Allowing the gateway subnet fixes it.
    t.nsgs[0].rules.push({ name: "Allow-AppGw-80", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "10.70.0.0/24", destination: "*", destinationPorts: "80" });
    expect(fromClient(t).gateway?.status).toBe(200);
    expect(runCommand(t, "client01", "curl http://10.70.0.10/").lines.join("\n")).toMatch(/web0[12]/);
  });

  it("an empty pool or a backend that doesn't listen gives 502", () => {
    const t = agwNet();
    gw(t).backendSettings[0].port = 8080;
    expect(fromInternet(t).gateway?.status).toBe(502);
    gw(t).backendPools[0].vmIds = [];
    expect(fromInternet(t).gateway?.detail).toContain("empty");
    expect(warnings(t).some((w) => w.includes("is empty"))).toBe(true);
  });

  it("a custom probe on a port nothing listens on marks backends down", () => {
    const t = agwNet();
    gw(t).probes.push({ name: "probe-health", protocol: "Http", path: "/health", port: 8081 });
    gw(t).backendSettings[0].probe = "probe-health";
    expect(agwBackendHealth(t, gw(t), "web", "http-80").some((x) => x.healthy)).toBe(false);
    expect(fromInternet(t).gateway?.status).toBe(502);
  });

  it("an asymmetric reply route on the backend subnet makes the backends unhealthy", () => {
    const t = agwNet();
    t.vms.push({ id: "nva", name: "nva01", subnetId: "snet-client", privateIp: "10.70.2.10", ipForwarding: true });
    t.routeTables.push({ id: "rt", name: "rt-web", routes: [{ name: "to-agw", prefix: "10.70.0.0/24", nextHopType: "VirtualAppliance", nextHopIp: "10.70.2.10" }] });
    t.vnets[0].subnets[1].routeTableId = "rt";
    const h = agwBackendHealth(t, gw(t), "web", "http-80");
    expect(h[0].healthy).toBe(false);
    expect(h[0].reason).toContain("Asymmetric");
  });

  it("multi-site listeners route by host name, with wildcards; no match and no basic listener = 404", () => {
    const t = agwNet();
    gw(t).listeners.push({ name: "shop-81", frontend: "Private", protocol: "Http", port: 81, hostNames: ["shop.contoso.com", "*.shop.contoso.com"] });
    gw(t).rules.push({ name: "rule-shop", priority: 50, listener: "shop-81", backendPool: "web", backendSettings: "http-80" });
    expect(fromClient(t, 81, "shop.contoso.com").gateway?.status).toBe(200);
    expect(fromClient(t, 81, "eu.shop.contoso.com").gateway?.status).toBe(200);
    const miss = fromClient(t, 81, "blog.contoso.com");
    expect(miss.ok).toBe(true);
    expect(miss.gateway?.status).toBe(404);
    expect(fromClient(t, 81).gateway?.status).toBe(404);
    expect(hostMatches("*.contoso.com", "contoso.com")).toBe(false);
    expect(hostMatches("w??.contoso.com", "WWW.contoso.com")).toBe(true);
  });

  it("rules are evaluated by priority; a basic listener ahead of a multi-site one shadows it", () => {
    const t = agwNet();
    gw(t).listeners.push({ name: "shop-80", frontend: "Private", protocol: "Http", port: 80, hostNames: ["shop.contoso.com"] });
    gw(t).rules.push({ name: "rule-shop", priority: 200, listener: "shop-80", backendPool: "web", backendSettings: "http-80" });
    expect(routeRequest(gw(t), "Private", 80, "shop.contoso.com")).toMatchObject({ kind: "rule", rule: { name: "rule-private" } });
    expect(warnings(t).some((w) => w.includes("never matches"))).toBe(true);
    gw(t).rules.find((r) => r.name === "rule-shop")!.priority = 10;
    expect(routeRequest(gw(t), "Private", 80, "shop.contoso.com")).toMatchObject({ kind: "rule", rule: { name: "rule-shop" } });
  });

  it("an NSG on the gateway subnet filters clients and needs the GatewayManager rule", () => {
    const t = agwNet();
    t.nsgs.push({ id: "nsg-agw", name: "nsg-agw", rules: [] });
    t.vnets[0].subnets[0].nsgId = "nsg-agw";
    expect(fromInternet(t).ok).toBe(false);
    expect(fromClient(t).ok).toBe(true); // AllowVnetInBound
    expect(warnings(t).some((w) => w.includes("GatewayManager"))).toBe(true);
    t.nsgs[0].rules.push(
      { name: "Allow-GatewayManager", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "GatewayManager", destination: "*", destinationPorts: "65200-65535" },
      { name: "Allow-Internet-80", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "Internet", destination: "*", destinationPorts: "80" },
    );
    expect(warnings(t).some((w) => w.includes("GatewayManager"))).toBe(false);
    expect(fromInternet(t).gateway?.status).toBe(200);
  });

  it("validation follows Learn's rules", () => {
    const bad = (fn: (t: Topology) => void, text: string) => { const t = agwNet(); fn(t); expect(errors(t).join("\n")).toContain(text); };
    bad((t) => { t.vms[0].subnetId = "snet-agw"; t.vms[0].privateIp = "10.70.0.20"; }, "dedicated");
    bad((t) => { gw(t).publicIp = undefined; }, "needs a public frontend IP");
    bad((t) => { gw(t).rules[1].priority = 100; }, "unique priority");
    bad((t) => { gw(t).listeners[0].port = 53; }, "Port 53");
    bad((t) => { gw(t).listeners[0].port = 65000; }, "between 1 and 64999");
    bad((t) => { gw(t).probes.push({ name: "p", protocol: "Https", path: "/" }); gw(t).backendSettings[0].probe = "p"; }, "must match");
    bad((t) => { gw(t).listeners[0].hostNames = ["**.contoso.com"]; }, "aren't allowed");
    bad((t) => { gw(t).privateIp = "10.70.0.3"; }, "reserves");
    bad((t) => { t.vnets[0].subnets[0].prefix = "10.70.0.0/29"; gw(t).instances = 3; }, "usable addresses");
    bad((t) => { t.firewalls = [{ id: "fw", name: "afw", subnetId: "snet-web", publicIp: "203.0.113.60" }]; }, "already used by");
  });

  it("adding a VM to a backend pool needs the pool's join action and NIC write", () => {
    const before = agwNet();
    gw(before).backendPools[0].vmIds = ["web01"];
    const after = structuredClone(before);
    gw(after).backendPools[0].vmIds!.push("web02");
    const ops = requiredActions(before, after).map((r) => r.action);
    expect(ops).toContain("Microsoft.Network/applicationGateways/backendAddressPools/join/action");
    expect(ops).toContain("Microsoft.Network/networkInterfaces/write");
    expect(ops).toContain("Microsoft.Network/applicationGateways/write");
  });
});
