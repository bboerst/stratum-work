/**
 * getMiningNotifyByHeight's cache (lib/db/mining-notify.ts): a height is cached for good only once it's final; the
 * height being mined, a future height, or one whose window is still open is cached for UNFINISHED_TTL_MS only. Before,
 * the first read was cached forever, so a page opened before a height was mined stayed empty until a restart.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LRUCache } from 'lru-cache';

// lru-cache keeps its own clock (performance.now, captured once when the dependency loads), so the expiry itself is
// lru-cache's tested behaviour; these tests check what the module asks of it: no TTL for a final height, the short
// TTL otherwise, and a read served from the cache within it.
async function load(final: boolean) {
  vi.resetModules();
  const fetchHeight = vi.fn(async (h: number) => [{ id: `${h}-${fetchHeight.mock.calls.length}`, height: h }]);
  vi.doMock('../db/postgres', () => ({
    isHeightFinal: vi.fn(async () => final),
    templatesAtHeight: fetchHeight,
  }));
  const mod = await import('../db/mining-notify');
  return { mod, fetchHeight };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../db/postgres');
});

describe('getMiningNotifyByHeight cache', () => {
  it('caches a final height for good (no TTL)', async () => {
    const { mod, fetchHeight } = await load(true);
    const set = vi.spyOn(LRUCache.prototype, 'set');
    const a = await mod.getMiningNotifyByHeight(900);
    const b = await mod.getMiningNotifyByHeight(900);
    expect(b).toBe(a);
    expect(fetchHeight).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][2]).toBeUndefined();
  });

  it('caches an unfinished height (being mined, future, window open) only for UNFINISHED_TTL_MS', async () => {
    const { mod, fetchHeight } = await load(false);
    const set = vi.spyOn(LRUCache.prototype, 'set');
    await mod.getMiningNotifyByHeight(1001);
    await mod.getMiningNotifyByHeight(1001);                    // within the TTL: served from the cache
    expect(fetchHeight).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][2]).toEqual({ ttl: mod.UNFINISHED_TTL_MS });
  });

  it('coalesces concurrent uncached reads of the same height and does not keep a failed read', async () => {
    vi.resetModules();
    let release!: (rows: { id: string; height: number }[]) => void;
    let failNext = true;
    const fetchHeight = vi.fn(() => new Promise<{ id: string; height: number }[]>((resolve, reject) => {
      if (failNext) {
        failNext = false;
        setTimeout(() => reject(new Error('transient db error')), 0);
        return;
      }
      release = resolve;
    }));
    vi.doMock('../db/postgres', () => ({
      isHeightFinal: vi.fn(async () => true),
      templatesAtHeight: fetchHeight,
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mod = await import('../db/mining-notify');

    expect(mod.getCachedMiningNotifyByHeight(777)).toBeUndefined();

    // Two concurrent requests share one failing read, and the failure is cleared so the next read succeeds.
    const [r1, r2] = await Promise.allSettled([mod.getMiningNotifyByHeight(777), mod.getMiningNotifyByHeight(777)]);
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    expect(fetchHeight).toHaveBeenCalledTimes(1);

    const p1 = mod.getMiningNotifyByHeight(777);
    const p2 = mod.getMiningNotifyByHeight(777);
    await new Promise(r => setTimeout(r, 0));
    expect(fetchHeight).toHaveBeenCalledTimes(2);
    release([{ id: '777-ok', height: 777 }]);
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe(b);
    expect(mod.getCachedMiningNotifyByHeight(777)).toBe(a);
  });
});

describe('getMiningNotifyByHeight cache budget', () => {
  // Templates whose JSON is about `chars` characters.
  async function loadSized(chars: number) {
    vi.resetModules();
    const fetchHeight = vi.fn(async (h: number) => [{ id: `${h}`, height: h, coinbase1: 'a'.repeat(chars) }]);
    vi.doMock('../db/postgres', () => ({ isHeightFinal: vi.fn(async () => true), templatesAtHeight: fetchHeight }));
    const mod = await import('../db/mining-notify');
    return { mod, fetchHeight };
  }

  it('evicts the least recently used heights once their JSON passes CACHE_MAX_JSON_CHARS', async () => {
    const { mod, fetchHeight } = await loadSized(1024 * 1024);
    // Every height final (cached for good), each about 1 MB: twice the budget's worth of heights.
    const n = Math.ceil((2 * mod.CACHE_MAX_JSON_CHARS) / (1024 * 1024));
    for (let h = 1; h <= n; h++) await mod.getMiningNotifyByHeight(h);
    expect(fetchHeight).toHaveBeenCalledTimes(n);
    await mod.getMiningNotifyByHeight(n);          // the newest: still cached
    expect(fetchHeight).toHaveBeenCalledTimes(n);
    await mod.getMiningNotifyByHeight(1);          // the oldest: evicted, read again
    expect(fetchHeight).toHaveBeenCalledTimes(n + 1);
  });

  it("keeps the budget far below a memory-constrained process's heap (it was 500 MB)", async () => {
    const { mod } = await loadSized(1);
    expect(mod.CACHE_MAX_JSON_CHARS).toBeLessThanOrEqual(64 * 1024 * 1024);
  });

  it('still caches one of the largest heights (~7,400 templates, ~13 MB of JSON)', async () => {
    const { mod, fetchHeight } = await loadSized(13 * 1024 * 1024);
    await mod.getMiningNotifyByHeight(5);
    await mod.getMiningNotifyByHeight(5);
    expect(fetchHeight).toHaveBeenCalledTimes(1);
  });
});
