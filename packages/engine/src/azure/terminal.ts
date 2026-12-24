// Terminal on a test machine: familiar commands whose output comes from the packet walk.
// Nothing is sent anywhere; every answer is computed from the topology.

import { firewallPrivateIp, firewalls } from "./firewall";
import { AZURE_DNS, AZURE_SUFFIX, CUSTOM_DNS_SUFFIX, resolveForVm, resolveForVmVia, vmDnsServers, vmDnsSource, vmUsesCustomDns } from "./dns";
import { findSubnet } from "./model";
import { endpointByIp, storageByPublicIp, WHATS_MY_IP } from "./privatelink";
import type { Topology, Vm } from "./types";
import { statusText, walk, type Trace } from "./walk";
import type { HttpRequest } from "./types";
import type { WafVerdict } from "./waf";
import { isIp } from "./validate";
import { runVtysh } from "./vtysh";

export interface CommandResult {
  lines: string[];
  /** The connection test behind the command, if any (for the map and lab checks). */
  trace?: Trace;
  destinationIp?: string;
  clear?: boolean;
  /** For nslookup: the name asked and the addresses returned (empty for NXDOMAIN). */
  lookup?: { name: string; addresses: string[] };
}

/**
 * Resolve a name for a VM through its VNet's DNS servers: Azure-provided DNS (private zones
 * linked to the VNet, then VM names in the same VNet) or custom DNS servers (see dns.ts).
 */
export function resolveName(t: Topology, from: Vm, name: string): string | undefined {
  const a = resolveForVm(t, from, name);
  return a?.ok ? a.addresses[0] : undefined;
}

function nameOf(t: Topology, ip: string): string | undefined {
  return t.vms.find((v) => v.privateIp === ip)?.name ?? firewalls(t).find((f) => f.publicIp === ip)?.name ?? endpointByIp(t, ip)?.name ?? storageByPublicIp(t, ip)?.name;
}

type CurlArgs = { verbose: boolean; resolveArg?: string; scheme: string; host: string; port: number; request: Omit<HttpRequest, "headers"> & { headers: Record<string, string> } };

/** curl's options that matter here: -v, --resolve, -X, -H, -A, -b, -d (POST, form-encoded) and the URL. */
export function parseCurl(args: string[]): CurlArgs | { error: string } {
  let verbose = false;
  let resolveArg: string | undefined;
  let method: string | undefined;
  let body: string | undefined;
  let url: string | undefined;
  const headers: Record<string, string> = { "user-agent": "curl/8.5.0", accept: "*/*" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => args[++i] ?? "";
    if (a === "-v" || a === "--verbose") verbose = true;
    else if (a === "--resolve") resolveArg = next();
    else if (a === "-X" || a === "--request") method = next().toUpperCase();
    else if (a === "-A" || a === "--user-agent") headers["user-agent"] = next();
    else if (a === "-b" || a === "--cookie") headers["cookie"] = next();
    else if (a === "-H" || a === "--header") {
      const h = next();
      const j = h.indexOf(":");
      if (j > 0) headers[h.slice(0, j).trim().toLowerCase()] = h.slice(j + 1).trim();
    } else if (a === "-d" || a === "--data" || a === "--data-raw") { body = body === undefined ? next() : `${body}&${next()}`; }
    else if (a === "-s" || a === "-k" || a === "-i" || a === "-L" || a === "--silent" || a === "--insecure") continue;
    else if (!a.startsWith("-") && url === undefined) url = a;
  }
  if (!url) return { error: "curl: try 'curl http://<host>/'" };
  const m = /^(?:(https?):\/\/)?([^/:?#]+)(?::(\d+))?([^#]*)/i.exec(url);
  if (!m) return { error: "curl: (3) URL rejected: Malformed input" };
  const scheme = (m[1] ?? "http").toLowerCase();
  const port = Number(m[3] ?? (scheme === "https" ? 443 : 80));
  let uri = m[4] || "/";
  if (uri.startsWith("?")) uri = `/${uri}`;
  // curl sends spaces and quotes as typed unless they're encoded; encode the ones a real URL can't hold.
  uri = uri.replace(/ /g, "%20").replace(/"/g, "%22");
  if (body !== undefined && !headers["content-type"]) headers["content-type"] = "application/x-www-form-urlencoded";
  return { verbose, resolveArg, scheme, host: m[2], port, request: { method: method ?? (body !== undefined ? "POST" : "GET"), uri, headers, ...(body !== undefined ? { body } : {}) } };
}

/** The WAF log entries for a request, as comment lines. */
function wafLines(w: WafVerdict | undefined): string[] {
  if (!w?.log.length) return [];
  return [`# WAF log (${w.policy}, ${w.mode}, policyScope ${w.scope}):`, ...w.log.map((e) => `#   ${e.ruleId} ${e.action}: ${e.message}${e.data ? ` (${e.data})` : ""}`)];
}

/** Split a command line, keeping "quoted strings" together. */
function tokens(line: string): string[] {
  return (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((s) => (/^"[^"]*"$|^'[^']*'$/.test(s) ? s.slice(1, -1) : s));
}

function flag(args: string[], ...names: string[]): string | undefined {
  const i = args.findIndex((a) => names.some((n) => a.toLowerCase() === n.toLowerCase()));
  return i >= 0 ? args[i + 1] : undefined;
}

export const COMMANDS: { name: string; usage: string; os?: "Windows" | "Linux" }[] = [
  { name: "ping", usage: "ping <host>" },
  { name: "Test-NetConnection", usage: "Test-NetConnection <host> [-Port <n>]", os: "Windows" },
  { name: "tnc", usage: "tnc <host> [-Port <n>] (alias of Test-NetConnection)", os: "Windows" },
  { name: "curl", usage: "curl [-v] [-X method] [-H \"Name: value\"] [-A agent] [-b cookie] [-d data] [--resolve name:port:ip] \"http(s)://<host>[:port]/path?query\"" },
  { name: "nc", usage: "nc -zv <host> <port>", os: "Linux" },
  { name: "nslookup", usage: "nslookup <name> [server]" },
  { name: "tracert", usage: "tracert <host>", os: "Windows" },
  { name: "traceroute", usage: "traceroute <host>", os: "Linux" },
  { name: "ipconfig", usage: "ipconfig [/all]", os: "Windows" },
  { name: "ip", usage: "ip addr", os: "Linux" },
  { name: "hostname", usage: "hostname" },
  { name: "cat", usage: "cat /etc/resolv.conf", os: "Linux" },
  { name: "vtysh", usage: "vtysh -c \"show ip bgp summary\" (machines running a BGP router)", os: "Linux" },
  { name: "clear", usage: "clear (or cls)" },
  { name: "help", usage: "help" },
];

export function runCommand(t: Topology, vmId: string, line: string): CommandResult {
  const vm = t.vms.find((v) => v.id === vmId);
  if (!vm?.privateIp) return { lines: ["This machine has no IP address."] };
  const win = vm.os === "Windows";
  const [cmdRaw, ...args] = tokens(line.trim());
  if (!cmdRaw) return { lines: [] };
  const cmd = cmdRaw.toLowerCase();
  const loc = findSubnet(t, vm.subnetId)!;

  const target = (host: string | undefined): { ip?: string; error?: string } => {
    if (!host) return { error: "Missing host." };
    if (isIp(host)) return { ip: host };
    const ip = resolveName(t, vm, host);
    return ip ? { ip } : { error: host };
  };

  switch (cmd) {
    case "help":
      return { lines: ["Commands on this simulated machine:", ...COMMANDS.filter((c) => (!c.os || c.os === (win ? "Windows" : "Linux")) && (c.name !== "vtysh" || vm.bgp)).map((c) => `  ${c.usage}`), vmUsesCustomDns(t, vm)
        ? `Names resolve through ${vmDnsSource(t, vm) === "nic" ? "this network interface's" : "this virtual network's"} custom DNS servers (${vmDnsServers(t, vm).join(", ")}).`
        : "Names resolve through private DNS zones linked to this virtual network, then Azure-provided DNS (VM names in this virtual network only).",
        `curl ${WHATS_MY_IP.name} shows the public IP your internet traffic leaves from.`] };
    case "vtysh":
      if (win) return { lines: [`'vtysh' is not recognized as an internal or external command. Type help.`] };
      return { lines: runVtysh(t, vm, args) };
    case "clear":
    case "cls":
      return { lines: [], clear: true };
    case "hostname":
      return { lines: [vm.name] };
    case "cat": {
      if (win) return { lines: [`'cat' is not recognized as an internal or external command (try ipconfig /all)`] };
      if (args[0] !== "/etc/resolv.conf") return { lines: [`cat: ${args[0] ?? ""}: No such file or directory (only /etc/resolv.conf is simulated)`] };
      const suffix = vmUsesCustomDns(t, vm) ? CUSTOM_DNS_SUFFIX : AZURE_SUFFIX;
      return { lines: ["# Generated from the DHCP lease", ...vmDnsServers(t, vm).map((d) => `nameserver ${d}`), `search ${suffix}`] };
    }
    case "ipconfig": {
      if (!win) return { lines: [`${cmdRaw}: command not found (try ip addr)`] };
      const mask = maskOf(loc.subnet.prefix);
      const all = args.some((a) => a.toLowerCase() === "/all");
      const suffix = vmUsesCustomDns(t, vm) ? CUSTOM_DNS_SUFFIX : AZURE_SUFFIX;
      const [dns1, ...dnsRest] = vmDnsServers(t, vm);
      const dnsLines = all ? [`   DNS Servers . . . . . . . . . . . : ${dns1}`, ...dnsRest.map((d) => `                                       ${d}`)] : [];
      return { lines: ["", "Windows IP Configuration", "", "Ethernet adapter Ethernet:", "", `   Connection-specific DNS Suffix  . : ${suffix}`, `   IPv4 Address. . . . . . . . . . . : ${vm.privateIp}`, `   Subnet Mask . . . . . . . . . . . : ${mask}`, `   Default Gateway . . . . . . . . . : ${gatewayOf(loc.subnet.prefix)}`, ...dnsLines, ""] };
    }
    case "ip": {
      if (win) return { lines: [`'ip' is not recognized as an internal or external command (try ipconfig)`] };
      const bits = loc.subnet.prefix.split("/")[1];
      return { lines: ["1: lo: <LOOPBACK,UP> mtu 65536", "    inet 127.0.0.1/8 scope host lo", "2: eth0: <BROADCAST,MULTICAST,UP> mtu 1500", `    inet ${vm.privateIp}/${bits} brd ${broadcastOf(loc.subnet.prefix)} scope global eth0`] };
    }
    case "nslookup": {
      const name = args[0];
      if (!name) return { lines: ["Usage: nslookup <name> [server]"] };
      // nslookup <name> <server> asks that server directly instead of the configured ones.
      const asked = args[1] && isIp(args[1]) ? args[1] : undefined;
      const custom = asked ? asked !== AZURE_DNS : vmUsesCustomDns(t, vm);
      const header = (server: string) => [`Server:  ${win || server !== AZURE_DNS ? "UnKnown" : server}`, `Address:  ${server}${win ? "" : "#53"}`, ""];
      if (isIp(name)) {
        if (custom) return { lines: [...header(vmDnsServers(t, vm)[0]), `** server can't find ${name}: NXDOMAIN`, "", "# PacketWalk: reverse lookups through custom DNS servers aren't simulated."] };
        // Reverse lookups: Azure-provided DNS answers for VMs in the same VNet. Autoregistered
        // private zone records get no PTR (Learn: private-dns-autoregistration).
        const n = t.vms.find((v) => v.privateIp === name && findSubnet(t, v.subnetId)?.vnet.id === loc.vnet.id);
        return { lines: n ? [...header(AZURE_DNS), `${name.split(".").reverse().join(".")}.in-addr.arpa  name = ${n.name}.internal.cloudapp.net`] : [...header(AZURE_DNS), `** server can't find ${name}: NXDOMAIN`] };
      }
      const ans = (asked ? resolveForVmVia(t, vm, name, asked) : resolveForVm(t, vm, name))!;
      const lookup = { name: name.toLowerCase().replace(/\.$/, ""), addresses: ans.ok ? ans.addresses : [] };
      const trail = ans.path.map((p) => `# PacketWalk: ${p}`);
      if (ans.timedOut) {
        return { lookup, lines: [...(win ? ["DNS request timed out.", "    timeout was 2 seconds.", ...header(ans.server), "*** Request to UnKnown timed-out"] : [";; connection timed out; no servers could be reached"]), "", ...trail, `# PacketWalk: ${ans.reason}`] };
      }
      const head = header(ans.server);
      // A DNS server that can't reach its forwarders answers SERVFAIL, not NXDOMAIN.
      const servfail = /SERVFAIL/.test(ans.reason ?? "");
      const miss = servfail ? (win ? `*** UnKnown can't find ${ans.name}: Server failed` : `** server can't find ${ans.name}: SERVFAIL`) : `** server can't find ${ans.name}: NXDOMAIN`;
      if (!ans.ok) return { lookup, lines: [...head, miss, "", ...trail, ...(ans.reason ? [`# PacketWalk: ${ans.reason}`] : [])] };
      const chain = ans.cnames.map(([from, to]) => (win ? `Aliases:  ${from}` : `${from}\tcanonical name = ${to}.`));
      const final = ans.cnames.length ? ans.cnames[ans.cnames.length - 1][1] : ans.name;
      const via = [...trail, ...(ans.source === "private-zone" ? [custom || ans.path.length ? `# PacketWalk: answered by private DNS zone ${ans.zone}.` : `# PacketWalk: answered by private DNS zone ${ans.zone}, linked to ${loc.vnet.name}.`] : ans.note ? [`# PacketWalk: ${ans.note}`] : [])];
      return { lookup, lines: win
        ? [...head, "Non-authoritative answer:", `Name:    ${final}`, ...(ans.addresses.length > 1 ? [`Addresses:  ${ans.addresses.join("\n          ")}`] : [`Address:  ${ans.addresses[0]}`]), ...chain, ...(via.length ? ["", ...via] : [])]
        : [...head, "Non-authoritative answer:", ...chain, ...ans.addresses.flatMap((ip) => [`Name:\t${final}`, `Address: ${ip}`]), ...(via.length ? ["", ...via] : [])] };
    }
    case "ping": {
      const host = args.find((a) => !a.startsWith("-") && !/^\d+$/.test(a)) ?? args[args.length - 1];
      const r = target(host);
      if (r.error) return { lines: win ? [`Ping request could not find host ${r.error}. Please check the name and try again.`] : [`ping: ${r.error}: Name or service not known`] };
      const tr = walk(t, { sourceVmId: vm.id, destinationIp: r.ip!, protocol: "Icmp" });
      return { trace: tr, destinationIp: r.ip, lines: win ? pingWin(r.ip!, tr, t) : pingLinux(host!, r.ip!, tr, t) };
    }
    case "test-netconnection":
    case "tnc": {
      if (!win) return { lines: [`${cmdRaw}: command not found (it's a Windows PowerShell cmdlet; try nc -zv)`] };
      const host = args.find((a, i) => !a.startsWith("-") && !(args[i - 1] ?? "").startsWith("-"));
      const portArg = flag(args, "-Port");
      const r = target(host);
      if (r.error) return { lines: [`WARNING: Name resolution of ${r.error} failed`, "", `ComputerName   : ${r.error}`, "RemoteAddress  :", "PingSucceeded  : False"] };
      if (!portArg) {
        const tr = walk(t, { sourceVmId: vm.id, destinationIp: r.ip!, protocol: "Icmp" });
        return { trace: tr, destinationIp: r.ip, lines: [...(tr.ok ? [] : [`WARNING: Ping to ${r.ip} failed with status: TimedOut`, ""]), `ComputerName           : ${host}`, `RemoteAddress          : ${r.ip}`, "InterfaceAlias         : Ethernet", `SourceAddress          : ${vm.privateIp}`, `PingSucceeded          : ${tr.ok ? "True" : "False"}`, ...(tr.ok ? ["PingReplyDetails (RTT) : 1 ms"] : []), ...why(tr)] };
      }
      const port = Number(portArg);
      const tr = walk(t, { sourceVmId: vm.id, destinationIp: r.ip!, protocol: "Tcp", port });
      return { trace: tr, destinationIp: r.ip, lines: [...(tr.ok ? [] : [`WARNING: TCP connect to (${r.ip} : ${port}) failed`, ""]), `ComputerName     : ${host}`, `RemoteAddress    : ${r.ip}`, `RemotePort       : ${port}`, "InterfaceAlias   : Ethernet", `SourceAddress    : ${vm.privateIp}`, `TcpTestSucceeded : ${tr.ok ? "True" : "False"}`, ...why(tr)] };
    }
    case "nc": {
      if (win) return { lines: ["'nc' is not recognized as an internal or external command (try Test-NetConnection)"] };
      const rest = args.filter((a) => !a.startsWith("-"));
      const [host, portStr] = rest;
      const r = target(host);
      if (r.error || !portStr) return { lines: [r.error ? `nc: getaddrinfo for host "${r.error}" port ${portStr ?? ""}: Name or service not known` : "usage: nc -zv <host> <port>"] };
      const port = Number(portStr);
      const tr = walk(t, { sourceVmId: vm.id, destinationIp: r.ip!, protocol: "Tcp", port });
      const line1 = tr.ok ? `Connection to ${host} ${port} port [tcp/*] succeeded!` : tr.symptom === "refused" ? `nc: connect to ${host} port ${port} (tcp) failed: Connection refused` : `nc: connect to ${host} port ${port} (tcp) timed out: Operation now in progress`;
      return { trace: tr, destinationIp: r.ip, lines: [line1, ...why(tr)] };
    }
    case "curl": {
      const c = parseCurl(args);
      if ("error" in c) return { lines: [c.error] };
      const { verbose, resolveArg, scheme, host, port } = c;
      // --resolve name:port:ip pins a name to an address, as real curl does.
      let ip: string | undefined;
      if (resolveArg) {
        const [rn, rp, rip] = resolveArg.split(":");
        if (rn?.toLowerCase() === host.toLowerCase() && Number(rp) === port && isIp(rip ?? "")) ip = rip;
      }
      ip ??= isIp(host) ? host : resolveName(t, vm, host);
      if (!ip) {
        const why = resolveForVm(t, vm, host)?.reason;
        return { lines: [`curl: (6) Could not resolve host: ${host}`, "", `# PacketWalk: ${why ?? "Name not found."} (Or pin it with --resolve name:port:ip.)`] };
      }
      const fqdn = isIp(host) ? undefined : host;
      const http = { ...c.request, headers: { host: port === (scheme === "https" ? 443 : 80) ? host : `${host}:${port}`, ...c.request.headers } };
      const tr = walk(t, { sourceVmId: vm.id, destinationIp: ip, protocol: "Tcp", port, fqdn, http });
      const pre = verbose ? [`*   Trying ${ip}:${port}...`] : [];
      const sent = [`> ${http.method} ${http.uri} HTTP/1.1`, ...Object.entries(http.headers).map(([k, v]) => `> ${k.replace(/(^|-)\w/g, (x) => x.toUpperCase())}: ${v}`), ">"];
      if (!tr.ok) {
        const err = tr.symptom === "refused" ? `curl: (7) Failed to connect to ${host} port ${port}: Connection refused` : `curl: (28) Failed to connect to ${host} port ${port} after 21000 ms: Timeout was reached`;
        return { trace: tr, destinationIp: ip, lines: [...pre, err, ...why(tr)] };
      }
      if (tr.service) {
        // Only the connection is simulated, not the storage REST API.
        const sv = tr.service;
        const where = sv.via === "private-endpoint" ? `through private endpoint ${nameOf(t, tr.delivered?.dstIp ?? "") ?? ip}` : "through its public endpoint";
        const status = sv.denied ? "403 This request is not authorized to perform this operation." : scheme === "http" ? "400 The account being accessed does not support http." : "200 OK";
        const head = verbose ? [...pre, `* Connected to ${host} (${ip}) port ${port}`, ...sent, `< HTTP/1.1 ${status}`, "<"] : [];
        const body = sv.denied
          ? ['<?xml version="1.0" encoding="utf-8"?><Error><Code>AuthorizationFailure</Code><Message>This request is not authorized to perform this operation.</Message></Error>', "", `# PacketWalk: ${sv.denied}`]
          : scheme === "http"
            ? ["The account being accessed does not support http.", "", "# PacketWalk: secure transfer (HTTPS only) is on by default for storage accounts; use https://."]
            : [`Connected to blob storage account ${sv.account} ${where}.`, "# PacketWalk: the connection is simulated; storage API responses aren't."];
        return { trace: tr, destinationIp: ip, lines: [...head, ...body] };
      }
      if (tr.gateway && tr.gateway.status !== 200) {
        // The gateway accepted the connection but couldn't serve the request (Learn application-gateway http-response-codes).
        const g = tr.gateway;
        const status = statusText(g.status);
        const v = verbose ? [...pre, `* Connected to ${host} (${ip}) port ${port}`, ...sent, `< HTTP/1.1 ${status}`, "<"] : [];
        return { trace: tr, destinationIp: ip, lines: [...v, `<html><head><title>${status}</title></head><body><center><h1>${status}</h1></center></body></html>`, "", `# PacketWalk: ${g.name}: ${g.detail}`, ...wafLines(g.waf)] };
      }
      if (ip === WHATS_MY_IP.ip) {
        // The "what's my IP" site echoes the source address it saw.
        const seen = tr.egressIp ?? "(an Azure-chosen default outbound IP)";
        const v = verbose ? [...pre, `* Connected to ${host} (${ip}) port ${port}`, ...sent, "< HTTP/1.1 200 OK", "<"] : [];
        return { trace: tr, destinationIp: ip, lines: [...v, seen, "", `# PacketWalk: ${tr.summary}`] };
      }
      const servedBy = tr.delivered ? nameOf(t, tr.delivered.dstIp) : undefined;
      const listener = t.vms.find((v) => v.privateIp === tr.delivered?.dstIp)?.listeners?.find((l) => l.port === tr.delivered?.port);
      const body = listener?.body ?? `Hello from ${servedBy ?? ip} (simulated web server)`;
      const v = verbose ? [...pre, `* Connected to ${host} (${ip}) port ${port}`, ...sent, "< HTTP/1.1 200 OK", "<"] : [];
      return { trace: tr, destinationIp: ip, lines: [...v, body, ...(tr.gateway?.waf?.log.length ? ["", `# PacketWalk: ${tr.gateway.waf.summary}`, ...wafLines(tr.gateway.waf)] : [])] };
    }
    case "tracert":
    case "traceroute": {
      if (win !== (cmd === "tracert")) return { lines: [win ? "'traceroute' is not recognized (try tracert)" : "tracert: command not found (try traceroute)"] };
      const host = args.find((a) => !a.startsWith("-"));
      const r = target(host);
      if (r.error) return { lines: [win ? `Unable to resolve target system name ${r.error}.` : `${r.error}: Name or service not known`] };
      const tr = walk(t, { sourceVmId: vm.id, destinationIp: r.ip!, protocol: "Icmp" });
      // Azure's routing isn't hop-visible: only appliances (VMs and firewalls that forward) show up.
      const hopIps = tr.hops.map((id) => t.vms.find((v) => v.id === id)?.privateIp ?? (() => { const f = firewalls(t).find((x) => x.id === id); return f ? firewallPrivateIp(t, f) : undefined; })() ?? "?");
      const hopLines = hopIps.map((ip, i) => (win ? `  ${i + 1}     1 ms     1 ms     1 ms  ${ip}` : ` ${i + 1}  ${ip}  1.012 ms  0.987 ms  1.001 ms`));
      const n = hopLines.length + 1;
      const last = tr.ok ? (win ? `  ${n}     1 ms     1 ms     1 ms  ${r.ip}` : ` ${n}  ${r.ip}  1.204 ms  1.150 ms  1.190 ms`) : (win ? `  ${n}     *        *        *     Request timed out.` : ` ${n}  * * *`);
      const head = win ? [`Tracing route to ${r.ip} over a maximum of 30 hops`, ""] : [`traceroute to ${host} (${r.ip}), 30 hops max, 60 byte packets`];
      return { trace: tr, destinationIp: r.ip, lines: [...head, ...hopLines, last, ...(win ? ["", "Trace complete."] : []), "(Azure doesn't show its own routing as hops; only appliances that forward traffic appear.)", ...why(tr)] };
    }
    default:
      return { lines: [win ? `'${cmdRaw}' is not recognized as an internal or external command. Type help.` : `${cmdRaw}: command not found. Type help.`] };
  }
}

/** The simulator's explanation, shown under a failure. */
function why(tr: Trace): string[] {
  return tr.ok ? [] : ["", `# PacketWalk: ${tr.summary}`];
}

function pingWin(ip: string, tr: Trace, t: Topology): string[] {
  const ttl = t.vms.find((v) => v.privateIp === ip)?.os === "Windows" ? 128 : 64;
  const reply = tr.ok ? `Reply from ${ip}: bytes=32 time=1ms TTL=${ttl}` : "Request timed out.";
  return [`Pinging ${ip} with 32 bytes of data:`, reply, reply, reply, reply, "", `Ping statistics for ${ip}:`, `    Packets: Sent = 4, Received = ${tr.ok ? 4 : 0}, Lost = ${tr.ok ? 0 : 4} (${tr.ok ? 0 : 100}% loss),`, ...why(tr)];
}

function pingLinux(host: string, ip: string, tr: Trace, t: Topology): string[] {
  const ttl = t.vms.find((v) => v.privateIp === ip)?.os === "Windows" ? 128 : 64;
  const replies = tr.ok ? [1, 2, 3, 4].map((i) => `64 bytes from ${ip}: icmp_seq=${i} ttl=${ttl} time=1.0${i} ms`) : [];
  return [`PING ${host} (${ip}) 56(84) bytes of data.`, ...replies, "", `--- ${host} ping statistics ---`, `4 packets transmitted, ${tr.ok ? 4 : 0} received, ${tr.ok ? 0 : 100}% packet loss`, ...why(tr)];
}

function parse(prefix: string) {
  const [ip, bits] = prefix.split("/");
  const n = ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return { net: (n & mask) >>> 0, mask };
}
const dotted = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
const maskOf = (p: string) => dotted(parse(p).mask);
/** Azure answers on the subnet's first address (.1) as the default gateway. */
const gatewayOf = (p: string) => dotted(parse(p).net + 1);
const broadcastOf = (p: string) => { const { net, mask } = parse(p); return dotted((net | (~mask >>> 0)) >>> 0); };

