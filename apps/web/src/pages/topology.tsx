import { firewallPrivateIp, peeringState, type Topology, type VNet } from "@packetwalk/engine";
import { href, useStore, type LastTest } from "../store";
import { Blade } from "../ui";

// Layout constants (SVG units).
const VW = 300; // VNet box width
const GAP_X = 70;
const GAP_Y = 90;
const HEAD = 46; // VNet header
const SUB_HEAD = 28;
const VM_H = 34;
const PAD = 12;

interface Box { x: number; y: number; w: number; h: number }

/** Things drawn inside subnets: test VMs and firewalls. */
interface Device { id: string; name: string; subnetId: string; ip?: string; kind: "vm" | "nva" | "fw" | "pe"; to: string }

function devices(t: Topology): Device[] {
  return [
    ...t.vms.map((v) => ({ id: v.id, name: v.name, subnetId: v.subnetId, ip: v.privateIp, kind: v.ipForwarding ? ("nva" as const) : ("vm" as const), to: href("vms", v.id) })),
    ...(t.firewalls ?? []).map((f) => ({ id: f.id, name: f.name, subnetId: f.subnetId, ip: firewallPrivateIp(t, f), kind: "fw" as const, to: href("firewalls", f.id) })),
    ...(t.privateEndpoints ?? []).map((p) => ({ id: p.id, name: p.name, subnetId: p.subnetId, ip: p.privateIp, kind: "pe" as const, to: href("privateendpoints", p.id) })),
  ];
}
interface Layout {
  width: number;
  height: number;
  vnets: Map<string, Box>;
  subnets: Map<string, Box>;
  vms: Map<string, Box>;
}

function subnetHeight(t: Topology, subnetId: string): number {
  const n = Math.max(1, devices(t).filter((v) => v.subnetId === subnetId).length);
  return SUB_HEAD + n * VM_H + 8;
}

function vnetHeight(t: Topology, v: VNet): number {
  return HEAD + v.subnets.reduce((sum, s) => sum + subnetHeight(t, s.id) + 10, 0) + PAD - 10 + (v.subnets.length ? 0 : 30);
}

/** Hub (most peerings) on top, everything else in rows of three underneath. */
export function layout(t: Topology): Layout {
  const degree = (id: string) => t.vnets.filter((o) => o.id !== id && peeringState(t, id, o.id) !== "None").length;
  const sorted = [...t.vnets].sort((a, b) => degree(b.id) - degree(a.id));
  const hub = sorted[0] && degree(sorted[0].id) > 1 ? sorted[0] : undefined;
  const rest = hub ? sorted.slice(1) : sorted;
  const rows: VNet[][] = [];
  if (hub) rows.push([hub]);
  for (let i = 0; i < rest.length; i += 3) rows.push(rest.slice(i, i + 3));
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const width = cols * VW + (cols - 1) * GAP_X + 48;

  const L: Layout = { width, height: 0, vnets: new Map(), subnets: new Map(), vms: new Map() };
  let y = 20;
  for (const row of rows) {
    const rowW = row.length * VW + (row.length - 1) * GAP_X;
    let x = (width - rowW) / 2;
    let rowH = 0;
    for (const v of row) {
      const h = vnetHeight(t, v);
      L.vnets.set(v.id, { x, y, w: VW, h });
      let sy = y + HEAD;
      for (const s of v.subnets) {
        const sh = subnetHeight(t, s.id);
        L.subnets.set(s.id, { x: x + PAD, y: sy, w: VW - 2 * PAD, h: sh });
        devices(t).filter((m) => m.subnetId === s.id).forEach((m, i) => {
          L.vms.set(m.id, { x: x + PAD + 10, y: sy + SUB_HEAD + i * VM_H, w: VW - 2 * PAD - 20, h: VM_H - 6 });
        });
        sy += sh + 10;
      }
      rowH = Math.max(rowH, h);
      x += VW + GAP_X;
    }
    y += rowH + GAP_Y;
  }
  L.height = Math.max(40, y - GAP_Y + 30); // never negative: an empty network still gets a valid viewBox
  return L;
}

const centre = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Connector between two VNet boxes: bottom→top across rows, side→side within a row. */
function connector(a: Box, b: Box): { x1: number; y1: number; x2: number; y2: number } {
  if (Math.abs(a.y - b.y) < 1) {
    const [l, r] = a.x < b.x ? [a, b] : [b, a];
    const yy = Math.min(l.y, r.y) + 22;
    return { x1: l.x + l.w, y1: yy, x2: r.x, y2: yy };
  }
  const [top, bottom] = a.y < b.y ? [a, b] : [b, a];
  return { x1: top.x + top.w / 2, y1: top.y + top.h, x2: bottom.x + bottom.w / 2, y2: bottom.y };
}

export function TopologyMap({ compact = false }: { compact?: boolean }) {
  const { topology: full, lastTest, canSee } = useStore();
  // Only what the signed-in user can read is drawn, as ARM returns nothing else.
  const t: Topology = {
    ...full,
    vnets: full.vnets.filter((v) => canSee("vnets", v.id)),
    vms: full.vms.filter((v) => canSee("vms", v.id)),
    firewalls: (full.firewalls ?? []).filter((f) => canSee("firewalls", f.id)),
    privateEndpoints: (full.privateEndpoints ?? []).filter((p) => canSee("privateendpoints", p.id)),
  };
  const hidden = full.vnets.length - t.vnets.length + full.vms.length - t.vms.length + (full.firewalls ?? []).length - (t.firewalls ?? []).length + (full.privateEndpoints ?? []).length - (t.privateEndpoints ?? []).length;
  const L = layout(t);
  const pairs = t.peerings.filter((p) => p.localVnetId < p.remoteVnetId || !t.peerings.some((q) => q.localVnetId === p.remoteVnetId && q.remoteVnetId === p.localVnetId));

  return (
    <div className={compact ? "topo compact" : "topo"}>
      <svg viewBox={`0 0 ${L.width} ${L.height}`} role="img" aria-label="Topology map of the lab's virtual networks, subnets and machines">
        <defs>
          <marker id="arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" className="path-ok-fill" /></marker>
          <marker id="arrow-bad" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" className="path-bad-fill" /></marker>
        </defs>

        {/* Peerings */}
        {pairs.map((p) => {
          const a = L.vnets.get(p.localVnetId);
          const b = L.vnets.get(p.remoteVnetId);
          if (!a || !b) return null;
          const c = connector(a, b);
          const state = peeringState(t, p.localVnetId, p.remoteVnetId);
          const fwd = t.peerings.filter((q) => (q.localVnetId === p.localVnetId && q.remoteVnetId === p.remoteVnetId) || (q.localVnetId === p.remoteVnetId && q.remoteVnetId === p.localVnetId)).every((q) => q.allowForwardedTraffic);
          const mx = (c.x1 + c.x2) / 2;
          const my = (c.y1 + c.y2) / 2;
          return (
            <g key={p.id} className={state === "Connected" ? "peer" : "peer initiated"}>
              <line x1={c.x1} y1={c.y1} x2={c.x2} y2={c.y2} />
              <text x={mx + 8} y={my - 4} className="peer-label">{state === "Connected" ? "peering" : "peering: initiated"}</text>
              {fwd && <text x={mx + 8} y={my + 12} className="peer-label">forwarded traffic allowed</text>}
            </g>
          );
        })}

        {/* VNets, subnets, VMs */}
        {t.vnets.map((v) => {
          const b = L.vnets.get(v.id)!;
          return (
            <g key={v.id}>
              <a href={href("vnets", v.id)}>
                <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="8" className="vnet-box" />
                <text x={b.x + 14} y={b.y + 21} className="vnet-name">{v.name}</text>
                <text x={b.x + 14} y={b.y + 37} className="vnet-space">{v.addressSpaces.join(", ")}</text>
              </a>
              {v.subnets.map((s) => {
                const sb = L.subnets.get(s.id)!;
                const nsg = t.nsgs.find((n) => n.id === s.nsgId);
                const rt = t.routeTables.find((r) => r.id === s.routeTableId);
                return (
                  <g key={s.id}>
                    <a href={href("vnets", v.id, "subnets")}>
                      <rect x={sb.x} y={sb.y} width={sb.w} height={sb.h} rx="6" className="subnet-box" />
                      <text x={sb.x + 10} y={sb.y + 18} className="subnet-name">{s.name} <tspan className="subnet-prefix">{s.prefix}</tspan></text>
                    </a>
                    {nsg && <a href={href("nsgs", nsg.id)}><rect x={sb.x + sb.w - 52} y={sb.y + 6} width="44" height="16" rx="8" className="chip-nsg" /><text x={sb.x + sb.w - 30} y={sb.y + 18} className="chip-text">NSG</text></a>}
                    {rt && <a href={href("routetables", rt.id)}><rect x={sb.x + sb.w - (nsg ? 104 : 52)} y={sb.y + 6} width="44" height="16" rx="8" className="chip-rt" /><text x={sb.x + sb.w - (nsg ? 82 : 30)} y={sb.y + 18} className="chip-text">UDR</text></a>}
                    {!devices(t).some((m) => m.subnetId === s.id) && <text x={sb.x + 12} y={sb.y + SUB_HEAD + 18} className="vm-empty">No machines</text>}
                  </g>
                );
              })}
              {!v.subnets.length && <text x={b.x + 14} y={b.y + HEAD + 18} className="vm-empty">No subnets</text>}
            </g>
          );
        })}
        {devices(t).map((m) => {
          const b = L.vms.get(m.id);
          if (!b) return null;
          const tag = m.kind === "nva" ? "NVA · " : m.kind === "fw" ? "Firewall · " : m.kind === "pe" ? "Endpoint · " : "";
          return (
            <a key={m.id} href={m.to}>
              <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="5" className={m.kind === "vm" ? "vm-box" : `vm-box ${m.kind}`} />
              <text x={b.x + 10} y={b.y + 18} className="vm-name">{m.name}</text>
              <text x={b.x + b.w - 10} y={b.y + 18} className="vm-ip" textAnchor="end">{tag}{m.ip}</text>
            </a>
          );
        })}

        {lastTest && <PathOverlay t={t} L={L} test={lastTest} />}
      </svg>
      {hidden > 0 && <p className="hint">{hidden} resource{hidden === 1 ? " is" : "s are"} hidden: the signed-in user has no read access to {hidden === 1 ? "it" : "them"}.</p>}
      {lastTest && (
        <p className={lastTest.trace.ok ? "path-caption ok" : "path-caption bad"}>
          Last test, {lastTest.label}: {lastTest.trace.ok ? "reachable" : "failed"}. {lastTest.trace.summary}
        </p>
      )}
    </div>
  );
}

function PathOverlay({ t, L, test }: { t: Topology; L: Layout; test: LastTest }) {
  const ids = [test.sourceVmId, ...test.trace.hops];
  // After DNAT the real destination is the translated address.
  const dstIp = test.trace.delivered?.dstIp ?? test.destinationIp;
  const dst = devices(t).find((v) => v.ip === dstIp);
  const reached = test.trace.ok || test.trace.symptom === "refused";
  if (dst && (reached || !ids.includes(dst.id))) ids.push(dst.id);
  const pts = ids.map((id) => L.vms.get(id)).filter(Boolean).map((b) => centre(b!));
  if (pts.length < 2) return null;
  const ok = test.trace.ok;
  // Stop the line just short of the destination so the arrowhead sits beside it, not over text.
  const last = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  const len = Math.hypot(last.x - prev.x, last.y - prev.y) || 1;
  const tip = { x: last.x - ((last.x - prev.x) / len) * 12, y: last.y - ((last.y - prev.y) / len) * 12 };
  const d = [...pts.slice(0, -1), tip].map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join(" ");
  return (
    <g className={ok ? "path ok" : "path bad"}>
      <path d={d} markerEnd={`url(#${ok ? "arrow-ok" : "arrow-bad"})`} />
      {pts.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r="4" />)}
    </g>
  );
}

export function TopologyPage() {
  return (
    <Blade crumbs={[{ label: "Topology" }]} title="Topology" type="Live map of this lab: click anything to open it" icon="i-map">
      <p className="hint">
        The map redraws as you change resources. Run a test in <a href={href("troubleshoot")}>Connection troubleshoot</a> and its path appears here: green if it works, red where it fails.
      </p>
      <TopologyMap />
    </Blade>
  );
}
