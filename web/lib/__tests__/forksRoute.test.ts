/**
 * /api/forks (and its alias /api/unknown-parents) against mocked database functions: disabled history touches no database, parameter
 * validation (parent, range, the legacy 90d / 1y values), POOL_BLACKLIST passed to every read, the range passed to
 * the summary read with its heights (blocks, tip_height, from_height), the summary cache per range (one read per
 * period, served stale while a refresh runs, a failure not kept), the drill-in looked up in its range's summary and
 * cached, the table-or-live choice (the live read only for the default range while the backend's table is empty), the
 * range's cutoff as a block count, the episode assembly (draftEpisodes / finishEpisodes), stale parents' episodes
 * (kind 'stale' from the recorded fact; their read: one bounded branch per stale block), and the invalid-coinbase
 * findings (a badge on the episodes at that height, else a row of its own; an excluded pool kept, a finding on a best block is history).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DrillRows, EpisodeFactsSql, EpisodePoolSql, InvalidCoinbaseFlagSql, ParentVersionsSql } from '../db/unknown-parents';
import type { EpochGroupInputs } from '../db/template-providers';

const P1 = '00'.repeat(10) + '12'.repeat(22);   // meets the target of BITS
const BITS = 0x17034219;
const TIP = 900_010;
const poolRow = (o: Partial<EpisodePoolSql> = {}): EpisodePoolSql => ({
  parent: P1, pool: 'P', n: '3', first_ms: '1000', last_ms: '5000', from_ms: '1000', to_ms: '5000', auxpow: '0', conns: [1],
  heights: { 900001: 3 }, nbits: { [BITS]: 3 }, ...o,
});
const facts = (o: Partial<EpisodeFactsSql> = {}): EpisodeFactsSql =>
  ({ i: 1, tip: 900_000, tip_last: 900_001, bits_prev: String(BITS), bits_at: String(BITS), in_stale: false,
     stale_height: null, stale_header_source: null, stale_miner: null, ...o });
const P2 = '00'.repeat(10) + '34'.repeat(22);   // a stale parent (meets the target too)
const BEST = 'cd'.repeat(32);
const flag = (o: Partial<InvalidCoinbaseFlagSql> = {}): InvalidCoinbaseFlagSql => ({
  height: 900_001, parent: BEST, parent_arrival_ms: '800', arrival_ms: '9000', tip: TIP,
  offenders: [
    { pool_name: 'P', total_sats: 328_000_000, subsidy_sats: 312_500_000 },
    { pool_name: 'P', total_sats: 329_000_000, subsidy_sats: 312_500_000 },
    { pool_name: 'Q', total_sats: 320_000_000, subsidy_sats: 312_500_000 },
    { pool_name: 'Hidden', total_sats: 330_000_000, subsidy_sats: 312_500_000 },
  ], ...o,
});
const drillRows = (): DrillRows => ({
  truncated: false,
  blocks: [{ block_hash: 'ab'.repeat(32), height: 900_000, arrival_ms: '900', seen: true, stale_only: false, best: true, miner: 'P' }],
  templates: [{
    source_id: 1, source_name: 'P', received_us: '1000123', height: 900_001, job_id: 'j1',
    prev_hash: Buffer.from('11'.repeat(32), 'hex'), coinbase1: Buffer.from('01', 'hex'), coinbase2: Buffer.from('02', 'hex'),
    merkle_branches: Buffer.alloc(64), version: 536870912, nbits: String(BITS), ntime: '1790000000', clean_jobs: true,
    extranonce1: Buffer.from('f00dface', 'hex'), extranonce2_length: 4, copies: 2, conns: [2, 1], parent_label: 'this',
  }],
});

async function loadRoute({ historical = true, blacklist = '' } = {}) {
  vi.resetModules();
  delete (globalThis as { __forksSummaries?: unknown }).__forksSummaries;   // the summary cache (lib/forksSummary.ts)
  delete (globalThis as { __forksNeverAppeared?: unknown }).__forksNeverAppeared;   // its never-appeared judgements
  vi.stubEnv('POOL_BLACKLIST', blacklist);
  vi.stubEnv('EXTRANONCE1_MASK_KEY', 'route-key');
  const getEpisodePoolRows = vi.fn<(exclude: string[], range?: string) => Promise<EpisodePoolSql[]>>(async () => [poolRow()]);
  const getEpisodeFacts = vi.fn<(q: unknown[]) => Promise<EpisodeFactsSql[]>>(async () => [facts()]);
  const getDrillRows = vi.fn<(q: unknown, exclude: string[]) => Promise<DrillRows>>(async () => drillRows());
  const getBestTipHeight = vi.fn<() => Promise<number | null>>(async () => TIP);
  const getStaleEpisodePoolRows = vi.fn<(exclude: string[], range?: string) => Promise<EpisodePoolSql[]>>(async () => []);
  const getInvalidCoinbaseFlags = vi.fn<() => Promise<InvalidCoinbaseFlagSql[]>>(async () => []);
  const getEpochGroupInputs = vi.fn<(epochs: number[], exclude: string[]) => Promise<EpochGroupInputs>>(
    async () => ({ nodes: [], pairs: [], counted: [] }));
  const getParentVersions = vi.fn<(q: unknown[], exclude: string[]) => Promise<ParentVersionsSql[]>>(async () => []);
  // an unrecorded block's lanes (lib/forkLanes.ts): by default they leave its kind as it is
  const getForkLanes = vi.fn<(height: number, span: unknown, ex: unknown) => Promise<{ parents: { hash: string; kind: string | null }[] }>>(
    async () => ({ parents: [] }));
  vi.doMock('../forkLanes', () => ({ getForkLanes }));
  vi.doMock('../db/blocks', () => ({ enableHistoricalData: historical }));
  vi.doMock('../db/template-providers', () => ({ getEpochGroupInputs }));
  vi.doMock('../db/unknown-parents', async importOriginal => ({
    ...(await importOriginal<object>()), getEpisodePoolRows, getEpisodeFacts, getDrillRows, getBestTipHeight,
    getStaleEpisodePoolRows, getInvalidCoinbaseFlags, getParentVersions,
  }));
  const route = await import('../../app/api/forks/route');
  return { route, getEpisodePoolRows, getEpisodeFacts, getDrillRows, getBestTipHeight, getStaleEpisodePoolRows, getInvalidCoinbaseFlags,
    getEpochGroupInputs, getParentVersions, getForkLanes };
}

const get = (route: { GET: (r: Request) => Promise<Response> }, qs = '') =>
  route.GET(new Request(`http://localhost/api/forks${qs}`));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.doUnmock('../db/blocks');
  vi.doUnmock('../db/unknown-parents');
  vi.doUnmock('../db/template-providers');
  vi.doUnmock('../forkLanes');
});

describe('GET /api/forks', () => {
  it('touches no database with history disabled', async () => {
    const { route, getEpisodePoolRows, getDrillRows } = await loadRoute({ historical: false });
    for (const qs of ['', `?parent=${P1}`]) expect(await (await get(route, qs)).json()).toEqual({ enabled: false, supported: false });
    expect(getEpisodePoolRows).not.toHaveBeenCalled();
    expect(getDrillRows).not.toHaveBeenCalled();
  });

  it('labels an unrecorded block "never appeared" when its lanes say so; reads lanes only for unrecorded blocks', async () => {
    const { route, getForkLanes } = await loadRoute();
    getForkLanes.mockResolvedValue({ parents: [{ hash: P1, kind: 'never_appeared' }] });
    const body = await (await get(route)).json();
    expect(body.episodes.map((e: { kind: string }) => e.kind)).toEqual(['never_appeared']);
    expect(getForkLanes).toHaveBeenCalledTimes(1);
    expect(getForkLanes.mock.calls[0][0]).toBe(900_001);
    expect(getForkLanes.mock.calls[0][1]).toEqual({ fromMs: 1000, toMs: 5000 });
  });

  it('keeps the unrecorded-block kind when reading its lanes fails', async () => {
    const { route, getForkLanes } = await loadRoute();
    getForkLanes.mockRejectedValue(new Error('timeout'));
    const body = await (await get(route)).json();
    expect(body.episodes.map((e: { kind: string }) => e.kind)).toEqual(['bitcoin_block']);
  });

  it('serves episodes with facts and the inferred kind', async () => {
    const { route, getEpisodeFacts } = await loadRoute();
    const res = await get(route);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const body = await res.json();
    expect(body).toMatchObject({ enabled: true, supported: true, range: '6e', blocks: 12_096, tip_height: TIP,
      from_height: TIP - 12_096 });
    expect(body.before_first_block).toBe(0);
    expect(body).not.toHaveProperty('days');
    expect(body).not.toHaveProperty('window_start');
    expect(Math.abs(Date.now() - body.generated_at)).toBeLessThan(60_000);
    expect(getEpisodeFacts).toHaveBeenCalledWith([{ parent: P1, height: 900_001, first_ms: 1000, last_ms: 5000 }]);
    expect(body.episodes).toEqual([{
      parent: P1, height: 900_001, heights: [900_001], pools: [{ pool: 'P', connections: ['a'], templates: 3 }],
      first_ms: 1000, last_ms: 5000, duration_ms: 4000, from_ms: 1000, to_ms: 5000, templates: 3, auxpow_templates: 0, auxpow_share: 0,
      facts: { tip_at_first: 900_000, tip_at_last: 900_001, tip_offset: 0, nbits: ['17034219'], bitcoin_bits: '17034219',
        bitcoin_bits_at: '17034219', bitcoin_difficulty: true, pow_ok: true, pow_bits: '17034219', in_stale_blocks: false,
        stale_block: null },
      kind: 'bitcoin_block', invalid_coinbase: null, providers: null, provider_groups: [],
    }]);
  });

  it('counts template providers per episode with its epoch\'s groups (blacklist passed; unknown feeds in none)', async () => {
    const { route, getEpisodePoolRows, getEpochGroupInputs } = await loadRoute({ blacklist: 'Hidden' });
    // one episode, pools P, Q, R, U: P and Q share a provider, R builds its own, U has too few sets in the epoch
    getEpisodePoolRows.mockResolvedValueOnce(['P', 'Q', 'R', 'U'].map((pool, i) => poolRow({ pool, first_ms: String(1000 + i) })));
    const E = Math.floor(900_001 / 2016);
    getEpochGroupInputs.mockResolvedValueOnce({
      counted: [{ epoch: E, heights: 2016 }],
      nodes: [
        { epoch: E, feed: 'P', pool_id: 1, sets: 50, templates: 60 }, { epoch: E, feed: 'Q', pool_id: 1, sets: 40, templates: 40 },
        { epoch: E, feed: 'R', pool_id: 2, sets: 30, templates: 30 }, { epoch: E, feed: 'U', pool_id: 3, sets: 4, templates: 4 },
      ],
      pairs: [{ epoch: E, feed_a: 'P', pool_a: 1, feed_b: 'Q', pool_b: 1, shared: 40 }],
    });
    const body = await (await get(route)).json();
    expect(getEpochGroupInputs).toHaveBeenCalledWith([E], []);   // just the episodes' epochs; excluded pools are history there
    expect(body.episodes[0]).toMatchObject({ providers: 2, provider_groups: [['P', 'Q'], ['R']] });
  });

  it('serves the page\'s summary without template providers (providers=0), cached apart', async () => {
    const { route, getEpochGroupInputs, getEpisodePoolRows } = await loadRoute();
    const body = await (await get(route, '?providers=0')).json();
    expect(getEpochGroupInputs).not.toHaveBeenCalled();
    expect(body.episodes[0]).toMatchObject({ providers: null, provider_groups: [] });
    await get(route);                                        // with providers: a read of its own
    expect(getEpisodePoolRows).toHaveBeenCalledTimes(2);
    expect(getEpochGroupInputs).toHaveBeenCalledTimes(1);
  });

  it('serves the strip (view=strip): all history as compact rows, without providers', async () => {
    const { route, getEpisodePoolRows, getEpochGroupInputs } = await loadRoute();
    const res = await get(route, '?view=strip');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const body = await res.json();
    expect(getEpisodePoolRows.mock.calls[0][1]).toBe('all');
    expect(getEpochGroupInputs).not.toHaveBeenCalled();
    expect(body).toMatchObject({ enabled: true, supported: true, tip_height: TIP, other_chain_epochs: [] });
    expect(body).not.toHaveProperty('episodes');
    expect(body.rows).toHaveLength(1);
    const [, height, kind, invalid, key] = body.rows[0];
    expect([height, kind, invalid, typeof key]).toEqual([900_001, 'bitcoin_block', 0, 'string']);
  });

  it('serves each epoch\'s template providers (view=providers), excluded pools passed, cached', async () => {
    const { route, getEpochGroupInputs } = await loadRoute({ blacklist: 'Hidden' });
    const E = Math.floor(900_001 / 2016);
    getEpochGroupInputs.mockResolvedValueOnce({
      counted: [{ epoch: E, heights: 2016 }],
      nodes: [
        { epoch: E, feed: 'P', pool_id: 1, sets: 50, templates: 60 }, { epoch: E, feed: 'Q', pool_id: 1, sets: 40, templates: 40 },
        { epoch: E, feed: 'R', pool_id: 2, sets: 30, templates: 30 },
      ],
      pairs: [{ epoch: E, feed_a: 'P', pool_a: 1, feed_b: 'Q', pool_b: 1, shared: 40 }],
    });
    const res = await get(route, '?view=providers');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(await res.json()).toEqual({ epochs: { [E]: [['P', 'Q'], ['R']] } });
    expect(getEpochGroupInputs).toHaveBeenCalledWith([E], []);   // counted per finished height: history
    await get(route, '?view=providers');
    expect(getEpochGroupInputs).toHaveBeenCalledTimes(1);
  });

  it('does not keep an empty providers view (a failed read), so the next request retries', async () => {
    const { route, getEpochGroupInputs } = await loadRoute();
    getEpochGroupInputs.mockRejectedValueOnce(new Error('statement timeout'));
    expect(await (await get(route, '?view=providers')).json()).toEqual({ epochs: {} });
    await get(route, '?view=providers');
    expect(getEpochGroupInputs).toHaveBeenCalledTimes(2);
  });

  it('gives null providers for an epoch with no counted heights, when the tables are missing, or the read fails', async () => {
    for (const err of [Object.assign(new Error('relation does not exist'), { code: '42P01' }), new Error('statement timeout')]) {
      const { route, getEpochGroupInputs } = await loadRoute();
      getEpochGroupInputs.mockRejectedValueOnce(err);
      const res = await get(route);
      expect(res.status).toBe(200);
      expect((await res.json()).episodes[0]).toMatchObject({ providers: null, provider_groups: [] });
    }
  });

  it('serves the alias /api/unknown-parents from the same handler and caches', async () => {
    const { route, getEpisodePoolRows } = await loadRoute();
    const alias = await import('../../app/api/unknown-parents/route');
    expect(alias.GET).toBe(route.GET);
    expect(alias.dynamic).toBe('force-dynamic');
    await get(route);
    expect((await (await alias.GET(new Request('http://localhost/api/unknown-parents'))).json()).episodes).toHaveLength(1);
    expect(getEpisodePoolRows).toHaveBeenCalledTimes(1);
  });

  it('serves a recorded stale parent as kind stale, with its block, next to the unknown ones', async () => {
    const { route, getEpisodeFacts, getStaleEpisodePoolRows } = await loadRoute({ blacklist: 'Hidden' });
    getStaleEpisodePoolRows.mockResolvedValueOnce([
      poolRow({ parent: P2, pool: 'S', first_ms: '500', last_ms: '700', n: '2', auxpow: null, heights: { 900001: 2 } }),
    ]);
    getEpisodeFacts.mockImplementationOnce(async q => q.map((_, i) => i === 0
      ? facts({ i: 1, in_stale: true, stale_height: 900_000, stale_header_source: 'node', stale_miner: 'M' }) : facts({ i: 2 })));
    const body = await (await get(route)).json();
    expect(getStaleEpisodePoolRows).toHaveBeenCalledWith([], '6e');   // every pool; the realtime rule is applied after
    expect(body.episodes.map((e: { parent: string; kind: string }) => [e.parent, e.kind])).toEqual([[P2, 'stale'], [P1, 'bitcoin_block']]);
    expect(body.episodes[0]).toMatchObject({ auxpow_templates: null, auxpow_share: null, templates: 2,
      facts: { in_stale_blocks: true, stale_block: { height: 900_000, header_source: 'node', miner: 'M' }, pow_ok: true } });
  });

  it('names a stale block\'s miner even when it is an excluded pool (which pool mined a block is history)', async () => {
    const { route, getEpisodeFacts, getStaleEpisodePoolRows } = await loadRoute({ blacklist: 'Hidden' });
    getStaleEpisodePoolRows.mockResolvedValueOnce([poolRow({ parent: P2, pool: 'S', first_ms: '500', last_ms: '700', auxpow: null })]);
    getEpisodeFacts.mockImplementationOnce(async q => q.map((_, i) => i === 0
      ? facts({ i: 1, in_stale: true, stale_height: 900_000, stale_header_source: 'node', stale_miner: 'HIDDEN' }) : facts({ i: 2 })));
    const res = await get(route);
    expect((await res.json()).episodes[0].facts.stale_block).toEqual({ height: 900_000, header_source: 'node', miner: 'HIDDEN', prev: null });
  });

  it('badges the episodes at a finding\'s height (per pool; an excluded pool too: a best block\'s finding is history)', async () => {
    const { route, getInvalidCoinbaseFlags } = await loadRoute({ blacklist: 'Hidden' });
    getInvalidCoinbaseFlags.mockResolvedValueOnce([flag()]);
    const body = await (await get(route)).json();
    expect(body.episodes).toHaveLength(1);
    expect(body.episodes[0].invalid_coinbase).toEqual({ height: 900_001, pools: [
      { pool: 'P', templates: 2, total_sats: 329_000_000, subsidy_sats: 312_500_000 },
      { pool: 'Hidden', templates: 1, total_sats: 330_000_000, subsidy_sats: 312_500_000 },
      { pool: 'Q', templates: 1, total_sats: 320_000_000, subsidy_sats: 312_500_000 },
    ] });
  });

  it('makes a finding with no episode at its height a row of its own; drops one left without offenders', async () => {
    const { route, getInvalidCoinbaseFlags, getDrillRows } = await loadRoute({ blacklist: 'Hidden' });
    getInvalidCoinbaseFlags.mockResolvedValue([
      flag({ height: 900_005 }),
      flag({ height: 900_006, parent: 'ef'.repeat(32), offenders: [{ pool_name: 'Hidden', total_sats: 1, subsidy_sats: 0 }] }),
      flag({ height: 900_007, parent: 'ed'.repeat(32), offenders: [] }),   // no offenders left: dropped
      flag({ height: TIP - 12_096, parent: 'ee'.repeat(32) }),     // below the range
    ]);
    const body = await (await get(route)).json();
    expect(body.episodes).toHaveLength(3);                          // 900,006's only offender is excluded: history, kept
    expect(body.episodes.find((e: { parent: string }) => e.parent === 'ef'.repeat(32)).pools).toEqual([{ pool: 'Hidden', connections: [], templates: 1 }]);
    const row = body.episodes.find((e: { kind: string }) => e.kind === 'invalid_coinbase');
    expect(row).toMatchObject({ parent: BEST, height: 900_005, first_ms: 800, last_ms: 9000, duration_ms: 8200, templates: 4,
      pools: [{ pool: 'P', connections: [], templates: 2 }, { pool: 'Hidden', connections: [], templates: 1 },
        { pool: 'Q', connections: [], templates: 1 }],
      facts: { tip_at_first: 900_004, tip_offset: 0 }, invalid_coinbase: { height: 900_005 } });
    expect(body.episodes.find((e: { kind: string }) => e.kind !== 'invalid_coinbase').invalid_coinbase).toBeNull();
    // its drill-in labels our best block as the best chain, not "this parent"
    expect((await get(route, `?parent=${BEST}`)).status).toBe(200);
    expect(getDrillRows.mock.calls[0][0]).toMatchObject({ parent: '', height: 900_005, pools: ['P', 'Hidden', 'Q'] });
    expect((await (await get(route, '?range=all')).json()).episodes).toHaveLength(4);   // all history: the old one too
  });

  it('does not badge another chain\'s episode passing through the height, or one away from our tip', async () => {
    const { route, getEpisodeFacts, getInvalidCoinbaseFlags } = await loadRoute();
    getInvalidCoinbaseFlags.mockResolvedValue([flag()]);
    getEpisodeFacts.mockResolvedValueOnce([facts({ bits_prev: '1', bits_at: '1' })]);          // other chain
    const other = (await (await get(route)).json()).episodes;
    expect(other.map((e: { kind: string; invalid_coinbase: unknown }) => [e.kind, e.invalid_coinbase === null]))
      .toEqual([['invalid_coinbase', false], ['other_chain', true]]);   // oldest first
    getEpisodeFacts.mockResolvedValueOnce([facts({ tip: 899_000 })]);                          // far below our tip
    const far = (await (await get(route, '?range=26e')).json()).episodes;
    expect(far.map((e: { kind: string }) => e.kind)).toEqual(['invalid_coinbase', 'bitcoin_block']);
  });

  it('leaves out an episode that began before our first stored block, and counts it', async () => {
    const { route, getEpisodeFacts } = await loadRoute();
    getEpisodeFacts.mockResolvedValueOnce([facts({ tip: null, tip_last: null, bits_prev: null, bits_at: null })]);
    const body = await (await get(route)).json();
    expect(body.episodes).toEqual([]);
    expect(body.before_first_block).toBe(1);
  });

  it("leaves out work on a soft fork's own chain (BIP-110), and counts it; reads only episodes in its window", async () => {
    const { route, getEpisodePoolRows, getParentVersions } = await loadRoute();
    expect(getParentVersions).not.toHaveBeenCalled();                                        // 900,001: outside
    const at = (h: number) => poolRow({ heights: { [h]: 3 } });
    getEpisodePoolRows.mockResolvedValue([at(961_633)]);
    getParentVersions.mockResolvedValueOnce([{ i: 1, best_hash: BEST, best_version: String(0x20006000), versions: [String(0x20000010)] }]);
    const body = await (await get(route, '?range=all')).json();
    expect(getParentVersions.mock.calls[0][0]).toEqual([{ parent: P1, height: 961_633, first_ms: 1000, last_ms: 5000 }]);
    expect(body.episodes).toEqual([]);
    expect(body.soft_fork_chains).toBe(1);
    // mixed evidence (one template doesn't signal): shown
    getParentVersions.mockResolvedValueOnce([{ i: 1, best_hash: BEST, best_version: String(0x20006000), versions: [String(0x20000010), String(0x20006000)] }]);
    const mixed = await (await get(route, '?range=26e')).json();
    expect(mixed.episodes).toHaveLength(1);
    expect(mixed.soft_fork_chains).toBe(0);
  });

  it('validates the parent and 404s one that is no episode', async () => {
    const { route, getDrillRows } = await loadRoute();
    for (const qs of ['?parent=', '?parent=xyz', `?parent=${'0'.repeat(63)}`, `?parent=${'g'.repeat(64)}`]) {
      expect((await get(route, qs)).status, qs).toBe(400);
    }
    expect((await get(route, `?parent=${'34'.repeat(32)}`)).status).toBe(404);
    expect(getDrillRows).not.toHaveBeenCalled();
  });

  it('drills into an episode from the summary: bounded read, labels, masked rows, cached', async () => {
    const { route, getDrillRows } = await loadRoute({ blacklist: 'Hidden' });
    const res = await get(route, `?parent=${P1.toUpperCase()}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('f00dface');
    const body = JSON.parse(text);
    expect(getDrillRows).toHaveBeenCalledWith(
      { parent: P1, height: 900_001, pools: ['P'], from_ms: 1000 - 300_000, to_ms: 5000 + 300_000 }, { pools: ['Hidden'], tip: TIP });
    expect(body).toMatchObject({ from_ms: 1000 - 300_000, to_ms: 305_000, truncated: false, episode: { parent: P1 },
      blocks: [{ hash: 'ab'.repeat(32), height: 900_000, arrival_ms: 900, best: true, miner: 'P' }] });
    expect(body.templates[0]).toMatchObject({ id: expect.stringMatching(/^1-1000123-[0-9a-f]{12}$/), pool_name: 'P', parent: 'this', connections: ['a', 'b'],
      copies: 2, received_at: 1000, height: 900_001, merkle_branches: 2 });
    await get(route, `?parent=${P1}`);
    expect(getDrillRows).toHaveBeenCalledTimes(1);
  });

  it('keeps an excluded pool\'s work at or below our tip (history), and leaves out any above it', async () => {
    const { route, getEpisodePoolRows, getStaleEpisodePoolRows, getEpisodeFacts } = await loadRoute({ blacklist: 'Hidden, Other' });
    getEpisodeFacts.mockImplementationOnce(async q => q.map((_, i) => facts({ i: i + 1 })));
    const P3 = '00'.repeat(10) + '56'.repeat(22);
    getEpisodePoolRows.mockResolvedValueOnce([
      poolRow(), poolRow({ pool: 'Hidden', first_ms: '900' }),                                  // at 900,001: history
      poolRow({ parent: P3, heights: { [TIP + 1]: 3 }, first_ms: '6000', last_ms: '7000' }),  // above the tip
      poolRow({ parent: P3, pool: 'Other', heights: { [TIP]: 1, [TIP + 1]: 2 }, first_ms: '6000', last_ms: '7000' }),
    ]);
    const body = await (await get(route)).json();
    expect(getEpisodePoolRows).toHaveBeenCalledWith([], '6e');
    expect(getStaleEpisodePoolRows).toHaveBeenCalledWith([], '6e');
    const pools = (parent: string) => body.episodes.find((e: { parent: string }) => e.parent === parent).pools.map((p: { pool: string }) => p.pool);
    expect(pools(P1)).toEqual(['Hidden', 'P']);
    expect(pools(P3)).toEqual(['P']);                                 // one of Other's heights is above the tip
  });

  it('leaves the excluded pools out of every height while our tip is unknown (fail closed)', async () => {
    const { route, getEpisodePoolRows, getBestTipHeight } = await loadRoute({ blacklist: 'Hidden' });
    getBestTipHeight.mockResolvedValue(null);
    getEpisodePoolRows.mockResolvedValueOnce([poolRow(), poolRow({ pool: 'Hidden', first_ms: '900' })]);
    const body = await (await get(route)).json();
    expect(body.episodes[0].pools.map((p: { pool: string }) => p.pool)).toEqual(['P']);
  });

  it('leaves an excluded pool out of another chain\'s episode (its heights aren\'t ours), and out of its drill-in', async () => {
    const { route, getEpisodePoolRows, getEpisodeFacts, getDrillRows } = await loadRoute({ blacklist: 'Hidden' });
    getEpisodePoolRows.mockResolvedValueOnce([poolRow(), poolRow({ pool: 'Hidden', first_ms: '900' })]);
    // far below our tip with other nbits: another chain, both times it is drafted
    getEpisodeFacts.mockImplementation(async q => q.map(() => facts({ bits_prev: String(0x1d00ffff), bits_at: String(0x1d00ffff), tip: 899_000 })));
    const body = await (await get(route)).json();
    expect(body.episodes[0]).toMatchObject({ kind: 'other_chain', templates: 3, first_ms: 1000, pools: [{ pool: 'P' }] });
    await get(route, `?parent=${P1}`);
    expect(getDrillRows.mock.calls[0][1]).toEqual({ pools: ['Hidden'], tip: null });
  });

  it('reads the range asked for, with its heights, cached per range; rejects others', async () => {
    const { route, getEpisodePoolRows } = await loadRoute();
    const y = await (await get(route, '?range=26e')).json();
    expect(y).toMatchObject({ range: '26e', blocks: 52_416, tip_height: TIP, from_height: TIP - 52_416 });
    const all = await (await get(route, '?range=all')).json();
    // all history starts at the lowest tip an episode was first seen at
    expect(all).toMatchObject({ range: 'all', blocks: null, tip_height: TIP, from_height: 900_000 });
    expect(getEpisodePoolRows.mock.calls.map(c => c[1])).toEqual(['26e', 'all']);
    await get(route, '?range=26e');
    await get(route);
    expect(getEpisodePoolRows.mock.calls.map(c => c[1])).toEqual(['26e', 'all', '6e']);
    for (const qs of ['?range=30d', '?range=', '?range=toString', '?range=6E', `?range=ALL&parent=${P1}`]) {
      expect((await get(route, qs)).status, qs).toBe(400);
    }
    getEpisodePoolRows.mockImplementation(async () => []);
    const none = await (await get(route, '?range=all&x=1')).json();          // cached: still the first result
    expect(none.episodes).toHaveLength(1);
  });

  it('reads the earlier wall-clock values as epochs (shared links), and names the new ones', async () => {
    const { route, getEpisodePoolRows, getDrillRows } = await loadRoute();
    expect(await (await get(route, '?range=1y')).json()).toMatchObject({ range: '26e', blocks: 52_416 });
    expect(await (await get(route, '?range=90d')).json()).toMatchObject({ range: '6e', blocks: 12_096 });
    await get(route, '?range=26e');
    await get(route);
    expect(getEpisodePoolRows.mock.calls.map(c => c[1])).toEqual(['26e', '6e']);   // one cache entry each
    expect((await get(route, `?parent=${P1}&range=90d`)).status).toBe(200);
    expect((await get(route, `?parent=${P1}`)).status).toBe(200);
    expect(getDrillRows).toHaveBeenCalledTimes(1);                                  // one drill-in cache entry too
  });

  it('starts all history at the tip without episodes; no heights without blocks', async () => {
    const { route, getEpisodePoolRows, getBestTipHeight } = await loadRoute();
    getEpisodePoolRows.mockImplementation(async () => []);
    expect(await (await get(route, '?range=all')).json()).toMatchObject({ episodes: [], tip_height: TIP, from_height: TIP });
    getBestTipHeight.mockImplementation(async () => null);
    expect(await (await get(route, '?range=26e')).json()).toMatchObject({ tip_height: null, from_height: null, blocks: 52_416 });
  });

  it('looks a drill-in up in its range', async () => {
    const { route, getEpisodePoolRows, getDrillRows } = await loadRoute();
    getEpisodePoolRows.mockImplementation(async (_x, range) => (range === 'all' ? [poolRow()] : []));
    expect((await get(route, `?parent=${P1}`)).status).toBe(404);
    expect((await get(route, `?parent=${P1}&range=all`)).status).toBe(200);
    expect(getDrillRows).toHaveBeenCalledTimes(1);
  });

  it('computes the summary once per period and serves it stale while refreshing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { route, getEpisodePoolRows } = await loadRoute();
    let release: (v: EpisodePoolSql[]) => void = () => {};
    getEpisodePoolRows
      .mockImplementationOnce(async () => [poolRow()])
      .mockImplementationOnce(() => new Promise(r => { release = r; }));
    expect((await (await get(route)).json()).episodes).toHaveLength(1);
    await get(route);
    expect(getEpisodePoolRows).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 6 * 60_000);    // past SUMMARY_MS (5 min)
    expect((await (await get(route)).json()).episodes).toHaveLength(1);
    expect((await (await get(route)).json()).episodes).toHaveLength(1);
    expect(getEpisodePoolRows).toHaveBeenCalledTimes(2);
    release([]);
    await new Promise(r => setTimeout(r, 0));
    expect((await (await get(route)).json()).episodes).toEqual([]);
  });

  it('never serves a summary older than STALE_MAX_MS: the request waits for the refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { route, getEpisodePoolRows } = await loadRoute();
    getEpisodePoolRows.mockImplementationOnce(async () => [poolRow()]).mockImplementationOnce(async () => []);
    const first = await (await get(route)).json();
    expect(first.episodes).toHaveLength(1);
    // a process nobody asked for 16 minutes (another replica took the requests): its old result isn't the answer
    vi.setSystemTime(Date.now() + 16 * 60_000);
    const second = await (await get(route)).json();
    expect(second.episodes).toEqual([]);
    expect(second.generated_at).toBeGreaterThan(first.generated_at);
    expect(getEpisodePoolRows).toHaveBeenCalledTimes(2);
    // and when that refresh fails, the request fails: it doesn't fall back to the old result
    vi.setSystemTime(Date.now() + 16 * 60_000);
    getEpisodePoolRows.mockRejectedValueOnce(new Error('boom'));
    expect((await get(route)).status).toBe(500);
    expect((await get(route)).status).toBe(200);    // the failure wasn't kept
  });

  it('does not keep a failed summary', async () => {
    const { route, getEpisodePoolRows } = await loadRoute();
    getEpisodePoolRows.mockRejectedValueOnce(new Error('boom'));
    expect((await get(route)).status).toBe(500);
    expect((await get(route)).status).toBe(200);
    expect(getEpisodePoolRows).toHaveBeenCalledTimes(2);
  });
});

describe('episode assembly', () => {
  it('merges pools of one parent, orders them, picks the most common height and nbits deterministically', async () => {
    const { draftEpisodes, finishEpisodes, modeOf } =
      await vi.importActual<typeof import('../unknownParents')>('../unknownParents');
    expect(modeOf(new Map([[5, 2], [3, 2], [9, 1]]))).toBe(3);
    const drafts = draftEpisodes([
      poolRow({ pool: 'B', first_ms: '2000', last_ms: '9000', conns: [2, 1], heights: { 900001: 1, 900002: 2 },
        nbits: { 1: 2, [BITS]: 1 }, auxpow: '1' }),
      poolRow({ pool: 'A', heights: { 900002: 1, 900001: 2 }, nbits: { [BITS]: 3 } }),
      poolRow({ parent: 'ff'.repeat(32), pool: 'A', first_ms: '500', last_ms: '500', n: '1' }),
    ]);
    expect(drafts.map(d => d.parent)).toEqual(['ff'.repeat(32), P1]);
    const d = drafts[1];
    expect(d).toMatchObject({ height: 900_001, heights: [900_001, 900_002], first_ms: 1000, last_ms: 9000,
      duration_ms: 8000, templates: 6, auxpow_templates: 1, auxpow_share: 1 / 6 });
    expect(d.pools).toEqual([{ pool: 'A', connections: ['a'], templates: 3 }, { pool: 'B', connections: ['a', 'b'], templates: 3 }]);
    const [ff, e] = finishEpisodes(drafts, [facts({ tip: null, tip_last: null, bits_prev: null, bits_at: null }), facts()]);
    expect(e.facts.nbits).toEqual(['17034219', '00000001']);
    expect(e.kind).toBe('bitcoin_block');
    expect(ff.kind).toBe('undetermined');
    expect(e.facts).toMatchObject({ tip_at_first: 900_000, tip_at_last: 900_001 });
    expect(ff.facts).toMatchObject({ tip_at_first: null, tip_at_last: null, tip_offset: null, bitcoin_bits: null, pow_ok: false, pow_bits: '17034219' });
  });
});

describe('summary source', () => {
  afterEach(() => { vi.doUnmock('../db/pg'); });

  // getEpisodePoolRows with a mocked pool: the first query is the emptiness check
  async function load(filled: boolean) {
    vi.resetModules();
    const sql: string[] = [];
    const query = vi.fn(async (text: string, params?: unknown[]) => {
      sql.push(text);
      if (text.includes('EXISTS (SELECT 1 FROM unknown_parent_pools)')) return { rows: [{ filled }] };
      return { rows: [], params };
    });
    vi.doMock('../db/pg', () => ({ getPgPool: () => ({ query }) }));
    const db = await import('../db/unknown-parents');
    return { db, sql, query };
  }

  it('reads the table, with the range as a block count below the tip, judging "unknown" at read time', async () => {
    const { db, sql, query } = await load(true);
    await db.getEpisodePoolRows(['Hidden'], '6e');
    await db.getEpisodePoolRows(['Hidden'], '26e');
    await db.getEpisodePoolRows(['Hidden'], 'all');
    const reads = query.mock.calls.filter(c => c[0].includes('FROM unknown_parent_pools u'));
    expect(reads).toHaveLength(3);
    expect(reads[0][0]).toContain('NOT EXISTS (SELECT 1 FROM bitcoin_parents p WHERE p.prev_hash = u.prev_hash)');
    expect(reads[0][0]).toContain('(SELECT max(height) FROM blocks_best) - $2::int');
    expect(reads.map(r => r[1])).toEqual([[['Hidden'], 12_096], [['Hidden'], 52_416], [['Hidden'], null]]);
    expect(sql.some(t => t.includes('FROM templates'))).toBe(false);
  });

  it('reads stale parents in one bounded read: a branch per stale block with its height, window and hash as values', async () => {
    vi.resetModules();
    const query = vi.fn(async (text: string) => {
      if (text.includes('FROM stale_blocks s CROSS JOIN LATERAL template_height_windows')) return { rows: [
        { parent: 'aa'.repeat(32), height: 900_001, w_from: '2026-01-01 00:00:00+00', w_to: '2026-01-01 03:00:00+00', cut_ms: '5000' },
        { parent: 'bb'.repeat(32), height: 900_101, w_from: '2026-01-02 00:00:00+00', w_to: 'infinity', cut_ms: '5000' },
      ] };
      return { rows: [
        poolRow({ parent: 'aa'.repeat(32), pool: 'A', last_ms: '4000', to_ms: '4000' }),   // ended before the cutoff
        poolRow({ parent: 'bb'.repeat(32), pool: 'A', last_ms: '4000', to_ms: '4000' }),
        poolRow({ parent: 'bb'.repeat(32), pool: 'B', last_ms: '6000', to_ms: '6000' }),   // ... this pool's didn't: shown whole
      ] };
    });
    vi.doMock('../db/pg', () => ({ getPgPool: () => ({ query }) }));
    const db = await import('../db/unknown-parents');
    const rows = await db.getLiveStaleEpisodePoolRows(['Hidden'], '6e');
    expect(rows.map(r => [r.parent.slice(0, 2), r.pool])).toEqual([['bb', 'A'], ['bb', 'B']]);
    const [first, second] = query.mock.calls as unknown as [string, unknown[]][];
    expect(first[0]).toContain('s.reorged_in_at IS NULL AND w.w_to >= cut.at');
    expect(first[1]).toEqual([12_096]);
    expect(second[0].match(/FROM templates t/g)).toHaveLength(2);
    expect(second[0]).not.toContain('coinbase1');
    expect(second[0]).toContain("t.prev_hash = stratum_prev_hash_to_block_hash(decode($5::text, 'hex'))");
    expect(second[1]).toEqual([['Hidden'], 900_001, '2026-01-01 00:00:00+00', '2026-01-01 03:00:00+00', 'aa'.repeat(32),
      900_101, '2026-01-02 00:00:00+00', 'infinity', 'bb'.repeat(32)]);
    query.mockImplementationOnce(async () => ({ rows: [] }));
    query.mockClear();
    expect(await db.getLiveStaleEpisodePoolRows([], 'all')).toEqual([]);       // no stale block: no templates read
    expect(query).toHaveBeenCalledTimes(1);
  });

  // getStaleEpisodePoolRows with a mocked pool: the first query is the emptiness check
  async function loadStale(filled: boolean) {
    vi.resetModules();
    const sql: string[] = [];
    const query = vi.fn(async (text: string, params?: unknown[]) => {
      sql.push(text);
      if (text.includes('EXISTS (SELECT 1 FROM stale_parent_pools)')) return { rows: [{ filled }] };
      return { rows: [], params };
    });
    vi.doMock('../db/pg', () => ({ getPgPool: () => ({ query }) }));
    const db = await import('../db/unknown-parents');
    return { db, sql, query };
  }

  it('reads stale parents from stale_parent_pools, judging "still stale" and the range at read time', async () => {
    const { db, sql, query } = await loadStale(true);
    for (const r of ['6e', '26e', 'all'] as const) await db.getStaleEpisodePoolRows(['Hidden'], r);
    const reads = query.mock.calls.filter(c => c[0].includes('FROM stale_parent_pools u'));
    expect(reads).toHaveLength(3);
    expect(reads[0][0]).toContain('s.reorged_in_at IS NULL');
    expect(reads[0][0]).toContain('NULL::bigint AS auxpow');
    expect(reads.map(r => r[1])).toEqual([[12_096, ['Hidden']], [52_416, ['Hidden']], [null, ['Hidden']]]);
    expect(sql.some(t => t.includes('FROM templates'))).toBe(false);
  });

  it('reads stale parents live while stale_parent_pools is empty and stale blocks exist (every range)', async () => {
    const { db, sql } = await loadStale(false);
    for (const r of ['6e', 'all'] as const) {
      sql.length = 0;
      await db.getStaleEpisodePoolRows([], r);
      expect(sql.some(t => t.includes('template_height_windows'))).toBe(true);
      expect(sql.some(t => t.includes('FROM stale_parent_pools u'))).toBe(false);
    }
  });

  it('falls back to the live read of templates while the table is empty (the default range only)', async () => {
    const { db, sql } = await load(false);
    await db.getEpisodePoolRows([], '6e');
    expect(sql.some(t => t.includes('FROM templates t'))).toBe(true);
    expect(sql.some(t => t.includes('FROM unknown_parent_pools u'))).toBe(false);
    sql.length = 0;
    await db.getEpisodePoolRows([], '26e');
    expect(sql.some(t => t.includes('FROM templates'))).toBe(false);
    expect(sql.some(t => t.includes('FROM unknown_parent_pools u'))).toBe(true);
  });
});

describe('providers per episode', () => {
  it('judges an episode by the epoch our tip was in when it began, not its templates\' height', async () => {
    const { providerEpoch } = await import('../unknownParents');
    const e = (tip: number | null, height: number) => ({ height, facts: { tip_at_first: tip } }) as unknown as Parameters<typeof providerEpoch>[0];
    expect(providerEpoch(e(2015, 2016))).toBe(1);        // first template for height 2,016: epoch 1
    expect(providerEpoch(e(2014, 2015))).toBe(0);
    expect(providerEpoch(e(900_000, 6_976_415))).toBe(Math.floor(900_001 / 2016));   // another chain's height
    expect(providerEpoch(e(null, 900_001))).toBeNull();
  });
});
