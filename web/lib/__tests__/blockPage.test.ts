import { describe, expect, it } from 'vitest';
import {
  AXIS_MIN_MS, bandSteps, blockSetKey, blockTimeline, compactSpan, coverage, epochOf, findingLines, hasFork,
  logAxis, logGrid, offChainFeeds, rawRow, rawTemplates, rawUs, shortSpan, zeroFromRows,
} from '../blockPage';
import { blockArrivalMs } from '../blockArrival';
import { feedWeights } from '../homeForks';
import type { DigestBlock, DigestFeed, DigestParent, HeightDigest } from '../heightDigest';
import type { SortedRow } from '@/types/tableTypes';

// The Block page's data shaping (#459, #478): the timeline and its band from the height digest's per-feed numbers, the
// findings' lines, and the raw template list.

const feed = (name: string, first: number, empty: number | null, reliable = true, o: Partial<DigestFeed> = {}): DigestFeed => ({
  feed: name, connections: 2, templates: 10, sets: 5, empty_templates: empty ? 1 : 0, empty_ms: empty, first_ms: first, reliable,
  parents: 1, templates_per_min: null, sets_per_min: null,
  base: { heights: 20, templates_per_min: null, sets_per_min: null, empty_ms: 300, first_ms: 40 }, ...o,
});

const ns = (ms: number) => (BigInt(ms) * BigInt(1_000_000)).toString(16);
let seq = 0;
const row = (pool: string, ms: number, o: Partial<SortedRow> = {}): SortedRow => ({
  pool_name: pool, timestamp: ns(ms), raw_timestamp: ns(ms), height: 100, prev_hash: 'p', version: '20000000',
  coinbase1: '', coinbase2: '', extranonce1: '', extranonce2_length: 8, clean_jobs: false, first_transaction: 'tx',
  fee_rate: 1, merkle_branches: ['a'], coinbaseRaw: '', coinbaseScriptASCII: '/x/', coinbaseOutputValue: 3e8,
  feeRateComputed: 1, coinbase_outputs: [], job_id: String(seq++), source_id: 1, ...o,
});

describe('epochOf', () => {
  it('places a height in its difficulty epoch, 1 to 2,016', () => {
    expect(epochOf(2016 * 485)).toEqual({ epoch: 485, block: 1 });
    expect(epochOf(2016 * 486 - 1)).toEqual({ epoch: 485, block: 2016 });
  });
});

describe('logAxis', () => {
  it('runs from the clock bound to the first 1, 2 or 5 × a power of ten at or above the largest value, at least 1 s', () => {
    expect(logAxis(400).topMs).toBe(1000);
    expect(logAxis(1500).topMs).toBe(2000);
    expect(logAxis(3200).topMs).toBe(5000);
    expect(logAxis(32_000).topMs).toBe(50_000);
    expect(logAxis(3200).ticks).toEqual([10, 100, 1000]);
  });
  it('pins anything within the clock bound to the left edge', () => {
    const ax = logAxis(1000);
    expect(ax.x(0)).toBe(0);
    expect(ax.x(AXIS_MIN_MS)).toBe(0);
    expect(ax.x(100)).toBeCloseTo(50);
    expect(ax.x(1000)).toBe(100);
    expect(ax.x(5000)).toBe(100);
  });
  it('labels spans', () => {
    expect([0, 38, 420, 3210, 41_000, 521_000].map(shortSpan)).toEqual(['0 ms', '38 ms', '420 ms', '3.21 s', '41 s', '8 min 41 s']);
  });
});

describe('coverage', () => {
  it('counts the feeds, the reliable ones and the absent ones', () => {
    expect(coverage({ feeds: [feed('A', 0, 0), feed('M', 0, 0, false)], absent_feeds: [{ feed: 'X', prev: 19 }] }))
      .toEqual({ feeds: 2, reliable: 1, absent: [{ feed: 'X', prev: 19 }] });
  });
});

describe('axis grids', () => {
  it('draws log gridlines at 1, 2 and 5 of each decade', () => {
    expect(logGrid(1000).map(g => `${g.ms}${g.major ? '*' : ''}`)).toEqual(['10*', '20', '50', '100*', '200', '500', '1000*']);
  });
});

const digestBlock = (o: Partial<DigestBlock> = {}): DigestBlock => ({
  hash: 'h'.repeat(64), pool: 'P', identified_by: 'address', template_creator: null, seen_ms: 1_000_460_000, seen_via: 'zmq',
  time_ms: 0, transactions: 10, size: 1000, weight: 4000, findings: [],
  match: { state: 'verified', feeds: [{ feed: 'B', connections: ['a'], lead_ms: 10_000, templates: 2, coinbase: 'coinbase' }], closest: null },
  ...o,
});

describe('blockTimeline', () => {
  const feeds = [feed('B', 120, 0), feed('A', 0, 350), feed('C', 50, null), feed('M', 10, 0, false), feed('V', 0, 0, false, { first_ms: null })];
  it('places reliable feeds by first template: empty first, then the first with transactions; the block and the match', () => {
    const t = blockTimeline({ feeds, block: digestBlock() }, 1_000_000_000);
    expect(t.rows.map(r => [r.feed, r.firstMs, r.withTxMs, r.emptyFirst, r.matchMs])).toEqual([
      ['A', 0, 350, true, null], ['C', 50, null, true, null], ['B', 120, 120, false, 450_000],
    ]);
    expect(t.blockMs).toBe(460_000);
    expect(t.endMs).toBe(460_000);
    expect(t.midHeight).toEqual(['M']);
    expect(t.untimed).toEqual(['V']);
  });
  it('places pre-Nov-18 live arrivals (seen_via null with seen_ms) and rejects reconciled or unseen blocks', () => {
    const preNov18 = blockTimeline({ feeds, block: digestBlock({ seen_via: null }) }, 1_000_000_000);
    expect(preNov18.blockMs).toBe(460_000);
    expect(preNov18.rows.find(r => r.feed === 'B')?.matchMs).toBe(450_000);
    expect(preNov18.endMs).toBe(460_000);

    const reconciled = blockTimeline({ feeds, block: digestBlock({ seen_via: 'reconcile' }) }, 1_000_000_000);
    expect(reconciled.blockMs).toBeNull();
    expect(reconciled.rows.every(r => r.matchMs === null)).toBe(true);
    expect(reconciled.endMs).toBe(350);

    const unseen = blockTimeline({ feeds, block: digestBlock({ seen_ms: null, seen_via: null }) }, 1_000_000_000);
    expect(unseen.blockMs).toBeNull();
    expect(blockTimeline({ feeds, block: digestBlock() }, null).blockMs).toBeNull();
  });
});

describe('blockArrivalMs', () => {
  it('accepts zmq and pre-Nov-18 null seen_via, rejects reconcile and null seen_ms', () => {
    expect(blockArrivalMs({ seen_ms: 1000, seen_via: 'zmq' })).toBe(1000);
    expect(blockArrivalMs({ seen_ms: '1000', seen_via: null })).toBe(1000);
    expect(blockArrivalMs({ seen_ms: 1000, seen_via: 'reconcile' })).toBeNull();
    expect(blockArrivalMs({ seen_ms: null, seen_via: null })).toBeNull();
    expect(blockArrivalMs(null)).toBeNull();
  });
});

describe('zeroFromRows', () => {
  it('is the earliest placed feed\'s first receive time minus its first_ms', () => {
    const d = { feeds: [feed('A', 0, 0), feed('B', 40, 0)] };
    expect(zeroFromRows(d, [row('B', 5040), row('B', 6000)])).toBe(5000);
    expect(zeroFromRows(d, [row('A', 4990), row('B', 5040)])).toBe(4990);
    expect(zeroFromRows(d, [row('X', 1)])).toBeNull();
  });
});

describe('the band', () => {
  const rows = blockTimeline({ feeds: [feed('A', 0, 300), feed('B', 100, 0), feed('C', 200, null)], block: null }, null).rows;
  it('sums the weights of feeds building with transactions and of those on empty templates, from their first template', () => {
    const w = new Map([['A', 20], ['B', 10], ['C', 5]]);
    expect(bandSteps(rows, w, 1000)).toEqual([
      { t: 0, full: 0, empty: 20 }, { t: 100, full: 10, empty: 20 }, { t: 200, full: 10, empty: 25 }, { t: 300, full: 30, empty: 5 },
    ]);
  });
  it('leaves out skipped feeds and steps at or after the end', () => {
    const w = new Map([['A', 20], ['B', 10], ['C', 5]]);
    expect(bandSteps(rows, w, 250, new Set(['A']))).toEqual([{ t: 0, full: 0, empty: 0 }, { t: 100, full: 10, empty: 0 }, { t: 200, full: 10, empty: 5 }]);
  });
  it('splits a pool\'s share over its feeds (the Forks tile\'s weights)', () => {
    const w = feedWeights(['A', 'B', 'C'], f => (f === 'C' ? null : 'Pool'), () => 30);
    expect([...w]).toEqual([['A', 15], ['B', 15], ['C', 0]]);
  });
  it('leaves out feeds only on another parent than the active chain\'s block', () => {
    const parent = (kind: DigestParent['kind'], names: string[]): DigestParent => ({ hash: kind, kind, pool: null, feeds: names.length, templates: 1, names });
    const d = { feeds: [feed('A', 0, 0), feed('S', 0, 0), feed('T', 0, 0, true, { parents: 2 })], parents: [parent('active', []), parent('stale', ['S', 'T'])] };
    expect([...offChainFeeds(d)]).toEqual(['S']);
    expect(offChainFeeds({ ...d, parents: [parent('unknown', ['S'])] }).size).toBe(0);
  });
});

describe('findings', () => {
  const base = { from_height: 80, to_height: 99 } as HeightDigest['baseline'];
  it('is empty for an ordinary height (the card is hidden)', () => {
    expect(findingLines({ height: 100, block: digestBlock(), parents: [], departures: [], baseline: base })).toEqual([]);
  });
  it('gives each departure one line and a line of detail', () => {
    const l = findingLines({ height: 100, block: digestBlock(), parents: [], baseline: base, departures: [
      { kind: 'empty_long', feed: 'A', value_ms: 41_000, median_ms: 300, max_ms: 2100 },
      { kind: 'feed_absent', feed: 'Z', prev: 19 },
    ] });
    expect(l).toEqual([
      { text: 'A sent only empty templates for 41 s', detail: 'at most 2.10 s at the 20 heights before (median 300 ms)' },
      { text: 'No template from Z', detail: 'it sent templates at 19 of the 20 heights before; a gap in our collection looks the same' },
    ]);
  });
  it('says templates on several parents even without the block before to compare with', () => {
    const p = (hash: string, feeds: number): DigestParent => ({ hash, kind: 'unknown', pool: null, feeds, templates: 1, names: [] });
    const d = { height: 100, block: null, parents: [p('a'.repeat(64), 3), p('b'.repeat(64), 1)], departures: [], baseline: base };
    expect(findingLines(d).map(x => x.text)).toEqual(['Templates on 2 parents']);
    expect(hasFork(d)).toBe(true);
    expect(hasFork({ block: null, parents: [] })).toBe(false);
  });
  it('formats rare mid-height tag, payout, and version changes for the Findings card', () => {
    const l = findingLines({
      height: 100, block: digestBlock(), parents: [], baseline: base, departures: [
        { kind: 'mid_height_change', feed: 'Alpha', what: 'tag', values: ['/PoolA/', ''], distinct: 2, connections: 2 },
        { kind: 'mid_height_change', feed: 'Beta', what: 'payout', values: ['bc1q1111…111111', '1A1zP1eP…divfNa'], distinct: 2, connections: 1 },
        { kind: 'mid_height_change', feed: 'Gamma', what: 'version', values: ['0x20000000', '0x20000010'], distinct: 5, connections: 1 },
      ],
    });
    expect(l).toEqual([
      { text: 'Alpha changed coinbase tag mid-height', detail: '/PoolA/ → (none) (observed; on 2 connections)' },
      { text: 'Beta changed coinbase payout outputs mid-height', detail: 'bc1q1111…111111 → 1A1zP1eP…divfNa (observed)' },
      { text: 'Gamma changed block version mid-height', detail: '0x20000000 → 0x20000010 (5 distinct) (observed, excluding BIP320 rolling bits)' },
    ]);
  });
});

describe('the raw list', () => {
  const rows = [row('A', 1000), row('B', 1100), row('A', 2000), row('B', 9000), row('A', 3000), row('V', 500, { vpn: true })];
  const ms = (r: { raw_timestamp: string; timestamp: string }) => (rawUs(r) as number) / 1000;
  it('lists every template oldest first as received, a VPN-only row last', () => {
    expect(rawTemplates(rows, 'all', null).map(r => [r.pool_name, ms(r)])).toEqual([
      ['A', 1000], ['B', 1100], ['A', 2000], ['A', 3000], ['B', 9000], ['V', 500],
    ]);
  });
  it('first per feed, last per feed before the block reached our node', () => {
    expect(rawTemplates(rows, 'first', null).map(ms)).toEqual([1000, 1100, 500]);
    expect(rawTemplates(rows, 'last', null).map(ms)).toEqual([3000, 9000, 500]);
    expect(rawTemplates(rows, 'last', 5000).map(ms)).toEqual([1100, 3000, 500]);
  });
  it('reads the received time as received, not latency adjusted', () => {
    expect(rawUs(row('A', 1234, { timestamp: (BigInt(999) * BigInt(1_000_000)).toString(16) }))).toBe(1_234_000);
  });

  // a coinbase from its stratum parts: version 2, one input with a height push, a tag and the extranonce, two outputs
  const le = (n: number, bytes: number) => { let h = ''; for (let i = 0; i < bytes; i++) h += (Math.floor(n / 256 ** i) % 256).toString(16).padStart(2, '0'); return h; };
  const tag = Buffer.from('/TestPool/', 'ascii').toString('hex');
  const sigBefore = '03' + le(100, 3) + (tag.length / 2).toString(16).padStart(2, '0') + tag;
  const sigLen = sigBefore.length / 2 + 4 + 8;
  const cb1 = le(2, 4) + '01' + '00'.repeat(32) + 'ffffffff' + sigLen.toString(16).padStart(2, '0') + sigBefore;
  const out = (v: number) => le(v, 8) + '16' + '0014' + '11'.repeat(20);
  const cb2 = 'ffffffff' + '02' + out(312_500_000) + out(1_234_567) + '00000000';
  it('formats a template: UTC with ms, the coinbase outputs added up, its tag, ntime decoded', () => {
    const r = row('A', 1_797_354_101_566, {
      coinbase1: cb1, coinbase2: cb2, extranonce1: 'a1b2c3d4', extranonce2_length: 8, ntime: '6b2c3a75', nbits: '17021709',
      prev_hash: '0'.repeat(56) + '04596e97', clean_jobs: true, merkle_branches: ['b1', 'b2'], conns: ['e', 'd'],
    });
    const x = rawRow(r);
    expect(x.utc).toBe(new Date(1_797_354_101_566).toISOString().slice(11, 23));
    expect(x.outputBtc).toBe('3.13734567');
    expect(x.tag).toContain('/TestPool/');
    expect(x.ntime).toBe('6b2c3a75');
    expect(x.ntimeUtc).toBe(`${new Date(0x6b2c3a75 * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`);
    expect([x.cleanJobs, x.branches, x.set, x.firstBranch, x.conns]).toEqual([true, 2, 'b1,b2', 'b1', ['e', 'd']]);
    expect(x.nbits).toBe('17021709');
  });
  it('has no output total for a coinbase that does not parse', () => {
    const x = rawRow(row('A', 2000, { vpn: true, merkle_branches: [] }));
    expect(x.outputBtc).toBeNull();
    expect([x.set, x.firstBranch]).toEqual(['', null]);
  });
  it('finds the block\'s set among the rows: the matched feed\'s template nearest its first receive time', () => {
    const rs = [row('A', 1000, { merkle_branches: ['x'] }), row('A', 2000, { merkle_branches: ['y'] }), row('B', 2001, { merkle_branches: ['z'] })];
    expect(blockSetKey(rs, [{ feed: 'A', us: 1_990_000 }])).toBe('y');
    expect(blockSetKey(rs, [])).toBeNull();
  });
});

describe('compactSpan', () => {
  it('reads like the mockup\'s axis', () => {
    expect([320, 41_200, 461_000, 7_500_000].map(compactSpan)).toEqual(['320 ms', '41.2s', '7m 41s', '2h 5m']);
  });
});
