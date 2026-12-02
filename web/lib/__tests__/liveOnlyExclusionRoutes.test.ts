/**
 * POOL_BLACKLIST hides live work (and the height page's full-template table): these analysis routes keep an excluded pool at a mined height (at or below our
 * tip) and leave it out above the tip, or everywhere while the tip is unknown (fail closed). Mocked reads; the real
 * database version is pgExclusionInvariant.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const TIP = 100_000;

async function load(route: string, tip: number | null, blacklist = 'Hidden') {
  vi.resetModules();
  vi.stubEnv('POOL_BLACKLIST', blacklist);
  vi.stubEnv('EXTRANONCE1_MASK_KEY', 'live-only-key');
  const notify = (pool: string) => ({ pool_name: pool, height: 0, job_id: `j-${pool}`, timestamp: '1000', extranonce1: 'c0ffee01',
    coinbase1: '', coinbase2: '', merkle_branches: [], version: '20000000', nbits: '17034219', ntime: '66000000', clean_jobs: true });
  vi.doMock('../db/blocks', () => ({ enableHistoricalData: true, getHighestBlock: vi.fn(async () => (tip === null ? null : { height: tip })) }));
  vi.doMock('../db/mining-notify', () => ({
    getMiningNotifyByHeight: vi.fn(async () => [notify('P'), notify('Hidden')]),
    getFirstSeenByPool: vi.fn(async () => [{ poolName: 'P', timestamp: 1 }, { poolName: 'Hidden', timestamp: 2 }]),
    getPoolNamesAtHeight: vi.fn(async () => ['P', 'Hidden']),
  }));
  vi.doMock('../db/pools', () => ({
    getAllPools: vi.fn(async () => [{ id: 1, name: 'P' }, { id: 2, name: 'Hidden' }]),
    getPoolAddresses: vi.fn(async () => [{ name: 'P', addresses: ['addr-p'] }, { name: 'Hidden', addresses: ['addr-h'] }]),
    // three blocks each: 'Hidden' would teach addr-hl, and P's addr-pl is learned
    getRecentBlockPayouts: vi.fn(async () => [1, 2, 3].flatMap(() => [
      { pool: 'P', tagged: true, addresses: ['addr-pl'] }, { pool: 'Hidden', tagged: true, addresses: ['addr-hl'] }])),
  }));
  const m = await import(`../../app/api/${route}/route`);
  return async (qs = '') => {
    const res: Response = await m.GET(new NextRequest(`http://test/api/${route}${qs}`));
    return { status: res.status, body: await res.json() };
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const p of ['../db/blocks', '../db/mining-notify', '../db/pools']) vi.doUnmock(p);
});

const pools = (rows: { pool_name?: string; poolName?: string; name?: string }[]) => rows.map(r => r.pool_name ?? r.poolName ?? r.name);

describe('POOL_BLACKLIST is live-only', () => {
  it('/api/block-pool-first-seen: keeps the pool at or below our tip, leaves it out above it or with no tip', async () => {
    const get = await load('block-pool-first-seen', TIP);
    expect(pools((await get(`?height=${TIP}`)).body)).toEqual(['P', 'Hidden']);
    expect(pools((await get(`?height=${TIP - 500}`)).body)).toEqual(['P', 'Hidden']);
    expect(pools((await get(`?height=${TIP + 1}`)).body)).toEqual(['P']);
    const blind = await load('block-pool-first-seen', null);
    expect(pools((await blind(`?height=${TIP - 500}`)).body)).toEqual(['P']);
  });

  // The height page's template table shows every template in full, like the realtime table: the pool is left out at
  // every height, mined or not (#301)
  it('/api/mining-notify: leaves the pool out at every height', async () => {
    const get = await load('mining-notify', TIP);
    for (const h of [TIP - 500, TIP, TIP + 1]) expect(pools((await get(`?height=${h}`)).body)).toEqual(['P']);
  });

  // Every connection's templates (#321): the same rule, and the parameter reaches the read
  it('/api/mining-notify?connections=all: leaves the pool out at every height, asks for every connection', async () => {
    const get = await load('mining-notify', TIP);
    for (const h of [TIP - 500, TIP, TIP + 1]) expect(pools((await get(`?height=${h}&connections=all`)).body)).toEqual(['P']);
    const { getMiningNotifyByHeight } = await import('../db/mining-notify');
    expect(vi.mocked(getMiningNotifyByHeight)).toHaveBeenLastCalledWith(TIP + 1, 'all');
    await get(`?height=${TIP}&connections=bogus`);
    expect(vi.mocked(getMiningNotifyByHeight)).toHaveBeenLastCalledWith(TIP, 'one');
  });

  // The coinbase output labels (#344) name the pool live work pays: an excluded pool's name never labels it
  it('/api/pool-addresses: leaves the pool out of the address map, at any tip', async () => {
    for (const tip of [TIP, null]) {
      const get = await load('pool-addresses', tip);
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ 'addr-p': { pool: 'P' }, 'addr-pl': { pool: 'P', blocks: 3 } });
    }
    const all = await load('pool-addresses', TIP, '');
    expect((await all()).body).toEqual({
      'addr-p': { pool: 'P' }, 'addr-h': { pool: 'Hidden' }, 'addr-pl': { pool: 'P', blocks: 3 }, 'addr-hl': { pool: 'Hidden', blocks: 3 },
    });
  });

  it('/api/pools: every pool definition (reference data, not live work)', async () => {
    const get = await load('pools', TIP);
    expect(pools((await get()).body)).toEqual(['P', 'Hidden']);
  });
});
