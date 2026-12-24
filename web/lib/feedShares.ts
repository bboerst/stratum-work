/**
 * Share of blocks per feed, for the live templates table (#446; docs/methodology.md, "Share of blocks"). Pure, unit-tested in lib/__tests__/feedShares.test.ts; read by /api/feed-shares.
 *
 * A row of the live table is a feed, and blocks are credited to pools, so the share joins the two by what the feed's
 * templates pay: per feed, the pool its templates paid in most transaction sets over the window (template_set_feeds,
 * counted per height by the backend with the same pool identification as blocks). The share is that pool's blocks
 * over the window. Several feeds can pay one pool (a pool with several feeds, proxy pools): each shows that pool's
 * share, named. A feed whose templates pay no identified pool, or that has no counted sets in the window, has none.
 */

/** The window: the last 2,016 blocks of our active chain, one difficulty epoch's worth. */
export const SHARE_WINDOW = 2016;

export interface BlockPoolRow { pool: string | null; blocks: number }
export interface FeedPoolRow { feed: string; pool: string | null; sets: number }

export interface FeedShare {
  feed: string;
  /** The pool this feed's templates paid in most sets; null: an unidentified payer. */
  pool: string | null;
  /** That pool's blocks in the window (0 when it mined none); null with no pool. */
  blocks: number | null;
  /** Of this feed's sets in the window, the fraction paying `pool`. */
  paid_fraction: number;
}

export interface FeedShares {
  from_height: number | null;
  to_height: number | null;
  /** Blocks in the window (fewer than SHARE_WINDOW only near genesis or with gaps). */
  blocks: number;
  feeds: FeedShare[];
  /** Coverage: blocks whose pool no feed's templates paid in the window, and blocks of no identified pool. */
  not_collected: number;
  unidentified: number;
}

const UNKNOWN = "Unknown";

/**
 * The share rows from the window's blocks per pool (the name the pool has now) and each feed's sets per paid pool.
 * `hidden` feeds (excluded pools: the live table never shows them) are left out of `feeds` but still count as
 * collecting the pools they pay.
 */
export function feedShares(
  window: { from_height: number; to_height: number },
  blockPools: readonly BlockPoolRow[],
  feedPools: readonly FeedPoolRow[],
  hidden: ReadonlySet<string> = new Set(),
): FeedShares {
  const byPool = new Map<string, number>();
  let blocks = 0;
  let unidentified = 0;
  for (const r of blockPools) {
    blocks += r.blocks;
    if (r.pool === null || r.pool === UNKNOWN) unidentified += r.blocks;
    else byPool.set(r.pool, (byPool.get(r.pool) ?? 0) + r.blocks);
  }

  // per feed: its sets per paid pool; the most sets wins (ties: the pool name, so the answer is stable)
  const perFeed = new Map<string, Map<string | null, number>>();
  for (const r of feedPools) {
    if (r.sets <= 0) continue;
    let m = perFeed.get(r.feed);
    if (!m) perFeed.set(r.feed, (m = new Map()));
    m.set(r.pool, (m.get(r.pool) ?? 0) + r.sets);
  }
  const paidPools = new Set<string>();
  const feeds: FeedShare[] = [];
  for (const [feed, m] of perFeed) {
    let best: string | null = null;
    let bestSets = -1;
    let total = 0;
    for (const [pool, sets] of m) {
      total += sets;
      if (pool !== null) paidPools.add(pool);
      if (sets > bestSets || (sets === bestSets && (pool ?? "") < (best ?? ""))) { best = pool; bestSets = sets; }
    }
    if (!hidden.has(feed)) feeds.push({ feed, pool: best, blocks: best === null ? null : byPool.get(best) ?? 0, paid_fraction: total ? bestSets / total : 0 });
  }
  feeds.sort((a, b) => (a.feed < b.feed ? -1 : a.feed > b.feed ? 1 : 0));

  let notCollected = 0;
  for (const [pool, n] of byPool) if (!paidPools.has(pool)) notCollected += n;
  return { ...window, blocks, feeds, not_collected: notCollected, unidentified };
}
