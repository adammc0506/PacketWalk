// Where the last test's line runs on the network map: through the gaps between the zones' columns, where there's no text. Plain geometry, without React.

interface Pt { x: number; y: number }

/** What a path can start, pass or end at. */
export type Spot =
  /** In a zone's column (0 to 2): an instance or a NAT gateway. `strip` is the height of the free line under its VPC's name. */
  | { in: "column"; vpcId: string; column: number; strip: number; left: number; right: number; y: number }
  /** On the right, above the columns: an internet gateway, or the internet itself (without a VPC). */
  | { in: "corner"; vpcId?: string; strip?: number; x: number; right: number; bottom: number; y: number };

/** The middle of the gap left of column `n`. The last one, 3, is right of column 2. */
export type Gap = (n: number) => number;

/** The points between two spots: out of the first one's side, and into the second one's. */
function between(a: Spot, b: Spot, gap: Gap, margin: number): Pt[] {
  if (a.in === "corner" && b.in === "corner") return [{ x: a.right, y: a.y }, { x: margin, y: a.y }, { x: margin, y: b.y }, { x: b.right, y: b.y }];
  if (a.in === "corner") return between(b, a, gap, margin).reverse();
  if (b.in === "corner") {
    // Under the VPC's name to the gateway, whichever side is nearer.
    const right = b.x > gap(a.column);
    const x = gap(a.column + (right ? 1 : 0));
    return [{ x: right ? a.right : a.left, y: a.y }, { x, y: a.y }, { x, y: a.strip }, { x: b.x, y: a.strip }, { x: b.x, y: b.bottom }];
  }
  const forward = b.column >= a.column;
  const x1 = gap(a.column + (forward ? 1 : 0));
  const x2 = gap(b.column + (forward && b.column !== a.column ? 0 : 1));
  const start = { x: forward ? a.right : a.left, y: a.y };
  const end = { x: forward && b.column !== a.column ? b.left : b.right, y: b.y };
  return x1 === x2 ? [start, { x: x1, y: a.y }, { x: x1, y: b.y }, end] : [start, { x: x1, y: a.y }, { x: x1, y: a.strip }, { x: x2, y: a.strip }, { x: x2, y: b.y }, end];
}

/** One line per stretch, and where the last one ends. With a single spot nothing left it: no lines, and the end is its corner. */
export function pathLines(spots: Spot[], gap: Gap, margin: number): { lines: Pt[][]; end: Pt; length: number } | null {
  if (!spots.length) return null;
  const lines = spots.slice(1).map((b, n) => between(spots[n], b, gap, margin));
  const length = lines.flatMap((l) => l.slice(1).map((p, n) => Math.abs(p.x - l[n].x) + Math.abs(p.y - l[n].y))).reduce((x, y) => x + y, 0);
  const only = spots[0];
  const last = lines[lines.length - 1];
  if (last) {
    // Stop just short of the box, so the arrowhead doesn't cover its text.
    const [from, to] = last.slice(-2);
    last[last.length - 1] = { x: to.x + 5 * Math.sign(from.x - to.x), y: to.y + 5 * Math.sign(from.y - to.y) };
  }
  return { lines, length, end: last ? last[last.length - 1] : { x: only.right, y: only.y } };
}
