// The AWS network map: a card per VPC, with a column per Availability Zone and each subnet in its zone's column with its NAT gateways and instances inside.
import { aws } from "@packetwalk/engine";
import { awsHref } from "../../shared/nav";
import { BladeLayout, Empty } from "../../shared/ui";
import { rounded, PathArrows, TestedPath } from "../../shared/testedPath";
import { useReducedMotion } from "../../shared/ui";
import { pathLines, type Spot } from "../mapPath";
import { useAwsStore } from "../store";

// Layout, in SVG units.
const COL = 214, GAP = 10, PAD = 14, HEAD = 56, ZONE = 24, SUB = 83, ROW = 54, BADGE = 44, EDGE = 12;
/** The internet gateway's badge, and the internet's above the VPCs. */
const CORNER_W = 190, CLOUD = 46;
const WIDTH = 2 * EDGE + 2 * PAD + aws.AVAILABILITY_ZONES.length * COL + (aws.AVAILABILITY_ZONES.length - 1) * GAP;

/** A subnet's height: room for its own lines, then a row per NAT gateway and instance. */
const subnetHeight = (t: aws.AwsTopology, s: aws.Subnet) => { const n = inSubnet(t, s).length + natsIn(t, s).length + endpointsIn(t, s).length + resolversIn(t, s).length + balancersIn(t, s).length + firewallsIn(t, s).length; return SUB + (n ? n * ROW + 4 : 0); };
const inSubnet = (t: aws.AwsTopology, s: aws.Subnet) => t.instances.filter((i) => i.subnetId === s.id);

const columnX = (n: number) => EDGE + PAD + n * (COL + GAP);
const natsIn = (t: aws.AwsTopology, s: aws.Subnet) => t.natGateways.flatMap((n) => (n.availabilityMode === "zonal" && n.subnetId === s.id ? [n] : []));
/** The network interfaces of interface endpoints. */
const endpointsIn = (t: aws.AwsTopology, s: aws.Subnet) => aws.interfaceEndpoints(t).flatMap((endpoint) => endpoint.interfaces.filter((n) => n.subnetId === s.id).map(({ id, privateIp }) => ({ id, privateIp, endpoint })));
/** The network interfaces of Resolver endpoints. */
const resolversIn = (t: aws.AwsTopology, s: aws.Subnet) => t.resolverEndpoints.flatMap((endpoint) => endpoint.interfaces.filter((n) => n.subnetId === s.id).map(({ id, privateIp }) => ({ id, privateIp, endpoint })));
/** The nodes of load balancers. */
const balancersIn = (t: aws.AwsTopology, s: aws.Subnet) => t.loadBalancers.flatMap((balancer) => balancer.interfaces.filter((n) => n.subnetId === s.id).map((n) => ({ ...n, balancer })));
/** The endpoints of firewalls. A test's path has them by their endpoint id. */
const firewallsIn = (t: aws.AwsTopology, s: aws.Subnet) => t.networkFirewalls.flatMap((firewall) => firewall.interfaces.filter((n) => n.subnetId === s.id).map(({ endpointId, privateIp }) => ({ id: endpointId, privateIp, firewall })));
/** Regional NAT gateways, gateway endpoints, peering connections and transit gateways are in no subnet: they get rows of their own above the zones, three to a row. A connection has a badge in both its VPCs, and a transit gateway or private hosted zone one in each of its VPCs. */
const regionalIn = (t: aws.AwsTopology, v: aws.Vpc) => aws.natGatewaysInVpc(t, v.id).flatMap((n) => (n.availabilityMode === "regional" ? [n] : []));
const peeringsIn = (t: aws.AwsTopology, v: aws.Vpc) => aws.peeringsOf(t, v.id).filter((p) => p.status !== "failed");
const badgesIn = (t: aws.AwsTopology, v: aws.Vpc) => [...regionalIn(t, v), ...t.vpnGateways.filter((g) => g.vpcId === v.id), ...peeringsIn(t, v), ...aws.attachmentsInVpc(t, v.id), ...aws.zonesOfVpc(t, v.id), ...aws.gatewayEndpoints(t).filter((e) => e.vpcId === v.id)];
const headHeight = (t: aws.AwsTopology, v: aws.Vpc) => HEAD + Math.ceil(badgesIn(t, v).length / aws.AVAILABILITY_ZONES.length) * BADGE;

/** The sites on premises with a VPN connection or a virtual interface to one of these VPCs: a card each, under those of the VPCs. */
const sitesOf = (t: aws.AwsTopology, vpcs: aws.Vpc[]) => t.customerGateways.filter((g) => aws.linksOfCustomer(t, g.id).some((c) => aws.vpcsBehindLink(t, c).some((id) => vpcs.some((v) => v.id === id))));
const siteHeight = (g: aws.CustomerGateway) => HEAD + BADGE + Math.ceil(g.site.hosts.length / aws.AVAILABILITY_ZONES.length) * ROW + 4;

/** Shorten `text` to `max` characters; the whole of it stays in the tooltip. */
const fit = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const shown = (r: aws.Resource, max: number) => fit(aws.nameOf(r) || r.id, max);

/** "main", or the table's name with whether the subnet picked it itself. */
const tableText = (t: aws.AwsTopology, s: aws.Subnet) => {
  const used = aws.routeTableFor(t, s);
  return !used ? "no route table" : used.explicit ? `${aws.nameOf(used.table) || used.table.id}${aws.isMain(t, used.table) ? " (main)" : ""}` : "main route table";
};

/** "default", or the network ACL's name or id. */
const aclText = (t: aws.AwsTopology, s: aws.Subnet) => {
  const acl = aws.networkAclFor(t, s);
  return !acl ? "no network ACL" : aws.isDefaultAcl(t, acl) ? "default network ACL" : aws.nameOf(acl) || acl.id;
};

export function AwsMap({ vpcs }: { vpcs: aws.Vpc[] }) {
  const { topology: t, lastTest } = useAwsStore();
  const reduced = useReducedMotion();
  /** Show the internet only when the test went there from something on this map, or came from there to something on it. */
  const from = lastTest && aws.sourceSubnet(t, lastTest.request.source);
  const entered = lastTest?.request.source === aws.INTERNET ? lastTest.trace.path.flatMap((id) => aws.sourceSubnet(t, id)?.vpcId ?? t.internetGateways.find((g) => g.id === id)?.vpcId ?? [])[0] : undefined;
  const outside = !!lastTest?.trace.path.includes(aws.INTERNET) && vpcs.some((v) => v.id === (from?.vpcId ?? entered));
  const cornerX = WIDTH - EDGE - PAD - CORNER_W;
  /** Distributions in front of a load balancer on this map. Two fit beside the internet. */
  const front = t.distributions.filter((d) => d.origins.some((o) => vpcs.some((v) => v.id === aws.originBalancer(t, o)?.vpcId)));
  let y = EDGE + (outside || front.length ? CLOUD : 0);
  const cards = vpcs.map((v) => {
    const zones = aws.AVAILABILITY_ZONES.map((az) => t.subnets.filter((s) => s.vpcId === v.id && s.az === az));
    const head = headHeight(t, v);
    const h = head + ZONE + Math.max(SUB + GAP, ...zones.map((z) => z.reduce((sum, s) => sum + subnetHeight(t, s) + GAP, 0))) + PAD - GAP + 6;
    const card = { v, zones, y, h, head };
    y += h + 20;
    return card;
  });
  const sites = sitesOf(t, vpcs).map((g) => { const site = { g, y }; y += siteHeight(g) + 20; return site; });
  const path = lastTest && testPath(t, cards, sites, lastTest.trace.path, lastTest.request.destinationIp);
  return (
    <>
    <div className="topo aws-map">
      <svg viewBox={`0 0 ${WIDTH} ${y - 20 + EDGE}`} role="group" aria-label="Network map">
        <defs><PathArrows /></defs>
        {outside && (
          <g>
            <rect x={cornerX} y={EDGE} width={CORNER_W} height={30} rx="15" className="igw-box" />
            <text x={cornerX + CORNER_W / 2} y={EDGE + 19} textAnchor="middle" className="az-name">Internet</text>
          </g>
        )}
        {front.slice(0, 2).map((d, k) => (
          <a key={d.id} href={awsHref("distributions", d.id)}>
            <title>{`CloudFront distribution ${aws.labelOf(d)}: ${d.domainName}${d.webAclId ? ", with a web ACL" : ""}${d.enabled ? "" : ", disabled"}`}</title>
            <rect x={columnX(k)} y={EDGE} width={COL} height={36} rx="8" className={`cdn-box${d.enabled ? "" : " pending"}`} />
            <text x={columnX(k) + 10} y={EDGE + 15} className="az-name">☁ CloudFront{d.webAclId && " + WAF"}{k === 1 && front.length > 2 ? ` (+${front.length - 2} more)` : ""}{d.enabled ? "" : " (disabled)"}</text>
            <text x={columnX(k) + 10} y={EDGE + 30} className="vm-ip">{shown(d, 26)}</text>
          </a>
        ))}
        {cards.map(({ v, zones, y, h, head }) => (
          <g key={v.id} className="vnet">
            <a href={awsHref("vpcs", v.id)}>
              <title>{`VPC ${aws.labelOf(v)}: ${v.cidrs.join(", ")}`}</title>
              <rect x={EDGE} y={y} width={WIDTH - 2 * EDGE} height={h} rx="12" className="vnet-box" />
              <text x={EDGE + PAD} y={y + 24} className="vnet-name">{shown(v, 40)}</text>
              <text x={EDGE + PAD} y={y + 42} className="vnet-space">{fit(v.cidrs.join(", "), 80)}</text>
            </a>
            <GatewayBadge vpc={v} y={y} />
            {badgesIn(t, v).map((r, k) => {
              const across = aws.AVAILABILITY_ZONES.length;
              const at = { x: EDGE + PAD + (k % across) * (COL + GAP), y: y + HEAD + Math.floor(k / across) * BADGE };
              return "service" in r ? <EndpointBadge key={r.id} endpoint={r} {...at} /> : "records" in r ? <ZoneBadge key={r.id} zone={r} vpc={v} {...at} /> : "amazonSideAsn" in r ? <VpnBadge key={r.id} gateway={r} {...at} /> : "transitGatewayId" in r ? <TransitBadge key={r.id} attachment={r} {...at} /> : "status" in r ? <PeeringBadge key={r.id} peering={r} vpc={v} {...at} /> : <NatBadge key={r.id} nat={r} {...at} />;
            })}
            {zones.map((subnets, i) => {
              const x = EDGE + PAD + i * (COL + GAP);
              const top = y + head;
              return (
                <g key={aws.AVAILABILITY_ZONES[i]}>
                  <rect x={x} y={top} width={COL} height={h - head - PAD + 4} rx="8" className="az-box" />
                  <text x={x + 10} y={top + 17} className="az-name">{aws.AVAILABILITY_ZONES[i]}</text>
                  {subnets.length === 0 && <text x={x + 10} y={top + ZONE + 22} className="vm-empty">No subnets</text>}
                  {subnets.map((s, j) => {
                    const sy = top + ZONE + subnets.slice(0, j).reduce((sum, above) => sum + subnetHeight(t, above) + GAP, 0);
                    const kind = aws.isPublicSubnet(t, s) ? "Public" : "Private";
                    return (
                      <g key={s.id}>
                      <a href={awsHref("subnets", s.id)}>
                        <title>{`${kind} subnet ${aws.labelOf(s)}: ${s.cidr}, ${tableText(t, s)}, ${aclText(t, s)}`}</title>
                        <rect x={x + 6} y={sy} width={COL - 12} height={subnetHeight(t, s)} rx="8" className="subnet-box" />
                        <text x={x + 16} y={sy + 20} className="subnet-name">{shown(s, 26)}</text>
                        <text x={x + 16} y={sy + 37} className="vm-ip">{s.cidr}</text>
                        <text x={x + COL - 16} y={sy + 37} textAnchor="end" className={`az-name subnet-kind ${kind.toLowerCase()}`}>{kind}</text>
                        <text x={x + 16} y={sy + 54} className="az-name">⇄ {fit(tableText(t, s), 28)}</text>
                        <text x={x + 16} y={sy + 71} className="az-name">⛨ {fit(aclText(t, s), 28)}</text>
                      </a>
                      {natsIn(t, s).map((n, k) => <NatRow key={n.id} nat={n} x={x + 12} y={sy + SUB + k * ROW} />)}
                      {endpointsIn(t, s).map((n, k) => <EndpointRow key={n.id} eni={n} x={x + 12} y={sy + SUB + (natsIn(t, s).length + k) * ROW} />)}
                      {resolversIn(t, s).map((n, k) => <ResolverRow key={n.id} eni={n} x={x + 12} y={sy + SUB + (natsIn(t, s).length + endpointsIn(t, s).length + k) * ROW} />)}
                      {balancersIn(t, s).map((n, k) => <BalancerRow key={n.id} node={n} x={x + 12} y={sy + SUB + (natsIn(t, s).length + endpointsIn(t, s).length + resolversIn(t, s).length + k) * ROW} />)}
                      {firewallsIn(t, s).map((n, k) => <FirewallRow key={n.id} endpoint={n} x={x + 12} y={sy + SUB + (natsIn(t, s).length + endpointsIn(t, s).length + resolversIn(t, s).length + balancersIn(t, s).length + k) * ROW} />)}
                      {inSubnet(t, s).map((n, k) => <InstanceRow key={n.id} instance={n} x={x + 12} y={sy + SUB + (natsIn(t, s).length + endpointsIn(t, s).length + resolversIn(t, s).length + balancersIn(t, s).length + firewallsIn(t, s).length + k) * ROW} />)}
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </g>
        ))}
        {sites.map(({ g, y }) => <SiteCard key={g.id} gateway={g} y={y} />)}
        {path && <g pointerEvents="none"><TestedPath key={`${lastTest.label}|${lastTest.trace.summary}|${path.d}`} path={path} ok={lastTest.trace.ok} reduced={reduced} /></g>}
      </svg>
    </div>
    {path && (
      <p className={lastTest.trace.ok ? "path-caption ok" : "path-caption bad"}>
        <span className="path-dot" aria-hidden />Last test, {lastTest.label}: {lastTest.trace.ok ? "reachable" : "failed"}. {lastTest.trace.summary}
      </p>
    )}
    </>
  );
}

/** The badge of a peering connection or a transit gateway in one of its VPCs. */
const sideOf = (id: string, vpcId: string) => `${id} ${vpcId}`;

type Card = { v: aws.Vpc; zones: aws.Subnet[][]; y: number; head: number };

/** The last test's line. It stops at the first thing this map doesn't show, such as something deleted since. */
function testPath(t: aws.AwsTopology, cards: Card[], sites: { g: aws.CustomerGateway; y: number }[], ids: string[], destinationIp: string) {
  const spots = new Map<string, Spot>();
  const corner = { in: "corner" as const, x: WIDTH - EDGE - PAD - CORNER_W / 2, right: WIDTH - EDGE - PAD };
  spots.set(aws.INTERNET, { ...corner, bottom: EDGE + 30, y: EDGE + 15 });
  for (const { v, zones, y, head } of cards) {
    const strip = y + HEAD - 6;
    const igw = aws.gatewayOf(t, v.id);
    if (igw) spots.set(igw.id, { ...corner, vpcId: v.id, strip, bottom: y + 46, y: y + 28 });
    badgesIn(t, v).forEach((n, k) => {
      const column = k % aws.AVAILABILITY_ZONES.length;
      spots.set("transitGatewayId" in n ? sideOf(n.transitGatewayId, v.id) : "status" in n ? sideOf(n.id, v.id) : n.id, { in: "column", vpcId: v.id, column, strip, left: columnX(column), right: columnX(column) + COL, y: y + HEAD + Math.floor(k / aws.AVAILABILITY_ZONES.length) * BADGE + 18 });
    });
    zones.forEach((subnets, column) => {
      let top = y + head + ZONE;
      for (const s of subnets) {
        // An interface endpoint is on the path by its own id, at the network interface that had the address.
        [...natsIn(t, s), ...endpointsIn(t, s).map((n) => (n.privateIp === destinationIp ? n.endpoint : n)), ...resolversIn(t, s), ...balancersIn(t, s), ...firewallsIn(t, s), ...inSubnet(t, s)].forEach((r, k) => spots.set(r.id, { in: "column", vpcId: v.id, column, strip, left: columnX(column) + 12, right: columnX(column) + COL - 12, y: top + SUB + k * ROW + (ROW - 5) / 2 }));
        top += subnetHeight(t, s) + GAP;
      }
    });
  }
  for (const { g, y } of sites) {
    const at = (k: number, top: number, height: number): Spot => { const column = k % aws.AVAILABILITY_ZONES.length; return { in: "column", vpcId: g.id, column, strip: y + HEAD - 6, left: columnX(column), right: columnX(column) + COL, y: top + height / 2 }; };
    spots.set(g.id, at(0, y + HEAD, 36));
    g.site.hosts.forEach((h, k) => { const spot = at(k, y + HEAD + BADGE + Math.floor(k / aws.AVAILABILITY_ZONES.length) * ROW, ROW - 8); if (spot.in === "column") spots.set(h.id, { ...spot, left: spot.left + 12, right: spot.right - 12 }); });
  }
  // Over a peering connection or a transit gateway the line goes from its badge in one VPC to its badge in the other.
  const stops: string[] = [];
  ids.forEach((id, k) => {
    if (t.transitGateways.some((g) => g.id === id) || t.transitGatewayAttachments.some((a) => a.transitGatewayId === id)) {
      const [from, to] = [spots.get(stops[stops.length - 1])?.vpcId, spots.get(ids[k + 1])?.vpcId];
      // It has no badge in a card of a site on premises: over a VPN connection there's only the one in the VPC.
      stops.push(...[from, to].flatMap((v) => (v && !sites.some((s) => s.g.id === v) ? [sideOf(id, v)] : [])));
      return;
    }
    const p = t.peeringConnections.find((x) => x.id === id);
    if (!p) { stops.push(id); return; }
    const from = spots.get(stops[stops.length - 1])?.vpcId ?? p.requesterVpcId;
    stops.push(sideOf(id, from), ...(k < ids.length - 1 ? [sideOf(id, aws.otherVpcId(p, from))] : []));
  });
  const gone = stops.findIndex((id) => !spots.has(id));
  const found = pathLines((gone < 0 ? stops : stops.slice(0, gone)).map((id) => spots.get(id)!), (n) => columnX(n) - GAP / 2, WIDTH - 6);
  return found && { d: found.lines.map((l) => rounded(l, 6)).join(" "), end: found.end, length: found.length };
}

/** Marks the boxes the last test went through. */
function useOnPath(id: string) {
  const { lastTest } = useAwsStore();
  return lastTest?.trace.path.includes(id) ? ` on-path ${lastTest.trace.ok ? "ok" : "bad"}` : "";
}

/** The VPC's internet gateway, on its top edge. */
function GatewayBadge({ vpc, y }: { vpc: aws.Vpc; y: number }) {
  const { topology: t } = useAwsStore();
  const igw = aws.gatewayOf(t, vpc.id);
  const onPath = useOnPath(igw?.id ?? "");
  if (!igw) return null;
  const w = CORNER_W, x = WIDTH - EDGE - PAD - w;
  return (
    <a href={awsHref("internetgateways", igw.id)}>
      <title>{`Internet gateway ${aws.labelOf(igw)}`}</title>
      <rect x={x} y={y + 10} width={w} height={36} rx="8" className={`igw-box${onPath}`} />
      <text x={x + 10} y={y + 25} className="az-name">Internet gateway</text>
      <text x={x + 10} y={y + 40} className="vm-ip">{shown(igw, 24)}</text>
    </a>
  );
}

function NatBadge({ nat, x, y }: { nat: aws.RegionalNatGateway; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const zones = aws.coveredZones(t, nat);
  return (
    <a href={awsHref("natgateways", nat.id)}>
      <title>{`Regional NAT gateway ${aws.labelOf(nat)}: ${zones.map((z) => `${z.az} ${z.publicIp}`).join(", ") || "covers no zones yet"}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className={`nat-box${useOnPath(nat.id)}`} />
      <text x={x + 10} y={y + 15} className="az-name">Regional NAT gateway</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{shown(nat, 26)}</text>
    </a>
  );
}

function VpnBadge({ gateway: g, x, y }: { gateway: aws.VpnGateway; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const all = aws.linksOfGateway(t, g.id);
  const down = !all.some((c) => aws.linkUp(t, c));
  const state = !all.length ? ", no VPN" : !down ? "" : all.some(aws.isVif) ? ", all down" : ", VPN down";
  return (
    <a href={awsHref("vpngateways", g.id)}>
      <title>{`Virtual private gateway ${aws.labelOf(g)}: ${all.length ? all.map((c) => `${aws.labelOf(c)} is ${aws.linkUp(t, c) ? "up" : "down"}`).join(", ") : "no VPN connection or virtual interface"}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className={`vpn-box${down ? " pending" : ""}${useOnPath(g.id)}`} />
      <text x={x + 10} y={y + 15} className="az-name">⇋ Virtual private gateway</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{shown(g, state ? 14 : 26)}{state}</text>
    </a>
  );
}

/** What's on premises, behind a customer gateway. */
function SiteCard({ gateway: g, y }: { gateway: aws.CustomerGateway; y: number }) {
  const { lastTest } = useAwsStore();
  const mark = (id: string) => (lastTest?.trace.path.includes(id) ? ` on-path ${lastTest.trace.ok ? "ok" : "bad"}` : "");
  return (
    <g className="vnet aws-site">
      <a href={awsHref("customergateways", g.id, "site")}>
        <title>{`On premises, behind ${aws.labelOf(g)}: ${g.site.cidrs.join(", ")}`}</title>
        <rect x={EDGE} y={y} width={WIDTH - 2 * EDGE} height={siteHeight(g)} rx="12" className="vnet-box" />
        <text x={EDGE + PAD} y={y + 24} className="vnet-name">On premises: {shown(g, 34)}</text>
        <text x={EDGE + PAD} y={y + 42} className="vnet-space">{fit(g.site.cidrs.join(", ") || "No CIDR blocks", 80)}</text>
      </a>
      <a href={awsHref("customergateways", g.id)}>
        <title>{`Customer gateway ${aws.labelOf(g)}: ${g.ipAddress}`}</title>
        <rect x={columnX(0)} y={y + HEAD} width={COL} height={36} rx="8" className={`vpn-box${mark(g.id)}`} />
        <text x={columnX(0) + 10} y={y + HEAD + 15} className="az-name">⇋ Customer gateway</text>
        <text x={columnX(0) + 10} y={y + HEAD + 30} className="vm-ip">{g.ipAddress}</text>
      </a>
      {g.site.hosts.map((h, k) => {
        const x = columnX(k % aws.AVAILABILITY_ZONES.length) + 12, top = y + HEAD + BADGE + Math.floor(k / aws.AVAILABILITY_ZONES.length) * ROW;
        return (
          <g key={h.id}>
            <title>{`${h.name}: ${h.ip}`}</title>
            <rect x={x} y={top} width={COL - 24} height={ROW - 8} rx="6" className={`instance-box${mark(h.id)}`} />
            <text x={x + 10} y={top + 18} className="az-name">{fit(h.name, 24)}</text>
            <text x={x + 10} y={top + 35} className="aws-ips">{h.ip}</text>
          </g>
        );
      })}
    </g>
  );
}

function PeeringBadge({ peering: p, vpc, x, y }: { peering: aws.VpcPeeringConnection; vpc: aws.Vpc; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const peer = t.vpcs.find((v) => v.id === aws.otherVpcId(p, vpc.id)), end = aws.peeringEnd(t, p, aws.otherVpcId(p, vpc.id));
  /** In another account only its ID and owner are known. */
  const far = end.mine ? undefined : `${end.vpcId} in ${aws.accountLabel(t, end.ownerId)}`;
  const pending = p.status !== "active";
  return (
    <a href={awsHref("peerings", p.id)}>
      <title>{`Peering connection ${aws.labelOf(p)} with ${peer ? aws.labelOf(peer) : far ?? "a VPC that's gone"}: ${p.status}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className={`peering-box${pending ? " pending" : ""}${useOnPath(p.id)}`} />
      <text x={x + 10} y={y + 15} className="az-name">{fit(`⇌ ${peer ? aws.nameOf(peer) || peer.id : far ? `account ${aws.accountName(t, end.ownerId)}` : "?"}`, 20)}{pending ? " (pending)" : ""}</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{shown(p, 26)}</text>
    </a>
  );
}

function TransitBadge({ attachment: a, x, y }: { attachment: aws.TransitGatewayAttachment; x: number; y: number }) {
  const { topology: t, lastTest } = useAwsStore();
  // The gateway has a badge in every attached VPC. Mark the sender's, and those whose attachment the test used.
  const sender = lastTest && aws.sourceSubnet(t, lastTest.request.source)?.vpcId;
  const onPath = useOnPath(a.transitGatewayId);
  const used = a.vpcId === sender || lastTest?.trace.steps.some((s) => s.id === a.id);
  const tgw = t.transitGateways.find((g) => g.id === a.transitGatewayId), far = tgw ? "" : `account ${aws.accountName(t, aws.gatewayOwner(a))}`;
  const zones = aws.attachmentSubnets(t, a).map((s) => s.az.slice(-1)).join(", ");
  return (
    <a href={awsHref("tgwattachments", a.id)}>
      <title>{`Transit gateway ${tgw ? aws.labelOf(tgw) : `${a.transitGatewayId} in ${far}`}, ${a.status ? "pending acceptance" : "attached"} in ${aws.attachmentSubnets(t, a).map((s) => s.az).join(", ")}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className={`tgw-box${used ? onPath : ""}`} />
      <text x={x + 10} y={y + 15} className="az-name">✳ Transit gateway ({a.status ? "pending" : zones})</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{tgw ? shown(tgw, 26) : fit(far, 26)}</text>
    </a>
  );
}

function ZoneBadge({ zone: z, vpc, x, y }: { zone: aws.HostedZone; vpc: aws.Vpc; x: number; y: number }) {
  const off = !aws.dnsNamesOn(vpc);
  return (
    <a href={awsHref("hostedzones", z.id)}>
      <title>{`Private hosted zone ${aws.labelOf(z)}: ${z.records.length} record(s)${off ? ", not used because the VPC's DNS settings are off" : ""}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className={`zone-box${off ? " pending" : ""}`} />
      <text x={x + 10} y={y + 15} className="az-name">◎ Private hosted zone{off ? " (off)" : ""}</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{fit(z.name, 26)}</text>
    </a>
  );
}

function EndpointBadge({ endpoint: e, x, y }: { endpoint: aws.GatewayEndpoint; x: number; y: number }) {
  const unused = e.routeTableIds.length === 0;
  return (
    <a href={awsHref("endpoints", e.id)}>
      <title>{`Gateway endpoint ${aws.labelOf(e)} for ${aws.serviceOf(e.service).label}: ${unused ? "no route table uses it" : `${e.routeTableIds.length} route table(s)`}`}</title>
      <rect x={x} y={y} width={COL} height={36} rx="8" className={`endpoint-box${unused ? " pending" : ""}${useOnPath(e.id)}`} />
      <text x={x + 10} y={y + 15} className="az-name">⇥ {aws.serviceOf(e.service).label}{unused ? " (no routes)" : ""}</text>
      <text x={x + 10} y={y + 30} className="vm-ip">{shown(e, 26)}</text>
    </a>
  );
}

function EndpointRow({ eni, x, y }: { eni: { id: string; privateIp: string; endpoint: aws.InterfaceEndpoint }; x: number; y: number }) {
  const { lastTest } = useAwsStore();
  const onPath = useOnPath(eni.endpoint.id);
  const { label } = aws.serviceOf(eni.endpoint.service);
  return (
    <a href={awsHref("endpoints", eni.endpoint.id)} className="aws-instance">
      <title>{`Interface endpoint ${aws.labelOf(eni.endpoint)} for ${label}: ${eni.privateIp}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={`endpoint-box${lastTest?.request.destinationIp === eni.privateIp ? onPath : ""}`} />
      <text x={x + 8} y={y + 14} className="az-name">⇥ {shown(eni.endpoint, 20)}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{eni.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">to {label}</text>
    </a>
  );
}

/** A Resolver endpoint's network interface is on the path by its own id. */
function ResolverRow({ eni, x, y }: { eni: { id: string; privateIp: string; endpoint: aws.ResolverEndpoint }; x: number; y: number }) {
  const way = eni.endpoint.direction === "INBOUND" ? "Inbound" : "Outbound";
  return (
    <a href={awsHref("resolverendpoints", eni.endpoint.id)} className="aws-instance">
      <title>{`${way} Resolver endpoint ${aws.labelOf(eni.endpoint)}: ${eni.privateIp}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={`resolver-box${useOnPath(eni.id)}`} />
      <text x={x + 8} y={y + 14} className="az-name">◎ {fit(eni.endpoint.name ?? eni.endpoint.id, 20)}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{eni.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">DNS {way.toLowerCase()}</text>
    </a>
  );
}

/** A load balancer's node is on the path by its network interface. */
function BalancerRow({ node: n, x, y }: { node: aws.LoadBalancer["interfaces"][number] & { balancer: aws.LoadBalancer }; x: number; y: number }) {
  const webAcl = useAwsStore().topology.webAcls.find((a) => a.id === n.balancer.webAclId);
  return (
    <a href={awsHref("loadbalancers", n.balancer.id)} className="aws-instance">
      <title>{`Load balancer ${aws.labelOf(n.balancer)}: ${n.privateIp}${n.publicIp ? `, public ${n.publicIp}` : ""}${webAcl ? `, with the web ACL ${webAcl.name}` : ""}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={`balancer-box${useOnPath(n.id)}`} />
      <text x={x + 8} y={y + 14} className="az-name">⋔ {fit(n.balancer.name, webAcl ? 14 : 20)}{webAcl && " + WAF"}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{n.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">{n.publicIp ? `public ${n.publicIp}` : "internal"}</text>
    </a>
  );
}

function FirewallRow({ endpoint: n, x, y }: { endpoint: { id: string; privateIp: string; firewall: aws.NetworkFirewall }; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const unused = !aws.tablesWithFirewall(t, n.firewall, n.id).length;
  return (
    <a href={awsHref("firewalls", n.firewall.id)} className="aws-instance">
      <title>{`Firewall endpoint of ${aws.labelOf(n.firewall)}: ${n.id}, ${n.privateIp}${unused ? ", no route leads to it" : ""}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={`firewall-box${unused ? " pending" : ""}${useOnPath(n.id)}`} />
      <text x={x + 8} y={y + 14} className="az-name">▦ {fit(n.firewall.name, 20)}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{n.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">{unused ? "no route leads here" : "firewall endpoint"}</text>
    </a>
  );
}

function NatRow({ nat, x, y }: { nat: aws.ZonalNatGateway; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const publicIp = aws.natElasticIp(t, nat)?.publicIp;
  const isPrivate = aws.isPrivateNat(nat);
  const stuck = !isPrivate && !aws.natWayOut(t, nat);
  return (
    <a href={awsHref("natgateways", nat.id)} className="aws-instance">
      <title>{`NAT gateway ${aws.labelOf(nat)}: ${nat.privateIp}, ${isPrivate ? "private" : `public ${publicIp}`}${stuck ? ", no route to an internet gateway" : ""}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={`nat-box${useOnPath(nat.id)}`} />
      <text x={x + 8} y={y + 14} className="az-name">NAT {shown(nat, 20)}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{nat.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">{stuck ? "no route to the internet" : isPrivate ? "private" : `public ${publicIp}`}</text>
    </a>
  );
}

function InstanceRow({ instance: i, x, y }: { instance: aws.Instance; x: number; y: number }) {
  const { topology: t } = useAwsStore();
  const publicIp = aws.publicIpOf(t, i);
  const stopped = i.state === "stopped";
  return (
    <a href={awsHref("instances", i.id)} className="aws-instance">
      <title>{`Instance ${aws.labelOf(i)}: ${i.state}, ${i.networkInterface.privateIp}${publicIp ? `, public ${publicIp}` : ""}`}</title>
      <rect x={x} y={y} width={COL - 24} height={ROW - 5} rx="6" className={`instance-box${stopped ? " stopped" : ""}${useOnPath(i.id)}`} />
      <text x={x + 8} y={y + 14} className="az-name">{fit(aws.nameOf(i) || i.id, stopped ? 16 : 24)}{stopped ? " (stopped)" : ""}</text>
      <text x={x + 8} y={y + 28} className="aws-ips">{i.networkInterface.privateIp}</text>
      <text x={x + 8} y={y + 42} className="aws-ips">{publicIp ? `public ${publicIp}` : "no public address"}</text>
    </a>
  );
}

export function AwsMapPage() {
  const { topology: t } = useAwsStore();
  return (
    <BladeLayout home={awsHref()} crumbs={[{ label: "Network map" }]} title="Network map" type="Live map of this network: click anything to open it" icon="i-map">
      {t.vpcs.length === 0 ? <Empty>Nothing to draw yet. <a href={awsHref("vpcs")}>Create a VPC</a></Empty> : (
        <>
          <p className="hint">Each subnet sits in one Availability Zone's column. ⇄ is the route table it uses, ⛨ its network ACL, ⇌ a peering connection to another VPC, ✳ a transit gateway with the zones it's attached in, ⇋ a virtual private gateway and the customer gateway at the other end of its VPN or Direct Connect virtual interface, ◎ a private hosted zone or an address of a Resolver endpoint, ☁ a CloudFront distribution in front of a load balancer, ⋔ a node of a load balancer (+ WAF if it has a web ACL), ▦ a firewall endpoint, and ⇥ an endpoint to an AWS service: a gateway endpoint above the zones, an interface endpoint inside its subnets. A public subnet is one whose route table has a route to an internet gateway. Test a connection in an instance's Terminal tab, or analyze a path in <a href={awsHref("reachability")}>Reachability Analyzer</a>, and its path appears here: green if it works, red with a cross where it stops.</p>
          <AwsMap vpcs={t.vpcs} />
        </>
      )}
    </BladeLayout>
  );
}
