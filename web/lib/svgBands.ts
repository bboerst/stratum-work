// Drawing many rectangles of one fill as one SVG path, and finding what is under the pointer (#478). A stacked chart
// drawn as one <rect> (and one <title>) per segment costs thousands of DOM nodes on Home; one <path> per fill draws
// the same pixels, and one pointer handler on the chart finds the column or step for its hover.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const n = (v: number) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

/**
 * One path's `d` for the boxes, in order. Empty boxes (no width or height) are skipped, and a box that continues the
 * one before it (same y and height, starting where it ends or inside it) extends that one instead of adding another.
 */
export function boxesPath(boxes: readonly Box[]): string {
  const merged: Box[] = [];
  for (const b of boxes) {
    if (!(b.w > 0) || !(b.h > 0)) continue;
    const p = merged[merged.length - 1];
    if (p && p.y === b.y && p.h === b.h && b.x >= p.x && b.x <= p.x + p.w + 1e-9) {
      p.w = Math.max(p.x + p.w, b.x + b.w) - p.x;
      continue;
    }
    merged.push({ ...b });
  }
  return merged.map(b => `M${n(b.x)} ${n(b.y)}h${n(b.w)}v${n(b.h)}h${n(-b.w)}z`).join("");
}

/** Boxes grouped by a key (their fill), each group one path's `d`, in the order the keys first appear. */
export function pathsByKey<K>(items: Iterable<{ key: K; box: Box }>): Map<K, string> {
  const groups = new Map<K, Box[]>();
  for (const { key, box } of items) {
    const g = groups.get(key);
    if (g) g.push(box);
    else groups.set(key, [box]);
  }
  return new Map([...groups].map(([k, bs]) => [k, boxesPath(bs)]));
}

/** The last index whose start is at or before x, in ascending starts; -1 before the first. */
export function indexAt(starts: readonly number[], x: number): number {
  let lo = 0, hi = starts.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= x) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
}

/**
 * The column under x in a row of `count` equal columns `width` wide, `gap` apart, the first starting at `left`. With
 * `inGaps`, half of each gap belongs to the column beside it (a click target); without, a gap is no column (-1).
 */
export function columnAt(x: number, left: number, width: number, gap: number, count: number, inGaps = false): number {
  const pitch = width + gap;
  if (!(pitch > 0) || count <= 0) return -1;
  if (inGaps) {
    const i = Math.floor((x - left + gap / 2) / pitch);
    return i >= 0 && i < count ? i : -1;
  }
  const i = Math.floor((x - left) / pitch);
  if (i < 0 || i >= count) return -1;
  return x - (left + i * pitch) <= width ? i : -1;
}
