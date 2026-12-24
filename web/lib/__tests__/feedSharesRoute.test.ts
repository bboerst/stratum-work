/**
 * /api/feed-shares against a mocked read: disabled history touches no database, an empty database (or missing
 * migration table) returns 200 with an empty shares payload so pages don't emit 404s, populated results are cached,
 * and a read failure returns 500 and is not kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FeedShareInputs } from '../db/feed-shares';

async function loadRoute({
  historical = true,
  inputs = null as FeedShareInputs | null,
  error = null as (Error & { code?: string }) | null,
} = {}) {
  vi.resetModules();
  delete (globalThis as { __feedShares?: unknown }).__feedShares;
  const state = { inputs, error };
  const getFeedShareInputs = vi.fn(async () => {
    if (state.error) throw state.error;
    return state.inputs;
  });
  vi.doMock('../db/blocks', () => ({ enableHistoricalData: historical }));
  vi.doMock('../db/feed-shares', () => ({ getFeedShareInputs }));
  vi.doMock('../poolBlacklist', () => ({ blacklistedPoolNames: () => [] }));
  const route = await import('../../app/api/feed-shares/route');
  return { get: () => route.GET(), getFeedShareInputs, state };
}

afterEach(() => {
  vi.doUnmock('../db/blocks');
  vi.doUnmock('../db/feed-shares');
  vi.doUnmock('../poolBlacklist');
});

describe('GET /api/feed-shares', () => {
  it('disabled history: returns { enabled: false } without reading the database', async () => {
    const { get, getFeedShareInputs } = await loadRoute({ historical: false });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false });
    expect(getFeedShareInputs).not.toHaveBeenCalled();
  });

  it('empty database: returns 200 with empty feeds and null window bounds', async () => {
    const { get, getFeedShareInputs } = await loadRoute({ inputs: null });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await res.json()).toMatchObject({
      from_height: null,
      to_height: null,
      blocks: 0,
      feeds: [],
      not_collected: 0,
      unidentified: 0,
    });
    expect(getFeedShareInputs).toHaveBeenCalledTimes(1);
  });

  it('missing table (42P01): returns 200 with empty shares and does not cache the failure', async () => {
    const missing = Object.assign(new Error('relation "template_set_feeds" does not exist'), { code: '42P01' });
    const { get, getFeedShareInputs, state } = await loadRoute({ error: missing });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      from_height: null,
      to_height: null,
      blocks: 0,
      feeds: [],
      not_collected: 0,
      unidentified: 0,
    });
    state.error = null;
    state.inputs = {
      from_height: 100,
      to_height: 110,
      blockPools: [{ pool: 'Pool A', blocks: 11 }],
      feedPools: [{ feed: 'a-feed', pool: 'Pool A', sets: 5 }],
    };
    const next = await get();
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ from_height: 100, to_height: 110, blocks: 11 });
    expect(getFeedShareInputs).toHaveBeenCalledTimes(2);
  });

  it('serves computed feed shares and caches while fresh', async () => {
    const { get, getFeedShareInputs } = await loadRoute({
      inputs: {
        from_height: 1000,
        to_height: 3015,
        blockPools: [{ pool: 'Pool A', blocks: 1000 }, { pool: 'Unknown', blocks: 16 }],
        feedPools: [{ feed: 'a-feed', pool: 'Pool A', sets: 90 }],
      },
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      from_height: 1000,
      to_height: 3015,
      blocks: 1016,
      feeds: [{ feed: 'a-feed', pool: 'Pool A', blocks: 1000, paid_fraction: 1 }],
      not_collected: 0,
      unidentified: 16,
    });
    await get();
    expect(getFeedShareInputs).toHaveBeenCalledTimes(1);
  });

  it('unexpected database error: returns 500 and is not kept in cache', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { get, getFeedShareInputs, state } = await loadRoute({ error: new Error('statement timeout') });
    expect((await get()).status).toBe(500);
    state.error = null;
    expect((await get()).status).toBe(200);
    expect(getFeedShareInputs).toHaveBeenCalledTimes(2);
    errSpy.mockRestore();
  });
});
