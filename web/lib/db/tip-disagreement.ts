/**
 * The reads behind /api/tip-disagreement (lib/tipDisagreement.ts shapes it; docs/methodology.md, "Tip disagreement").
 *
 * Scale & correctness design:
 * - Reads `templates` directly in bounded chunks of at most CHUNK_HEIGHTS (23) evaluated heights (24 heights total
 *   including predecessor h - 1), avoiding templates_copies()'s full-chunk window sorts over coinbase/merkle bytea.
 * - Fetches `template_height_windows()` first inside a `BEGIN READ ONLY` transaction with `SET LOCAL statement_timeout`,
 *   passing the chunk's `(t_from, t_to)` as literal `timestamptz` parameters so TimescaleDB prunes chunks at planning
 *   and joining materialized per-height windows (`w_from..w_to`) so stuck out-of-window templates never enter.
 * - Two-step read per chunk:
 *     1. Lightweight summary (`GROUP BY height, pool, source_id, conn, timing, is_active`) without touching bytea
 *        payload columns — produces coverage plus exact per-connection / per-pool move timestamps in ~0.5–4 s.
 *     2. Index-driven detail probe (`templates_height_source_time`) ONLY for the handful of `(source_id, height)` pairs
 *        whose `last_at` exceeds the pool's or connection's move timestamp (or that built on a stale Bitcoin parent),
 *        deriving `reconnect`, `resend`, and `delayed_copy` (exact non-empty copy seen on a sibling timeable connection
 *        before the pool moved to height h / the active parent).
 * - Joins `bitcoin_parents` and `blocks_best` so non-Bitcoin or unrecorded parents never enter.
 * - Timing & privacy boundaries:
 *     - VPN connections (`timing_source(s.kind) = false`) never set `pool_first_h` / `pool_first_active_h`, never
 *       trigger cross-connection lag, and always emit `lag_ms = NULL`.
 *     - `job_id`, `extranonce1`, coinbase bytes, `site` and `replica` never leave Postgres.
 *     - `POOL_BLACKLIST` hides live work only (heights above our tip, or everywhere when tip is unknown: fail closed).
 */
import { getPgPool } from "./pg";
import { SOURCE_RANK_SQL } from "./sources";
import { excludedAt, realtimeExclusion } from "../poolBlacklist";
import {
  CHUNK_HEIGHTS,
  type CandidateDisagreementRow,
  type DisagreementKind,
  type HeightCoverageRow,
} from "../tipDisagreement";

export const CHUNK_TIMEOUT_MS = 15_000;

interface SummaryRowSql {
  height: number;
  pool: string;
  source_id: number;
  conn: number;
  timing: boolean;
  is_active: boolean;
  first_us: string;
  last_us: string;
  first_ts: string;
  last_ts: string;
  templates: number;
}

interface CandidateRowSql {
  height: number;
  pool: string;
  conn: number;
  timing: boolean;
  kind: DisagreementKind;
  reverted: boolean;
  lag_ms: string | null;
  reconnect: boolean;
  resend: boolean;
  delayed_copy: boolean;
  clean_jobs: boolean;
  empty: boolean;
}

export interface TipDisagreementChunkResult {
  finalByHeight: Map<number, boolean>;
  coverage: HeightCoverageRow[];
  events: CandidateDisagreementRow[];
}

interface SuspectSpec {
  source_id: number;
  tpl_height: number;
  eval_height: number;
  pool: string;
  conn: number;
  timing: boolean;
  mode: "old_tip" | "stale_parent";
  cutoff_ts: string;
  ref_pool_first_ts: string | null;
  conn_first_ts: string | null;
}

/** Active chain tip from `blocks_best`, or null when no blocks are stored yet. */
export async function getActiveTipHeight(): Promise<number | null> {
  const { rows } = await getPgPool().query<{ tip: number | null }>("SELECT max(height) AS tip FROM blocks_best");
  const tip = rows[0]?.tip;
  if (tip === null || tip === undefined) return null;
  const n = Number(tip);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Load one bounded chunk `[chunkFrom, chunkTo]` (at most CHUNK_HEIGHTS = 23 evaluated heights, scanning
 * `[Math.max(0, chunkFrom - 1), chunkTo]` so every h -> h - 1 transition is evaluated) inside one read-only
 * transaction with a bounded `statement_timeout`.
 */
export async function readTipDisagreementChunk(
  chunkFrom: number,
  chunkTo: number,
  tip: number | null,
  timeoutMs = CHUNK_TIMEOUT_MS,
): Promise<TipDisagreementChunkResult> {
  if (chunkTo < chunkFrom || chunkTo - chunkFrom + 1 > CHUNK_HEIGHTS) {
    throw new RangeError(
      `tip-disagreement chunk span [${chunkFrom}, ${chunkTo}] exceeds CHUNK_HEIGHTS (${CHUNK_HEIGHTS})`,
    );
  }
  const scanFrom = Math.max(0, chunkFrom - 1);
  const ex = realtimeExclusion(tip);
  // Fail closed when tip is unknown or chunkTo exceeds tip; at mined heights <= tip every pool is history.
  const excludePools = excludedAt(ex, chunkTo);
  const clampedTimeout = Math.max(500, Math.min(30_000, Math.round(timeoutMs)));

  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${clampedTimeout}`);

    // Step 1: per-height receive windows + literal union bounds (t_from, t_to) for TimescaleDB chunk skipping.
    const { rows: winRows } = await client.query<{
      height: number;
      final: boolean;
      t_from: string | null;
      t_to: string | null;
    }>(
      `SELECT w.height, (w.w_to < now()) AS final,
              (min(w.w_from) OVER ())::text AS t_from,
              (max(w.w_to) OVER ())::text AS t_to
         FROM template_height_windows($1::int, $2::int) w
        ORDER BY w.height`,
      [scanFrom, chunkTo],
    );
    const win = winRows[0];
    const finalByHeight = new Map<number, boolean>();
    for (const r of winRows) finalByHeight.set(Number(r.height), Boolean(r.final));
    if (!win?.t_from || !win?.t_to) {
      await client.query("COMMIT");
      return { finalByHeight, coverage: [], events: [] };
    }

    // Step 2: lightweight per-(height, pool, source_id, is_active) summary — no bytea payloads or full sorts.
    const { rows: summaryRows } = await client.query<SummaryRowSql>(
      `WITH active_blocks AS (
         SELECT DISTINCT ON (b.height) b.height,
                stratum_prev_hash_to_block_hash(b.block_hash) AS prev_hash
           FROM blocks_best b
          WHERE b.height BETWEEN $1::int - 1 AND $2::int - 1
          ORDER BY b.height, b.seen_at ASC NULLS LAST, b.block_time, b.block_hash
       ),
       bp AS MATERIALIZED (
         SELECT DISTINCT p.prev_hash, p.height,
                EXISTS (
                  SELECT 1 FROM active_blocks ab
                   WHERE ab.height = p.height AND ab.prev_hash = p.prev_hash
                ) AS is_active
           FROM bitcoin_parents p
          WHERE p.height BETWEEN $1::int - 1 AND $2::int - 1
       ),
       win AS MATERIALIZED (
         SELECT height, w_from, w_to
           FROM template_height_windows($1::int, $2::int)
       ),
       src AS MATERIALIZED (
         SELECT id, name AS pool, timing_source(kind) AS timing,
                ${SOURCE_RANK_SQL}::int AS conn
           FROM sources
          WHERE name <> '' AND NOT (name = ANY ($5::text[]))
       )
       SELECT t.height, s.pool, t.source_id::int AS source_id, s.conn, s.timing, bp.is_active,
              (extract(epoch FROM min(t.received_at)) * 1000000)::bigint::text AS first_us,
              (extract(epoch FROM max(t.received_at)) * 1000000)::bigint::text AS last_us,
              min(t.received_at)::text AS first_ts,
              max(t.received_at)::text AS last_ts,
              count(*)::int AS templates
         FROM templates t
         JOIN src s ON s.id = t.source_id
         JOIN bp ON bp.prev_hash = t.prev_hash AND bp.height = t.height - 1
         JOIN win w ON w.height = t.height AND t.received_at >= w.w_from AND t.received_at <= w.w_to
        WHERE t.height BETWEEN $1::int AND $2::int
          AND t.received_at >= $3::timestamptz
          AND t.received_at <= $4::timestamptz
        GROUP BY t.height, s.pool, t.source_id, s.conn, s.timing, bp.is_active`,
      [scanFrom, chunkTo, win.t_from, win.t_to, excludePools],
    );

    // Derive coverage, per-connection first times, per-pool timeable first times, and suspect (source_id, height) pairs.
    interface TimePoint {
      us: bigint;
      ts: string;
    }
    const minPt = (a: TimePoint | null, b: TimePoint): TimePoint => (a === null || b.us < a.us ? b : a);

    const covMap = new Map<string, { height: number; pool: string; timed: Set<number>; vpn: Set<number>; templates: number }>();
    const connFirst = new Map<string, { any: TimePoint | null; active: TimePoint | null }>();
    const poolFirst = new Map<string, { any: TimePoint | null; active: TimePoint | null }>();
    // Per (source_id, height): max last_us across all parents (for old_tip) and across stale parents (for stale_parent)
    const connSpan = new Map<
      string,
      {
        source_id: number;
        height: number;
        pool: string;
        conn: number;
        timing: boolean;
        anyLastUs: bigint;
        staleLastUs: bigint | null;
      }
    >();

    for (const r of summaryRows) {
      const h = Number(r.height);
      const sid = Number(r.source_id);
      const conn = Number(r.conn);
      const timing = Boolean(r.timing);
      const isActive = Boolean(r.is_active);
      const firstPt: TimePoint = { us: BigInt(r.first_us), ts: r.first_ts };
      const lastUs = BigInt(r.last_us);
      const templates = Number(r.templates);

      if (h >= chunkFrom && h <= chunkTo) {
        const ck = `${h}:${r.pool}`;
        let c = covMap.get(ck);
        if (!c) {
          c = { height: h, pool: r.pool, timed: new Set(), vpn: new Set(), templates: 0 };
          covMap.set(ck, c);
        }
        if (timing) c.timed.add(sid);
        else c.vpn.add(sid);
        c.templates += templates;
      }

      const cfk = `${sid}:${h}`;
      let cf = connFirst.get(cfk);
      if (!cf) {
        cf = { any: null, active: null };
        connFirst.set(cfk, cf);
      }
      cf.any = minPt(cf.any, firstPt);
      if (isActive) cf.active = minPt(cf.active, firstPt);

      if (timing) {
        const pfk = `${r.pool}:${h}`;
        let pf = poolFirst.get(pfk);
        if (!pf) {
          pf = { any: null, active: null };
          poolFirst.set(pfk, pf);
        }
        pf.any = minPt(pf.any, firstPt);
        if (isActive) pf.active = minPt(pf.active, firstPt);
      }

      let sp = connSpan.get(cfk);
      if (!sp) {
        sp = {
          source_id: sid,
          height: h,
          pool: r.pool,
          conn,
          timing,
          anyLastUs: lastUs,
          staleLastUs: isActive ? null : lastUs,
        };
        connSpan.set(cfk, sp);
      } else {
        if (lastUs > sp.anyLastUs) sp.anyLastUs = lastUs;
        if (!isActive && (sp.staleLastUs === null || lastUs > sp.staleLastUs)) sp.staleLastUs = lastUs;
      }
    }

    const coverage: HeightCoverageRow[] = [...covMap.values()].map((c) => ({
      height: c.height,
      pool: c.pool,
      timed_conns: c.timed.size,
      vpn_conns: c.vpn.size,
      templates: c.templates,
    }));

    const suspects: SuspectSpec[] = [];
    for (const sp of connSpan.values()) {
      // 1) Old-tip check: template at sp.height evaluated against evalHeight = sp.height + 1
      const evalNext = sp.height + 1;
      if (evalNext >= chunkFrom && evalNext <= chunkTo) {
        const pf = poolFirst.get(`${sp.pool}:${evalNext}`)?.any ?? null;
        const cf = connFirst.get(`${sp.source_id}:${evalNext}`)?.any ?? null;
        const crossHit = sp.timing && pf !== null && sp.anyLastUs > pf.us;
        const revHit = cf !== null && sp.anyLastUs > cf.us;
        if (crossHit || revHit) {
          const cutoff =
            crossHit && revHit ? (pf!.us <= cf!.us ? pf!.ts : cf!.ts) : crossHit ? pf!.ts : cf!.ts;
          suspects.push({
            source_id: sp.source_id,
            tpl_height: sp.height,
            eval_height: evalNext,
            pool: sp.pool,
            conn: sp.conn,
            timing: sp.timing,
            mode: "old_tip",
            cutoff_ts: cutoff,
            ref_pool_first_ts: pf?.ts ?? null,
            conn_first_ts: cf?.ts ?? null,
          });
        }
      }

      // 2) Stale-parent check: non-active Bitcoin parent at sp.height evaluated against active parent at sp.height
      if (sp.staleLastUs !== null && sp.height >= chunkFrom && sp.height <= chunkTo) {
        const pf = poolFirst.get(`${sp.pool}:${sp.height}`)?.active ?? null;
        const cf = connFirst.get(`${sp.source_id}:${sp.height}`)?.active ?? null;
        const crossHit = sp.timing && pf !== null && sp.staleLastUs > pf.us;
        const revHit = cf !== null && sp.staleLastUs > cf.us;
        if (crossHit || revHit) {
          const cutoff =
            crossHit && revHit ? (pf!.us <= cf!.us ? pf!.ts : cf!.ts) : crossHit ? pf!.ts : cf!.ts;
          suspects.push({
            source_id: sp.source_id,
            tpl_height: sp.height,
            eval_height: sp.height,
            pool: sp.pool,
            conn: sp.conn,
            timing: sp.timing,
            mode: "stale_parent",
            cutoff_ts: cutoff,
            ref_pool_first_ts: pf?.ts ?? null,
            conn_first_ts: cf?.ts ?? null,
          });
        }
      }
    }

    if (suspects.length === 0) {
      await client.query("COMMIT");
      return { finalByHeight, coverage, events: [] };
    }

    // Step 3: index-driven detail probe ONLY for suspect (source_id, tpl_height) pairs — computes reconnect, resend,
    // and delayed_copy (exact non-empty copy seen on a sibling timeable connection before ref_pool_first_ts).
    const { rows: candRows } = await client.query<CandidateRowSql>(
      `WITH active_blocks AS (
         SELECT DISTINCT ON (b.height) b.height,
                stratum_prev_hash_to_block_hash(b.block_hash) AS prev_hash
           FROM blocks_best b
          WHERE b.height BETWEEN $1::int - 1 AND $2::int - 1
          ORDER BY b.height, b.seen_at ASC NULLS LAST, b.block_time, b.block_hash
       ),
       bp AS MATERIALIZED (
         SELECT DISTINCT p.prev_hash, p.height,
                EXISTS (
                  SELECT 1 FROM active_blocks ab
                   WHERE ab.height = p.height AND ab.prev_hash = p.prev_hash
                ) AS is_active
           FROM bitcoin_parents p
          WHERE p.height BETWEEN $1::int - 1 AND $2::int - 1
       ),
       win AS MATERIALIZED (
         SELECT height, w_from, w_to
           FROM template_height_windows($1::int, $2::int)
       ),
       suspects AS MATERIALIZED (
         SELECT *
           FROM unnest(
             $5::int[],
             $6::int[],
             $7::int[],
             $8::text[],
             $9::int[],
             $10::boolean[],
             $11::text[],
             $12::timestamptz[],
             $13::timestamptz[],
             $14::timestamptz[]
           ) AS q(
             source_id, tpl_height, eval_height, pool, conn, timing, mode,
             cutoff_ts, ref_pool_first_ts, conn_first_ts
           )
       ),
       cands AS MATERIALIZED (
         SELECT q.eval_height AS height,
                q.tpl_height,
                q.pool,
                q.source_id,
                q.conn,
                q.timing,
                q.mode,
                q.ref_pool_first_ts,
                q.conn_first_ts,
                w.w_from,
                t.received_at,
                t.job_id,
                t.prev_hash,
                t.version,
                t.nbits,
                t.ntime,
                t.clean_jobs,
                t.extranonce1,
                t.merkle_branches,
                coalesce(octet_length(t.merkle_branches), 0) = 0 AS empty
           FROM suspects q
           JOIN win w ON w.height = q.tpl_height
           JOIN templates t
             ON t.height = q.tpl_height
            AND t.source_id = q.source_id
            AND t.received_at >= $3::timestamptz
            AND t.received_at <= $4::timestamptz
            AND t.received_at >= w.w_from
            AND t.received_at <= w.w_to
            AND t.received_at > q.cutoff_ts
           JOIN bp ON bp.prev_hash = t.prev_hash AND bp.height = t.height - 1
          WHERE (q.mode = 'old_tip' OR NOT bp.is_active)
            AND (
              (q.timing AND q.ref_pool_first_ts IS NOT NULL AND t.received_at > q.ref_pool_first_ts)
              OR (q.conn_first_ts IS NOT NULL AND t.received_at > q.conn_first_ts)
            )
       )
       SELECT c.height,
              c.pool,
              c.conn,
              c.timing,
              CASE
                WHEN c.mode = 'stale_parent' THEN 'stale_parent'
                WHEN c.conn_first_ts IS NOT NULL AND c.received_at > c.conn_first_ts THEN 'reversion'
                ELSE 'old_tip'
              END AS kind,
              (c.conn_first_ts IS NOT NULL AND c.received_at > c.conn_first_ts) AS reverted,
              CASE
                WHEN NOT c.timing THEN NULL::bigint
                WHEN c.conn_first_ts IS NOT NULL AND c.received_at > c.conn_first_ts
                  THEN round(extract(epoch FROM (c.received_at - c.conn_first_ts)) * 1000)::bigint
                WHEN c.ref_pool_first_ts IS NOT NULL
                  THEN round(extract(epoch FROM (c.received_at - c.ref_pool_first_ts)) * 1000)::bigint
                ELSE NULL::bigint
              END AS lag_ms,
              EXISTS (
                SELECT 1 FROM (
                  SELECT r.extranonce1
                    FROM templates r
                    JOIN bp bp2 ON bp2.prev_hash = r.prev_hash AND bp2.height = r.height - 1
                    JOIN win w2 ON w2.height = r.height AND r.received_at >= w2.w_from AND r.received_at <= w2.w_to
                   WHERE r.height BETWEEN $1::int AND $2::int
                     AND r.source_id = c.source_id
                     AND r.received_at >= $3::timestamptz
                     AND r.received_at <= c.received_at
                     AND (r.received_at < c.received_at OR r.job_id < c.job_id)
                   ORDER BY r.received_at DESC, r.job_id DESC
                   LIMIT 1
                ) prev WHERE prev.extranonce1 IS DISTINCT FROM c.extranonce1
              ) AS reconnect,
              EXISTS (
                SELECT 1
                  FROM templates r
                 WHERE r.height = c.tpl_height
                   AND r.source_id = c.source_id
                   AND r.received_at >= $3::timestamptz
                   AND r.received_at >= c.w_from
                   AND r.received_at <= c.received_at
                   AND (r.received_at < c.received_at OR r.job_id < c.job_id)
                   AND r.prev_hash = c.prev_hash
                   AND (
                     (r.job_id = c.job_id AND r.ntime = c.ntime)
                     OR r.ntime > c.ntime
                     OR (r.ntime = c.ntime AND NOT c.clean_jobs)
                   )
              ) AS resend,
              (NOT c.empty AND c.ref_pool_first_ts IS NOT NULL AND EXISTS (
                SELECT 1
                  FROM sources src2
                  JOIN templates s2
                    ON s2.height = c.tpl_height
                   AND s2.source_id = src2.id
                   AND s2.received_at >= $3::timestamptz
                   AND s2.received_at <= $4::timestamptz
                   AND s2.received_at >= c.w_from
                   AND s2.received_at < c.ref_pool_first_ts
                 WHERE src2.name = c.pool
                   AND timing_source(src2.kind)
                   AND src2.id <> c.source_id
                   AND s2.prev_hash = c.prev_hash
                   AND s2.merkle_branches = c.merkle_branches
                   AND s2.version = c.version
                   AND s2.nbits = c.nbits
                   AND s2.ntime = c.ntime
              )) AS delayed_copy,
              c.clean_jobs,
              c.empty
         FROM cands c
        ORDER BY c.height, c.pool, c.conn, c.received_at`,
      [
        scanFrom,
        chunkTo,
        win.t_from,
        win.t_to,
        suspects.map((s) => s.source_id),
        suspects.map((s) => s.tpl_height),
        suspects.map((s) => s.eval_height),
        suspects.map((s) => s.pool),
        suspects.map((s) => s.conn),
        suspects.map((s) => s.timing),
        suspects.map((s) => s.mode),
        suspects.map((s) => s.cutoff_ts),
        suspects.map((s) => s.ref_pool_first_ts),
        suspects.map((s) => s.conn_first_ts),
      ],
    );

    await client.query("COMMIT");

    const events: CandidateDisagreementRow[] = candRows.map((r) => ({
      height: Number(r.height),
      pool: r.pool,
      conn: Number(r.conn),
      timing: Boolean(r.timing),
      kind: r.kind,
      reverted: Boolean(r.reverted),
      lag_ms: r.lag_ms === null ? null : Number(r.lag_ms),
      reconnect: Boolean(r.reconnect),
      resend: Boolean(r.resend),
      delayed_copy: Boolean(r.delayed_copy),
      clean_jobs: Boolean(r.clean_jobs),
      empty: Boolean(r.empty),
    }));

    return { finalByHeight, coverage, events };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback error on broken connection */
    }
    throw err;
  } finally {
    client.release();
  }
}
