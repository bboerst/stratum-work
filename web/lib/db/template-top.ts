/**
 * Postgres reads behind /api/template-top (#334): decoded template positions 1, 3, 7, and 15 per feed joined against
 * our recorded mempool (`mempool_txs`, `mempool_tx_inputs`), plus our node's fee-ordered mempool reference per closed
 * height.
 *
 * Scale & correctness rules:
 * - Every read of `templates` is guarded to at most CHUNK_HEIGHTS (24) heights, passes `height_window()`'s `(t_from,
 *   t_to)` as literal `timestamptz` parameters for TimescaleDB chunk skipping, AND joins materialized
 *   `template_height_windows($1, $2)` per height (`t.received_at BETWEEN w.w_from AND w.w_to`) so stuck re-sends
 *   outside a height's own window never join into `template_decodes`.
 * - Reference timestamps are computed strictly from timeable (non-VPN) sources (`timing_source(s.kind)`) with
 *   `blocks_best.seen_at` / `block_time` as fallback — never VPN-only receive times.
 * - Every read of `mempool_txs` and `mempool_tx_inputs` passes JS-computed literal 15-day `first_seen` bounds (never
 *   `timestamptz - interval` in SQL) so TimescaleDB prunes compressed chunks cleanly.
 * - The node mempool reference adaptively widens its candidate scan until every height in the chunk reaches 15 alive
 *   candidates (or exhausts the mempool), then fetches unconfirmed ancestor chains from `mempool_tx_inputs` so
 *   unconfirmed ancestors are inserted deepest-first before their children (matching Bitcoin Core's block assembler).
 * - All chunk reads run inside `BEGIN READ ONLY` with a bounded `SET LOCAL statement_timeout`.
 */
import { getPgPool } from "./pg";
import {
  buildHeightTemplateTop,
  medianTimeableMs,
  scannedTopCandidates,
  type DecodedHeightEntry,
  type FeedDecodeRow,
  type HeightTemplateTop,
  type MempoolParentLink,
  type MempoolTopRow,
  type TxFeeLookup,
} from "../templateTop";

export const CHUNK_HEIGHTS = 24;
/** Full 15-day lookback (> 14-day `-mempoolexpiry`), matching backend/resolver.py. */
export const MEMPOOL_LOOKBACK_MS = 15 * 86_400_000;
export const MEMPOOL_TX_AFTER_MS = 3_600_000;
export const MEMPOOL_TOP_PER_HEIGHT = 2_000;
export const MEMPOOL_TOP_MAX = 100_000;
/** Matches RESOLVER_PARENT_ROUNDS in backend/integrations/store.py (covers Bitcoin Core's 25-ancestor default). */
export const MAX_PARENT_ROUNDS = 30;
export const CHUNK_TIMEOUT_MS = 15_000;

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

/** Sorted decoded heights with `decoded_at` watermark (for cache invalidation on re-decode) in [from, to]. */
export async function getDecodedHeights(from: number, to: number): Promise<DecodedHeightEntry[]> {
  const { rows } = await getPgPool().query<{ height: number; decoded_at_ms: string }>(
    `SELECT height, (extract(epoch FROM decoded_at) * 1000)::bigint AS decoded_at_ms
       FROM template_decode_heights
      WHERE height BETWEEN $1 AND $2
      ORDER BY height`,
    [from, to],
  );
  return rows.map((r) => ({ height: Number(r.height), decoded_at_ms: Number(r.decoded_at_ms) }));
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
  if (hTo < hFrom || hTo - hFrom + 1 > CHUNK_HEIGHTS) {
    throw new RangeError(`template-top chunk span [${hFrom}, ${hTo}] exceeds CHUNK_HEIGHTS (${CHUNK_HEIGHTS})`);
  }
  const clampedTimeout = Math.max(500, Math.min(30_000, Math.round(timeoutMs)));
  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${clampedTimeout}`);

    // 1. Chunk union window (literal bounds for TimescaleDB chunk skipping) + active-chain parent hashes & fallback
    //    block times (used only when a height has no timeable non-VPN source).
    const winRes = await client.query<{ t_from: string | null; t_to: string | null }>(
      `SELECT t_from::text AS t_from, t_to::text AS t_to FROM height_window($1, $2)`,
      [hFrom, hTo],
    );
    const blkRes = await client.query<{ height: number; block_hash_int: string; fallback_ms: string }>(
      `SELECT height,
              encode(hash_from_display(encode(block_hash, 'hex')), 'hex') AS block_hash_int,
              (extract(epoch FROM coalesce(seen_at, block_time)) * 1000)::bigint AS fallback_ms
         FROM blocks_best
        WHERE height BETWEEN $1 AND $2`,
      [hFrom - 1, hTo],
    );

    const tFrom = winRes.rows[0]?.t_from;
    const tTo = winRes.rows[0]?.t_to;
    const parentByHeight = new Map<number, string>();
    const fallbackByHeight = new Map<number, number>();
    for (const r of blkRes.rows) {
      const bh = Number(r.height);
      if (bh >= hFrom - 1 && bh <= hTo - 1) parentByHeight.set(bh + 1, r.block_hash_int);
      if (bh >= hFrom && bh <= hTo) fallbackByHeight.set(bh, Number(r.fallback_ms));
    }

    if (!tFrom || !tTo) {
      await client.query("COMMIT");
      return decodedInChunk.map((h) =>
        buildHeightTemplateTop(h, [], new Map(), [], [], parentByHeight.get(h) ?? null, fallbackByHeight.get(h) ?? null),
      );
    }

    // 2. Distinct (height, feed, set) within each height's own `template_height_windows` joined to hash-verified
    //    `template_decodes`, capturing earliest timeable (non-VPN) receive time per set.
    const decRes = await client.query<{
      height: number;
      feed: string;
      verified_to: number;
      timeable_ms: string | null;
      tx1: string;
      tx3: string | null;
      tx7: string | null;
      tx15: string | null;
    }>(
      `WITH w AS MATERIALIZED (
         SELECT height, w_from, w_to FROM template_height_windows($1, $2)
       ),
       feed_sets AS (
         SELECT t.height, s.name AS feed, t.prev_hash,
                substring(t.merkle_branches FROM 1 FOR 128) AS branches,
                (length(t.merkle_branches) / 32)::smallint AS branch_count,
                min(t.received_at) FILTER (WHERE timing_source(s.kind)) AS timeable_at
           FROM templates t
           JOIN sources s ON s.id = t.source_id
           JOIN w ON w.height = t.height
                 AND t.received_at >= w.w_from
                 AND t.received_at <= w.w_to
          WHERE t.height BETWEEN $1 AND $2
            AND t.received_at >= $3::timestamptz
            AND t.received_at <= $4::timestamptz
            AND length(t.merkle_branches) > 0
            AND s.name <> ''
          GROUP BY 1, 2, 3, 4, 5
       )
       SELECT f.height, f.feed, d.verified_to,
              CASE WHEN f.timeable_at IS NULL THEN NULL
                   ELSE (extract(epoch FROM f.timeable_at) * 1000)::bigint END AS timeable_ms,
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
    for (const r of decRes.rows) {
      const h = Number(r.height);
      const row: FeedDecodeRow = {
        height: h,
        feed: r.feed,
        verified_to: Number(r.verified_to) as 1 | 3 | 7 | 15,
        timeable_received_ms: r.timeable_ms === null ? null : Number(r.timeable_ms),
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

    // Compute per-height timeable reference timestamps (with `blocks_best` fallback, never VPN-only times).
    const refTimeByHeight = new Map<number, number>();
    let minRefMs = Infinity;
    let maxRefMs = -Infinity;
    for (const h of decodedInChunk) {
      const decs = decodesByHeight.get(h);
      if (!decs || decs.length === 0) continue;
      const rt = medianTimeableMs(decs, fallbackByHeight.get(h) ?? null);
      if (rt !== null) {
        refTimeByHeight.set(h, rt);
        if (rt < minRefMs) minRefMs = rt;
        if (rt > maxRefMs) maxRefMs = rt;
      }
    }

    if (!Number.isFinite(minRefMs)) {
      await client.query("COMMIT");
      return decodedInChunk.map((h) =>
        buildHeightTemplateTop(
          h,
          decodesByHeight.get(h) ?? [],
          new Map(),
          [],
          [],
          parentByHeight.get(h) ?? null,
          fallbackByHeight.get(h) ?? null,
        ),
      );
    }

    // 3. Complete 15-day mempool reference scan (literal `first_seen` bounds for TimescaleDB chunk pruning),
    //    widening adaptively if any height in the chunk had fewer than 15 alive non-excluded candidates.
    const refLo = new Date(minRefMs - MEMPOOL_LOOKBACK_MS).toISOString();
    const refHi = new Date(maxRefMs).toISOString();
    const aliveFrom = new Date(minRefMs).toISOString();
    let limit = Math.min(MEMPOOL_TOP_PER_HEIGHT * Math.max(1, refTimeByHeight.size), MEMPOOL_TOP_MAX);
    let mempoolTop: MempoolTopRow[] = [];
    let reachedWithAncestors = new Map<string, { txid: string; first_seen_ms: number; first_seen_text: string }>();

    while (true) {
      const topRes = await client.query<{
        txid: string;
        first_seen_ms: string;
        first_seen_text: string;
        removed_at_ms: string | null;
        rate: number;
        score: number;
        ancestor_count: number | null;
        block_hash: string | null;
      }>(
        `SELECT encode(txid, 'hex') AS txid,
                (extract(epoch FROM first_seen) * 1000)::bigint AS first_seen_ms,
                first_seen::text AS first_seen_text,
                CASE WHEN removed_at IS NULL THEN NULL ELSE (extract(epoch FROM removed_at) * 1000)::bigint END AS removed_at_ms,
                fee::float8 / vsize AS rate,
                CASE WHEN ancestor_fees IS NOT NULL AND ancestor_size > 0
                     THEN ancestor_fees::float8 / ancestor_size
                     ELSE fee::float8 / vsize END AS score,
                ancestor_count,
                CASE WHEN block_hash IS NULL THEN NULL ELSE encode(block_hash, 'hex') END AS block_hash
           FROM mempool_txs
          WHERE first_seen <= $1::timestamptz
            AND first_seen >= $2::timestamptz
            AND (removed_at IS NULL OR removed_at > $3::timestamptz)
            AND vsize > 0
            AND fee IS NOT NULL
          ORDER BY score DESC NULLS LAST, txid, first_seen
          LIMIT $4`,
        [refHi, refLo, aliveFrom, limit],
      );

      mempoolTop = topRes.rows.map((r) => ({
        txid: r.txid,
        first_seen_ms: Number(r.first_seen_ms),
        first_seen_key: r.first_seen_text,
        removed_at_ms: r.removed_at_ms === null ? null : Number(r.removed_at_ms),
        rate: Number(r.rate),
        score: Number(r.score),
        ancestor_count: r.ancestor_count === null ? null : Number(r.ancestor_count),
        block_hash: r.block_hash,
      }));

      const capped = mempoolTop.length >= limit && limit < MEMPOOL_TOP_MAX;
      let exhausted = false;
      reachedWithAncestors = new Map();

      for (const [h, rt] of refTimeByHeight) {
        const scanned = scannedTopCandidates(mempoolTop, rt, parentByHeight.get(h) ?? null, 15);
        if (scanned.length < 15 && capped) {
          exhausted = true;
          break;
        }
        for (const r of scanned) {
          if ((r.ancestor_count ?? 0) > 1 && r.first_seen_key) {
            reachedWithAncestors.set(`${r.txid}:${r.first_seen_key}`, {
              txid: r.txid,
              first_seen_ms: r.first_seen_ms,
              first_seen_text: r.first_seen_key,
            });
          }
        }
      }

      if (!exhausted) break;
      limit = Math.min(limit * 4, MEMPOOL_TOP_MAX);
    }

    const txFees = new Map<string, TxFeeLookup>();
    for (const item of mempoolTop) {
      if (!txFees.has(item.txid)) {
        txFees.set(item.txid, { found: true, rate: item.rate });
      }
    }

    // 4. Fetch unconfirmed ancestor chains for reached candidates with `ancestor_count > 1` (preserving exact
    //    microsecond `first_seen::text` so `i.first_seen = c.fs` matches live ZMQ rows; literal `first_seen` bounds
    //    on `mempool_tx_inputs` and `mempool_txs`, matching backend/integrations/store.py `_RESOLVER_PARENTS`).
    const parentLinks: MempoolParentLink[] = [];
    const todoParents = new Map(reachedWithAncestors);
    const doneParents = new Set<string>();
    for (let round = 0; round < MAX_PARENT_ROUNDS; round++) {
      const batch: { txid: string; first_seen_ms: number; first_seen_text: string }[] = [];
      for (const [k, v] of todoParents) {
        if (!doneParents.has(k)) {
          doneParents.add(k);
          batch.push(v);
        }
      }
      if (batch.length === 0) break;
      let fsLo = Infinity;
      let fsHi = -Infinity;
      for (const b of batch) {
        if (b.first_seen_ms < fsLo) fsLo = b.first_seen_ms;
        if (b.first_seen_ms > fsHi) fsHi = b.first_seen_ms;
      }
      const pRes = await client.query<{
        ctx: string;
        cfs_ms: string;
        cfs_text: string;
        ptx: string;
        pfs_ms: string;
        pfs_text: string;
        prm_ms: string | null;
        pfee: string | null;
        pvsize: number | null;
        pac: number | null;
        pbh: string | null;
      }>(
        `SELECT DISTINCT
                encode(c.txid, 'hex') AS ctx,
                (extract(epoch FROM c.fs) * 1000)::bigint AS cfs_ms,
                c.fs::text AS cfs_text,
                encode(p.txid, 'hex') AS ptx,
                (extract(epoch FROM p.first_seen) * 1000)::bigint AS pfs_ms,
                p.first_seen::text AS pfs_text,
                CASE WHEN p.removed_at IS NULL THEN NULL ELSE (extract(epoch FROM p.removed_at) * 1000)::bigint END AS prm_ms,
                p.fee AS pfee,
                p.vsize AS pvsize,
                p.ancestor_count AS pac,
                CASE WHEN p.block_hash IS NULL THEN NULL ELSE encode(p.block_hash, 'hex') END AS pbh
           FROM unnest($1::bytea[], $2::timestamptz[]) AS c(txid, fs)
           JOIN mempool_tx_inputs i
             ON i.txid = c.txid AND i.first_seen = c.fs
           JOIN mempool_txs p
             ON p.txid = i.prevout_txid AND p.first_seen <= c.fs
          WHERE i.first_seen >= $3::timestamptz
            AND i.first_seen <= $4::timestamptz
            AND p.first_seen >= $5::timestamptz
            AND p.first_seen <= $4::timestamptz
            AND (p.removed_at IS NULL OR p.removed_at > $6::timestamptz)`,
        [
          batch.map((b) => Buffer.from(b.txid, "hex")),
          batch.map((b) => b.first_seen_text),
          new Date(fsLo - 1).toISOString(),
          new Date(fsHi + 1).toISOString(),
          refLo,
          aliveFrom,
        ],
      );
      for (const r of pRes.rows) {
        const pfee = r.pfee === null ? null : Number(r.pfee);
        const pvsize = r.pvsize === null ? null : Number(r.pvsize);
        const prate = pfee !== null && pvsize !== null && pvsize > 0 ? pfee / pvsize : null;
        const pfsMs = Number(r.pfs_ms);
        const pac = r.pac === null ? null : Number(r.pac);
        parentLinks.push({
          child_txid: r.ctx,
          child_first_seen_ms: Number(r.cfs_ms),
          child_first_seen_key: r.cfs_text,
          parent_txid: r.ptx,
          parent_first_seen_ms: pfsMs,
          parent_first_seen_key: r.pfs_text,
          parent_removed_at_ms: r.prm_ms === null ? null : Number(r.prm_ms),
          parent_rate: prate,
          parent_ancestor_count: pac,
          parent_block_hash: r.pbh,
        });
        if (!txFees.has(r.ptx)) {
          txFees.set(r.ptx, { found: true, rate: prate });
        }
        if ((pac ?? 0) > 1) {
          const pKey = `${r.ptx}:${r.pfs_text}`;
          if (!doneParents.has(pKey)) {
            todoParents.set(pKey, { txid: r.ptx, first_seen_ms: pfsMs, first_seen_text: r.pfs_text });
          }
        }
      }
    }

    // 5. Per-txid index probe (15-day lookback) only for decoded txids not already covered by steps 3-4.
    const missingTxids = [...allTxids].filter((tx) => !txFees.has(tx));
    if (missingTxids.length > 0) {
      const txLo = new Date(minRefMs - MEMPOOL_LOOKBACK_MS).toISOString();
      const txHi = new Date(maxRefMs + MEMPOOL_TX_AFTER_MS).toISOString();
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
      buildHeightTemplateTop(
        h,
        decodesByHeight.get(h) ?? [],
        txFees,
        mempoolTop,
        parentLinks,
        parentByHeight.get(h) ?? null,
        fallbackByHeight.get(h) ?? null,
      ),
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
