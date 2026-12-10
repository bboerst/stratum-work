/**
 * The reads behind /api/feed-shares (lib/feedShares.ts): over the last SHARE_WINDOW blocks of our active chain, the
 * blocks per pool, and each feed's counted transaction sets per paid pool (template_set_feeds). Both name a pool by
 * its id's current name (pools.name), so a block and a feed's templates paying the same pool meet on one name.
 * Every feed is read: an excluded one still collects the pool it pays (the caller leaves it out of the answer).
 */
import { getPgPool } from './pg';
import { SHARE_WINDOW, type BlockPoolRow, type FeedPoolRow } from '../feedShares';

export interface FeedShareInputs { from_height: number; to_height: number; blockPools: BlockPoolRow[]; feedPools: FeedPoolRow[] }

export async function getFeedShareInputs(): Promise<FeedShareInputs | null> {
  const pool = getPgPool();
  const { rows: [tip] } = await pool.query<{ tip: number | null }>('SELECT max(height) AS tip FROM blocks_best');
  if (tip?.tip === null || tip?.tip === undefined) return null;
  const to = Number(tip.tip);
  const from = Math.max(0, to - SHARE_WINDOW + 1);
  const [blocks, feeds] = await Promise.all([
    pool.query<{ pool: string | null; blocks: string }>(
      `SELECT p.name AS pool, count(*) AS blocks
         FROM blocks_best b LEFT JOIN pools p ON p.id = b.pool_id
        WHERE b.height BETWEEN $1 AND $2 GROUP BY 1`, [from, to]),
    pool.query<{ feed: string; pool: string | null; sets: string }>(
      `SELECT f.feed, p.name AS pool, sum(f.sets) AS sets
         FROM template_set_feeds f LEFT JOIN pools p ON p.id = f.pool_id
        WHERE f.height BETWEEN $1 AND $2 GROUP BY 1, 2`, [from, to]),
  ]);
  return {
    from_height: from,
    to_height: to,
    blockPools: blocks.rows.map(r => ({ pool: r.pool, blocks: Number(r.blocks) })),
    feedPools: feeds.rows.map(r => ({ feed: r.feed, pool: r.pool, sets: Number(r.sets) })),
  };
}
