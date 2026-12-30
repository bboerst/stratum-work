/**
 * The read behind /api/version-bits (lib/versionBits.ts shapes it): active-chain block header versions from
 * blocks_best, grouped per 2,016-block difficulty epoch and pool into the four BIP320 rolled-bit classes.
 *
 * Excluded pools are NOT filtered here: blocks_best holds public mined on-chain blocks (history, never live work),
 * matching /api/blocks and /api/template-providers (docs/methodology.md, "Pools excluded from the live site").
 *
 * Per-epoch in-memory cache on globalThis: finished epochs rarely change (only on re-identification or deep backfill),
 * so after the first full read, refreshes re-query only the newest two epochs via the blocks_height index, with a full
 * reconciliation read once per hour. Concurrent callers share one in-flight query.
 */
import { getPgPool } from './pg';
import { EPOCH_BLOCKS, type VersionBitsPoolEpochRow } from '../versionBits';

/** Re-verify every stored epoch at least this often (catches historical Unknown re-identifications or backfills). */
const FULL_REFRESH_MS = 60 * 60_000;

interface EpochCache {
  epochs: Map<number, VersionBitsPoolEpochRow[]>;
  fullAt: number;
  inflight: Promise<VersionBitsPoolEpochRow[]> | null;
}

// On globalThis: Next.js may bundle route modules separately, and tests delete it to start cold.
const store = globalThis as { __versionBitsEpochs?: EpochCache };
function getCache(): EpochCache {
  return (store.__versionBitsEpochs ??= { epochs: new Map(), fullAt: 0, inflight: null });
}

interface SqlRow {
  epoch: number;
  pool: string;
  blocks: number;
  min_height: number;
  max_height: number;
  first_time_ms: string;
  last_time_ms: string;
  missing_version: number;
  boundary: number;
  top4: number;
  single_low: number;
}

/**
 * Aggregate blocks_best rows at heights >= minHeight into (epoch, pool) class counts.
 * Bits 13..28 sit strictly below bit 31, so ((version >> 13) & 65535) extracts the exact 16 BIP320 rolled bits
 * identically whether version is stored as signed or unsigned 32-bit in Postgres bigint.
 */
async function queryVersionBitsSince(minHeight: number): Promise<VersionBitsPoolEpochRow[]> {
  const { rows } = await getPgPool().query<SqlRow>(
    `SELECT (height / ${EPOCH_BLOCKS})::int AS epoch,
            coalesce(nullif(mining_pool->>'name', ''), 'Unknown') AS pool,
            count(*)::int AS blocks,
            min(height)::int AS min_height,
            max(height)::int AS max_height,
            (extract(epoch FROM min(block_time)) * 1000)::bigint AS first_time_ms,
            (extract(epoch FROM max(block_time)) * 1000)::bigint AS last_time_ms,
            count(*) FILTER (WHERE version IS NULL)::int AS missing_version,
            count(*) FILTER (
              WHERE version IS NOT NULL
                AND ((version >> 13) & 65535) IN (0, 7, 65528, 65535)
            )::int AS boundary,
            count(*) FILTER (
              WHERE version IS NOT NULL
                AND ((version >> 13) & 65535) > 0
                AND (((version >> 13) & 65535) & 4095) = 0
            )::int AS top4,
            count(*) FILTER (
              WHERE version IS NOT NULL
                AND ((version >> 13) & 65535) > 0
                AND ((version >> 13) & 65535) < 4096
                AND (((version >> 13) & 65535) & (((version >> 13) & 65535) - 1)) = 0
            )::int AS single_low
       FROM blocks_best
      WHERE height >= $1
      GROUP BY 1, 2
      ORDER BY 1, 2`,
    [minHeight],
  );
  return rows.map((r) => ({
    epoch: Number(r.epoch),
    pool: String(r.pool),
    blocks: Number(r.blocks),
    min_height: Number(r.min_height),
    max_height: Number(r.max_height),
    first_time_ms: Number(r.first_time_ms),
    last_time_ms: Number(r.last_time_ms),
    missing_version: Number(r.missing_version),
    boundary: Number(r.boundary),
    top4: Number(r.top4),
    single_low: Number(r.single_low),
  }));
}

function groupByEpoch(rows: VersionBitsPoolEpochRow[]): Map<number, VersionBitsPoolEpochRow[]> {
  const m = new Map<number, VersionBitsPoolEpochRow[]>();
  for (const r of rows) {
    const list = m.get(r.epoch);
    if (list) list.push(r);
    else m.set(r.epoch, [r]);
  }
  return m;
}

function flatten(epochs: Map<number, VersionBitsPoolEpochRow[]>): VersionBitsPoolEpochRow[] {
  const out: VersionBitsPoolEpochRow[] = [];
  for (const ep of [...epochs.keys()].sort((a, b) => a - b)) {
    out.push(...epochs.get(ep)!);
  }
  return out;
}

async function refreshEpochs(c: EpochCache): Promise<VersionBitsPoolEpochRow[]> {
  const now = Date.now();
  const needFull = c.epochs.size === 0 || now - c.fullAt >= FULL_REFRESH_MS;
  try {
    if (needFull) {
      const rows = await queryVersionBitsSince(0);
      c.epochs = groupByEpoch(rows);
      c.fullAt = Date.now();
      return rows;
    }
    const maxEpoch = Math.max(...c.epochs.keys());
    const sinceEpoch = Math.max(0, maxEpoch - 1);
    const tail = await queryVersionBitsSince(sinceEpoch * EPOCH_BLOCKS);
    if (tail.length === 0) {
      // Tip moved below cached tail (reorg or test database reset): fall back to a full read.
      const rows = await queryVersionBitsSince(0);
      c.epochs = groupByEpoch(rows);
      c.fullAt = Date.now();
      return rows;
    }
    const next = new Map(c.epochs);
    for (const ep of [...next.keys()]) {
      if (ep >= sinceEpoch) next.delete(ep);
    }
    for (const [ep, list] of groupByEpoch(tail)) {
      next.set(ep, list);
    }
    c.epochs = next;
    return flatten(next);
  } catch (error) {
    if (c.epochs.size > 0) {
      console.error('Version bits: refresh failed, serving last cached epochs:', error);
      return flatten(c.epochs);
    }
    throw error;
  }
}

/** Per-(epoch, pool) version-bit counts for every stored active-chain epoch. */
export function getVersionBitsRows(): Promise<VersionBitsPoolEpochRow[]> {
  const c = getCache();
  if (c.inflight) return c.inflight;
  const promise = refreshEpochs(c).finally(() => {
    if (c.inflight === promise) c.inflight = null;
  });
  c.inflight = promise;
  return promise;
}
