import { NextResponse } from 'next/server';
import { getPoolAddresses, getRecentBlockPayouts } from '@/lib/db/pools';
import { blacklistedPoolNames } from '@/lib/poolBlacklist';
import { buildPoolAddressMap, learnPoolAddresses, LEARN_WINDOW_BLOCKS, type PoolLabel } from '@/lib/poolAddresses';

export const dynamic = 'force-dynamic';

/**
 * Payout address → pool, for the coinbase output labels (#344; lib/poolAddresses.ts): the pools list's addresses,
 * plus those learned from the last LEARN_WINDOW_BLOCKS blocks' coinbases. The pools list changes once a day and a
 * block every ten minutes, so the map is read at most every 10 minutes and browsers keep it for as long.
 *
 * POOL_BLACKLIST pools are left out: the labels name the pools live work pays, and an excluded pool's name never
 * labels live work (docs/methodology.md, "Pools excluded from the live site").
 */
const CACHE_MS = 10 * 60_000;
const cache: { at: number; promise: Promise<Record<string, PoolLabel>> | null } = { at: 0, promise: null };

export async function GET() {
  const now = Date.now();
  if (!cache.promise || now - cache.at > CACHE_MS) {
    const excluded = blacklistedPoolNames();
    const promise = Promise.all([getPoolAddresses(), getRecentBlockPayouts(LEARN_WINDOW_BLOCKS)])
      .then(([pools, blocks]) => learnPoolAddresses(buildPoolAddressMap(pools, excluded), blocks, excluded));
    Object.assign(cache, { at: now, promise });
    promise.catch(() => { if (cache.promise === promise) Object.assign(cache, { at: 0, promise: null }); });
  }
  try {
    return NextResponse.json(await cache.promise!, { headers: { 'Cache-Control': `public, max-age=${CACHE_MS / 1000}` } });
  } catch (error: unknown) {
    return NextResponse.json(
      { error: 'Server error', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
