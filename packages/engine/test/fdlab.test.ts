import { describe, expect, it } from "vitest";
import { fdEndpointHost, FRONT_DOOR_BACKEND_IP, FRONT_DOOR_IP, frontDoorOriginHealth, INTERNET_SOURCE, parseBicep, parseQuickBuild, parseTerraform, securityVerdict, toBicep, toQuickBuild, toTerraform, validate, walk, type NsgRule, type Topology } from "../src/index";
// The web app's real lab templates.
import { frontDoorLab, frontDoorTemplate } from "../../../apps/web/src/azure/templates";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const host = fdEndpointHost("shop");
const viaFd = (t: Topology) => walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Tcp", port: 80, fqdn: host, http: { method: "GET", uri: "/", headers: { host } } });
const direct = (t: Topology) => walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.100", protocol: "Tcp", port: 80 });
const health = (t: Topology) => frontDoorOriginHealth(t, t.frontDoors![0].originGroups[0]);
const web01 = (t: Topology) => t.vms.find((v) => v.id === "vm-web01")!;
const verdict = (t: Topology, src: string) => securityVerdict(t, web01(t), { srcIp: src, dstIp: "10.70.1.4", protocol: "Tcp", port: 80 }, "Inbound");
const allowFd: NsgRule = { name: "Allow-FrontDoor-80", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "AzureFrontDoor.Backend", destination: "*", destinationPorts: "80" };

describe("lab: Front Door says 504", () => {
  it("starts broken: Front Door answers 504, the origin works from the office", () => {
    const t = frontDoorLab();
    expect(errors(t)).toEqual([]);
    const r = viaFd(t);
    expect(r.gateway?.status).toBe(504);
    expect(health(t)[0].healthy).toBe(false);
    expect(health(t)[0].reason).toMatch(/DenyAllInBound/);
    expect(direct(t).ok).toBe(true);
  });

  it("the question's answer: DenyAllInBound decides TCP 80 from AzureFrontDoor.Backend", () => {
    const v = verdict(frontDoorLab(), FRONT_DOOR_BACKEND_IP);
    expect(v.allowed).toBe(false);
    expect(v.decisive).toMatchObject({ level: "Subnet", decision: { rule: { name: "DenyAllInBound" } } });
  });

  it("allowing the AzureFrontDoor.Backend tag fixes it without opening the origin to the internet", () => {
    const t = frontDoorLab();
    t.nsgs[0].rules.push(allowFd);
    expect(health(t)[0].healthy).toBe(true);
    const r = viaFd(t);
    expect(r.gateway?.status).toBe(200);
    expect(r.gateway?.frontDoor?.origin).toBe("lb-web");
    expect(verdict(t, "198.18.0.20").allowed).toBe(false);
    // Opening port 80 to Internet would also fix Front Door, but the lab's check refuses that.
    const open = frontDoorLab();
    open.nsgs[0].rules.push({ ...allowFd, source: "Internet" });
    expect(health(open)[0].healthy).toBe(true);
    expect(verdict(open, "198.18.0.20").allowed).toBe(true);
  });

  it("closing the side door: only Front Door reaches the origin (the finished gallery template)", () => {
    const t = frontDoorTemplate();
    expect(errors(t)).toEqual([]);
    expect(viaFd(t).gateway?.status).toBe(200);
    expect(direct(t).ok).toBe(false);
    expect(verdict(t, "198.51.100.10").allowed).toBe(false);
  });

  it("the gallery template survives Bicep, Terraform and quick-build round trips", () => {
    const t = frontDoorTemplate();
    const guest = (x: Topology): Topology => ({ ...x, vms: x.vms.map((v) => ({ ...v, listeners: t.vms.find((y) => y.name === v.name)?.listeners })) });
    for (const r of [parseBicep(toBicep(t)), parseTerraform(toTerraform(t)), parseQuickBuild(toQuickBuild(t))]) {
      expect(r.errors).toEqual([]);
      expect(viaFd(guest(r.topology)).gateway?.status).toBe(200);
    }
  });
});
