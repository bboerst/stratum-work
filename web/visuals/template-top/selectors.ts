import {
  TEMPLATE_TOP_POSITIONS,
  type FeedTemplateTopSummary,
  type HeightDipPoint,
  type NodeRefPositionSummary,
  type TemplateTopPosition,
} from "@/lib/templateTop";

// Pure data shaping for Template top (/v/template-top): unit-tested in __tests__/, no React or DOM here.

export type SortKey = "divergence" | "sets" | "median" | "coverage" | "name";
export type PositionFocus = "all" | "1" | "3" | "7" | "15";

const POS_INDEX: Record<TemplateTopPosition, 0 | 1 | 2 | 3> = { 1: 0, 3: 1, 7: 2, 15: 3 };

/** Format a fee rate in sat/vB without trailing noise. */
export function fmtRate(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "–";
  if (v === 0) return "0";
  if (v < 1) return v.toFixed(2);
  if (v < 10) return v.toFixed(1);
  return Math.round(v).toLocaleString("en-US");
}

/** Format a 0..1 proportion as a compact percentage. */
export function fmtPct(s: number | null): string {
  if (s === null || !Number.isFinite(s)) return "–";
  if (s <= 0) return "0%";
  if (s < 0.005) return "<1%";
  return `${Math.round(s * 100)}%`;
}

/** Parse a focus string into a concrete position or null (for "all"). */
export function focusPosition(focus: PositionFocus): TemplateTopPosition | null {
  if (focus === "1") return 1;
  if (focus === "3") return 3;
  if (focus === "7") return 7;
  if (focus === "15") return 15;
  return null;
}

/**
 * Combined divergence rate in [0, 1] for one feed (identical rule for every feed):
 * - For a single position: dip (<50% of node mempool) share among compared sets, plus off-mempool pos-1 share when pos === 1.
 * - Across all positions: combined dips across 1/3/7/15 plus pos-1 off-mempool sets over compared sets + sets.
 */
export function feedDivergenceShare(feed: FeedTemplateTopSummary, pos: TemplateTopPosition | null): number {
  if (pos !== null) {
    const st = feed.positions[pos];
    if (pos === 1) {
      const denom = st.compared + feed.pos1_not_in_mempool;
      return denom > 0 ? (st.dip_half + feed.pos1_not_in_mempool) / denom : 0;
    }
    return st.compared > 0 ? st.dip_half / st.compared : 0;
  }
  let dips = 0;
  let compared = 0;
  for (const p of TEMPLATE_TOP_POSITIONS) {
    dips += feed.positions[p].dip_half;
    compared += feed.positions[p].compared;
  }
  const denom = compared + feed.pos1_not_in_mempool;
  return denom > 0 ? (dips + feed.pos1_not_in_mempool) / denom : 0;
}

/** Combined dip (<50% of node mempool) share over compared sets for one feed (ignoring pos-1 off-mempool). */
export function feedDipSummary(feed: FeedTemplateTopSummary, pos: TemplateTopPosition | null): {
  dips: number;
  below: number;
  above: number;
  compared: number;
  dipShare: number | null;
  belowShare: number | null;
} {
  const list = pos !== null ? [pos] : TEMPLATE_TOP_POSITIONS;
  let dips = 0;
  let below = 0;
  let above = 0;
  let compared = 0;
  for (const p of list) {
    const st = feed.positions[p];
    dips += st.dip_half;
    below += st.below_ref;
    above += st.above_ref;
    compared += st.compared;
  }
  return {
    dips,
    below,
    above,
    compared,
    dipShare: compared > 0 ? dips / compared : null,
    belowShare: compared > 0 ? below / compared : null,
  };
}

/** Sort feeds cleanly by the chosen criterion, with deterministic tie-breaking by sets then name. */
export function sortFeeds(
  feeds: readonly FeedTemplateTopSummary[],
  sort: SortKey,
  pos: TemplateTopPosition | null,
): FeedTemplateTopSummary[] {
  const targetPos: TemplateTopPosition = pos ?? 1;
  return [...feeds].sort((a, b) => {
    if (sort === "name") return a.feed.localeCompare(b.feed);
    if (sort === "sets") return b.sets - a.sets || a.feed.localeCompare(b.feed);
    if (sort === "coverage") {
      const ca = pos !== null ? a.positions[pos].coverage : (a.positions[3].coverage + a.positions[7].coverage + a.positions[15].coverage) / 3;
      const cb = pos !== null ? b.positions[pos].coverage : (b.positions[3].coverage + b.positions[7].coverage + b.positions[15].coverage) / 3;
      return cb - ca || b.sets - a.sets || a.feed.localeCompare(b.feed);
    }
    if (sort === "median") {
      const ma = a.positions[targetPos].p50;
      const mb = b.positions[targetPos].p50;
      if (ma === null && mb === null) return b.sets - a.sets || a.feed.localeCompare(b.feed);
      if (ma === null) return 1;
      if (mb === null) return -1;
      return ma - mb || b.sets - a.sets || a.feed.localeCompare(b.feed);
    }
    // "divergence": highest divergence rate first, placing feeds with at least 3 compared sets ahead of tiny samples
    const da = feedDivergenceShare(a, pos);
    const db = feedDivergenceShare(b, pos);
    const smallA = a.sets < 3 ? 1 : 0;
    const smallB = b.sets < 3 ? 1 : 0;
    return smallA - smallB || db - da || b.sets - a.sets || a.feed.localeCompare(b.feed);
  });
}

/**
 * Positive log-scale domain [lo, hi] (sat/vB) for one position across all feeds and the node mempool reference.
 * Zero-fee values are excluded from the domain minimum and drawn as hollow markers at the left edge.
 */
export function positionLogDomain(
  feeds: readonly FeedTemplateTopSummary[],
  nodeRef: NodeRefPositionSummary,
  pos: TemplateTopPosition,
): [number, number] {
  let lo = Infinity;
  let hi = 0;
  const push = (v: number | null) => {
    if (v !== null && Number.isFinite(v) && v > 0) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  };
  push(nodeRef.p25);
  push(nodeRef.p50);
  push(nodeRef.p75);
  for (const f of feeds) {
    const st = f.positions[pos];
    push(st.p25);
    push(st.p50);
    push(st.p75);
  }
  if (!Number.isFinite(lo) || hi <= 0) return [0.5, 50];
  const minVal = Math.max(0.1, lo * 0.7);
  const maxVal = Math.max(minVal * 2, hi * 1.35);
  return [minVal, maxVal];
}

const LOG_TICK_CANDIDATES = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];

/** Clean log-scale ticks inside [lo, hi], filtered so labels stay readable. */
export function logTicks(domain: [number, number], maxTicks = 6): number[] {
  const [lo, hi] = domain;
  const inside = LOG_TICK_CANDIDATES.filter((v) => v >= lo && v <= hi);
  if (inside.length <= maxTicks) return inside;
  const step = Math.ceil(inside.length / maxTicks);
  return inside.filter((_, i) => i % step === 0);
}

export interface HeightGapSpan {
  from: number;
  to: number;
}

export interface HeightDipSeriesPoint {
  h: number;
  t: number;
  refRate: number | null;
  dips: number;
  compared: number;
  dipShare: number | null;
  pos1Missing: number;
  sets: number;
}

/** Shape per-height dip bars and contiguous undecoded height gap spans for a focused position. */
export function heightDipSeries(
  heights: readonly HeightDipPoint[],
  undecoded: readonly number[],
  pos: TemplateTopPosition,
): { points: HeightDipSeriesPoint[]; gaps: HeightGapSpan[] } {
  const idx = POS_INDEX[pos];
  const points: HeightDipSeriesPoint[] = heights.map((pt) => {
    const dips = pt.dips[idx];
    const compared = pt.compared[idx];
    return {
      h: pt.h,
      t: pt.t,
      refRate: pt.ref[idx],
      dips,
      compared,
      dipShare: compared > 0 ? dips / compared : null,
      pos1Missing: pt.pos1_missing,
      sets: pt.sets,
    };
  });
  const sorted = [...new Set(undecoded)].sort((a, b) => a - b);
  const gaps: HeightGapSpan[] = [];
  for (const h of sorted) {
    const last = gaps[gaps.length - 1];
    if (last && last.to === h - 1) last.to = h;
    else gaps.push({ from: h, to: h });
  }
  return { points, gaps };
}

export interface UtcHourDipBin {
  hour: number;         // 0..23 UTC
  heights: number;
  dips: number;
  compared: number;
  dipShare: number | null;
  pos1Missing: number;
  sets: number;
}

/** Aggregate fee-rate dips (<50% of node mempool) into 24 UTC hour-of-day bins (00–23 UTC). */
export function utcHourDipBins(heights: readonly HeightDipPoint[], pos: TemplateTopPosition): UtcHourDipBin[] {
  const idx = POS_INDEX[pos];
  const bins: UtcHourDipBin[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    heights: 0,
    dips: 0,
    compared: 0,
    dipShare: null,
    pos1Missing: 0,
    sets: 0,
  }));
  for (const pt of heights) {
    const hour = new Date(pt.t * 1000).getUTCHours();
    const b = bins[hour];
    b.heights++;
    b.dips += pt.dips[idx];
    b.compared += pt.compared[idx];
    b.pos1Missing += pt.pos1_missing;
    b.sets += pt.sets;
  }
  for (const b of bins) {
    b.dipShare = b.compared > 0 ? b.dips / b.compared : null;
  }
  return bins;
}
