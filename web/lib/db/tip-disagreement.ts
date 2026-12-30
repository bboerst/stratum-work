/**
 * The reads behind /api/tip-disagreement (lib/tipDisagreement.ts shapes it; docs/methodology.md, "Tip disagreement").
 *
 * Reads templates exclusively through templates_copies(h_from, h_to, t_from, t_to) bounded by height_window() values
 * fetched in a separate round trip, so TimescaleDB drops chunks outside the window at plan time. Joins bitcoin_parents
 * and blocks_best so other chains' templates never enter Bitcoin tip disagreements.
 *
 * Timing and privacy boundaries:
 *  - VPN connections (templates_copies().class = 'vpn', i.e. timing_source(kind) = false) never set pool_first_h or
 *    pool_first_active_h, never trigger cross-connection lag, and always return lag_ms = NULL.
 *  - job_id, extranonce1, coinbase bytes, site and replica never leave Postgres here: reconnect / resend flags and
 *    per-pool connection rank (source_rank: 1 = 'a', 2 = 'b', ...) are derived inside the query.
 *  - POOL_BLACKLIST hides live work only (heights above our tip, or everywhere when the tip is unknown: fail closed).
 *    Every height read here is <= tip (from blocks_best); realtimeExclusion() enforces fail-closed filtering if a
 *    caller ever passes an unknown tip or height above tip.
 */
import { getPgPool } from "./pg";
import { excludedAt, realtimeExclusion } from "../poolBlacklist";
import {
  CHUNK_HEIGHTS,
  chunkHeights,
  type CandidateDisagreementRow,
  type DisagreementKind,
  type HeightCoverageRow,
  type TipDisagreementInputs,
} from "../tipDisagreement";

interface ChunkRawRow {
  row_kind: "cov" | "ev";
  height: number;
  pool: string;
  conn: number | null;
  timing: boolean | null;
  kind: DisagreementKind | null;
  reverted: boolean | null;
  lag_ms: string | null;
  reconnect: boolean | null;
  resend: boolean | null;
  clean_jobs: boolean | null;
  empty: boolean | null;
  timed_conns: number | null;
  vpn_conns: number | null;
  templates: number | null;
}

export interface HeightTipCacheEntry {
  final: boolean;
  coverage: HeightCoverageRow[];
  events: CandidateDisagreementRow[];
}

const MAX_CACHED_HEIGHTS = 256;

const globalStore = globalThis as {
  __tipDisagreementHeights?: Map<number, HeightTipCacheEntry>;
};

function heightCache(): Map<number, HeightTipCacheEntry> {
  return (globalStore.__tipDisagreementHeights ??= new Map());
}

/**
 * Query a single bounded chunk [chunkFrom, chunkTo] (at most CHUNK_HEIGHTS heights) through templates_copies(),
 * reading [chunkFrom - 1, chunkTo] so transitions from h - 1 -> h are evaluated cleanly for every h in the chunk.
 */
export async function readTipDisagreementChunk(
  chunkFrom: number,
  chunkTo: number,
  tip: number | null,
): Promise<{ finalByHeight: Map<number, boolean>; coverage: HeightCoverageRow[]; events: CandidateDisagreementRow[] }> {
  const pool = getPgPool();
  const scanFrom = Math.max(0, chunkFrom - 1);
  const ex = realtimeExclusion(tip);
  // Fail closed when tip is unknown or chunkTo exceeds tip; at mined heights <= tip every pool is history.
  const excludePools = excludedAt(ex, chunkTo);

  // Round trip 1: fetch receive-time bounds as literal values so TimescaleDB prunes chunks at planning,
  // plus per-height finality (w_to < now()) so finished heights are cached immutably while open tip heights refresh.
  const { rows: winRows } = await pool.query<{ height: number; final: boolean; t_from: string; t_to: string }>(
    `SELECT w.height, (w.w_to < now()) AS final,
            (min(w.w_from) OVER ())::text AS t_from,
            (max(w.w_to) OVER ())::text AS t_to
       FROM template_height_windows($1::int, $2::int) w
      ORDER BY w.height`,
    [scanFrom, chunkTo],
  );
  const win = winRows[0];
  if (!win?.t_from || !win?.t_to) {
    return { finalByHeight: new Map(), coverage: [], events: [] };
  }
  const finalByHeight = new Map<number, boolean>();
  for (const r of winRows) finalByHeight.set(Number(r.height), Boolean(r.final));

  // Round trip 2: scan templates_copies() over [scanFrom, chunkTo] within [t_from, t_to], filtered to Bitcoin parents.
  const { rows } = await pool.query<ChunkRawRow>(
    `WITH active_blocks AS (
       SELECT DISTINCT ON (b.height) b.height,
              stratum_prev_hash_to_block_hash(b.block_hash) AS prev_hash
         FROM blocks_best b
        WHERE b.height BETWEEN $1::int - 1 AND $2::int - 1
        ORDER BY b.height, b.seen_at ASC NULLS LAST, b.block_time, b.block_hash
     ),
     bp AS (
       SELECT DISTINCT p.prev_hash, p.height,
              EXISTS (
                SELECT 1 FROM active_blocks ab
                 WHERE ab.height = p.height AND ab.prev_hash = p.prev_hash
              ) AS is_active
         FROM bitcoin_parents p
        WHERE p.height BETWEEN $1::int - 1 AND $2::int - 1
     ),
     win AS (
       SELECT height, w_from, w_to
         FROM template_height_windows($1::int, $2::int)
     ),
     raw AS (
       SELECT c.height,
              c.pool,
              c.source_id,
              c.source_rank AS conn,
              (c.class <> 'vpn') AS timing,
              c.received_at,
              c.job_id,
              c.prev_hash,
              bp.is_active,
              c.ntime,
              c.clean_jobs,
              c.extranonce1,
              coalesce(octet_length(c.merkle_branches), 0) = 0 AS empty
         FROM templates_copies($1::int, $2::int, $3::timestamptz, $4::timestamptz) c
         JOIN bp ON bp.prev_hash = c.prev_hash AND bp.height = c.height - 1
         JOIN win w ON w.height = c.height AND c.received_at >= w.w_from AND c.received_at <= w.w_to
        WHERE c.pool <> '' AND NOT (c.pool = ANY ($5::text[]))
     ),
     ordered AS (
       SELECT r.*,
              lag(r.extranonce1) OVER (
                PARTITION BY r.source_id ORDER BY r.received_at, r.job_id
              ) AS prev_en1,
              max(r.ntime) OVER (
                PARTITION BY r.source_id, r.height, r.prev_hash
                ORDER BY r.received_at, r.job_id
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ) AS prior_max_ntime,
              count(*) OVER (
                PARTITION BY r.source_id, r.height, r.prev_hash, r.job_id, r.ntime
                ORDER BY r.received_at
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ) AS same_job_prior
         FROM raw r
     ),
     conn_first AS (
       SELECT pool, source_id, conn, timing, height,
              min(received_at) AS first_at,
              min(received_at) FILTER (WHERE is_active) AS first_active_at
         FROM ordered
        GROUP BY pool, source_id, conn, timing, height
     ),
     pool_first AS (
       SELECT pool, height,
              min(first_at) FILTER (WHERE timing) AS pool_first_h,
              min(first_active_at) FILTER (WHERE timing) AS pool_first_active_h
         FROM conn_first
        GROUP BY pool, height
     ),
     old_tip_rows AS (
       SELECT o.height + 1 AS height,
              o.pool,
              o.conn,
              o.timing,
              CASE
                WHEN cf.first_at IS NOT NULL AND o.received_at > cf.first_at THEN 'reversion'
                ELSE 'old_tip'
              END AS kind,
              (cf.first_at IS NOT NULL AND o.received_at > cf.first_at) AS reverted,
              CASE
                WHEN NOT o.timing THEN NULL::bigint
                WHEN cf.first_at IS NOT NULL AND o.received_at > cf.first_at
                  THEN round(extract(epoch FROM (o.received_at - cf.first_at)) * 1000)::bigint
                WHEN pf.pool_first_h IS NOT NULL
                  THEN round(extract(epoch FROM (o.received_at - pf.pool_first_h)) * 1000)::bigint
                ELSE NULL::bigint
              END AS lag_ms,
              (o.prev_en1 IS NOT NULL AND o.extranonce1 IS DISTINCT FROM o.prev_en1) AS reconnect,
              (
                o.same_job_prior > 0
                OR (o.prior_max_ntime IS NOT NULL AND o.ntime < o.prior_max_ntime)
                OR (o.prior_max_ntime IS NOT NULL AND o.ntime = o.prior_max_ntime AND NOT o.clean_jobs)
              ) AS resend,
              o.clean_jobs,
              o.empty
         FROM ordered o
         JOIN pool_first pf ON pf.pool = o.pool AND pf.height = o.height + 1
         LEFT JOIN conn_first cf ON cf.source_id = o.source_id AND cf.height = o.height + 1
        WHERE o.height + 1 BETWEEN $6::int AND $2::int
          AND (
            (o.timing AND pf.pool_first_h IS NOT NULL AND o.received_at > pf.pool_first_h)
            OR (cf.first_at IS NOT NULL AND o.received_at > cf.first_at)
          )
     ),
     stale_parent_rows AS (
       SELECT o.height,
              o.pool,
              o.conn,
              o.timing,
              'stale_parent'::text AS kind,
              (cf.first_active_at IS NOT NULL AND o.received_at > cf.first_active_at) AS reverted,
              CASE
                WHEN NOT o.timing THEN NULL::bigint
                WHEN cf.first_active_at IS NOT NULL AND o.received_at > cf.first_active_at
                  THEN round(extract(epoch FROM (o.received_at - cf.first_active_at)) * 1000)::bigint
                WHEN pf.pool_first_active_h IS NOT NULL
                  THEN round(extract(epoch FROM (o.received_at - pf.pool_first_active_h)) * 1000)::bigint
                ELSE NULL::bigint
              END AS lag_ms,
              (o.prev_en1 IS NOT NULL AND o.extranonce1 IS DISTINCT FROM o.prev_en1) AS reconnect,
              (
                o.same_job_prior > 0
                OR (o.prior_max_ntime IS NOT NULL AND o.ntime < o.prior_max_ntime)
                OR (o.prior_max_ntime IS NOT NULL AND o.ntime = o.prior_max_ntime AND NOT o.clean_jobs)
              ) AS resend,
              o.clean_jobs,
              o.empty
         FROM ordered o
         JOIN pool_first pf ON pf.pool = o.pool AND pf.height = o.height
         LEFT JOIN conn_first cf ON cf.source_id = o.source_id AND cf.height = o.height
        WHERE o.height BETWEEN $6::int AND $2::int
          AND NOT o.is_active
          AND (
            (o.timing AND pf.pool_first_active_h IS NOT NULL AND o.received_at > pf.pool_first_active_h)
            OR (cf.first_active_at IS NOT NULL AND o.received_at > cf.first_active_at)
          )
     ),
     coverage AS (
       SELECT height, pool,
              count(DISTINCT source_id) FILTER (WHERE timing)::int AS timed_conns,
              count(DISTINCT source_id) FILTER (WHERE NOT timing)::int AS vpn_conns,
              count(*)::int AS templates
         FROM ordered
        WHERE height BETWEEN $6::int AND $2::int
        GROUP BY height, pool
     )
     SELECT 'cov'::text AS row_kind, c.height, c.pool,
            NULL::int AS conn, NULL::boolean AS timing, NULL::text AS kind,
            NULL::boolean AS reverted, NULL::bigint AS lag_ms,
            NULL::boolean AS reconnect, NULL::boolean AS resend,
            NULL::boolean AS clean_jobs, NULL::boolean AS empty,
            c.timed_conns, c.vpn_conns, c.templates
       FROM coverage c
     UNION ALL
     SELECT 'ev'::text, e.height, e.pool,
            e.conn, e.timing, e.kind, e.reverted, e.lag_ms,
            e.reconnect, e.resend, e.clean_jobs, e.empty,
            NULL::int, NULL::int, NULL::int
       FROM (SELECT * FROM old_tip_rows UNION ALL SELECT * FROM stale_parent_rows) e
     ORDER BY 1, 2, 3`,
    [scanFrom, chunkTo, win.t_from, win.t_to, excludePools, chunkFrom],
  );

  const coverage: HeightCoverageRow[] = [];
  const events: CandidateDisagreementRow[] = [];
  for (const r of rows) {
    if (r.row_kind === "cov") {
      coverage.push({
        height: Number(r.height),
        pool: r.pool,
        timed_conns: Number(r.timed_conns ?? 0),
        vpn_conns: Number(r.vpn_conns ?? 0),
        templates: Number(r.templates ?? 0),
      });
    } else {
      events.push({
        height: Number(r.height),
        pool: r.pool,
        conn: Number(r.conn ?? 1),
        timing: Boolean(r.timing),
        kind: (r.kind ?? "old_tip") as DisagreementKind,
        reverted: Boolean(r.reverted),
        lag_ms: r.lag_ms === null ? null : Number(r.lag_ms),
        reconnect: Boolean(r.reconnect),
        resend: Boolean(r.resend),
        clean_jobs: Boolean(r.clean_jobs),
        empty: Boolean(r.empty),
      });
    }
  }
  return { finalByHeight, coverage, events };
}

/**
 * Fetch the inputs for the last `n` blocks ending at our active chain's tip (`blocks_best`), reusing cached finished
 * heights and scanning missing heights sequentially in chunks of at most CHUNK_HEIGHTS so Postgres stays calm.
 * Returns null when no block is stored yet (tip unknown -> fail closed).
 */
export async function getTipDisagreementInputs(n: number): Promise<TipDisagreementInputs | null> {
  const pool = getPgPool();
  const { rows: [tipRow] } = await pool.query<{ tip: number | null }>("SELECT max(height) AS tip FROM blocks_best");
  if (tipRow?.tip === null || tipRow?.tip === undefined) return null;
  const tip = Number(tipRow.tip);
  if (!Number.isFinite(tip) || tip <= 0) return null;

  const to = tip;
  const from = Math.max(1, to - n + 1);
  const cache = heightCache();

  const missing: number[] = [];
  for (let h = from; h <= to; h++) {
    const cached = cache.get(h);
    if (!cached || !cached.final) missing.push(h);
  }

  // Sequential chunk reads: never pile parallel heavy scans on the single prod Postgres instance.
  for (const chunk of chunkHeights(missing, CHUNK_HEIGHTS)) {
    const res = await readTipDisagreementChunk(chunk.from, chunk.to, tip);
    const covByH = new Map<number, HeightCoverageRow[]>();
    const evByH = new Map<number, CandidateDisagreementRow[]>();
    for (const c of res.coverage) {
      let list = covByH.get(c.height);
      if (!list) covByH.set(c.height, (list = []));
      list.push(c);
    }
    for (const e of res.events) {
      let list = evByH.get(e.height);
      if (!list) evByH.set(e.height, (list = []));
      list.push(e);
    }
    for (let h = chunk.from; h <= chunk.to; h++) {
      // A height whose own receive window and predecessor window have both closed is immutable and cached as final.
      const isFinal = Boolean(res.finalByHeight.get(h)) && Boolean(res.finalByHeight.get(Math.max(0, h - 1)));
      cache.set(h, {
        final: isFinal,
        coverage: covByH.get(h) ?? [],
        events: evByH.get(h) ?? [],
      });
    }
  }

  // Bound per-height cache size by dropping the oldest heights.
  if (cache.size > MAX_CACHED_HEIGHTS) {
    const sortedKeys = [...cache.keys()].sort((a, b) => a - b);
    for (const k of sortedKeys.slice(0, cache.size - MAX_CACHED_HEIGHTS)) cache.delete(k);
  }

  const coverage: HeightCoverageRow[] = [];
  const events: CandidateDisagreementRow[] = [];
  for (let h = from; h <= to; h++) {
    const entry = cache.get(h);
    if (!entry) continue;
    coverage.push(...entry.coverage);
    events.push(...entry.events);
  }

  return { from_height: from, to_height: to, tip_height: tip, coverage, events };
}
