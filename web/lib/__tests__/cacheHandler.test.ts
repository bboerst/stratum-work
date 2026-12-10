import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config.mjs';
import MemoryCacheHandler from '../../cache-handler.mjs';

// A server never serves the pages prerendered at build time, when ENABLE_REDESIGN is off (#443): Next's cache is
// cache-handler.mjs, which starts empty, so each page is rendered on its first request with the server's settings.
describe('cache handler', () => {
  it('is the in-memory handler, with Next\'s own memory cache off', () => {
    expect(nextConfig.cacheHandler).toMatch(/cache-handler\.mjs$/);
    expect(nextConfig.cacheMaxMemorySize).toBe(0);
  });

  it('starts empty and returns what was set, with its cache control', async () => {
    const cache = new MemoryCacheHandler();
    expect(await cache.get('/route-cache/start-empty')).toBeNull();
    const value = { kind: 'APP_PAGE', html: 'x' };
    await cache.set('/route-cache/a', value, { cacheControl: { revalidate: 60, expire: 360 } });
    const entry = await cache.get('/route-cache/a');
    expect(entry?.value).toBe(value);
    expect(entry?.cacheControl).toEqual({ revalidate: 60, expire: 360 });
    expect(typeof entry?.lastModified).toBe('number');
  });

  it('keeps at most 1,000 entries, dropping the least recently used', async () => {
    const cache = new MemoryCacheHandler();
    for (let i = 0; i < 1000; i++) await cache.set(`/lru/${i}`, { i }, {});
    await cache.get('/lru/0'); // used: now the most recent
    await cache.set('/lru/new', { i: 'new' }, {});
    expect(await cache.get('/lru/0')).not.toBeNull();
    expect(await cache.get('/lru/1')).toBeNull();
    expect(await cache.get('/lru/new')).not.toBeNull();
  });
});
