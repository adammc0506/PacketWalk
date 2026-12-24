// Addresses. Each cloud's pages live under its own prefix (#/azure/...); pages both clouds share have none (#/labs).
// Page code never sees the prefix: useRoute() gives ["vnets", "vnet-hub"] for #/azure/vnets/vnet-hub, and lab marks are saved
// in that form too, so labs half done before the prefix existed still tick. Kept free of imports and of the browser.

/** Pages that belong to no cloud. */
const SHARED = ["labs", "welcome"];

/** Link to an Azure page: href("vnets", "vnet-hub") → "#/azure/vnets/vnet-hub"; href() is Azure Home. */
export const href = (...parts: string[]) => ["#/azure", ...parts].join("/");

/** Link to an AWS page: awsHref("vpcs", "vpc-a") → "#/aws/vpcs/vpc-a"; awsHref() is Console Home. */
export const awsHref = (...parts: string[]) => ["#/aws", ...parts].join("/");

/** Link to a page both clouds share: sharedHref("labs") → "#/labs". */
export const sharedHref = (page: string) => `#/${page}`;

const split = (hash: string) => hash.replace(/^#\/?/, "").split("/").filter(Boolean);

/** The parts of an address as pages know them, without the Azure prefix. Encoded ids stay encoded. */
export function routeOf(hash: string): string[] {
  const parts = split(hash);
  return parts[0] === "azure" ? parts.slice(1) : parts;
}

/**
 * Where an address from before the clouds had prefixes lives now, or null if it's already right:
 * "#/vnets/vnet-hub/subnets" → "#/azure/vnets/vnet-hub/subnets". Tabs and encoded ids are kept as they are.
 */
export function redirectFor(hash: string): string | null {
  const parts = split(hash);
  const cloud = parts[0] === "azure" || parts[0] === "aws";
  if (cloud) return parts[0] === "azure" && SHARED.includes(parts[1]) ? `#/${parts.slice(1).join("/")}` : null;
  return SHARED.includes(parts[0]) ? null : href(...parts);
}

export type Cloud = "azure" | "aws";
export const CLOUDS: Cloud[] = ["azure", "aws"];

/** Whose frame an address is shown in. The shared pages use the Azure store, so they're shown in Azure's until step 0.5. */
export const cloudOf = (hash: string): Cloud => (split(hash)[0] === "aws" ? "aws" : "azure");

/** The last page opened in each cloud, for the Azure | AWS switch. */
export type LastPages = Record<Cloud, string>;

/** Only right addresses count: not old ones about to be redirected, and not the welcome page, which has no frame. */
const isPageOf = (cloud: Cloud, hash: unknown): hash is string =>
  typeof hash === "string" && hash.startsWith("#/") && cloudOf(hash) === cloud && redirectFor(hash) === null && split(hash)[0] !== "welcome";

export const withLastPage = (last: LastPages, cloud: Cloud, hash: string): LastPages => (isPageOf(cloud, hash) ? { ...last, [cloud]: hash } : last);

/** The remembered pages from storage. Anything unreadable, or belonging to the other cloud, becomes that cloud's home. */
export function parseLastPages(raw: string | null): LastPages {
  let saved: Partial<Record<Cloud, unknown>> | null = null;
  try { saved = JSON.parse(raw ?? "null"); } catch { /* damaged */ }
  const page = (c: Cloud, home: string) => { const h = saved?.[c]; return isPageOf(c, h) ? h : home; };
  return { azure: page("azure", href()), aws: page("aws", awsHref()) };
}
