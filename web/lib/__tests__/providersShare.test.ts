/**
 * The Template providers pages' server side with synthetic data (providersFixture.ts): /providers/<height> resolved to
 * its epoch (found, 404, nothing to read), the link-preview metadata (title, description, canonical, OpenGraph,
 * Twitter card), and the summary the pages share with /api/template-providers (one read for both; null instead of a
 * failure for the pages).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIRST, inputs, summary } from './providersFixture';

const hdrs = new Map<string, string>();
vi.mock('next/headers', () => ({ headers: async () => ({ get: (k: string) => hdrs.get(k) ?? null }) }));

const load = async () => summary();
const cold = () => { delete (globalThis as { __templateProvidersSummary?: unknown }).__templateProvidersSummary; };

afterEach(() => {
  hdrs.clear(); vi.unstubAllEnvs(); vi.resetModules(); vi.doUnmock('../db/template-providers'); cold();
  process.env.ENABLE_HISTORICAL_DATA = 'true';
});

describe('resolveEpoch', () => {
  it('finds the epoch of any of its heights, its range and its canonical path', async () => {
    const { resolveEpoch } = await import('../providersShare');
    const r = await resolveEpoch(String(FIRST + 700), load);
    expect(r).toMatchObject({ status: 'found', canonical: `/providers/${FIRST}`, lastFull: false });
    expect(r.status === 'found' && r.column.first).toBe(FIRST);
    expect(await resolveEpoch(String(FIRST + 2016), load)).toMatchObject({ status: 'found', canonical: `/providers/${FIRST + 2016}`, lastFull: true });
    expect(await resolveEpoch(String(FIRST + 4032 + 10), load)).toMatchObject({ status: 'found', lastFull: false });
  });

  it('tells a 404 from nothing to read', async () => {
    const { resolveEpoch } = await import('../providersShare');
    expect(await resolveEpoch('abc', load)).toEqual({ status: 'invalid' });
    expect(await resolveEpoch(String(FIRST - 1), load)).toEqual({ status: 'none' });          // an epoch that isn't counted
    expect(await resolveEpoch(String(FIRST + 3 * 2016), load)).toEqual({ status: 'none' });   // one that hasn't begun
    expect(await resolveEpoch(String(FIRST + 5), async () => null)).toEqual({ status: 'no-data', first: FIRST });
  });
});

describe('metadata', () => {
  it("names the epoch, with a canonical URL and a large-image card on the request's origin", async () => {
    const { epochMetadata, resolveEpoch } = await import('../providersShare');
    const { siteOrigin } = await import('../forksShare');
    hdrs.set('host', 'internal:3000').set('x-forwarded-host', 'example.org').set('x-forwarded-proto', 'https');
    const m = epochMetadata(await resolveEpoch(String(FIRST + 9), load), await siteOrigin());
    expect(m.title).toEqual({ absolute: 'Template providers · blocks 907,200–909,215 · stratum.work' });
    expect(m.description).toMatch(/^Blocks 907,200–909,215: 2 template providers with blocks serve 4 feeds\. One template provider serves feed-a, feed-b, feed-b2 /);
    expect(m.alternates?.canonical).toBe(`/providers/${FIRST}`);
    expect(String(m.metadataBase)).toBe('https://example.org/');
    expect(m.openGraph).toMatchObject({ url: `/providers/${FIRST}`, siteName: 'stratum.work' });
    expect(m.twitter).toMatchObject({ card: 'summary_large_image', title: 'Template providers · blocks 907,200–909,215 · stratum.work' });
    // the epoch's card, at its canonical path (route handlers, resolved against metadataBase)
    expect(m.openGraph?.images).toEqual([{ url: `/providers/${FIRST}/opengraph-image`, width: 1200, height: 630, alt: expect.any(String), type: 'image/png' }]);
    expect(m.twitter?.images).toEqual([{ url: `/providers/${FIRST}/twitter-image`, width: 1200, height: 630, alt: expect.any(String) }]);
  });

  it('a 404 (not a height, an uncounted epoch) lists no image', async () => {
    const { epochMetadata, resolveEpoch } = await import('../providersShare');
    for (const segment of ['abc', '100000']) {
      const r = await resolveEpoch(segment, load);
      expect(['invalid', 'none']).toContain(r.status);
      const m = epochMetadata(r, new URL('https://example.org'));
      expect(m.openGraph?.images).toBeUndefined();
      expect(m.twitter?.images).toBeUndefined();
    }
  });

  it('falls back to the page itself without an epoch, and the index names the page', async () => {
    const { epochMetadata, providersIndexMetadata } = await import('../providersShare');
    const m = epochMetadata({ status: 'no-data', first: FIRST }, undefined);
    expect(m.title).toEqual({ absolute: 'Template providers · stratum.work' });
    expect(m.alternates?.canonical).toBe('/providers');
    expect(m.openGraph?.images).toMatchObject([{ url: '/providers/opengraph-image' }]);   // the page's own card
    hdrs.set('host', 'localhost:3000');
    const index = await providersIndexMetadata();
    expect(index.title).toEqual({ absolute: 'Template providers · stratum.work' });
    expect(index.description).toMatch(/^Which pools share a template provider/);
    expect(index.alternates?.canonical).toBe('/providers');
    expect(String(index.metadataBase)).toBe('http://localhost:3000/');
    expect(index.openGraph?.images).toMatchObject([{ url: '/providers/opengraph-image' }]);
    expect(index.twitter?.images).toMatchObject([{ url: '/providers/twitter-image' }]);
  });
});

describe('the summary the pages read', () => {
  async function mocked(read: ReturnType<typeof vi.fn>, historical = 'true') {
    vi.resetModules(); cold();
    process.env.ENABLE_HISTORICAL_DATA = historical;
    vi.doMock('../db/template-providers', () => ({ getTemplateProviderInputs: read }));
    return { pages: await import('../providersSummary'), route: await import('../../app/api/template-providers/route') };
  }

  it('is the API route\'s: one read serves both, with every pool counted', async () => {
    const read = vi.fn().mockResolvedValue(inputs());
    const { pages, route } = await mocked(read);
    const api = await (await route.GET(new Request('http://localhost/api/template-providers'))).json();
    const page = await pages.loadProviders();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith([]);
    expect(page?.columns).toEqual(api.columns);
    // and for another bundle's copy of the module (Next.js bundles the route, the pages and the image apart)
    vi.resetModules();
    expect((await (await import('../providersSummary')).loadProviders())?.tip_height).toBe(api.tip_height);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('is null, not an error, with historical data off, nothing counted, or a failed read', async () => {
    const off = vi.fn();
    expect(await (await mocked(off, 'false')).pages.loadProviders()).toBeNull();
    expect(off).not.toHaveBeenCalled();
    const empty = { ...inputs(), counted: [] };
    expect(await (await mocked(vi.fn().mockResolvedValue(empty))).pages.loadProviders()).toBeNull();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await (await mocked(vi.fn().mockRejectedValue(new Error('db down')))).pages.loadProviders()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    const missing = Object.assign(new Error('relation "template_set_heights" does not exist'), { code: '42P01' });
    expect(await (await mocked(vi.fn().mockRejectedValue(missing))).pages.loadProviders()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);                                              // before the migration: nothing to log
    log.mockRestore();
  });
});
