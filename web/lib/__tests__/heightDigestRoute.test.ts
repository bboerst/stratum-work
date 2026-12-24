/**
 * /api/height-digest and /llms/height/<h> against mocked database functions, on the synthetic scenario: both serve one
 * digest, the excluded-pool rule (POOL_BLACKLIST: left out above our tip, kept at or below it), the per-client budget
 * of past heights, what is read again and when, and that neither output carries anything of a template but counts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode } from '../unknownParents';
import type { MidHeightTemplateRow } from '../midHeightChanges';
import {
  FEEDS, H, NOW, hashOf, scenario, seenAt, targetMatch, type Scenario,
} from './heightDigestSynthetic';

interface Options {
  scenario?: Scenario;
  tip?: number | null;
  blacklist?: string;
  historical?: boolean;
  episodes?: Partial<Episode>[];
  midHeightRows?: MidHeightTemplateRow[];
  fail?: boolean;
}

async function load({ scenario: s = scenario(), tip = H, blacklist = '', historical = true, episodes = [], midHeightRows = [], fail = false }: Options = {}) {
  vi.resetModules();
  delete (globalThis as { __heightDigest?: unknown }).__heightDigest;
  vi.stubEnv('POOL_BLACKLIST', blacklist);
  const state = { tip, fail };
  // a height is final two hours after its block: here, every height below the tip
  const getHeightWindows = vi.fn(async (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => (
    { height: from + i, final: state.tip !== null && from + i < state.tip, t_from: '2026-12-06 06:00:00+00', t_to: 'infinity' })));
  const getTemplateCounts = vi.fn(async (from: number, to: number) => {
    if (state.fail) throw new Error('database down');
    return s.rows.filter(r => r.height >= from && r.height <= to);
  });
  const getDigestBlocks = vi.fn(async (from: number, to: number) => s.blocks.filter(b => b.height >= from && b.height <= to));
  const getStaleBlocksAt = vi.fn(async () => [{ height: H - 1, hash: hashOf(H - 1, 'e'), pool: 'Pool Two' }]);
  const m = targetMatch();
  const getDigestMatchRows = vi.fn(async () => m.matches.map((x, i) => ({
    block_hash: m.hash, pool: x.pool, conn: x.connection === 'a' ? 1 : 2, source_id: i + 1, first_us: x.first_us, n_rows: '1', branches: 12,
    match_depth: 12, full_match: true, coinbase_prefix: x.coinbase === 'coinbase', coinbase_suffix: x.coinbase === 'coinbase', coinbase_layout: true })));
  const getMidHeightRows = vi.fn(async () => midHeightRows);
  const getMatchBlocks = vi.fn(async (height: number) => (s.blocks.some(b => b.height === height)
    ? [{ block_hash: hashOf(height), pool: 'Pool One', seen_ms: String(seenAt(height)), branches: 12, coinbase_known: true }] : []));
  const getHighestBlock = vi.fn(async () => (state.tip === null ? null : { height: state.tip }));
  const getSummary = vi.fn(async () => ({ enabled: true, supported: true, tip_height: state.tip, episodes }));
  vi.doMock('../db/height-digest', () => ({ getHeightWindows, getTemplateCounts, getDigestBlocks, getStaleBlocksAt, getDigestMatchRows, getMidHeightRows }));
  vi.doMock('../db/block-template-matches', () => ({ getMatchBlocks }));
  vi.doMock('../db/blocks', () => ({ enableHistoricalData: historical, getHighestBlock }));
  vi.doMock('../forksSummary', () => ({ getSummary }));
  vi.doMock('../forksShare', () => ({ siteOrigin: async () => new URL('https://example.org') }));
  (await import('../heightRateLimit')).resetHeightLimitForTests();
  const api = await import('../../app/api/height-digest/route');
  const page = await import('../../app/llms/height/[height]/route');
  const request = (path: string, ip?: string) => new Request(`http://internal:3000${path}`, ip ? { headers: { 'cf-connecting-ip': ip } } : undefined);
  const json = (height: number | string, ip?: string) => api.GET(request(`/api/height-digest?height=${height}`, ip));
  const text = (height: number | string, ip?: string) =>
    page.GET(request(`/llms/height/${height}`, ip), { params: Promise.resolve({ height: String(height) }) });
  return { json, text, state, db: { getHeightWindows, getTemplateCounts, getDigestBlocks, getDigestMatchRows, getMidHeightRows, getMatchBlocks, getHighestBlock, getSummary } };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const m of ['../db/height-digest', '../db/block-template-matches', '../db/blocks', '../forksSummary', '../forksShare']) vi.doUnmock(m);
  delete (globalThis as { __heightDigest?: unknown }).__heightDigest;
});

const episode = (pools: string[], parent = hashOf(H - 1, 'e')): Partial<Episode> => ({
  parent, height: H, heights: [H], kind: 'stale', pools: pools.map(pool => ({ pool, connections: ['a'], templates: 5 })),
  templates: 5 * pools.length, first_ms: seenAt(H - 1) + 1000, last_ms: seenAt(H - 1) + 61_000, duration_ms: 60_000,
});

describe('GET /api/height-digest and /llms/height/<h>', () => {
  it('serve one digest: a few KB of JSON, and the same facts as text/plain', async () => {
    const { json, text } = await load({ episodes: [episode(['Lambda'])] });
    const res = await json(H);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      height: H, tip_height: H, generated_at: NOW, state: 'mined', final: false,
      block: { hash: hashOf(H), pool: 'Pool One', match: { state: 'verified' } },
      baseline: { from_height: H - 20, to_height: H - 1, heights: 20 }, departures: [],
      forks: { tip_height: H, episodes: [{ kind: 'stale', feeds: ['Lambda'], templates: 5, link: `/forks/${H}` }] },
      links: { page: `/height/${H}`, text: `/llms/height/${H}`, forks: `/forks/${H}` },
    });
    expect(body.feeds.map((f: { feed: string }) => f.feed).sort()).toEqual(FEEDS.map(f => f.feed).sort());
    expect(body.block.match.feeds.map((f: { feed: string }) => f.feed)).toEqual(['Alpha', 'Beta']);
    expect(JSON.stringify(body).length).toBeLessThan(6000);

    const page = await text(H);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const md = await page.text();
    expect(md.startsWith('# Block height 900,100 on stratum.work\n')).toBe(true);
    expect(md).toContain('https://example.org/height/900100');           // the site's origin, not the request's
    expect(md).toContain(`https://example.org/forks/${H}`);
    expect(md).not.toContain('internal:3000');
    expect(Buffer.byteLength(md)).toBeLessThan(10_000);
  });

  it('"last" is the active chain\'s tip, on both', async () => {
    const { json, text } = await load();
    expect((await (await json('last')).json()).height).toBe(H);
    const page = await text('last');
    expect(await page.text()).toContain('# Block height 900,100');
    expect(page.headers.get('cache-control')).toBe('public, max-age=15');
  });

  it('refuse what is not a height, as JSON and as text', async () => {
    const { json, text, db } = await load();
    for (const bad of ['', 'abc', '0', '-5', '1.5', '9999999999']) expect((await json(bad)).status, bad).toBe(400);
    const page = await text('abc');
    expect(page.status).toBe(400);
    expect(page.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await page.text()).toContain('https://example.org/llms/height/last');
    expect(db.getTemplateCounts).not.toHaveBeenCalled();
  });

  it('touch no database when historical data is disabled', async () => {
    const { json, text, db } = await load({ historical: false });
    expect(await (await json(H)).json()).toEqual({ enabled: false });
    const page = await text(H);
    expect(page.status).toBe(404);
    expect(await page.text()).toContain('https://example.org/llms.txt');
    for (const f of Object.values(db)) expect(f).not.toHaveBeenCalled();
  });

  it('answer 500 when a read fails, and try again on the next request', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { json, text, state } = await load({ fail: true });
    expect((await json(H)).status).toBe(500);
    const page = await text(H);
    expect(page.status).toBe(500);
    expect(page.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    state.fail = false;
    expect((await json(H)).status).toBe(200);
    error.mockRestore();
  });

  it('serve nothing of a template but counts and times', async () => {
    const { json, text } = await load({ episodes: [episode(['Lambda'])] });
    for (const body of [await (await json(H)).text(), await (await text(H)).text()]) {
      expect(body).not.toMatch(/extranonce|job_?id|coinbase1|coinbase2|coinbase_tx|merkle_branches/i);
    }
  });

  it('surfaces rare mid-height changes in both JSON and text and hides excluded feeds above the tip', async () => {
    const midHeightRows: MidHeightTemplateRow[] = [
      { feed: 'Alpha', source_id: 1, version: 0x20000000, coinbase1: '', coinbase2: '', extranonce1_len: 4, extranonce2_length: 8 },
      { feed: 'Alpha', source_id: 1, version: 0x20000010, coinbase1: '', coinbase2: '', extranonce1_len: 4, extranonce2_length: 8 },
      { feed: 'Beta', source_id: 2, version: 0x20000000, coinbase1: '', coinbase2: '', extranonce1_len: 4, extranonce2_length: 8 },
      { feed: 'Beta', source_id: 2, version: 0x20000004, coinbase1: '', coinbase2: '', extranonce1_len: 4, extranonce2_length: 8 },
    ];
    const { json, text } = await load({ scenario: scenario(FEEDS, null, 300_000), tip: H - 1, blacklist: 'Beta', midHeightRows });
    const body = await (await json(H)).json();
    expect(body.departures).toEqual([
      { kind: 'mid_height_change', feed: 'Alpha', what: 'version', values: ['0x20000000', '0x20000010'], distinct: 2, connections: 1 },
    ]);
    const md = await (await text(H)).text();
    expect(md).toContain('The Alpha feed changed block version mid-height (observed): `0x20000000` -> `0x20000010`');
    expect(md).not.toMatch(/beta/i);
  });
});

describe('pools excluded from the live site (POOL_BLACKLIST)', () => {
  // no block at H yet: the tip is H - 1 and H is the work being handed out now
  const mining = () => scenario(FEEDS, null, 300_000);
  const episodes = [episode(['Beta']), episode(['Alpha', 'Beta'], hashOf(H - 1, 'f'))];

  it('above our tip, an excluded pool\'s feed is in neither output; the others are', async () => {
    const { json, text } = await load({ scenario: mining(), tip: H - 1, blacklist: 'Beta', episodes });
    const body = await (await json(H)).text();
    const page = await (await text(H)).text();
    for (const out of [body, page]) {
      expect(out).not.toMatch(/beta/i);
      expect(out).toContain('Alpha');
    }
    const d = JSON.parse(body);
    expect(d.state).toBe('being_mined');
    expect(d.feeds).toHaveLength(FEEDS.length - 1);
    expect(d.pairs.map((p: { feeds: string[] }) => p.feeds)).toEqual([['Eta', 'Theta']]);
    // an episode only the excluded feed was in is gone; the other keeps its other feed
    expect(d.forks.episodes.map((e: { feeds: string[] }) => e.feeds)).toEqual([['Alpha']]);
    expect(d.baseline.feeds.median).toBe(FEEDS.length - 1);
  });

  it('without the blacklist the same height names it (the test reaches it)', async () => {
    const { json, text } = await load({ scenario: mining(), tip: H - 1, episodes });
    expect(await (await json(H)).text()).toContain('"Beta"');
    expect(await (await text(H)).text()).toContain('| Beta |');
  });

  it('at or below our tip it is history and included, like the other analysis routes', async () => {
    const { json, text } = await load({ blacklist: 'Beta', episodes });
    const d = await (await json(H)).json();
    expect(d.feeds.map((f: { feed: string }) => f.feed)).toContain('Beta');
    expect(d.block.match.feeds.map((f: { feed: string }) => f.feed)).toEqual(['Alpha', 'Beta']);
    expect(d.pairs.map((p: { feeds: string[] }) => p.feeds)).toContainEqual(['Alpha', 'Beta']);
    expect(d.forks.episodes.map((e: { feeds: string[] }) => e.feeds)).toEqual([['Alpha', 'Beta'], ['Beta']]);
    expect(await (await text(H)).text()).toContain('| Beta |');
  });

  it('while the tip is unknown it is left out of every height (fail closed)', async () => {
    const { json } = await load({ tip: null, blacklist: 'Beta', episodes });
    const body = await (await json(H)).text();
    expect(body).not.toMatch(/beta/i);
    expect(JSON.parse(body)).toMatchObject({ tip_height: null });
    expect(JSON.parse(body).feeds).toHaveLength(FEEDS.length - 1);
  });
});

describe('the budget of past heights per client (HEIGHT_RATE_LIMIT)', () => {
  it('is shared by both outputs and with the other per-height routes; the tip is free', async () => {
    vi.stubEnv('HEIGHT_RATE_LIMIT', '2');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { json, text } = await load();
    const ip = '203.0.113.7';
    expect((await json(H - 5, ip)).status).toBe(200);
    expect((await text(H - 5, ip)).status).toBe(200);       // the same height again: free
    expect((await text(H - 6, ip)).status).toBe(200);
    const refused = await json(H - 7, ip);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    const page = await text(H - 8, ip);
    expect(page.status).toBe(429);
    expect(page.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(page.headers.get('retry-after')).toBe(refused.headers.get('retry-after'));
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).toMatch(/^Too many past heights from this client; try again in \d+ s\./);
    // the tip, by its number or as "last", and another client
    expect((await json(H, ip)).status).toBe(200);
    expect((await text('last', ip)).status).toBe(200);
    expect((await json(H - 7, '198.51.100.9')).status).toBe(200);
    warn.mockRestore();
  });

  it('is off by default', async () => {
    const { json } = await load();
    for (let h = H - 9; h < H; h++) expect((await json(h, '203.0.113.7')).status).toBe(200);
  });
});

describe('what is read, and when', () => {
  it('one computation serves both outputs, and reads 22 heights in one statement', async () => {
    const { json, text, db } = await load();
    await json(H);
    await text(H);
    await json(H);
    expect(db.getTemplateCounts.mock.calls.map(c => c.slice(0, 2))).toEqual([[H - 21, H]]);
    expect(db.getHeightWindows).toHaveBeenCalledTimes(1);
    expect(db.getDigestBlocks.mock.calls).toEqual([[H - 21, H, H]]);
    expect(db.getDigestMatchRows).toHaveBeenCalledTimes(1);
    expect(db.getSummary).toHaveBeenCalledTimes(1);
  });

  it('a height that can still change is read again after 15 s: that height alone, the closed ones are kept', async () => {
    const { json, db } = await load();
    const first = await json(H);
    expect(first.headers.get('cache-control')).toBe('public, max-age=15');
    vi.setSystemTime(NOW + 14_000);
    await json(H);
    expect(db.getTemplateCounts).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 16_000);
    const again = await (await json(H)).json();
    expect(again.generated_at).toBe(NOW + 16_000);
    expect(db.getTemplateCounts.mock.calls.map(c => c.slice(0, 2))).toEqual([[H - 21, H], [H, H]]);
  });

  it('a closed height is kept 5 minutes, and its templates are never counted twice', async () => {
    const { json, db } = await load();
    const first = await json(H - 1);
    expect(first.headers.get('cache-control')).toBe('public, max-age=300');
    expect((await first.json()).final).toBe(true);
    expect(db.getTemplateCounts.mock.calls.map(c => c.slice(0, 2))).toEqual([[H - 22, H - 1]]);
    vi.setSystemTime(NOW + 200_000);
    await json(H - 1);
    expect(db.getDigestBlocks).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 301_000);
    // computed again (its block's merkle path or a fork episode may have been filled in): the blocks are read, not the templates
    expect((await (await json(H - 1)).json()).generated_at).toBe(NOW + 301_000);
    expect(db.getDigestBlocks).toHaveBeenCalledTimes(2);
    expect(db.getTemplateCounts).toHaveBeenCalledTimes(1);
    expect(db.getDigestMatchRows).toHaveBeenCalledTimes(1);   // a verified match of a closed height is kept too
  });

  it('a closed height whose block has no merkle path yet is counted again: which templates match it can still change', async () => {
    const s = scenario();
    s.rows = s.rows.map(r => (r.kind === 'block' && r.height === H - 3 ? { ...r, sets: null } : r));
    const { json, db } = await load({ scenario: s });
    expect((await (await json(H - 1)).json()).baseline.match.unknown).toBe(1);
    vi.setSystemTime(NOW + 301_000);
    await json(H - 1);
    expect(db.getTemplateCounts.mock.calls.map(c => c.slice(0, 2))).toEqual([[H - 22, H - 1], [H - 3, H - 3]]);
  });

  it('the next height reads only what is new', async () => {
    const { json, db } = await load();
    await json(H - 1);
    await json(H);
    // H - 22 … H - 1 are closed and in memory: only H is counted
    expect(db.getTemplateCounts.mock.calls.map(c => c.slice(0, 2))).toEqual([[H - 22, H - 1], [H, H]]);
  });
});
