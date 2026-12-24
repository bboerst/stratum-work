/**
 * Share of blocks per feed, for the live templates table (#446, #502; docs/methodology.md, "Share of blocks"). Pure,
 * unit-tested in lib/__tests__/feedShares.test.ts; read by /api/feed-shares.
 *
 * A row of the live table is a feed, and blocks are credited to pools, so the share joins the two by what the feed's
 * templates pay: per feed, the pool its templates paid in most transaction sets over its dated period inside the
 * window (template_set_feeds, counted per height by the backend with the same pool identification as blocks). Rows
 * whose coinbase pays a different identified pool than the feed's dated usual pool are left out at read time
 * (lib/foreignCoinbase.ts; NiceHash and unidentified rows are never foreign, and legitimate pool migrations switch the
 * feed's dated usual pool rather than dropping its rows). The share is that pool's blocks over the window. Several
 * feeds can pay one pool (a pool with several feeds, proxy pools): each shows that pool's share, named. A feed whose
 * templates pay no identified pool, or that has no counted sets in the window, has none.
 */
import { classifyFeedHistory, type ForeignEpisode, type ForeignFilterOptions } from "./foreignCoinbase";

/** The window: the last 2,016 blocks of our active chain, one difficulty epoch's worth. */
export const SHARE_WINDOW = 2016;

export type { ForeignEpisode };

export interface BlockPoolRow { pool: string | null; blocks: number }
export interface FeedPoolRow {
  feed: string;
  pool: string | null;
  sets: number;
  /** Block height when read per height (multi-pool feeds); omitted or null for single-pool summaries. */
  height?: number | null;
  templates?: number;
}

export interface FeedShare {
  feed: string;
  /** The pool this feed's templates paid in most sets (current dated period); null: an unidentified payer. */
  pool: string | null;
  /** That pool's blocks in the window (0 when it mined none); null with no pool. */
  blocks: number | null;
  /** Of this feed's non-foreign sets in its current dated period, the fraction paying `pool`. */
  paid_fraction: number;
  /** Counted sets left out because they paid another identified pool than the feed's dated usual pool (omitted when 0). */
  foreign_sets?: number;
  /** Maximal runs of foreign rows in the window (omitted when none; excluded pool names redacted to null). */
  foreign_episodes?: ForeignEpisode[];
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
 * Foreign rows (paying a different identified non-marketplace pool than the feed's dated usual pool) are left out of
 * `paid_fraction` and `paidPools`, and counted in `foreign_sets` / `foreign_episodes`.
 * `hidden` feeds/pools (excluded pools: the live table never shows them) are left out of `feeds` and redacted from
 * `foreign_episodes`, while still counting as collecting the non-foreign pools they pay.
 */
export function feedShares(
  window: { from_height: number; to_height: number },
  blockPools: readonly BlockPoolRow[],
  feedPools: readonly FeedPoolRow[],
  hidden: ReadonlySet<string> = new Set(),
  opts?: ForeignFilterOptions,
): FeedShares {
  const byPool = new Map<string, number>();
  let blocks = 0;
  let unidentified = 0;
  for (const r of blockPools) {
    blocks += r.blocks;
    if (r.pool === null || r.pool === UNKNOWN) unidentified += r.blocks;
    else byPool.set(r.pool, (byPool.get(r.pool) ?? 0) + r.blocks);
  }

  const hiddenLower = new Set([...hidden].map(n => n.toLowerCase()));
  const classified = classifyFeedHistory(feedPools, opts);
  const paidPools = new Set<string>();
  const feeds: FeedShare[] = [];

  for (const [feed, c] of classified) {
    for (const p of c.paidPools) paidPools.add(p);
    if (hidden.has(feed) || hiddenLower.has(feed.toLowerCase())) continue;
    const poolHidden = c.currentUsual !== null && hiddenLower.has(c.currentUsual.toLowerCase());
    const pool = poolHidden ? null : c.currentUsual;
    const entry: FeedShare = {
      feed,
      pool,
      blocks: pool === null ? null : byPool.get(pool) ?? 0,
      paid_fraction: c.keptSets > 0 ? c.currentUsualSets / c.keptSets : 0,
    };
    if (c.foreignSets > 0) {
      entry.foreign_sets = c.foreignSets;
      if (c.episodes.length > 0) {
        entry.foreign_episodes = c.episodes.map(ep => ({
          ...ep,
          pool: ep.pool !== null && hiddenLower.has(ep.pool.toLowerCase()) ? null : ep.pool,
        }));
      }
    }
    feeds.push(entry);
  }
  feeds.sort((a, b) => (a.feed < b.feed ? -1 : a.feed > b.feed ? 1 : 0));

  let notCollected = 0;
  for (const [pool, n] of byPool) if (!paidPools.has(pool)) notCollected += n;
  return { ...window, blocks, feeds, not_collected: notCollected, unidentified };
}
