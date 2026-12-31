// The portal's frame: top bar, side menu and main area. Both clouds use the same one, so keyboard focus stays on the switch.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CloudSwitch } from "./cloudSwitch";
import type { MenuGroup, MenuLink } from "./menu";
import { type Cloud, sharedHref } from "./nav";
import { SideMenu } from "./sideMenu";
import { usePageFocus, useScrollersByKeyboard } from "./pageFocus";

export function Frame(props: {
  cloud: Cloud;
  /** The switch was used to stay on, or go to, a page both clouds share. */
  onPick: (cloud: Cloud) => void;
  /** The current address (location.hash). */
  address: string;
  home: string;
  search: ReactNode;
  /** Right-hand end of the top bar. */
  tools: ReactNode;
  menu: MenuGroup[];
  /** First part of the page's address in its cloud. */
  current: string;
  menuKey: string;
  /** Shared pages that aren't in this cloud's menu: always visible below its groups. */
  links: MenuLink[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  usePageFocus(props.address);
  useScrollersByKeyboard();
  useEffect(() => { setOpen(false); }, [props.address]);
  // Escape closes the phone's menu and goes back to its button: https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/examples/disclosure-navigation/
  const onKey = (e: KeyboardEvent) => { if (open && e.key === "Escape") { setOpen(false); menuButton.current?.focus(); } };
  return (
    <div className="shell">
      <button type="button" className="skip-link" onClick={() => document.getElementById("main")?.focus()}>Skip to main content</button>
      <header className="topbar">
        <button ref={menuButton} type="button" className="menu-btn" aria-label="Menu" aria-expanded={open} aria-controls="sidenav" onKeyDown={onKey} onClick={() => setOpen(!open)}>☰</button>
        <a className="brand" href={props.home}><span className="logo" aria-hidden /><span className="brand-name">PacketWalk</span></a>
        <CloudSwitch cloud={props.cloud} address={props.address} onPick={props.onPick} />
        {props.search}
        {props.tools}
      </header>
      <div className="frame">
        <nav id="sidenav" className={open ? "sidenav open" : "sidenav"} aria-label="Main" onKeyDown={onKey}>
          <SideMenu key={props.cloud} menu={props.menu} current={props.current} storageKey={props.menuKey} />
          {props.links.map((l) => <a key={l.key} href={l.to} className={l.key === props.current ? "active" : ""} aria-current={l.key === props.current ? "page" : undefined}><span className={`res-icon small ${l.icon}`} aria-hidden />{l.label}</a>)}
          <a href={sharedHref("welcome")}><span className="res-icon small i-home" aria-hidden />About PacketWalk</a>
          <p className="nav-note">Simulated in your browser. Not affiliated with Microsoft or Amazon Web Services.</p>
        </nav>
        <main className="main" id="main" tabIndex={-1}>{props.children}</main>
      </div>
    </div>
  );
}
