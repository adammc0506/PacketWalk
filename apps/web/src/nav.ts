// Addresses. Each cloud's pages live under its own prefix (#/azure/...); pages both clouds share have none (#/labs).
// Page code never sees the prefix: useRoute() gives ["vnets", "vnet-hub"] for #/azure/vnets/vnet-hub, and lab marks are saved
// in that form too, so labs half done before the prefix existed still tick. Kept free of imports and of the browser.

/** Pages that belong to no cloud. */
const SHARED = ["labs", "welcome"];

/** Link to an Azure page: href("vnets", "vnet-hub") → "#/azure/vnets/vnet-hub"; href() is Azure Home. */
export const href = (...parts: string[]) => ["#/azure", ...parts].join("/");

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
