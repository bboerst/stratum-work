/**
 * Postgres reads behind /api/template-top (#334): decoded template positions 1, 3, 7, and 15 per feed joined against
 * our recorded mempool (`mempool_txs`), plus our node's fee-ordered mempool reference per closed height.
 *
 * Scale & chunk-skipping rules:
 * - Every read of `templates` is bounded to at most CHUNK_HEIGHTS (24) heights and passes `height_window()`'s
 *   `(t_from, t_to)` as literal `timestamptz` parameters so TimescaleDB skips chunks at plan time.
 * - Every read of `mempool_txs` passes JS-computed literal `timestamptz` bounds (never `timestamptz - interval` in
 *   SQL) so TimescaleDB skips compressed chunks.
 * - All chunk reads run inside `BEGIN READ ONLY` with a bounded `SET LOCAL statement_timeout`.
 * - Only closed heights in `template_decode_heights` (<= active-chain tip) are read: history, never live work.
 */
import { getPgPool } from "./pg";
import {
  buildHeightTemplateTop,
  type FeedDecodeRow,
  type HeightTemplateTop,
  type MempoolTopRow,
  type TxFeeLookup,
} from "../templateTop";

export const CHUNK_HEIGHTS = 24;
/** Lookback for the node mempool top-N candidate scan (3 days covers high-fee top-15 txs in <0.5 s). */
export const MEMPOOL_REF_LOOKBACK_MS = 3 * 86_400_000;
/** Full lookback for missing-txid index probes (15 days > -mempoolexpiry so old mempool txs aren't miscounted). */
export const MEMPOOL_TX_LOOKBACK_MS = 15 * 86_400_000;
export const MEMPOOL_TX_AFTER_MS = 3_600_000;
export const MEMPOOL_TOP_LIMIT = 3_000;
export const CHUNK_TIMEOUT_MS = 12_000;

export interface DecodeBounds {
  min_height: number | null;
  max_height: number | null;
}

/** Highest and lowest decoded closed height stored in `template_decode_heights`. */
export async function getDecodeBounds(): Promise<DecodeBounds> {
  const { rows } = await getPgPool().query<{ min_h: number | null; max_h: number | null }>(
    `SELECT min(height) AS min_h, max(height) AS max_h FROM template_decode_heights`,
  );
  const r = rows[0];
  return {
    min_height: r?.min_h === null || r?.min_h === undefined ? null : Number(r.min_h),
    max_height: r?.max_h === null || r?.max_h === undefined ? null : Number(r.max_h),
  };
}

/** Sorted decoded heights present in `template_decode_heights` within [from, to]. */
export async function getDecodedHeights(from: number, to: number): Promise<number[]> {
  const { rows } = await getPgPool().query<{ height: number }>(
    `SELECT height FROM template_decode_heights WHERE height BETWEEN $1 AND $2 ORDER BY height`,
    [from, to],
  );
  return rows.map((r) => Number(r.height));
}

/**
 * Load and assemble immutable `HeightTemplateTop` records for one bounded chunk `[hFrom, hTo]` (<= CHUNK_HEIGHTS).
 * Uses one read-only transaction with a server-side `statement_timeout` so no chunk can hang the pool.
 */
export async function loadTemplateTopChunk(
  hFrom: number,
  hTo: number,
  decodedInChunk: readonly number[],
  timeoutMs = CHUNK_TIMEOUT_MS,
): Promise<HeightTemplateTop[]> {
  const clampedTimeout = Math.max(500, Math.min(30_000, Math.round(timeoutMs)));
  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${clampedTimeout}`);

    // 1. Height window bounds (literal values for TimescaleDB chunk skipping) + parent block hashes (internal order).
    const winRes = await client.query<{ t_from: string | null; t_to: string | null }>(
      `SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $2)`,
      [hFrom, hTo],
    );
    const parRes = await client.query<{ height: number; parent_hash: string }>(
      `SELECT height + 1 AS height, encode(hash_from_display(encode(block_hash, 'hex')), 'hex') AS parent_hash
         FROM blocks_best
        WHERE height BETWEEN $1 AND $2`,
      [hFrom - 1, hTo - 1],
    );

    const tFrom = winRes.rows[0]?.t_from;
    const tTo = winRes.rows[0]?.t_to;
    const parentByHeight = new Map<number, string>(parRes.rows.map((r) => [Number(r.height), r.parent_hash]));

    if (!tFrom || !tTo) {
      await client.query("COMMIT");
      return decodedInChunk.map((h) => buildHeightTemplateTop(h, [], new Map(), [], parentByHeight.get(h) ?? null));
    }

    // 2. Distinct (height, feed, set) joined to hash-verified `template_decodes` (positions 1, 3, 7, 15).
    const decRes = await client.query<{
      height: number;
      feed: string;
      verified_to: number;
      received_ms: string;
      tx1: string;
      tx3: string | null;
      tx7: string | null;
      tx15: string | null;
    }>(
      `WITH feed_sets AS (
         SELECT DISTINCT t.height, s.name AS feed, t.prev_hash,
                substring(t.merkle_branches FROM 1 FOR 128) AS branches,
                (length(t.merkle_branches) / 32)::smallint AS branch_count
           FROM templates t
           JOIN sources s ON s.id = t.source_id
          WHERE t.height BETWEEN $1 AND $2
            AND t.received_at >= $3::timestamptz
            AND t.received_at <= $4::timestamptz
            AND length(t.merkle_branches) > 0
            AND s.name <> ''
       )
       SELECT f.height, f.feed, d.verified_to,
              (extract(epoch FROM d.received_at) * 1000)::bigint AS received_ms,
              encode(substring(d.txids FROM 1 FOR 32), 'hex') AS tx1,
              CASE WHEN d.verified_to >= 3 THEN encode(substring(d.txids FROM 65 FOR 32), 'hex') END AS tx3,
              CASE WHEN d.verified_to >= 7 THEN encode(substring(d.txids FROM 193 FOR 32), 'hex') END AS tx7,
              CASE WHEN d.verified_to >= 15 THEN encode(substring(d.txids FROM 449 FOR 32), 'hex') END AS tx15
         FROM feed_sets f
         JOIN template_decodes d
           ON d.height = f.height
          AND d.prev_hash = f.prev_hash
          AND d.branches = f.branches
          AND d.branch_count = f.branch_count`,
      [hFrom, hTo, tFrom, tTo],
    );

    const decodesByHeight = new Map<number, FeedDecodeRow[]>();
    const allTxids = new Set<string>();
    let minRecMs = Infinity;
    let maxRecMs = -Infinity;

    for (const r of decRes.rows) {
      const h = Number(r.height);
      const receivedMs = Number(r.received_ms);
      if (receivedMs < minRecMs) minRecMs = receivedMs;
      if (receivedMs > maxRecMs) maxRecMs = receivedMs;
      const row: FeedDecodeRow = {
        height: h,
        feed: r.feed,
        verified_to: Number(r.verified_to) as 1 | 3 | 7 | 15,
        received_ms: receivedMs,
        tx1: r.tx1,
        tx3: r.tx3,
        tx7: r.tx7,
        tx15: r.tx15,
      };
      const list = decodesByHeight.get(h);
      if (list) list.push(row);
      else decodesByHeight.set(h, [row]);
      allTxids.add(row.tx1);
      if (row.tx3) allTxids.add(row.tx3);
      if (row.tx7) allTxids.add(row.tx7);
      if (row.tx15) allTxids.add(row.tx15);
    }

    if (!Number.isFinite(minRecMs)) {
      await client.query("COMMIT");
      return decodedInChunk.map((h) => buildHeightTemplateTop(h, [], new Map(), [], parentByHeight.get(h) ?? null));
    }

    // 3. Single bounded scan of `mempool_txs` for the chunk's top-scored alive transactions (node mempool reference +
    //    fast fee lookup for >90% of decoded top-15 txids). Literal timestamptz bounds keep chunk pruning intact.
    const refLo = new Date(minRecMs - MEMPOOL_REF_LOOKBACK_MS).toISOString();
    const refHi = new Date(maxRecMs).toISOString();
    const aliveFrom = new Date(minRecMs).toISOString();

    const topRes = await client.query<{
      txid: string;
      first_seen_ms: string;
      removed_at_ms: string | null;
      rate: number;
      score: number;
      block_hash: string | null;
    }>(
      `SELECT encode(txid, 'hex') AS txid,
              (extract(epoch FROM first_seen) * 1000)::bigint AS first_seen_ms,
              CASE WHEN removed_at IS NULL THEN NULL ELSE (extract(epoch FROM removed_at) * 1000)::bigint END AS removed_at_ms,
              fee::float8 / vsize AS rate,
              CASE WHEN ancestor_fees IS NOT NULL AND ancestor_size > 0
                   THEN ancestor_fees::float8 / ancestor_size
                   ELSE fee::float8 / vsize END AS score,
              CASE WHEN block_hash IS NULL THEN NULL ELSE encode(block_hash, 'hex') END AS block_hash
         FROM mempool_txs
        WHERE first_seen <= $1::timestamptz
          AND first_seen >= $2::timestamptz
          AND (removed_at IS NULL OR removed_at > $3::timestamptz)
          AND vsize > 0
          AND fee IS NOT NULL
        ORDER BY score DESC NULLS LAST, txid
        LIMIT $4`,
      [refHi, refLo, aliveFrom, MEMPOOL_TOP_LIMIT],
    );

    const mempoolTop: MempoolTopRow[] = [];
    const txFees = new Map<string, TxFeeLookup>();
    for (const r of topRes.rows) {
      const rate = Number(r.rate);
      const item: MempoolTopRow = {
        txid: r.txid,
        first_seen_ms: Number(r.first_seen_ms),
        removed_at_ms: r.removed_at_ms === null ? null : Number(r.removed_at_ms),
        rate,
        score: Number(r.score),
        block_hash: r.block_hash,
      };
      mempoolTop.push(item);
      if (!txFees.has(item.txid)) {
        txFees.set(item.txid, { found: true, rate });
      }
    }

    // 4. Per-txid index probe (15-day lookback) only for decoded txids not already covered by step 3.
    const missingTxids = [...allTxids].filter((tx) => !txFees.has(tx));
    if (missingTxids.length > 0) {
      const txLo = new Date(minRecMs - MEMPOOL_TX_LOOKBACK_MS).toISOString();
      const txHi = new Date(maxRecMs + MEMPOOL_TX_AFTER_MS).toISOString();
      const missRes = await client.query<{ txid: string; found: boolean; fee: string | null; vsize: number | null }>(
        `WITH q AS MATERIALIZED (
           SELECT h AS hex, decode(h, 'hex') AS txid FROM unnest($1::text[]) AS h
         )
         SELECT q.hex AS txid, (m.txid IS NOT NULL) AS found, m.fee, m.vsize
           FROM q
           LEFT JOIN LATERAL (
             SELECT t.txid, t.fee, t.vsize
               FROM mempool_txs t
              WHERE t.txid = q.txid
                AND t.first_seen >= $2::timestamptz
                AND t.first_seen <= $3::timestamptz
              ORDER BY t.first_seen DESC
              LIMIT 1
           ) m ON true`,
        [missingTxids, txLo, txHi],
      );
      for (const r of missRes.rows) {
        const fee = r.fee === null ? null : Number(r.fee);
        const vsize = r.vsize === null ? null : Number(r.vsize);
        const rate = r.found && fee !== null && vsize !== null && vsize > 0 ? fee / vsize : null;
        txFees.set(r.txid, { found: Boolean(r.found), rate });
      }
    }

    await client.query("COMMIT");

    return decodedInChunk.map((h) =>
      buildHeightTemplateTop(h, decodesByHeight.get(h) ?? [], txFees, mempoolTop, parentByHeight.get(h) ?? null),
    );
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
