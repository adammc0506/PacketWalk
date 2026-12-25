// The last connection test, drawn on either cloud's map.
export interface Pt { x: number; y: number }
const f = (n: number) => Math.round(n * 10) / 10;

/** A polyline with rounded corners (radius r), as path commands continuing from the first point. */
export function rounded(pts: Pt[], r = 10, move = true): string {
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

/** The arrowheads `TestedPath` uses. For the map's <defs>. */
export const PathArrows = () => (
  <>
    <marker id="arrow-ok" viewBox="0 0 12 12" refX="7" refY="6" markerWidth="7" markerHeight="7" orient="auto" markerUnits="strokeWidth"><path d="M1.5 1.5 L9 6 L1.5 10.5" className="arrow-ok" /></marker>
    <marker id="arrow-bad" viewBox="0 0 12 12" refX="7" refY="6" markerWidth="7" markerHeight="7" orient="auto" markerUnits="strokeWidth"><path d="M1.5 1.5 L9 6 L1.5 10.5" className="arrow-bad" /></marker>
  </>
);

/** The line with a packet moving along it, and a cross at its end when the test failed. */
export function TestedPath({ path, ok, reduced }: { path: { d: string; end: Pt; length: number }; ok: boolean; reduced: boolean }) {
  const dur = Math.max(1.6, Math.min(5, path.length / 260));
  return (
    <g className={ok ? "path ok" : "path bad"} aria-hidden>
      {path.d && <path d={path.d} className="path-glow" />}
      {path.d && <path d={path.d} className="path-line" pathLength={1} markerEnd={ok ? "url(#arrow-ok)" : undefined} />}
      {!reduced && path.d && <path d={path.d} className="path-flow" />}
      {!reduced && path.d && (
        <g className="path-packet">
          <circle r="9" className="packet-halo" />
          <circle r="4.5" className="packet-core" />
          <animateMotion dur={`${dur}s`} begin="0.6s" repeatCount="indefinite" path={path.d} rotate="auto" keyPoints={ok ? "0;1" : "0;1;1"} keyTimes={ok ? "0;1" : "0;0.8;1"} calcMode="linear" />
          {!ok && <animate attributeName="opacity" values="1;1;0" keyTimes="0;0.8;1" dur={`${dur}s`} begin="0.6s" repeatCount="indefinite" />}
        </g>
      )}
      {!ok && (
        <g transform={`translate(${f(path.end.x)} ${f(path.end.y)})`} className="path-x">
          <circle r="10" />
          <path d="M-3.8 -3.8 L3.8 3.8 M3.8 -3.8 L-3.8 3.8" />
        </g>
      )}
    </g>
  );
}
