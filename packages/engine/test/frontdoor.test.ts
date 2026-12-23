import { describe, expect, it } from "vitest";
import { addressMatches, fdEndpointHost, FRONT_DOOR_BACKEND_IP, FRONT_DOOR_IP, frontDoorOriginHealth, INTERNET_SOURCE, matchFdRoute, publicDns, runCommand, selectFdOrigin, toBicep, validate, walk, type FrontDoorProfile, type Topology } from "../src/index";
import { fdNet } from "./fixtures";

const errors = (t: Topology) => validate(t).filter((i) => i.severity === "error").map((i) => `${i.resource}: ${i.message}`);
const host = fdEndpointHost("shop");
const get = (t: Topology, path = "/", port = 80) => walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Tcp", port, fqdn: host, http: { method: "GET", uri: path, headers: { host } } });
const fd = (t: Topology) => t.frontDoors![0];

describe("Front Door: endpoints and route matching", () => {
  it("names endpoints like Front Door and resolves them to the anycast address", () => {
    expect(host).toMatch(/^shop-[a-z0-9]{16}\.z01\.azurefd\.net$/);
    expect(fdEndpointHost("shop")).toBe(host); // stable (TenantReuse)
    const t = fdNet();
    expect(publicDns(t, host)).toEqual({ type: "A", ip: FRONT_DOOR_IP });
    expect(errors(t)).toEqual([]);
  });

  it("matches paths like Learn's table: exact first, then the longest wildcard", () => {
    const p: FrontDoorProfile = { id: "p", name: "p", sku: "Standard_AzureFrontDoor", endpoints: [{ name: "e" }], originGroups: [], routes: [
      { name: "A", endpoint: "e", originGroup: "g", patterns: ["/"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "B", endpoint: "e", originGroup: "g", patterns: ["/*"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "C", endpoint: "e", originGroup: "g", patterns: ["/ab"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "D", endpoint: "e", originGroup: "g", patterns: ["/abc"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "E", endpoint: "e", originGroup: "g", patterns: ["/abc/"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "F", endpoint: "e", originGroup: "g", patterns: ["/abc/*"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "G", endpoint: "e", originGroup: "g", patterns: ["/abc/def"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
      { name: "H", endpoint: "e", originGroup: "g", patterns: ["/path/"], protocols: ["Http"], forwardingProtocol: "MatchRequest" },
    ] };
    const table: [string, string][] = [["/", "A"], ["/a", "B"], ["/ab", "C"], ["/abc", "D"], ["/abzzz", "B"], ["/abc/", "E"], ["/abc/d", "F"], ["/abc/def", "G"], ["/abc/defzzz", "F"], ["/abc/def/ghi", "F"], ["/path", "B"], ["/path/", "H"], ["/path/zzz", "B"]];
    for (const [path, want] of table) {
      const m = matchFdRoute(p, "e", "Http", path);
      expect(m.kind === "route" ? m.route.name : "none", path).toBe(want);
    }
    // Protocol is part of the match; no catch-all means 404.
    expect(matchFdRoute(p, "e", "Https", "/").kind).toBe("no-route");
    const api = { ...p, routes: [{ name: "A", endpoint: "e", originGroup: "g", patterns: ["/api/*"], protocols: ["Http" as const], forwardingProtocol: "MatchRequest" as const }] };
    expect(matchFdRoute(api, "e", "Http", "/other").kind).toBe("no-route");
  });
});

describe("Front Door: requests from the internet", () => {
  it("serves / from the priority-1 load balancer origin, with Front Door as the source", () => {
    const t = fdNet();
    const r = get(t);
    expect(r.ok).toBe(true);
    expect(r.gateway).toMatchObject({ status: 200, frontDoor: { endpoint: "shop", route: "route-web", origin: "lb-uksouth" } });
    expect(r.delivered?.srcIp).toBe(FRONT_DOOR_BACKEND_IP);
    expect(["web1", "web2"]).toContain(r.gateway?.backend);
  });

  it("gives 404 for an unknown host or a path no route matches", () => {
    const t = fdNet();
    const bad = walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Tcp", port: 80, fqdn: "www.example.com" });
    expect(bad.gateway?.status).toBe(404);
    // /assets/* only accepts HTTPS, so an HTTP request falls to route-web's /*.
    expect(get(t, "/assets/logo.png", 80).gateway?.frontDoor?.route).toBe("route-web");
    expect(get(t, "/assets/logo.png", 443).gateway).toMatchObject({ status: 200, frontDoor: { route: "route-assets", origin: "blob" } });
    t.frontDoors![0].routes = t.frontDoors![0].routes.filter((x) => x.name !== "route-web");
    expect(get(t, "/index.html", 443).gateway?.status).toBe(404);
  });

  it("doesn't answer ping or other ports", () => {
    const t = fdNet();
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Icmp" }).ok).toBe(false);
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: FRONT_DOOR_IP, protocol: "Tcp", port: 22, fqdn: host }).ok).toBe(false);
  });

  it("fails over to priority 2 when the primary's probe fails, and round-robins when all fail", () => {
    const t = fdNet();
    // Lock web1/web2 down to the internet minus Front Door: the probe from AzureFrontDoor.Backend is dropped.
    t.nsgs[0].rules = [{ name: "Deny-FrontDoor", priority: 90, direction: "Inbound", access: "Deny", protocol: "Tcp", source: "AzureFrontDoor.Backend", destination: "*", destinationPorts: "80" }, ...t.nsgs[0].rules];
    const h = frontDoorOriginHealth(t, fd(t).originGroups[0]);
    expect(h.map((x) => x.healthy)).toEqual([false, true]);
    expect(h[0].reason).toContain("Deny-FrontDoor");
    const r = get(t);
    expect(r.gateway).toMatchObject({ status: 200, frontDoor: { origin: "agw-ukwest" } });
    // Break the backup too: an empty pool answers 502, so its probe fails as well.
    t.appGateways![0].backendPools[0].vmIds = [];
    const all = frontDoorOriginHealth(t, fd(t).originGroups[0]);
    expect(all.every((x) => !x.healthy)).toBe(true);
    const pick = selectFdOrigin(fd(t).originGroups[0], () => false, "k");
    expect(pick.allDown).toBe(true);
    expect(pick.candidates.map((o) => o.name)).toEqual(["lb-uksouth"]);
    const down = get(t);
    expect(down.gateway?.status).toBe(504);
  });

  it("matches the AzureFrontDoor.Backend tag only for Front Door's range, and Internet for it too", () => {
    const t = fdNet();
    expect(addressMatches(t, "AzureFrontDoor.Backend", FRONT_DOOR_BACKEND_IP)).toBe(true);
    expect(addressMatches(t, "AzureFrontDoor.Backend", "198.51.100.10")).toBe(false);
    expect(addressMatches(t, "Internet", FRONT_DOOR_BACKEND_IP)).toBe(true);
  });

  it("locking the origin to AzureFrontDoor.Backend keeps Front Door working and blocks direct clients", () => {
    const t = fdNet();
    t.nsgs[0].rules = [{ name: "Allow-FrontDoor", priority: 100, direction: "Inbound", access: "Allow", protocol: "Tcp", source: "AzureFrontDoor.Backend", destination: "*", destinationPorts: "80" }];
    expect(get(t).gateway).toMatchObject({ status: 200, frontDoor: { origin: "lb-uksouth" } });
    expect(walk(t, { sourceVmId: INTERNET_SOURCE, destinationIp: "203.0.113.100", protocol: "Tcp", port: 80 }).ok).toBe(false);
  });

  it("passes on a storage origin's 403 when public access is disabled", () => {
    const t = fdNet();
    t.storageAccounts![0].publicNetworkAccess = "Disabled";
    expect(get(t, "/assets/logo.png", 443).gateway?.status).toBe(403);
  });

  it("a VM reaches the endpoint by name over the internet (curl from the terminal)", () => {
    const t = fdNet();
    expect(runCommand(t, "client01", `curl http://${host}/`).trace?.ok).toBe(false); // private subnet: no way out
    t.vnets.find((v) => v.name === "vnet-ukwest")!.subnets.find((s) => s.id === "w-client")!.defaultOutboundAccess = true;
    const r = runCommand(t, "client01", `curl http://${host}/`);
    expect(r.trace?.gateway).toMatchObject({ status: 200, frontDoor: { origin: "lb-uksouth" } });
    const bad = runCommand(t, "client01", `curl https://${host}/assets/x`);
    expect(bad.trace?.gateway?.status).toBe(200);
  });
});

describe("Front Door: validation and export", () => {
  it("refuses disabled probes with two enabled origins, bad priorities, weights and patterns", () => {
    const t = fdNet();
    const p = fd(t);
    p.originGroups[0].probe = undefined;
    p.originGroups[0].origins[0].priority = 6;
    p.originGroups[0].origins[1].weight = 0;
    p.routes[0].patterns = ["/a*b", "/X", "/x"];
    p.routes.push({ name: "route-dup", endpoint: "shop", originGroup: "og-web", patterns: ["/X"], protocols: ["Http"], forwardingProtocol: "MatchRequest" });
    const e = errors(t).join("\n");
    expect(e).toContain("Health probes can only be disabled");
    expect(e).toContain("Priority must be between 1 and 5");
    expect(e).toContain("Weight must be between 1 and 1000");
    expect(e).toContain("wildcard * is only valid at the end");
    expect(e).toContain("duplicates");
    expect(e).toContain("already uses /X");
  });

  it("refuses private origins and duplicate endpoint names", () => {
    const t = fdNet();
    fd(t).originGroups[0].origins[0].hostName = "10.90.1.4";
    t.frontDoors!.push({ id: "afd2", name: "afd-other", sku: "Premium_AzureFrontDoor", endpoints: [{ name: "shop" }], originGroups: [], routes: [] });
    const e = errors(t).join("\n");
    expect(e).toContain("private address");
    expect(e).toContain("already used by afd-shop/shop");
  });

  it("templates export Front Door (see fdiac.test.ts)", () => {
    expect(toBicep(fdNet())).toContain("resource afd_shop 'Microsoft.Cdn/profiles@2024-02-01'");
  });
});
