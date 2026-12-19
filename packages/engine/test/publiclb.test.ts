import { describe, expect, it } from "vitest";
import { INTERNET_SOURCE, deployTemplate, parseBicep, parseQuickBuild, parseTerraform, toBicep, toQuickBuild, toTerraform, validate, walk, type Topology } from "../src/index";
import { publicLbLab as lab } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => i.message);
const warnings = (t: Topology) => validate(t).filter((i) => i.severity === "warning").map((i) => i.message);
const fromInternet = (t: Topology, port: number | undefined = 80, protocol: "Tcp" | "Icmp" = "Tcp") =>
  walk(t, { sourceVmId: INTERNET_SOURCE, sourceIp: "198.51.100.10", destinationIp: "203.0.113.100", protocol, port: protocol === "Icmp" ? undefined : port });

describe("public load balancer", () => {
  it("validates and sends internet traffic to a backend, keeping the client's IP", () => {
    const t = lab();
    expect(errors(t)).toEqual([]);
    const tr = fromInternet(t);
    expect(tr.ok).toBe(true);
    expect(tr.delivered!.srcIp).toBe("198.51.100.10");
    expect(["10.90.1.4", "10.90.1.5"]).toContain(tr.delivered!.dstIp);
    expect(fromInternet(t, 443).summary).toMatch(/No load-balancing rule/);
  });

  it("is closed unless an NSG on the backend's subnet or NIC allows the traffic", () => {
    const noNsg = lab();
    delete noNsg.vnets[0].subnets[0].nsgId;
    expect(warnings(noNsg).some((w) => /closed to inbound/.test(w))).toBe(true);
    const tr = fromInternet(noNsg);
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/no NSG/);
    // An NSG with only the default rules denies the internet (DenyAllInBound).
    const defaults = lab();
    defaults.nsgs[0].rules = [];
    const d = fromInternet(defaults);
    expect(d.ok).toBe(false);
    expect(d.steps.some((s) => s.kind === "nsg" && /DenyAllInBound/.test(s.detail))).toBe(true);
  });

  it("answers ping itself while a backend is probed up, unreachable when all are down", () => {
    const t = lab();
    t.nsgs[0].rules = [];
    // Pings are handled by the load balancer, so the NSG's DenyAllInBound doesn't matter.
    expect(fromInternet(t, undefined, "Icmp").summary).toMatch(/answers ping itself/);
    const down = lab({ probes: [{ name: "probe-80", protocol: "Tcp", port: 81 }] });
    const p = fromInternet(down, undefined, "Icmp");
    expect(p.ok).toBe(false);
    expect(p.summary).toMatch(/Destination host unreachable/);
    expect(fromInternet(lab({ rules: [] }), undefined, "Icmp").summary).toMatch(/goes unanswered/);
  });

  it("a default route to a firewall on the backend subnet breaks the reply (asymmetric routing)", () => {
    const t = lab();
    t.routeTables.push({ id: "rt", name: "rt-web", routes: [{ name: "default-to-fw", prefix: "0.0.0.0/0", nextHopType: "VirtualAppliance", nextHopIp: t.firewalls![0].privateIp ?? "10.0.1.4" }] });
    t.vnets[0].subnets[0].routeTableId = "rt";
    const tr = fromInternet(t);
    expect(tr.ok).toBe(false);
    expect(tr.summary).toMatch(/Asymmetric routing/);
    expect(tr.steps.at(-1)!.detail).toMatch(/afw-hub/);
  });

  it("refuses mixed frontends, HA ports, duplicate public IPs and two public load balancers on one NIC", () => {
    const mixed = lab();
    mixed.loadBalancers![0].frontends.push({ name: "fe-priv", subnetId: "snet-web", privateIp: "10.90.1.20" });
    expect(errors(mixed).some((e) => /either public or internal/.test(e))).toBe(true);
    const ha = lab({ rules: [{ name: "ha", frontend: "fe-pub", backendPool: "pool-web", probe: "probe-80", protocol: "All", frontendPort: 0, backendPort: 0 }] });
    expect(errors(ha).some((e) => /only available on internal/.test(e))).toBe(true);
    const dupIp = lab({ frontends: [{ name: "fe-pub", publicIp: "203.0.113.10" }] });
    expect(errors(dupIp).some((e) => /already used by afw-hub/.test(e))).toBe(true);
    const two = lab();
    two.loadBalancers!.push({ ...structuredClone(two.loadBalancers![0]), id: "plb2", name: "lb-pub2", frontends: [{ name: "fe-pub", publicIp: "203.0.113.101" }] });
    expect(errors(two).some((e) => /only one public and one internal/.test(e))).toBe(true);
    expect(errors(lab({ frontends: [{ name: "fe-pub", publicIp: "10.0.0.9" }] })).some((e) => /private address/.test(e))).toBe(true);
  });

  it("exports to Bicep and Terraform with a Standard public IP, and imports back", () => {
    const t = lab();
    const bicep = toBicep(t);
    expect(bicep).toMatch(/publicIPAddress: \{ id: pip_lb_pub_fe_pub\.id \}|publicIPAddress: \{ id: pip/);
    expect(bicep).toContain("'lb-pub-fe-pub-pip'");
    const tf = toTerraform(t);
    expect(tf).toContain('name                = "lb-pub-fe-pub-pip"');
    expect(tf).toMatch(/public_ip_address_id = azurerm_public_ip\./);
    for (const back of [parseBicep(bicep), parseTerraform(tf)]) {
      expect(back.errors).toEqual([]);
      const lb = back.topology!.loadBalancers![0];
      expect(lb.frontends[0].subnetId).toBeUndefined();
      expect(lb.frontends[0].publicIp).toMatch(/^203\.0\.113\./);
      expect(lb.backendPools[0].vmIds.length).toBe(2);
      expect(errors(back.topology!)).toEqual([]);
    }
  });

  it("quick-build writes and reads public load balancers", () => {
    const qb = toQuickBuild(lab());
    expect(qb).toMatch(/lb lb-pub public ip 203\.0\.113\.100 backends web1,web2 probe tcp\/80 rule tcp\/80/);
    const r = parseQuickBuild("vnet v 10.1.0.0/16\nsubnet v/s 10.1.1.0/24 nsg n\nnsg n\nrule n allow-http 100 in allow tcp Internet * 80\nvm v/s w1 listen tcp/80\nlb lbp public backends w1 probe tcp/80 rule tcp/80");
    expect(r.errors).toEqual([]);
    expect(r.topology.loadBalancers![0].frontends[0].publicIp).toBe("203.0.113.100");
  });

  it("deploying keeps the public IP Azure already gave the frontend", () => {
    const t = lab();
    const tpl = parseBicep(toBicep(t)).topology!;
    const r = deployTemplate(t, tpl, { mode: "Incremental" });
    expect(r.errors).toEqual([]);
    expect(r.after.loadBalancers![0].frontends[0].publicIp).toBe("203.0.113.100");
    expect(r.changes.filter((c) => c.change !== "NoChange" && c.change !== "Ignore")).toEqual([]);
  });
});
