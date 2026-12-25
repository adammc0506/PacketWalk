// Reading an HTTP request, and the classic attack examples in one: what both clouds' web application firewalls need. What a match leads to differs per cloud, so that's in azure/waf.ts and aws/waf.ts.

export interface WebRequest {
  method: string;
  /** Path and query, as the client sent them. */
  uri: string;
  /** Names in lower case. */
  headers: Record<string, string>;
  body?: string;
}

/** URL-decoded, with + as a space. As it was when it isn't valid. */
export const decode = (s: string): string => {
  try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s.replace(/\+/g, " "); }
};

export function splitUri(uri: string): { path: string; query: string } {
  const i = uri.indexOf("?");
  return i < 0 ? { path: uri, query: "" } : { path: uri.slice(0, i), query: uri.slice(i + 1) };
}

/** The arguments of a query string or a form. `read` is what happens to each name and value. */
export function parseArgs(s: string, read: (part: string) => string = decode): { name: string; value: string }[] {
  return s.split("&").filter(Boolean).map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? { name: read(p), value: "" } : { name: read(p.slice(0, i)), value: read(p.slice(i + 1)) };
  });
}

export function cookies(req: Pick<WebRequest, "headers">): { name: string; value: string }[] {
  const c = req.headers["cookie"];
  if (!c) return [];
  return c.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
    const i = p.indexOf("=");
    return i < 0 ? { name: p, value: "" } : { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() };
  });
}

/** Real firewalls use parsers and long lists. These patterns only catch the classic examples, so treat them as a teaching model. */
export const ATTACKS = {
  sqlInjection: /['"`]\s*(?:or|and)\s+['"`]?\w+['"`]?\s*(?:=|like)\s*['"`]?\w+|\bunion\s+(?:all\s+)?select\b|['"`]\s*;\s*(?:drop|delete|insert|update|shutdown)\b|['"`]\s*(?:--|#)|\b(?:sleep|benchmark|waitfor\s+delay)\s*\(?\s*['"\d]/i,
  crossSiteScripting: /<\s*script\b|javascript\s*:|\bon(?:error|load|click|mouseover|focus)\s*=|<\s*iframe\b|<\s*svg\b[^>]*\bon\w+\s*=/i,
  pathTraversal: /(?:^|[\\/])\.\.(?:[\\/]|$)/,
} as const;
