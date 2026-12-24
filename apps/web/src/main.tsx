import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { href, sharedHref, StoreProvider, useRoute, useStore } from "./azure/store";
import { HomePage, ListPage, TYPES, type TypeKey } from "./azure/pages/lists";
import { VnetPage } from "./azure/pages/vnet";
import { VmPage } from "./azure/pages/vm";
import { NsgPage } from "./azure/pages/nsg";
import { RouteTablePage } from "./azure/pages/routeTable";
import { TroubleshootPage } from "./azure/pages/troubleshoot";
import { TopologyPage } from "./azure/pages/topology";
import { ExportPage } from "./azure/pages/export";
import { FirewallPage, FirewallPolicyPage } from "./azure/pages/firewall";
import { DnsZonePage } from "./azure/pages/dns";
import { PrivateEndpointPage, StoragePage } from "./azure/pages/storage";
import { GuideBar } from "./azure/guide";
import { LoadBalancerPage } from "./azure/pages/loadBalancer";
import { NatGatewayPage } from "./azure/pages/natGateway";
import { RouteServerPage } from "./azure/pages/routeServer";
import { ConnectionPage, LocalGatewayPage, VpnGatewayPage } from "./azure/pages/vpnGateway";
import { AppGatewayPage } from "./azure/pages/appGateway";
import { ErCircuitPage } from "./azure/pages/expressRoute";
import { FrontDoorPage } from "./azure/pages/frontDoor";
import { WafPolicyPage } from "./azure/pages/wafPolicy";
import { DnsResolverPage, DnsRulesetPage } from "./azure/pages/dnsResolver";
import { AccountSwitcher, DirectoryPage, ResourceGroupPage, ResourceGroupsPage, SubscriptionPage, SubscriptionsPage } from "./azure/pages/iam";
import { DevOpsPage } from "./azure/pages/devops";
import { ManagementGroupPage, ManagementGroupsPage } from "./azure/pages/governance";
import { LabsPage } from "./azure/pages/labs";
import { LandingZonesPage } from "./azure/pages/landingZones";
import { PolicyPage } from "./azure/pages/policy";
import { FIRST_VISIT, LandingPage } from "./azure/pages/landing";
import { AZURE_MENU } from "./azure/menu";
import { redirectFor } from "./shared/nav";
import { SideMenu } from "./shared/sideMenu";
import "./styles.css";

function Page({ route }: { route: string[] }) {
  const [kind, id, tab] = route;
  if (!kind) return <HomePage />;
  if (kind === "troubleshoot") return <TroubleshootPage />;
  if (kind === "labs") return <LabsPage />;
  if (kind === "landingzones") return <LandingZonesPage />;
  if (kind === "topology") return <TopologyPage />;
  if (kind === "export") return <ExportPage />;
  if (kind === "all") return <ListPage kind="all" />;
  if (kind === "managementgroups") return id ? <ManagementGroupPage key={id} id={id} tab={tab} /> : <ManagementGroupsPage />;
  if (kind === "policy") return <PolicyPage tab={id} arg={tab} />;
  if (kind === "subscription") return id ? <SubscriptionPage key={id} id={id} tab={tab} /> : <SubscriptionsPage />;
  if (kind === "resourcegroup") return id ? <ResourceGroupPage key={id} id={id} tab={tab} /> : <ResourceGroupsPage />;
  if (kind === "directory") return <DirectoryPage tab={id} />;
  if (kind === "devops") return <DevOpsPage tab={id} arg={tab} />;
  if (!(kind in TYPES)) return <HomePage />;
  if (!id) return <ListPage key={kind} kind={kind as TypeKey} />;
  if (kind === "vnets") return <VnetPage id={id} tab={tab} />;
  if (kind === "vms") return <VmPage id={id} tab={tab} />;
  if (kind === "nsgs") return <NsgPage id={id} tab={tab} />;
  if (kind === "firewalls") return <FirewallPage id={id} tab={tab} />;
  if (kind === "fwpolicies") return <FirewallPolicyPage id={id} tab={tab} />;
  if (kind === "dnszones") return <DnsZonePage id={id} tab={tab} />;
  if (kind === "storage") return <StoragePage id={id} tab={tab} />;
  if (kind === "privateendpoints") return <PrivateEndpointPage id={id} tab={tab} />;
  if (kind === "loadbalancers") return <LoadBalancerPage id={id} tab={tab} />;
  if (kind === "natgateways") return <NatGatewayPage id={id} tab={tab} />;
  if (kind === "appgateways") return <AppGatewayPage id={id} tab={tab} />;
  if (kind === "wafpolicies") return <WafPolicyPage id={id} tab={tab} />;
  if (kind === "dnsresolvers") return <DnsResolverPage id={id} tab={tab} />;
  if (kind === "dnsrulesets") return <DnsRulesetPage id={id} tab={tab} />;
  if (kind === "routeservers") return <RouteServerPage id={id} tab={tab} />;
  if (kind === "vpngateways") return <VpnGatewayPage id={id} tab={tab} />;
  if (kind === "localgateways") return <LocalGatewayPage id={id} tab={tab} />;
  if (kind === "connections") return <ConnectionPage id={id} tab={tab} />;
  if (kind === "ercircuits") return <ErCircuitPage id={id} tab={tab} />;
  if (kind === "frontdoors") return <FrontDoorPage id={id} tab={tab} />;
  return <RouteTablePage id={id} tab={tab} />;
}

function Search() {
  const { topology: t, canSee } = useStore();
  const [q, setQ] = useState("");
  const every = [
    ...t.vnets.map((v) => ({ kind: "vnets", id: v.id, name: v.name, type: "Virtual network" })),
    ...t.vms.map((v) => ({ kind: "vms", id: v.id, name: v.name, type: "Virtual machine" })),
    ...t.nsgs.map((v) => ({ kind: "nsgs", id: v.id, name: v.name, type: "Network security group" })),
    ...t.routeTables.map((v) => ({ kind: "routetables", id: v.id, name: v.name, type: "Route table" })),
    ...(t.firewalls ?? []).map((v) => ({ kind: "firewalls", id: v.id, name: v.name, type: "Firewall" })),
    ...(t.firewallPolicies ?? []).map((v) => ({ kind: "fwpolicies", id: v.id, name: v.name, type: "Firewall policy" })),
    ...(t.privateDnsZones ?? []).map((v) => ({ kind: "dnszones", id: v.id, name: v.name, type: "Private DNS zone" })),
    ...(t.storageAccounts ?? []).map((v) => ({ kind: "storage", id: v.id, name: v.name, type: "Storage account" })),
    ...(t.privateEndpoints ?? []).map((v) => ({ kind: "privateendpoints", id: v.id, name: v.name, type: "Private endpoint" })),
    ...(t.loadBalancers ?? []).map((v) => ({ kind: "loadbalancers", id: v.id, name: v.name, type: "Load balancer" })),
    ...(t.natGateways ?? []).map((v) => ({ kind: "natgateways", id: v.id, name: v.name, type: "NAT gateway" })),
    ...(t.appGateways ?? []).map((v) => ({ kind: "appgateways", id: v.id, name: v.name, type: "Application gateway" })),
    ...(t.wafPolicies ?? []).map((v) => ({ kind: "wafpolicies", id: v.id, name: v.name, type: "WAF policy" })),
    ...(t.dnsResolvers ?? []).map((v) => ({ kind: "dnsresolvers", id: v.id, name: v.name, type: "DNS private resolver" })),
    ...(t.dnsForwardingRulesets ?? []).map((v) => ({ kind: "dnsrulesets", id: v.id, name: v.name, type: "DNS forwarding ruleset" })),
    ...(t.routeServers ?? []).map((v) => ({ kind: "routeservers", id: v.id, name: v.name, type: "Route Server" })),
    ...(t.vpnGateways ?? []).map((v) => ({ kind: "vpngateways", id: v.id, name: v.name, type: "Virtual network gateway" })),
    ...(t.localNetworkGateways ?? []).map((v) => ({ kind: "localgateways", id: v.id, name: v.name, type: "Local network gateway" })),
    ...(t.vpnConnections ?? []).map((v) => ({ kind: "connections", id: v.id, name: v.name, type: "Connection" })),
    ...(t.erGateways ?? []).map((v) => ({ kind: "vpngateways", id: v.id, name: v.name, type: "Virtual network gateway" })),
    ...(t.erConnections ?? []).map((v) => ({ kind: "connections", id: v.id, name: v.name, type: "Connection" })),
    ...(t.erCircuits ?? []).map((v) => ({ kind: "ercircuits", id: v.id, name: v.name, type: "ExpressRoute circuit" })),
    ...(t.frontDoors ?? []).map((v) => ({ kind: "frontdoors", id: v.id, name: v.name, type: "Front Door profile" })),
  ];
  // Search only finds what the signed-in user can read.
  const all = every.filter((r) => canSee(r.kind as TypeKey, r.id));
  const hits = q ? all.filter((r) => r.name.toLowerCase().includes(q.toLowerCase())).slice(0, 8) : [];
  return (
    <div className="search">
      <input type="search" placeholder="Search resources" aria-label="Search resources" value={q} onChange={(e) => setQ(e.target.value)} />
      {hits.length > 0 && (
        <ul className="search-results">
          {hits.map((h) => <li key={`${h.kind}/${h.id}`}><a href={href(h.kind, h.id)} onClick={() => setQ("")}>{h.name}<span>{h.type}</span></a></li>)}
        </ul>
      )}
    </div>
  );
}

function App() {
  const route = useRoute();
  // Addresses from before #/azure/ (bookmarks, shared links): the page shows at once, then the address is corrected.
  // replace() leaves no history entry, so Back doesn't land on the old address again.
  useEffect(() => {
    const to = redirectFor(window.location.hash);
    if (to) window.location.replace(to);
  }, [route]);
  const [entered, setEntered] = useState(!FIRST_VISIT);
  // Someone who arrived on a deep link has already entered: Home should be Home, not the welcome page.
  const deep = route.length > 0 && route[0] !== "welcome";
  useEffect(() => { if (deep) setEntered(true); }, [deep]);
  if (route[0] === "welcome" || (!entered && route.length === 0)) return <LandingPage onEnter={() => setEntered(true)} />;
  return <Shell />;
}

function Shell() {
  const route = useRoute();
  const { markVisited, authErrors, clearAuthErrors, user, signInBlocked, clearSignInBlocked } = useStore();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(false);
    if (route.length) markVisited(route.join("/"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.join("/")]);
  return (
    <div className="shell">
      <button type="button" className="skip-link" onClick={() => document.getElementById("main")?.focus()}>Skip to main content</button>
      <header className="topbar">
        <button className="menu-btn" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(!open)}>☰</button>
        <a className="brand" href={href()}><span className="logo" aria-hidden />PacketWalk <span className="pill">Preview</span></a>
        <Search />
        <AccountSwitcher />
      </header>
      <div className="frame">
        <nav className={open ? "sidenav open" : "sidenav"} aria-label="Main">
          <SideMenu menu={AZURE_MENU} current={route[0] ?? ""} storageKey="packetwalk.menu.v1" />
          <a href={sharedHref("welcome")} className={route[0] === "welcome" ? "active" : ""}><span className="res-icon small i-home" aria-hidden />About PacketWalk</a>
          <p className="nav-note">Simulated in your browser. Not affiliated with Microsoft.</p>
        </nav>
        <main className="main" id="main" tabIndex={-1}>
          <GuideBar onHome={route.length === 0} />
          {signInBlocked && (
            <div className="banner bad auth-banner" role="alert">
              <strong>Sign-in blocked.</strong> {signInBlocked.userName} couldn't sign in to the portal, so you're still {user?.displayName}. {signInBlocked.summary}{" "}
              <a href={href("directory", "whatif")}>Investigate with What If</a> · <button type="button" className="link" onClick={clearSignInBlocked}>Dismiss</button>
              <ul><li className="mono">{signInBlocked.error}</li></ul>
            </div>
          )}
          {authErrors.length > 0 && (
            <div className="banner bad auth-banner" role="alert">
              {authErrors.some((e) => e.startsWith("RequestDisallowedByPolicy"))
                ? <><strong>Disallowed by policy.</strong> An Azure Policy assignment refused this change, so nothing changed. <a href={href("policy")}>Policy</a></>
                : <><strong>Authorization failed.</strong> {user?.displayName} doesn't have a role that allows this, so nothing changed.</>} <button type="button" className="link" onClick={clearAuthErrors}>Dismiss</button>
              <ul>{authErrors.map((e) => <li key={e} className="mono">{e}</li>)}</ul>
            </div>
          )}
          <Page route={route} />
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoreProvider><App /></StoreProvider>
  </StrictMode>,
);
