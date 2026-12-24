// The portal's frame: top bar, side menu and main area. Both clouds use the same one, so keyboard focus stays on the switch.
import { useEffect, useState, type ReactNode } from "react";
import { CloudSwitch } from "./cloudSwitch";
import type { MenuGroup } from "./menu";
import { type Cloud, sharedHref } from "./nav";
import { SideMenu } from "./sideMenu";

export function Frame(props: {
  cloud: Cloud;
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
  note: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [props.address]);
  return (
    <div className="shell">
      <button type="button" className="skip-link" onClick={() => document.getElementById("main")?.focus()}>Skip to main content</button>
      <header className="topbar">
        <button className="menu-btn" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(!open)}>☰</button>
        <a className="brand" href={props.home}><span className="logo" aria-hidden /><span className="brand-name">PacketWalk</span></a>
        <CloudSwitch cloud={props.cloud} address={props.address} />
        {props.search}
        {props.tools}
      </header>
      <div className="frame">
        <nav className={open ? "sidenav open" : "sidenav"} aria-label="Main">
          <SideMenu key={props.cloud} menu={props.menu} current={props.current} storageKey={props.menuKey} />
          <a href={sharedHref("welcome")}><span className="res-icon small i-home" aria-hidden />About PacketWalk</a>
          <p className="nav-note">{props.note}</p>
        </nav>
        <main className="main" id="main" tabIndex={-1}>{props.children}</main>
      </div>
    </div>
  );
}
