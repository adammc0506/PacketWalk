// The side menu's collapsible groups. The current page's group opens by itself; groups the user opens are
// remembered in this browser. Disclosure buttons: https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/
import { useEffect, useState } from "react";
import { groupOf, parseOpenGroups, withGroup, type MenuGroup } from "./menu";

const load = (menu: MenuGroup[], storageKey: string) => {
  try { return parseOpenGroups(menu, localStorage.getItem(storageKey)); } catch { return []; }
};

export function SideMenu({ menu, current, storageKey }: { menu: MenuGroup[]; /** First part of the address. */ current: string; storageKey: string }) {
  const here = groupOf(menu, current);
  const [open, setOpen] = useState(() => {
    const saved = load(menu, storageKey);
    return here ? withGroup(saved, here, true) : saved;
  });
  // Opened for the page only, so not saved: otherwise every group visited would stay open for good.
  useEffect(() => { if (here) setOpen((o) => withGroup(o, here, true)); }, [here, current]);

  const toggle = (id: string) => {
    const isOpen = !open.includes(id);
    setOpen(withGroup(open, id, isOpen));
    try { localStorage.setItem(storageKey, JSON.stringify(withGroup(load(menu, storageKey), id, isOpen))); } catch { /* storage unavailable */ }
  };

  return (
    <>
      {menu.map((g) => {
        const isOpen = open.includes(g.id);
        return (
          <div key={g.id} className="nav-group">
            <button type="button" className={!isOpen && g.id === here ? "nav-group-btn here" : "nav-group-btn"} aria-expanded={isOpen} aria-controls={`nav-${g.id}`} onClick={() => toggle(g.id)}>
              <span className="nav-chevron" aria-hidden />{g.label}
            </button>
            <ul id={`nav-${g.id}`} hidden={!isOpen}>
              {g.links.map((l) => (
                <li key={l.key}>
                  <a href={l.to} className={l.key === current ? "active" : ""} aria-current={l.key === current ? "page" : undefined}><span className={`res-icon small ${l.icon}`} aria-hidden />{l.label}</a>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </>
  );
}
