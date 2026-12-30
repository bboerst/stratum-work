import { getPgPool } from './pg';
import { reverseHex, type ChainBlock, type RecordedBlock } from '../offMempool';

/**
 * Reads behind /api/off-mempool (#328): active-chain blocks, the mempool recorder's rows for them, its resyncs, and
 * one block's off-mempool positions. All bounded by height or by time (first_seen + removed_at on mempool_txs).
 *
 * mempool_* hashes are in internal byte order, blocks' in display order: the join is done here by reversing the
 * hex (hash_from_display() per row in SQL costs ~50 us a block).
 */

/** Lookback on first_seen before a resync: default -mempoolexpiry is 14 days, so open stays entered within 15 days. */
export const RESYNC_LOOKBACK_MS = 15 * 86_400_000;
/** Width of one chunked first_seen scan of mempool_txs (~1.5 s uncompressed / ~1.8 s compressed on production). */
export const RESYNC_CHUNK_MS = 5 * 86_400_000;
/** Per-chunk server-side statement_timeout (ms) so no resync scan can hang for the pool's 30 s limit. */
export const RESYNC_CHUNK_TIMEOUT_MS = 8_000;

/** The first height the recorder wrote (null: no record yet). */
export async function getRecordFrom(): Promise<number | null> {
  const { rows } = await getPgPool().query<{ height: number | null }>(
    `SELECT height FROM mempool_blocks WHERE event = 'connect' AND height IS NOT NULL ORDER BY seen_at LIMIT 1`,
  );
  return rows[0]?.height ?? null;
}

export async function getChainBlocks(from: number, to: number): Promise<ChainBlock[]> {
  const { rows } = await getPgPool().query<{ height: number; hash: string; pool: string | null; time_s: string }>(
    `SELECT height, encode(block_hash, 'hex') AS hash, mining_pool->>'name' AS pool,
            extract(epoch FROM block_time)::bigint AS time_s
       FROM blocks_best WHERE height BETWEEN $1 AND $2 ORDER BY height`,
    [from, to],
  );
  return rows.map((r) => ({ height: Number(r.height), hash: r.hash, pool: r.pool || 'Unknown', time_s: Number(r.time_s) }));
}

/** The recorder's first connect row of each block in the height range, keyed by display-order hash. */
export async function getRecordedBlocks(from: number, to: number): Promise<Map<string, RecordedBlock>> {
  const { rows } = await getPgPool().query<{ hash: string; seen_ms: string; tx_count: number; off_mempool: number | null; checked: boolean }>(
    `SELECT DISTINCT ON (block_hash) encode(block_hash, 'hex') AS hash,
            (extract(epoch FROM seen_at) * 1000)::bigint AS seen_ms, tx_count, off_mempool, off_mempool_checked AS checked
       FROM mempool_blocks WHERE event = 'connect' AND height BETWEEN $1 AND $2 ORDER BY block_hash, seen_at`,
    [from, to],
  );
  const out = new Map<string, RecordedBlock>();
  for (const r of rows) {
    const hash = reverseHex(r.hash);
    out.set(hash, {
      hash,
      seen_ms: Number(r.seen_ms),
      tx_count: Number(r.tx_count),
      off_mempool: r.off_mempool === null ? null : Number(r.off_mempool),
      checked: r.checked,
    });
  }
  return out;
}

export interface MempoolSyncsResult {
  /** Earliest `finished_at` (ms) recorded in `mempool_syncs`, or null if empty / migration pending. */
  firstSyncMs: number | null;
  /** Sorted `finished_at` timestamps (ms) in `[since_ms, beforeMs)`. */
  times: number[];
}

/**
 * Sync completion timestamps recorded directly in `mempool_syncs` (#331). Returns `{ firstSyncMs: null, times: [] }`
 * when the table is empty or the migration has not yet run (`42P01`), so callers fall back cleanly to scanning
 * `mempool_txs` (`removed_src = 'resync'`).
 */
export async function getMempoolSyncs(since_ms: number, beforeMs?: number): Promise<MempoolSyncsResult> {
  const params: number[] = [since_ms];
  const conds = [`finished_at >= to_timestamp($1 / 1000.0)`];
  if (beforeMs !== undefined) {
    params.push(beforeMs);
    conds.push(`finished_at < to_timestamp($${params.length} / 1000.0)`);
  }
  try {
    const { rows } = await getPgPool().query<{ first_ms: string | null; times: (string | number)[] }>(
      `SELECT (SELECT (extract(epoch FROM min(finished_at)) * 1000)::bigint FROM mempool_syncs) AS first_ms,
              COALESCE(
                ARRAY(
                  SELECT (extract(epoch FROM finished_at) * 1000)::bigint
                    FROM mempool_syncs
                   WHERE ${conds.join(' AND ')}
                   ORDER BY finished_at
                ),
                ARRAY[]::bigint[]
              ) AS times`,
      params,
    );
    const row = rows[0];
    if (!row || row.first_ms === null) return { firstSyncMs: null, times: [] };
    return {
      firstSyncMs: Number(row.first_ms),
      times: (row.times ?? []).map(Number),
    };
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === '42P01') {
      return { firstSyncMs: null, times: [] };
    }
    throw err;
  }
}

export interface ResyncQueryOptions {
  /** Upper bound (exclusive, ms) on first_seen so TimescaleDB prunes chunks to one bounded slice. */
  firstSeenToMs?: number;
  /** Per-query server-side statement_timeout (ms), clamped to [100, 30_000]. */
  timeoutMs?: number;
}

/**
 * When the recorder resynced in [since_ms, beforeMs): each sync closes the rows of transactions that left while it
 * wasn't following, all at the sync's time (removed_src = 'resync'). A sync that closed nothing leaves no trace here.
 *
 * `removed_src` is not indexed on `mempool_txs`, so scans prune hypertable chunks via `first_seen` and run parallel
 * seq scans (uncompressed) or columnar scans (compressed) at ~1.5–1.8 s per 5-day slice. Callers scan in 5-day
 * `first_seen` chunks (caching immutable chunks > 15 days old) and pass a per-chunk `timeoutMs` so no scan can hit
 * the pool's 30 s statement timeout or starve the 5-connection pool.
 */
export async function getResyncTimes(
  since_ms: number,
  firstSeenFromMs: number = since_ms - RESYNC_LOOKBACK_MS,
  beforeMs?: number,
  opts: ResyncQueryOptions = {},
): Promise<number[]> {
  const timeoutMs = Math.max(100, Math.min(30_000, Math.round(opts.timeoutMs ?? RESYNC_CHUNK_TIMEOUT_MS)));
  const firstSeenToMs = opts.firstSeenToMs;

  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    const conds = [
      `removed_src = 'resync'`,
      `removed_at >= to_timestamp($1 / 1000.0)`,
      `first_seen >= to_timestamp($2 / 1000.0)`,
    ];
    const params: number[] = [since_ms, firstSeenFromMs];
    if (firstSeenToMs !== undefined) {
      params.push(firstSeenToMs);
      conds.push(`first_seen < to_timestamp($${params.length} / 1000.0)`);
    }
    if (beforeMs !== undefined) {
      params.push(beforeMs);
      conds.push(`removed_at < to_timestamp($${params.length} / 1000.0)`);
    }
    const { rows } = await client.query<{ ms: string }>(
      `SELECT DISTINCT (extract(epoch FROM removed_at) * 1000)::bigint AS ms
         FROM mempool_txs
        WHERE ${conds.join(' AND ')}`,
      params,
    );
    await client.query('COMMIT');
    return rows.map((r) => Number(r.ms)).sort((a, b) => a - b);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore rollback error on broken connection */ }
    throw err;
  } finally {
    client.release();
  }
}

/** The off-mempool positions (1 = first after the coinbase) of the active-chain block at a height. */
export async function getOffPositions(height: number): Promise<number[]> {
  const { rows } = await getPgPool().query<{ position: number }>(
    `SELECT o.position FROM blocks_best b
       JOIN mempool_offmempool o ON o.block_hash = hash_from_display(encode(b.block_hash, 'hex'))
      WHERE b.height = $1 ORDER BY o.position`,
    [height],
  );
  return rows.map((r) => Number(r.position));
}
