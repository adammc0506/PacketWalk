// The side menu: which group each page sits in, and which groups are open.
// Data and pure functions only, so the engine's tests can check them.
// Each cloud's own menu is in its folder: azure/menu.ts.

export interface MenuLink { to: string; label: string; icon: string; /** First part of the address: "" is Home. */ key: string }
export interface MenuGroup { id: string; label: string; links: MenuLink[] }

/** The group holding the page whose address starts with `key` ("" is Home). */
export const groupOf = (menu: MenuGroup[], key: string): string | undefined =>
  menu.find((g) => g.links.some((l) => l.key === key))?.id;

/** The remembered groups from storage: anything unreadable or unknown is ignored. */
export function parseOpenGroups(menu: MenuGroup[], raw: string | null): string[] {
  try {
    const saved: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(saved) ? menu.map((g) => g.id).filter((id) => saved.includes(id)) : [];
  } catch {
    return [];
  }
}

/** The list with `id` in it, or not. */
export const withGroup = (open: string[], id: string, isOpen: boolean): string[] =>
  isOpen ? [...open.filter((x) => x !== id), id] : open.filter((x) => x !== id);
