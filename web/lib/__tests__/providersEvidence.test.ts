/**
 * The evidence behind an epoch's template providers (lib/providersEvidence.ts) from synthetic counts: the nodes (feed
 * and pool paid, never an address), the pairs (shared sets and the share of the smaller node's, none that share
 * nothing), the providers and their blocks agreeing with /api/template-providers' groups for the same rows, and the
 * cache (which epoch "last" and "current" are, one read per period, stale while a refresh runs but never past 15
 * minutes, a complete epoch kept, a failure not kept).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveTemplateProviders, EPOCH_BLOCKS, nodeKey, SEVERAL_PROVIDERS, type TemplateGroup } from '../templateProviders';
import { coalition } from '../cooperate';
import { deriveEvidence, parseEpoch, shareOf, type EvidenceInputs, type ProvidersEvidence } from '../providersEvidence';
import { E, FIRST, largeEpoch, smallEpoch } from './providersEvidenceFixture';

const nodeNames = (e: ProvidersEvidence) => e.nodes.map(n => `${n.feed}|${n.pool ?? ''}`);
const pairOf = (e: ProvidersEvidence, a: string, b: string) => {
  const [x, y] = [nodeNames(e).indexOf(a), nodeNames(e).indexOf(b)].sort((p, q) => p - q);
  return e.pairs.find(p => p[0] === x && p[1] === y);
};

describe('deriveEvidence', () => {
  it('names each node by its feed and the pool its templates pay, the most sets first', () => {
    const e = deriveEvidence(smallEpoch());
    expect(nodeNames(e)).toEqual(['PoolA|Pool A', 'FrontD|Pool D', 'PoolB|Pool B', 'PoolD|Pool D', 'PoolE|Pool E', 'PoolC|Pool C',
      'FrontOne|Pool A', 'FrontTwo|Pool A', 'Kpool|Solo K', 'PoolE|Pool A', 'PoolE|']);
    expect(e.nodes[0]).toEqual({ feed: 'PoolA', pool: 'Pool A', sets: 1000, templates: 3000, provider: 0 });
    // an unidentified payer is a node of its own, with no pool
    expect(e.nodes[10]).toMatchObject({ feed: 'PoolE', pool: null, sets: 3 });
    // nothing but the feed, the pool's name and counts: no payout address, script or pool id
    for (const n of e.nodes) expect(Object.keys(n).sort()).toEqual(['feed', 'pool', 'provider', 'sets', 'templates']);
    expect(JSON.stringify(e)).not.toMatch(/address|script|pool_id/);
  });

  it('gives each pair its shared sets and the share of the smaller node\'s sets, and leaves out pairs that share nothing', () => {
    const e = deriveEvidence(smallEpoch());
    expect(e.pair_fields).toEqual(['a', 'b', 'shared', 'share']);
    expect(pairOf(e, 'PoolA|Pool A', 'FrontOne|Pool A')!.slice(2)).toEqual([490, 0.98]);
    expect(pairOf(e, 'FrontOne|Pool A', 'FrontTwo|Pool A')!.slice(2)).toEqual([240, 0.6]);
    expect(pairOf(e, 'FrontD|Pool D', 'PoolD|Pool D')!.slice(2)).toEqual([175, 0.25]);
    expect(pairOf(e, 'PoolE|Pool E', 'PoolB|Pool B')!.slice(2)).toEqual([2, 0.003]);       // 2 / 650, rounded down
    expect(pairOf(e, 'Kpool|Solo K', 'PoolC|Pool C')).toBeUndefined();                     // shares nothing
    expect(e.pairs).toHaveLength(10);
    for (const [a, b, shared] of e.pairs) { expect(a).toBeLessThan(b); expect(shared).toBeGreaterThan(0); }
    // the largest share first
    expect(e.pairs.map(p => p[3])).toEqual([...e.pairs.map(p => p[3])].sort((x, y) => y - x));
  });

  it('rounds a share down, so one shown at the bar is at the bar', () => {
    expect(shareOf(7999, 10_000, 20_000)).toBe(0.7999);
    expect(shareOf(79_999, 100_000, 100_000)).toBe(0.7999);
    expect(shareOf(16, 20, 20)).toBe(0.8);
    expect(shareOf(57, 100, 500)).toBe(0.57);
    expect(shareOf(3, 0, 5)).toBe(0);
  });

  it('forms the providers by the site\'s rule: links at 80% of the smaller node\'s sets, joined into groups', () => {
    const e = deriveEvidence(smallEpoch());
    const p = (feed: string, pool: string | null) => e.providers[e.nodes.find(n => n.feed === feed && n.pool === pool)!.provider];
    // FrontOne and FrontTwo share 60% directly: one provider through PoolA
    expect(p('PoolA', 'Pool A')).toMatchObject({ feeds: ['FrontOne', 'FrontTwo', 'PoolA'], payers: ['Pool A'], blocks: 606, block_pools: [{ pool: 'Pool A', blocks: 606 }] });
    expect(p('FrontOne', 'Pool A')).toBe(p('FrontTwo', 'Pool A'));
    // PoolE's 12 sets paying Pool A are that provider's; the PoolE feed is listed under its largest node's provider
    expect(p('PoolE', 'Pool A')).toBe(p('PoolA', 'Pool A'));
    expect(p('PoolE', 'Pool E')).toMatchObject({ feeds: ['PoolE'], payers: ['Pool E'], blocks: 201 });
    expect(p('PoolB', 'Pool B')).toMatchObject({ feeds: ['PoolB', 'PoolC'], payers: ['Pool B', 'Pool C'], blocks: 505,
      block_pools: [{ pool: 'Pool B', blocks: 303 }, { pool: 'Pool C', blocks: 202 }] });
    // 25% is below the bar: two providers, and Pool D's blocks count for the node paying it with the most sets
    expect(p('FrontD', 'Pool D')).toMatchObject({ feeds: ['FrontD'], payers: ['Pool D'], blocks: 404 });
    expect(p('PoolD', 'Pool D')).toMatchObject({ feeds: ['PoolD'], payers: ['Pool D'], blocks: 0, block_pools: [] });
    // a node under 5 sets links to nothing and lists no feed
    expect(p('PoolE', null)).toMatchObject({ feeds: [], payers: [], blocks: 0 });
    expect(e.other_blocks).toEqual({ miner_built: 100, not_on_our_feeds: 100, unidentified: 100 });
    // every node is in exactly one provider, and the indices agree both ways
    e.providers.forEach((g, i) => { for (const k of g.nodes) expect(e.nodes[k].provider).toBe(i); });
    expect(e.providers.flatMap(g => g.nodes).sort((a, b) => a - b)).toEqual(e.nodes.map((_, i) => i));
    // most blocks first
    expect(e.providers.map(g => g.blocks)).toEqual([...e.providers.map(g => g.blocks)].sort((a, b) => b - a));
    expect([e.share_min, e.sets_min]).toEqual([0.8, 5]);
  });

  it.each([
    ['one of each case', smallEpoch(), [] as string[]],
    ['a pool\'s own template creators', smallEpoch(), ['a-']],
    ['a partly counted epoch', smallEpoch({ heights: 700, blocks: 712 }), []],
    ['an epoch the size of production\'s', largeEpoch(30), []],
  ])('agrees with /api/template-providers on providers and blocks: %s', (_, input: EvidenceInputs, ownCreatorPrefixes) => {
    const e = deriveEvidence({ ...input, ownCreatorPrefixes });
    const summary = deriveTemplateProviders({
      nodes: input.nodes, pairs: input.pairs, counted: [{ epoch: input.epoch, heights: input.heights }], blocks: input.blocks,
      poolNames: input.poolNames, ownCreatorPrefixes,
    })!;
    const column = summary.columns[0].groups;
    const key = (g: { feeds: string[]; payers: string[]; n: number; pools: string[] }) => JSON.stringify([g.feeds, g.payers, g.n, g.pools]);
    const theirs = column.filter((g: TemplateGroup) => g.kind === 'producer').map(key).sort();
    const ours = e.providers.filter(g => g.blocks > 0)
      .map(g => key({ feeds: g.feeds, payers: g.payers, n: g.blocks, pools: g.block_pools.map(b => b.pool) })).sort();
    expect(ours).toEqual(theirs);
    const n = (name: string) => column.find(g => g.name === name)?.n ?? 0;
    expect(e.other_blocks).toEqual({ miner_built: n('Miner-built'), not_on_our_feeds: n('not on our feeds'), unidentified: n('unidentified') });
    expect(e.providers.reduce((s, g) => s + g.blocks, 0) + e.other_blocks.miner_built + e.other_blocks.not_on_our_feeds + e.other_blocks.unidentified)
      .toBe(summary.columns[0].tot);
    expect(e.blocks).toBe(summary.columns[0].tot);
    // coalition summary agrees identically with cooperate.ts on /api/template-providers' column
    const colCo = coalition(summary.columns[0]);
    expect(e.coalition).toMatchObject({
      operators: colCo.operators,
      partial_pairs: colCo.partialPairs,
      proven: colCo.proven,
      tiebreak: colCo.tiebreak,
      by_name: colCo.byName,
      miner_built: colCo.minerBuilt,
      unplaced: colCo.notCollected + colCo.several + colCo.unidentified,
      k50: { k: colCo.k50.k, lo: colCo.k50.lo, hi: colCo.k50.hi, top: colCo.k50.top, top_minus_one: colCo.k50.topMinusOne },
      k33: { k: colCo.k33.k, lo: colCo.k33.lo, hi: colCo.k33.hi, top: colCo.k33.top, top_minus_one: colCo.k33.topMinusOne },
    });
  });

  it('says what it covers: the epoch\'s heights, what is counted, and whether that is final', () => {
    const full = deriveEvidence(smallEpoch());
    expect(full).toMatchObject({ epoch: E, first_height: FIRST, last_height: FIRST + 2015, heights_counted: 2016, blocks: 2016,
      complete: true, tip_height: FIRST + 3000, generated_at: Date.UTC(2026, 11, 6, 14, 3) });
    expect(full.first_block_ms).toBe(Date.UTC(2026, 10, 14));
    expect(full.last_block_ms).toBe(Date.UTC(2026, 10, 14) + 2015 * 600_000);
    expect(deriveEvidence(smallEpoch({ heights: 700, blocks: 712 }))).toMatchObject({ heights_counted: 700, blocks: 712, complete: false });
    // every block is in, the last heights' windows haven't closed: not final yet
    expect(deriveEvidence(smallEpoch({ heights: 2004 })).complete).toBe(false);
    // a block outside the epoch isn't counted
    const stray = smallEpoch({ blocks: 10 });
    stray.blocks.push({ ...stray.blocks[0], height: FIRST + EPOCH_BLOCKS });
    expect(deriveEvidence(stray).blocks).toBe(10);
    expect(deriveEvidence({ ...smallEpoch(), blocks: [] })).toMatchObject({ blocks: 0, first_block_ms: null, last_block_ms: null });
  });

  it('keeps an epoch the size of production\'s to tens of KB', () => {
    const e = deriveEvidence(largeEpoch(30));
    expect(e.nodes.length).toBeGreaterThan(40);
    expect(e.pairs.length).toBeGreaterThan(1000);            // every pair shares something: the worst case
    expect(JSON.stringify(e).length).toBeLessThan(40_000);
  });

  it('credits blocks by exact transaction-set match and agrees with /api/template-providers (including several_providers)', () => {
    const base = smallEpoch();
    // Move two Pool D blocks from FrontD to PoolD by exact match, and make one Pool Z block match two unrelated providers
    const poolDHeights = base.blocks.filter(b => b.pool_id === 4).slice(0, 2).map(b => b.height);
    const poolZHeight = base.blocks.find(b => b.pool_id === 7)!.height;
    const blockMatches = new Map([
      [poolDHeights[0], [nodeKey('PoolD', 4)]],
      [poolDHeights[1], [nodeKey('PoolD', 4)]],
      [poolZHeight, [nodeKey('PoolA', 1), nodeKey('PoolB', 2)]],
    ]);
    const e = deriveEvidence({ ...base, blockMatches });
    const summary = deriveTemplateProviders({
      nodes: base.nodes, pairs: base.pairs, counted: [{ epoch: base.epoch, heights: base.heights }],
      blocks: base.blocks, poolNames: base.poolNames, blockMatches,
    })!;
    const p = (feed: string, pool: string | null) => e.providers[e.nodes.find(n => n.feed === feed && n.pool === pool)!.provider];
    expect(p('PoolD', 'Pool D').blocks).toBe(2);
    expect(p('FrontD', 'Pool D').blocks).toBe(402);
    expect(e.other_blocks.several_providers).toBe(1);
    expect(e.other_blocks.not_on_our_feeds).toBe(99);
    const col = summary.columns[0].groups;
    expect(col.find(g => g.name === SEVERAL_PROVIDERS)?.n).toBe(1);
    expect(e.providers.reduce((s, g) => s + g.blocks, 0)
      + e.other_blocks.miner_built + e.other_blocks.not_on_our_feeds + e.other_blocks.unidentified + (e.other_blocks.several_providers ?? 0))
      .toBe(e.blocks);
  });

  it('caps miner-built creators at CREATORS_MAX (40) identically to /api/template-providers so coalition counts always agree', () => {
    // 80 distinct miner creators (750 miner-built blocks) + 32 unidentified blocks (tot = 782):
    // without the CREATORS_MAX cap on deriveEvidence, the two routes would disagree (k50 = 41 vs 42).
    const base = smallEpoch({ heights: 782, blocks: 0 });
    const blocks: EvidenceInputs['blocks'] = [];
    let h = FIRST;
    // 30 creators with 10 blocks each (300) + 50 creators with 9 blocks each (450) = 750 miner-built blocks:
    // top 40 creators sum to 30*10 + 10*9 = 390 (<= 391 = 782/2); with CREATORS_MAX=40, the remaining 360 blocks
    // count as size-1 units so k50 = 42 (390 + 1 + 1 = 392 > 391), whereas uncapped would give k50 = 41 (390 + 9).
    for (let c = 0; c < 80; c++) {
      const cnt = c < 30 ? 10 : 9;
      for (let j = 0; j < cnt; j++, h++) {
        blocks.push({ height: h, pool_id: 5, pool: 'Pool E', creator: `creator-${String(c).padStart(2, '0')}`, time_ms: Date.UTC(2026, 10, 14) + j * 600_000 });
      }
    }
    for (let j = 0; j < 32; j++, h++) {
      blocks.push({ height: h, pool_id: null, pool: null, creator: null, time_ms: Date.UTC(2026, 10, 14) + j * 600_000 });
    }
    expect(blocks).toHaveLength(782);
    const ev = deriveEvidence({ ...base, blocks });
    const summary = deriveTemplateProviders({
      nodes: base.nodes, pairs: base.pairs, counted: [{ epoch: base.epoch, heights: base.heights }],
      blocks, poolNames: base.poolNames,
    })!;
    const colCo = coalition(summary.columns[0]);
    expect(ev.coalition).toMatchObject({
      k50: {
        k: colCo.k50.k, lo: colCo.k50.lo, hi: colCo.k50.hi,
        unplaced_lo: colCo.k50.unplacedLo, unplaced_hi: colCo.k50.unplacedHi,
        proven_lo: colCo.k50.provenLo, proven_hi: colCo.k50.provenHi,
      },
      k33: {
        k: colCo.k33.k, lo: colCo.k33.lo, hi: colCo.k33.hi,
        unplaced_lo: colCo.k33.unplacedLo, unplaced_hi: colCo.k33.unplacedHi,
        proven_lo: colCo.k33.provenLo, proven_hi: colCo.k33.provenHi,
      },
    });
    expect(ev.coalition!.k50).toMatchObject({ k: 42, lo: 37, hi: 42 });
  });
});

describe('parseEpoch', () => {
  it('reads a number, current or last (the default)', () => {
    expect(parseEpoch(null)).toBe('last');
    expect(parseEpoch('')).toBe('last');
    expect(parseEpoch('last')).toBe('last');
    expect(parseEpoch('current')).toBe('current');
    expect(parseEpoch('484')).toBe(484);
    expect(parseEpoch('0')).toBe(0);
    for (const bad of ['-1', '4.5', '484e', 'now', '99999999', ' 484']) expect(parseEpoch(bad)).toBeNull();
  });
});

// --- the cache ------------------------------------------------------------------------------------------------------
const TIP = (E + 1) * EPOCH_BLOCKS + 700;         // the current epoch is E + 1; the last full one is E

async function load(o: { read?: ReturnType<typeof vi.fn>; tip?: ReturnType<typeof vi.fn> } = {}) {
  vi.resetModules();
  delete (globalThis as { __providersEvidence?: unknown }).__providersEvidence;
  process.env.ENABLE_HISTORICAL_DATA = 'true';
  process.env.POOL_BLACKLIST = 'PoolA';
  const inputs = (epoch: number) => (epoch === E ? smallEpoch() : epoch === E + 1 ? smallEpoch({ heights: 600, blocks: 700, epoch }) : null);
  const read = o.read ?? vi.fn(async (epoch: number) => inputs(epoch));
  const tip = o.tip ?? vi.fn().mockResolvedValue(TIP);
  vi.doMock('../db/template-providers', () => ({ getEpochEvidenceInputs: read }));
  vi.doMock('../db/unknown-parents', () => ({ getBestTipHeight: tip }));
  return { ...(await import('../providersEvidence')), read, tip };
}
const settle = () => new Promise(r => setTimeout(r, 0));

describe('getEvidence', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.doUnmock('../db/template-providers');
    vi.doUnmock('../db/unknown-parents');
    delete process.env.POOL_BLACKLIST;
  });

  it('"last" is the epoch before the tip\'s, "current" the tip\'s, and a number is that epoch', async () => {
    const { getEvidence, read } = await load();
    expect((await getEvidence('last'))!.epoch).toBe(E);
    expect((await getEvidence('current'))!.epoch).toBe(E + 1);
    expect((await getEvidence(E))!.epoch).toBe(E);
    // every pool is counted (POOL_BLACKLIST hides live work only): no name is passed to the read
    expect(read.mock.calls).toEqual([[E, []], [E + 1, []]]);
    // the tip is raised to a block read after it
    expect((await getEvidence('last'))!.tip_height).toBe(TIP);
  });

  it('answers null for an epoch with nothing counted, and reads nothing for one that hasn\'t begun or without a tip', async () => {
    const { getEvidence, read } = await load();
    expect(await getEvidence(E - 1)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(await getEvidence(E + 2)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    const none = await load({ tip: vi.fn().mockResolvedValue(null) });
    expect(await none.getEvidence('last')).toBeNull();
    expect(none.read).not.toHaveBeenCalled();
  });

  it('computes the current epoch once per period, serves it stale while refreshing, and does not keep a failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { getEvidence, read } = await load();
    const first = (await getEvidence('current'))!;
    expect(first.generated_at).toBe(Date.now());
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await getEvidence(E + 1))!.generated_at).toBe(first.generated_at);      // cached: it keeps its time
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    let release!: (v: unknown) => void;
    read.mockReturnValueOnce(new Promise(r => { release = r; }));
    expect((await getEvidence('current'))!.generated_at).toBe(first.generated_at);  // the refresh is running: the previous result
    expect(read).toHaveBeenCalledTimes(2);
    release(smallEpoch({ heights: 601, blocks: 701, epoch: E + 1 }));
    await settle();
    expect((await getEvidence('current'))!.heights_counted).toBe(601);
    vi.setSystemTime(Date.now() + 6 * 60_000);
    read.mockRejectedValueOnce(new Error('db down'));
    expect((await getEvidence('current'))!.heights_counted).toBe(601);              // stale while the failing refresh runs
    await settle();
    expect((await getEvidence('current'))!.heights_counted).toBe(601);              // the failure wasn't kept: a new refresh started
    await settle();
    expect(read).toHaveBeenCalledTimes(4);
    expect((await getEvidence('current'))!.heights_counted).toBe(600);
  });

  it('never serves a provisional result more than 15 minutes old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { getEvidence, read } = await load();
    await getEvidence('current');
    // a process nobody asked for 16 minutes: the request waits for the new result
    vi.setSystemTime(Date.now() + 16 * 60_000);
    let release!: (v: unknown) => void;
    read.mockReturnValueOnce(new Promise(r => { release = r; }));
    const waiting = getEvidence('current');
    release(smallEpoch({ heights: 640, blocks: 730, epoch: E + 1 }));
    const fresh = (await waiting)!;
    expect(fresh.heights_counted).toBe(640);
    expect(fresh.generated_at).toBe(Date.now());
    // and when that refresh fails, the request fails: it doesn't fall back to the old result
    vi.setSystemTime(Date.now() + 16 * 60_000);
    read.mockRejectedValueOnce(new Error('db down'));
    await expect(getEvidence('current')).rejects.toThrow('db down');
    expect((await getEvidence('current'))!.heights_counted).toBe(600);              // the failure wasn't kept
  });

  it('keeps a complete epoch for an hour, and serves it whatever its age while it is read again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { getEvidence, read } = await load();
    const first = (await getEvidence('last'))!;
    expect(first.complete).toBe(true);
    vi.setSystemTime(Date.now() + 50 * 60_000);
    expect((await getEvidence(E))!.generated_at).toBe(first.generated_at);
    expect(read).toHaveBeenCalledTimes(1);
    // after an hour it is read again (history can be re-counted); the old result is final, so nobody waits for that
    vi.setSystemTime(Date.now() + 11 * 60_000);
    let release!: (v: unknown) => void;
    read.mockReturnValueOnce(new Promise(r => { release = r; }));
    expect((await getEvidence(E))!.generated_at).toBe(first.generated_at);
    expect(read).toHaveBeenCalledTimes(2);
    release(smallEpoch());
    await settle();
    expect((await getEvidence(E))!.generated_at).toBe(Date.now());
    // a failed read of a complete epoch serves the last good result
    vi.setSystemTime(Date.now() + 61 * 60_000);
    read.mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await getEvidence(E))!.complete).toBe(true);
  });

  it('reads the tip at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { getEvidence, tip } = await load();
    await getEvidence('last'); await getEvidence('last'); await getEvidence(E);
    // once to tell which epoch "last" is, once inside the one computation
    expect(tip).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 61_000);
    tip.mockResolvedValue(TIP + EPOCH_BLOCKS);               // the next epoch began: "last" moves on with the tip
    expect((await getEvidence('last'))!.epoch).toBe(E + 1);
  });

  it('loads the last full epoch and the current one for the text page', async () => {
    const { loadGuideEvidence } = await load();
    const g = (await loadGuideEvidence())!;
    expect([g.last!.epoch, g.current!.epoch, g.current_epoch]).toEqual([E, E + 1, E + 1]);
    const early = await load({ read: vi.fn(async (epoch: number) => (epoch === E ? smallEpoch() : null)) });
    expect(await early.loadGuideEvidence()).toMatchObject({ current: null, current_epoch: E + 1 });
    const none = await load({ tip: vi.fn().mockResolvedValue(null) });
    expect(await none.loadGuideEvidence()).toEqual({ last: null, current: null, current_epoch: null });
  });
});
