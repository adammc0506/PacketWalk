import { describe, expect, it } from "vitest";
import { bgpNeighbors, bgpTable, runCommand } from "../src/index";
import { erNet, rsNet } from "./fixtures";

const out = (r: { lines: string[] }) => r.lines.join("\n");

describe("vtysh", () => {
  it("shows Route Server sessions, received and sent prefix counts", () => {
    const t = rsNet();
    const s = out(runCommand(t, "nva", 'vtysh -c "show ip bgp summary"'));
    expect(s).toMatch(/local AS number 65001/);
    // rs-hub advertises vnet-hub plus the two spokes that use it as remote gateway.
    expect(s).toMatch(/10\.0\.1\.4\s+4\s+65515\s+00:05:12\s+3\s+2/);
    expect(s).toMatch(/10\.0\.1\.5\s+4\s+65515/);
    expect(s).not.toMatch(/Active/);
  });

  it("explains a session that is down (ASN mismatch on the Route Server peer)", () => {
    const t = rsNet();
    t.routeServers![0].peers[0].peerAsn = 65010;
    const s = out(runCommand(t, "nva", "vtysh -c 'show ip bgp summary'"));
    expect(s).toMatch(/never\s+Active/);
    expect(s).toMatch(/# PacketWalk: 10\.0\.1\.4 is down\. .*remote AS mismatch/);
    t.routeServers![0].peers = [];
    expect(bgpNeighbors(t, t.vms.find((v) => v.id === "nva")!)[0].reason).toMatch(/no peer with IP 10\.0\.2\.4/);
  });

  it("lists the BGP table with local routes best and ECMP-like duplicates from both instances", () => {
    const t = rsNet();
    const nva = t.vms.find((v) => v.id === "nva")!;
    const tab = bgpTable(t, nva);
    // 10.1.0.0/16 is both a local network and learned from rs-hub: local wins.
    const spoke = tab.filter((e) => e.prefix === "10.1.0.0/16");
    expect(spoke[0]).toMatchObject({ local: true, best: true });
    expect(spoke.filter((e) => !e.local).map((e) => e.nextHop)).toEqual(["10.0.1.4", "10.0.1.5"]);
    const hub = tab.filter((e) => e.prefix === "10.0.0.0/16");
    expect(hub.map((e) => [e.nextHop, e.best])).toEqual([["10.0.1.4", true], ["10.0.1.5", false]]);
    const s = out(runCommand(t, "nva", 'vtysh -c "show ip bgp"'));
    expect(s).toMatch(/\*> 10\.0\.0\.0\/16\s+10\.0\.1\.4\s+.*0 65515 i/);
    expect(s).toMatch(/\*> 10\.1\.0\.0\/16\s+0\.0\.0\.0\s+0\s+32768 i/);
  });

  it("neighbor advertised-routes and routes, running-config, unknown commands", () => {
    const t = rsNet();
    const adv = out(runCommand(t, "nva", 'vtysh -c "show ip bgp neighbors 10.0.1.4 advertised-routes"'));
    expect(adv).toMatch(/10\.1\.0\.0\/16/);
    expect(adv).not.toMatch(/10\.0\.0\.0\/16/); // its best path came from 10.0.1.4, so it isn't sent back
    const rcv = out(runCommand(t, "nva", 'vtysh -c "show ip bgp neighbors 10.0.1.5 routes"'));
    expect(rcv).toMatch(/10\.0\.0\.0\/16\s+10\.0\.1\.5/);
    expect(rcv).not.toMatch(/10\.0\.1\.4/);
    const cfg = out(runCommand(t, "nva", 'vtysh -c "show running-config"'));
    expect(cfg).toMatch(/router bgp 65001\n bgp router-id 10\.0\.2\.4\n neighbor 10\.0\.1\.4 remote-as 65515/);
    expect(cfg).toMatch(/  network 10\.2\.0\.0\/16/);
    expect(out(runCommand(t, "nva", 'vtysh -c "show foo"'))).toMatch(/% Unknown command/);
    expect(out(runCommand(t, "nva", "vtysh"))).toMatch(/Interactive vtysh isn't simulated/);
  });

  it("machines without a BGP router don't have vtysh; help lists it only on routers", () => {
    const t = rsNet();
    expect(out(runCommand(t, "vm1", 'vtysh -c "show ip bgp summary"'))).toMatch(/vtysh: command not found/);
    expect(out(runCommand(t, "vm1", "help"))).not.toMatch(/vtysh/);
    expect(out(runCommand(t, "nva", "help"))).toMatch(/vtysh -c/);
  });

  it("an ExpressRoute customer edge sees the MSEEs as AS 12076 with the VNets behind 12076 65515", () => {
    const t = erNet();
    const s = out(runCommand(t, "ce01", 'vtysh -c "show ip bgp summary"'));
    expect(s).toMatch(/172\.16\.0\.2\s+4\s+12076\s+00:05:12\s+2\s+1/);
    const tab = out(runCommand(t, "ce01", 'vtysh -c "show ip bgp"'));
    expect(tab).toMatch(/10\.0\.0\.0\/16\s+172\.16\.0\.2\s+.*12076 65515 i/);
    expect(tab).toMatch(/10\.1\.0\.0\/16/); // the spoke via gateway transit
    t.erCircuits![0].providerState = "NotProvisioned";
    expect(out(runCommand(t, "ce01", 'vtysh -c "show ip bgp summary"'))).toMatch(/hasn't provisioned er-london/);
  });
});
