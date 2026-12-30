/**
 * Tip disagreement (/api/tip-disagreement, the /v/tip-disagreement visual; docs/methodology.md, "Tip disagreement"):
 * detects blocks where one of a pool's collector connections sends fresh old-tip work (height h - 1, or a competing
 * stale Bitcoin parent at h - 1) after another connection — or that same connection — has already moved to height h.
 *
 * Pure functions, unit-tested in lib/__tests__/tipDisagreement.test.ts: no React, DOM or database imports here.
 *
 * Separation of genuine old-tip work from noise:
 *  - Reconnects (extranonce1 changed from the previous template on that connection) are excluded and counted.
 *  - Stuck re-sends (same job_id + ntime, or non-advancing ntime without clean_jobs = true) are excluded and counted.
 *  - Delayed deliveries (an exact non-empty copy already received by another timeable connection of the same pool
 *    before the pool moved to height h / the active parent) are excluded and counted.
 *  - Brief block-transition spread (< lagThresholdMs, default 2,000 ms, when a connection has not yet moved to h) is
 *    excluded and counted.
 *  - VPN connections (timing_source() false) never enter cross-connection timing comparisons and never report a lag_ms;
 *    only an intra-connection reversion (same TCP stream going back after moving to h) counts, marked untimed.
 *  - Connections are identified only by per-pool letters ('a', 'b', ...), never by site, replica or host.
 */
import { connectionLabel } from "./parentKind";

export const WINDOWS = [24, 72, 144] as const;
export type TipDisagreementWindow = (typeof WINDOWS)[number];

/**
 * Maximum evaluated heights scanned in a single SQL statement: 23 evaluated heights plus predecessor height h - 1
 * keeps every templates scan within 24 heights total.
 */
export const CHUNK_HEIGHTS = 23;

/** Default modelled lag threshold separating normal block-transition propagation spread from persistent old-tip work. */
export const DEFAULT_LAG_THRESHOLD_MS = 2_000;

export type DisagreementKind = "reversion" | "old_tip" | "stale_parent";

/** Priority order when a pool has more than one disagreement kind at the same height. */
const KIND_PRIORITY: Record<DisagreementKind, number> = {
  reversion: 0,
  stale_parent: 1,
  old_tip: 2,
};

/** Per-(height, pool) observation coverage row returned by Postgres. */
export interface HeightCoverageRow {
  height: number;
  pool: string;
  timed_conns: number;
  vpn_conns: number;
  templates: number;
}

/**
 * Candidate late / old-tip / stale-parent template row returned by Postgres. Carries only derived booleans and
 * per-pool connection rank — never job_id, extranonce1, coinbase bytes, site or replica.
 */
export interface CandidateDisagreementRow {
  height: number;
  pool: string;
  /** 1-based rank from SOURCE_RANK_SQL (timeable first, then site/replica): 1 = 'a', 2 = 'b', ... */
  conn: number;
  /** True for timeable connections (timing_source(kind) = true); false for VPN connections. */
  timing: boolean;
  kind: DisagreementKind;
  /** True when this same connection had already received work on the newer tip/active parent before this template. */
  reverted: boolean;
  /** Milliseconds after reference move (conn's first h for reversion, pool's first h for old_tip); null for VPN. */
  lag_ms: number | null;
  /** True when extranonce1 changed from the previous template on this connection (new session / reconnect). */
  reconnect: boolean;
  /** True when this template repeats an already-seen job/ntime or does not advance ntime (stuck re-send). */
  resend: boolean;
  /**
   * True when this non-empty template is an exact copy (height, prev_hash, merkle_branches, version, nbits, ntime)
   * already received by another timeable connection of the same pool before the pool moved to the new tip/active parent.
   */
  delayed_copy: boolean;
  clean_jobs: boolean;
  empty: boolean;
}

export interface TipDisagreementInputs {
  from_height: number;
  to_height: number;
  tip_height: number;
  coverage: HeightCoverageRow[];
  events: CandidateDisagreementRow[];
  lag_threshold_ms?: number;
  complete?: boolean;
  loaded_heights?: number;
  load_error?: string | null;
}

export interface HeightDisagreement {
  height: number;
  kind: DisagreementKind;
  kinds: DisagreementKind[];
  conns: string[];
  /** False when every flagged template at this height came only from untimed VPN connections. */
  timed: boolean;
  /** True when at least one flagged template here was evaluated against the modelled cross-connection lag threshold. */
  has_cross_conn: boolean;
  templates: number;
  clean_jobs: number;
  empty_only: boolean;
  max_lag_ms: number | null;
  min_lag_ms: number | null;
  span_ms: number | null;
}

export interface PoolTipDisagreement {
  pool: string;
  observed_heights: number;
  missing_heights: number[];
  timed_conns: number;
  vpn_conns: number;
  affected_heights: number;
  reversion_heights: number;
  old_tip_heights: number;
  stale_parent_heights: number;
  flagged_templates: number;
  flagged_conns: string[];
  max_lag_ms: number | null;
  median_lag_ms: number | null;
  events: HeightDisagreement[];
}

export interface TipDisagreement {
  from_height: number;
  to_height: number;
  tip_height: number;
  blocks: number;
  lag_threshold_ms: number;
  complete: boolean;
  loaded_heights: number;
  load_error: string | null;
  pools: PoolTipDisagreement[];
  coverage: {
    pools_observed: number;
    multi_conn_pools: number;
    single_conn_pools: number;
    vpn_only_pools: number;
    pools_with_vpn: number;
    heights_with_data: number;
  };
  filtered: {
    brief_lag_templates: number;
    delayed_copy_templates: number;
    resend_templates: number;
    reconnect_templates: number;
  };
}

export type CandidateClassification =
  | "flagged"
  | "reconnect"
  | "resend"
  | "delayed_copy"
  | "brief_lag"
  | "untimed_skip";

/** Classify a single candidate row cleanly against all false-positive guards and the VPN timing rule. */
export function classifyCandidate(
  row: CandidateDisagreementRow,
  lagThresholdMs: number = DEFAULT_LAG_THRESHOLD_MS,
): CandidateClassification {
  if (row.reconnect) return "reconnect";
  if (row.resend) return "resend";
  if (row.delayed_copy) return "delayed_copy";
  if (!row.timing) {
    // VPN receive times never enter cross-connection lag comparisons; only intra-connection TCP-order reversion counts.
    return row.reverted ? "flagged" : "untimed_skip";
  }
  if (row.reverted) return "flagged";
  if (row.lag_ms !== null && row.lag_ms >= lagThresholdMs) return "flagged";
  return "brief_lag";
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Split a list of heights into contiguous chunks of at most `maxSpan` heights (ascending),
 * so each SQL query stays bounded by CHUNK_HEIGHTS.
 */
export function chunkHeights(heights: readonly number[], maxSpan: number = CHUNK_HEIGHTS): { from: number; to: number }[] {
  if (heights.length === 0) return [];
  const sorted = [...new Set(heights)].sort((a, b) => a - b);
  const out: { from: number; to: number }[] = [];
  let from = sorted[0];
  let to = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i];
    if (h - from + 1 <= maxSpan && h === to + 1) {
      to = h;
    } else {
      out.push({ from, to });
      from = h;
      to = h;
    }
  }
  out.push({ from, to });
  return out;
}

/**
 * Split heights into newest-first contiguous chunks of at most `maxSpan` heights so cold warmups
 * fill the newest blocks first and return useful partial data immediately.
 */
export function chunkHeightsNewestFirst(
  heights: readonly number[],
  maxSpan: number = CHUNK_HEIGHTS,
): { from: number; to: number }[] {
  if (heights.length === 0) return [];
  const sorted = [...new Set(heights)].sort((a, b) => b - a);
  const out: { from: number; to: number }[] = [];
  let to = sorted[0];
  let from = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i];
    if (to - h + 1 <= maxSpan && h === from - 1) {
      from = h;
    } else {
      out.push({ from, to });
      to = h;
      from = h;
    }
  }
  out.push({ from, to });
  return out;
}

/** Aggregate per-height coverage and candidate rows into the API payload. */
export function deriveTipDisagreement(inputs: TipDisagreementInputs): TipDisagreement {
  const from = inputs.from_height;
  const to = inputs.to_height;
  const blocks = Math.max(0, to - from + 1);
  const lagThresholdMs = inputs.lag_threshold_ms ?? DEFAULT_LAG_THRESHOLD_MS;

  const filtered = {
    brief_lag_templates: 0,
    delayed_copy_templates: 0,
    resend_templates: 0,
    reconnect_templates: 0,
  };

  interface PoolAcc {
    observedHeights: Set<number>;
    maxTimedConns: number;
    maxVpnConns: number;
    byHeight: Map<
      number,
      {
        kinds: Set<DisagreementKind>;
        conns: Set<string>;
        timed: boolean;
        hasCrossConn: boolean;
        templates: number;
        cleanJobs: number;
        allEmpty: boolean;
        minLag: number | null;
        maxLag: number | null;
      }
    >;
  }

  const byPool = new Map<string, PoolAcc>();
  const ensurePool = (pool: string): PoolAcc => {
    let acc = byPool.get(pool);
    if (!acc) {
      acc = { observedHeights: new Set(), maxTimedConns: 0, maxVpnConns: 0, byHeight: new Map() };
      byPool.set(pool, acc);
    }
    return acc;
  };

  const heightsWithData = new Set<number>();
  for (const c of inputs.coverage) {
    if (c.height < from || c.height > to || !c.pool) continue;
    heightsWithData.add(c.height);
    const acc = ensurePool(c.pool);
    acc.observedHeights.add(c.height);
    if (c.timed_conns > acc.maxTimedConns) acc.maxTimedConns = c.timed_conns;
    if (c.vpn_conns > acc.maxVpnConns) acc.maxVpnConns = c.vpn_conns;
  }

  for (const ev of inputs.events) {
    if (ev.height < from || ev.height > to || !ev.pool) continue;
    const verdict = classifyCandidate(ev, lagThresholdMs);
    if (verdict === "reconnect") {
      filtered.reconnect_templates++;
      continue;
    }
    if (verdict === "resend") {
      filtered.resend_templates++;
      continue;
    }
    if (verdict === "delayed_copy") {
      filtered.delayed_copy_templates++;
      continue;
    }
    if (verdict === "brief_lag") {
      filtered.brief_lag_templates++;
      continue;
    }
    if (verdict === "untimed_skip") continue;

    const acc = ensurePool(ev.pool);
    acc.observedHeights.add(ev.height);
    heightsWithData.add(ev.height);
    let hAcc = acc.byHeight.get(ev.height);
    if (!hAcc) {
      hAcc = {
        kinds: new Set(),
        conns: new Set(),
        timed: false,
        hasCrossConn: false,
        templates: 0,
        cleanJobs: 0,
        allEmpty: true,
        minLag: null,
        maxLag: null,
      };
      acc.byHeight.set(ev.height, hAcc);
    }
    hAcc.kinds.add(ev.kind);
    hAcc.conns.add(connectionLabel(ev.conn));
    hAcc.templates++;
    if (ev.clean_jobs) hAcc.cleanJobs++;
    if (!ev.empty) hAcc.allEmpty = false;
    if (!ev.reverted && ev.timing) hAcc.hasCrossConn = true;
    if (ev.timing && ev.lag_ms !== null && Number.isFinite(ev.lag_ms)) {
      const lag = Math.max(0, Math.round(ev.lag_ms));
      hAcc.timed = true;
      hAcc.minLag = hAcc.minLag === null ? lag : Math.min(hAcc.minLag, lag);
      hAcc.maxLag = hAcc.maxLag === null ? lag : Math.max(hAcc.maxLag, lag);
    }
  }

  const pools: PoolTipDisagreement[] = [];
  let multiConnPools = 0;
  let singleConnPools = 0;
  let vpnOnlyPools = 0;
  let poolsWithVpn = 0;

  for (const [pool, acc] of byPool) {
    if (acc.maxTimedConns >= 2) multiConnPools++;
    else if (acc.maxTimedConns === 1) singleConnPools++;
    else if (acc.maxVpnConns > 0) vpnOnlyPools++;
    if (acc.maxVpnConns > 0) poolsWithVpn++;

    const missingHeights: number[] = [];
    for (let h = from; h <= to; h++) {
      if (!acc.observedHeights.has(h)) missingHeights.push(h);
    }

    const events: HeightDisagreement[] = [...acc.byHeight.entries()]
      .sort(([a], [b]) => a - b)
      .map(([height, hAcc]) => {
        const kinds = [...hAcc.kinds].sort((a, b) => KIND_PRIORITY[a] - KIND_PRIORITY[b]);
        const conns = [...hAcc.conns].sort();
        const span =
          hAcc.timed && hAcc.minLag !== null && hAcc.maxLag !== null ? hAcc.maxLag - hAcc.minLag : null;
        return {
          height,
          kind: kinds[0],
          kinds,
          conns,
          timed: hAcc.timed,
          has_cross_conn: hAcc.hasCrossConn,
          templates: hAcc.templates,
          clean_jobs: hAcc.cleanJobs,
          empty_only: hAcc.allEmpty,
          max_lag_ms: hAcc.timed ? hAcc.maxLag : null,
          min_lag_ms: hAcc.timed ? hAcc.minLag : null,
          span_ms: span,
        };
      });

    const flaggedConns = [...new Set(events.flatMap((e) => e.conns))].sort();
    const timedMaxLags = events.map((e) => e.max_lag_ms).filter((v): v is number => v !== null);

    pools.push({
      pool,
      observed_heights: acc.observedHeights.size,
      missing_heights: missingHeights,
      timed_conns: acc.maxTimedConns,
      vpn_conns: acc.maxVpnConns,
      affected_heights: events.length,
      reversion_heights: events.filter((e) => e.kind === "reversion").length,
      old_tip_heights: events.filter((e) => e.kind === "old_tip").length,
      stale_parent_heights: events.filter((e) => e.kind === "stale_parent").length,
      flagged_templates: events.reduce((s, e) => s + e.templates, 0),
      flagged_conns: flaggedConns,
      max_lag_ms: timedMaxLags.length > 0 ? Math.max(...timedMaxLags) : null,
      median_lag_ms: median(timedMaxLags),
      events,
    });
  }

  // Lead with what is notable: most affected heights first, then largest lag, then multi-connection pools, then name.
  pools.sort(
    (a, b) =>
      b.affected_heights - a.affected_heights ||
      (b.max_lag_ms ?? -1) - (a.max_lag_ms ?? -1) ||
      b.timed_conns - a.timed_conns ||
      a.pool.localeCompare(b.pool),
  );

  return {
    from_height: from,
    to_height: to,
    tip_height: inputs.tip_height,
    blocks,
    lag_threshold_ms: lagThresholdMs,
    complete: inputs.complete ?? true,
    loaded_heights: inputs.loaded_heights ?? blocks,
    load_error: inputs.load_error ?? null,
    pools,
    coverage: {
      pools_observed: pools.length,
      multi_conn_pools: multiConnPools,
      single_conn_pools: singleConnPools,
      vpn_only_pools: vpnOnlyPools,
      pools_with_vpn: poolsWithVpn,
      heights_with_data: heightsWithData.size,
    },
    filtered,
  };
}
