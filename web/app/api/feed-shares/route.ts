import { NextResponse } from "next/server";
// Relative imports, like the other routes, so it can be unit-tested
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getFeedShareInputs } from "../../../lib/db/feed-shares";
import { feedShares, type FeedShares } from "../../../lib/feedShares";
import { blacklistedPoolNames } from "../../../lib/poolBlacklist";

export const dynamic = "force-dynamic";

/**
 * Share of blocks per feed, for the live templates table (#446, #502; lib/feedShares.ts; docs/methodology.md,
 * "Share of blocks"):
 *
 *   GET /api/feed-shares
 *       { from_height, to_height, blocks,
 *         feeds: [{ feed, pool, blocks, paid_fraction, foreign_sets?, foreign_episodes? }],
 *         not_collected, unidentified, generated_at (ms) }   ({ enabled: false } with historical data disabled)
 *
 * A feed's share is the share of the pool its templates paid in most transaction sets over its dated period in the
 * last 2,016 blocks; rows paying another identified non-marketplace pool are left out at read time and counted in
 * `foreign_sets` / `foreign_episodes`. Excluded feeds are left out of `feeds` (the live table never shows them) and
 * excluded pool names are redacted from `foreign_episodes`, while still counting as collecting the non-foreign pools
 * they pay; the blocks of every pool count. Computed once per CACHE_MS per process (a new block moves it by at most
 * one block in 2,016), served stale while a refresh runs.
 */
const CACHE_MS = 5 * 60_000;

const EMPTY_SHARES: FeedShares = {
  from_height: null,
  to_height: null,
  blocks: 0,
  feeds: [],
  not_collected: 0,
  unidentified: 0,
};

type Body = FeedShares & { generated_at: number };
interface Entry { at: number; promise: Promise<Body>; settled: Body | null }
const store = globalThis as { __feedShares?: { current: Entry | null } };
const cache = (store.__feedShares ??= { current: null });

function refresh(now: number): Entry {
  const previous = cache.current?.settled ?? null;
  const entry: Entry = {
    at: now, settled: previous,
    promise: getFeedShareInputs().then(i => ({
      ...(i
        ? feedShares(
            { from_height: i.from_height, to_height: i.to_height },
            i.blockPools,
            i.feedPools,
            new Set(blacklistedPoolNames()),
            i.priorEpochPools?.length ? { epochContext: i.priorEpochPools } : undefined,
          )
        : EMPTY_SHARES),
      generated_at: Date.now(),
    })),
  };
  entry.promise.then(r => { entry.settled = r; }, () => { if (cache.current === entry) cache.current = previous ? { at: 0, promise: Promise.resolve(previous), settled: previous } : null; });
  cache.current = entry;
  return entry;
}

export async function GET() {
  if (!enableHistoricalData) return NextResponse.json({ enabled: false });
  try {
    const now = Date.now();
    const entry = !cache.current || now - cache.current.at > CACHE_MS ? refresh(now) : cache.current;
    const body = entry.settled ?? await entry.promise;
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // the tables aren't there yet (the web deployed before the migration): nothing counted
    if ((error as { code?: string })?.code === "42P01") {
      return NextResponse.json({ ...EMPTY_SHARES, generated_at: Date.now() }, { headers: { "Cache-Control": "public, max-age=60" } });
    }
    console.error("Error reading feed shares:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
