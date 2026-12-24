import { connectionStatus, erConnectionStatus, inboundEndpointIp, natGatewaySubnets, peerStatuses, routeServerIps, peeringState, validate, wafAssociations } from "@packetwalk/engine";
import { useEffect, useState } from "react";
import { CreateForm } from "./create";
import { href, useStore } from "../store";
import { Blade, Cmd, Empty, Status } from "../ui";
import { TopologyMap } from "./topology";
import { LabCard, ModeSwitch, SandboxCard } from "../guide";
import { Equivalent } from "../../shared/equivalent";
import { LabStrip } from "../labStrip";
import { collection, firewallPrivateIp, placementOf, resourceGroupsOf, type ResourceKind } from "@packetwalk/engine";

export const TYPES = {
  vnets: { title: "Virtual networks", type: "Virtual network", icon: "i-vnet" },
  vms: { title: "Virtual machines", type: "Virtual machine", icon: "i-vm" },
  nsgs: { title: "Network security groups", type: "Network security group", icon: "i-nsg" },
  routetables: { title: "Route tables", type: "Route table", icon: "i-rt" },
  firewalls: { title: "Firewalls", type: "Firewall", icon: "i-fw" },
  fwpolicies: { title: "Firewall policies", type: "Firewall policy", icon: "i-fwp" },
  dnszones: { title: "Private DNS zones", type: "Private DNS zone", icon: "i-dns" },
  storage: { title: "Storage accounts", type: "Storage account", icon: "i-st" },
  privateendpoints: { title: "Private endpoints", type: "Private endpoint", icon: "i-pe" },
  loadbalancers: { title: "Load balancers", type: "Load balancer", icon: "i-lb" },
  natgateways: { title: "NAT gateways", type: "NAT gateway", icon: "i-nat" },
  appgateways: { title: "Application gateways", type: "Application gateway", icon: "i-agw" },
  wafpolicies: { title: "WAF policies", type: "Web Application Firewall policy", icon: "i-waf" },
  dnsresolvers: { title: "DNS private resolvers", type: "DNS private resolver", icon: "i-dnspr" },
  dnsrulesets: { title: "DNS forwarding rulesets", type: "DNS forwarding ruleset", icon: "i-dnsfrs" },
  routeservers: { title: "Route Servers", type: "Route Server", icon: "i-rs" },
  vpngateways: { title: "Virtual network gateways", type: "Virtual network gateway", icon: "i-vgw" },
  localgateways: { title: "Local network gateways", type: "Local network gateway", icon: "i-lgw" },
  connections: { title: "Connections", type: "Connection", icon: "i-cn" },
  ercircuits: { title: "ExpressRoute circuits", type: "ExpressRoute circuit", icon: "i-erc" },
  frontdoors: { title: "Front Door profiles", type: "Front Door profile", icon: "i-afd" },
} as const;
export type TypeKey = keyof typeof TYPES;

export function ListPage({ kind }: { kind: TypeKey | "all" }) {
  const { topology: t, canSee, user, markVisited } = useStore();
  const every: { kind: TypeKey; id: string; name: string; detail: string }[] = [
    ...t.vnets.map((v) => ({ kind: "vnets" as const, id: v.id, name: v.name, detail: v.addressSpaces.join(", ") })),
    ...t.vms.map((v) => ({ kind: "vms" as const, id: v.id, name: v.name, detail: v.privateIp ?? "" })),
    ...t.nsgs.map((n) => ({ kind: "nsgs" as const, id: n.id, name: n.name, detail: `${n.rules.length} custom rules` })),
    ...t.routeTables.map((r) => ({ kind: "routetables" as const, id: r.id, name: r.name, detail: `${r.routes.length} routes` })),
    ...(t.firewalls ?? []).map((f) => ({ kind: "firewalls" as const, id: f.id, name: f.name, detail: `${firewallPrivateIp(t, f) ?? ""} · ${f.publicIp}` })),
    ...(t.firewallPolicies ?? []).map((p) => ({ kind: "fwpolicies" as const, id: p.id, name: p.name, detail: `${p.ruleCollectionGroups.reduce((n, g) => n + g.collections.length, 0)} rule collections` })),
    ...(t.privateDnsZones ?? []).map((z) => ({ kind: "dnszones" as const, id: z.id, name: z.name, detail: `${z.records.length} record sets · ${z.links.length} links` })),
    ...(t.storageAccounts ?? []).map((s) => ({ kind: "storage" as const, id: s.id, name: s.name, detail: `${s.name}.blob.core.windows.net · public access ${s.publicNetworkAccess ?? "Enabled"}` })),
    ...(t.privateEndpoints ?? []).map((p) => ({ kind: "privateendpoints" as const, id: p.id, name: p.name, detail: `${p.privateIp ?? ""} → ${(t.storageAccounts ?? []).find((s) => s.id === p.storageAccountId)?.name ?? "(deleted)"} (${p.subresource})` })),
    ...(t.loadBalancers ?? []).map((l) => ({ kind: "loadbalancers" as const, id: l.id, name: l.name, detail: `${l.frontends.some((f) => f.publicIp) ? "Public" : "Internal"} · ${l.frontends.map((f) => f.publicIp ?? f.privateIp).join(", ")} · ${l.rules.length} rules · ${l.backendPools.reduce((n, p) => n + p.vmIds.length, 0)} backends` })),
    ...(t.natGateways ?? []).map((g) => ({ kind: "natgateways" as const, id: g.id, name: g.name, detail: `${g.publicIps.join(", ") || "no public IP"} · ${natGatewaySubnets(t, g.id).length} subnet(s)` })),
    ...(t.appGateways ?? []).map((g) => ({ kind: "appgateways" as const, id: g.id, name: g.name, detail: `${g.sku === "WAF_v2" ? "WAF V2" : "Standard V2"} · ${[g.publicIp, g.privateIp].filter(Boolean).join(", ")} · ${g.listeners.length} listener(s) · ${g.rules.length} rule(s)` })),
    ...(t.dnsResolvers ?? []).map((r) => ({ kind: "dnsresolvers" as const, id: r.id, name: r.name, detail: `${t.vnets.find((v) => v.id === r.vnetId)?.name ?? "?"} · inbound ${r.inboundEndpoints.map((e) => inboundEndpointIp(t, e)).join(", ") || "none"} · ${r.outboundEndpoints.length} outbound` })),
    ...(t.dnsForwardingRulesets ?? []).map((r) => ({ kind: "dnsrulesets" as const, id: r.id, name: r.name, detail: `${r.rules.length} rule(s) · ${r.vnetLinks.length} link(s)` })),
    ...(t.routeServers ?? []).map((r) => ({ kind: "routeservers" as const, id: r.id, name: r.name, detail: `ASN 65515 · peer IPs ${routeServerIps(t, r).join(", ") || "?"} · ${peerStatuses(t, r).filter((p) => p.up).length}/${r.peers.length} BGP peer(s) up` })),
    ...(t.vpnGateways ?? []).map((g) => ({ kind: "vpngateways" as const, id: g.id, name: g.name, detail: `VPN · ${g.sku}${g.activeActive ? " · active-active" : ""} · ${g.publicIps.join(", ")}${g.enableBgp ? ` · BGP AS ${g.asn ?? 65515}` : ""}` })),
    ...(t.localNetworkGateways ?? []).map((l) => ({ kind: "localgateways" as const, id: l.id, name: l.name, detail: `${l.gatewayIp} · ${l.addressPrefixes.join(", ") || "no address space"}${l.bgp ? ` · BGP AS ${l.bgp.asn}` : ""}` })),
    ...(t.vpnConnections ?? []).map((c) => ({ kind: "connections" as const, id: c.id, name: c.name, detail: `Site-to-site (IPsec) · ${connectionStatus(t, c).state === "Connected" ? "Connected" : "Not connected"}` })),
    ...(t.erGateways ?? []).map((g) => ({ kind: "vpngateways" as const, id: g.id, name: g.name, detail: `ExpressRoute · ${g.sku} · ${t.vnets.find((v) => v.id === g.vnetId)?.name ?? "?"}` })),
    ...(t.erConnections ?? []).map((c) => ({ kind: "connections" as const, id: c.id, name: c.name, detail: `ExpressRoute · ${erConnectionStatus(t, c).state === "Connected" ? "Connected" : "Not connected"}` })),
    ...(t.erCircuits ?? []).map((c) => ({ kind: "ercircuits" as const, id: c.id, name: c.name, detail: `${c.peeringLocation} · ${c.bandwidthMbps >= 1000 ? `${c.bandwidthMbps / 1000} Gbps` : `${c.bandwidthMbps} Mbps`} · ${c.tier} · provider ${c.providerState === "Provisioned" ? "Provisioned" : "Not provisioned"} · private peering ${c.privatePeering ? "configured" : "not configured"}` })),
    ...(t.frontDoors ?? []).map((p) => ({ kind: "frontdoors" as const, id: p.id, name: p.name, detail: `${p.sku === "Premium_AzureFrontDoor" ? "Premium" : "Standard"} · ${p.endpoints.length} endpoint(s) · ${p.originGroups.reduce((n, g) => n + g.origins.length, 0)} origin(s) · ${p.routes.length} route(s)` })),
    ...(t.wafPolicies ?? []).map((p) => ({ kind: "wafpolicies" as const, id: p.id, name: p.name, detail: `${p.mode} · ${p.ruleSet} · ${p.customRules.length} custom rule(s) · ${wafAssociations(t, p.id).length} association(s)` })),
  ];
  // ARM lists only the resources the caller can read.
  const all = every.filter((r) => canSee(r.kind, r.id));
  const hidden = every.length - all.length;
  const list = kind === "all" ? all : all.filter((r) => r.kind === kind);
  useEffect(() => { if (user) markVisited(`seen:${kind}:${user.id}`); }, [kind, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const meta = kind === "all" ? { title: "All resources", icon: "i-all" } : TYPES[kind];
  const [creating, setCreating] = useState(false);
  // Once the lab has more than one resource group, say which one each resource is in.
  const showRg = resourceGroupsOf(t).length > 1;
  const rgOf = (k: TypeKey, id: string) => placementOf(collection(t, k as ResourceKind).find((x) => x.id === id)).resourceGroup;
  return (
    <Blade crumbs={[{ label: meta.title }]} title={meta.title} type="Resources in this lab" icon={meta.icon}>
      {kind !== "all" && (
        <div className="commandbar"><Cmd onClick={() => setCreating(true)}>+ Create</Cmd></div>
      )}
      {kind !== "all" && <Equivalent cloud="azure" page={kind} />}
      {kind !== "all" && creating && <CreateForm key={kind} kind={kind} onClose={() => setCreating(false)} />}
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Name</th><th>Type</th>{showRg && <th>Resource group</th>}<th>Details</th></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td><span className={`res-icon small ${TYPES[r.kind].icon}`} aria-hidden /><a href={href(r.kind, r.id)}>{r.name}</a></td>
                <td>{TYPES[r.kind].type}</td>
                {showRg && <td>{rgOf(r.kind, r.id)}</td>}
                <td className="mono">{r.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.length === 0 && <Empty>No resources to display{hidden ? ` that ${user?.displayName} can read` : ""}.</Empty>}
      {hidden > 0 && <p className="hint">Only resources {user?.displayName} has read access to are listed ({hidden} hidden in this lab). Roles are checked in Access control (IAM).</p>}
    </Blade>
  );
}

export function HomePage() {
  const { topology: t, reset, canSee, mode } = useStore();
  const issues = validate(t);
  const n = (k: TypeKey, xs: { id: string }[] | undefined) => (xs ?? []).filter((x) => canSee(k, x.id)).length;
  const counts: Record<TypeKey, number> = { vnets: n("vnets", t.vnets), vms: n("vms", t.vms), nsgs: n("nsgs", t.nsgs), routetables: n("routetables", t.routeTables), firewalls: n("firewalls", t.firewalls), fwpolicies: n("fwpolicies", t.firewallPolicies), dnszones: n("dnszones", t.privateDnsZones), storage: n("storage", t.storageAccounts), privateendpoints: n("privateendpoints", t.privateEndpoints), loadbalancers: n("loadbalancers", t.loadBalancers), natgateways: n("natgateways", t.natGateways), appgateways: n("appgateways", t.appGateways), wafpolicies: n("wafpolicies", t.wafPolicies), dnsresolvers: n("dnsresolvers", t.dnsResolvers), dnsrulesets: n("dnsrulesets", t.dnsForwardingRulesets), routeservers: n("routeservers", t.routeServers), vpngateways: n("vpngateways", [...(t.vpnGateways ?? []), ...(t.erGateways ?? [])]), localgateways: n("localgateways", t.localNetworkGateways), connections: n("connections", [...(t.vpnConnections ?? []), ...(t.erConnections ?? [])]), ercircuits: n("ercircuits", t.erCircuits), frontdoors: n("frontdoors", t.frontDoors) };
  const pairs = t.peerings.filter((p) => p.localVnetId < p.remoteVnetId && canSee("vnets", p.localVnetId) && canSee("vnets", p.remoteVnetId));
  return (
    <Blade crumbs={[]} title="PacketWalk labs" type="Your lab: everything runs in this browser and is saved here" icon="i-all">
      <div className="commandbar">
        {mode === "sandbox"
          ? <Cmd onClick={() => { if (confirm("Reset the sandbox to its starting template? Your sandbox changes will be lost.")) reset(); }}>Reset sandbox</Cmd>
          : <Cmd onClick={() => { if (confirm("Reset the lab to the starting template? Your changes will be lost.")) reset(); }}>Reset lab</Cmd>}
      </div>
      <ModeSwitch />
      {mode === "sandbox" ? <SandboxCard /> : <><LabStrip /><LabCard /></>}
      <h2 className="section-title">Topology <a className="small-link" href={href("topology")}>Open full map</a></h2>
      <TopologyMap compact />
      <div className="tiles">
        {(Object.keys(TYPES) as TypeKey[]).map((k) => (
          <a key={k} className="tile" href={href(k)}>
            <span className={`res-icon ${TYPES[k].icon}`} aria-hidden />
            <span className="tile-count">{counts[k]}</span>
            <span>{TYPES[k].title}</span>
          </a>
        ))}
      </div>
      <h2 className="section-title">Peerings</h2>
      <ul className="plain">
        {pairs.map((p) => {
          const a = t.vnets.find((v) => v.id === p.localVnetId)?.name;
          const b = t.vnets.find((v) => v.id === p.remoteVnetId)?.name;
          return <li key={p.id}>{a} ↔ {b} <Status value={peeringState(t, p.localVnetId, p.remoteVnetId)} /></li>;
        })}
      </ul>
      {issues.length > 0 && (
        <>
          <h2 className="section-title">Configuration issues</h2>
          <ul className="plain">{issues.map((i, k) => <li key={k}><Status value={i.severity === "error" ? "Failed" : "Warning"} /> {i.resource}: {i.message}</li>)}</ul>
        </>
      )}
    </Blade>
  );
}
