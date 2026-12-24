// Quick-build: a few lines of text become a topology, and a topology becomes text again.
//
//   vnet hub 10.0.0.0/16
//   subnet hub/snet-nva 10.0.1.0/24
//   vm hub/snet-nva nva01 linux forwarding
//   peer hub spoke1 forwarded
//
// Statements are separated by new lines or ";". "#" starts a comment. Keywords are case
// insensitive; names are kept as written. Statements can come in any order: references (a
// subnet's NSG, a VM's subnet) are resolved after everything is read. The result still goes
// through `validate`, so Azure's own rules (overlaps, reserved names, sizes) apply as usual.

import { assignIps } from "./model";
import { nextPublicIp, usedPublicIps } from "./loadBalancer";
import { nextNatPublicIp } from "./natGateway";
import { DNS_RESOLVER_DELEGATION } from "./resolver";
import { nextRouteServerPublicIp, ROUTE_SERVER_ASN } from "./routeServer";
import { nextVpnPublicIp, VPN_GATEWAY_ASN, VPN_SKUS } from "./vpnGateway";
import { circuitServiceKey, ER_GATEWAY_SKUS, ER_PROVIDERS } from "./expressRoute";
import type { ErCircuitTier, ErGatewaySku, ExpressRouteCircuit, FdOrigin, FdOriginGroup, FdProtocol, FdRoute, FrontDoorProfile } from "./types";
import type { BgpNetwork, DnsForwardingRule, DnsForwardingRuleset, DnsResolver, RouteServer, LocalNetworkGateway, VpnConnection, VpnGateway, VpnGatewaySku } from "./types";
import type { AgwProtocol, AppGateway, NatGateway, LoadBalancer, Listener, LbProbeProtocol, NextHopType, NsgProtocol, NsgRule, PeeringLink, Route, Topology, Vm, WafExclusion, WafPolicy, WafRuleSet } from "./types";
import { emptyTopology } from "./types";
import { isCidr, isIp } from "./validate";

export interface QuickBuildError {
  line: number;
  statement: string;
  message: string;
}

export interface QuickBuildResult {
  topology: Topology;
  errors: QuickBuildError[];
}

/** One line per statement, shown in the UI's help. */
export const QUICK_BUILD_SYNTAX: { syntax: string; example: string }[] = [
  { syntax: "vnet <name> <cidr>[,<cidr>…] [dns <ip>,…]", example: "vnet hub 10.0.0.0/16" },
  { syntax: "subnet <vnet>/<name> <cidr> [nsg <nsg>] [rt <route table>] [delegate dnsresolvers]", example: "subnet spoke1/snet-web 10.1.1.0/24 rt rt-spoke1" },
  { syntax: "vm <vnet>/<subnet> <name> [linux|windows] [ip <ip>] [listen tcp/80,udp/53] [forwarding] [noping] [nsg <nsg>]", example: "vm spoke1/snet-web web01 windows listen tcp/80" },
  { syntax: "peer <vnet> <vnet> [forwarded] [oneway] [transit|transit-only] [useremote (oneway only)]", example: "peer hub spoke1 forwarded transit" },
  { syntax: "nsg <name>", example: "nsg nsg-web" },
  { syntax: "rule <nsg> <name> <priority> <in|out> <allow|deny> <tcp|udp|icmp|*> <source> <destination> <ports>", example: "rule nsg-web allow-http 100 in allow tcp * * 80" },
  { syntax: "rt <name>", example: "rt rt-spoke1" },
  { syntax: "route <rt> <name> <prefix> <appliance <ip>|internet|none|vnetlocal|gateway>", example: "route rt-spoke1 default 0.0.0.0/0 appliance 10.0.1.4" },
  { syntax: "nat <name> [<vnet>/<subnet>[,<subnet>…]] [ips <count>|ip <ip>,…] [idle <minutes>]", example: "nat ng-spoke1 spoke1/snet-web,snet-app" },
  { syntax: "waf <name> [prevention|detection] [ruleset drs2.2|drs2.1|crs3.2] [off] [disable <rule id>,…] [exclude arg|header|cookie:<name>,…] [blockip <ip|cidr>,…]", example: "waf waf-shop prevention exclude arg:search" },
  { syntax: "agw <name> <vnet>/<subnet> [private <ip>] [public <ip>] [instances <n>] [waf <policy>] backends <vm|ip>,… [backend http|https/<port>] [probe /<path>] listen [private:]http|https/<port>[@<host>,…] …", example: "agw agw-web hub/snet-agw backends web01,web02 listen http/80" },
  { syntax: "resolver <name> <vnet> [in [<endpoint>:]<subnet>[@<ip>]] [out [<endpoint>:]<subnet>] … (endpoint subnets are delegated for you)", example: "resolver dnspr-hub hub in snet-dns-in out snet-dns-out" },
  { syntax: "ruleset <name> <resolver>/<outbound endpoint>[,<endpoint>] [link [<link>:]<vnet>,…]", example: "ruleset frs-hub dnspr-hub/snet-dns-out link hub,spoke1" },
  { syntax: "fwd <ruleset> <domain> <ip>[:<port>],… [name <rule>] [disabled]", example: "fwd frs-hub corp.contoso.com 10.100.1.4" },
  { syntax: "rs <name> <vnet> [ip <public ip>] [branchtobranch] [peer [<name>:]<ip>@<asn>,…] (uses the vnet's RouteServerSubnet)", example: "rs rs-hub hub peer nva01:10.0.2.4@65001" },
  { syntax: "bgp <vm> asn <asn> [neighbor <ip>[@<remote asn>],…] [network <prefix>[@<next hop>][:<asn>-<asn>…],…]", example: "bgp nva01 asn 65001 neighbor 10.0.1.4,10.0.1.5 network 10.1.0.0/16,10.2.0.0/16" },
  { syntax: "vpngw <name> <vnet> [sku <sku>] [activeactive] [bgp] [asn <asn>] [ip <public ip>[,<ip>]] (uses the vnet's GatewaySubnet)", example: "vpngw vgw-hub hub bgp" },
  { syntax: "lgw <name> <ip|vpngw> [prefixes <cidr>,…] [bgp <asn>@<peer ip>]", example: "lgw lgw-branch vgw-branch prefixes 192.168.0.0/16" },
  { syntax: "s2s <name> <vpngw> <lgw> key <shared key> [bgp]", example: "s2s cn-hub-to-branch vgw-hub lgw-branch key PacketWalk123" },
  { syntax: "erc <name> <peering location> [bw <mbps>] [tier local|standard|premium] [unlimited] [provisioned] [peering <asn>:<primary /30>,<secondary /30>] [vlan <id>] [peeringoff]", example: "erc er-london London provisioned peering 65020:172.16.0.0/30,172.16.0.4/30" },
  { syntax: "ergw <name> <vnet> [sku <sku>] (uses the vnet's GatewaySubnet)", example: "ergw ergw-hub hub" },
  { syntax: "erconn <name> <ergw> <circuit>", example: "erconn cn-hub-er ergw-hub er-london" },
  { syntax: "afd <name> [premium] [endpoint <name>,…] (a Front Door profile; the endpoint defaults to the profile's name)", example: "afd afd-shop endpoint shop" },
  { syntax: "afdgroup <profile>/<group> [probe http|https[/<path>]] [get] [interval <s>] [noprobe] [samples <n>/<required>] [latency <ms>]", example: "afdgroup afd-shop/og-web probe http/health interval 30" },
  { syntax: "afdorigin <profile>/<group> <name> <host|ip> [priority 1-5] [weight 1-1000] [http <port>] [https <port>] [hostheader <host>] [disabled] (creates the group if needed)", example: "afdorigin afd-shop/og-web lb-uksouth 203.0.113.100 priority 1" },
  { syntax: "afdroute <profile>/<route> <endpoint> <group> [patterns /*,/images/*] [protocols http,https] [forward http|https|match] [disabled]", example: "afdroute afd-shop/route-web shop og-web forward http" },
  { syntax: "lb <name> <vnet>/<subnet>|public [ip <ip>] backends <vm>,… probe <tcp|http|https>/<port>[/path] rule <tcp|udp>/<port>[:<backend port>]|haports … [nosnat] [outbound tcp|udp|all[/<ports>]] [natrule tcp|udp/<port>[:<backend port>]@<vm>] [natpool tcp|udp/<start>-<end>:<backend port>]", example: "lb lb-web spoke1/snet-lb backends web01,web02 probe tcp/80 rule tcp/80" },
];

interface Stmt { line: number; text: string; words: string[] }

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

function statements(text: string): Stmt[] {
  const out: Stmt[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const noComment = raw.replace(/#.*$/, "");
    for (const part of noComment.split(";")) {
      const t = part.trim();
      if (t) out.push({ line: i + 1, text: t, words: t.split(/\s+/) });
    }
  });
  return out;
}

const PROTOCOLS: Record<string, NsgProtocol> = { tcp: "Tcp", udp: "Udp", icmp: "Icmp", "*": "*", any: "*" };
const DIRECTIONS: Record<string, "Inbound" | "Outbound"> = { in: "Inbound", inbound: "Inbound", out: "Outbound", outbound: "Outbound" };
const HOPS: Record<string, NextHopType> = { appliance: "VirtualAppliance", virtualappliance: "VirtualAppliance", nva: "VirtualAppliance", internet: "Internet", none: "None", vnetlocal: "VnetLocal", gateway: "VirtualNetworkGateway", virtualnetworkgateway: "VirtualNetworkGateway" };

/** A forwarding rule name from its domain: "corp.contoso.com." -> "corp-contoso-com" (Learn: must begin with a letter). */
export function defaultRuleName(domainName: string): string {
  const base = domainName.replace(/\.$/, "").replace(/[^A-Za-z0-9_-]+/g, "-") || "wildcard";
  return /^[A-Za-z]/.test(base) ? base : `rule-${base}`;
}

/** Parse quick-build text. Errors carry the line; the topology holds whatever parsed cleanly. */
export function parseQuickBuild(text: string): QuickBuildResult {
  const t = emptyTopology();
  const errors: QuickBuildError[] = [];
  const err = (s: Stmt, message: string) => errors.push({ line: s.line, statement: s.text, message });
  const vnetByName = new Map<string, string>();
  const nsgByName = new Map<string, string>();
  const rtByName = new Map<string, string>();
  const okName = (s: Stmt, n: string | undefined, what: string): n is string => {
    if (!n) { err(s, `Missing ${what} name.`); return false; }
    if (!NAME_RE.test(n)) { err(s, `"${n}" isn't a valid ${what} name: use letters, numbers, ".", "_" or "-".`); return false; }
    return true;
  };
  const resolveSubnet = (s: Stmt, ref: string) => {
    const [vn, sn, extra] = ref.split("/");
    if (!vn || !sn || extra !== undefined) { err(s, `"${ref}" should be <vnet>/<subnet>.`); return undefined; }
    const vid = vnetByName.get(vn.toLowerCase());
    const vnet = t.vnets.find((v) => v.id === vid);
    if (!vnet) { err(s, `No vnet called "${vn}".`); return undefined; }
    const subnet = vnet.subnets.find((x) => x.name.toLowerCase() === sn.toLowerCase());
    if (!subnet) { err(s, `vnet "${vnet.name}" has no subnet called "${sn}".`); return undefined; }
    return { vnet, subnet };
  };

  const stmts = statements(text);
  // Pass 1: things other statements refer to by name.
  for (const s of stmts) {
    const [kw, name, ...rest] = s.words;
    switch (kw.toLowerCase()) {
      case "vnet": {
        if (!okName(s, name, "vnet")) break;
        if (vnetByName.has(name.toLowerCase())) { err(s, `vnet "${name}" is defined twice.`); break; }
        const spaces = (rest[0] ?? "").split(",").filter(Boolean);
        if (!spaces.length) { err(s, "A vnet needs at least one address space, e.g. 10.0.0.0/16."); break; }
        const bad = spaces.filter((c) => !isCidr(c));
        if (bad.length) { err(s, `Not a CIDR range: ${bad.join(", ")}.`); break; }
        let dnsServers: string[] | undefined;
        if (rest[1]?.toLowerCase() === "dns") {
          dnsServers = (rest[2] ?? "").split(",").filter(Boolean);
          const badIp = dnsServers.filter((ip) => !isIp(ip));
          if (!dnsServers.length || badIp.length) { err(s, `"dns" needs IP addresses, e.g. dns 10.0.1.4.`); break; }
        } else if (rest[1] !== undefined) { err(s, `Unexpected "${rest.slice(1).join(" ")}".`); break; }
        const id = `qb-vnet-${slug(name)}`;
        vnetByName.set(name.toLowerCase(), id);
        t.vnets.push({ id, name, addressSpaces: spaces, subnets: [], ...(dnsServers ? { dnsServers } : {}) });
        break;
      }
      case "nsg":
        if (!okName(s, name, "NSG")) break;
        if (nsgByName.has(name.toLowerCase())) { err(s, `NSG "${name}" is defined twice.`); break; }
        if (rest.length) { err(s, `Unexpected "${rest.join(" ")}": add rules with "rule ${name} …".`); break; }
        nsgByName.set(name.toLowerCase(), `qb-nsg-${slug(name)}`);
        t.nsgs.push({ id: `qb-nsg-${slug(name)}`, name, rules: [] });
        break;
      case "rt":
      case "routetable":
      case "route-table":
        if (!okName(s, name, "route table")) break;
        if (rtByName.has(name.toLowerCase())) { err(s, `Route table "${name}" is defined twice.`); break; }
        if (rest.length) { err(s, `Unexpected "${rest.join(" ")}": add routes with "route ${name} …".`); break; }
        rtByName.set(name.toLowerCase(), `qb-rt-${slug(name)}`);
        t.routeTables.push({ id: `qb-rt-${slug(name)}`, name, routes: [] });
        break;
    }
  }
  // Pass 2: subnets (VMs need them), then everything else.
  for (const s of stmts) {
    const [kw, ref, prefix, ...opts] = s.words;
    if (kw.toLowerCase() !== "subnet") continue;
    const [vn, sn, extra] = (ref ?? "").split("/");
    if (!vn || !sn || extra !== undefined) { err(s, `Write the subnet as <vnet>/<name>, e.g. subnet hub/default 10.0.0.0/24.`); continue; }
    if (!okName(s, sn, "subnet")) continue;
    const vnet = t.vnets.find((v) => v.id === vnetByName.get(vn.toLowerCase()));
    if (!vnet) { err(s, `No vnet called "${vn}". Define it with "vnet ${vn} <cidr>".`); continue; }
    if (vnet.subnets.some((x) => x.name.toLowerCase() === sn.toLowerCase())) { err(s, `Subnet "${sn}" is defined twice in ${vnet.name}.`); continue; }
    if (!prefix || !isCidr(prefix)) { err(s, `Subnet "${sn}" needs a CIDR range, e.g. 10.0.1.0/24.`); continue; }
    const subnet: Topology["vnets"][number]["subnets"][number] = { id: `qb-snet-${slug(vnet.name)}-${slug(sn)}`, name: sn, prefix };
    for (let i = 0; i < opts.length; i += 2) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1];
      if (k === "nsg") {
        if (!v || !nsgByName.has(v.toLowerCase())) { err(s, `No NSG called "${v ?? ""}".`); continue; }
        subnet.nsgId = nsgByName.get(v.toLowerCase());
      } else if (k === "rt" || k === "routetable" || k === "route-table") {
        if (!v || !rtByName.has(v.toLowerCase())) { err(s, `No route table called "${v ?? ""}".`); continue; }
        subnet.routeTableId = rtByName.get(v.toLowerCase());
      } else if (k === "delegate") {
        if (!v || !/^(microsoft\.network\/)?dnsresolvers$/i.test(v)) { err(s, `"delegate" takes dnsresolvers (Microsoft.Network/dnsResolvers is the only delegation simulated).`); continue; }
        subnet.delegations = [DNS_RESOLVER_DELEGATION];
      } else { err(s, `Unknown subnet option "${opts[i]}" (use nsg, rt or delegate).`); break; }
    }
    vnet.subnets.push(subnet);
  }

  for (const s of stmts) {
    const w = s.words;
    switch (w[0].toLowerCase()) {
      case "vnet": case "nsg": case "rt": case "routetable": case "route-table": case "subnet": case "lb": case "nat": case "agw": case "waf": case "resolver": case "ruleset": case "fwd": case "rs": case "bgp": case "vpngw": case "lgw": case "s2s": case "erc": case "ergw": case "erconn": case "afd": case "afdgroup": case "afdorigin": case "afdroute":
        break;
      case "vm": {
        const [, ref, name, ...opts] = w;
        if (!ref || !okName(s, name, "VM")) break;
        if (t.vms.some((v) => v.name.toLowerCase() === name.toLowerCase())) { err(s, `VM "${name}" is defined twice.`); break; }
        const loc = resolveSubnet(s, ref);
        if (!loc) break;
        const vm: Vm = { id: `qb-vm-${slug(name)}`, name, os: "Linux", subnetId: loc.subnet.id };
        let bad = false;
        for (let i = 0; i < opts.length && !bad; i++) {
          const k = opts[i].toLowerCase();
          if (k === "linux") vm.os = "Linux";
          else if (k === "windows") vm.os = "Windows";
          else if (k === "forwarding" || k === "ipforwarding") vm.ipForwarding = true;
          else if (k === "noping") vm.blocksIcmp = true;
          else if (k === "ip") {
            const ip = opts[++i];
            if (!ip || !isIp(ip)) { err(s, `"ip" needs an address, e.g. ip 10.0.1.10.`); bad = true; } else vm.privateIp = ip;
          } else if (k === "nsg") {
            const n = opts[++i];
            if (!n || !nsgByName.has(n.toLowerCase())) { err(s, `No NSG called "${n ?? ""}".`); bad = true; } else vm.nicNsgId = nsgByName.get(n.toLowerCase());
          } else if (k === "listen") {
            const listeners: Listener[] = [];
            for (const p of (opts[++i] ?? "").split(",").filter(Boolean)) {
              const m = /^(?:(tcp|udp)\/)?(\d{1,5})$/i.exec(p);
              const port = m ? Number(m[2]) : 0;
              if (!m || port < 1 || port > 65535) { err(s, `"${p}" isn't a port: use tcp/443 or udp/53.`); bad = true; break; }
              listeners.push({ protocol: (m[1] ?? "tcp").toLowerCase() === "udp" ? "Udp" : "Tcp", port });
            }
            if (!listeners.length && !bad) { err(s, `"listen" needs ports, e.g. listen tcp/80,tcp/443.`); bad = true; }
            vm.listeners = [...(vm.listeners ?? []), ...listeners];
          } else { err(s, `Unknown VM option "${opts[i]}".`); bad = true; }
        }
        if (!bad) t.vms.push(vm);
        break;
      }
      case "peer": {
        const [, a, b, ...opts] = w;
        const va = t.vnets.find((v) => v.id === vnetByName.get((a ?? "").toLowerCase()));
        const vb = t.vnets.find((v) => v.id === vnetByName.get((b ?? "").toLowerCase()));
        if (!va || !vb) { err(s, `Peer two defined vnets: peer <vnet> <vnet>. ${!va ? `"${a ?? ""}"` : `"${b ?? ""}"`} isn't one.`); break; }
        if (va.id === vb.id) { err(s, "A vnet can't be peered with itself."); break; }
        const has = (o: string) => opts.some((x) => x.toLowerCase() === o);
        const unknown = opts.filter((o) => !["forwarded", "oneway", "transit", "transit-only", "useremote"].includes(o.toLowerCase()));
        if (unknown.length) { err(s, `Unknown peering option "${unknown[0]}" (use forwarded, oneway, transit, transit-only or useremote).`); break; }
        const oneway = has("oneway");
        // Gateway transit: the first vnet holds the Route Server. Two-way "transit" also makes the second
        // vnet use it (useRemoteGateways); "transit-only" just allows it. Oneway: transit or useremote on that link.
        if (!oneway && has("useremote")) { err(s, `"useremote" is for oneway peerings; for both directions write "peer <hub> <spoke> transit".`); break; }
        if (has("transit") && has("transit-only")) { err(s, `Use "transit" or "transit-only", not both.`); break; }
        const fwd = has("forwarded");
        const pairs = oneway ? [[va, vb]] : [[va, vb], [vb, va]];
        for (const [l, r] of pairs) {
          if (t.peerings.some((p) => p.localVnetId === l.id && p.remoteVnetId === r.id)) { err(s, `${l.name} is already peered to ${r.name}.`); continue; }
          const p: PeeringLink = { id: `qb-peer-${slug(l.name)}-${slug(r.name)}`, name: `${l.name}-to-${r.name}`, localVnetId: l.id, remoteVnetId: r.id };
          if (fwd) p.allowForwardedTraffic = true;
          if (l === va && (has("transit") || has("transit-only"))) p.allowGatewayTransit = true;
          if (l === va && oneway && has("useremote")) p.useRemoteGateways = true;
          if (l === vb && has("transit")) p.useRemoteGateways = true;
          t.peerings.push(p);
        }
        break;
      }
      case "rule": {
        const [, nsgName, name, prio, dir, access, proto, src, dst, ports, ...extra] = w;
        const nsg = t.nsgs.find((n) => n.id === nsgByName.get((nsgName ?? "").toLowerCase()));
        if (!nsg) { err(s, `No NSG called "${nsgName ?? ""}".`); break; }
        if (ports === undefined || extra.length) { err(s, "Write rules as: rule <nsg> <name> <priority> <in|out> <allow|deny> <protocol> <source> <destination> <ports>."); break; }
        if (!okName(s, name, "rule")) break;
        const priority = Number(prio);
        const direction = DIRECTIONS[dir.toLowerCase()];
        const protocol = PROTOCOLS[proto.toLowerCase()];
        const acc = access.toLowerCase() === "allow" ? "Allow" : access.toLowerCase() === "deny" ? "Deny" : undefined;
        if (!Number.isInteger(priority)) { err(s, `Priority "${prio}" isn't a number.`); break; }
        if (!direction) { err(s, `Direction "${dir}" should be in or out.`); break; }
        if (!acc) { err(s, `Access "${access}" should be allow or deny.`); break; }
        if (!protocol) { err(s, `Protocol "${proto}" should be tcp, udp, icmp or *.`); break; }
        // Priority range, port syntax and duplicates are left to validate(), which has Azure's rules.
        const rule: NsgRule = { name, priority, direction, access: acc, protocol, source: src, destination: dst, destinationPorts: ports };
        nsg.rules.push(rule);
        break;
      }
      case "route": {
        const [, rtName, name, prefix, hop, ip, ...extra] = w;
        const rt = t.routeTables.find((r) => r.id === rtByName.get((rtName ?? "").toLowerCase()));
        if (!rt) { err(s, `No route table called "${rtName ?? ""}".`); break; }
        if (!okName(s, name, "route")) break;
        if (!prefix || !isCidr(prefix)) { err(s, `Route "${name}" needs a destination prefix, e.g. 0.0.0.0/0.`); break; }
        const nextHopType = HOPS[(hop ?? "").toLowerCase()];
        if (!nextHopType) { err(s, `Next hop "${hop ?? ""}" should be appliance <ip>, internet, none, vnetlocal or gateway.`); break; }
        const route: Route = { name, prefix, nextHopType };
        if (nextHopType === "VirtualAppliance") {
          if (!ip || !isIp(ip)) { err(s, `A virtual appliance hop needs its IP, e.g. appliance 10.0.1.4.`); break; }
          route.nextHopIp = ip;
          if (extra.length) { err(s, `Unexpected "${extra.join(" ")}".`); break; }
        } else if (ip !== undefined) { err(s, `Unexpected "${[ip, ...extra].join(" ")}": only appliance takes an IP.`); break; }
        rt.routes.push(route);
        break;
      }
      default:
        err(s, `Unknown statement "${w[0]}". Start with vnet, subnet, vm, peer, nsg, rule, rt, route, lb, nat, waf, agw, resolver, ruleset, fwd, rs, bgp, vpngw, lgw, s2s, erc, ergw, erconn, afd, afdgroup, afdorigin or afdroute.`);
    }
  }
  // Route Servers: in the vnet's RouteServerSubnet; peers default to the name of the VM with that IP.
  for (const s of stmts) {
    const [kw, name, vn, ...opts] = s.words;
    if (kw.toLowerCase() !== "rs") continue;
    if (!okName(s, name, "Route Server")) continue;
    if ((t.routeServers ?? []).some((r) => r.name.toLowerCase() === name.toLowerCase())) { err(s, `Route Server "${name}" is defined twice.`); continue; }
    const vnet = t.vnets.find((v) => v.id === vnetByName.get((vn ?? "").toLowerCase()));
    if (!vnet) { err(s, `Write Route Servers as: rs <name> <vnet> …; "${vn ?? ""}" isn't a vnet.`); continue; }
    const sub = vnet.subnets.find((x) => x.name === "RouteServerSubnet");
    if (!sub) { err(s, `A Route Server needs a subnet named RouteServerSubnet (/26 or larger): subnet ${vnet.name}/RouteServerSubnet <cidr>.`); continue; }
    const rs: RouteServer = { id: `qb-rs-${slug(name)}`, name, subnetId: sub.id, publicIp: "", peers: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1];
      if (k === "ip") {
        if (!v || !isIp(v)) { err(s, `"ip" needs a public address, e.g. ip 203.0.113.200.`); bad = true; } else rs.publicIp = v;
        i++;
      } else if (k === "branchtobranch" || k === "b2b") rs.branchToBranch = true;
      else if (k === "peer" || k === "peers") {
        for (const item of (v ?? "").split(",").filter(Boolean)) {
          const m = /^(?:([A-Za-z0-9][A-Za-z0-9._-]*):)?(\d+\.\d+\.\d+\.\d+)@(\d+)$/.exec(item);
          if (!m || !isIp(m[2])) { err(s, `"${item}" should be [<name>:]<ip>@<asn>, e.g. nva01:10.0.2.4@65001.`); bad = true; break; }
          const pname = m[1] ?? t.vms.find((x) => x.privateIp === m[2])?.name ?? `peer-${m[2].replace(/\./g, "-")}`;
          rs.peers.push({ name: pname, peerIp: m[2], peerAsn: Number(m[3]) });
        }
        if (!v && !bad) { err(s, `"peer" needs [<name>:]<ip>@<asn>, e.g. peer 10.0.2.4@65001.`); bad = true; }
        i++;
      } else { err(s, `Unknown Route Server option "${opts[i]}" (use ip, branchtobranch or peer).`); bad = true; }
    }
    if (bad) continue;
    if (!rs.publicIp) rs.publicIp = nextRouteServerPublicIp(usedPublicIps(t));
    (t.routeServers ??= []).push(rs);
  }
  // VPN gateways (in the vnet's GatewaySubnet), then local network gateways (an IP, or a VPN gateway's
  // name for its first public IP), then site-to-site connections.
  for (const s of stmts) {
    const [kw, name, vn, ...opts] = s.words;
    if (kw.toLowerCase() !== "vpngw") continue;
    if (!okName(s, name, "VPN gateway")) continue;
    if ((t.vpnGateways ?? []).some((g) => g.name.toLowerCase() === name.toLowerCase())) { err(s, `VPN gateway "${name}" is defined twice.`); continue; }
    const vnet = t.vnets.find((v) => v.id === vnetByName.get((vn ?? "").toLowerCase()));
    if (!vnet) { err(s, `Write VPN gateways as: vpngw <name> <vnet> …; "${vn ?? ""}" isn't a vnet.`); continue; }
    if (!vnet.subnets.some((x) => x.name === "GatewaySubnet")) { err(s, `A VPN gateway needs a subnet named GatewaySubnet (/27 or larger): subnet ${vnet.name}/GatewaySubnet <cidr>.`); continue; }
    const gw: VpnGateway = { id: `qb-vgw-${slug(name)}`, name, vnetId: vnet.id, sku: "VpnGw1AZ", publicIps: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1];
      if (k === "sku") {
        const sku = (Object.keys(VPN_SKUS) as VpnGatewaySku[]).find((x) => x.toLowerCase() === (v ?? "").toLowerCase());
        if (!sku) { err(s, `"sku" needs one of ${Object.keys(VPN_SKUS).join(", ")}.`); bad = true; } else gw.sku = sku;
        i++;
      } else if (k === "activeactive" || k === "active-active") gw.activeActive = true;
      else if (k === "bgp") gw.enableBgp = true;
      else if (k === "asn") {
        if (!v || !/^\d+$/.test(v)) { err(s, `"asn" needs a number, e.g. asn 65010.`); bad = true; } else gw.asn = Number(v);
        i++;
      } else if (k === "ip" || k === "ips") {
        const ips = (v ?? "").split(",").filter(Boolean);
        if (!ips.length || ips.some((x) => !isIp(x))) { err(s, `"ip" needs public addresses, e.g. ip 203.0.113.220.`); bad = true; } else gw.publicIps = ips;
        i++;
      } else { err(s, `Unknown VPN gateway option "${opts[i]}" (use sku, activeactive, bgp, asn or ip).`); bad = true; }
    }
    if (bad) continue;
    const want = gw.activeActive ? 2 : 1;
    while (gw.publicIps.length < want) gw.publicIps.push(nextVpnPublicIp(new Set([...usedPublicIps(t), ...gw.publicIps])));
    (t.vpnGateways ??= []).push(gw);
  }
  for (const s of stmts) {
    const [kw, name, target, ...opts] = s.words;
    if (kw.toLowerCase() !== "lgw") continue;
    if (!okName(s, name, "local network gateway")) continue;
    if ((t.localNetworkGateways ?? []).some((g) => g.name.toLowerCase() === name.toLowerCase())) { err(s, `Local network gateway "${name}" is defined twice.`); continue; }
    const byGw = (t.vpnGateways ?? []).find((g) => g.name.toLowerCase() === (target ?? "").toLowerCase());
    const gatewayIp = byGw ? byGw.publicIps[0] : target;
    if (!gatewayIp || !isIp(gatewayIp)) { err(s, `Write local network gateways as: lgw <name> <ip|vpngw> …; "${target ?? ""}" is neither an IP nor a VPN gateway.`); continue; }
    const lng: LocalNetworkGateway = { id: `qb-lgw-${slug(name)}`, name, gatewayIp, addressPrefixes: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      i++;
      if (k === "prefixes" || k === "prefix") {
        const ps = v.split(",").filter(Boolean);
        if (!ps.length || ps.some((x) => !isCidr(x))) { err(s, `"prefixes" needs CIDRs, e.g. prefixes 192.168.0.0/16.`); bad = true; } else lng.addressPrefixes = ps;
      } else if (k === "bgp") {
        const m = /^(\d+)@(\d+\.\d+\.\d+\.\d+)$/.exec(v);
        if (!m || !isIp(m[2])) { err(s, `"bgp" needs <asn>@<peer ip>, e.g. bgp 65020@192.168.255.30.`); bad = true; } else lng.bgp = { asn: Number(m[1]), peerIp: m[2] };
      } else { err(s, `Unknown local network gateway option "${opts[i - 1]}" (use prefixes or bgp).`); bad = true; }
    }
    if (bad) continue;
    (t.localNetworkGateways ??= []).push(lng);
  }
  for (const s of stmts) {
    const [kw, name, gwName, lgwName, ...opts] = s.words;
    if (kw.toLowerCase() !== "s2s") continue;
    if (!okName(s, name, "connection")) continue;
    if ((t.vpnConnections ?? []).some((c) => c.name.toLowerCase() === name.toLowerCase())) { err(s, `Connection "${name}" is defined twice.`); continue; }
    const gw = (t.vpnGateways ?? []).find((g) => g.name.toLowerCase() === (gwName ?? "").toLowerCase());
    const lng = (t.localNetworkGateways ?? []).find((g) => g.name.toLowerCase() === (lgwName ?? "").toLowerCase());
    if (!gw) { err(s, `No VPN gateway called "${gwName ?? ""}". Write connections as: s2s <name> <vpngw> <lgw> key <shared key>.`); continue; }
    if (!lng) { err(s, `No local network gateway called "${lgwName ?? ""}".`); continue; }
    const c: VpnConnection = { id: `qb-cn-${slug(name)}`, name, vpnGatewayId: gw.id, localNetworkGatewayId: lng.id, sharedKey: "" };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      if (k === "key") {
        if (!opts[i + 1]) { err(s, `"key" needs the pre-shared key, e.g. key PacketWalk123.`); bad = true; } else c.sharedKey = opts[i + 1];
        i++;
      } else if (k === "bgp") c.enableBgp = true;
      else { err(s, `Unknown connection option "${opts[i]}" (use key or bgp).`); bad = true; }
    }
    if (bad) continue;
    if (!c.sharedKey) { err(s, `A connection needs a pre-shared key: … key <shared key>.`); continue; }
    (t.vpnConnections ??= []).push(c);
  }
  // ExpressRoute: circuits (the simulated provider; "provisioned" = the provider has done its part), gateways in
  // the vnet's GatewaySubnet, then connections.
  for (const s of stmts) {
    const [kw, name, loc, ...opts] = s.words;
    if (kw.toLowerCase() !== "erc") continue;
    if (!okName(s, name, "ExpressRoute circuit")) continue;
    if ((t.erCircuits ?? []).some((c) => c.name.toLowerCase() === name.toLowerCase())) { err(s, `ExpressRoute circuit "${name}" is defined twice.`); continue; }
    if (!loc) { err(s, "Write ExpressRoute circuits as: erc <name> <peering location> …"); continue; }
    const id = `qb-erc-${slug(name)}`;
    const c: ExpressRouteCircuit = { id, name, serviceProvider: ER_PROVIDERS[0], peeringLocation: loc, bandwidthMbps: 1000, tier: "Standard", family: "MeteredData", serviceKey: circuitServiceKey(id), providerState: "NotProvisioned" };
    let vlan: number | undefined;
    let off = false;
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      if (k === "bw" || k === "bandwidth") {
        if (!/^\d+$/.test(v)) { err(s, `"bw" needs the bandwidth in Mbps, e.g. bw 1000.`); bad = true; } else c.bandwidthMbps = Number(v);
        i++;
      } else if (k === "tier") {
        const tier = (["Local", "Standard", "Premium"] as ErCircuitTier[]).find((x) => x.toLowerCase() === v.toLowerCase());
        if (!tier) { err(s, `"tier" needs local, standard or premium.`); bad = true; } else c.tier = tier;
        i++;
      } else if (k === "unlimited") c.family = "UnlimitedData";
      else if (k === "metered") c.family = "MeteredData";
      else if (k === "provisioned") c.providerState = "Provisioned";
      else if (k === "peering") {
        const m = /^(\d+):([\d./]+),([\d./]+)$/.exec(v);
        if (!m || !isCidr(m[2]) || !isCidr(m[3])) { err(s, `"peering" needs <asn>:<primary /30>,<secondary /30>, e.g. peering 65020:172.16.0.0/30,172.16.0.4/30.`); bad = true; } else c.privatePeering = { peerAsn: Number(m[1]), primaryPrefix: m[2], secondaryPrefix: m[3], vlanId: 100 };
        i++;
      } else if (k === "vlan") {
        if (!/^\d+$/.test(v)) { err(s, `"vlan" needs a VLAN id, e.g. vlan 100.`); bad = true; } else vlan = Number(v);
        i++;
      } else if (k === "peeringoff") off = true;
      else { err(s, `Unknown ExpressRoute circuit option "${opts[i]}" (use bw, tier, unlimited, provisioned, peering, vlan or peeringoff).`); bad = true; }
    }
    if (bad) continue;
    if ((vlan !== undefined || off) && !c.privatePeering) { err(s, `"vlan" and "peeringoff" go with "peering".`); continue; }
    if (c.privatePeering) {
      if (vlan !== undefined) c.privatePeering.vlanId = vlan;
      if (off) c.privatePeering.state = "Disabled";
    }
    (t.erCircuits ??= []).push(c);
  }
  for (const s of stmts) {
    const [kw, name, vn, ...opts] = s.words;
    if (kw.toLowerCase() !== "ergw") continue;
    if (!okName(s, name, "ExpressRoute gateway")) continue;
    if ((t.erGateways ?? []).some((g) => g.name.toLowerCase() === name.toLowerCase())) { err(s, `ExpressRoute gateway "${name}" is defined twice.`); continue; }
    const vnet = t.vnets.find((v) => v.id === vnetByName.get((vn ?? "").toLowerCase()));
    if (!vnet) { err(s, `Write ExpressRoute gateways as: ergw <name> <vnet> …; "${vn ?? ""}" isn't a vnet.`); continue; }
    if (!vnet.subnets.some((x) => x.name === "GatewaySubnet")) { err(s, `An ExpressRoute gateway needs a subnet named GatewaySubnet (/27 or larger): subnet ${vnet.name}/GatewaySubnet <cidr>.`); continue; }
    let sku: ErGatewaySku = "ErGw1AZ";
    if (opts.length) {
      const found = opts[0].toLowerCase() === "sku" ? (Object.keys(ER_GATEWAY_SKUS) as ErGatewaySku[]).find((x) => x.toLowerCase() === (opts[1] ?? "").toLowerCase()) : undefined;
      if (!found || opts.length > 2) { err(s, `Use: ergw <name> <vnet> [sku ${Object.keys(ER_GATEWAY_SKUS).join("|")}].`); continue; }
      sku = found;
    }
    (t.erGateways ??= []).push({ id: `qb-ergw-${slug(name)}`, name, vnetId: vnet.id, sku });
  }
  for (const s of stmts) {
    const [kw, name, gwName, cName, ...rest] = s.words;
    if (kw.toLowerCase() !== "erconn") continue;
    if (!okName(s, name, "connection")) continue;
    if ([...(t.erConnections ?? []), ...(t.vpnConnections ?? [])].some((c) => c.name.toLowerCase() === name.toLowerCase())) { err(s, `Connection "${name}" is defined twice.`); continue; }
    const gw = (t.erGateways ?? []).find((g) => g.name.toLowerCase() === (gwName ?? "").toLowerCase());
    const c = (t.erCircuits ?? []).find((x) => x.name.toLowerCase() === (cName ?? "").toLowerCase());
    if (!gw) { err(s, `No ExpressRoute gateway called "${gwName ?? ""}". Write connections as: erconn <name> <ergw> <circuit>.`); continue; }
    if (!c) { err(s, `No ExpressRoute circuit called "${cName ?? ""}".`); continue; }
    if (rest.length) { err(s, `Unexpected "${rest.join(" ")}": write connections as erconn <name> <ergw> <circuit>.`); continue; }
    (t.erConnections ??= []).push({ id: `qb-cn-${slug(name)}`, name, erGatewayId: gw.id, circuitId: c.id });
  }
  // Front Door: profiles (with endpoints), origin groups, origins (which create their group with the portal's default
  // probe if it isn't declared), then routes.
  const fdProfile = (s: Stmt, n: string) => {
    const p = (t.frontDoors ?? []).find((x) => x.name.toLowerCase() === n.toLowerCase());
    if (!p) err(s, `No Front Door profile called "${n}" (declare it with afd ${n}).`);
    return p;
  };
  const fdSplit = (s: Stmt, ref: string | undefined, what: string) => {
    const [pn, cn, extra] = (ref ?? "").split("/");
    if (!pn || !cn || extra !== undefined) { err(s, `"${ref ?? ""}" should be <profile>/<${what}>.`); return undefined; }
    if (!NAME_RE.test(cn)) { err(s, `"${cn}" isn't a valid ${what} name.`); return undefined; }
    const p = fdProfile(s, pn);
    return p ? { p, name: cn } : undefined;
  };
  for (const s of stmts) {
    const [kw, name, ...opts] = s.words;
    if (kw.toLowerCase() !== "afd") continue;
    if (!okName(s, name, "Front Door profile")) continue;
    if ((t.frontDoors ?? []).some((x) => x.name.toLowerCase() === name.toLowerCase())) { err(s, `Front Door profile "${name}" is defined twice.`); continue; }
    const p: FrontDoorProfile = { id: `qb-afd-${slug(name)}`, name, sku: "Standard_AzureFrontDoor", endpoints: [], originGroups: [], routes: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      if (k === "premium") p.sku = "Premium_AzureFrontDoor";
      else if (k === "standard") p.sku = "Standard_AzureFrontDoor";
      else if (k === "endpoint" || k === "endpoints") {
        const eps = (opts[++i] ?? "").split(",").filter(Boolean);
        if (!eps.length || eps.some((e) => !NAME_RE.test(e))) { err(s, `"endpoint" needs endpoint names, e.g. endpoint shop.`); bad = true; } else p.endpoints.push(...eps.map((e) => ({ name: e })));
      } else { err(s, `Unknown Front Door option "${opts[i]}" (use premium or endpoint).`); bad = true; }
    }
    if (bad) continue;
    if (!p.endpoints.length) p.endpoints.push({ name });
    (t.frontDoors ??= []).push(p);
  }
  const DEFAULT_FD_PROBE = { path: "/", protocol: "Http" as const, method: "HEAD" as const, intervalSeconds: 100 };
  for (const s of stmts) {
    const [kw, ref, ...opts] = s.words;
    if (kw.toLowerCase() !== "afdgroup") continue;
    const r = fdSplit(s, ref, "group");
    if (!r) continue;
    if (r.p.originGroups.some((g) => g.name.toLowerCase() === r.name.toLowerCase())) { err(s, `Origin group "${r.name}" is defined twice.`); continue; }
    const g: FdOriginGroup = { name: r.name, probe: { ...DEFAULT_FD_PROBE }, origins: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      if (k === "probe") {
        const m = /^(https?)(\/.*)?$/i.exec(v);
        if (!m) { err(s, `"probe" needs http or https and an optional path, e.g. probe http/health.`); bad = true; } else g.probe = { ...g.probe ?? DEFAULT_FD_PROBE, protocol: m[1].toLowerCase() === "https" ? "Https" : "Http", path: m[2] ?? "/" };
        i++;
      } else if (k === "get" || k === "head") { if (g.probe) g.probe.method = k === "get" ? "GET" : "HEAD"; }
      else if (k === "interval") {
        if (!/^\d+$/.test(v)) { err(s, `"interval" needs seconds, e.g. interval 30.`); bad = true; } else if (g.probe) g.probe.intervalSeconds = Number(v);
        i++;
      } else if (k === "noprobe") g.probe = undefined;
      else if (k === "samples") {
        const m = /^(\d+)\/(\d+)$/.exec(v);
        if (!m) { err(s, `"samples" needs <sample size>/<successful samples required>, e.g. samples 4/3.`); bad = true; } else { g.sampleSize = Number(m[1]); g.successfulSamplesRequired = Number(m[2]); }
        i++;
      } else if (k === "latency") {
        if (!/^\d+$/.test(v)) { err(s, `"latency" needs milliseconds, e.g. latency 50.`); bad = true; } else if (Number(v)) g.additionalLatencyMs = Number(v);
        i++;
      } else { err(s, `Unknown origin group option "${opts[i]}" (use probe, get, interval, noprobe, samples or latency).`); bad = true; }
    }
    if (bad) continue;
    if (opts.some((o) => o.toLowerCase() === "noprobe") && opts.some((o) => ["probe", "get", "interval"].includes(o.toLowerCase()))) { err(s, `"noprobe" can't go with probe settings.`); continue; }
    r.p.originGroups.push(g);
  }
  for (const s of stmts) {
    const [kw, ref, name, host, ...opts] = s.words;
    if (kw.toLowerCase() !== "afdorigin") continue;
    const r = fdSplit(s, ref, "group");
    if (!r || !okName(s, name, "origin")) continue;
    if (!host) { err(s, "Write origins as: afdorigin <profile>/<group> <name> <host or IP> …"); continue; }
    let g = r.p.originGroups.find((x) => x.name.toLowerCase() === r.name.toLowerCase());
    if (!g) { g = { name: r.name, probe: { ...DEFAULT_FD_PROBE }, origins: [] }; r.p.originGroups.push(g); }
    if (g.origins.some((o) => o.name.toLowerCase() === name.toLowerCase())) { err(s, `Origin "${name}" is defined twice in ${g.name}.`); continue; }
    const o: FdOrigin = { name, hostName: host };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      const n = () => { if (!/^\d+$/.test(v)) { err(s, `"${k}" needs a number.`); bad = true; return undefined; } i++; return Number(v); };
      if (k === "priority") { const x = n(); if (x !== undefined && x !== 1) o.priority = x; }
      else if (k === "weight") { const x = n(); if (x !== undefined && x !== 50) o.weight = x; }
      else if (k === "http") { const x = n(); if (x !== undefined && x !== 80) o.httpPort = x; }
      else if (k === "https") { const x = n(); if (x !== undefined && x !== 443) o.httpsPort = x; }
      else if (k === "hostheader") { if (!v) { err(s, `"hostheader" needs a host name.`); bad = true; } else if (v !== host) o.originHostHeader = v; i++; }
      else if (k === "disabled") o.enabled = false;
      else { err(s, `Unknown origin option "${opts[i]}" (use priority, weight, http, https, hostheader or disabled).`); bad = true; }
    }
    if (bad) continue;
    g.origins.push(o);
  }
  for (const s of stmts) {
    const [kw, ref, epName, groupName, ...opts] = s.words;
    if (kw.toLowerCase() !== "afdroute") continue;
    const r = fdSplit(s, ref, "route");
    if (!r) continue;
    if (r.p.routes.some((x) => x.name.toLowerCase() === r.name.toLowerCase())) { err(s, `Route "${r.name}" is defined twice.`); continue; }
    const ep = r.p.endpoints.find((e) => e.name.toLowerCase() === (epName ?? "").toLowerCase());
    const g = r.p.originGroups.find((x) => x.name.toLowerCase() === (groupName ?? "").toLowerCase());
    if (!ep) { err(s, `${r.p.name} has no endpoint called "${epName ?? ""}". Write routes as: afdroute <profile>/<route> <endpoint> <group> ….`); continue; }
    if (!g) { err(s, `${r.p.name} has no origin group called "${groupName ?? ""}".`); continue; }
    const route: FdRoute = { name: r.name, endpoint: ep.name, originGroup: g.name, patterns: ["/*"], protocols: ["Http", "Https"], forwardingProtocol: "MatchRequest" };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      if (k === "patterns" || k === "pattern") {
        const ps = v.split(",").filter(Boolean);
        if (!ps.length) { err(s, `"patterns" needs paths, e.g. patterns /*,/images/*.`); bad = true; } else route.patterns = ps;
        i++;
      } else if (k === "protocols" || k === "protocol") {
        const ps = v.split(",").filter(Boolean).map((x) => (x.toLowerCase() === "http" ? "Http" : x.toLowerCase() === "https" ? "Https" : undefined));
        if (!ps.length || ps.some((x) => !x)) { err(s, `"protocols" needs http, https or http,https.`); bad = true; } else route.protocols = [...new Set(ps as FdProtocol[])];
        i++;
      } else if (k === "forward") {
        const f = ({ http: "HttpOnly", https: "HttpsOnly", match: "MatchRequest" } as const)[v.toLowerCase() as "http"];
        if (!f) { err(s, `"forward" needs http, https or match.`); bad = true; } else route.forwardingProtocol = f;
        i++;
      } else if (k === "disabled") route.enabled = false;
      else { err(s, `Unknown route option "${opts[i]}" (use patterns, protocols, forward or disabled).`); bad = true; }
    }
    if (bad) continue;
    r.p.routes.push(route);
  }
  // BGP routers on VMs (in-guest config, like FRR's router bgp / neighbor / network).
  for (const s of stmts) {
    const [kw, name, ...opts] = s.words;
    if (kw.toLowerCase() !== "bgp") continue;
    const vm = t.vms.find((x) => x.name.toLowerCase() === (name ?? "").toLowerCase());
    if (!vm) { err(s, `No VM called "${name ?? ""}". Write BGP routers as: bgp <vm> asn <asn> neighbor <ip>,… network <prefix>,….`); continue; }
    if (vm.bgp) { err(s, `${vm.name} already has a BGP router.`); continue; }
    let asn: number | undefined;
    const neighbors: { ip: string; remoteAsn: number }[] = [];
    const networks: BgpNetwork[] = [];
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      i++;
      if (k === "asn" || k === "as") {
        if (!/^\d+$/.test(v)) { err(s, `"asn" needs a number, e.g. asn 65001.`); bad = true; } else asn = Number(v);
      } else if (k === "neighbor" || k === "neighbors") {
        for (const item of v.split(",").filter(Boolean)) {
          const m = /^(\d+\.\d+\.\d+\.\d+)(?:@(\d+))?$/.exec(item);
          if (!m || !isIp(m[1])) { err(s, `"${item}" should be <ip>[@<remote asn>] (the remote ASN defaults to the Route Server's ${ROUTE_SERVER_ASN}).`); bad = true; break; }
          neighbors.push({ ip: m[1], remoteAsn: m[2] ? Number(m[2]) : ROUTE_SERVER_ASN });
        }
      } else if (k === "network" || k === "networks") {
        for (const item of v.split(",").filter(Boolean)) {
          const m = /^([^@:]+)(?:@([^:]+))?(?::(\d+(?:-\d+)*))?$/.exec(item);
          if (!m || !isCidr(m[1]) || (m[2] && !isIp(m[2]))) { err(s, `"${item}" should be <prefix>[@<next hop>][:<asn>-<asn>…], e.g. 10.1.0.0/16.`); bad = true; break; }
          const n: BgpNetwork = { prefix: m[1] };
          if (m[2]) n.nextHop = m[2];
          if (m[3]) n.asPath = m[3].split("-").map(Number);
          networks.push(n);
        }
      } else { err(s, `Unknown BGP option "${opts[i - 1]}" (use asn, neighbor or network).`); bad = true; }
    }
    if (bad) continue;
    if (asn === undefined) { err(s, `A BGP router needs its ASN, e.g. bgp ${vm.name} asn 65001 ….`); continue; }
    vm.bgp = { asn, neighbors, networks };
  }
  // Last: load balancers, whose backends are VMs. One frontend "fe", one pool "pool", one probe "probe".
  for (const s of stmts) {
    const [kw, name, ref, ...opts] = s.words;
    if (kw.toLowerCase() !== "lb") continue;
    if (!okName(s, name, "load balancer")) continue;
    if ((t.loadBalancers ?? []).some((l) => l.name.toLowerCase() === name.toLowerCase())) { err(s, `Load balancer "${name}" is defined twice.`); continue; }
    if (!ref) { err(s, "Write load balancers as: lb <name> <vnet>/<subnet> backends <vm>,… probe tcp/<port> rule tcp/<port>."); continue; }
    // "public" instead of <vnet>/<subnet> makes a public load balancer (simulated public IP unless "ip" gives one).
    const isPublic = ref.toLowerCase() === "public";
    const loc = isPublic ? undefined : resolveSubnet(s, ref);
    if (!isPublic && !loc) continue;
    const lb: LoadBalancer = { id: `qb-lb-${slug(name)}`, name, frontends: [isPublic ? { name: "fe" } : { name: "fe", subnetId: loc!.subnet.id }], backendPools: [{ name: "pool", vmIds: [] }], probes: [], rules: [] };
    let bad = false;
    let nosnat = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1];
      if (k === "ip") {
        if (!v || !isIp(v)) { err(s, `"ip" needs an address, e.g. ip ${isPublic ? "203.0.113.100" : "10.0.2.10"}.`); bad = true; } else if (isPublic) lb.frontends[0].publicIp = v; else lb.frontends[0].privateIp = v;
        i++;
      } else if (k === "backends") {
        for (const n of (v ?? "").split(",").filter(Boolean)) {
          const vm = t.vms.find((x) => x.name.toLowerCase() === n.toLowerCase());
          if (!vm) { err(s, `No VM called "${n}".`); bad = true; break; }
          lb.backendPools[0].vmIds.push(vm.id);
        }
        if (!v && !bad) { err(s, `"backends" needs VM names, e.g. backends web01,web02.`); bad = true; }
        i++;
      } else if (k === "probe") {
        const m = /^(tcp|http|https)\/(\d{1,5})(\/.*)?$/i.exec(v ?? "");
        if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) { err(s, `"probe" should be tcp/<port>, http/<port>[/path] or https/<port>[/path].`); bad = true; break; }
        if (lb.probes.length) { err(s, "Quick-build gives a load balancer one probe."); bad = true; break; }
        const protocol = ({ tcp: "Tcp", http: "Http", https: "Https" } as Record<string, LbProbeProtocol>)[m[1].toLowerCase()];
        if (protocol === "Tcp" && m[3]) { err(s, "A TCP probe has no path."); bad = true; break; }
        lb.probes.push({ name: "probe", protocol, port: Number(m[2]), ...(protocol === "Tcp" ? {} : { requestPath: m[3] ?? "/" }) });
        i++;
      } else if (k === "rule") {
        const m = /^(tcp|udp)\/(\d{1,5})(?::(\d{1,5}))?$/i.exec(v ?? "");
        if (!m) { err(s, `"rule" should be tcp/<port> or udp/<port>, with :<backend port> if it differs.`); bad = true; break; }
        const protocol = m[1].toLowerCase() === "udp" ? "Udp" : "Tcp";
        lb.rules.push({ name: `rule-${protocol.toLowerCase()}-${m[2]}`, frontend: "fe", backendPool: "pool", probe: "probe", protocol, frontendPort: Number(m[2]), backendPort: Number(m[3] ?? m[2]) });
        i++;
      } else if (k === "haports") {
        lb.rules.push({ name: "rule-haports", frontend: "fe", backendPool: "pool", probe: "probe", protocol: "All", frontendPort: 0, backendPort: 0 });
      } else if (k === "nosnat") {
        nosnat = true;
      } else if (k === "outbound") {
        // Learn outbound-rules: an outbound rule on the frontend; its load-balancing rules must then disable outbound SNAT.
        const m = /^(tcp|udp|all)(?:\/(\d{1,5}))?$/i.exec(v ?? "");
        if (!m) { err(s, `"outbound" should be tcp, udp or all, with /<ports per instance> to allocate ports, e.g. outbound all/1024.`); bad = true; break; }
        const protocol = ({ tcp: "Tcp", udp: "Udp", all: "All" } as const)[m[1].toLowerCase() as "tcp" | "udp" | "all"];
        lb.outboundRules = [{ name: "outbound", frontends: ["fe"], backendPool: "pool", protocol, ...(m[2] && Number(m[2]) ? { allocatedOutboundPorts: Number(m[2]) } : {}) }];
        nosnat = true;
        i++;
      } else if (k === "natrule") {
        // Learn inbound-nat-rules: one frontend port to one VM's backend port (no probe).
        const m = /^(tcp|udp)\/(\d{1,5})(?::(\d{1,5}))?@(\S+)$/i.exec(v ?? "");
        if (!m) { err(s, `"natrule" should be tcp|udp/<frontend port>[:<backend port>]@<vm>, e.g. natrule tcp/2201:22@web01.`); bad = true; break; }
        const vm = t.vms.find((x) => x.name.toLowerCase() === m[4].toLowerCase());
        if (!vm) { err(s, `No VM called "${m[4]}".`); bad = true; break; }
        const protocol = m[1].toLowerCase() === "udp" ? "Udp" : "Tcp";
        (lb.inboundNatRules ??= []).push({ name: `nat-${vm.name}-${m[2]}`, frontend: "fe", protocol, vmId: vm.id, frontendPort: Number(m[2]), backendPort: Number(m[3] ?? m[2]) });
        i++;
      } else if (k === "natpool") {
        // Learn inbound-nat-rules: a frontend port range on the backend pool, one port per VM.
        const m = /^(tcp|udp)\/(\d{1,5})-(\d{1,5}):(\d{1,5})$/i.exec(v ?? "");
        if (!m) { err(s, `"natpool" should be tcp|udp/<first port>-<last port>:<backend port>, e.g. natpool tcp/5000-5009:22.`); bad = true; break; }
        const protocol = m[1].toLowerCase() === "udp" ? "Udp" : "Tcp";
        (lb.inboundNatRules ??= []).push({ name: `natpool-${m[2]}`, frontend: "fe", protocol, backendPool: "pool", frontendPortRangeStart: Number(m[2]), frontendPortRangeEnd: Number(m[3]), backendPort: Number(m[4]) });
        i++;
      } else { err(s, `Unknown load balancer option "${opts[i]}" (use ip, backends, probe, rule, haports, nosnat, outbound, natrule or natpool).`); bad = true; }
    }
    if (bad) continue;
    if (nosnat) lb.rules.forEach((r) => { r.disableOutboundSnat = true; });
    if (!lb.probes.length) { err(s, `Load balancer "${name}" needs a health probe, e.g. probe tcp/80.`); continue; }
    if (!lb.rules.length) { err(s, `Load balancer "${name}" needs a rule, e.g. rule tcp/80 or haports.`); continue; }
    if (isPublic && !lb.frontends[0].publicIp) lb.frontends[0].publicIp = nextPublicIp(usedPublicIps(t));
    (t.loadBalancers ??= []).push(lb);
  }
  // NAT gateways: subnets of one VNet, one simulated public IP unless "ips" or "ip" says otherwise.
  for (const s of stmts) {
    const [kw, name, ...opts] = s.words;
    if (kw.toLowerCase() !== "nat") continue;
    if (!okName(s, name, "NAT gateway")) continue;
    if ((t.natGateways ?? []).some((n) => n.name.toLowerCase() === name.toLowerCase())) { err(s, `NAT gateway "${name}" is defined twice.`); continue; }
    const ng: NatGateway = { id: `qb-ng-${slug(name)}`, name, publicIps: [] };
    const subnets: Topology["vnets"][number]["subnets"] = [];
    let count = 1;
    let ips: string[] | undefined;
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i += 2) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1];
      if (k.includes("/")) {
        // <vnet>/<subnet>[,<subnet>…]: the first item names the VNet, the rest are subnets in it.
        const [first, ...more] = opts[i].split(",").filter(Boolean);
        const loc = resolveSubnet(s, first);
        if (!loc) { bad = true; break; }
        subnets.push(loc.subnet);
        for (const sn of more) {
          const x = resolveSubnet(s, `${loc.vnet.name}/${sn}`);
          if (!x) { bad = true; break; }
          subnets.push(x.subnet);
        }
        i--;
      } else if (k === "ips") {
        const n = Number(v);
        if (!v || !Number.isInteger(n) || n < 0 || n > 16) { err(s, `"ips" needs a count from 0 to 16, e.g. ips 2.`); bad = true; } else count = n;
      } else if (k === "ip") {
        ips = (v ?? "").split(",").filter(Boolean);
        if (!ips.length || ips.some((x) => !isIp(x))) { err(s, `"ip" needs public addresses, e.g. ip 203.0.113.150.`); bad = true; }
      } else if (k === "idle") {
        const n = Number(v);
        if (!v || !Number.isInteger(n)) { err(s, `"idle" needs minutes, e.g. idle 10.`); bad = true; } else if (n !== 4) ng.idleTimeoutMinutes = n;
      } else { err(s, `Unknown NAT gateway option "${opts[i]}" (use <vnet>/<subnet>, ips, ip or idle).`); bad = true; }
    }
    if (bad) continue;
    const taken = subnets.find((x) => x.natGatewayId);
    if (taken) { err(s, `Subnet "${taken.name}" already has a NAT gateway (one per subnet).`); continue; }
    if (ips) ng.publicIps = ips;
    else for (let n = 0; n < count; n++) ng.publicIps.push(nextNatPublicIp(new Set([...usedPublicIps(t), ...ng.publicIps])));
    for (const x of subnets) x.natGatewayId = ng.id;
    (t.natGateways ??= []).push(ng);
  }
  // DNS private resolvers. Learn private-resolver-endpoints-rulesets: endpoint subnets must be delegated to
  // Microsoft.Network/dnsResolvers, so quick-build adds the delegation; endpoints are named after their
  // subnet unless "<endpoint>:" says otherwise; no "@ip" = Dynamic (the subnet's fifth address).
  for (const s of stmts) {
    const [kw, name, vn, ...opts] = s.words;
    if (kw.toLowerCase() !== "resolver") continue;
    if (!okName(s, name, "DNS private resolver")) continue;
    if ((t.dnsResolvers ?? []).some((r) => r.name.toLowerCase() === name.toLowerCase())) { err(s, `DNS private resolver "${name}" is defined twice.`); continue; }
    const vnet = t.vnets.find((v) => v.id === vnetByName.get((vn ?? "").toLowerCase()));
    if (!vnet) { err(s, `No vnet called "${vn ?? ""}": write resolver <name> <vnet> …`); continue; }
    const r: DnsResolver = { id: `qb-dnspr-${slug(name)}`, name, vnetId: vnet.id, inboundEndpoints: [], outboundEndpoints: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i += 2) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1] ?? "";
      if (k !== "in" && k !== "out") { err(s, `Unknown resolver option "${opts[i]}" (use in or out).`); bad = true; break; }
      const m = /^(?:([^:@]+):)?([^:@]+)(?:@(.+))?$/.exec(v);
      if (!m) { err(s, `"${k}" needs a subnet, e.g. ${k} snet-dns-${k}.`); bad = true; break; }
      const [, epName, sn, ip] = m;
      const loc = resolveSubnet(s, `${vnet.name}/${sn}`);
      if (!loc) { bad = true; break; }
      const en = epName ?? sn;
      if (!okName(s, en, "endpoint")) { bad = true; break; }
      if (ip !== undefined && (k === "out" || !isIp(ip))) { err(s, k === "out" ? "Outbound endpoints have no IP address." : `"${ip}" isn't an IP address.`); bad = true; break; }
      if (!loc.subnet.delegations?.includes(DNS_RESOLVER_DELEGATION)) loc.subnet.delegations = [...(loc.subnet.delegations ?? []), DNS_RESOLVER_DELEGATION];
      if (k === "in") r.inboundEndpoints.push({ id: `qb-dnsprin-${slug(name)}-${slug(en)}`, name: en, subnetId: loc.subnet.id, ...(ip ? { privateIp: ip } : {}) });
      else r.outboundEndpoints.push({ id: `qb-dnsprout-${slug(name)}-${slug(en)}`, name: en, subnetId: loc.subnet.id });
    }
    if (bad) continue;
    (t.dnsResolvers ??= []).push(r);
  }
  // Forwarding rulesets, then their rules ("fwd"). Domains are dot-terminated like the portal stores them.
  for (const s of stmts) {
    const [kw, name, outs, ...opts] = s.words;
    if (kw.toLowerCase() !== "ruleset") continue;
    if (!okName(s, name, "forwarding ruleset")) continue;
    if ((t.dnsForwardingRulesets ?? []).some((r) => r.name.toLowerCase() === name.toLowerCase())) { err(s, `Forwarding ruleset "${name}" is defined twice.`); continue; }
    const [rn, ...eps] = (outs ?? "").split(/[/,]/).filter(Boolean);
    const res = (t.dnsResolvers ?? []).find((r) => r.name.toLowerCase() === (rn ?? "").toLowerCase());
    if (!res || !eps.length) { err(s, `Write the outbound endpoint as <resolver>/<endpoint>, e.g. ruleset ${name} dnspr-hub/snet-dns-out.`); continue; }
    const rs: DnsForwardingRuleset = { id: `qb-dnsfrs-${slug(name)}`, name, outboundEndpointIds: [], rules: [], vnetLinks: [] };
    let bad = false;
    for (const e of eps) {
      const ep = res.outboundEndpoints.find((x) => x.name.toLowerCase() === e.toLowerCase());
      if (!ep) { err(s, `Resolver "${res.name}" has no outbound endpoint called "${e}".`); bad = true; break; }
      rs.outboundEndpointIds.push(ep.id);
    }
    for (let i = 0; i < opts.length && !bad; i += 2) {
      if (opts[i].toLowerCase() !== "link") { err(s, `Unknown ruleset option "${opts[i]}" (use link).`); bad = true; break; }
      for (const item of (opts[i + 1] ?? "").split(",").filter(Boolean)) {
        const [a, b] = item.includes(":") ? item.split(":") : [undefined, item];
        const vnet = t.vnets.find((v) => v.id === vnetByName.get(b.toLowerCase()));
        if (!vnet) { err(s, `No vnet called "${b}".`); bad = true; break; }
        const ln = a ?? `link-${vnet.name}`;
        if (!okName(s, ln, "link")) { bad = true; break; }
        rs.vnetLinks.push({ name: ln, vnetId: vnet.id });
      }
      if (!opts[i + 1]) { err(s, `"link" needs VNets, e.g. link hub,spoke1.`); bad = true; }
    }
    if (bad) continue;
    (t.dnsForwardingRulesets ??= []).push(rs);
  }
  for (const s of stmts) {
    const [kw, rsName, domain, targets, ...opts] = s.words;
    if (kw.toLowerCase() !== "fwd") continue;
    const rs = (t.dnsForwardingRulesets ?? []).find((r) => r.name.toLowerCase() === (rsName ?? "").toLowerCase());
    if (!rs) { err(s, `No forwarding ruleset called "${rsName ?? ""}".`); continue; }
    if (!domain || !targets) { err(s, "Write fwd <ruleset> <domain> <ip>[:<port>],…"); continue; }
    const domainName = domain.endsWith(".") ? domain : `${domain}.`;
    const servers: DnsForwardingRule["targetDnsServers"] = [];
    let bad = false;
    for (const x of targets.split(",").filter(Boolean)) {
      const [ip, port] = x.split(":");
      const n = port === undefined ? 53 : Number(port);
      if (!isIp(ip) || !Number.isInteger(n) || n < 1 || n > 65535) { err(s, `"${x}" isn't <ip> or <ip>:<port>.`); bad = true; break; }
      servers.push({ ipAddress: ip, port: n });
    }
    const rule: DnsForwardingRule = { name: defaultRuleName(domainName), domainName, targetDnsServers: servers };
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      if (k === "disabled") rule.state = "Disabled";
      else if (k === "name" && opts[i + 1]) rule.name = opts[++i];
      else { err(s, `Unknown fwd option "${opts[i]}" (use name or disabled).`); bad = true; }
    }
    if (bad) continue;
    if (rs.rules.some((r) => r.name.toLowerCase() === rule.name.toLowerCase())) { err(s, `Ruleset "${rs.name}" already has a rule called "${rule.name}": add name <rule>.`); continue; }
    rs.rules.push(rule);
  }
  // WAF policies (before the gateways that use them). New policies start in Detection mode (Learn
  // ag/policy-overview), with DRS 2.2; "blockip" adds one custom rule, BlockIp (priority 10, RemoteAddr
  // IPMatch, Block). Exclusions use the Equals operator.
  const EXCL: Record<string, WafExclusion["variable"]> = { arg: "RequestArgNames", header: "RequestHeaderNames", cookie: "RequestCookieNames" };
  for (const s of stmts) {
    const [kw, name, ...opts] = s.words;
    if (kw.toLowerCase() !== "waf") continue;
    if (!okName(s, name, "WAF policy")) continue;
    if ((t.wafPolicies ?? []).some((p) => p.name.toLowerCase() === name.toLowerCase())) { err(s, `WAF policy "${name}" is defined twice.`); continue; }
    const pol: WafPolicy = { id: `qb-waf-${slug(name)}`, name, mode: "Detection", ruleSet: "DRS 2.2", customRules: [] };
    let bad = false;
    for (let i = 0; i < opts.length && !bad; i++) {
      const k = opts[i].toLowerCase();
      if (k === "prevention" || k === "detection") { pol.mode = k === "prevention" ? "Prevention" : "Detection"; continue; }
      if (k === "off") { pol.state = "Disabled"; continue; }
      const v = opts[++i];
      if (k === "ruleset") {
        const rs = QB_RULE_SETS[(v ?? "").toLowerCase()];
        if (!rs) { err(s, `"ruleset" should be drs2.2, drs2.1 or crs3.2.`); bad = true; } else pol.ruleSet = rs;
      } else if (k === "disable") {
        const ids = (v ?? "").split(",").filter(Boolean);
        if (!ids.length || ids.some((x) => !/^\d{6}$/.test(x))) { err(s, `"disable" needs managed rule ids, e.g. disable 942100,941100.`); bad = true; } else pol.disabledRules = [...(pol.disabledRules ?? []), ...ids];
      } else if (k === "exclude") {
        for (const x of (v ?? "").split(",").filter(Boolean)) {
          const m = /^(arg|header|cookie):(.+)$/i.exec(x);
          if (!m) { err(s, `"exclude" should be arg:<name>, header:<name> or cookie:<name>, e.g. exclude arg:search.`); bad = true; break; }
          (pol.exclusions ??= []).push({ variable: EXCL[m[1].toLowerCase()], operator: "Equals", selector: m[2] });
        }
        if (!v && !bad) { err(s, `"exclude" needs something to exclude, e.g. exclude arg:search.`); bad = true; }
      } else if (k === "blockip") {
        const ips = (v ?? "").split(",").filter(Boolean);
        if (!ips.length || ips.some((x) => !isIp(x.split("/")[0]))) { err(s, `"blockip" needs addresses or ranges, e.g. blockip 198.51.100.0/24.`); bad = true; } else pol.customRules = [{ name: "BlockIp", priority: 10, action: "Block", conditions: [{ variable: "RemoteAddr", operator: "IPMatch", values: ips }] }];
      } else { err(s, `Unknown WAF policy option "${opts[i - 1]}" (use prevention, detection, ruleset, off, disable, exclude or blockip).`); bad = true; }
    }
    if (!bad) (t.wafPolicies ??= []).push(pol);
  }

  // Application gateways (Standard_v2): one pool "pool", one backend setting "settings", an optional
  // custom probe "probe" on the setting's protocol and port, and one rule per listener, prioritised in
  // the order written (100, 110, …). The public frontend gets a simulated IP unless "public" gives one.
  for (const s of stmts) {
    const [kw, name, ref, ...opts] = s.words;
    if (kw.toLowerCase() !== "agw") continue;
    if (!okName(s, name, "application gateway")) continue;
    if ((t.appGateways ?? []).some((g) => g.name.toLowerCase() === name.toLowerCase())) { err(s, `Application gateway "${name}" is defined twice.`); continue; }
    if (!ref) { err(s, "Write application gateways as: agw <name> <vnet>/<subnet> backends <vm>,… listen http/80."); continue; }
    const loc = resolveSubnet(s, ref);
    if (!loc) continue;
    const gw: AppGateway = { id: `qb-agw-${slug(name)}`, name, sku: "Standard_v2", subnetId: loc.subnet.id, listeners: [], backendPools: [{ name: "pool" }], backendSettings: [{ name: "settings", protocol: "Http", port: 80 }], probes: [], rules: [] };
    let bad = false;
    const proto = (x: string): AgwProtocol => (x.toLowerCase() === "https" ? "Https" : "Http");
    for (let i = 0; i < opts.length && !bad; i += 2) {
      const k = opts[i].toLowerCase();
      const v = opts[i + 1];
      if (k === "private" || k === "public") {
        if (!v || !isIp(v)) { err(s, `"${k}" needs an address, e.g. ${k} ${k === "private" ? "10.0.3.10" : "203.0.113.60"}.`); bad = true; } else if (k === "private") gw.privateIp = v; else gw.publicIp = v;
      } else if (k === "waf") {
        const pol = (t.wafPolicies ?? []).find((p) => p.name.toLowerCase() === (v ?? "").toLowerCase());
        if (!pol) { err(s, `No WAF policy called "${v ?? ""}" (define it with a waf statement).`); bad = true; } else { gw.sku = "WAF_v2"; gw.wafPolicyId = pol.id; }
      } else if (k === "instances") {
        const n = Number(v);
        if (!v || !Number.isInteger(n) || n < 1) { err(s, `"instances" needs a count, e.g. instances 2.`); bad = true; } else if (n !== 2) gw.instances = n;
      } else if (k === "backends") {
        const pool = gw.backendPools[0];
        for (const n of (v ?? "").split(",").filter(Boolean)) {
          if (isIp(n)) { pool.addresses = [...(pool.addresses ?? []), n]; continue; }
          const vm = t.vms.find((x) => x.name.toLowerCase() === n.toLowerCase());
          if (!vm) { err(s, `No VM called "${n}".`); bad = true; break; }
          pool.vmIds = [...(pool.vmIds ?? []), vm.id];
        }
        if (!v && !bad) { err(s, `"backends" needs VM names or IPs, e.g. backends web01,web02.`); bad = true; }
      } else if (k === "backend") {
        const m = /^(https?)\/(\d{1,5})$/i.exec(v ?? "");
        if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) { err(s, `"backend" should be http/<port> or https/<port>.`); bad = true; } else gw.backendSettings[0] = { ...gw.backendSettings[0], protocol: proto(m[1]), port: Number(m[2]) };
      } else if (k === "probe") {
        if (!v || !v.startsWith("/")) { err(s, `"probe" needs a path, e.g. probe /health.`); bad = true; } else { gw.probes = [{ name: "probe", protocol: "Http", path: v }]; gw.backendSettings[0].probe = "probe"; }
      } else if (k === "listen") {
        const m = /^(?:(private|public):)?(https?)\/(\d{1,5})(?:@(.+))?$/i.exec(v ?? "");
        if (!m) { err(s, `"listen" should be http/<port>, https/<port> or private:http/<port>, with @<host>,… for a multi-site listener.`); bad = true; break; }
        const frontend = m[1]?.toLowerCase() === "private" ? "Private" : "Public";
        let lname = `${frontend.toLowerCase()}-${m[2].toLowerCase()}-${m[3]}`;
        for (let n = 2; gw.listeners.some((l) => l.name === lname); n++) lname = `${frontend.toLowerCase()}-${m[2].toLowerCase()}-${m[3]}-${n}`;
        gw.listeners.push({ name: lname, frontend, protocol: proto(m[2]), port: Number(m[3]), ...(m[4] ? { hostNames: m[4].split(",").filter(Boolean) } : {}) });
        gw.rules.push({ name: `rule-${lname}`, priority: 100 + 10 * gw.rules.length, listener: lname, backendPool: "pool", backendSettings: "settings" });
      } else { err(s, `Unknown application gateway option "${opts[i]}" (use private, public, instances, waf, backends, backend, probe or listen).`); bad = true; }
    }
    if (bad) continue;
    if (!gw.listeners.length) { err(s, `Application gateway "${name}" needs a listener, e.g. listen http/80.`); continue; }
    for (const p of gw.probes) p.protocol = gw.backendSettings[0].protocol;
    if (!gw.publicIp) gw.publicIp = nextPublicIp(usedPublicIps(t), 60);
    (t.appGateways ??= []).push(gw);
  }
  return { topology: assignIps(t), errors: errors.sort((a, b) => a.line - b.line) };
}

const QB_RULE_SETS: Record<string, WafRuleSet> = { "drs2.2": "DRS 2.2", "drs2.1": "DRS 2.1", "crs3.2": "CRS 3.2" };

/** A WAF policy as one waf statement, or undefined when it doesn't fit quick-build's shape. */
function wafStatement(p: WafPolicy): string | undefined {
  const block = p.customRules[0];
  const ips = block?.conditions[0]?.values ?? [];
  const rulesFit = !p.customRules.length || (p.customRules.length === 1 && block.name === "BlockIp" && block.priority === 10 && block.action === "Block" && block.enabled !== false
    && block.conditions.length === 1 && block.conditions[0].variable === "RemoteAddr" && block.conditions[0].operator === "IPMatch" && !block.conditions[0].negate && !block.conditions[0].transforms?.length && ips.length > 0 && ips.every((x) => /^[\d./]+$/.test(x)));
  const ex = p.exclusions ?? [];
  const exFit = ex.every((e) => e.operator === "Equals" && /^[^\s,]+$/.test(e.selector));
  const ids = p.disabledRules ?? [];
  if (!NAME_RE.test(p.name) || !rulesFit || !exFit || ids.some((x) => !/^\d{6}$/.test(x))) return undefined;
  const o: string[] = [p.mode.toLowerCase()];
  if (p.ruleSet !== "DRS 2.2") o.push(`ruleset ${Object.entries(QB_RULE_SETS).find(([, v]) => v === p.ruleSet)![0]}`);
  if (p.state === "Disabled") o.push("off");
  if (ids.length) o.push(`disable ${ids.join(",")}`);
  if (ex.length) o.push(`exclude ${ex.map((e) => `${Object.entries(EXCL_NAMES).find(([, v]) => v === e.variable)![0]}:${e.selector}`).join(",")}`);
  if (block) o.push(`blockip ${ips.join(",")}`);
  return `waf ${p.name} ${o.join(" ")}`;
}
const EXCL_NAMES: Record<string, WafExclusion["variable"]> = { arg: "RequestArgNames", header: "RequestHeaderNames", cookie: "RequestCookieNames" };

/** An application gateway as one agw statement, or undefined when it doesn't fit quick-build's shape. */
function agwStatement(t: Topology, gw: AppGateway): string | undefined {
  const loc = t.vnets.flatMap((v) => v.subnets.map((s) => ({ v, s }))).find((x) => x.s.id === gw.subnetId);
  const pool = gw.backendPools[0];
  const set = gw.backendSettings[0];
  const probe = gw.probes[0];
  const vms = (pool?.vmIds ?? []).map((id) => t.vms.find((v) => v.id === id)?.name);
  const rules = [...gw.rules].sort((a, b) => a.priority - b.priority);
  const fits = loc && NAME_RE.test(gw.name) && gw.backendPools.length === 1 && gw.backendSettings.length === 1 && gw.probes.length <= 1
    && (!probe || (set.probe === probe.name && probe.protocol === set.protocol && !probe.port && !/\s/.test(probe.path))) && (probe || !set.probe)
    && vms.every((n) => n && NAME_RE.test(n)) && rules.length === gw.listeners.length && new Set(rules.map((r) => r.listener)).size === rules.length
    && rules.every((r) => r.backendPool === pool.name && r.backendSettings === set.name && gw.listeners.some((l) => l.name === r.listener))
    && gw.listeners.every((l) => (l.hostNames ?? []).every((h) => !/[\s,@]/.test(h)) && !l.wafPolicyId)
    && (gw.sku === "WAF_v2") === !!gw.wafPolicyId && (!gw.wafPolicyId || (t.wafPolicies ?? []).some((p) => p.id === gw.wafPolicyId && NAME_RE.test(p.name)));
  if (!fits) return undefined;
  const o: string[] = [];
  if (gw.privateIp) o.push(`private ${gw.privateIp}`);
  if (gw.publicIp) o.push(`public ${gw.publicIp}`);
  if ((gw.instances ?? 2) !== 2) o.push(`instances ${gw.instances}`);
  if (gw.wafPolicyId) o.push(`waf ${t.wafPolicies!.find((p) => p.id === gw.wafPolicyId)!.name}`);
  const targets = [...vms as string[], ...(pool.addresses ?? [])];
  if (targets.length) o.push(`backends ${targets.join(",")}`);
  if (set.protocol !== "Http" || set.port !== 80) o.push(`backend ${set.protocol.toLowerCase()}/${set.port}`);
  if (probe) o.push(`probe ${probe.path}`);
  for (const r of rules) {
    const l = gw.listeners.find((x) => x.name === r.listener)!;
    const hosts = (l.hostNames ?? []).filter((h) => h.trim());
    o.push(`listen ${l.frontend === "Private" ? "private:" : ""}${l.protocol.toLowerCase()}/${l.port}${hosts.length ? `@${hosts.join(",")}` : ""}`);
  }
  return `agw ${gw.name} ${loc!.v.name}/${loc!.s.name} ${o.join(" ")}`;
}

/**
 * Write a topology as quick-build text. Covers VNets, subnets, NSGs, route tables, VMs and
 * peerings; anything else (firewalls, DNS, storage, the directory) is listed in a closing comment.
 */
export function toQuickBuild(t: Topology): string {
  const lines: string[] = [];
  const vnetName = (id: string) => t.vnets.find((v) => v.id === id)?.name ?? id;
  const nsgName = (id: string) => t.nsgs.find((n) => n.id === id)?.name ?? id;
  const rtName = (id: string) => t.routeTables.find((r) => r.id === id)?.name ?? id;
  const skipped: string[] = [];
  const named = (n: string, what: string) => {
    if (NAME_RE.test(n)) return true;
    skipped.push(`${what} "${n}" (name can't be written)`);
    return false;
  };
  for (const n of t.nsgs) {
    if (!named(n.name, "NSG")) continue;
    lines.push(`nsg ${n.name}`);
    for (const r of n.rules) lines.push(`rule ${n.name} ${r.name} ${r.priority} ${r.direction === "Inbound" ? "in" : "out"} ${r.access.toLowerCase()} ${r.protocol === "*" ? "*" : r.protocol.toLowerCase()} ${r.source} ${r.destination} ${r.destinationPorts.replace(/\s+/g, "")}`);
  }
  for (const r of t.routeTables) {
    if (!named(r.name, "Route table")) continue;
    lines.push(`rt ${r.name}`);
    for (const x of r.routes) {
      const hop = Object.entries(HOPS).find(([, v]) => v === x.nextHopType)![0];
      lines.push(`route ${r.name} ${x.name} ${x.prefix} ${hop}${x.nextHopIp ? ` ${x.nextHopIp}` : ""}`);
    }
  }
  // VM IPs: leave them out when dynamic allocation in the same order would give the same addresses.
  const dynamic = assignIps({ ...t, vms: t.vms.map((v) => ({ ...v, privateIp: undefined })), privateEndpoints: [] });
  const sameIps = t.vms.every((v, i) => v.privateIp === dynamic.vms[i].privateIp);
  for (const v of t.vnets) {
    if (!named(v.name, "VNet")) continue;
    lines.push(`vnet ${v.name} ${v.addressSpaces.join(",")}${v.dnsServers?.length ? ` dns ${v.dnsServers.join(",")}` : ""}`);
    for (const s of v.subnets) {
      if (!named(s.name, "Subnet")) continue;
      const others = (s.delegations ?? []).filter((d) => d !== DNS_RESOLVER_DELEGATION);
      if (others.length) skipped.push(`subnet ${v.name}/${s.name} delegation(s) ${others.join(", ")}`);
      lines.push(`subnet ${v.name}/${s.name} ${s.prefix}${s.nsgId ? ` nsg ${nsgName(s.nsgId)}` : ""}${s.routeTableId ? ` rt ${rtName(s.routeTableId)}` : ""}${s.delegations?.includes(DNS_RESOLVER_DELEGATION) ? " delegate dnsresolvers" : ""}`);
      for (const vm of t.vms.filter((x) => x.subnetId === s.id)) {
        if (!named(vm.name, "VM")) continue;
        const o: string[] = [(vm.os ?? "Linux").toLowerCase()];
        if (vm.privateIp && !sameIps) o.push(`ip ${vm.privateIp}`);
        if (vm.listeners?.length) o.push(`listen ${vm.listeners.map((l) => `${l.protocol.toLowerCase()}/${l.port}`).join(",")}`);
        if (vm.ipForwarding) o.push("forwarding");
        if (vm.blocksIcmp) o.push("noping");
        if (vm.nicNsgId) o.push(`nsg ${nsgName(vm.nicNsgId)}`);
        lines.push(`vm ${v.name}/${s.name} ${vm.name} ${o.join(" ")}`);
      }
    }
  }
  for (const lb of t.loadBalancers ?? []) {
    const fe = lb.frontends[0];
    const loc = t.vnets.flatMap((v) => v.subnets.map((s) => ({ v, s }))).find((x) => x.s.id === fe?.subnetId);
    const pool = lb.backendPools[0];
    const probe = lb.probes[0];
    const vms = (pool?.vmIds ?? []).map((id) => t.vms.find((v) => v.id === id)?.name);
    const fits = (loc || fe?.publicIp) && lb.frontends.length === 1 && lb.backendPools.length === 1 && lb.probes.length === 1 && lb.rules.length > 0 && NAME_RE.test(lb.name) && vms.every((n) => n && NAME_RE.test(n))
      && lb.rules.every((r) => r.protocol !== "All" || (r.frontendPort === 0 && r.backendPort === 0)) && (probe.protocol === "Tcp" || !/\s/.test(probe.requestPath ?? "/"));
    const outs = lb.outboundRules ?? [];
    const ob = outs[0];
    const snatOff = lb.rules.every((r) => r.disableOutboundSnat);
    const outFits = (lb.rules.every((r) => !r.disableOutboundSnat) || snatOff) && outs.length <= 1
      && (!ob || (ob.name === "outbound" && ob.frontends.length === 1 && ob.frontends[0] === fe?.name && ob.backendPool === pool?.name && (ob.idleTimeoutMinutes ?? 4) === 4 && !ob.enableTcpReset && snatOff));
    if (!fits) { skipped.push(`load balancer "${lb.name}" (more than one frontend, pool or probe)`); continue; }
    const nats = lb.inboundNatRules ?? [];
    const natVm = (id?: string) => t.vms.find((v) => v.id === id)?.name;
    const natFits = nats.every((n) => n.frontend === fe?.name && (n.idleTimeoutMinutes ?? 4) === 4 && !n.enableTcpReset && (n.backendPool
      ? n.backendPool === pool?.name && n.name === `natpool-${n.frontendPortRangeStart}`
      : !!natVm(n.vmId) && NAME_RE.test(natVm(n.vmId)!) && n.name === `nat-${natVm(n.vmId)}-${n.frontendPort}`));
    if (!natFits) { skipped.push(`load balancer "${lb.name}" (inbound NAT rules quick-build can't write)`); continue; }
    if (!outFits) { skipped.push(`load balancer "${lb.name}" (outbound rules or outbound SNAT settings quick-build can't write)`); continue; }
    const o: string[] = [];
    if (fe.publicIp) o.push(`ip ${fe.publicIp}`);
    else if (fe.privateIp) o.push(`ip ${fe.privateIp}`);
    if (vms.length) o.push(`backends ${vms.join(",")}`);
    o.push(`probe ${probe.protocol.toLowerCase()}/${probe.port}${probe.protocol !== "Tcp" && (probe.requestPath ?? "/") !== "/" ? probe.requestPath : ""}`);
    for (const r of lb.rules) o.push(r.protocol === "All" ? "haports" : `rule ${r.protocol.toLowerCase()}/${r.frontendPort}${r.backendPort !== r.frontendPort ? `:${r.backendPort}` : ""}`);
    if (ob) o.push(`outbound ${ob.protocol.toLowerCase()}${ob.allocatedOutboundPorts ? `/${ob.allocatedOutboundPorts}` : ""}`);
    else if (snatOff) o.push("nosnat");
    for (const n of nats) o.push(n.backendPool
      ? `natpool ${n.protocol.toLowerCase()}/${n.frontendPortRangeStart}-${n.frontendPortRangeEnd}:${n.backendPort}`
      : `natrule ${n.protocol.toLowerCase()}/${n.frontendPort}${n.backendPort !== n.frontendPort ? `:${n.backendPort}` : ""}@${natVm(n.vmId)}`);
    lines.push(`lb ${lb.name} ${fe.publicIp ? "public" : `${loc!.v.name}/${loc!.s.name}`} ${o.join(" ")}`);
  }
  for (const ng of t.natGateways ?? []) {
    if (!named(ng.name, "NAT gateway")) continue;
    const subs = t.vnets.flatMap((v) => v.subnets.filter((s) => s.natGatewayId === ng.id).map((s) => ({ v, s })));
    const o: string[] = [];
    if (subs.length) o.push(`${subs[0].v.name}/${subs.filter((x) => x.v.id === subs[0].v.id).map((x) => x.s.name).join(",")}`);
    if (subs.some((x) => x.v.id !== subs[0].v.id)) skipped.push(`NAT gateway "${ng.name}" subnets in more than one VNet`);
    o.push(ng.publicIps.length ? `ip ${ng.publicIps.join(",")}` : "ips 0");
    if ((ng.idleTimeoutMinutes ?? 4) !== 4) o.push(`idle ${ng.idleTimeoutMinutes}`);
    lines.push(`nat ${ng.name} ${o.join(" ")}`);
  }
  for (const r of t.dnsResolvers ?? []) {
    const vnet = t.vnets.find((v) => v.id === r.vnetId);
    const sub = (id: string) => vnet?.subnets.find((x) => x.id === id)?.name;
    const eps = [...r.inboundEndpoints.map((e) => ({ k: "in", e, sn: sub(e.subnetId), ip: e.privateIp })), ...r.outboundEndpoints.map((e) => ({ k: "out", e, sn: sub(e.subnetId), ip: undefined }))];
    if (!vnet || !NAME_RE.test(r.name) || eps.some((x) => !x.sn || !NAME_RE.test(x.e.name))) { skipped.push(`DNS private resolver "${r.name}" (names can't be written)`); continue; }
    lines.push(`resolver ${r.name} ${vnet.name}${eps.map((x) => ` ${x.k} ${x.e.name === x.sn ? "" : `${x.e.name}:`}${x.sn}${x.ip ? `@${x.ip}` : ""}`).join("")}`);
  }
  for (const rs of t.dnsForwardingRulesets ?? []) {
    const outs = rs.outboundEndpointIds.map((id) => {
      const res = (t.dnsResolvers ?? []).find((r) => r.outboundEndpoints.some((e) => e.id === id));
      return res ? { res, ep: res.outboundEndpoints.find((e) => e.id === id)! } : undefined;
    });
    const res = outs[0]?.res;
    if (!NAME_RE.test(rs.name) || !outs.length || outs.some((o) => !o || o.res !== res) || rs.rules.some((r) => !/^\S+$/.test(r.name) || !/^\S+$/.test(r.domainName))) { skipped.push(`forwarding ruleset "${rs.name}" (no outbound endpoint, or names can't be written)`); continue; }
    const links = rs.vnetLinks.map((l) => {
      const vn = vnetName(l.vnetId);
      return l.name === `link-${vn}` ? vn : `${l.name}:${vn}`;
    });
    lines.push(`ruleset ${rs.name} ${res!.name}/${outs.map((o) => o!.ep.name).join(",")}${links.length ? ` link ${links.join(",")}` : ""}`);
    for (const r of rs.rules) {
      const tg = r.targetDnsServers.map((x) => ((x.port ?? 53) === 53 ? x.ipAddress : `${x.ipAddress}:${x.port}`)).join(",");
      lines.push(`fwd ${rs.name} ${r.domainName} ${tg}${r.name !== defaultRuleName(r.domainName) ? ` name ${r.name}` : ""}${r.state === "Disabled" ? " disabled" : ""}`);
    }
  }
  for (const p of t.wafPolicies ?? []) {
    const line = wafStatement(p);
    if (line) lines.push(line);
    else skipped.push(`WAF policy "${p.name}" (custom rules other than one BlockIp rule, or exclusions other than Equals)`);
  }
  for (const gw of t.appGateways ?? []) {
    const line = agwStatement(t, gw);
    if (line) lines.push(line);
    else skipped.push(`application gateway "${gw.name}" (more than one pool or backend setting, custom probe ports, listeners without exactly one rule, or per-site WAF policies)`);
  }
  for (const rs of t.routeServers ?? []) {
    const loc = t.vnets.flatMap((v) => v.subnets.map((x) => ({ v, x }))).find((y) => y.x.id === rs.subnetId);
    if (!loc || loc.x.name !== "RouteServerSubnet" || !NAME_RE.test(rs.name) || rs.peers.some((p) => !NAME_RE.test(p.name))) { skipped.push(`Route Server "${rs.name}" (subnet or names can't be written)`); continue; }
    lines.push(`rs ${rs.name} ${loc.v.name} ip ${rs.publicIp}${rs.branchToBranch ? " branchtobranch" : ""}${rs.peers.length ? ` peer ${rs.peers.map((p) => `${p.name}:${p.peerIp}@${p.peerAsn}`).join(",")}` : ""}`);
  }
  for (const gw of t.vpnGateways ?? []) {
    const vnet = t.vnets.find((v) => v.id === gw.vnetId);
    if (!vnet || !vnet.subnets.some((x) => x.name === "GatewaySubnet") || !NAME_RE.test(gw.name)) { skipped.push(`VPN gateway "${gw.name}" (no GatewaySubnet, or the name can't be written)`); continue; }
    lines.push(`vpngw ${gw.name} ${vnet.name} sku ${gw.sku}${gw.activeActive ? " activeactive" : ""}${gw.enableBgp ? " bgp" : ""}${gw.asn !== undefined && gw.asn !== VPN_GATEWAY_ASN ? ` asn ${gw.asn}` : ""} ip ${gw.publicIps.join(",")}`);
  }
  for (const l of t.localNetworkGateways ?? []) {
    if (!NAME_RE.test(l.name)) { skipped.push(`local network gateway "${l.name}" (name can't be written)`); continue; }
    lines.push(`lgw ${l.name} ${l.gatewayIp}${l.addressPrefixes.length ? ` prefixes ${l.addressPrefixes.join(",")}` : ""}${l.bgp ? ` bgp ${l.bgp.asn}@${l.bgp.peerIp}` : ""}`);
  }
  for (const c of t.vpnConnections ?? []) {
    const gw = (t.vpnGateways ?? []).find((g) => g.id === c.vpnGatewayId);
    const l = (t.localNetworkGateways ?? []).find((g) => g.id === c.localNetworkGatewayId);
    if (!gw || !l || !NAME_RE.test(c.name) || !/^\S+$/.test(c.sharedKey) || c.sharedKey.includes("#") || c.sharedKey.includes(";")) { skipped.push(`connection "${c.name}" (missing gateway, or its name or key can't be written)`); continue; }
    lines.push(`s2s ${c.name} ${gw.name} ${l.name} key ${c.sharedKey}${c.enableBgp ? " bgp" : ""}`);
  }
  for (const c of t.erCircuits ?? []) {
    if (!NAME_RE.test(c.name) || !/^\S+$/.test(c.peeringLocation) || c.serviceProvider !== ER_PROVIDERS[0]) { skipped.push(`ExpressRoute circuit "${c.name}" (its name, provider or location can't be written)`); continue; }
    const p = c.privatePeering;
    lines.push(`erc ${c.name} ${c.peeringLocation} bw ${c.bandwidthMbps}${c.tier !== "Standard" ? ` tier ${c.tier.toLowerCase()}` : ""}${c.family === "UnlimitedData" ? " unlimited" : ""}${c.providerState === "Provisioned" ? " provisioned" : ""}${p ? ` peering ${p.peerAsn}:${p.primaryPrefix},${p.secondaryPrefix} vlan ${p.vlanId}${p.state === "Disabled" ? " peeringoff" : ""}` : ""}`);
  }
  for (const gw of t.erGateways ?? []) {
    const vnet = t.vnets.find((v) => v.id === gw.vnetId);
    if (!vnet || !vnet.subnets.some((x) => x.name === "GatewaySubnet") || !NAME_RE.test(gw.name)) { skipped.push(`ExpressRoute gateway "${gw.name}" (no GatewaySubnet, or the name can't be written)`); continue; }
    lines.push(`ergw ${gw.name} ${vnet.name} sku ${gw.sku}`);
  }
  for (const cn of t.erConnections ?? []) {
    const gw = (t.erGateways ?? []).find((g) => g.id === cn.erGatewayId);
    const c = (t.erCircuits ?? []).find((x) => x.id === cn.circuitId);
    if (!gw || !c || !NAME_RE.test(cn.name)) { skipped.push(`connection "${cn.name}" (missing gateway or circuit, or the name can't be written)`); continue; }
    lines.push(`erconn ${cn.name} ${gw.name} ${c.name}`);
  }
  for (const p of t.frontDoors ?? []) {
    const ok = (x: string) => /^[^\s#;,]+$/.test(x);
    if (!NAME_RE.test(p.name) || p.endpoints.some((e) => !NAME_RE.test(e.name)) || p.originGroups.some((g) => !NAME_RE.test(g.name) || g.origins.some((o) => !NAME_RE.test(o.name) || !ok(o.hostName) || (o.originHostHeader !== undefined && !ok(o.originHostHeader))))
      || p.routes.some((r) => !NAME_RE.test(r.name) || r.patterns.some((x) => !ok(x)) || !r.protocols.length)) { skipped.push(`Front Door profile "${p.name}" (a name, host or pattern can't be written)`); continue; }
    lines.push(`afd ${p.name}${p.sku === "Premium_AzureFrontDoor" ? " premium" : ""} endpoint ${p.endpoints.map((e) => e.name).join(",")}`);
    for (const g of p.originGroups) {
      const o: string[] = [];
      if (!g.probe) o.push("noprobe");
      else o.push(`probe ${g.probe.protocol.toLowerCase()}${g.probe.path !== "/" ? g.probe.path : ""}`, ...(g.probe.method === "GET" ? ["get"] : []), `interval ${g.probe.intervalSeconds}`);
      if ((g.sampleSize ?? 4) !== 4 || (g.successfulSamplesRequired ?? 3) !== 3) o.push(`samples ${g.sampleSize ?? 4}/${g.successfulSamplesRequired ?? 3}`);
      if (g.additionalLatencyMs) o.push(`latency ${g.additionalLatencyMs}`);
      lines.push(`afdgroup ${p.name}/${g.name} ${o.join(" ")}`);
      for (const x of g.origins) {
        lines.push(`afdorigin ${p.name}/${g.name} ${x.name} ${x.hostName}${x.priority && x.priority !== 1 ? ` priority ${x.priority}` : ""}${x.weight && x.weight !== 50 ? ` weight ${x.weight}` : ""}${x.httpPort && x.httpPort !== 80 ? ` http ${x.httpPort}` : ""}${x.httpsPort && x.httpsPort !== 443 ? ` https ${x.httpsPort}` : ""}${x.originHostHeader && x.originHostHeader !== x.hostName ? ` hostheader ${x.originHostHeader}` : ""}${x.enabled === false ? " disabled" : ""}`);
      }
    }
    for (const r of p.routes) {
      const fwd = r.forwardingProtocol === "HttpOnly" ? " forward http" : r.forwardingProtocol === "HttpsOnly" ? " forward https" : "";
      lines.push(`afdroute ${p.name}/${r.name} ${r.endpoint} ${r.originGroup}${r.patterns.join(",") !== "/*" ? ` patterns ${r.patterns.join(",")}` : ""}${r.protocols.length === 2 ? "" : ` protocols ${r.protocols.map((x) => x.toLowerCase()).join(",")}`}${fwd}${r.enabled === false ? " disabled" : ""}`);
    }
  }
  for (const vm of t.vms) {
    if (!vm.bgp || !NAME_RE.test(vm.name)) continue;
    const b = vm.bgp;
    const o = [`asn ${b.asn}`];
    if (b.neighbors.length) o.push(`neighbor ${b.neighbors.map((n) => (n.remoteAsn === ROUTE_SERVER_ASN ? n.ip : `${n.ip}@${n.remoteAsn}`)).join(",")}`);
    if (b.networks.length) o.push(`network ${b.networks.map((n) => `${n.prefix}${n.nextHop ? `@${n.nextHop}` : ""}${n.asPath?.length ? `:${n.asPath.join("-")}` : ""}`).join(",")}`);
    lines.push(`bgp ${vm.name} ${o.join(" ")}`);
  }
  const done = new Set<PeeringLink>();
  for (const p of t.peerings) {
    if (done.has(p)) continue;
    const back = t.peerings.find((q) => q.localVnetId === p.remoteVnetId && q.remoteVnetId === p.localVnetId);
    done.add(p);
    if (back) done.add(back);
    const fwd = p.allowForwardedTraffic && (!back || back.allowForwardedTraffic);
    if (back && !!p.allowForwardedTraffic !== !!back.allowForwardedTraffic) skipped.push(`forwarded traffic on only one side of ${vnetName(p.localVnetId)}/${vnetName(p.remoteVnetId)}`);
    if (p.allowVirtualNetworkAccess === false || back?.allowVirtualNetworkAccess === false) skipped.push(`"allow virtual network access" off on ${vnetName(p.localVnetId)}/${vnetName(p.remoteVnetId)}`);
    let [a, b] = [p, back];
    let gw = "";
    if (!back) gw = `${p.allowGatewayTransit ? " transit" : ""}${p.useRemoteGateways ? " useremote" : ""}`;
    else {
      // Write the side that allows transit (the Route Server's vnet) first.
      if (back.allowGatewayTransit && !p.allowGatewayTransit) [a, b] = [back, p];
      const hub = a, spoke = b!;
      if (hub.useRemoteGateways || spoke.allowGatewayTransit) skipped.push(`gateway transit settings on ${vnetName(p.localVnetId)}/${vnetName(p.remoteVnetId)} (both sides)`);
      else if (spoke.useRemoteGateways && !hub.allowGatewayTransit) skipped.push(`"use remote gateways" without gateway transit on ${vnetName(p.localVnetId)}/${vnetName(p.remoteVnetId)}`);
      else gw = hub.allowGatewayTransit ? (spoke.useRemoteGateways ? " transit" : " transit-only") : "";
    }
    lines.push(`peer ${vnetName(a.localVnetId)} ${vnetName(a.remoteVnetId)}${fwd ? " forwarded" : ""}${back ? "" : " oneway"}${gw}`);
  }
  const count = (n: number, what: string) => (n ? [`${n} ${what}`] : []);
  const extras = [
    ...count(t.firewalls?.length ?? 0, "firewall(s)"),
    ...count(t.firewallPolicies?.length ?? 0, "firewall policy(ies)"),
    ...count(t.privateDnsZones?.length ?? 0, "private DNS zone(s)"),
    ...count(t.storageAccounts?.length ?? 0, "storage account(s)"),
    ...count(t.privateEndpoints?.length ?? 0, "private endpoint(s)"),
    ...count(t.vms.filter((v) => v.dnsServer || v.nicDnsServers?.length).length, "VM DNS setting(s)"),
    ...count(t.vnets.flatMap((v) => v.subnets).filter((s) => s.privateEndpointNetworkPolicies || s.defaultOutboundAccess !== undefined).length, "subnet policy setting(s)"),
  ];
  if (extras.length || skipped.length) {
    lines.push("", "# Not in quick-build text (kept only in the saved network):");
    for (const x of [...extras, ...skipped]) lines.push(`#   ${x}`);
  }
  return lines.join("\n");
}
