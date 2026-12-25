// Parts of a simulated machine's terminal that both clouds use: reading a command line, curl's options, and a subnet's mask.

/** Split a command line, keeping "quoted strings" together. */
export function tokens(line: string): string[] {
  return (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((s) => (/^"[^"]*"$|^'[^']*'$/.test(s) ? s.slice(1, -1) : s));
}

export function flag(args: string[], ...names: string[]): string | undefined {
  const i = args.findIndex((a) => names.some((n) => a.toLowerCase() === n.toLowerCase()));
  return i >= 0 ? args[i + 1] : undefined;
}

export type CurlArgs = { verbose: boolean; resolveArg?: string; scheme: string; host: string; port: number; request: { method: string; uri: string; headers: Record<string, string>; body?: string } };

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

function parse(prefix: string) {
  const [ip, bits] = prefix.split("/");
  const n = ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return { net: (n & mask) >>> 0, mask };
}
const dotted = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
export const maskOf = (p: string) => dotted(parse(p).mask);
/** The subnet's first address (.1): the default gateway in both clouds. */
export const gatewayOf = (p: string) => dotted(parse(p).net + 1);
export const broadcastOf = (p: string) => { const { net, mask } = parse(p); return dotted((net | (~mask >>> 0)) >>> 0); };

