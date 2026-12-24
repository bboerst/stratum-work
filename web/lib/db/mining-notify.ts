import { LRUCache } from 'lru-cache';
import * as pg from './postgres';
import type { MiningNotify } from './pg-mapping';

export type { MiningNotify } from './pg-mapping';

// Read environment variable and convert to boolean
// Default to true if the variable is not set
const enableHistoricalData = (process.env.ENABLE_HISTORICAL_DATA ?? 'true').toLowerCase() === 'true';

/**
 * The cache's budget, in characters of the cached templates' JSON. A cached height stays on the V8 heap, which holds
 * about 1.2x its JSON size (measured: ~4.6 MB of heap for a height of ~2,200 templates, ~16 MB for one of ~7,400), so
 * the budget has to sit well below the process's heap limit, or the cache never evicts and the process runs out of heap
 * instead: at 500 MB it could exceed the heap limit of a memory-constrained process, and every past height viewed
 * stayed until the process died. 64 MB keeps a dozen or so recent heights (a few of the largest); a height above the budget is not
 * cached at all (lru-cache skips it).
 */
export const CACHE_MAX_JSON_CHARS = 64 * 1024 * 1024;

const blockCache = new LRUCache({
  maxSize: CACHE_MAX_JSON_CHARS,
  sizeCalculation: (value: MiningNotify[]) => {
    return JSON.stringify(value).length;
  },
  allowStale: false,
  updateAgeOnGet: true,
});

const inflight = new Map<string, Promise<MiningNotify[]>>();

function cacheKeyFor(height: number, connections: 'one' | 'all'): string {
  return connections === 'all' ? `block_all_${height}` : `block_${height}`;
}

/**
 * The cached templates for a height, or undefined on a cache miss (returns [] when historical data is disabled so
 * callers skip both the database and the concurrency gate).
 */
export function getCachedMiningNotifyByHeight(
  height: number,
  connections: 'one' | 'all' = 'one',
): MiningNotify[] | undefined {
  if (!enableHistoricalData) return [];
  return blockCache.get(cacheKeyFor(height, connections)) as MiningNotify[] | undefined;
}

/**
 * A height's templates are cached for good only once they can't change any more: once the height's receive window
 * has closed (height_window().t_to, db migration 20261118000006: two hours after its block arrived; infinity above the
 * stored tip). Facts only, no block-count guess. Until then (the height being mined, a future height, one whose block
 * arrived recently) a read is cached for UNFINISHED_TTL_MS only: caching the first read for good froze a partial (or,
 * for a future height, empty) answer until the process restarted.
 */
export const UNFINISHED_TTL_MS = 15_000;

export async function isHeightFinal(height: number): Promise<boolean> {
  return pg.isHeightFinal(height);
}

/**
 * Get mining notifications for a specific block height
 * @param height Block height
 * @param connections 'one' (default): one stream per pool (R1); 'all': every connection's templates, exact copies
 *   once, each with its connections (#321)
 * @returns Array of mining notifications
 */
export async function getMiningNotifyByHeight(height: number, connections: 'one' | 'all' = 'one'): Promise<MiningNotify[]> {
  // Check the flag first
  if (!enableHistoricalData) {
    console.log('Historical data is disabled. Skipping fetch for mining notifications.');
    return []; // Return empty array if disabled
  }

  const cacheKey = cacheKeyFor(height, connections);
  const cachedRecords = blockCache.get(cacheKey) as MiningNotify[] | undefined;
  if (cachedRecords) {
    return cachedRecords;
  }

  // Coalesce concurrent uncached reads of the same height and connection mode so Postgres isn't queried twice.
  const existing = inflight.get(cacheKey);
  if (existing) {
    return existing;
  }

  const load = async (): Promise<MiningNotify[]> => {
    try {
      // If not in cache, fetch from database. Finality is checked first: a height that becomes final between the two
      // reads is then only cached briefly, never the other way round.
      const final = await isHeightFinal(height);
      const records = connections === 'all' ? await pg.templatesAtHeightAllConnections(height)
        : await fetchMiningNotifyByHeight(height);

      // Store in cache: for good if final, briefly otherwise
      blockCache.set(cacheKey, records, final ? undefined : { ttl: UNFINISHED_TTL_MS });

      return records;
    } catch (error) {
      console.error('Error fetching mining notifications:', error);
      throw error;
    }
  };

  const promise = load().finally(() => {
    if (inflight.get(cacheKey) === promise) inflight.delete(cacheKey);
  });
  inflight.set(cacheKey, promise);
  return promise;
}

/**
 * Bitcoin templates at a height, straight from the database (no cache). Used by getMiningNotifyByHeight and by the
 * realtime pre-fill (#130), which reads the height still being mined: caching that forever would freeze it.
 * Returns [] when historical data is disabled.
 */
export async function fetchMiningNotifyByHeight(height: number): Promise<MiningNotify[]> {
  if (!enableHistoricalData) return [];
  return pg.templatesAtHeight(height);
}

/** R1 over heights [from, to], in one statement (one snapshot): the realtime pre-fill. Not cached. */
export async function fetchMiningNotifyAtHeights(from: number, to: number): Promise<MiningNotify[]> {
  if (!enableHistoricalData) return [];
  return pg.templatesAtHeights(from, to);
}

/**
 * R2: every template at a height, whenever received. Used by the template details page (moved from
 * app/api/analysis-data/route.ts). Not cached.
 */
export async function getAllMiningNotifyAtHeight(height: number): Promise<MiningNotify[]> {
  return pg.allTemplatesAtHeight(height);
}

// Shape of the R4 result
export interface PoolFirstSeenData {
  poolName: string;
  firstSeenTimestamp: string;
  firstSeenLatencyMs?: number | null;
}

/**
 * R4: each pool's earliest Bitcoin template at a height, sorted by time (moved from
 * app/api/block-pool-first-seen/route.ts).
 */
export async function getFirstSeenByPool(height: number): Promise<PoolFirstSeenData[] | null> {
  return pg.firstSeenByPool(height);
}

/** R4b (#104): names of the pools with at least one Bitcoin template at a height. */
export async function getPoolNamesAtHeight(height: number): Promise<string[]> {
  return pg.poolNamesAtHeight(height);
}
