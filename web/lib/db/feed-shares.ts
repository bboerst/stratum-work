/**
 * The reads behind /api/feed-shares (lib/feedShares.ts): over the last SHARE_WINDOW blocks of our active chain, the
 * blocks per pool, and each feed's counted transaction sets per paid pool (template_set_feeds). Both name a pool by
 * its id's current name (pools.name), so a block and a feed's templates paying the same pool meet on one name.
 *
 * Feeds that paid more than one identified pool in the window are read per height so lib/foreignCoinbase.ts can apply
 * the dated usual-pool filter (separating episodic foreign rows from legitimate pool migrations and building foreign
 * episodes); single-pool feeds (where no foreign row is possible) are summed in SQL to keep the read small. When the
 * window starts mid-epoch (`from_height % EPOCH_BLOCKS !== 0`), the earlier slice of that first epoch
 * (`[firstEpochStart, from_height - 1]`) is also summarized per `(feed, pool)` so a short left-edge epoch slice knows
 * its full-epoch established usual pool rather than inheriting the following epoch's.
 * Every feed is read: an excluded one still collects the pool it pays (the caller leaves it out of the answer).
 */
import { getPgPool } from './pg';
import { SHARE_WINDOW, type BlockPoolRow, type FeedPoolRow } from '../feedShares';
import type { EpochContextRow } from '../foreignCoinbase';
import { EPOCH_BLOCKS } from '../templateProviders';

export interface FeedShareInputs {
  from_height: number;
  to_height: number;
  blockPools: BlockPoolRow[];
  feedPools: FeedPoolRow[];
  /** Earlier heights of `from_height`'s epoch ([firstEpochStart, from_height - 1]), when `from_height` is mid-epoch. */
  priorEpochPools?: EpochContextRow[];
}

export async function getFeedShareInputs(): Promise<FeedShareInputs | null> {
  const pool = getPgPool();
  const { rows: [tip] } = await pool.query<{ tip: number | null }>('SELECT max(height) AS tip FROM blocks_best');
  if (tip?.tip === null || tip?.tip === undefined) return null;
  const to = Number(tip.tip);
  const from = Math.max(0, to - SHARE_WINDOW + 1);
  const firstEpoch = Math.floor(from / EPOCH_BLOCKS);
  const firstEpochStart = firstEpoch * EPOCH_BLOCKS;
  const needsPrior = from > firstEpochStart;

  const [blocks, feeds, prior] = await Promise.all([
    pool.query<{ pool: string | null; blocks: string }>(
      `SELECT p.name AS pool, count(*) AS blocks
         FROM blocks_best b LEFT JOIN pools p ON p.id = b.pool_id
        WHERE b.height BETWEEN $1 AND $2 GROUP BY 1`, [from, to]),
    pool.query<{ height: number | null; feed: string; pool: string | null; sets: string; templates: string }>(
      `WITH win AS (
         SELECT f.height, f.feed, p.name AS pool, f.sets, f.templates
           FROM template_set_feeds f LEFT JOIN pools p ON p.id = f.pool_id
          WHERE f.height BETWEEN $1 AND $2
       ), multi AS (
         SELECT feed FROM win WHERE pool IS NOT NULL GROUP BY feed HAVING count(DISTINCT pool) > 1
       )
       SELECT w.height, w.feed, w.pool, w.sets::bigint AS sets, w.templates::bigint AS templates
         FROM win w JOIN multi m ON m.feed = w.feed
       UNION ALL
       SELECT NULL::int AS height, w.feed, w.pool, sum(w.sets)::bigint AS sets, sum(w.templates)::bigint AS templates
         FROM win w LEFT JOIN multi m ON m.feed = w.feed
        WHERE m.feed IS NULL
        GROUP BY w.feed, w.pool`, [from, to]),
    needsPrior
      ? pool.query<{ feed: string; pool: string | null; heights: number; sets: string; templates: string }>(
          `WITH prior AS (
             SELECT f.height, f.feed, p.name AS pool, f.sets, f.templates
               FROM template_set_feeds f LEFT JOIN pools p ON p.id = f.pool_id
              WHERE f.height BETWEEN $1 AND $2
           ), feed_h AS (
             SELECT feed, count(DISTINCT height)::int AS heights FROM prior GROUP BY feed
           )
           SELECT p.feed, p.pool, fh.heights, sum(p.sets)::bigint AS sets, sum(p.templates)::bigint AS templates
             FROM prior p JOIN feed_h fh ON fh.feed = p.feed
            GROUP BY p.feed, p.pool, fh.heights`, [firstEpochStart, from - 1])
      : Promise.resolve({ rows: [] as { feed: string; pool: string | null; heights: number; sets: string; templates: string }[] }),
  ]);
  const priorEpochPools: EpochContextRow[] = prior.rows.map(r => ({
    epoch: firstEpoch,
    feed: r.feed,
    pool: r.pool,
    heights: Number(r.heights),
    sets: Number(r.sets),
    templates: Number(r.templates),
  }));
  return {
    from_height: from,
    to_height: to,
    blockPools: blocks.rows.map(r => ({ pool: r.pool, blocks: Number(r.blocks) })),
    feedPools: feeds.rows.map(r => ({
      ...(r.height !== null ? { height: Number(r.height) } : {}),
      feed: r.feed,
      pool: r.pool,
      sets: Number(r.sets),
      templates: Number(r.templates),
    })),
    ...(priorEpochPools.length > 0 ? { priorEpochPools } : {}),
  };
}
