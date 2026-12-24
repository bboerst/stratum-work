import { OFF_STATE, type OffRow } from "@/lib/offMempool";

// Pure data shaping for Unseen transactions (/v/off-mempool): unit-tested in __tests__/, no React or DOM here.

export const EPOCH = 2016;

export interface OffPoint {
  height: number;
  pool: string;
  txs: number;
  off: number;
  share: number;   // 0..1
  time_s: number;
}

export interface NoDataSpan {
  from: number;
  to: number;      // inclusive
  state: number;   // OFF_STATE, never measured
}

export interface CoverageCounts {
  total: number;
  measured: number;
  noData: number;
  missed: number;
  unchecked: number;
  afterGap: number;
  coinbaseOnly: number;
}

/** Measured blocks as points, the rest as spans of consecutive heights with the same no-data reason. */
export function offMempoolLayout(rows: OffRow[]): {
  points: OffPoint[];
  noData: NoDataSpan[];
  byHeight: Map<number, OffRow>;
  coverage: CoverageCounts;
} {
  const points: OffPoint[] = [];
  const noData: NoDataSpan[] = [];
  const byHeight = new Map<number, OffRow>();
  const coverage: CoverageCounts = { total: 0, measured: 0, noData: 0, missed: 0, unchecked: 0, afterGap: 0, coinbaseOnly: 0 };

  for (const r of rows) {
    const [height, pool, txs, off, state, time_s] = r;
    byHeight.set(height, r);
    coverage.total++;
    if (state === OFF_STATE.measured && txs !== null && txs > 0 && off !== null) {
      coverage.measured++;
      points.push({ height, pool, txs, off, share: off / txs, time_s });
      continue;
    }
    coverage.noData++;
    if (state === OFF_STATE.missed) coverage.missed++;
    else if (state === OFF_STATE.unchecked) coverage.unchecked++;
    else if (state === OFF_STATE.afterGap) coverage.afterGap++;
    else if (state === OFF_STATE.coinbaseOnly) coverage.coinbaseOnly++;
    const last = noData[noData.length - 1];
    if (last && last.state === state && last.to === height - 1) last.to = height;
    else noData.push({ from: height, to: height, state });
  }
  return { points, noData, byHeight, coverage };
}

/** Epoch boundaries (heights) inside [from, to]. */
export function epochTicks(from: number, to: number): number[] {
  if (from > to) return [];
  const out: number[] = [];
  for (let h = Math.ceil(from / EPOCH) * EPOCH; h <= to; h += EPOCH) out.push(h);
  return out;
}

/** The point nearest to (px, py) within `radius` px; points sorted by height. */
export function nearestPoint(
  points: OffPoint[],
  x: (h: number) => number,
  y: (s: number) => number,
  px: number,
  py: number,
  radius = 8,
): OffPoint | null {
  if (points.length === 0) return null;
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (x(points[m].height) < px - radius) lo = m + 1;
    else hi = m;
  }
  let best: OffPoint | null = null;
  let bestD = radius * radius;
  for (let i = lo; i < points.length && x(points[i].height) <= px + radius; i++) {
    const dx = x(points[i].height) - px;
    const dy = y(points[i].share) - py;
    const d = dx * dx + dy * dy;
    if (d <= bestD) { bestD = d; best = points[i]; }
  }
  return best;
}

export const NO_DATA_LABEL: Record<number, string> = {
  [OFF_STATE.missed]: "not recorded: the recorder or our node was down",
  [OFF_STATE.unchecked]: "not checked: the recorder wasn't synced",
  [OFF_STATE.afterGap]: "just after a gap in our record: transactions sent during it would look unseen",
  [OFF_STATE.coinbaseOnly]: "no transactions besides the coinbase",
};

export interface ProviderRow {
  name: string;
  kind: "producer" | "miner" | "other" | "uncounted";
  pools: string[];
  points: OffPoint[];       // measured blocks
  blocks: number;           // all its blocks in the range, measured or not
  noDataBlocks: number;     // blocks with no data (never counted as 0%)
  /** unseen transactions over all transactions of its measured blocks (null: none measured) */
  pooled: number | null;
}

export const UNCOUNTED = "provider not counted";

/**
 * One row per template provider (the Template providers "All" grouping, from the API): its measured blocks as points
 * and its share over all of them. Most blocks first; "other" groups (not on our feeds, unidentified) and blocks whose
 * provider isn't counted last. Blocks with no data count in `blocks` / `noDataBlocks`, never as 0%.
 */
export function providerRows(
  rows: OffRow[],
  rowProvider: (number | null)[],
  providers: { name: string; kind: "producer" | "miner" | "other"; pools: string[] }[],
): ProviderRow[] {
  const out = new Map<number, ProviderRow>();
  const sums = new Map<number, { off: number; txs: number }>();
  rows.forEach((r, i) => {
    const pi = rowProvider[i] ?? -1;
    if (!out.has(pi)) {
      const p = providers[pi];
      out.set(
        pi,
        p
          ? { name: p.name, kind: p.kind, pools: p.pools, points: [], blocks: 0, noDataBlocks: 0, pooled: null }
          : { name: UNCOUNTED, kind: "uncounted", pools: [], points: [], blocks: 0, noDataBlocks: 0, pooled: null },
      );
      sums.set(pi, { off: 0, txs: 0 });
    }
    const row = out.get(pi)!;
    row.blocks++;
    const [height, pool, txs, off, state, time_s] = r;
    if (state === OFF_STATE.measured && txs !== null && txs > 0 && off !== null) {
      row.points.push({ height, pool, txs, off, share: off / txs, time_s });
      const s = sums.get(pi)!;
      s.off += off;
      s.txs += txs;
    } else {
      row.noDataBlocks++;
    }
  });
  for (const [pi, row] of out) {
    const s = sums.get(pi)!;
    row.pooled = s.txs > 0 ? s.off / s.txs : null;
  }
  const last = (k: ProviderRow["kind"]) => (k === "other" ? 1 : k === "uncounted" ? 2 : 0);
  return [...out.values()].sort((a, b) => last(a.kind) - last(b.kind) || b.blocks - a.blocks || a.name.localeCompare(b.name));
}

/** A stable vertical offset in [-1, 1] for a block's dot within its row (so dots at the same share don't stack). */
export function jitter(height: number): number {
  return (((height * 2654435761) >>> 0) % 1000) / 500 - 1;
}
