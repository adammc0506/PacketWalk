// The terminal on a simulated instance: familiar commands, answered by the packet walk. Nothing is sent.
import { accountLabel, ownerOf } from "./accounts";
import { broadcastOf, flag, gatewayOf, maskOf, parseCurl, tokens } from "../shared/shell";
import { CHECK_IP, dnsSettings, INTERNET_HOSTS, privateDnsName, publicDnsName, queryDns } from "./dns";
import { CLOUDFRONT, serviceNamed, serviceOf } from "./services";
import { answerAtEdge, distributionNamed } from "./edge";
import { endpointNamed } from "./interfaceEndpoints";
import { policyAllows } from "./vpcEndpoints";
import { zonesOfVpc } from "./hostedZones";
import { rulesFor, rulesOfVpc } from "./resolver";
import { publicIpOf, subnetOf, webStatus } from "./instances";
import { balancerOf, loadBalancerDnsName, loadBalancersInVpc } from "./loadBalancers";
import { statusLine, throughLoadBalancer, webBody } from "./loadBalancing";
import { firewallEndpoint } from "./networkFirewall";
import type { WebHello } from "./firewallInspection";
import { networkAclFor, networkAclVerdict } from "./networkAcls";
import { otherVpcId, peeringsOf } from "./peering";
import { vpcOf } from "./routes";
import { interfaceEndpoints, nameOf, REGION, type AwsTopology, type Instance, type Listener, type Subnet } from "./topology";
import { shareTransitGateway } from "./transitGateways";
import { linksOfCustomer, vpcsBehindLink } from "./directConnect";
import { siteHosts } from "./vpn";
import { walk, type AwsTrace, type AwsWalkRequest } from "./walk";

export interface AwsCommandResult {
  lines: string[];
  clear?: boolean;
  /** The connection test behind the command, if any: for the map and lab steps. */
  test?: { request: AwsWalkRequest; trace: AwsTrace };
  /** For nslookup: the name asked, and the addresses returned (none when there's no such name). */
  lookup?: { name: string; addresses: string[] };
  /** For curl: the answer a load balancer gave or passed on. */
  http?: { loadBalancerId: string; status: number };
}

export const AWS_COMMANDS: { usage: string; os?: "Windows" | "Linux" }[] = [
  { usage: "ping <host>" },
  { usage: "curl [-v] [--resolve name:port:ip] http(s)://<host>[:port]/" },
  { usage: "nc -zv <host> <port>", os: "Linux" },
  { usage: "Test-NetConnection <host> [-Port <n>] (or tnc)", os: "Windows" },
  { usage: "traceroute [-I | -T [-p <port>]] <host> (UDP, or ICMP, or TCP)", os: "Linux" },
  { usage: "tracert <host>", os: "Windows" },
  { usage: "nslookup <name> [server]" },
  { usage: "aws s3 ls s3://<bucket> [--endpoint-url https://bucket.vpce-...]" },
  { usage: "ip addr", os: "Linux" },
  { usage: "ipconfig [/all]", os: "Windows" },
  { usage: "clear" },
  { usage: "help" },
];

const note = (text: string) => `# PacketWalk: ${text}`;
const isIp = (s: string) => /^\d+(\.\d+){3}$/.test(s) && s.split(".").every((o) => Number(o) <= 255);
const portOf = (s: string | undefined) => (s && /^\d{1,5}$/.test(s) && Number(s) >= 1 && Number(s) <= 65535 ? Number(s) : undefined);
const reached = (tr: AwsTrace) => tr.ok || tr.symptom === "refused";
/** The simulator's explanation, under a failure. */
const why = (tr: AwsTrace) => (tr.ok ? [] : ["", note(tr.summary)]);

/**
 * What the machine shows before each command. The user names are the images' own: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/managing-users.html
 * The host's name comes from its private address, the default hostname type: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/hostname-types.html
 */
export function shellPrompt(i: Instance): string {
  const host = `ip-${i.networkInterface.privateIp.replace(/\./g, "-")}`;
  return i.os === "Windows" ? "PS C:\\Users\\Administrator>" : i.os === "Ubuntu" ? `ubuntu@${host}:~$` : `[ec2-user@${host} ~]$`;
}

/** `turn`: how many commands this terminal ran before, so that a load balancer's round robin moves on. */
export function runAwsCommand(t: AwsTopology, instanceId: string, line: string, turn = 0): AwsCommandResult {
  const i = t.instances.find((x) => x.id === instanceId);
  const subnet = i && subnetOf(t, i);
  const vpc = subnet && vpcOf(t, subnet);
  if (!i || !vpc) return { lines: ["There's no such instance."] };
  if (i.state !== "running") return { lines: ["The instance is stopped. Start it to use its terminal."] };
  const win = i.os === "Windows";
  const words = tokens(line.trim());
  // These sessions run as the image's own user, who may use sudo.
  if (!win && words[0] === "sudo") words.shift();
  const [cmdRaw, ...args] = words;
  if (!cmdRaw) return { lines: [] };
  const missing = (hint: string): AwsCommandResult => ({ lines: [win ? `${cmdRaw}: The term '${cmdRaw}' is not recognized. ${hint}` : `${cmdRaw}: command not found. ${hint}`] });

  /** An address, or the lines to show instead. */
  const target = (host: string, failure: string): { ip: string } | { lines: string[] } => {
    if (isIp(host)) return { ip: host };
    const { answer, failure: silence } = queryDns(t, i, host);
    if (!answer) return { lines: [failure, "", note(silence!)] };
    return "address" in answer ? { ip: answer.address } : "failed" in answer ? { lines: [failure, "", note(answer.failed)] } : { lines: "missing" in answer ? [failure, "", note(answer.missing)] : [note(answer.unknown)] };
  };
  const test = (request: AwsWalkRequest) => ({ request, trace: walk(t, request) });
  const tcp = (destinationIp: string, port: number, web?: WebHello) => test({ source: i.id, destinationIp, protocol: "tcp", port, ...(web ? { web } : {}), ...(turn ? { flow: turn } : {}) });
  const icmp = (destinationIp: string) => test({ source: i.id, destinationIp, protocol: "icmp" });

  switch (cmdRaw.toLowerCase()) {
    case "help":
      return { lines: ["Commands on this simulated instance:", ...AWS_COMMANDS.filter((c) => !c.os || c.os === (win ? "Windows" : "Linux")).map((c) => `  ${c.usage}`),
        `Hosts are IPv4 addresses, or one of the simulated names on the internet: ${Object.keys(INTERNET_HOSTS).join(", ")}.`, "Instances have DNS names too, once their VPC has DNS hostnames on: see an instance's Details tab. So have the records of a private hosted zone associated with the VPC, and names that a Resolver rule forwards.", `curl${win ? ".exe" : ""} https://${CHECK_IP} shows the public address your internet traffic leaves from.`] };
    case "clear":
    case "cls":
      return { lines: [], clear: true };

    case "ip": {
      if (win) return missing("Try ipconfig.");
      if (!/^a(d|dd|ddr|ddre|ddres|ddress)?$/.test(args[0] ?? "")) return { lines: ["Only 'ip addr' is simulated."] };
      return { lines: ["1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536", "    inet 127.0.0.1/8 scope host lo",
        // eth0 and 9001: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-mtu.html, which adds that the interface can have another name.
        "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 9001", `    inet ${i.networkInterface.privateIp}/${subnet.cidr.split("/")[1]} brd ${broadcastOf(subnet.cidr)} scope global dynamic eth0`, ...publicNote(t, i)] };
    }
    case "ipconfig": {
      if (!win) return missing("Try ip addr.");
      const all = args.some((a) => a.toLowerCase() === "/all");
      const dns = dnsSettings(t, vpc, i.os);
      return { lines: ["", "Windows IP Configuration", "", "Ethernet adapter Ethernet:", "", ...(dns.domains.length ? [`   Connection-specific DNS Suffix  . : ${dns.domains[0]}`] : []), `   IPv4 Address. . . . . . . . . . . : ${i.networkInterface.privateIp}`, `   Subnet Mask . . . . . . . . . . . : ${maskOf(subnet.cidr)}`,
        // The VPC router's address: https://docs.aws.amazon.com/vpc/latest/userguide/subnet-sizing.html
        `   Default Gateway . . . . . . . . . : ${gatewayOf(subnet.cidr)}`, ...(all ? dns.servers.map((s, n) => `${n ? " ".repeat(39) : "   DNS Servers . . . . . . . . . . . : "}${s}`) : []), ...publicNote(t, i)] };
    }

    case "aws": return awsCli(t, i, args, target, tcp);

    case "nslookup": return nslookup(t, i, args, win);

    case "ping": {
      // The host is the first word that isn't an option or an option's number, as in "ping -c 4 10.0.0.4".
      const host = args.find((a, n) => !a.startsWith("-") && !(/^\d+$/.test(a) && args[n - 1]?.startsWith("-")));
      if (!host) return { lines: ["Usage: ping <host>"] };
      const to = target(host, win ? `Ping request could not find host ${host}. Please check the name and try again.` : `ping: ${host}: Name or service not known`);
      if ("lines" in to) return to;
      const done = icmp(to.ip);
      const { ok } = done.trace;
      // AWS doesn't document the TTL a reply arrives with inside a VPC, so none is shown.
      const lines = win
        ? [`Pinging ${host === to.ip ? "" : `${host} [`}${to.ip}${host === to.ip ? "" : "]"} with 32 bytes of data:`, ...Array(4).fill(ok ? `Reply from ${to.ip}: bytes=32 time=1ms` : "Request timed out."), "", `Ping statistics for ${to.ip}:`, `    Packets: Sent = 4, Received = ${ok ? 4 : 0}, Lost = ${ok ? 0 : 4} (${ok ? 0 : 100}% loss),`]
        : [`PING ${host} (${to.ip}) 56(84) bytes of data.`, ...(ok ? [1, 2, 3, 4].map((n) => `64 bytes from ${to.ip}: icmp_seq=${n} time=1.0${n} ms`) : []), "", `--- ${host} ping statistics ---`, `4 packets transmitted, ${ok ? 4 : 0} received, ${ok ? 0 : 100}% packet loss`];
      return { test: done, lines: [...lines, ...why(done.trace)] };
    }

    case "test-netconnection":
    case "tnc": {
      if (!win) return missing("It's a Windows PowerShell command. Try nc -zv.");
      const host = flag(args, "-ComputerName") ?? args.find((a, n) => !a.startsWith("-") && !args[n - 1]?.startsWith("-"));
      const portArg = flag(args, "-Port");
      const port = portOf(portArg);
      if (!host || (args.some((a) => /^-port$/i.test(a)) && !port)) return { lines: ["Usage: Test-NetConnection <host> [-Port <n>]"] };
      const to = target(host, `WARNING: Name resolution of ${host} failed`);
      if ("lines" in to) return to;
      const done = port ? tcp(to.ip, port) : icmp(to.ip);
      const { ok } = done.trace;
      const table = [["ComputerName", host], ["RemoteAddress", to.ip], ...(port ? [["RemotePort", String(port)]] : []), ["InterfaceAlias", "Ethernet"], ["SourceAddress", i.networkInterface.privateIp],
        ...(port ? [["TcpTestSucceeded", ok ? "True" : "False"]] : [["PingSucceeded", ok ? "True" : "False"], ...(ok ? [["PingReplyDetails (RTT)", "1 ms"]] : [])])];
      return { test: done, lines: [...(ok ? [] : [port ? `WARNING: TCP connect to (${to.ip} : ${port}) failed` : `WARNING: Ping to ${to.ip} failed with status: TimedOut`, ""]), ...table.map(([k, v]) => `${k.padEnd(port ? 16 : 22)} : ${v}`), ...why(done.trace)] };
    }

    case "nc": {
      if (win) return missing("Try Test-NetConnection.");
      if (args.some((a) => /^-[a-z]*u/.test(a))) return { lines: [note("nc over UDP isn't simulated. It can't tell an open port from a silent one anyway.")] };
      const [host, portArg] = args.filter((a, n) => !a.startsWith("-") && args[n - 1] !== "-w");
      const port = portOf(portArg);
      if (!host || !port) return { lines: ["usage: nc -zv <host> <port>"] };
      const to = target(host, `nc: getaddrinfo for host "${host}" port ${port}: Name or service not known`);
      if ("lines" in to) return to;
      const done = tcp(to.ip, port);
      const { ok, symptom } = done.trace;
      return { test: done, lines: [ok ? `Connection to ${host} ${port} port [tcp/*] succeeded!` : `nc: connect to ${host} port ${port} (tcp) failed: Connection ${symptom === "refused" ? "refused" : "timed out"}`, ...why(done.trace)] };
    }

    case "curl":
    case "curl.exe": {
      if (!win && cmdRaw !== "curl") return missing("Try curl.");
      const c = parseCurl(args);
      if ("error" in c) return { lines: [c.error] };
      if (!portOf(String(c.port))) return { lines: ["curl: (3) URL rejected: Port number was not a decimal number between 0 and 65535"] };
      const [pinName, pinPort, pinIp] = c.resolveArg?.split(":") ?? [];
      const to = pinName?.toLowerCase() === c.host.toLowerCase() && Number(pinPort) === c.port && isIp(pinIp ?? "") ? { ip: pinIp } : target(c.host, `curl: (6) Could not resolve host: ${c.host}`);
      if ("lines" in to) return to;
      // -H changes the Host header, not the server name in TLS: that comes from the URL, and an address isn't one (RFC 6066, section 3).
      const connection = tcp(to.ip, c.port, c.scheme === "https" ? { type: "TLS_SNI", ...(isIp(c.host) ? {} : { host: c.host }) } : { type: "HTTP_HOST", host: c.request.headers.host ?? c.host });
      const trying = c.verbose ? [`*   Trying ${to.ip}:${c.port}...`] : [];
      // The name in the URL is the Host header, unless -H gives another.
      const { trace: tr, answer } = throughLoadBalancer(t, connection.request, connection.trace, { host: c.request.headers.host ?? c.host, uri: c.request.uri, turn, details: c.request });
      const done = { request: connection.request, trace: tr };
      if (answer) {
        if (c.scheme === "https") return { test: connection, lines: [...trying, note(`the listener on port ${c.port} takes HTTP, not HTTPS. HTTPS listeners, which need a certificate, aren't simulated. Use http://.`)] };
        const talk = c.verbose ? [...trying, `* Connected to ${c.host} (${to.ip}) port ${c.port}`, `> ${c.request.method} ${c.request.uri} HTTP/1.1`, `> Host: ${c.request.headers.host ?? c.host}`, ">", `< HTTP/1.1 ${statusLine(answer.status)}`, "<"] : [];
        return { test: done, http: { loadBalancerId: answer.loadBalancer.id, status: answer.status }, lines: [...talk, ...(answer.body ? answer.body.split("\n") : []), "", note(answer.why)] };
      }
      // The connection was there. A blocked HTTP request stops after the GET, HTTPS during the handshake (https://repost.aws/knowledge-center/network-firewall-configure-domain-rules).
      if (!tr.ok && tr.opened) return { test: done, lines: [...trying, ...(c.verbose ? [`* Connected to ${c.host} (${to.ip}) port ${c.port}`, ...(c.scheme === "http" ? [`> ${c.request.method} ${c.request.uri} HTTP/1.1`, `> Host: ${c.request.headers.host ?? c.host}`, ">"] : [])] : []),
        tr.symptom === "refused" ? `curl: (${c.scheme === "https" ? 35 : 56}) Recv failure: Connection reset by peer` : note("curl hangs here: it's connected, but no answer comes."), ...why(tr)] };
      if (!tr.ok) return { test: done, lines: [...trying, tr.symptom === "refused" ? `curl: (7) Failed to connect to ${c.host} port ${c.port}: Connection refused` : `curl: (28) Failed to connect to ${c.host} port ${c.port}: Connection timed out`, ...why(tr)] };
      const at = t.instances.find((x) => x.id === tr.delivered?.instanceId);
      if (tr.service) return { test: done, lines: [...trying, ...serviceReply(t, tr, c.scheme, c.host, c.request.uri, c.verbose, to.ip)] };
      if (to.ip === CLOUDFRONT.viewerIp) return { test: done, lines: [...trying, ...edgeReply(t, tr, c, to.ip, turn)] };
      if (!at && !tr.path.includes("internet")) return { test: done, lines: [...trying, note(`${tr.summary} The connection is simulated, what it says isn't.`)] };
      const status = at ? webStatus(at, c.request.uri) : 200;
      const body = at ? webBody(nameOf(at) || at.id, status) : to.ip === INTERNET_HOSTS[CHECK_IP] ? tr.egressIp! : `Hello from ${c.host} (simulated internet host)`;
      const talk = c.verbose ? [...trying, `* Connected to ${c.host} (${to.ip}) port ${c.port}`, `> ${c.request.method} ${c.request.uri} HTTP/1.1`, `> Host: ${c.host}`, ">", `< HTTP/1.1 ${statusLine(status)}`, "<"] : [];
      const passer = t.loadBalancers.find((l) => l.id === tr.forwarded?.id);
      return { test: done, ...(passer ? { http: { loadBalancerId: passer.id, status } } : {}), lines: [...talk, body, ...(passer && at ? ["", note(`the Network Load Balancer ${passer.name} passed the connection on to ${nameOf(at) || at.id}, which sees ${tr.delivered!.sourceIp} as the client.`)] : [])] };
    }

    case "traceroute":
    case "tracert": {
      if (win !== (cmdRaw.toLowerCase() === "tracert")) return missing(win ? "Try tracert." : "Try traceroute.");
      return traceroute(t, i, subnet, args, win, target, test);
    }
    default:
      return missing("Type help.");
  }
}

/** The VPC endpoint a connection went through, if any. */
const endpointOf = (t: AwsTopology, tr: AwsTrace) => t.vpcEndpoints.find((e) => tr.path.includes(e.id));

/**
 * What S3 says to a request about a bucket. The endpoint's policy comes on top of every other permission ("An endpoint policy does not override or replace identity-based policies or
 * resource-based policies": https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-access.html), and only counts on the way through that endpoint. AWS doesn't say which of the two errors comes first for a bucket that isn't there; here it's the policy's.
 * Codes and texts: https://docs.aws.amazon.com/AmazonS3/latest/developerguide/ErrorResponses.html. A policy's refusal says no more than "Access Denied" here:
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/troubleshoot-403-errors.html says so for an endpoint policy and an account in an organization, and also shows a longer message for endpoint policies ("because no VPC endpoint
 * policy allows the s3:GetObject action") without saying when that comes.
 */
function bucketAnswer(t: AwsTopology, tr: AwsTrace, bucket: string): { code: "AccessDenied" | "NoSuchBucket"; text: string; why: string } | undefined {
  const e = endpointOf(t, tr);
  if (e && !policyAllows(e.policy, bucket)) return { code: "AccessDenied", text: "Access Denied", why: `the network is fine: the connection reached Amazon S3 through ${nameOf(e) || e.id}. That endpoint's policy ${e.policy!.effect === "Deny" ? "denies" : "doesn't allow"} the bucket ${bucket}.` };
  if (!t.buckets.some((b) => b.id === bucket)) return { code: "NoSuchBucket", text: "The specified bucket does not exist", why: `the network is fine, but there's no bucket called ${bucket}. Create it on the Buckets page.` };
  return undefined;
}

const wayText = (t: AwsTopology, tr: AwsTrace): string => {
  const e = endpointOf(t, tr);
  return e ? `through the ${e.type} endpoint ${nameOf(e) || e.id}, from a private address.` : `over the public endpoint, from ${tr.egressIp}.`;
};

/**
 * `aws s3 ls s3://bucket`, also with the endpoint-specific `--endpoint-url https://bucket.vpce-...` (https://docs.aws.amazon.com/AmazonS3/latest/userguide/privatelink-interface-endpoints.html): https://docs.aws.amazon.com/cli/latest/userguide/cli-services-s3-commands.html. The instance is taken to have the AWS CLI and a role that may list every bucket: IAM isn't simulated yet.
 * The bucket's name goes in the host name, except when it has a period, which the certificate wouldn't cover (VirtualHosting.html).
 */
function awsCli(t: AwsTopology, i: Instance, given: string[], target: (host: string, failure: string) => { ip: string } | { lines: string[] }, tcp: (ip: string, port: number, web?: WebHello) => { request: AwsWalkRequest; trace: AwsTrace }): AwsCommandResult {
  const args = [...given];
  /** Takes an option and its value out of the arguments. */
  const option = (name: string) => { const n = args.indexOf(name); return n < 0 ? undefined : args.splice(n, 2)[1] ?? ""; };
  const region = option("--region"), endpointUrl = option("--endpoint-url");
  const uri = args[2];
  const bucket = /^s3:\/\/([^/]+)\/?$/.exec(uri ?? "")?.[1];
  if (args[0] !== "s3" || args[1] !== "ls" || !bucket || args.length > 3 || (region !== undefined && region !== REGION.code)) return { lines: [note("of the AWS CLI, only 'aws s3 ls s3://<bucket>' is simulated, in the instance's own Region, with --endpoint-url for an interface endpoint.")] };
  const own = endpointUrl === undefined ? undefined : /^https:\/\/([^/:]+)\/?$/.exec(endpointUrl)?.[1]?.toLowerCase();
  if (endpointUrl !== undefined && (!own || endpointNamed(t, own)?.prefix !== "bucket")) return { lines: [note("PacketWalk takes only the DNS names of an interface endpoint for Amazon S3 as --endpoint-url, with 'bucket' in place of the *: https://bucket.vpce-... See the endpoint's Details tab.")] };
  const s3 = own ?? serviceOf("s3").host;
  const host = bucket.includes(".") ? s3 : `${bucket}.${s3}`;
  if (!serviceNamed(bucket.includes(".") ? serviceOf("s3").host : `${bucket}.${serviceOf("s3").host}`)) return { lines: [note(`'${bucket}' can't be a bucket's name.`)] };
  const url = `https://${host}/${host === s3 ? bucket : ""}`;
  const to = target(host, `Could not connect to the endpoint URL: "${url}"`);
  if ("lines" in to) return to;
  const done = tcp(to.ip, 443, { type: "TLS_SNI", host });
  const tr = done.trace;
  if (!tr.ok) return { test: done, lines: [tr.symptom === "refused" ? `Could not connect to the endpoint URL: "${url}"` : `Connect timeout on endpoint URL: "${url}"`, ...why(tr)] };
  if (tr.service !== "s3") return { test: done, lines: [note(`${host} leads to ${to.ip}, which isn't Amazon S3.`)] };
  const refused = bucketAnswer(t, tr, bucket);
  if (refused) return { test: done, lines: [`An error occurred (${refused.code}) when calling the ListObjectsV2 operation: ${refused.text}`, "", note(refused.why)] };
  const owner = ownerOf(t.buckets.find((b) => b.id === bucket)!);
  // "The resource-based policy in AccountB must allow the requester in AccountA": https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic-cross-account.html. The bucket policies here only name distributions.
  if (owner !== ownerOf(i)) return { test: done, lines: ["An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied", "", note(`the network is fine, but ${bucket} belongs to another account, ${accountLabel(t, owner)}. Its bucket policy would have to allow this one too, which isn't simulated.`)] };
  // Without --recursive it groups by "/": the prefixes first, as "PRE images/" (https://docs.aws.amazon.com/cli/latest/reference/s3/ls.html, "Example 2").
  const keys = t.buckets.find((b) => b.id === bucket)!.objects ?? [];
  const prefixes = [...new Set(keys.filter((k) => k.includes("/")).map((k) => `${k.split("/")[0]}/`))].sort();
  const listed = [...prefixes.map((p) => `${"PRE".padStart(30)} ${p}`), ...keys.filter((k) => !k.includes("/")).sort().map((k) => `${" ".repeat(30)} ${k}`)];
  return { test: done, lines: keys.length ? [...listed, "", note(`it worked. Dates and sizes aren't simulated. The request went ${wayText(t, tr)}`)] : [note(`it worked. The bucket is empty, so there's nothing to list. The request went ${wayText(t, tr)}`)] };
}

/** What CloudFront sends back to curl. */
function edgeReply(t: AwsTopology, tr: AwsTrace, c: Exclude<ReturnType<typeof parseCurl>, { error: string }>, ip: string, turn: number): string[] {
  const d = distributionNamed(t, c.request.headers.host ?? c.host);
  if (!d) return [note(`${ip} is CloudFront, but no distribution has the name ${c.request.headers.host ?? c.host}. What it says then isn't simulated.`)];
  if (c.port !== (c.scheme === "https" ? 443 : 80)) return [note("PacketWalk simulates CloudFront on port 80 for HTTP and 443 for HTTPS only.")];
  const answer = answerAtEdge(t, d, { scheme: c.scheme === "https" ? "https" : "http", uri: c.request.uri, turn, details: c.request, clientIp: tr.egressIp });
  if (answer.status === undefined) return [note(answer.why)];
  const talk = c.verbose ? [`* Connected to ${c.host} (${ip}) port ${c.port}`, `> ${c.request.method} ${c.request.uri} HTTP/1.1`, `> Host: ${d.domainName}`, ">", `< HTTP/1.1 ${statusLine(answer.status)}`, ...(answer.location ? [`< Location: ${answer.location}`] : []), "<"] : [];
  return [...talk, ...(answer.body ? [answer.body] : []), "", note(answer.why)];
}

/** What an AWS service sends back to curl, which has no AWS credentials: "By default, new buckets, access points, and objects don't allow public access" (create-bucket-overview.html, S3 user guide). */
function serviceReply(t: AwsTopology, tr: AwsTrace, scheme: string, host: string, uri: string, verbose: boolean, ip: string): string[] {
  const service = serviceOf(tr.service!);
  const connected = `the connection to ${service.label} works, ${wayText(t, tr)}`;
  const at = endpointNamed(t, host.toLowerCase());
  const named = at ? { service: serviceOf(at.endpoint.service), bucket: at.bucket } : serviceNamed(host.toLowerCase());
  const bucket = named?.service.key === "s3" ? named.bucket ?? uri.split(/[/?]/)[1] : undefined;
  if (!bucket) return [note(`${connected} What it says to this request isn't simulated.`)];
  if (named?.bucket?.includes(".") && scheme === "https") return [`curl: (60) SSL: no alternative certificate subject name matches target host name '${host}'`, "", note("S3's certificate doesn't cover bucket names with a period in the host name. Use http, or put the bucket's name in the path.")];
  const answer = bucketAnswer(t, tr, bucket) ?? { code: "AccessDenied", text: "Access Denied", why: `${connected} But curl sends no AWS credentials, and buckets aren't public by default. 'aws s3 ls s3://${bucket}' does send them.` };
  const status = answer.code === "NoSuchBucket" ? "404 Not Found" : "403 Forbidden";
  return [...(verbose ? [`* Connected to ${host} (${ip}) port ${scheme === "https" ? 443 : 80}`, `< HTTP/1.1 ${status}`, "<"] : []), '<?xml version="1.0" encoding="UTF-8"?>', `<Error><Code>${answer.code}</Code><Message>${answer.text}</Message></Error>`, "", note(answer.why)];
}

/** "Your instance is only aware of the private (internal) IP address space": https://docs.aws.amazon.com/vpc/latest/userguide/VPC_Internet_Gateway.html */
function publicNote(t: AwsTopology, i: Instance): string[] {
  const ip = publicIpOf(t, i);
  return ip ? ["", note(`the public address ${ip} isn't here. Only the internet gateway knows it, and translates it.`)] : [];
}

/** Without a server it asks the ones the instance got from DHCP: see `queryDns`. */
function nslookup(t: AwsTopology, i: Instance, args: string[], win: boolean): AwsCommandResult {
  const [name, given] = args;
  if (!name || name.startsWith("-") || (given !== undefined && !isIp(given))) return { lines: ["Usage: nslookup <name> [server's address]"] };
  if (isIp(name)) return { lines: [note("looking up a name by its address isn't simulated.")] };
  const { server, name: full, answer, failure, test: asking } = queryDns(t, i, name, given);
  // Asking the VPC's own server is no connection test, unless it forwards the query: it would only replace a real one on the map.
  const test = asking ? { test: asking } : {};
  if (!answer) return { ...test, lines: [...(win ? ["DNS request timed out.", "    timeout was 2 seconds."] : [";; connection timed out; no servers could be reached"]), "", note(failure!)] };
  if ("unknown" in answer) return { ...test, lines: [note(answer.unknown)] };
  const asked = name.toLowerCase().replace(/\.$/, "");
  const head = [`Server:  ${win ? "UnKnown" : server}`, `Address:  ${server}${win ? "" : "#53"}`, ""];
  if ("failed" in answer) return { ...test, lookup: { name: asked, addresses: [] }, lines: [...head, win ? `*** UnKnown can't find ${asked}: Server failed` : `** server can't find ${asked}: SERVFAIL`, "", note(answer.failed)] };
  // The name is there, without an address (NODATA). Linux says so; Windows only repeats the name.
  if ("missing" in answer && answer.noData) return { ...test, lookup: { name: asked, addresses: [] }, lines: [...head, win ? `Name:    ${full}` : `*** Can't find ${asked}: No answer`, "", note(answer.missing)] };
  if ("missing" in answer) return { ...test, lookup: { name: asked, addresses: [] }, lines: [...head, win ? `*** UnKnown can't find ${asked}: Non-existent domain` : `** server can't find ${asked}: NXDOMAIN`, "", note(answer.missing)] };
  const addresses = answer.addresses ?? [answer.address];
  const cnames = answer.cnames ?? [];
  const final = cnames.length ? cnames[cnames.length - 1][1] : full;
  const more = answer.note ? ["", note(answer.note)] : [];
  if (win) return { ...test, lookup: { name: asked, addresses }, lines: [...head, "Non-authoritative answer:", `Name:    ${final}`, addresses.length > 1 ? `Addresses:  ${addresses.join("\n          ")}` : `Address: ${addresses[0]}`, ...(cnames.length ? [`Aliases:  ${cnames.map(([from]) => from).join("\n          ")}`] : []), ...more] };
  return { ...test, lookup: { name: asked, addresses }, lines: [...head, "Non-authoritative answer:", ...cnames.map(([from, to]) => `${from}\tcanonical name = ${to}.`), ...addresses.flatMap((ip) => [`Name:    ${final}`, `Address: ${ip}`]), ...more] };
}

/**
 * Linux sends UDP to port 33434 and up unless told to use ICMP (-I) or TCP (-T, port 80 unless -p): https://man7.org/linux/man-pages/man8/traceroute.8.html
 * Windows sends ICMP echo requests: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/tracert
 * "You should see the private IP address of the NAT gateway in one of the hops (usually the first hop)", so the VPC's router doesn't show itself:
 * https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateway-scenarios.html
 */
function traceroute(t: AwsTopology, i: Instance, subnet: Subnet, args: string[], win: boolean, target: (host: string, failure: string) => { ip: string } | { lines: string[] }, test: (r: AwsWalkRequest) => { request: AwsWalkRequest; trace: AwsTrace }): AwsCommandResult {
  const host = args.find((a, n) => !a.startsWith("-") && args[n - 1] !== "-p");
  const method = win || args.includes("-I") ? "icmp" : args.includes("-T") ? "tcp" : "udp";
  const port = args.includes("-p") ? portOf(flag(args, "-p")) : method === "tcp" ? 80 : 33434;
  if (!host || !port) return { lines: [win ? "Usage: tracert <host>" : "Usage: traceroute [-I | -T [-p <port>]] <host>"] };
  const to = target(host, win ? `Unable to resolve target system name ${host}.` : `${host}: Name or service not known`);
  if ("lines" in to) return to;
  const { ip } = to;
  const done = test(method === "icmp" ? { source: i.id, destinationIp: ip, protocol: "icmp" } : { source: i.id, destinationIp: ip, protocol: method, port });
  const tr = done.trace;
  const notes: string[] = [];
  const rows: (string | undefined)[] = [];
  for (const id of tr.hops) {
    if (firewallEndpoint(t, id) && !notes.length) notes.push(note("a firewall endpoint is on the way. AWS's documentation doesn't say whether it shows itself, or what the firewall does with the messages that make up a trace, so it isn't listed."));
    const nat = t.natGateways.find((n) => n.id === id);
    if (!nat) continue;
    if (nat.availabilityMode === "regional") { rows.push(undefined); notes.push(note("a regional NAT gateway has no private address, and AWS doesn't document what it shows here.")); continue; }
    // It reveals itself with an ICMP "time exceeded" message (type 11, code 0: RFC 792), which stateless network ACLs check like anything else.
    const natSubnet = t.subnets.find((s) => s.id === nat.subnetId);
    const message = { protocol: "icmp", icmpType: 11, icmpCode: 0 };
    const passes = (s: Subnet | undefined, direction: "inbound" | "outbound", remoteIp: string) => { const acl = s && networkAclFor(t, s); return !!acl && networkAclVerdict(acl, direction, { ...message, remoteIp }).allowed; };
    const shown = nat.subnetId === subnet.id || (passes(natSubnet, "outbound", i.networkInterface.privateIp) && passes(subnet, "inbound", nat.privateIp));
    rows.push(shown ? nat.privateIp : undefined);
    if (!shown) notes.push(note("the NAT gateway stays hidden because a network ACL drops its ICMP message (time exceeded)."));
  }
  rows.push(reached(tr) ? ip : undefined);
  const lines = rows.map((at, n) => (win ? `${String(n + 1).padStart(3)}  ${at ? `   1 ms     1 ms     1 ms  ${at}` : "   *        *        *     Request timed out."}` : `${String(n + 1).padStart(2)}  ${at ? `${at}  1.012 ms  0.987 ms  1.001 ms` : "* * *"}`));
  const head = win ? [`Tracing route to ${ip} over a maximum of 30 hops`, ""] : [`traceroute to ${host} (${ip}), 30 hops max, 60 byte packets`];
  // UDP that reaches a running instance finds no listener there. The machine would send an ICMP error, which the walk doesn't follow.
  if (method === "udp" && !tr.ok && tr.delivered && tr.steps[tr.steps.length - 1].kind === "instance") {
    return { lines: [...head, ...lines, "", ...notes, note("the UDP packets do arrive. A real instance would show itself with an ICMP error (port unreachable), which isn't simulated. Use traceroute -I or -T.")] };
  }
  if (tr.path.includes("internet") && tr.ok) notes.push(note("routers on the internet aren't simulated, so none are listed. Of AWS's own network, only a NAT gateway shows itself."));
  return { test: done, lines: [...head, ...lines, ...(notes.length ? ["", ...notes] : []), ...(reached(tr) ? [] : why(tr))] };
}

/** Commands to try from an instance, aimed at a neighbour in its VPC (one that listens, if any), or else in one that peering or a transit gateway connects, at a host behind a VPN connection or virtual interface of the VPC, and at the internet. */
export function exampleCommands(t: AwsTopology, i: Instance): string[] {
  const vpcId = subnetOf(t, i)?.vpcId;
  const runningIn = (vpcs: string[]) => t.instances.filter((x) => x.id !== i.id && x.state === "running" && vpcs.includes(subnetOf(t, x)?.vpcId ?? ""));
  const near = vpcId ? runningIn([vpcId]) : [];
  const others = near.length || !vpcId ? near : runningIn([...peeringsOf(t, vpcId).filter((p) => p.status === "active").map((p) => otherVpcId(p, vpcId)), ...t.vpcs.filter((v) => v.id !== vpcId && shareTransitGateway(t, vpcId, v.id)).map((v) => v.id)]);
  const tcpPort = (x: Instance) => x.listening.find((l) => l.protocol === "tcp")?.port;
  const peer = others.find(tcpPort) ?? others[0];
  /** A record this instance can look up, from the first private hosted zone that has one. */
  const zoneName = vpcId ? zonesOfVpc(t, vpcId).flatMap((z) => z.records).find((r) => !r.name.startsWith("*"))?.name : undefined;
  /** A name that a Resolver rule of the VPC forwards, from a DNS server simulated here. */
  const forwarded = t.instances.flatMap((x) => x.dnsServer?.records ?? []).find((r) => !!vpcId && rulesFor(rulesOfVpc(t, vpcId), r.name).some((x) => x.type === "FORWARD"))?.name;
  const win = i.os === "Windows";
  const curl = win ? "curl.exe" : "curl";
  const ip = peer?.networkInterface.privateIp;
  const port = peer && tcpPort(peer);
  const bucket = t.buckets[0]?.id;
  /** An interface endpoint of this VPC, for a service other than S3: by the public name when that leads to it. */
  const endpoint = interfaceEndpoints(t).find((e) => e.vpcId === vpcId && e.service !== "s3");
  const onPremises = vpcId ? siteHosts(t).find(({ at }) => linksOfCustomer(t, at.id).some((c) => vpcsBehindLink(t, c).includes(vpcId)))?.host : undefined;
  const sitePort = onPremises?.listening.find((l) => l.protocol === "tcp")?.port;
  /** curl can't use a listener for UDP. */
  const speaks = (l: Listener) => l.protocol !== "UDP";
  /** A load balancer in this VPC that listens. */
  const balancer = vpcId ? loadBalancersInVpc(t, vpcId).find((l) => l.listeners.some(speaks)) : undefined;
  const front = balancer && Math.min(...balancer.listeners.filter(speaks).map((l) => l.port));
  const cdn = t.distributions.find((d) => d.enabled);
  const url = port === 443 ? `https://${ip}/` : port === 80 ? `http://${ip}/` : `http://${ip}:${port}/`;
  return [
    win ? "ipconfig /all" : "ip addr",
    ...(ip ? [`ping ${ip}`] : []),
    ...(port ? [win ? `Test-NetConnection ${ip} -Port ${port}` : `nc -zv ${ip} ${port}`, ...(port === 22 || port === 3389 ? [] : [`${curl} -v ${url}`])] : []),
    ...[...(peer ? [privateDnsName(peer), publicDnsName(t, peer)] : []), zoneName].flatMap((name) => { const found = name && queryDns(t, i, name).answer; return found && "address" in found ? [`nslookup ${name}`] : []; }),
    ...(onPremises ? [`ping ${onPremises.ip}`, ...(sitePort ? [win ? `Test-NetConnection ${onPremises.ip} -Port ${sitePort}` : `nc -zv ${onPremises.ip} ${sitePort}`] : [])] : []),
    ...(forwarded ? [`nslookup ${forwarded}`] : []),
    ...(bucket ? [`aws s3 ls s3://${bucket}`] : []),
    ...(endpoint ? [`nslookup ${serviceOf(endpoint.service).host}`, `${curl} https://${serviceOf(endpoint.service).host}/`] : []),
    ...(balancer ? [`nslookup ${loadBalancerDnsName(balancer)}`, `${curl} -v http://${loadBalancerDnsName(balancer)}${front === 80 ? "" : `:${front}`}/`] : []),
    ...(cdn ? [`${curl} -v https://${cdn.domainName}/`] : []),
    `nslookup ${CHECK_IP}`,
    `${curl} https://${CHECK_IP}`,
    win ? `tracert ${CHECK_IP}` : `sudo traceroute -T -p 443 ${CHECK_IP}`,
  ];
}
