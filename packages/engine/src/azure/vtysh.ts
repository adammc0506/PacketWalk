// `vtysh` on a VM running a BGP router (FRRouting, as in Learn's tutorial peer-route-server-with-virtual-appliance:
// `router bgp 65001`, `neighbor 10.0.1.4 remote-as 65515`, `network 172.16.1.0/24`, "frr defaults traditional").
// Every answer comes from the same functions as the Route Server and ExpressRoute blades: peerStatuses for
// Route Server sessions, circuitEdge / edgeRoutes for the ExpressRoute MSEEs.

import { circuitEdge, edgeRoutes, erCircuits, MICROSOFT_ASN, peeringAddresses } from "./expressRoute";
import { peerStatuses, ROUTE_SERVER_ASN, routeServerAdvertised, routeServerAt } from "./routeServer";
import type { Topology, Vm } from "./types";

export interface BgpNeighborView {
  ip: string;
  remoteAsn: number;
  /** What the neighbor is in the simulation. */
  kind: "RouteServer" | "ExpressRoute" | "Unknown";
  /** Which Route Server or circuit. */
  owner?: string;
  established: boolean;
  /** Why the session isn't up (PacketWalk's explanation, not FRR's). */
  reason?: string;
  /** Routes received from the neighbor (before this router's own loop check). */
  received: { prefix: string; asPath: number[] }[];
}

/** The router's view of each configured neighbor. */
export function bgpNeighbors(t: Topology, vm: Vm): BgpNeighborView[] {
  const bgp = vm.bgp;
  if (!bgp) return [];
  return bgp.neighbors.map((n): BgpNeighborView => {
    const base = { ip: n.ip, remoteAsn: n.remoteAsn };
    const rs = routeServerAt(t, n.ip);
    if (rs) {
      const st = peerStatuses(t, rs).find((p) => p.peer.peerIp === vm.privateIp);
      if (!st) return { ...base, kind: "RouteServer", owner: rs.name, established: false, received: [], reason: `${rs.name} has no peer with IP ${vm.privateIp}, so it doesn't accept the session. Add the peer on the Route Server's Peers page.` };
      const s = st.sessions.find((x) => x.ip === n.ip);
      const up = s?.state === "Established";
      // Route Server is an eBGP peer: what it advertises reaches the NVA with 65515 first in the AS path.
      return { ...base, kind: "RouteServer", owner: rs.name, established: up, reason: up ? undefined : s?.reason, received: up ? routeServerAdvertised(t, rs).map((r) => ({ prefix: r.prefix, asPath: r.asPath })) : [] };
    }
    const c = erCircuits(t).find((x) => peeringAddresses(x).some((a) => a.microsoft === n.ip));
    if (c) {
      const e = circuitEdge(t, c);
      if (e.vm && e.vm.id !== vm.id) return { ...base, kind: "ExpressRoute", owner: c.name, established: false, received: [], reason: `${c.name}'s MSEE ${n.ip} already peers with ${e.vm.name}.` };
      const s = e.sessions.find((x) => x.microsoftIp === n.ip);
      const up = s?.state === "Established";
      // The ExpressRoute gateway (AS 65515) advertises the VNets to the MSEE, which passes them on behind AS 12076
      // (the AS path keeps 65515; cloudlearning365's ER captures show "12076 65515" for VNet prefixes).
      return { ...base, kind: "ExpressRoute", owner: c.name, established: up, reason: up ? undefined : (s?.reason ?? e.reason), received: up ? edgeRoutes(t, c).map((r) => ({ prefix: r.prefix, asPath: [MICROSOFT_ASN, ROUTE_SERVER_ASN] })) : [] };
    }
    return { ...base, kind: "Unknown", established: false, received: [], reason: `Nothing in this network runs BGP at ${n.ip}. Route Server peer IPs and ExpressRoute MSEE addresses are the BGP speakers PacketWalk simulates.` };
  });
}

export interface BgpTableEntry {
  prefix: string;
  nextHop: string;
  asPath: number[];
  best: boolean;
  local: boolean;
  from?: string;
}

/**
 * The router's BGP table: its own `network` statements plus received routes. Standard eBGP rules (RFC 4271):
 * a route whose AS path holds the router's own ASN is dropped (loop prevention); the shortest AS path wins,
 * then the lowest neighbor address; local routes beat learned ones.
 */
export function bgpTable(t: Topology, vm: Vm): BgpTableEntry[] {
  const bgp = vm.bgp;
  if (!bgp) return [];
  const all: BgpTableEntry[] = bgp.networks.map((n) => ({ prefix: n.prefix, nextHop: n.nextHop ?? "0.0.0.0", asPath: n.asPath ?? [], best: false, local: true }));
  for (const n of bgpNeighbors(t, vm)) {
    for (const r of n.received) {
      if (r.asPath.includes(bgp.asn)) continue;
      all.push({ prefix: r.prefix, nextHop: n.ip, asPath: r.asPath, best: false, local: false, from: n.ip });
    }
  }
  const prefixes = [...new Set(all.map((e) => e.prefix))].sort(comparePrefix);
  const out: BgpTableEntry[] = [];
  for (const p of prefixes) {
    const c = all.filter((e) => e.prefix === p).sort((a, b) => Number(b.local) - Number(a.local) || a.asPath.length - b.asPath.length || ipNum(a.nextHop) - ipNum(b.nextHop));
    c[0].best = true;
    out.push(...c);
  }
  return out;
}

const ipNum = (ip: string) => ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
function comparePrefix(a: string, b: string): number {
  const [ia, la] = a.split("/");
  const [ib, lb] = b.split("/");
  return ipNum(ia) - ipNum(ib) || Number(la) - Number(lb);
}

const pad = (s: string, n: number) => (s.length >= n ? `${s} ` : s + " ".repeat(n - s.length));
const padL = (s: string, n: number) => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const pathText = (p: number[]) => [...p.map(String), "i"].join(" ");

/** The FRR config this router runs (show running-config). */
function runningConfig(vm: Vm): string[] {
  const b = vm.bgp!;
  return [
    "Building configuration...", "", "Current configuration:", "!", "frr version 8.1", "frr defaults traditional", `hostname ${vm.name}`, "!",
    `router bgp ${b.asn}`, ` bgp router-id ${vm.privateIp}`,
    ...b.neighbors.map((n) => ` neighbor ${n.ip} remote-as ${n.remoteAsn}`),
    " !", " address-family ipv4 unicast",
    ...b.networks.map((n) => `  network ${n.prefix}`),
    " exit-address-family", "exit", "!", "end",
  ];
}

function summary(t: Topology, vm: Vm): string[] {
  const b = vm.bgp!;
  const ns = bgpNeighbors(t, vm);
  const lines = [
    "", "IPv4 Unicast Summary (VRF default):", `BGP router identifier ${vm.privateIp}, local AS number ${b.asn} vrf-id 0`, `Peers ${ns.length}`, "",
    `${pad("Neighbor", 16)}V ${padL("AS", 10)}  ${padL("Up/Down", 8)} ${padL("State/PfxRcd", 13)} ${padL("PfxSnt", 7)}`,
  ];
  for (const n of ns) {
    const rcd = n.received.filter((r) => !r.asPath.includes(b.asn)).length;
    lines.push(`${pad(n.ip, 16)}4 ${padL(String(n.remoteAsn), 10)}  ${padL(n.established ? "00:05:12" : "never", 8)} ${padL(n.established ? String(rcd) : "Active", 13)} ${padL(n.established ? String(b.networks.length) : "0", 7)}`);
  }
  lines.push("", `Total number of neighbors ${ns.length}`);
  const notes = ns.filter((n) => !n.established && n.reason).map((n) => `# PacketWalk: ${n.ip} is down. ${n.reason}`);
  return [...lines, ...(notes.length ? ["", ...notes] : [])];
}

function table(t: Topology, vm: Vm, entries: BgpTableEntry[]): string[] {
  const b = vm.bgp!;
  const head = [
    `BGP table version is ${entries.length}, local router ID is ${vm.privateIp}, vrf id 0`, `Default local pref 100, local AS ${b.asn}`,
    "Status codes:  s suppressed, d damped, h history, * valid, > best, = multipath,", "               i internal, r RIB-failure, S Stale, R Removed",
    "Origin codes:  i - IGP, e - EGP, ? - incomplete", "",
    `   ${pad("Network", 17)}${pad("Next Hop", 20)}${padL("Metric", 6)} ${padL("LocPrf", 6)} ${padL("Weight", 6)} Path`,
  ];
  let last = "";
  const rows = entries.map((e) => {
    const net = e.prefix === last ? "" : e.prefix;
    last = e.prefix;
    return `${e.best ? "*>" : "* "} ${pad(net, 17)}${pad(e.nextHop, 20)}${padL(e.local ? "0" : "", 6)} ${padL("", 6)} ${padL(e.local ? "32768" : "0", 6)} ${pathText(e.asPath)}`;
  });
  const n = new Set(entries.map((e) => e.prefix)).size;
  return [...head, ...rows, "", `Displayed  ${n} routes and ${entries.length} total paths`];
}

export const VTYSH_COMMANDS = [
  "show ip bgp summary",
  "show ip bgp",
  "show ip bgp neighbors <ip> advertised-routes",
  "show ip bgp neighbors <ip> routes",
  "show running-config",
];

/** Run one vtysh command (`vtysh -c "<command>"`). */
export function vtyshCommand(t: Topology, vm: Vm, command: string): string[] {
  const c = command.trim().replace(/\s+/g, " ").toLowerCase().replace(/^show bgp /, "show ip bgp ").replace(/^sh /, "show ").replace(/^show run$/, "show running-config");
  if (c === "show ip bgp summary" || c === "show bgp summary") return summary(t, vm);
  if (c === "show ip bgp" || c === "show bgp" || c === "show ip bgp ipv4 unicast") return table(t, vm, bgpTable(t, vm));
  if (c === "show running-config") return runningConfig(vm);
  const m = /^show ip bgp neighbors (\S+) (advertised-routes|routes|received-routes)$/.exec(c);
  if (m) {
    const n = bgpNeighbors(t, vm).find((x) => x.ip === m[1]);
    if (!n) return [`% No such neighbor or address family`];
    if (m[2] === "received-routes") return [`% Inbound soft reconfiguration not enabled (try: show ip bgp neighbors ${n.ip} routes)`];
    if (!n.established) return [`% BGP session with ${n.ip} isn't established`, "", `# PacketWalk: ${n.reason ?? "the session is down."}`];
    if (m[2] === "routes") return table(t, vm, bgpTable(t, vm).filter((e) => e.from === n.ip));
    // A BGP speaker advertises its best path for each prefix, except to the neighbor it learned it from.
    return table(t, vm, bgpTable(t, vm).filter((e) => e.best && e.from !== n.ip));
  }
  return [`% Unknown command: ${command.trim()}`, `Simulated vtysh commands: ${VTYSH_COMMANDS.join("; ")}`];
}

/** `vtysh -c "<cmd>" [-c "<cmd>" ...]` on a VM. */
export function runVtysh(t: Topology, vm: Vm, args: string[]): string[] {
  if (!vm.bgp) return ["vtysh: command not found", "", `# PacketWalk: ${vm.name} doesn't run a BGP router (FRRouting). Configure one under the VM's Networking > BGP router.`];
  const cmds: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "-c") cmds.push(args[++i] ?? "");
  if (!cmds.length) return [`Interactive vtysh isn't simulated. Run one command at a time, for example: vtysh -c "show ip bgp summary"`, `Simulated commands: ${VTYSH_COMMANDS.join("; ")}`];
  return cmds.flatMap((c, i) => [...(i ? [""] : []), ...vtyshCommand(t, vm, c)]);
}
