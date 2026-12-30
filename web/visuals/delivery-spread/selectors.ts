import type {
  DeliverySpreadPoint,
  DeliverySpreadResponse,
  ModeSpreadSummary,
  PairSpreadSummary,
  PoolDeliverySpread,
  ScopeSpreadStats,
} from "@/lib/deliverySpread";

// Pure data shaping for Delivery spread: unit-tested in __tests__/, no React or DOM here.

export type SpreadScope = "all" | "same_site" | "cross_site";
export type SpreadTiming = "raw" | "adj";
export type SpreadSort = "spread" | "consistency" | "name";

/** Lower bound of the log ms axis so sub-millisecond spreads plot cleanly without hitting log(0). */
export const MIN_AXIS_MS = 0.5;

export interface ShapedDot {
  height: number;
  value: number;
  plotted: number;
  clipped: -1 | 0 | 1;
  sameTemplate: boolean;
  leader: string | null;
  point: DeliverySpreadPoint;
}

export interface ShapedPoolRow {
  pool: string;
  source: PoolDeliverySpread;
  mode: ModeSpreadSummary;
  scoped: ScopeSpreadStats;
  medianMs: number | null;
  p25Ms: number | null;
  p75Ms: number | null;
  samples: number;
  sameTemplateHeights: number;
  topConn: string | null;
  topFirstShare: number | null;
  topClearShare: number | null;
  withinClockShare: number | null;
  dots: ShapedDot[];
}

export interface ShapedDeliverySpread {
  rows: ShapedPoolRow[];
  /** Pools that had no pairs for the selected scope (e.g. single-site pool under cross_site). */
  unscopedCount: number;
  domain: [number, number];
  ticks: number[];
}

export function fmtMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a < 0.05) return "0 ms";
  if (a < 10) return `${v.toFixed(1)} ms`;
  if (a < 1000) return `${Math.round(v)} ms`;
  return `${(v / 1000).toFixed(2)} s`;
}

export function fmtSignedMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "–";
  if (Math.abs(v) < 0.05) return "±0 ms";
  const sign = v > 0 ? "+" : "−";
  const a = Math.abs(v);
  if (a < 10) return `${sign}${a.toFixed(1)} ms`;
  if (a < 1000) return `${sign}${Math.round(a)} ms`;
  return `${sign}${(a / 1000).toFixed(2)} s`;
}

export function fmtPct(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "–";
  if (v === 0) return "0%";
  const pct = v * 100;
  if (pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

export function pointValue(pt: DeliverySpreadPoint, scope: SpreadScope, timing: SpreadTiming): number | null {
  if (scope === "all") return timing === "raw" ? pt.r : pt.a;
  if (scope === "same_site") return timing === "raw" ? pt.sr : pt.sa;
  return timing === "raw" ? pt.cr : pt.ca;
}

export function pointSameTemplate(pt: DeliverySpreadPoint, scope: SpreadScope): boolean {
  if (scope === "same_site") return pt.seq ?? pt.eq;
  if (scope === "cross_site") return pt.ceq ?? pt.eq;
  return pt.eq;
}

export function pointLeader(pt: DeliverySpreadPoint, scope: SpreadScope, timing: SpreadTiming): string | null {
  if (scope === "same_site") return timing === "raw" ? pt.slr : pt.sla;
  if (scope === "cross_site") return timing === "raw" ? pt.clr : pt.cla;
  return timing === "raw" ? pt.lr : pt.la;
}

export function scopeStats(mode: ModeSpreadSummary, scope: SpreadScope): ScopeSpreadStats {
  if (scope === "same_site") return mode.same_site;
  if (scope === "cross_site") return mode.cross_site;
  return mode.all;
}

/** Log-scale domain covering at least `[0.5, 200]` ms and expanding cleanly to include the 95th percentile + medians. */
export function spreadLogDomain(values: readonly number[], clockBoundMs: number): [number, number] {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (positive.length === 0) return [MIN_AXIS_MS, Math.max(200, clockBoundMs * 10)];
  const p95 = positive[Math.min(positive.length - 1, Math.floor(positive.length * 0.95))];
  const rawMax = Math.max(200, clockBoundMs * 10, p95 * 1.35);
  const steps = [200, 500, 1000, 2000, 5000, 10000, 30000];
  const hi = steps.find((s) => s >= rawMax) ?? Math.ceil(rawMax / 1000) * 1000;
  return [MIN_AXIS_MS, hi];
}

export function spreadLogTicks(domain: [number, number], narrow: boolean): number[] {
  const candidates = narrow
    ? [1, 15, 100, 1000, 10000]
    : [1, 5, 15, 50, 200, 500, 1000, 2000, 5000, 10000, 30000];
  return candidates.filter((t) => t >= domain[0] && t <= domain[1]);
}

/** Concise right-column label describing whether one connection consistently leads beyond the clock bound. */
export function consistencyLabel(
  row: Pick<ShapedPoolRow, "medianMs" | "topConn" | "topFirstShare" | "topClearShare">,
  clockBoundMs: number,
): string {
  if (row.medianMs === null) return "–";
  if (row.medianMs <= clockBoundMs) return `≤${clockBoundMs} ms`;
  if (row.topConn && row.topFirstShare !== null) {
    if (row.topClearShare !== null && row.topClearShare >= 0.75) {
      return `${row.topConn} ${Math.round(row.topFirstShare * 100)}%`;
    }
    return `mixed (${row.topConn} ${Math.round(row.topFirstShare * 100)}%)`;
  }
  return "–";
}

export function shapeDeliverySpread(
  data: DeliverySpreadResponse,
  scope: SpreadScope,
  timing: SpreadTiming,
  sort: SpreadSort,
  narrow = false,
): ShapedDeliverySpread {
  const prelim: Omit<ShapedPoolRow, "dots">[] = [];
  const rawValues: number[] = [];
  let unscopedCount = 0;

  for (const p of data.pools) {
    const mode = timing === "raw" ? p.raw : p.adj;
    const sc = scopeStats(mode, scope);
    if (sc.heights_compared === 0 || sc.spread_median_ms === null) {
      unscopedCount++;
      continue;
    }
    rawValues.push(sc.spread_median_ms);
    if (sc.spread_p75_ms !== null) rawValues.push(sc.spread_p75_ms);
    for (const pt of p.points) {
      const v = pointValue(pt, scope, timing);
      if (v !== null) rawValues.push(v);
    }
    prelim.push({
      pool: p.pool,
      source: p,
      mode,
      scoped: sc,
      medianMs: sc.spread_median_ms,
      p25Ms: sc.spread_p25_ms,
      p75Ms: sc.spread_p75_ms,
      samples: sc.heights_compared,
      sameTemplateHeights: sc.same_template_heights,
      topConn: sc.top_conn,
      topFirstShare: sc.top_conn_first_share,
      topClearShare: sc.top_conn_clear_share,
      withinClockShare: sc.within_clock_share,
    });
  }

  const domain = spreadLogDomain(rawValues, data.clock_bound_ms);
  const ticks = spreadLogTicks(domain, narrow);

  const rows: ShapedPoolRow[] = prelim.map((r) => {
    const dots: ShapedDot[] = [];
    for (const pt of r.source.points) {
      const v = pointValue(pt, scope, timing);
      if (v === null) continue;
      let clipped: -1 | 0 | 1 = 0;
      let plotted = v;
      if (v < domain[0]) {
        plotted = domain[0];
        clipped = -1;
      } else if (v > domain[1]) {
        plotted = domain[1];
        clipped = 1;
      }
      dots.push({
        height: pt.h,
        value: v,
        plotted,
        clipped,
        sameTemplate: pointSameTemplate(pt, scope),
        leader: pointLeader(pt, scope, timing),
        point: pt,
      });
    }
    return { ...r, dots };
  });

  const byName = (a: ShapedPoolRow, b: ShapedPoolRow) => a.pool.localeCompare(b.pool);
  if (sort === "name") {
    rows.sort(byName);
  } else if (sort === "consistency") {
    rows.sort(
      (a, b) =>
        (b.topClearShare ?? -1) - (a.topClearShare ?? -1) ||
        (b.topFirstShare ?? -1) - (a.topFirstShare ?? -1) ||
        (b.medianMs ?? -1) - (a.medianMs ?? -1) ||
        byName(a, b),
    );
  } else {
    rows.sort((a, b) => (b.medianMs ?? -1) - (a.medianMs ?? -1) || byName(a, b));
  }

  return { rows, unscopedCount, domain, ticks };
}

/** Symmetric signed domain (ms) for a pool's pairwise signed gap strip in the detail panel. */
export function pairSignedDomain(pairs: readonly PairSpreadSummary[], timing: SpreadTiming, clockBoundMs: number): [number, number] {
  let maxAbs = clockBoundMs * 2;
  for (const p of pairs) {
    const vals =
      timing === "raw"
        ? [p.raw_median_signed_ms, p.raw_p10_signed_ms, p.raw_p90_signed_ms]
        : [p.adj_median_signed_ms, p.adj_p10_signed_ms, p.adj_p90_signed_ms];
    for (const v of vals) {
      if (v !== null && Number.isFinite(v)) maxAbs = Math.max(maxAbs, Math.abs(v));
    }
  }
  const bound = Math.min(2_000, Math.ceil((maxAbs * 1.15) / 10) * 10);
  return [-bound, bound];
}
