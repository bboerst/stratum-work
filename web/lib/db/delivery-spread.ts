/**
 * Postgres reads behind /api/delivery-spread (lib/deliverySpread.ts; docs/methodology.md, "Delivery spread"):
 * per-connection earliest Bitcoin-parent template at each height over a bounded chunk (<= 24 heights).
 *
 * Scale & correctness rules:
 * - Reads only heights <= active-chain tip (`blocks_best`); never reads when `tip` is unknown (fail closed).
 * - Every read of `templates` is guarded to at most CHUNK_HEIGHTS (24) heights (plus 1 pre-roll height `hFrom - 1`
 *   for established-connection presence), passes `height_window()`'s `(t_from, t_to)` as literal `timestamptz`
 *   parameters for TimescaleDB chunk skipping, AND joins materialized `template_height_windows()` per height.
 * - Joins materialized `bitcoin_parents` on `(prev_hash, height - 1)` so other chains' templates never enter timing.
 * - Strictly filters all timing rows with `timing_source(s.kind)` so VPN connections (`sources.kind = 'vpn'`) NEVER
 *   enter timing comparisons; a separate lightweight count query reports excluded VPN source presence with zero
 *   timestamps.
 * - Respects `realtimeExclusion(tip)` (defense-in-depth: above-tip work of excluded pools is never returned).
 * - Uses `DISTINCT ON (t.height, t.source_id)` aligned with `templates_height_source_time (height, source_id,
 *   received_at)` without touching `coinbase1`/`coinbase2` or `templates_copies()`'s heavy window functions.
 * - Runs inside `BEGIN READ ONLY` with a bounded `SET LOCAL statement_timeout`.
 */
import { getPgPool } from "./pg";
import { connectionLabel } from "../parentKind";
import { realtimeExclusion } from "../poolBlacklist";
import { SOURCE_RANK_SQL } from "./sources";
import type { DirectFirstRow, HeightDeliveryData } from "../deliverySpread";

export const CHUNK_HEIGHTS = 24;
export const CHUNK_TIMEOUT_MS = 15_000;

interface FirstRowSql {
  height: number;
  source_id: number;
  pool: string;
  site: string;
  replica: string;
  conn: number;
  received_us: string;
  clean_jobs: boolean;
  latency_ms: number | null;
  is_empty: boolean;
  tpl_key: string;
}

interface VpnPresenceSql {
  height: number;
  pool: string;
  source_id: number;
}

/**
 * Load per-height direct-connection first rows (and VPN excluded source counts) for one bounded chunk `[hFrom, hTo]`
 * (<= CHUNK_HEIGHTS), strictly clamped `<= tip`.
 */
export async function loadDeliverySpreadChunk(
  hFrom: number,
  hTo: number,
  tip: number,
  timeoutMs = CHUNK_TIMEOUT_MS,
): Promise<HeightDeliveryData[]> {
  if (!Number.isInteger(tip) || tip < 0) {
    throw new RangeError("delivery-spread requires a known non-negative tip height");
  }
  if (hTo < hFrom || hTo - hFrom + 1 > CHUNK_HEIGHTS) {
    throw new RangeError(`delivery-spread chunk span [${hFrom}, ${hTo}] exceeds CHUNK_HEIGHTS (${CHUNK_HEIGHTS})`);
  }
  if (hTo > tip) {
    throw new RangeError(`delivery-spread chunk end ${hTo} exceeds active-chain tip ${tip}`);
  }

  const clampedTimeout = Math.max(500, Math.min(30_000, Math.round(timeoutMs)));
  const ex = realtimeExclusion(tip);
  const scanFrom = Math.max(0, hFrom - 1);
  const client = await getPgPool().connect();

  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${clampedTimeout}`);

    // 1. Literal receive-time window for TimescaleDB chunk skipping + finality per height in [hFrom, hTo].
    const [winRes, perHeightRes] = await Promise.all([
      client.query<{ t_from: string | null; t_to: string | null }>(
        `SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $2)`,
        [scanFrom, hTo],
      ),
      client.query<{ height: number; final: boolean }>(
        `SELECT height, w_to < now() AS final FROM template_height_windows($1, $2) ORDER BY height`,
        [hFrom, hTo],
      ),
    ]);

    const tFrom = winRes.rows[0]?.t_from;
    const tTo = winRes.rows[0]?.t_to;
    const finalByHeight = new Map<number, boolean>(
      perHeightRes.rows.map((r) => [Number(r.height), Boolean(r.final)]),
    );

    if (!tFrom || !tTo) {
      await client.query("COMMIT");
      return Array.from({ length: hTo - hFrom + 1 }, (_, i) => ({
        height: hFrom + i,
        final: finalByHeight.get(hFrom + i) ?? false,
        rows: [],
        vpn_sources_by_pool: {},
      }));
    }

    // 2. Direct (timeable) connections: single DISTINCT ON scan aligned with (height, source_id, received_at).
    //    Includes scanFrom = hFrom - 1 solely to compute `prev_active` for hFrom; only [hFrom, hTo] rows are emitted.
    const directRes = await client.query<FirstRowSql>(
      `WITH w AS MATERIALIZED (
         SELECT height, w_from, w_to FROM template_height_windows($1, $2)
       ),
       bp AS MATERIALIZED (
         SELECT DISTINCT prev_hash, height FROM bitcoin_parents WHERE height BETWEEN $1 - 1 AND $2 - 1
       ),
       ranked_sources AS MATERIALIZED (
         SELECT id, name, site, replica, timing_source(kind) AS timeable, ${SOURCE_RANK_SQL}::int AS conn
           FROM sources
          WHERE name <> ''
       )
       SELECT DISTINCT ON (t.height, t.source_id)
              t.height,
              t.source_id::int AS source_id,
              s.name AS pool,
              s.site,
              s.replica,
              s.conn,
              (extract(epoch FROM t.received_at) * 1000000)::bigint::text AS received_us,
              t.clean_jobs,
              t.latency_ms,
              (length(t.merkle_branches) = 0) AS is_empty,
              md5(t.prev_hash || t.merkle_branches || int8send(t.version) || int8send(t.nbits) || int8send(t.ntime)) AS tpl_key
         FROM templates t
         JOIN ranked_sources s ON s.id = t.source_id AND s.timeable
         JOIN w ON w.height = t.height AND t.received_at >= w.w_from AND t.received_at <= w.w_to
         JOIN bp ON bp.prev_hash = t.prev_hash AND bp.height = t.height - 1
        WHERE t.height BETWEEN $1 AND $2
          AND t.received_at >= $3::timestamptz
          AND t.received_at <= $4::timestamptz
          AND (($5::int IS NOT NULL AND t.height <= $5::int) OR NOT (s.name = ANY ($6::text[])))
        ORDER BY t.height, t.source_id, t.received_at, t.job_id`,
      [scanFrom, hTo, tFrom, tTo, ex.tip, ex.pools],
    );

    // 3. VPN connection presence (coverage count only — zero timestamps read or returned).
    const vpnRes = await client.query<VpnPresenceSql>(
      `WITH w AS MATERIALIZED (
         SELECT height, w_from, w_to FROM template_height_windows($1, $2)
       ),
       bp AS MATERIALIZED (
         SELECT DISTINCT prev_hash, height FROM bitcoin_parents WHERE height BETWEEN $1 - 1 AND $2 - 1
       )
       SELECT DISTINCT t.height, s.name AS pool, t.source_id::int AS source_id
         FROM templates t
         JOIN sources s ON s.id = t.source_id AND NOT timing_source(s.kind) AND s.name <> ''
         JOIN w ON w.height = t.height AND t.received_at >= w.w_from AND t.received_at <= w.w_to
         JOIN bp ON bp.prev_hash = t.prev_hash AND bp.height = t.height - 1
        WHERE t.height BETWEEN $1 AND $2
          AND t.received_at >= $3::timestamptz
          AND t.received_at <= $4::timestamptz
          AND (($5::int IS NOT NULL AND t.height <= $5::int) OR NOT (s.name = ANY ($6::text[])))`,
      [hFrom, hTo, tFrom, tTo, ex.tip, ex.pools],
    );

    await client.query("COMMIT");

    // Track which (height, source_id) sent a Bitcoin-parent template so height h checks presence at h - 1.
    const activeAt = new Map<number, Set<number>>();
    for (const r of directRes.rows) {
      const h = Number(r.height);
      let set = activeAt.get(h);
      if (!set) {
        set = new Set();
        activeAt.set(h, set);
      }
      set.add(Number(r.source_id));
    }

    const rowsByHeight = new Map<number, DirectFirstRow[]>();
    for (const r of directRes.rows) {
      const h = Number(r.height);
      if (h < hFrom || h > hTo) continue;
      const sid = Number(r.source_id);
      const item: DirectFirstRow = {
        height: h,
        source_id: sid,
        pool: r.pool,
        site: r.site,
        replica: r.replica,
        label: connectionLabel(Number(r.conn)),
        received_us: Number(r.received_us),
        clean_jobs: Boolean(r.clean_jobs),
        latency_ms: r.latency_ms === null || r.latency_ms === undefined ? null : Number(r.latency_ms),
        is_empty: Boolean(r.is_empty),
        tpl_key: r.tpl_key,
        prev_active: activeAt.get(h - 1)?.has(sid) ?? false,
      };
      const list = rowsByHeight.get(h);
      if (list) list.push(item);
      else rowsByHeight.set(h, [item]);
    }

    const vpnByHeight = new Map<number, Record<string, number[]>>();
    for (const r of vpnRes.rows) {
      const h = Number(r.height);
      let rec = vpnByHeight.get(h);
      if (!rec) {
        rec = {};
        vpnByHeight.set(h, rec);
      }
      const list = (rec[r.pool] ??= []);
      list.push(Number(r.source_id));
    }

    const out: HeightDeliveryData[] = [];
    for (let h = hFrom; h <= hTo; h++) {
      out.push({
        height: h,
        final: finalByHeight.get(h) ?? false,
        rows: rowsByHeight.get(h) ?? [],
        vpn_sources_by_pool: vpnByHeight.get(h) ?? {},
      });
    }
    return out;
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
