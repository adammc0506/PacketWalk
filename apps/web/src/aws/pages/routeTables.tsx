import { useState } from "react";
import { aws, cidrContains, ipToInt } from "@packetwalk/engine";
import { Equivalent } from "../../shared/equivalent";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Cmd, Empty, Essentials } from "../../shared/ui";
import { useAwsStore } from "../store";
import { AwsBlade, AwsNotFound, DeleteButton, Name, Refusal, ResourceLink, useAction } from "../ui";

export function RouteTablesPage() {
  const { topology: t } = useAwsStore();
  const [creating, setCreating] = useState(false);
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Route tables" }]} title="Route tables" type="Route tables in this Region" icon="i-rt"
      commands={<Cmd onClick={() => setCreating(true)}>Create route table</Cmd>}>
      <Equivalent cloud="aws" page="routetables" />
      {creating && <CreateRouteTable onClose={() => setCreating(false)} />}
      {t.routeTables.length === 0 ? <Empty>No route tables yet. Each VPC you create comes with a main one.</Empty> : (
        <div className="grid-wrap">
          <table className="grid">
            <thead><tr><th>Name</th><th>Route table ID</th><th>Explicit subnet associations</th><th>Edge associations</th><th>Main</th><th>VPC</th></tr></thead>
            <tbody>
              {t.routeTables.map((r) => (
                <tr key={r.id}>
                  <td><Name of={r} /></td>
                  <td className="mono"><a href={awsHref("routetables", r.id)}>{r.id}</a></td>
                  <td>{aws.associationsOf(t, r).explicit.map(aws.labelOf).join(", ") || "–"}</td>
                  <td><ResourceLink page="internetgateways" of={aws.edgeGatewayOf(t, r)} /></td>
                  <td>{aws.isMain(t, r) ? "Yes" : "No"}</td>
                  <td><ResourceLink page="vpcs" of={aws.vpcOf(t, r)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </BladeLayout>
  );
}

function CreateRouteTable({ onClose }: { onClose: () => void }) {
  const { topology: t } = useAwsStore();
  const { error, run } = useAction();
  const [vpcId, setVpc] = useState(t.vpcs[0]?.id ?? "");
  const [name, setName] = useState("");
  if (!t.vpcs.length) return <div className="panel"><p>A route table belongs to a VPC. <a href={awsHref("vpcs")}>Create a VPC first</a>.</p><button className="cmd" type="button" onClick={onClose}>Close</button></div>;
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); const id = run((d) => aws.createRouteTable(d, { vpcId, name })); if (id) window.location.hash = awsHref("routetables", String(id), "associations"); }}>
      <h2>Create route table</h2>
      <Refusal error={error} />
      <div className="form-grid">
        <label>Name (optional)<input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-route-table-01" /></label>
        <label>VPC<select value={vpcId} onChange={(e) => setVpc(e.target.value)}>{t.vpcs.map((v) => <option key={v.id} value={v.id}>{aws.labelOf(v)}</option>)}</select></label>
      </div>
      <div className="actions"><button className="cmd primary" type="submit">Create route table</button><button className="cmd" type="button" onClick={onClose}>Cancel</button></div>
    </form>
  );
}

/** Routes, most specific first, with a box that shows which one an address would take. */
export function RoutesView({ table, onRemove }: { table: aws.RouteTable; /** With it, each added route can be removed. */ onRemove?: (destination: string) => void }) {
  const { topology: t } = useAwsStore();
  const routes = aws.routesOf(t, table);
  const stateOf = (r: aws.Route) => aws.routeState(t, table, r);
  const reserved = (address: string) => cidrContains(aws.RESERVED_DESTINATION, address);
  const [ip, setIp] = useState("");
  let valid = false;
  try { ipToInt(ip.trim()); valid = /^\d+(\.\d+){3}$/.test(ip.trim()); } catch { /* still typing */ }
  const hit = valid ? aws.matchRoute(routes, ip.trim()) : undefined;
  return (
    <>
      <div className="grid-wrap">
        <table className="grid">
          <thead><tr><th>Destination</th><th>Target</th><th>Status</th><th>Propagated</th>{onRemove && <th><span className="sr-only">Actions</span></th>}</tr></thead>
          <tbody>{routes.map((r) => (
            <tr key={`${aws.destinationLabel(r)}${r.propagated ? " propagated" : ""}`} aria-selected={r === hit}>
              <td className="mono">{r.prefixListId ? <><a className="in-text" href={awsHref("prefixlists", r.prefixListId)}>{r.prefixListId}</a> ({r.destination})</> : r.destination}</td>
              <td><RouteTargetLink route={r} /></td>
              <td>{stateOf(r) === "active" ? "Active" : "Blackhole"}</td>
              <td>{r.propagated ? "Yes" : "No"}</td>
              {onRemove && <td>{r.propagated ? <a href={awsHref("routetables", table.id, "propagation")}>By route propagation</a> : r.target.type === "vpc-endpoint" ? <a href={awsHref("endpoints", r.target.id, "routetables")}>Managed by the endpoint</a> : r.target.type !== "local" && <button type="button" className="link" aria-label={`Remove the route to ${r.destination}`} onClick={() => onRemove(r.destination)}>Remove</button>}</td>}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <label className="aws-pick">Which route would an address take?<input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="10.0.1.20" /></label>
      <p className="hint" role="status">
        {!ip.trim() ? "The most specific route that matches wins." : !valid ? "Type a full IPv4 address." : reserved(ip.trim()) ? `${aws.RESERVED_DESTINATION} is reserved by AWS for services such as instance metadata. No route forwards it.` : hit ? `${ip.trim()} takes ${aws.destinationLabel(hit)}, to ${aws.targetLabel(hit)}.${stateOf(hit) === "blackhole" ? " That target isn't available, so the traffic goes nowhere." : ""}` : `No route matches ${ip.trim()}, so this table has nowhere to send it.`}
      </p>
    </>
  );
}

/** A route's target, as a link while it still exists. */
function RouteTargetLink({ route }: { route: aws.Route }) {
  const { topology: t } = useAwsStore();
  const { target } = route;
  const nat = target.type === "nat-gateway" ? t.natGateways.find((n) => n.id === target.id) : undefined;
  if (nat) return <ResourceLink page="natgateways" of={nat} />;
  const peering = target.type === "vpc-peering-connection" ? t.peeringConnections.find((p) => p.id === target.id) : undefined;
  if (peering) return <ResourceLink page="peerings" of={peering} />;
  const tgw = target.type === "transit-gateway" ? [...aws.usableTgws(t), ...t.transitGatewayAttachments.filter((a) => aws.attachedAcross(a)).map((a) => ({ id: a.transitGatewayId, tags: [] }))].find((g) => g.id === target.id) : undefined;
  if (tgw) return <ResourceLink page="transitgateways" of={tgw} />;
  const endpoint = target.type === "vpc-endpoint" ? t.vpcEndpoints.find((e) => e.id === target.id) : undefined;
  if (endpoint) return <ResourceLink page="endpoints" of={endpoint} />;
  const firewall = target.type === "firewall-endpoint" ? aws.firewallEndpoint(t, target.id)?.firewall : undefined;
  if (firewall) return <><a className="mono" href={awsHref("firewalls", firewall.id, "endpoints")}>{aws.targetLabel(route)}</a> | {firewall.name}</>;
  const vgw = target.type === "vpn-gateway" ? t.vpnGateways.find((g) => g.id === target.id) : undefined;
  if (vgw) return <ResourceLink page="vpngateways" of={vgw} />;
  const igw = target.type === "internet-gateway" ? t.internetGateways.find((g) => g.id === target.id) : undefined;
  return igw ? <ResourceLink page="internetgateways" of={igw} /> : <span className="mono">{aws.targetLabel(route)}</span>;
}

/** Add a route, or send an existing one to another target. */
function RouteForm({ table, run }: { table: aws.RouteTable; run: ReturnType<typeof useAction>["run"] }) {
  const { topology: t } = useAwsStore();
  const [typed, setDestination] = useState<string>();
  const [picked, setPicked] = useState("");
  // A gateway route table only takes routes to a firewall endpoint.
  const edge = aws.edgeGatewayOf(t, table);
  const igw = edge ? undefined : aws.gatewayOf(t, table.vpcId);
  const nats = edge ? [] : aws.natGatewaysInVpc(t, table.vpcId);
  const peerings = edge ? [] : aws.peeringsOf(t, table.vpcId).filter((p) => p.status !== "failed");
  const tgws = edge ? [] : aws.attachmentsInVpc(t, table.vpcId).filter((a) => !a.status).map((a): aws.Resource => t.transitGateways.find((g) => g.id === a.transitGatewayId) ?? { id: a.transitGatewayId, tags: [] });
  const endpoints = t.networkFirewalls.filter((f) => f.vpcId === table.vpcId).flatMap((f) => f.interfaces.map((n) => ({ id: n.endpointId, tags: [], name: f.name, az: t.subnets.find((s) => s.id === n.subnetId)?.az })));
  if (edge && !endpoints.length) return <div className="panel"><p>This is the route table of {aws.labelOf(edge)}. The only target it can have here, besides local, is a firewall endpoint, and this VPC has none: <a href={awsHref("firewalls")}>create a firewall</a> first.</p></div>;
  const vgw = edge ? undefined : aws.vpnGatewayOf(t, table.vpcId);
  if (!igw && !vgw && !nats.length && !peerings.length && !tgws.length && !endpoints.length) return <div className="panel"><p>To send traffic out of the VPC, <a href={awsHref("internetgateways")}>create an internet gateway</a> and attach it to this VPC. Then you can add a route to it here. To reach another VPC, <a href={awsHref("peerings")}>create a peering connection</a> or <a href={awsHref("tgwattachments")}>attach this VPC to a transit gateway</a>. To reach your own site, <a href={awsHref("vpngateways")}>attach a virtual private gateway</a>.</p></div>;
  /** Picked, or the only target there is. */
  const vpnTarget = vgw && (picked === vgw.id || (!igw && !nats.length && !peerings.length && !tgws.length && !endpoints.length)) ? vgw : undefined;
  const nat = vpnTarget ? undefined : nats.find((n) => n.id === picked) ?? (igw || peerings.length || tgws.length || endpoints.some((e) => e.id === picked) ? undefined : nats[0]);
  const pickedTgw = tgws.find((g) => g.id === picked);
  const pickedEndpoint = endpoints.find((e) => e.id === picked);
  const peering = vpnTarget || nat || pickedTgw || pickedEndpoint ? undefined : peerings.find((p) => p.id === picked) ?? (igw ? undefined : peerings[0]);
  const tgw = pickedTgw ?? (vpnTarget || nat || peering || igw || pickedEndpoint ? undefined : tgws[0]);
  const endpoint = pickedEndpoint ?? (vpnTarget || nat || peering || tgw || igw ? undefined : endpoints[0]);
  const chosen: aws.Resource = vpnTarget ?? nat ?? peering ?? tgw ?? endpoint ?? igw!;
  const peer = peering && aws.peeringEnd(t, peering, aws.otherVpcId(peering, table.vpcId));
  const peerVpc = peer && t.vpcs.find((v) => v.id === peer.vpcId), peerName = (peerVpc && aws.nameOf(peerVpc)) || peer?.vpcId;
  // What the target is usually for, until something is typed: the peer's block, or everything else.
  const inspected = edge && t.subnets.find((s) => s.vpcId === table.vpcId && !table.routes.some((r) => r.destination === s.cidr) && !t.networkFirewalls.some((f) => f.interfaces.some((n) => n.subnetId === s.id)));
  const destination = typed ?? (edge ? inspected?.cidr ?? "" : vpnTarget ? aws.linksOfGateway(t, vpnTarget.id).flatMap((c) => (aws.isVif(c) ? aws.siteCidrsOf(t, c) : aws.remoteCidrs(t, c)))[0] ?? "192.168.0.0/16" : peer?.cidrs?.[0] ?? "0.0.0.0/0");
  const there = table.routes.find((r) => r.destination === aws.canonicalCidr(destination));
  const to: aws.TargetInput = nat ? { natGatewayId: nat.id } : peering ? { vpcPeeringConnectionId: peering.id } : tgw ? { transitGatewayId: tgw.id } : endpoint ? { vpcEndpointId: endpoint.id } : { gatewayId: chosen.id };
  const elsewhere = there && !(there.target.type !== "local" && there.target.id === chosen.id);
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run((d) => (elsewhere ? aws.replaceRoute(d, table.id, there.destination, to) : aws.createRoute(d, table.id, { destination, ...to }))); }}>
      <h2>Add route</h2>
      <div className="form-grid">
        <label>Destination<input className="mono" value={destination} onChange={(e) => setDestination(e.target.value)} required /></label>
        <label>Target<select value={chosen.id} onChange={(e) => setPicked(e.target.value)}>
          {igw && <option value={igw.id}>Internet Gateway: {aws.labelOf(igw)}</option>}
          {nats.map((n) => <option key={n.id} value={n.id}>NAT Gateway: {aws.labelOf(n)}</option>)}
          {peerings.map((p) => <option key={p.id} value={p.id}>Peering Connection: {aws.labelOf(p)}</option>)}
          {tgws.map((g) => <option key={g.id} value={g.id}>Transit Gateway: {aws.labelOf(g)}</option>)}
          {vgw && <option value={vgw.id}>Virtual Private Gateway: {aws.labelOf(vgw)}</option>}
          {endpoints.map((e) => <option key={e.id} value={e.id}>Firewall endpoint: {e.name}, {e.az} ({e.id})</option>)}
        </select></label>
      </div>
      <p className="hint">{elsewhere ? "This destination already has a route. Saving changes where it goes." : edge ? "The whole block of a subnet in this VPC. What comes in from the internet for that subnet, new connections and replies alike, then goes to the firewall endpoint first. The subnet's own route table has to send its traffic for the internet to the same endpoint." : vpnTarget ? "A CIDR block of your own network. The gateway also has to know it, from the static routes of a VPN connection or by BGP, over VPN or Direct Connect. With route propagation on, routes like this appear by themselves." : peer ? `The CIDR block of ${peerName}, or a part of it. The other VPC needs a route back to this one, or replies have nowhere to go.${peering.status === "active" ? "" : " The request isn't accepted yet, so until then the route is a blackhole."}` : `0.0.0.0/0 is every IPv4 address that no more specific route covers. ${endpoint ? "The firewall inspects the traffic, and its own subnet's route table sends it on. Replies have to come back through the same endpoint, so the other side needs a route to it for this subnet's block. The destination can also be the whole block of a subnet in this VPC." : tgw ? "The transit gateway decides what happens next, by the route table this VPC's attachment is associated with. The other VPC needs a route back." : nat && aws.isPrivateNat(nat) ? "A private NAT gateway leads to other VPCs through a transit gateway, not to the internet. Its own subnet needs the route to the transit gateway." : nat ? "A route to a NAT gateway gives the subnets that use this table a way out, and they stay private. The destination can also be the whole block of a subnet in this VPC." : "A route to an internet gateway makes every subnet that uses this table public."}`}</p>
      <div className="actions"><button className="cmd primary" type="submit">{elsewhere ? "Change route" : "Add route"}</button></div>
    </form>
  );
}

const TABS = [{ key: "details", label: "Details" }, { key: "routes", label: "Routes" }, { key: "associations", label: "Subnet associations" }, { key: "edge", label: "Edge associations" }, { key: "propagation", label: "Route propagation" }];

export function RouteTablePage({ id, tab = "details" }: { id: string; tab?: string }) {
  const { topology: t } = useAwsStore();
  const { error, run, clear } = useAction();
  const rt = t.routeTables.find((r) => r.id === id);
  if (!rt) return <AwsNotFound what="route table" page="routetables" list="Route tables" />;
  const main = aws.isMain(t, rt);
  const { explicit, implicit } = aws.associationsOf(t, rt);
  const edge = aws.edgeGatewayOf(t, rt);
  const igw = aws.gatewayOf(t, rt.vpcId);
  const vgw = aws.vpnGatewayOf(t, rt.vpcId);
  const routes = aws.routesOf(t, rt);
  const inVpc = t.subnets.filter((s) => s.vpcId === rt.vpcId);
  return (
    <AwsBlade page="routetables" list="Route tables" resource={rt} type="Route table" icon="i-rt" tabs={TABS} tab={tab}
      actions={<>
        {!main && <Cmd onClick={() => { if (confirm(`Make ${aws.labelOf(rt)} the main route table? Subnets without an association of their own will use it.`)) run((d) => aws.setMainRouteTable(d, id)); }}>Set main route table</Cmd>}
        <DeleteButton label="Delete route table" back={awsHref("routetables")} run={run} action={(d) => aws.deleteRouteTable(d, id)} confirmText={`Delete ${aws.labelOf(rt)}?`} />
      </>}>
      <Refusal error={error} onDismiss={clear} />
      {tab === "details" && (
        <Essentials rows={[
          ["Route table ID", <span className="mono">{rt.id}</span>],
          ["VPC", <ResourceLink page="vpcs" of={aws.vpcOf(t, rt)} />],
          ["Main", main ? "Yes" : "No"],
          ["Routes", <a href={awsHref("routetables", id, "routes")}>{routes.length}</a>],
          ["Explicit subnet associations", <a href={awsHref("routetables", id, "associations")}>{explicit.length}</a>],
          ["Subnets without explicit associations", implicit.length],
          ["Edge associations", edge ? <ResourceLink page="internetgateways" of={edge} /> : <a href={awsHref("routetables", id, "edge")}>None</a>],
        ]} />
      )}
      {tab === "routes" && (
        <>
          <RoutesView table={rt} onRemove={(destination) => run((d) => aws.deleteRoute(d, id, destination))} />
          <RouteForm table={rt} run={run} />
          <p className="hint">The local routes keep the VPC connected inside and follow its CIDR blocks. A blackhole route is one whose target is gone or detached. A route to an AWS service's prefix list (pl-...) comes from a gateway endpoint: change it on the endpoint's page. Network interfaces as targets, your own prefix lists as destinations, and replacing a local route's target aren't simulated.</p>
        </>
      )}
      {tab === "propagation" && (
        <>
          <p>With route propagation on, the routes of the VPC's virtual private gateway appear in this table by themselves, and go when its VPN connection or virtual interface goes down.</p>
          {!vgw ? <Empty>This VPC has no virtual private gateway attached. <a href={awsHref("vpngateways")}>Go to virtual private gateways</a></Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Propagate</th><th>Virtual private gateway</th><th>Routes it has now</th></tr></thead>
                <tbody>
                  <tr>
                    <td><input type="checkbox" className="aws-check" aria-label={`Propagate from ${aws.labelOf(vgw)}`} checked={!!rt.propagatingVgwIds?.includes(vgw.id)} onChange={(e) => run((d) => aws.setVgwRoutePropagation(d, id, vgw.id, e.target.checked))} /></td>
                    <td><ResourceLink page="vpngateways" of={vgw} /></td>
                    <td className="mono">{[...new Set(aws.vpnGatewayRoutes(t, vgw.id).map((r) => r.destination))].join(", ") || "None: no VPN connection or virtual interface that's up"}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
          <p className="hint">A route you added wins over a propagated one for the same block. The local routes win over propagated ones even when those are more specific.</p>
        </>
      )}
      {tab === "edge" && (
        <>
          <p>Associate this table with the VPC's internet gateway to decide where traffic goes that comes in from the internet. AWS then calls it a gateway route table.</p>
          {!igw ? <Empty>This VPC has no internet gateway attached. <a href={awsHref("internetgateways")}>Go to internet gateways</a></Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Associated here</th><th>Internet gateway</th><th>Route table in use</th></tr></thead>
                <tbody>
                  <tr>
                    <td><input type="checkbox" className="aws-check" aria-label={`Associate ${aws.labelOf(igw)}`} checked={igw.routeTableId === id} onChange={(e) => run((d) => aws.associateGatewayRouteTable(d, igw.id, e.target.checked ? id : undefined))} /></td>
                    <td><ResourceLink page="internetgateways" of={igw} /></td>
                    <td>{igw.routeTableId === id ? "This one" : igw.routeTableId ? <ResourceLink page="routetables" of={aws.gatewayTableOf(t, igw)} /> : "None: straight to the destination"}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
          <p className="hint">Its routes can only be for whole subnets of this VPC, and lead to a firewall endpoint. The main route table can't be a gateway route table. To inspect a subnet with public addresses, both ways have to go through the same endpoint: this table sends the subnet's block to it, and the subnet's own table sends 0.0.0.0/0 to it.</p>
        </>
      )}
      {tab === "associations" && (
        <>
          <p>Tick a subnet to associate it with this table. A subnet uses one route table at a time, so ticking it here takes it from any other.</p>
          {inVpc.length === 0 ? <Empty>This VPC has no subnets yet.</Empty> : (
            <div className="grid-wrap">
              <table className="grid">
                <thead><tr><th>Associated here</th><th>Subnet</th><th>IPv4 CIDR</th><th>Route table in use</th></tr></thead>
                <tbody>
                  {inVpc.map((s) => {
                    const used = aws.routeTableFor(t, s);
                    return (
                      <tr key={s.id}>
                        <td><input type="checkbox" className="aws-check" aria-label={`Associate ${aws.labelOf(s)}`} checked={s.routeTableId === id} onChange={(e) => run((d) => aws.associateRouteTable(d, s.id, e.target.checked ? id : undefined))} /></td>
                        <td><ResourceLink page="subnets" of={s} /></td>
                        <td className="mono">{s.cidr}</td>
                        <td>{used?.table.id === id ? "This one" : <ResourceLink page="routetables" of={used?.table} />}{used && (used.explicit ? ", explicit" : ", as the main table")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </AwsBlade>
  );
}
