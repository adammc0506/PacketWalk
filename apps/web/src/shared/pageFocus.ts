// What a browser does by itself between real pages, and a page made of #addresses has to do: say where you are, and start at the top.
import { useEffect, useRef } from "react";

/** The page an address is about, without its tab: "#/aws/vpcs/vpc-1/tags" and "#/aws/vpcs/vpc-1/subnets" are one page. */
export const pageOf = (address: string): string => address.split("/").slice(0, /^#\/(aws|azure)(\/|$)/.test(address) ? 4 : 2).join("/");

/**
 * After going to another page: when keyboard focus went away with the link that was used (or into the phone's menu, which closes), it moves
 * to the new page's heading, so that a screen reader reads it and Tab goes on from there. Focus that's still somewhere useful stays there.
 */
export function usePageFocus(address: string) {
  const last = useRef(address);
  const followed = useRef(false);
  // A link, not Back or Forward: those return to where the page was scrolled.
  useEffect(() => {
    const on = (e: MouseEvent) => { if ((e.target as Element | null)?.closest?.('a[href^="#/"]')) followed.current = true; };
    document.addEventListener("click", on, true);
    return () => document.removeEventListener("click", on, true);
  }, []);
  useEffect(() => {
    const changed = pageOf(last.current) !== pageOf(address);
    const byLink = followed.current;
    last.current = address;
    followed.current = false;
    if (!changed) return;
    const main = document.getElementById("main");
    const at = document.activeElement;
    // The page put focus where it wants it (a row of Compare), or the link is still there (the lab guide's).
    if (main && at && at !== main && main.contains(at)) return;
    if (byLink) window.scrollTo(0, 0);
    const drawer = document.querySelector(".menu-btn");
    const inDrawer = !!at?.closest(".sidenav") && !!drawer && getComputedStyle(drawer).display !== "none";
    const lost = !at || at === document.body || at === main;
    const heading = main?.querySelector<HTMLElement>("h1");
    if ((lost || inDrawer) && heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }, [address]);
}

/**
 * Boxes that scroll and have nothing in them to focus can't be scrolled with the keyboard in Safari, so they become a Tab stop while they
 * overflow: https://dequeuniversity.com/rules/axe/4.10/scrollable-region-focusable
 */
export function useScrollersByKeyboard() {
  useEffect(() => {
    const main = document.getElementById("main");
    if (!main) return;
    let asked = 0;
    const look = () => {
      asked = 0;
      for (const box of main.querySelectorAll<HTMLElement>(".grid-wrap, .lz-detail")) {
        const scrolls = box.scrollWidth > box.clientWidth + 1 || (box.scrollHeight > box.clientHeight + 1 && getComputedStyle(box).overflowY !== "visible");
        const needs = scrolls && !box.querySelector("a[href], button, input, select, textarea");
        if (needs && box.tabIndex < 0) box.tabIndex = 0;
        else if (!needs && box.tabIndex === 0) box.removeAttribute("tabindex");
      }
    };
    const ask = () => { if (!asked) asked = requestAnimationFrame(look); };
    const seen = new MutationObserver(ask);
    seen.observe(main, { childList: true, subtree: true, characterData: true });
    window.addEventListener("resize", ask);
    ask();
    return () => { seen.disconnect(); window.removeEventListener("resize", ask); cancelAnimationFrame(asked); };
  }, []);
}
