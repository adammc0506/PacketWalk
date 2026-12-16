import { describe, expect, it } from "vitest";
import { runCommand } from "../src/index";
import { hubAndSpoke, withSpokeRouting } from "./fixtures";

const out = (r: { lines: string[] }) => r.lines.join("\n");

describe("terminal", () => {
  it("pings within peered VNets and fails spoke to spoke without routing", () => {
    const t = hubAndSpoke();
    expect(out(runCommand(t, "web", "ping 10.0.1.4"))).toMatch(/4 received, 0% packet loss/);
    const bad = runCommand(t, "web", "ping 10.2.1.4");
    expect(bad.trace?.ok).toBe(false);
    expect(out(bad)).toMatch(/100% packet loss/);
    expect(out(bad)).toMatch(/# PacketWalk:/);
  });

  it("Test-NetConnection reports TcpTestSucceeded on Windows only", () => {
    const t = withSpokeRouting(hubAndSpoke());
    t.vms = t.vms.map((v) => (v.id === "web" ? { ...v, os: "Windows" as const } : v));
    expect(out(runCommand(t, "web", "Test-NetConnection 10.2.1.4 -Port 443"))).toMatch(/TcpTestSucceeded : True/);
    expect(out(runCommand(t, "web", "tnc 10.2.1.4 -Port 22"))).toMatch(/TcpTestSucceeded : False/);
    expect(out(runCommand(t, "app", "Test-NetConnection 10.1.1.4 -Port 80"))).toMatch(/command not found/);
  });

  it("curl separates refused from timed out", () => {
    const t = withSpokeRouting(hubAndSpoke());
    expect(out(runCommand(t, "web", "curl https://10.2.1.4/"))).toMatch(/Hello from app02/);
    expect(out(runCommand(t, "web", "curl http://10.2.1.4/"))).toMatch(/Connection refused/);
    expect(out(runCommand(hubAndSpoke(), "web", "curl https://10.2.1.4/"))).toMatch(/Timeout was reached/);
  });

  it("Azure-provided DNS resolves names only within the same VNet", () => {
    const t = hubAndSpoke();
    t.vnets[1].subnets.push({ id: "s1-b", name: "snet-b", prefix: "10.1.2.0/24" });
    t.vms.push({ id: "web2", name: "web02", subnetId: "s1-b", privateIp: "10.1.2.4" });
    expect(out(runCommand(t, "web", "nslookup web02"))).toMatch(/Address: 10\.1\.2\.4/);
    const cross = out(runCommand(t, "web", "nslookup app02"));
    expect(cross).toMatch(/NXDOMAIN/);
    expect(cross).toMatch(/private DNS zone/);
    expect(out(runCommand(t, "web", "curl https://app02/"))).toMatch(/Could not resolve host/);
  });

  it("traceroute shows only forwarding appliances", () => {
    const t = withSpokeRouting(hubAndSpoke());
    const r = out(runCommand(t, "web", "traceroute 10.2.1.4"));
    expect(r).toMatch(/ 1 {2}10\.0\.1\.4/);
    expect(r).toMatch(/ 2 {2}10\.2\.1\.4/);
  });

  it("ip addr shows the address and prefix", () => {
    expect(out(runCommand(hubAndSpoke(), "web", "ip addr"))).toMatch(/inet 10\.1\.1\.4\/24/);
  });
});
