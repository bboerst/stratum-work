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

/** Per-scope (`all` / `same_site` / `cross_site`) spread, clock-bound, leader, and template-copy summary. */
export interface ScopeSpreadStats {
  heights_compared: number;
  spread_median_ms: number | null;
  spread_p25_ms: number | null;
  spread_p75_ms: number | null;
  spread_p90_ms: number | null;
  /** Share of compared heights in this scope whose spread was <= CLOCK_BOUND_MS. */
  within_clock_share: number | null;
  /** Connection label that arrived first most often among this scope's participating connections, or null. */
  top_conn: string | null;
  /** Share of compared heights in this scope where `top_conn` was earliest (0..1). */
  top_conn_first_share: number | null;
  /** Share of compared heights in this scope where `top_conn` beat its scope peer(s) by > CLOCK_BOUND_MS (0..1). */
  top_conn_clear_share: number | null;
  /** Compared heights in this scope where all participating pairs shared the exact same template copy key. */
  same_template_heights: number;
}

export interface ModeSpreadSummary {
  heights_compared: number;
  heights_missing_latency: number;
  all: ScopeSpreadStats;
  same_site: ScopeSpreadStats;
  cross_site: ScopeSpreadStats;
}

/** Compact per-height point for one pool's strip plot and hover tooltip (scoped per all / same-site / cross-site). */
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
  /** True when all participating direct connections received the exact same template copy key. */
  eq: boolean;
  /** True when all same-site pairs received the exact same template copy key (null if no same-site pair). */
  seq: boolean | null;
  /** True when all cross-site pairs received the exact same template copy key (null if no cross-site pair). */
  ceq: boolean | null;
  /** Earliest connection label in observed all-direct mode (e.g. 'a', or 'a=b' on an exact tie). */
  lr: string;
  /** Earliest connection label in adjusted all-direct mode, or null. */
  la: string | null;
  /** Earliest connection label among same-site pairs in observed mode, or null. */
  slr: string | null;
  /** Earliest connection label among same-site pairs in adjusted mode, or null. */
  sla: string | null;
  /** Earliest connection label among cross-site pairs in observed mode, or null. */
  clr: string | null;
  /** Earliest connection label among cross-site pairs in adjusted mode, or null. */
  cla: string | null;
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

/** Feed with >= 2 direct connections in the window, but 0 heights where >= 2 were eligible simultaneously. */
export interface UncomparableMultiFeed {
  pool: string;
  connections: number;
  sites: string[];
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
  /** Non-null when a DB chunk failed and the server is in failure cooldown (client stops polling). */
  load_error?: string | null;
  clock_bound_ms: number;
  heights_in_window: number;
  heights_loaded: number;
  vpn_connections_excluded: number;
  pools: PoolDeliverySpread[];
  single_connection_feeds: SingleConnectionFeed[];
  uncomparable_multi_feeds: UncomparableMultiFeed[];
  totals: {
    multi_conn_pools: number;
    single_conn_pools: number;
    uncomparable_multi_pools: number;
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

interface ScopeAccum {
  spreads: number[];
  withinClock: number;
  sameTemplate: number;
  firstCount: Map<string, number>;
  clearCount: Map<string, number>;
}

function createScopeAccum(): ScopeAccum {
  return {
    spreads: [],
    withinClock: 0,
    sameTemplate: 0,
    firstCount: new Map(),
    clearCount: new Map(),
  };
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
  rawAll: ScopeAccum;
  rawSameSite: ScopeAccum;
  rawCrossSite: ScopeAccum;
  adjAll: ScopeAccum;
  adjSameSite: ScopeAccum;
  adjCrossSite: ScopeAccum;
  adjMissingHeights: number;
  points: DeliverySpreadPoint[];
  /** Distinct direct connections observed across all heights (even non-comparable) for coverage reporting. */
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
      rawAll: createScopeAccum(),
      rawSameSite: createScopeAccum(),
      rawCrossSite: createScopeAccum(),
      adjAll: createScopeAccum(),
      adjSameSite: createScopeAccum(),
      adjCrossSite: createScopeAccum(),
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

function bump(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

interface ModeEvalResult {
  spread: number;
  sameSiteMed: number | null;
  crossSiteMed: number | null;
  leader: string;
  sameSiteLeader: string | null;
  crossSiteLeader: string | null;
}

/**
 * Evaluate one height's participating direct connections for a single timing mode, updating all three scopes
 * (`all`, `same_site`, `cross_site`) independently so no out-of-scope connection can influence leader,
 * within-clock share, or same-template counts.
 */
function evaluateMode(
  acc: PoolAccum,
  rows: DirectFirstRow[],
  times: number[],
  mode: "raw" | "adj",
  allSameTpl: boolean,
  sameSiteSameTpl: boolean | null,
  crossSiteSameTpl: boolean | null,
): ModeEvalResult {
  const allScope = mode === "raw" ? acc.rawAll : acc.adjAll;
  const sameScope = mode === "raw" ? acc.rawSameSite : acc.adjSameSite;
  const crossScope = mode === "raw" ? acc.rawCrossSite : acc.adjCrossSite;

  // 1. All-direct scope
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const spread = Math.max(0, maxT - minT);

  const offsets = times.map((t) => Math.max(0, t - minT));
  const sortedOffsets = [...offsets].sort((a, b) => a - b);
  const secondOffset = sortedOffsets[1] ?? Infinity;

  const allLeaders: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const conn = getOrCreateConn(acc, rows[i]);
    const off = offsets[i];
    const isEarliest = off === 0;
    const isClear = isEarliest && secondOffset > CLOCK_BOUND_MS;
    if (isEarliest) {
      allLeaders.push(rows[i].label);
      bump(allScope.firstCount, rows[i].label);
    }
    if (isClear) bump(allScope.clearCount, rows[i].label);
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
  allScope.spreads.push(spread);
  if (spread <= CLOCK_BOUND_MS) allScope.withinClock++;
  if (allSameTpl) allScope.sameTemplate++;

  // 2. Pairwise stats + participating indices per scope
  const sameAbs: number[] = [];
  const crossAbs: number[] = [];
  const sameIndices = new Set<number>();
  const crossIndices = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const pair = getOrCreatePair(acc, rows[i], rows[j]);
      const signed = times[j] - times[i];
      const abs = Math.abs(signed);
      if (pair.same_site) {
        sameAbs.push(abs);
        sameIndices.add(i);
        sameIndices.add(j);
      } else {
        crossAbs.push(abs);
        crossIndices.add(i);
        crossIndices.add(j);
      }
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

  // 3. Same-site scope: only connections belonging to a site with >= 2 eligible replicas at this height.
  let sameSiteMed: number | null = null;
  let sameSiteLeader: string | null = null;
  if (sameAbs.length > 0) {
    sameSiteMed = median(sameAbs)!;
    sameScope.spreads.push(sameSiteMed);
    if (sameSiteMed <= CLOCK_BOUND_MS) sameScope.withinClock++;
    if (sameSiteSameTpl) sameScope.sameTemplate++;

    // Per site with >= 2 replicas, find that site's earliest replica & runner-up gap (so cross-site peers never leak in).
    const bySite = new Map<string, number[]>();
    for (const idx of sameIndices) {
      const site = rows[idx].site;
      const list = bySite.get(site);
      if (list) list.push(idx);
      else bySite.set(site, [idx]);
    }
    const ssLeaders: string[] = [];
    for (const idxs of bySite.values()) {
      const siteTimes = idxs.map((idx) => times[idx]);
      const siteMin = Math.min(...siteTimes);
      const siteSorted = [...siteTimes].sort((a, b) => a - b);
      const siteGap = (siteSorted[1] ?? Infinity) - siteMin;
      for (const idx of idxs) {
        if (times[idx] === siteMin) {
          ssLeaders.push(rows[idx].label);
          bump(sameScope.firstCount, rows[idx].label);
          if (siteGap > CLOCK_BOUND_MS) bump(sameScope.clearCount, rows[idx].label);
        }
      }
    }
    ssLeaders.sort(labelOrder);
    sameSiteLeader = ssLeaders.join("=");
  }

  // 4. Cross-site scope: group arrivals by site (earliest direct connection per site) so a multi-replica site
  //    whose replicas alternate is credited as one site rather than splitting its first-arrival share.
  let crossSiteMed: number | null = null;
  let crossSiteLeader: string | null = null;
  if (crossAbs.length > 0) {
    crossSiteMed = median(crossAbs)!;
    crossScope.spreads.push(crossSiteMed);
    if (crossSiteMed <= CLOCK_BOUND_MS) crossScope.withinClock++;
    if (crossSiteSameTpl) crossScope.sameTemplate++;

    const crossList = [...crossIndices].sort((a, b) => a - b);
    const siteMin = new Map<string, number>();
    for (const idx of crossList) {
      const site = rows[idx].site;
      const cur = siteMin.get(site);
      if (cur === undefined || times[idx] < cur) siteMin.set(site, times[idx]);
    }
    const siteTimes = [...siteMin.values()].sort((a, b) => a - b);
    const bestSiteTime = siteTimes[0];
    const secondSiteTime = siteTimes[1] ?? Infinity;
    const winningSites: string[] = [];
    for (const [site, t] of siteMin) {
      if (t === bestSiteTime) {
        winningSites.push(site);
        bump(crossScope.firstCount, site);
        if (secondSiteTime - bestSiteTime > CLOCK_BOUND_MS) bump(crossScope.clearCount, site);
      }
    }
    winningSites.sort();
    crossSiteLeader = winningSites.join("=");
  }

  return {
    spread,
    sameSiteMed,
    crossSiteMed,
    leader: allLeaders.join("="),
    sameSiteLeader,
    crossSiteLeader,
  };
}

function summarizeScope(scope: ScopeAccum, formatKey: (k: string) => string = (k) => k): ScopeSpreadStats {
  const n = scope.spreads.length;
  let topKey: string | null = null;
  let topFirst = -1;
  let topClear = 0;

  const keys = [...scope.firstCount.keys()].sort((a, b) => labelOrder(formatKey(a), formatKey(b)));
  for (const key of keys) {
    const fc = scope.firstCount.get(key) ?? 0;
    const cc = scope.clearCount.get(key) ?? 0;
    if (fc > topFirst || (fc === topFirst && cc > topClear)) {
      topFirst = fc;
      topClear = cc;
      topKey = key;
    }
  }

  return {
    heights_compared: n,
    spread_median_ms: round1(median(scope.spreads)),
    spread_p25_ms: round1(quantile(scope.spreads, 0.25)),
    spread_p75_ms: round1(quantile(scope.spreads, 0.75)),
    spread_p90_ms: round1(quantile(scope.spreads, 0.9)),
    within_clock_share: n > 0 ? round4(scope.withinClock / n) : null,
    top_conn: n > 0 && topFirst > 0 && topKey !== null ? formatKey(topKey) : null,
    top_conn_first_share: n > 0 && topFirst > 0 ? round4(topFirst / n) : null,
    top_conn_clear_share: n > 0 && topFirst > 0 ? round4(topClear / n) : null,
    same_template_heights: scope.sameTemplate,
  };
}

function siteGroupLabelMap(acc: PoolAccum): Map<string, string> {
  const labelsBySite = new Map<string, string[]>();
  for (const c of acc.conns.values()) {
    const list = labelsBySite.get(c.site);
    if (list) list.push(c.label);
    else labelsBySite.set(c.site, [c.label]);
  }
  const out = new Map<string, string>();
  for (const [site, labels] of labelsBySite) {
    labels.sort(labelOrder);
    out.set(site, labels.join("+"));
  }
  return out;
}

function formatSiteLeader(rawSites: string | null, siteLabels: Map<string, string>): string | null {
  if (!rawSites) return null;
  return rawSites
    .split("=")
    .map((s) => siteLabels.get(s) ?? s)
    .sort(labelOrder)
    .join("=");
}

function summarizeMode(acc: PoolAccum, mode: "raw" | "adj", siteLabels: Map<string, string>): ModeSpreadSummary {
  const all = summarizeScope(mode === "raw" ? acc.rawAll : acc.adjAll);
  return {
    heights_compared: all.heights_compared,
    heights_missing_latency: mode === "adj" ? acc.adjMissingHeights : 0,
    all,
    same_site: summarizeScope(mode === "raw" ? acc.rawSameSite : acc.adjSameSite),
    cross_site: summarizeScope(mode === "raw" ? acc.rawCrossSite : acc.adjCrossSite, (site) => siteLabels.get(site) ?? site),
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
  loadError: string | null = null,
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
      const allSameTpl = eligible.every((r) => r.tpl_key === eligible[0].tpl_key);
      if (allSameTpl) acc.sameTemplateHeights++;
      if (eligible.some((r) => r.is_empty)) acc.emptyFirstHeights++;

      // Scoped same-template flags: evaluated strictly on pairs inside each scope.
      let hasSamePair = false;
      let samePairAllEq = true;
      let hasCrossPair = false;
      let crossPairAllEq = true;
      for (let i = 0; i < eligible.length; i++) {
        for (let j = i + 1; j < eligible.length; j++) {
          const eq = eligible[i].tpl_key === eligible[j].tpl_key;
          if (eligible[i].site === eligible[j].site) {
            hasSamePair = true;
            if (!eq) samePairAllEq = false;
          } else {
            hasCrossPair = true;
            if (!eq) crossPairAllEq = false;
          }
        }
      }
      const sameSiteSameTpl = hasSamePair ? samePairAllEq : null;
      const crossSiteSameTpl = hasCrossPair ? crossPairAllEq : null;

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
      const rawEval = evaluateMode(acc, eligible, rawTimes, "raw", allSameTpl, sameSiteSameTpl, crossSiteSameTpl);

      const allHaveLatency = eligible.every((r) => r.latency_ms !== null && Number.isFinite(r.latency_ms));
      let adjEval: ModeEvalResult | null = null;
      if (allHaveLatency) {
        const adjTimes = eligible.map((r) => r.received_us / 1000 - (r.latency_ms as number));
        adjEval = evaluateMode(acc, eligible, adjTimes, "adj", allSameTpl, sameSiteSameTpl, crossSiteSameTpl);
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
        eq: allSameTpl,
        seq: sameSiteSameTpl,
        ceq: crossSiteSameTpl,
        lr: rawEval.leader,
        la: adjEval ? adjEval.leader : null,
        slr: rawEval.sameSiteLeader,
        sla: adjEval ? adjEval.sameSiteLeader : null,
        clr: rawEval.crossSiteLeader,
        cla: adjEval ? adjEval.crossSiteLeader : null,
      });
    }
  }

  const pools: PoolDeliverySpread[] = [];
  const singleConnectionFeeds: SingleConnectionFeed[] = [];
  const uncomparableMultiFeeds: UncomparableMultiFeed[] = [];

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
      const siteLabels = siteGroupLabelMap(acc);
      const formattedPoints = acc.points.map((pt) => ({
        ...pt,
        clr: formatSiteLeader(pt.clr, siteLabels),
        cla: formatSiteLeader(pt.cla, siteLabels),
      }));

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
        raw: summarizeMode(acc, "raw", siteLabels),
        adj: summarizeMode(acc, "adj", siteLabels),
        points: formattedPoints,
      });
    } else if (acc.seenDirect.size === 1) {
      const only = [...acc.seenDirect.values()][0];
      singleConnectionFeeds.push({
        pool: acc.pool,
        site: only.site,
        replica: only.replica,
        heights: only.heights.size,
        vpn_connections: acc.vpnSources.size,
      });
    } else if (acc.seenDirect.size >= 2) {
      // Multi-connection feed whose connections never overlapped as eligible clean_jobs rows at the same height:
      // kept separate from single_connection_feeds so it is never mislabelled "single-connection".
      const allHeights = new Set<number>();
      const sites = new Set<string>();
      for (const s of acc.seenDirect.values()) {
        sites.add(s.site);
        for (const h of s.heights) allHeights.add(h);
      }
      uncomparableMultiFeeds.push({
        pool: acc.pool,
        connections: acc.seenDirect.size,
        sites: [...sites].sort(),
        heights: allHeights.size,
        vpn_connections: acc.vpnSources.size,
      });
    }
  }

  pools.sort((a, b) => (b.raw.all.spread_median_ms ?? -1) - (a.raw.all.spread_median_ms ?? -1) || a.pool.localeCompare(b.pool));
  singleConnectionFeeds.sort((a, b) => a.pool.localeCompare(b.pool));
  uncomparableMultiFeeds.sort((a, b) => a.pool.localeCompare(b.pool));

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
    ...(loadError ? { load_error: loadError } : { load_error: null }),
    clock_bound_ms: CLOCK_BOUND_MS,
    heights_in_window: heightsInWindow,
    heights_loaded: sortedHeights.length,
    vpn_connections_excluded: globalVpnSources.size,
    pools,
    single_connection_feeds: singleConnectionFeeds,
    uncomparable_multi_feeds: uncomparableMultiFeeds,
    totals: {
      multi_conn_pools: pools.length,
      single_conn_pools: singleConnectionFeeds.length,
      uncomparable_multi_pools: uncomparableMultiFeeds.length,
      skipped_non_clean: totalSkippedNonClean,
      skipped_unestablished: totalSkippedUnestablished,
      missing_latency_rows: totalMissingLatencyRows,
    },
    generated_at: Date.now(),
  };
}
