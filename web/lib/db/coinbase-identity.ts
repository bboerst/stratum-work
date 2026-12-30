/**
 * Postgres + TimescaleDB reads behind /api/coinbase-identity (#227): per-connection hourly first/last coinbase
 * samples from raw `templates` (all connections, all chains), parsed server-side with `web/utils/coinbaseParser.ts`
 * after applying `COINBASE_REDACT` (`maskTemplate`).
 *
 * Scale & safety rules:
 * - Every read of `templates` passes literal `timestamptz` parameters for `received_at >= $1 AND received_at < $2` so
 *   TimescaleDB prunes chunks at plan time, and runs inside `BEGIN READ ONLY` with a bounded `statement_timeout`.
 * - Uses TimescaleDB `first()` / `last()` aggregates in a single pass per `(source_id, hour)` (~400 ms per compressed
 *   day, vs >5 s for multi-pass window/DISTINCT ON queries).
 * - Enforces `POOL_BLACKLIST` in SQL: excluded feeds' templates above our active-chain tip (or received after the tip
 *   block, or everywhere while the tip is unknown) are left out; historical work at or below the tip stays.
 */
import { getPgPool } from "./pg";
import { maskTemplate } from "../connectionMask";
import {
  HOUR_MS,
  identifyCoinbaseTag,
  type CompiledPoolTagRule,
  type HourConnectionEntry,
  type HourConnectionSample,
  type PoolTagRule,
} from "../coinbaseIdentity";

export const BATCH_TIMEOUT_MS = 12_000;

interface PoolTagRow {
  id: number;
  name: string;
  tags: string[] | null;
  def_tags: unknown;
  def_regexes: unknown;
}

function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.length > 0);
}

/** Pool tag and regex definitions from `pools` (`pools-v2.json`), ordered by pool id. */
export async function getPoolTagRules(): Promise<PoolTagRule[]> {
  const { rows } = await getPgPool().query<PoolTagRow>(
    `SELECT id, name, tags, definition->'tags' AS def_tags, definition->'regexes' AS def_regexes
       FROM pools
      ORDER BY id`,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    tags: [...new Set([...(Array.isArray(r.tags) ? r.tags : []), ...stringList(r.def_tags)])],
    regexes: stringList(r.def_regexes),
  }));
}

export interface TemplateTipAndBounds {
  tip_height: number | null;
  tip_ms: number | null;
  earliest_ms: number | null;
}

/**
 * Active-chain tip (height + timestamp) and earliest template timestamp without scanning `templates`:
 * reads `blocks_best` (indexed) and `timescaledb_information.chunks` (metadata, fallback `sources.first_seen_at`).
 */
export async function getTemplateTipAndBounds(): Promise<TemplateTipAndBounds> {
  const pool = getPgPool();
  const [tipRes, chunkRes] = await Promise.all([
    pool.query<{ height: number; tip_ms: string }>(
      `SELECT height, (extract(epoch FROM coalesce(seen_at, block_time)) * 1000)::bigint AS tip_ms
         FROM blocks_best
        ORDER BY height DESC, block_hash
        LIMIT 1`,
    ),
    pool
      .query<{ earliest_ms: string | null }>(
        `SELECT (extract(epoch FROM min(range_start)) * 1000)::bigint AS earliest_ms
           FROM timescaledb_information.chunks
          WHERE hypertable_name = 'templates'`,
      )
      .catch(async () =>
        pool.query<{ earliest_ms: string | null }>(
          `SELECT (extract(epoch FROM min(first_seen_at)) * 1000)::bigint AS earliest_ms FROM sources`,
        ),
      ),
  ]);
  const tipRow = tipRes.rows[0];
  let earliestMs = chunkRes.rows[0]?.earliest_ms != null ? Number(chunkRes.rows[0].earliest_ms) : null;
  if (earliestMs === null) {
    const srcRes = await pool
      .query<{ earliest_ms: string | null }>(
        `SELECT (extract(epoch FROM min(first_seen_at)) * 1000)::bigint AS earliest_ms FROM sources`,
      )
      .catch(() => ({ rows: [] as { earliest_ms: string | null }[] }));
    if (srcRes.rows[0]?.earliest_ms != null) earliestMs = Number(srcRes.rows[0].earliest_ms);
  }
  return {
    tip_height: tipRow ? Number(tipRow.height) : null,
    tip_ms: tipRow ? Number(tipRow.tip_ms) : null,
    earliest_ms: earliestMs,
  };
}

interface RawHourRow {
  source_id: number;
  feed: string;
  site: string;
  replica: string;
  hour_idx: string;
  cnt: number;
  first_ms: string;
  last_ms: string;
  first_cb1: Buffer;
  first_cb2: Buffer;
  first_en1: Buffer;
  first_en2: number;
  last_cb1: Buffer;
  last_cb2: Buffer;
  last_en1: Buffer;
  last_en2: number;
}

/** Apply `COINBASE_REDACT` / `maskTemplate` before converting coinbase parts to hex for tag identification. */
export function redactCoinbasePartsForIdentity(
  feed: string,
  cb1: Buffer,
  cb2: Buffer,
  en1: Buffer,
): { cb1Hex: string; cb2Hex: string; en1Hex: string } {
  const masked = maskTemplate({
    source_name: feed,
    coinbase1: cb1,
    coinbase2: cb2,
    extranonce1: en1,
  });
  return {
    cb1Hex: Buffer.isBuffer(masked.coinbase1) ? masked.coinbase1.toString("hex") : String(masked.coinbase1 ?? ""),
    cb2Hex: Buffer.isBuffer(masked.coinbase2) ? masked.coinbase2.toString("hex") : String(masked.coinbase2 ?? ""),
    en1Hex: typeof masked.extranonce1 === "string"
      ? masked.extranonce1
      : Buffer.isBuffer(masked.extranonce1)
        ? masked.extranonce1.toString("hex")
        : "",
  };
}

/**
 * Load hourly first/last coinbase identity samples across inclusive UTC hour indices `[loHour, hiHour]`.
 * Every requested hour index is present in the returned map (empty array when no templates arrived).
 */
export async function loadCoinbaseIdentityHours(
  loHour: number,
  hiHour: number,
  matcher: readonly CompiledPoolTagRule[],
  blacklistedPools: readonly string[],
  tipHeight: number | null,
  tipMs: number | null,
  timeoutMs = BATCH_TIMEOUT_MS,
): Promise<Map<number, HourConnectionSample[]>> {
  const fromIso = new Date(loHour * HOUR_MS).toISOString();
  const toIso = new Date((hiHour + 1) * HOUR_MS).toISOString();
  const tipIso = tipMs !== null ? new Date(tipMs).toISOString() : null;
  const clampedTimeout = Math.max(500, Math.min(30_000, Math.round(timeoutMs)));

  const out = new Map<number, HourConnectionSample[]>();
  for (let h = loHour; h <= hiHour; h++) out.set(h, []);

  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${clampedTimeout}`);

    const { rows } = await client.query<RawHourRow>(
      `SELECT t.source_id,
              s.name AS feed,
              s.site,
              s.replica,
              floor(extract(epoch FROM t.received_at) / 3600)::bigint AS hour_idx,
              count(*)::int AS cnt,
              (extract(epoch FROM min(t.received_at)) * 1000)::bigint AS first_ms,
              (extract(epoch FROM max(t.received_at)) * 1000)::bigint AS last_ms,
              first(t.coinbase1, t.received_at) AS first_cb1,
              first(t.coinbase2, t.received_at) AS first_cb2,
              first(t.extranonce1, t.received_at) AS first_en1,
              first(t.extranonce2_length, t.received_at) AS first_en2,
              last(t.coinbase1, t.received_at) AS last_cb1,
              last(t.coinbase2, t.received_at) AS last_cb2,
              last(t.extranonce1, t.received_at) AS last_en1,
              last(t.extranonce2_length, t.received_at) AS last_en2
         FROM templates t
         JOIN sources s ON s.id = t.source_id
        WHERE t.received_at >= $1::timestamptz
          AND t.received_at <  $2::timestamptz
          AND s.name <> ''
          AND (
            cardinality($3::text[]) = 0
            OR NOT (s.name = ANY($3::text[]))
            OR ($4::int IS NOT NULL AND $5::timestamptz IS NOT NULL AND t.height <= $4::int AND t.received_at <= $5::timestamptz)
          )
        GROUP BY t.source_id, s.name, s.site, s.replica, floor(extract(epoch FROM t.received_at) / 3600)::bigint
        ORDER BY hour_idx, s.name, s.site, s.replica`,
      [fromIso, toIso, blacklistedPools, tipHeight, tipIso],
    );
    await client.query("COMMIT");

    for (const r of rows) {
      const hourIdx = Number(r.hour_idx);
      const bucket = out.get(hourIdx);
      if (!bucket) continue;
      const firstMs = Number(r.first_ms);
      const lastMs = Number(r.last_ms);
      const cnt = Number(r.cnt);

      const fHex = redactCoinbasePartsForIdentity(r.feed, r.first_cb1, r.first_cb2, r.first_en1);
      const firstId = identifyCoinbaseTag(fHex.cb1Hex, fHex.en1Hex, Number(r.first_en2), fHex.cb2Hex, matcher);

      const entries: HourConnectionEntry[] = [];
      const sameBytes =
        cnt <= 1 ||
        (r.first_cb1.equals(r.last_cb1) &&
          r.first_cb2.equals(r.last_cb2) &&
          Number(r.first_en2) === Number(r.last_en2));

      if (sameBytes) {
        entries.push({
          from_ms: firstMs,
          to_ms: lastMs,
          count: cnt,
          identity: firstId.identity,
          raw_tag: firstId.identity === null && !firstId.unparsed ? firstId.rawTag : null,
          unparsed: firstId.unparsed || undefined,
        });
      } else {
        const lHex = redactCoinbasePartsForIdentity(r.feed, r.last_cb1, r.last_cb2, r.last_en1);
        const lastId = identifyCoinbaseTag(lHex.cb1Hex, lHex.en1Hex, Number(r.last_en2), lHex.cb2Hex, matcher);
        if (firstId.identity === lastId.identity && firstId.unparsed === lastId.unparsed) {
          entries.push({
            from_ms: firstMs,
            to_ms: lastMs,
            count: cnt,
            identity: firstId.identity,
            raw_tag: firstId.identity === null && !firstId.unparsed ? (firstId.rawTag ?? lastId.rawTag) : null,
            unparsed: firstId.unparsed || undefined,
          });
        } else {
          // Mid-hour switch detected between first and last template of the hour
          const midMs = Math.floor((firstMs + lastMs) / 2);
          const firstCount = Math.ceil(cnt / 2);
          const lastCount = Math.max(1, cnt - firstCount);
          entries.push({
            from_ms: firstMs,
            to_ms: Math.max(firstMs, midMs),
            count: firstCount,
            identity: firstId.identity,
            raw_tag: firstId.identity === null && !firstId.unparsed ? firstId.rawTag : null,
            unparsed: firstId.unparsed || undefined,
          });
          entries.push({
            from_ms: Math.min(lastMs, midMs + 1),
            to_ms: lastMs,
            count: lastCount,
            identity: lastId.identity,
            raw_tag: lastId.identity === null && !lastId.unparsed ? lastId.rawTag : null,
            unparsed: lastId.unparsed || undefined,
          });
        }
      }

      bucket.push({
        source_id: Number(r.source_id),
        feed: r.feed,
        site: r.site,
        replica: r.replica,
        hour_ms: hourIdx * HOUR_MS,
        entries,
      });
    }

    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
