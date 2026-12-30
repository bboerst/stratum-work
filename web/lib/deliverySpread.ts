/**
 * Per-connection delivery spread (/api/delivery-spread, /v/delivery-spread; docs/methodology.md, "Delivery spread"):
 *
 * When a new Bitcoin block arrives, each pool sends its miners a new job (`clean_jobs = true`). We collect most pools
 * over more than one direct collector connection (same-site replicas and/or multiple collection sites). This module
 * summarizes how far apart in time a pool's direct connections receive that first new-block template at each height,
 * whether one connection consistently arrives first, and how much of the gap persists within one collection site or
 * after an optional modelled RTT/2 latency adjustment.
 *
 * Pure TypeScript (no Postgres, React, or DOM): unit-tested directly with synthetic rows in
 * `web/lib/__tests__/deliverySpread.test.ts`.
 */

export const DELIVERY_SPREAD_WINDOWS = [24, 72, 144] as const;
export type DeliverySpreadWindow = (typeof DELIVERY_SPREAD_WINDOWS)[number];
export const DEFAULT_DELIVERY_SPREAD_WINDOW: DeliverySpreadWindow = 72;

/**
 * Routine steady-state combined two-machine chrony error bound (ms): median 13.2–14.5 ms, p99 15.3–16.1 ms
 * (docs/methodology.md §Clocks). Differences within ±15 ms across two collector machines sit inside routine clock
 * uncertainty; rare transient clock steps can briefly exceed this bound.
 */
export const CLOCK_BOUND_MS = 15;

/** One direct (timeable, non-VPN) collector connection's earliest Bitcoin-parent template at one height. */
export interface DirectFirstRow {
  height: number;
  source_id: number;
  pool: string;
  site: string;
  replica: string;
  /** 1-based connection rank within the pool (matching SOURCE_RANK_SQL: 'a', 'b', ...). */
  label: string;
  /** Kernel receive time in microseconds since the Unix epoch (observed). */
  received_us: number;
  clean_jobs: boolean;
  /** Half-RTT estimate in ms at that template (null when unavailable). */
  latency_ms: number | null;
  /** True when the first template had no merkle branches (empty template). */
  is_empty: boolean;
  /** Hash of exact-copy key (prev_hash, merkle_branches, version, nbits, ntime); no raw template bytes. */
  tpl_key: string;
  /** True when this exact connection also sent a Bitcoin-parent template at height - 1. */
  prev_active: boolean;
}

/** Per-height immutable record cached on the server. */
export interface HeightDeliveryData {
  height: number;
  /** True once the height's receive window (`w_to`) has closed. */
  final: boolean;
  /** Direct (non-VPN) connection first rows at this height. */
  rows: DirectFirstRow[];
  /** Distinct VPN source IDs per pool seen at this height (counts only; VPN receive times are never read). */
  vpn_sources_by_pool: Record<string, number[]>;
}

export interface ConnTimingStats {
  heights: number;
  /** Median offset after the pool's earliest direct connection at each height (ms, >= 0). */
  median_offset_ms: number | null;
  p90_offset_ms: number | null;
  /** Heights where this connection had the earliest timestamp (strictly earliest or tied earliest). */
  first_count: number;
  /** Heights where this connection beat the runner-up by more than CLOCK_BOUND_MS. */
  clear_first_count: number;
  first_share: number | null;
}

export interface PoolConnectionSummary {
  label: string;
  site: string;
  replica: string;
  heights: number;
  raw: ConnTimingStats;
  adj: ConnTimingStats;
  /** Median full RTT (`2 * latency_ms`) in ms over comparable heights, or null. */
  median_rtt_ms: number | null;
  missing_latency: number;
}

export interface PairSpreadSummary {
  /** Lower-ranked connection label (e.g. 'a'). */
  a: string;
  /** Higher-ranked connection label (e.g. 'b'). */
  b: string;
  same_site: boolean;
  site_a: string;
  site_b: string;
  n_raw: number;
  /** Median signed gap `t(b) - t(a)` in ms (positive = `a` arrived earlier). */
  raw_median_signed_ms: number | null;
  raw_median_abs_ms: number | null;
  raw_p10_signed_ms: number | null;
  raw_p90_signed_ms: number | null;
  raw_a_first: number;
  raw_b_first: number;
  raw_within_clock: number;
  n_adj: number;
  adj_median_signed_ms: number | null;
  adj_median_abs_ms: number | null;
  adj_p10_signed_ms: number | null;
  adj_p90_signed_ms: number | null;
  adj_a_first: number;
  adj_b_first: number;
  adj_within_clock: number;
}

export interface ModeSpreadSummary {
  heights_compared: number;
  heights_missing_latency: number;
  spread_median_ms: number | null;
  spread_p25_ms: number | null;
  spread_p75_ms: number | null;
  spread_p90_ms: number | null;
  same_site_median_ms: number | null;
  same_site_p25_ms: number | null;
  same_site_p75_ms: number | null;
  same_site_n: number;
  cross_site_median_ms: number | null;
  cross_site_p25_ms: number | null;
  cross_site_p75_ms: number | null;
  cross_site_n: number;
  /** Share of compared heights whose overall spread was <= CLOCK_BOUND_MS. */
  within_clock_share: number | null;
  /** Connection label that arrived first most often, or null when none. */
  top_conn: string | null;
  /** Share of compared heights where `top_conn` was earliest (0..1). */
  top_conn_first_share: number | null;
  /** Share of compared heights where `top_conn` beat the runner-up by > CLOCK_BOUND_MS (0..1). */
  top_conn_clear_share: number | null;
}

/** Compact per-height point for one pool's strip plot and hover tooltip. */
export interface DeliverySpreadPoint {
  /** Block height. */
  h: number;
  /** Observed overall spread (max - min, ms). */
  r: number;
  /** Latency-adjusted overall spread (ms), or null if any participating connection lacked `latency_ms`. */
  a: number | null;
  /** Observed median |gap| across same-site pairs at this height (ms), or null if no same-site pair. */
  sr: number | null;
  /** Latency-adjusted median |gap| across same-site pairs at this height (ms), or null. */
  sa: number | null;
  /** Observed median |gap| across cross-site pairs at this height (ms), or null if no cross-site pair. */
  cr: number | null;
  /** Latency-adjusted median |gap| across cross-site pairs at this height (ms), or null. */
  ca: number | null;
  /** True when all participating connections received the exact same template (same copy key). */
  eq: boolean;
  /** Earliest connection label in observed mode (e.g. 'a', or 'a=b' on an exact tie). */
  lr: string;
  /** Earliest connection label in adjusted mode, or null. */
  la: string | null;
}

export interface PoolDeliverySpread {
  pool: string;
  sites: string[];
  connections: PoolConnectionSummary[];
  pairs: PairSpreadSummary[];
  vpn_connections: number;
  comparable_heights: number;
  single_conn_heights: number;
  same_template_heights: number;
  empty_first_heights: number;
  skipped_non_clean: number;
  skipped_unestablished: number;
  raw: ModeSpreadSummary;
  adj: ModeSpreadSummary;
  points: DeliverySpreadPoint[];
}

export interface SingleConnectionFeed {
  pool: string;
  site: string;
  replica: string;
  heights: number;
  vpn_connections: number;
}

export interface DeliverySpreadResponse {
  enabled: true;
  supported: true;
  window: DeliverySpreadWindow;
  tip_height: number | null;
  from_height: number | null;
  to_height: number | null;
  complete: boolean;
  clock_bound_ms: number;
  heights_in_window: number;
  heights_loaded: number;
  vpn_connections_excluded: number;
  pools: PoolDeliverySpread[];
  single_connection_feeds: SingleConnectionFeed[];
  totals: {
    multi_conn_pools: number;
    single_conn_pools: number;
    skipped_non_clean: number;
    skipped_unestablished: number;
    missing_latency_rows: number;
  };
  generated_at: number;
}

/** Linear-interpolated quantile over a numeric array (returns null on empty input). */
export function quantile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = Math.max(0, Math.min(1, p)) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export const median = (values: readonly number[]): number | null => quantile(values, 0.5);

function round1(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10;
}

function round4(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000;
}

/** Split sorted heights into contiguous chunks of at most `maxSpan` heights, newest chunk first. */
export function chunkHeights(heights: readonly number[], maxSpan: number): [number, number][] {
  if (heights.length === 0) return [];
  const sorted = [...new Set(heights)].sort((a, b) => a - b);
  const chunks: [number, number][] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i];
    if (h - start + 1 <= maxSpan) {
      end = h;
    } else {
      chunks.push([start, end]);
      start = h;
      end = h;
    }
  }
  chunks.push([start, end]);
  return chunks.reverse();
}

interface ConnAccum {
  label: string;
  site: string;
  replica: string;
  heights: number;
  rawOffsets: number[];
  rawFirst: number;
  rawClearFirst: number;
  adjOffsets: number[];
  adjFirst: number;
  adjClearFirst: number;
  rtts: number[];
  missingLatency: number;
}

interface PairAccum {
  a: string;
  b: string;
  same_site: boolean;
  site_a: string;
  site_b: string;
  rawSigned: number[];
  rawAbs: number[];
  rawAFirst: number;
  rawBFirst: number;
  rawWithinClock: number;
  adjSigned: number[];
  adjAbs: number[];
  adjAFirst: number;
  adjBFirst: number;
  adjWithinClock: number;
}

interface PoolAccum {
  pool: string;
  conns: Map<string, ConnAccum>;
  pairs: Map<string, PairAccum>;
  vpnSources: Set<number>;
  comparableHeights: number;
  singleConnHeights: number;
  sameTemplateHeights: number;
  emptyFirstHeights: number;
  skippedNonClean: number;
  skippedUnestablished: number;
  rawSpreads: number[];
  rawSameSite: number[];
  rawCrossSite: number[];
  rawWithinClock: number;
  adjSpreads: number[];
  adjSameSite: number[];
  adjCrossSite: number[];
  adjWithinClock: number;
  adjMissingHeights: number;
  points: DeliverySpreadPoint[];
  /** Distinct direct connections observed across all heights (even non-comparable) for single-connection reporting. */
  seenDirect: Map<string, { site: string; replica: string; heights: Set<number> }>;
}

function getOrCreatePool(map: Map<string, PoolAccum>, pool: string): PoolAccum {
  let acc = map.get(pool);
  if (!acc) {
    acc = {
      pool,
      conns: new Map(),
      pairs: new Map(),
      vpnSources: new Set(),
      comparableHeights: 0,
      singleConnHeights: 0,
      sameTemplateHeights: 0,
      emptyFirstHeights: 0,
      skippedNonClean: 0,
      skippedUnestablished: 0,
      rawSpreads: [],
      rawSameSite: [],
      rawCrossSite: [],
      rawWithinClock: 0,
      adjSpreads: [],
      adjSameSite: [],
      adjCrossSite: [],
      adjWithinClock: 0,
      adjMissingHeights: 0,
      points: [],
      seenDirect: new Map(),
    };
    map.set(pool, acc);
  }
  return acc;
}

function getOrCreateConn(acc: PoolAccum, row: DirectFirstRow): ConnAccum {
  let c = acc.conns.get(row.label);
  if (!c) {
    c = {
      label: row.label,
      site: row.site,
      replica: row.replica,
      heights: 0,
      rawOffsets: [],
      rawFirst: 0,
      rawClearFirst: 0,
      adjOffsets: [],
      adjFirst: 0,
      adjClearFirst: 0,
      rtts: [],
      missingLatency: 0,
    };
    acc.conns.set(row.label, c);
  }
  return c;
}

function getOrCreatePair(acc: PoolAccum, a: DirectFirstRow, b: DirectFirstRow): PairAccum {
  const key = `${a.label}|${b.label}`;
  let p = acc.pairs.get(key);
  if (!p) {
    p = {
      a: a.label,
      b: b.label,
      same_site: a.site === b.site,
      site_a: a.site,
      site_b: b.site,
      rawSigned: [],
      rawAbs: [],
      rawAFirst: 0,
      rawBFirst: 0,
      rawWithinClock: 0,
      adjSigned: [],
      adjAbs: [],
      adjAFirst: 0,
      adjBFirst: 0,
      adjWithinClock: 0,
    };
    acc.pairs.set(key, p);
  }
  return p;
}

function labelOrder(a: string, b: string): number {
  return a.length !== b.length ? a.length - b.length : a.localeCompare(b);
}

/**
 * Evaluate one height's participating direct connections for a single timing mode.
 * Returns spread, same-site/cross-site medians, leader label, and updates per-connection/per-pair accumulators.
 */
function evaluateMode(
  acc: PoolAccum,
  rows: DirectFirstRow[],
  times: number[],
  mode: "raw" | "adj",
): { spread: number; sameSiteMed: number | null; crossSiteMed: number | null; leader: string } {
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const spread = Math.max(0, maxT - minT);

  const offsets = times.map((t) => Math.max(0, t - minT));
  const sortedOffsets = [...offsets].sort((a, b) => a - b);
  const secondOffset = sortedOffsets[1] ?? Infinity;

  const winners: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const conn = getOrCreateConn(acc, rows[i]);
    const off = offsets[i];
    const isEarliest = off === 0;
    const isClear = isEarliest && secondOffset > CLOCK_BOUND_MS;
    if (isEarliest) winners.push(rows[i].label);
    if (mode === "raw") {
      conn.rawOffsets.push(off);
      if (isEarliest) conn.rawFirst++;
      if (isClear) conn.rawClearFirst++;
    } else {
      conn.adjOffsets.push(off);
      if (isEarliest) conn.adjFirst++;
      if (isClear) conn.adjClearFirst++;
    }
  }

  const sameAbs: number[] = [];
  const crossAbs: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const pair = getOrCreatePair(acc, rows[i], rows[j]);
      const signed = times[j] - times[i];
      const abs = Math.abs(signed);
      if (pair.same_site) sameAbs.push(abs);
      else crossAbs.push(abs);
      if (mode === "raw") {
        pair.rawSigned.push(signed);
        pair.rawAbs.push(abs);
        if (abs <= CLOCK_BOUND_MS) pair.rawWithinClock++;
        else if (signed > 0) pair.rawAFirst++;
        else pair.rawBFirst++;
      } else {
        pair.adjSigned.push(signed);
        pair.adjAbs.push(abs);
        if (abs <= CLOCK_BOUND_MS) pair.adjWithinClock++;
        else if (signed > 0) pair.adjAFirst++;
        else pair.adjBFirst++;
      }
    }
  }

  if (mode === "raw") {
    acc.rawSpreads.push(spread);
    if (spread <= CLOCK_BOUND_MS) acc.rawWithinClock++;
    if (sameAbs.length > 0) acc.rawSameSite.push(...sameAbs);
    if (crossAbs.length > 0) acc.rawCrossSite.push(...crossAbs);
  } else {
    acc.adjSpreads.push(spread);
    if (spread <= CLOCK_BOUND_MS) acc.adjWithinClock++;
    if (sameAbs.length > 0) acc.adjSameSite.push(...sameAbs);
    if (crossAbs.length > 0) acc.adjCrossSite.push(...crossAbs);
  }

  return {
    spread,
    sameSiteMed: median(sameAbs),
    crossSiteMed: median(crossAbs),
    leader: winners.join("="),
  };
}

function summarizeMode(
  acc: PoolAccum,
  mode: "raw" | "adj",
): ModeSpreadSummary {
  const spreads = mode === "raw" ? acc.rawSpreads : acc.adjSpreads;
  const sameSite = mode === "raw" ? acc.rawSameSite : acc.adjSameSite;
  const crossSite = mode === "raw" ? acc.rawCrossSite : acc.adjCrossSite;
  const withinClock = mode === "raw" ? acc.rawWithinClock : acc.adjWithinClock;
  const n = spreads.length;

  let topConn: string | null = null;
  let topFirst = -1;
  let topClear = 0;
  for (const c of [...acc.conns.values()].sort((a, b) => labelOrder(a.label, b.label))) {
    const fc = mode === "raw" ? c.rawFirst : c.adjFirst;
    const cc = mode === "raw" ? c.rawClearFirst : c.adjClearFirst;
    if (fc > topFirst || (fc === topFirst && cc > topClear)) {
      topFirst = fc;
      topClear = cc;
      topConn = c.label;
    }
  }

  return {
    heights_compared: n,
    heights_missing_latency: mode === "adj" ? acc.adjMissingHeights : 0,
    spread_median_ms: round1(median(spreads)),
    spread_p25_ms: round1(quantile(spreads, 0.25)),
    spread_p75_ms: round1(quantile(spreads, 0.75)),
    spread_p90_ms: round1(quantile(spreads, 0.9)),
    same_site_median_ms: round1(median(sameSite)),
    same_site_p25_ms: round1(quantile(sameSite, 0.25)),
    same_site_p75_ms: round1(quantile(sameSite, 0.75)),
    same_site_n: sameSite.length,
    cross_site_median_ms: round1(median(crossSite)),
    cross_site_p25_ms: round1(quantile(crossSite, 0.25)),
    cross_site_p75_ms: round1(quantile(crossSite, 0.75)),
    cross_site_n: crossSite.length,
    within_clock_share: n > 0 ? round4(withinClock / n) : null,
    top_conn: n > 0 && topFirst > 0 ? topConn : null,
    top_conn_first_share: n > 0 && topFirst > 0 ? round4(topFirst / n) : null,
    top_conn_clear_share: n > 0 && topFirst > 0 ? round4(topClear / n) : null,
  };
}

/**
 * Aggregate per-height direct-connection first-seen records across `[fromHeight, toHeight]`.
 *
 * Filtering rules (all skipped counts are reported explicitly, never dropped silently):
 * - Direct connections only (`timing_source(s.kind)` enforced in SQL; VPN sources are counted in `vpn_connections`
 *   only and never enter timing).
 * - Only connections whose earliest Bitcoin-parent template at height `h` has `clean_jobs = true`.
 * - When a pool already had at least one direct connection active at `h - 1`, connections that were absent at `h - 1`
 *   are flagged as newly connected (`skipped_unestablished`) so mid-height reconnects do not inflate new-block spread.
 *   (When no connection of that pool was active at `h - 1`, e.g., at the start of collection, all clean connections are
 *   kept.)
 */
export function aggregateDeliverySpread(
  heights: readonly HeightDeliveryData[],
  window: DeliverySpreadWindow,
  tipHeight: number | null,
  fromHeight: number | null,
  toHeight: number | null,
  complete: boolean,
): DeliverySpreadResponse {
  const sortedHeights = [...heights].sort((a, b) => a.height - b.height);
  const poolsMap = new Map<string, PoolAccum>();
  const globalVpnSources = new Set<number>();
  let totalSkippedNonClean = 0;
  let totalSkippedUnestablished = 0;
  let totalMissingLatencyRows = 0;

  for (const hd of sortedHeights) {
    // Track VPN coverage counts (never timing)
    for (const [pool, ids] of Object.entries(hd.vpn_sources_by_pool)) {
      const acc = getOrCreatePool(poolsMap, pool);
      for (const id of ids) {
        acc.vpnSources.add(id);
        globalVpnSources.add(id);
      }
    }

    // Group direct rows by pool at this height
    const byPool = new Map<string, DirectFirstRow[]>();
    for (const row of hd.rows) {
      let list = byPool.get(row.pool);
      if (!list) {
        list = [];
        byPool.set(row.pool, list);
      }
      list.push(row);
    }

    for (const [pool, rows] of byPool) {
      const acc = getOrCreatePool(poolsMap, pool);
      for (const r of rows) {
        const key = `${r.site}|${r.replica}`;
        let seen = acc.seenDirect.get(key);
        if (!seen) {
          seen = { site: r.site, replica: r.replica, heights: new Set() };
          acc.seenDirect.set(key, seen);
        }
        seen.heights.add(hd.height);
      }

      // Filter to clean_jobs = true
      const cleanRows: DirectFirstRow[] = [];
      for (const r of rows) {
        if (r.clean_jobs) cleanRows.push(r);
        else {
          acc.skippedNonClean++;
          totalSkippedNonClean++;
        }
      }

      // Established-connection guard: if any clean connection for this pool was active at h - 1, drop newly-connected
      // connections at h so a fresh mid-height subscribe does not read as a slow block push.
      const hasPrevActive = cleanRows.some((r) => r.prev_active);
      const eligible: DirectFirstRow[] = [];
      for (const r of cleanRows) {
        if (!hasPrevActive || r.prev_active) {
          eligible.push(r);
        } else {
          acc.skippedUnestablished++;
          totalSkippedUnestablished++;
        }
      }

      if (eligible.length < 2) {
        if (eligible.length === 1) acc.singleConnHeights++;
        continue;
      }

      // Canonical connection order (a, b, c, ...)
      eligible.sort((a, b) => labelOrder(a.label, b.label));

      acc.comparableHeights++;
      const sameTpl = eligible.every((r) => r.tpl_key === eligible[0].tpl_key);
      if (sameTpl) acc.sameTemplateHeights++;
      if (eligible.some((r) => r.is_empty)) acc.emptyFirstHeights++;

      for (const r of eligible) {
        const c = getOrCreateConn(acc, r);
        c.heights++;
        if (r.latency_ms !== null && Number.isFinite(r.latency_ms)) {
          c.rtts.push(r.latency_ms * 2);
        } else {
          c.missingLatency++;
          totalMissingLatencyRows++;
        }
      }

      const rawTimes = eligible.map((r) => r.received_us / 1000);
      const rawEval = evaluateMode(acc, eligible, rawTimes, "raw");

      const allHaveLatency = eligible.every((r) => r.latency_ms !== null && Number.isFinite(r.latency_ms));
      let adjEval: ReturnType<typeof evaluateMode> | null = null;
      if (allHaveLatency) {
        const adjTimes = eligible.map((r) => r.received_us / 1000 - (r.latency_ms as number));
        adjEval = evaluateMode(acc, eligible, adjTimes, "adj");
      } else {
        acc.adjMissingHeights++;
      }

      acc.points.push({
        h: hd.height,
        r: round1(rawEval.spread) ?? 0,
        a: adjEval ? round1(adjEval.spread) : null,
        sr: round1(rawEval.sameSiteMed),
        sa: adjEval ? round1(adjEval.sameSiteMed) : null,
        cr: round1(rawEval.crossSiteMed),
        ca: adjEval ? round1(adjEval.crossSiteMed) : null,
        eq: sameTpl,
        lr: rawEval.leader,
        la: adjEval ? adjEval.leader : null,
      });
    }
  }

  const pools: PoolDeliverySpread[] = [];
  const singleConnectionFeeds: SingleConnectionFeed[] = [];

  for (const acc of poolsMap.values()) {
    if (acc.comparableHeights > 0) {
      const connections: PoolConnectionSummary[] = [...acc.conns.values()]
        .sort((a, b) => labelOrder(a.label, b.label))
        .map((c) => ({
          label: c.label,
          site: c.site,
          replica: c.replica,
          heights: c.heights,
          raw: {
            heights: c.rawOffsets.length,
            median_offset_ms: round1(median(c.rawOffsets)),
            p90_offset_ms: round1(quantile(c.rawOffsets, 0.9)),
            first_count: c.rawFirst,
            clear_first_count: c.rawClearFirst,
            first_share: c.rawOffsets.length > 0 ? round4(c.rawFirst / c.rawOffsets.length) : null,
          },
          adj: {
            heights: c.adjOffsets.length,
            median_offset_ms: round1(median(c.adjOffsets)),
            p90_offset_ms: round1(quantile(c.adjOffsets, 0.9)),
            first_count: c.adjFirst,
            clear_first_count: c.adjClearFirst,
            first_share: c.adjOffsets.length > 0 ? round4(c.adjFirst / c.adjOffsets.length) : null,
          },
          median_rtt_ms: round1(median(c.rtts)),
          missing_latency: c.missingLatency,
        }));

      const pairs: PairSpreadSummary[] = [...acc.pairs.values()]
        .sort((x, y) => Number(y.same_site) - Number(x.same_site) || labelOrder(x.a, y.a) || labelOrder(x.b, y.b))
        .map((p) => ({
          a: p.a,
          b: p.b,
          same_site: p.same_site,
          site_a: p.site_a,
          site_b: p.site_b,
          n_raw: p.rawSigned.length,
          raw_median_signed_ms: round1(median(p.rawSigned)),
          raw_median_abs_ms: round1(median(p.rawAbs)),
          raw_p10_signed_ms: round1(quantile(p.rawSigned, 0.1)),
          raw_p90_signed_ms: round1(quantile(p.rawSigned, 0.9)),
          raw_a_first: p.rawAFirst,
          raw_b_first: p.rawBFirst,
          raw_within_clock: p.rawWithinClock,
          n_adj: p.adjSigned.length,
          adj_median_signed_ms: round1(median(p.adjSigned)),
          adj_median_abs_ms: round1(median(p.adjAbs)),
          adj_p10_signed_ms: round1(quantile(p.adjSigned, 0.1)),
          adj_p90_signed_ms: round1(quantile(p.adjSigned, 0.9)),
          adj_a_first: p.adjAFirst,
          adj_b_first: p.adjBFirst,
          adj_within_clock: p.adjWithinClock,
        }));

      const sites = [...new Set(connections.map((c) => c.site))].sort();

      pools.push({
        pool: acc.pool,
        sites,
        connections,
        pairs,
        vpn_connections: acc.vpnSources.size,
        comparable_heights: acc.comparableHeights,
        single_conn_heights: acc.singleConnHeights,
        same_template_heights: acc.sameTemplateHeights,
        empty_first_heights: acc.emptyFirstHeights,
        skipped_non_clean: acc.skippedNonClean,
        skipped_unestablished: acc.skippedUnestablished,
        raw: summarizeMode(acc, "raw"),
        adj: summarizeMode(acc, "adj"),
        points: acc.points,
      });
    } else if (acc.seenDirect.size > 0) {
      // Single direct connection (or never overlapped >= 2 connections at one height): surface explicitly, never drop.
      const primary = [...acc.seenDirect.values()].sort(
        (a, b) => b.heights.size - a.heights.size || a.site.localeCompare(b.site) || a.replica.localeCompare(b.replica),
      )[0];
      const allHeights = new Set<number>();
      for (const s of acc.seenDirect.values()) for (const h of s.heights) allHeights.add(h);
      singleConnectionFeeds.push({
        pool: acc.pool,
        site: primary.site,
        replica: primary.replica,
        heights: allHeights.size,
        vpn_connections: acc.vpnSources.size,
      });
    }
  }

  pools.sort((a, b) => (b.raw.spread_median_ms ?? -1) - (a.raw.spread_median_ms ?? -1) || a.pool.localeCompare(b.pool));
  singleConnectionFeeds.sort((a, b) => a.pool.localeCompare(b.pool));

  const heightsInWindow =
    fromHeight !== null && toHeight !== null && toHeight >= fromHeight ? toHeight - fromHeight + 1 : 0;

  return {
    enabled: true,
    supported: true,
    window,
    tip_height: tipHeight,
    from_height: fromHeight,
    to_height: toHeight,
    complete,
    clock_bound_ms: CLOCK_BOUND_MS,
    heights_in_window: heightsInWindow,
    heights_loaded: sortedHeights.length,
    vpn_connections_excluded: globalVpnSources.size,
    pools,
    single_connection_feeds: singleConnectionFeeds,
    totals: {
      multi_conn_pools: pools.length,
      single_conn_pools: singleConnectionFeeds.length,
      skipped_non_clean: totalSkippedNonClean,
      skipped_unestablished: totalSkippedUnestablished,
      missing_latency_rows: totalMissingLatencyRows,
    },
    generated_at: Date.now(),
  };
}
