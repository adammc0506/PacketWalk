import { agwInstanceIps, firewallPrivateIp, gatewaySubnet, vpnGatewayBgpIps, erGatewayIp, peeringState, peerStatuses, routeServerIps, ROUTE_SERVER_ASN, type Topology, type VNet } from "@packetwalk/engine";
import { href, useStore, type LastTest } from "../store";
import { useEffect, useRef, useState } from "react";
import { Blade, useReducedMotion } from "../ui";

// Layout constants (SVG units).
const VW = 300; // VNet box width
const GAP_X = 90;
const GAP_Y = 110;
const HEAD = 52; // VNet header
const SUB_HEAD = 30;
const VM_H = 38;
const PAD = 12;
const TOP = 28;
const ARC = 64; // depth of the arc between same-row VNets that aren't side by side

interface Box { x: number; y: number; w: number; h: number }
interface Pt { x: number; y: number }

type Kind = "vm" | "nva" | "fw" | "pe" | "lb" | "agw" | "vpn" | "er" | "rs";
/** Things drawn inside subnets: VMs, appliances, firewalls, private endpoints and load balancer frontends. */
interface Device { id: string; name: string; subnetId: string; ip?: string; kind: Kind; to: string; /** Extra tooltip text. */ note?: string; /** Route Server: "up" when every peer has a session, "down" when some don't. */ health?: "up" | "down" }

const KIND: Record<Kind, { badge: string; label: string }> = {
  vm: { badge: "VM", label: "Virtual machine" },
  nva: { badge: "NVA", label: "Network virtual appliance (IP forwarding on)" },
  fw: { badge: "FW", label: "Azure Firewall" },
  pe: { badge: "PE", label: "Private endpoint" },
  lb: { badge: "LB", label: "Load balancer frontend" },
  agw: { badge: "AGW", label: "Application gateway" },
  vpn: { badge: "VPN", label: "VPN gateway" },
  er: { badge: "ER", label: "ExpressRoute gateway" },
  rs: { badge: "RS", label: "Route Server" },
};

function devices(t: Topology): Device[] {
  return [
    ...t.vms.map((v) => ({ id: v.id, name: v.name, subnetId: v.subnetId, ip: v.privateIp, kind: v.ipForwarding ? ("nva" as const) : ("vm" as const), to: href("vms", v.id) })),
    ...(t.firewalls ?? []).map((f) => ({ id: f.id, name: f.name, subnetId: f.subnetId, ip: firewallPrivateIp(t, f), kind: "fw" as const, to: href("firewalls", f.id) })),
    ...(t.privateEndpoints ?? []).map((p) => ({ id: p.id, name: p.name, subnetId: p.subnetId, ip: p.privateIp, kind: "pe" as const, to: href("privateendpoints", p.id) })),
    // Internal frontends sit in their subnet. A public frontend is a public IP, in no subnet at all, so it is drawn in a
    // "Public frontends" band of the VNet its backends are in (Learn: a load balancer's backends are in one VNet).
    ...(t.loadBalancers ?? []).flatMap((l) => l.frontends.flatMap((fe) => {
      const name = l.frontends.length > 1 ? `${l.name}/${fe.name}` : l.name;
      if (fe.subnetId) return [{ id: `lbfe:${l.id}:${fe.name}`, name, subnetId: fe.subnetId, ip: fe.privateIp, kind: "lb" as const, to: href("loadbalancers", l.id) }];
      const vnetId = lbBackendVnet(t, l);
      return fe.publicIp && vnetId ? [{ id: `lbfe:${l.id}:${fe.name}`, name, subnetId: `${PUBLIC}${vnetId}`, ip: fe.publicIp, kind: "lb" as const, to: href("loadbalancers", l.id),
        note: "Public frontend: a public IP outside the virtual network, which sends internet traffic to the backend pool" }] : [];
    })),
    // An application gateway sits in its subnet; shown at its private frontend (or first instance) address.
    ...(t.appGateways ?? []).map((g) => ({ id: `agw:${g.id}`, name: g.name, subnetId: g.subnetId, ip: g.privateIp ?? agwInstanceIps(t, g)[0], kind: "agw" as const, to: href("appgateways", g.id) })),
    // A VPN gateway sits in GatewaySubnet, at its BGP address; its id matches the walk's hop ids.
    ...(t.vpnGateways ?? []).flatMap((g) => { const s = gatewaySubnet(t, g.vnetId); return s ? [{ id: g.id, name: g.name, subnetId: s.id, ip: vpnGatewayBgpIps(t, g)[0], kind: "vpn" as const, to: href("vpngateways", g.id) }] : []; }),
    ...(t.erGateways ?? []).flatMap((g) => { const s = gatewaySubnet(t, g.vnetId); return s ? [{ id: g.id, name: g.name, subnetId: s.id, ip: erGatewayIp(t, g), kind: "er" as const, to: href("vpngateways", g.id) }] : []; }),
    // Route Server sits in RouteServerSubnet at its first peer IP. It is control plane only, so a tested path never
    // runs through it; the tooltip and the status dot show its BGP sessions instead.
    ...(t.routeServers ?? []).map((rs) => {
      const st = peerStatuses(t, rs);
      const peers = st.map((p) => `${p.peer.name} AS ${p.peer.peerAsn}: ${p.up ? "Established" : "not connected"}`);
      return { id: `rs:${rs.id}`, name: rs.name, subnetId: rs.subnetId, ip: routeServerIps(t, rs)[0], kind: "rs" as const, to: href("routeservers", rs.id),
        note: `AS ${ROUTE_SERVER_ASN}, peer IPs ${routeServerIps(t, rs).join(" and ")}. ${peers.length ? `Peers: ${peers.join("; ")}.` : "No peers."}`,
        health: st.length && st.every((p) => p.up) ? ("up" as const) : ("down" as const) };
    }),
  ];
}

/** Pseudo-subnet id prefix for the band of public load balancer frontends in a VNet card. */
const PUBLIC = "public:";

/** VNet of the first backend VM of a load balancer, if it has any. */
function lbBackendVnet(t: Topology, l: { backendPools: { vmIds: string[] }[] }): string | undefined {
  for (const p of l.backendPools) for (const id of p.vmIds) {
    const vm = t.vms.find((v) => v.id === id);
    const vnet = vm && t.vnets.find((n) => n.subnets.some((s) => s.id === vm.subnetId));
    if (vnet) return vnet.id;
  }
  return undefined;
}

/** Rows drawn inside a VNet card: its subnets, then a "Public frontends" band when it has any. */
interface Group { id: string; name: string; prefix: string; pub?: boolean }
function groups(t: Topology, v: VNet, devs = devices(t)): Group[] {
  const rows: Group[] = v.subnets.map((s) => ({ id: s.id, name: s.name, prefix: s.prefix }));
  if (devs.some((d) => d.subnetId === `${PUBLIC}${v.id}`)) rows.push({ id: `${PUBLIC}${v.id}`, name: "Public frontends", prefix: "not in a subnet", pub: true });
  return rows;
}

interface Layout {
  width: number;
  height: number;
  vnets: Map<string, Box>;
  subnets: Map<string, Box>;
  vms: Map<string, Box>;
  /** VNet id that each device sits in. */
  vnetOf: Map<string, string>;
}

function subnetHeight(t: Topology, subnetId: string): number {
  const n = Math.max(1, devices(t).filter((v) => v.subnetId === subnetId).length);
  return SUB_HEAD + n * VM_H + 6;
}

function vnetHeight(t: Topology, v: VNet): number {
  const g = groups(t, v);
  return HEAD + g.reduce((sum, s) => sum + subnetHeight(t, s.id) + 10, 0) + PAD - 10 + (g.length ? 0 : 30);
}

/**
 * Hub (most peerings, if it has more than one) on top, everything else underneath in the order the
 * lab lists them (so vnet-a comes before vnet-b), `perRow` to a row. Narrow screens use fewer per
 * row, so no network ends up off the side of the map.
 */
export function layout(t: Topology, perRow = 3): Layout {
  const degree = (id: string) => t.vnets.filter((o) => o.id !== id && peeringState(t, id, o.id) !== "None").length;
  const top = [...t.vnets].sort((a, b) => degree(b.id) - degree(a.id))[0];
  const hub = top && degree(top.id) > 1 ? top : undefined;
  const rest = t.vnets.filter((v) => v !== hub);
  const rows: VNet[][] = [];
  if (hub) rows.push([hub]);
  const n = Math.max(1, perRow);
  for (let i = 0; i < rest.length; i += n) rows.push(rest.slice(i, i + n));
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const width = cols * VW + (cols - 1) * GAP_X + 80;

  const L: Layout = { width, height: 0, vnets: new Map(), subnets: new Map(), vms: new Map(), vnetOf: new Map() };
  const devs = devices(t);
  let y = TOP;
  for (const row of rows) {
    const rowW = row.length * VW + (row.length - 1) * GAP_X;
    let x = (width - rowW) / 2;
    let rowH = 0;
    for (const v of row) {
      const h = vnetHeight(t, v);
      L.vnets.set(v.id, { x, y, w: VW, h });
      let sy = y + HEAD;
      for (const s of groups(t, v, devs)) {
        const sh = subnetHeight(t, s.id);
        L.subnets.set(s.id, { x: x + PAD, y: sy, w: VW - 2 * PAD, h: sh });
        devs.filter((m) => m.subnetId === s.id).forEach((m, i) => {
          L.vms.set(m.id, { x: x + PAD + 10, y: sy + SUB_HEAD + i * VM_H, w: VW - 2 * PAD - 20, h: VM_H - 8 });
          L.vnetOf.set(m.id, v.id);
        });
        sy += sh + 10;
      }
      rowH = Math.max(rowH, h);
      x += VW + GAP_X;
    }
    y += rowH + GAP_Y;
  }
  const arcs = t.peerings.some((p) => { const a = L.vnets.get(p.localVnetId), b = L.vnets.get(p.remoteVnetId); return a && b && peeringSides(a, b).arc; });
  L.height = Math.max(60, y - GAP_Y + TOP + (arcs ? ARC : 0)); // never negative: an empty network still gets a valid viewBox
  return L;
}

// ---------------------------------------------------------------------------------------------
// Geometry helpers

const cubicAt = (p0: Pt, c1: Pt, c2: Pt, p1: Pt, s: number): Pt => {
  const u = 1 - s;
  return {
    x: u * u * u * p0.x + 3 * u * u * s * c1.x + 3 * u * s * s * c2.x + s * s * s * p1.x,
    y: u * u * u * p0.y + 3 * u * u * s * c1.y + 3 * u * s * s * c2.y + s * s * s * p1.y,
  };
};
const f = (n: number) => Math.round(n * 10) / 10;

type Side = "top" | "bottom" | "left" | "right";
interface Edge { id: string; a: string; b: string; sideA: Side; sideB: Side; arc: boolean }
interface Curve { p0: Pt; c1: Pt; c2: Pt; p1: Pt; d: string; mid: Pt }

/** Which sides of two VNet boxes a peering joins: across rows top/bottom, within a row left/right or an arc underneath. */
function peeringSides(a: Box, b: Box): { sideA: Side; sideB: Side; arc: boolean } {
  if (Math.abs(a.y - b.y) < 1) {
    const adjacent = Math.abs(a.x - b.x) <= VW + GAP_X + 1;
    if (!adjacent) return { sideA: "bottom", sideB: "bottom", arc: true };
    return a.x < b.x ? { sideA: "right", sideB: "left", arc: false } : { sideA: "left", sideB: "right", arc: false };
  }
  return a.y < b.y ? { sideA: "bottom", sideB: "top", arc: false } : { sideA: "top", sideB: "bottom", arc: false };
}

/** Spread the peerings that leave the same side of a VNet evenly along it, ordered by where they go. */
function peeringCurves(edges: Edge[], boxes: Map<string, Box>): Map<string, Curve> {
  const ports = new Map<string, Pt>(); // `${edgeId}:${vnetId}`
  const groups = new Map<string, { edge: Edge; self: string; other: string; side: Side }[]>();
  for (const e of edges) {
    for (const [self, other, side] of [[e.a, e.b, e.sideA], [e.b, e.a, e.sideB]] as const) {
      const k = `${self}:${side}`;
      groups.set(k, [...(groups.get(k) ?? []), { edge: e, self, other, side }]);
    }
  }
  for (const list of groups.values()) {
    const { self, side } = list[0];
    const b = boxes.get(self)!;
    const horizontal = side === "top" || side === "bottom";
    const key = (o: string) => { const ob = boxes.get(o)!; return horizontal ? ob.x + ob.w / 2 : ob.y + ob.h / 2; };
    list.sort((p, q) => key(p.other) - key(q.other));
    list.forEach((item, i) => {
      const t = (i + 1) / (list.length + 1);
      const along = horizontal ? b.x + 40 + (b.w - 80) * t : b.y + HEAD / 2 + (i - (list.length - 1) / 2) * 18;
      const pt = side === "top" ? { x: along, y: b.y } : side === "bottom" ? { x: along, y: b.y + b.h } : side === "left" ? { x: b.x, y: along } : { x: b.x + b.w, y: along };
      ports.set(`${item.edge.id}:${self}`, pt);
    });
  }
  const out = new Map<string, Curve>();
  for (const e of edges) {
    const p0 = ports.get(`${e.id}:${e.a}`)!;
    const p1 = ports.get(`${e.id}:${e.b}`)!;
    const dir = (s: Side): Pt => (s === "top" ? { x: 0, y: -1 } : s === "bottom" ? { x: 0, y: 1 } : s === "left" ? { x: -1, y: 0 } : { x: 1, y: 0 });
    const da = dir(e.sideA), db = dir(e.sideB);
    const k = e.arc ? ARC * 1.1 : Math.max(30, (Math.abs(p1.y - p0.y) + Math.abs(p1.x - p0.x)) / 2.6);
    const c1 = { x: p0.x + da.x * k, y: p0.y + da.y * k };
    const c2 = { x: p1.x + db.x * k, y: p1.y + db.y * k };
    out.set(e.id, { p0, c1, c2, p1, d: `M${f(p0.x)} ${f(p0.y)} C${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(p1.x)} ${f(p1.y)}`, mid: cubicAt(p0, c1, c2, p1, 0.5) });
  }
  return out;
}

/** A polyline with rounded corners (radius r), as path commands continuing from the first point. */
function rounded(pts: Pt[], r = 10, move = true): string {
  let d = move ? `M${f(pts[0].x)} ${f(pts[0].y)}` : `L${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    if (!c) { d += ` L${f(b.x)} ${f(b.y)}`; break; }
    const l1 = Math.hypot(b.x - a.x, b.y - a.y) || 1, l2 = Math.hypot(c.x - b.x, c.y - b.y) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const p1 = { x: b.x - ((b.x - a.x) / l1) * rr, y: b.y - ((b.y - a.y) / l1) * rr };
    const p2 = { x: b.x + ((c.x - b.x) / l2) * rr, y: b.y + ((c.y - b.y) / l2) * rr };
    d += ` L${f(p1.x)} ${f(p1.y)} Q${f(b.x)} ${f(b.y)} ${f(p2.x)} ${f(p2.y)}`;
  }
  return d;
}

/**
 * The tested path, drawn like a circuit: from each device it runs out to its VNet's inner margin
 * (the gutter beside the subnets, where there's no text), along it to the VNet's edge, across the
 * gap on a smooth curve, and back in the same way. Hops inside one VNet loop out to the right.
 */
function hopPath(L: Layout, ids: string[]): { d: string; end: Pt; length: number } | null {
  const known = ids.filter((id) => L.vms.has(id));
  if (known.length < 2) return null;
  let d = "";
  let length = 0;
  let end: Pt = { x: 0, y: 0 };
  const GUT = PAD / 2;
  for (let i = 0; i < known.length - 1; i++) {
    const a = L.vms.get(known[i])!, b = L.vms.get(known[i + 1])!;
    const last = i === known.length - 2;
    const va = L.vnets.get(L.vnetOf.get(known[i]) ?? ""), vb = L.vnets.get(L.vnetOf.get(known[i + 1]) ?? "");
    const ya = a.y + a.h / 2, yb = b.y + b.h / 2;
    const tip = last ? 4 : 0; // room for the arrowhead
    if (!va || !vb || va === vb) {
      // Same VNet: a loop out of the right-hand side.
      const x0 = a.x + a.w, x1 = b.x + b.w + tip, bulge = (va ? va.x + va.w : x0) + 22;
      d += ` M${f(x0)} ${f(ya)} C${f(bulge)} ${f(ya)} ${f(bulge)} ${f(yb)} ${f(x1)} ${f(yb)}`;
      length += Math.abs(yb - ya) + 80;
      end = { x: x1, y: yb };
      continue;
    }
    const ca = va.x + va.w / 2, cb = vb.x + vb.w / 2;
    const sameRow = Math.abs(va.y - vb.y) < 1;
    const adjacent = sameRow && Math.abs(va.x - vb.x) <= VW + GAP_X + 1;
    if (adjacent) {
      // Side by side: straight out of the facing sides, curve across the gap.
      const dir = cb > ca ? 1 : -1;
      const x0 = dir > 0 ? a.x + a.w : a.x, x1 = (dir > 0 ? b.x : b.x + b.w) - dir * tip;
      const ea = dir > 0 ? va.x + va.w : va.x, eb = dir > 0 ? vb.x : vb.x + vb.w;
      const k = Math.abs(eb - ea) / 2;
      d += ` M${f(x0)} ${f(ya)} L${f(ea)} ${f(ya)} C${f(ea + dir * k)} ${f(ya)} ${f(eb - dir * k)} ${f(yb)} ${f(eb)} ${f(yb)} L${f(x1)} ${f(yb)}`;
      length += Math.abs(x1 - x0) + Math.abs(yb - ya);
      end = { x: x1, y: yb };
      continue;
    }
    // Different rows (or an arc under the row): through the gutters and the top/bottom edges.
    const down = sameRow ? true : vb.y > va.y;
    const sideA = Math.abs(cb - ca) < 1 ? 1 : cb > ca ? 1 : -1; // gutter of A that faces B
    const sideB = Math.abs(cb - ca) < 1 ? 1 : -sideA;
    const gA = sideA > 0 ? va.x + va.w - GUT : va.x + GUT;
    const gB = sideB > 0 ? vb.x + vb.w - GUT : vb.x + GUT;
    const exitY = down ? va.y + va.h : va.y;
    const entryY = sameRow ? vb.y + vb.h : down ? vb.y : vb.y + vb.h;
    const x0 = sideA > 0 ? a.x + a.w : a.x;
    const x1 = (sideB > 0 ? b.x + b.w : b.x) + sideB * tip;
    const k = sameRow ? ARC : Math.max(28, Math.abs(entryY - exitY) / 2);
    const vk = down ? k : -k;
    d += " " + rounded([{ x: x0, y: ya }, { x: gA, y: ya }, { x: gA, y: exitY }], 9);
    d += ` C${f(gA)} ${f(exitY + vk)} ${f(gB)} ${f(entryY + (sameRow ? vk : -vk))} ${f(gB)} ${f(entryY)}`;
    d += " " + rounded([{ x: gB, y: entryY }, { x: gB, y: yb }, { x: x1, y: yb }], 9, false);
    length += Math.abs(gA - x0) + Math.abs(exitY - ya) + Math.hypot(gB - gA, entryY - exitY) + Math.abs(yb - entryY) + Math.abs(x1 - gB);
    end = { x: x1, y: yb };
  }
  return { d: d.trim(), end, length };
}

// ---------------------------------------------------------------------------------------------

const ZOOMS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

/** Zoom out / fit / zoom in for the map. Steps are multiples of the map's natural size. */
function ZoomBar({ zoom, setZoom, fitScale }: { zoom: number | "fit"; setZoom: (z: number | "fit") => void; fitScale: number }) {
  // From "fit", the steps go from the scale the map is drawn at now.
  const cur = zoom === "fit" ? fitScale : zoom;
  const out = [...ZOOMS].reverse().find((z) => z < cur - 0.01);
  const inn = ZOOMS.find((z) => z > cur + 0.01);
  return (
    <div className="topo-zoom" role="group" aria-label="Map zoom">
      <button type="button" className="cmd" aria-label="Zoom out" title="Zoom out" disabled={out === undefined} onClick={() => out !== undefined && setZoom(out)}>−</button>
      <button type="button" className="cmd" aria-pressed={zoom === "fit"} title="Fit the whole map to the panel" onClick={() => setZoom("fit")}>Fit</button>
      <button type="button" className="cmd" aria-label="Zoom in" title="Zoom in" disabled={inn === undefined} onClick={() => inn !== undefined && setZoom(inn)}>+</button>
      <span className="hint-inline" aria-live="polite">{zoom === "fit" ? `Fit (${Math.round(fitScale * 100)}%)` : `${Math.round(zoom * 100)}%`}</span>
    </div>
  );
}

export function TopologyMap({ compact = false }: { compact?: boolean }) {
  const { topology: full, lastTest, canSee } = useStore();
  const reduced = useReducedMotion();
  // Zoom: "fit" scales the whole map to the panel's width (nothing is ever off to the side); a number
  // draws it at that multiple of its natural size, and the panel scrolls.
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const canvas = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(0);
  useEffect(() => {
    const el = canvas.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setAvail(el.clientWidth));
    ro.observe(el);
    setAvail(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  // Only what the signed-in user can read is drawn, as ARM returns nothing else.
  const t: Topology = {
    ...full,
    vnets: full.vnets.filter((v) => canSee("vnets", v.id)),
    vms: full.vms.filter((v) => canSee("vms", v.id)),
    firewalls: (full.firewalls ?? []).filter((x) => canSee("firewalls", x.id)),
    privateEndpoints: (full.privateEndpoints ?? []).filter((p) => canSee("privateendpoints", p.id)),
    loadBalancers: (full.loadBalancers ?? []).filter((l) => canSee("loadbalancers", l.id)),
    appGateways: (full.appGateways ?? []).filter((g) => canSee("appgateways", g.id)),
  };
  const hidden = full.vnets.length - t.vnets.length + full.vms.length - t.vms.length + (full.firewalls ?? []).length - (t.firewalls ?? []).length + (full.privateEndpoints ?? []).length - (t.privateEndpoints ?? []).length
    + (full.loadBalancers ?? []).length - (t.loadBalancers ?? []).length + (full.appGateways ?? []).length - (t.appGateways ?? []).length;
  const L = layout(t);
  const devs = devices(t);
  const pairs = t.peerings.filter((p) => p.localVnetId < p.remoteVnetId || !t.peerings.some((q) => q.localVnetId === p.remoteVnetId && q.remoteVnetId === p.localVnetId));
  const edges: Edge[] = pairs.flatMap((p) => {
    const a = L.vnets.get(p.localVnetId), b = L.vnets.get(p.remoteVnetId);
    return a && b ? [{ id: p.id, a: p.localVnetId, b: p.remoteVnetId, ...peeringSides(a, b) }] : [];
  });
  const curves = peeringCurves(edges, L.vnets);
  const peers = pairs.flatMap((p) => {
    const c = curves.get(p.id);
    if (!c) return [];
    const connected = peeringState(t, p.localVnetId, p.remoteVnetId) === "Connected";
    const fwd = t.peerings.filter((q) => (q.localVnetId === p.localVnetId && q.remoteVnetId === p.remoteVnetId) || (q.localVnetId === p.remoteVnetId && q.remoteVnetId === p.localVnetId)).every((q) => q.allowForwardedTraffic);
    const local = t.vnets.find((v) => v.id === p.localVnetId)?.name, remote = t.vnets.find((v) => v.id === p.remoteVnetId)?.name;
    const title = connected ? `${local} ⇄ ${remote}: Connected${fwd ? ", forwarded traffic allowed both ways" : ""}` : `${local} → ${remote}: Initiated (only ${local} has a link, so no traffic flows)`;
    return [{ p, c, connected, fwd, title, lw: connected ? (fwd ? 118 : 70) : 80 }];
  });
  const path = lastTest ? pathIds(t, lastTest) : null;
  const onPath = new Set(path?.ids ?? []);

  return (
    <div className={compact ? "topo compact" : "topo"}>
      {!compact && <ZoomBar zoom={zoom} setZoom={setZoom} fitScale={avail ? avail / L.width : 1} />}
      <div className="topo-canvas" ref={canvas}>
      <svg viewBox={`0 0 ${L.width} ${L.height}`} style={zoom === "fit" ? undefined : { width: L.width * zoom, maxWidth: "none", maxHeight: "none" }} role="group" aria-label="Topology map of the lab's virtual networks, subnets and machines">
        <defs>
          <pattern id="topo-dots" width="22" height="22" patternUnits="userSpaceOnUse"><circle cx="1.5" cy="1.5" r="1.1" className="topo-dot" /></pattern>
          <linearGradient id="topo-vnet-head" x1="0" x2="1"><stop offset="0" className="topo-head-a" /><stop offset="1" className="topo-head-b" /></linearGradient>
          <marker id="arrow-ok" viewBox="0 0 12 12" refX="7" refY="6" markerWidth="7" markerHeight="7" orient="auto" markerUnits="strokeWidth"><path d="M1.5 1.5 L9 6 L1.5 10.5" className="arrow-ok" /></marker>
          <marker id="arrow-bad" viewBox="0 0 12 12" refX="7" refY="6" markerWidth="7" markerHeight="7" orient="auto" markerUnits="strokeWidth"><path d="M1.5 1.5 L9 6 L1.5 10.5" className="arrow-bad" /></marker>
          <marker id="arrow-peer" viewBox="0 0 12 12" refX="8" refY="6" markerWidth="6" markerHeight="6" orient="auto" markerUnits="strokeWidth"><path d="M1.5 1.5 L9 6 L1.5 10.5" className="arrow-peer" /></marker>
        </defs>
        <rect x="0" y="0" width={L.width} height={L.height} fill="url(#topo-dots)" />

        {/* Peerings */}
        {peers.map(({ p, c, connected, title }) => (
          <g key={p.id} className={connected ? "peer" : "peer initiated"}>
            <title>{title}</title>
            <path d={c.d} className="peer-glow" />
            <path d={c.d} className="peer-line" markerEnd={connected ? undefined : "url(#arrow-peer)"} />
            {connected && !reduced && <path d={c.d} className="peer-flow" />}
            <circle cx={c.p0.x} cy={c.p0.y} r="4.5" className="peer-port" />
            <circle cx={c.p1.x} cy={c.p1.y} r="4.5" className="peer-port" />
          </g>
        ))}

        {/* VNets and subnets */}
        {t.vnets.map((v) => {
          const b = L.vnets.get(v.id)!;
          return (
            <g key={v.id} className="vnet">
              <a href={href("vnets", v.id)}>
                <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="14" className="vnet-box" />
                <path d={`M${b.x} ${b.y + HEAD - 8} V${b.y + 14} Q${b.x} ${b.y} ${b.x + 14} ${b.y} H${b.x + b.w - 14} Q${b.x + b.w} ${b.y} ${b.x + b.w} ${b.y + 14} V${b.y + HEAD - 8} Z`} fill="url(#topo-vnet-head)" className="vnet-head" />
                <g transform={`translate(${b.x + 14} ${b.y + 12})`}>
                  <rect width="26" height="26" rx="7" className="vnet-icon" />
                  <path d="M8 9 L4.5 13 L8 17 M18 9 L21.5 13 L18 17" className="vnet-icon-glyph" />
                  <circle cx="11" cy="13" r="1.3" className="vnet-icon-dot" /><circle cx="15" cy="13" r="1.3" className="vnet-icon-dot" />
                </g>
                <text x={b.x + 50} y={b.y + 24} className="vnet-name">{v.name}</text>
                <text x={b.x + 50} y={b.y + 40} className="vnet-space">{v.addressSpaces.join(", ")}</text>
              </a>
              {v.subnets.map((s) => {
                const sb = L.subnets.get(s.id)!;
                const nsg = t.nsgs.find((n) => n.id === s.nsgId);
                const rt = t.routeTables.find((r) => r.id === s.routeTableId);
                return (
                  <g key={s.id}>
                    <a href={href("vnets", v.id, "subnets")}>
                      <rect x={sb.x} y={sb.y} width={sb.w} height={sb.h} rx="10" className="subnet-box" />
                      <text x={sb.x + 12} y={sb.y + 19} className="subnet-name">{s.name} <tspan className="subnet-prefix">{s.prefix}</tspan></text>
                    </a>
                    {nsg && <a href={href("nsgs", nsg.id)}><title>{`NSG ${nsg.name}`}</title><rect x={sb.x + sb.w - 50} y={sb.y + 7} width="42" height="17" rx="8.5" className="chip-nsg" /><text x={sb.x + sb.w - 29} y={sb.y + 19.5} className="chip-text">NSG</text></a>}
                    {rt && <a href={href("routetables", rt.id)}><title>{`Route table ${rt.name}`}</title><rect x={sb.x + sb.w - (nsg ? 98 : 50)} y={sb.y + 7} width="42" height="17" rx="8.5" className="chip-rt" /><text x={sb.x + sb.w - (nsg ? 77 : 29)} y={sb.y + 19.5} className="chip-text">UDR</text></a>}
                    {!devs.some((m) => m.subnetId === s.id) && <text x={sb.x + 12} y={sb.y + SUB_HEAD + 17} className="vm-empty">No machines</text>}
                  </g>
                );
              })}
              {groups(t, v, devs).filter((g) => g.pub).map((g) => {
                const sb = L.subnets.get(g.id)!;
                return (
                  <g key={g.id}>
                    <title>Public IP addresses of load balancers whose backends are in {v.name}. They are not in any subnet.</title>
                    <rect x={sb.x} y={sb.y} width={sb.w} height={sb.h} rx="10" className="subnet-box public" />
                    <text x={sb.x + 12} y={sb.y + 19} className="subnet-name">{g.name} <tspan className="subnet-prefix">{g.prefix}</tspan></text>
                  </g>
                );
              })}
              {!v.subnets.length && !groups(t, v, devs).length && <text x={b.x + 14} y={b.y + HEAD + 18} className="vm-empty">No subnets</text>}
            </g>
          );
        })}

        {/* Devices */}
        {devs.map((m) => {
          const b = L.vms.get(m.id);
          if (!b) return null;
          const state = onPath.has(m.id) ? (lastTest?.trace.ok ? " on-path ok" : " on-path bad") : "";
          // Shorten a long name so it never runs into the address (13px semibold ≈ 7.4px a
          // character, 11.5px mono ≈ 6.9px); the full name stays in the tooltip.
          const nameX = (m.kind === "nva" || m.kind === "agw" || m.kind === "vpn" || m.kind === "er") ? 44 : 38;
          const room = b.w - nameX - 18 - (m.ip ?? "").length * 6.9;
          let name = m.name;
          while (name.length > 4 && name.length * 7.4 > room) name = `${name.slice(0, -2)}…`;
          return (
            <a key={m.id} href={m.to} className={`dev dev-${m.kind}${state}`}>
              <title>{`${KIND[m.kind].label}: ${m.name}${m.ip ? ` (${m.ip})` : ""}${m.note ? `. ${m.note}` : ""}`}</title>
              <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="8" className="vm-box" />
              <rect x={b.x + 6} y={b.y + 6} width={(m.kind === "nva" || m.kind === "agw" || m.kind === "vpn" || m.kind === "er") ? 30 : 24} height={b.h - 12} rx="5" className="dev-badge" />
              <text x={b.x + 6 + ((m.kind === "nva" || m.kind === "agw" || m.kind === "vpn" || m.kind === "er") ? 15 : 12)} y={b.y + b.h / 2 + 3.5} className="dev-badge-text">{KIND[m.kind].badge}</text>
              <text x={b.x + nameX} y={b.y + b.h / 2 + 4.5} className="vm-name">{name}</text>
              <text x={b.x + b.w - 10} y={b.y + b.h / 2 + 4.5} className="vm-ip" textAnchor="end">{m.ip}</text>
              {m.health && <circle cx={b.x + 33} cy={b.y + 9} r="4" className={`dev-health ${m.health}`} />}
            </a>
          );
        })}

        {lastTest && path && <PathOverlay L={L} ids={path.ids} ok={lastTest.trace.ok} reduced={reduced} key={`${lastTest.label}|${lastTest.trace.summary}|${path.ids.join(">")}`} />}
        {/* Peering labels on top, so a tested path passes underneath them */}
        {peers.map(({ p, c, connected, fwd, title, lw }) => (
          <g key={p.id} className={connected ? "peer" : "peer initiated"} transform={`translate(${f(c.mid.x - lw / 2)} ${f(c.mid.y - 11)})`}>
            <title>{title}</title>
            <rect width={lw} height="22" rx="11" className="peer-pill" />
            <text x="12" y="15" className="peer-pill-text">{connected ? "⇄ Peered" : "→ Initiated"}</text>
            {connected && fwd && <><rect x="66" y="4" width="46" height="14" rx="7" className="peer-fwd" /><text x="89" y="14.5" className="peer-fwd-text">fwd</text></>}
          </g>
        ))}
      </svg>
      </div>
      <ul className="topo-legend" aria-label="Legend">
        <li><span className="lg-badge lg-vm">VM</span>Virtual machine</li>
        <li><span className="lg-badge lg-nva">NVA</span>Appliance</li>
        <li><span className="lg-badge lg-fw">FW</span>Firewall</li>
        <li><span className="lg-badge lg-pe">PE</span>Private endpoint</li>
        <li><span className="lg-badge lg-lb">LB</span>Load balancer</li>
        <li><span className="lg-badge lg-agw">AGW</span>Application gateway</li>
        <li><span className="lg-badge lg-vpn">VPN</span>VPN gateway</li>
        {(t.erGateways ?? []).length > 0 && <li><span className="lg-badge lg-er">ER</span>ExpressRoute gateway</li>}
        {(t.routeServers ?? []).length > 0 && <li><span className="lg-badge lg-rs">RS</span>Route Server (dot: green = all BGP peers up)</li>}
        <li><span className="lg-line lg-peer" />Peered</li>
        <li><span className="lg-line lg-init" />Initiated</li>
        <li><span className="lg-line lg-ok" />Path works</li>
        <li><span className="lg-line lg-bad" />Path fails</li>
      </ul>
      {hidden > 0 && <p className="hint">{hidden} resource{hidden === 1 ? " is" : "s are"} hidden: the signed-in user has no read access to {hidden === 1 ? "it" : "them"}.</p>}
      {lastTest && (
        <p className={lastTest.trace.ok ? "path-caption ok" : "path-caption bad"}>
          <span className="path-dot" aria-hidden />Last test, {lastTest.label}: {lastTest.trace.ok ? "reachable" : "failed"}. {lastTest.trace.summary}
        </p>
      )}
      {!compact && <MapAsList t={t} devs={devs} peers={peers.map((x) => x.title)} />}
    </div>
  );
}

/** Devices the last test went through, source first. */
function pathIds(t: Topology, test: LastTest): { ids: string[] } {
  const ids = [test.sourceVmId, ...test.trace.hops];
  // After DNAT the real destination is the translated address.
  const dstIp = test.trace.delivered?.dstIp ?? test.destinationIp;
  const devs = devices(t);
  // Through a load balancer: the packet goes to the frontend first, then to the backend it picked.
  const fe = test.trace.steps.some((s) => s.kind === "loadbalancer") ? devs.find((v) => v.kind === "lb" && v.ip === test.destinationIp) : undefined;
  if (fe && dstIp !== test.destinationIp) ids.push(fe.id);
  // Through an application gateway: client to the gateway, then the gateway's own connection to the backend.
  const gw = test.trace.gateway ? (t.appGateways ?? []).find((g) => g.name === test.trace.gateway!.name) : undefined;
  if (gw) ids.push(`agw:${gw.id}`);
  const dst = devs.find((v) => v.ip === dstIp);
  const reached = test.trace.ok || test.trace.symptom === "refused";
  if (dst && (reached || !ids.includes(dst.id))) ids.push(dst.id);
  return { ids };
}

function PathOverlay({ L, ids, ok, reduced }: { L: Layout; ids: string[]; ok: boolean; reduced: boolean }) {
  const p = hopPath(L, ids);
  if (!p) return null;
  const dur = Math.max(1.6, Math.min(5, p.length / 260));
  return (
    <g className={ok ? "path ok" : "path bad"} aria-hidden>
      <path d={p.d} className="path-glow" />
      <path d={p.d} className="path-line" pathLength={1} markerEnd={ok ? "url(#arrow-ok)" : undefined} />
      {!reduced && <path d={p.d} className="path-flow" />}
      {!reduced && (
        <g className="path-packet">
          <circle r="9" className="packet-halo" />
          <circle r="4.5" className="packet-core" />
          <animateMotion dur={`${dur}s`} begin="0.6s" repeatCount="indefinite" path={p.d} rotate="auto" keyPoints={ok ? "0;1" : "0;1;1"} keyTimes={ok ? "0;1" : "0;0.8;1"} calcMode="linear" />
          {!ok && <animate attributeName="opacity" values="1;1;0" keyTimes="0;0.8;1" dur={`${dur}s`} begin="0.6s" repeatCount="indefinite" />}
        </g>
      )}
      {!ok && (
        <g transform={`translate(${f(p.end.x)} ${f(p.end.y)})`} className="path-x">
          <circle r="10" />
          <path d="M-3.8 -3.8 L3.8 3.8 M3.8 -3.8 L-3.8 3.8" />
        </g>
      )}
    </g>
  );
}

export function TopologyPage() {
  return (
    <Blade crumbs={[{ label: "Topology" }]} title="Topology" type="Live map of this lab: click anything to open it" icon="i-map">
      <p className="hint">
        The map redraws as you change resources. Run a test in <a href={href("troubleshoot")}>Connection troubleshoot</a> or a VM's terminal and its path appears here: green if it works, red where it fails.
      </p>
      <TopologyMap />
    </Blade>
  );
}

/** The map's content as nested lists, for screen readers and anyone who'd rather read than look:
 *  every VNet, its subnets (with NSG and route table), the machines in each, and the peerings. */
function MapAsList({ t, devs, peers }: { t: Topology; devs: ReturnType<typeof devices>; peers: string[] }) {
  return (
    <details className="topo-list">
      <summary>Map as a list</summary>
      <ul>
        {t.vnets.map((v) => (
          <li key={v.id}>
            <a href={href("vnets", v.id)}>{v.name}</a> ({v.addressSpaces.join(", ")})
            {v.subnets.length > 0 ? (
              <ul>
                {v.subnets.map((s) => {
                  const nsg = t.nsgs.find((n) => n.id === s.nsgId);
                  const rt = t.routeTables.find((r) => r.id === s.routeTableId);
                  const here = devs.filter((m) => m.subnetId === s.id);
                  return (
                    <li key={s.id}>
                      Subnet {s.name} ({s.prefix})
                      {nsg && <>, NSG <a href={href("nsgs", nsg.id)}>{nsg.name}</a></>}
                      {rt && <>, route table <a href={href("routetables", rt.id)}>{rt.name}</a></>}
                      {here.length > 0 ? (
                        <ul>{here.map((m) => <li key={m.id}>{KIND[m.kind].label} <a href={m.to}>{m.name}</a>{m.ip ? ` (${m.ip})` : ""}{m.note ? `: ${m.note}` : ""}</li>)}</ul>
                      ) : <>: no machines</>}
                    </li>
                  );
                })}
              </ul>
            ) : <>: no subnets</>}
            {devs.some((m) => m.subnetId === `${PUBLIC}${v.id}`) && (
              <ul><li>Public frontends (not in a subnet)<ul>{devs.filter((m) => m.subnetId === `${PUBLIC}${v.id}`).map((m) => <li key={m.id}>{KIND[m.kind].label} <a href={m.to}>{m.name}</a>{m.ip ? ` (${m.ip})` : ""}</li>)}</ul></li></ul>
            )}
          </li>
        ))}
      </ul>
      <p>{peers.length ? "Peerings:" : "No peerings."}</p>
      {peers.length > 0 && <ul>{peers.map((p) => <li key={p}>{p}</li>)}</ul>}
    </details>
  );
}
