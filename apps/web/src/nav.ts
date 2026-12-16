/** Hash-route link builder: href("vnets", "vnet-hub") → "#/vnets/vnet-hub". Kept free of imports. */
export const href = (...parts: string[]) => `#/${parts.join("/")}`;
