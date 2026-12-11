import { describe, expect, it } from 'vitest';
import {
  AXIS_MIN_MS, changedCells, linearTicks, logGrid, coverage, emptyFirst, epochOf, firstReceivedMs, firstTemplates, logAxis, shortSpan,
  templateList, tickLabel,
} from '../blockPage';
import type { DigestFeed } from '../heightDigest';
import type { SortedRow } from '@/types/tableTypes';

// The Block page's data shaping (#459): time to first template and empty templates first from the height digest's
// per-feed numbers, and the template list's modes and changed cells.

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

describe('firstTemplates', () => {
  it('places reliable feeds by first template, with their first template with transactions', () => {
    const t = firstTemplates([feed('B', 120, 0), feed('A', 0, 350), feed('C', 50, null), feed('M', 10, 0, false)]);
    expect(t.rows.map(r => [r.feed, r.firstMs, r.emptyMs, r.withTxMs])).toEqual([
      ['A', 0, 350, 350], ['C', 50, null, null], ['B', 120, 0, 120],
    ]);
    expect(t.rows[0].usualFirstMs).toBe(40);
  });
  it('lists feeds connected mid-height apart, never placed', () => {
    const t = firstTemplates([feed('Z', 5, 0, false), feed('Y', 900, 0, false)]);
    expect(t.rows).toEqual([]);
    expect(t.midHeight).toEqual(['Y', 'Z']);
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
  it('labels ticks and spans', () => {
    expect([10, 100, 1000, 10_000].map(tickLabel)).toEqual(['10 ms', '100 ms', '1 s', '10 s']);
    expect([0, 38, 420, 3210, 41_000, 521_000].map(shortSpan)).toEqual(['0 ms', '38 ms', '420 ms', '3.21 s', '41 s', '8 min 41 s']);
  });
});

describe('emptyFirst', () => {
  it('lists reliable feeds whose first template was empty, longest first, and the feeds with only empty ones', () => {
    const e = emptyFirst([feed('A', 0, 350), feed('B', 5, 0), feed('C', 9, 2100), feed('D', 3, null), feed('M', 1, 900, false)]);
    expect(e.rows.map(r => [r.feed, r.emptyMs])).toEqual([['C', 2100], ['A', 350]]);
    expect(e.onlyEmpty).toEqual(['D']);
    expect(e.of).toBe(4);
    expect(e.maxMs).toBe(2100);
  });
});

describe('coverage', () => {
  it('counts the feeds, the reliable ones and the absent ones', () => {
    expect(coverage({ feeds: [feed('A', 0, 0), feed('M', 0, 0, false)], absent_feeds: [{ feed: 'X', prev: 19 }] }))
      .toEqual({ feeds: 2, reliable: 1, absent: [{ feed: 'X', prev: 19 }] });
  });
});

describe('templateList', () => {
  const rows = [row('A', 1000), row('B', 1100), row('A', 2000), row('B', 9000), row('A', 3000)];
  const opts = { hidden: new Set<string>(), sort: 'asc' as const, blockSeenMs: null };
  it('first per pool, last per pool, all', () => {
    expect(templateList(rows, { ...opts, mode: 'first' }).map(r => [r.pool_name, firstReceivedMs([r])])).toEqual([['A', 1000], ['B', 1100]]);
    expect(templateList(rows, { ...opts, mode: 'last' }).map(r => [r.pool_name, firstReceivedMs([r])])).toEqual([['A', 3000], ['B', 9000]]);
    expect(templateList(rows, { ...opts, mode: 'all' })).toHaveLength(5);
  });
  it('last per pool stops at the block reaching our node', () => {
    expect(templateList(rows, { ...opts, mode: 'last', blockSeenMs: 5000 }).map(r => firstReceivedMs([r]))).toEqual([1100, 3000]);
  });
  it('leaves out switched-off pools and orders newest first on request', () => {
    expect(templateList(rows, { ...opts, mode: 'all', hidden: new Set(['B']), sort: 'desc' }).map(r => firstReceivedMs([r])))
      .toEqual([3000, 2000, 1000]);
  });
});

describe('changedCells', () => {
  it('marks the cells that differ from the same pool and connection\'s previous template', () => {
    const a1 = row('A', 1000);
    const a2 = row('A', 2000, { merkle_branches: ['b'], first_transaction: 'tx2' });
    const a3 = row('A', 3000, { merkle_branches: ['b'], first_transaction: 'tx2', prev_hash: 'q', clean_jobs: true });
    const b1 = row('B', 1500, { coinbaseScriptASCII: '/y/' });
    const other = row('A', 2500, { source_id: 2, coinbaseScriptASCII: '/z/' });   // another connection: its own chain
    const m = changedCells([a3, b1, a1, other, a2]);
    expect([...m.get(a1)!]).toEqual([]);
    expect([...m.get(a2)!].sort()).toEqual(['first', 'set']);
    expect([...m.get(a3)!].sort()).toEqual(['clean', 'parent']);
    expect([...m.get(b1)!]).toEqual([]);
    expect([...m.get(other)!]).toEqual([]);
  });
  it('never marks nTime or the receive time, which always change', () => {
    const m = changedCells([row('A', 1000, { ntime: '1' }), row('A', 2000, { ntime: '2' })]);
    expect([...m.values()].every(s => s.size === 0)).toBe(true);
  });
});

describe('axis grids', () => {
  it('draws log gridlines at 1, 2 and 5 of each decade', () => {
    expect(logGrid(1000).map(g => `${g.ms}${g.major ? '*' : ''}`)).toEqual(['10*', '20', '50', '100*', '200', '500', '1000*']);
  });
  it('picks round linear steps', () => {
    expect(linearTicks(749)).toEqual({ topMs: 800, ticks: [0, 200, 400, 600, 800] });
    expect(linearTicks(30_000)).toEqual({ topMs: 30_000, ticks: [0, 10_000, 20_000, 30_000] });
    expect(linearTicks(57).ticks.at(-1)).toBeGreaterThanOrEqual(57);
  });
  it('labels minutes', () => {
    expect(tickLabel(90_000)).toBe('1.5 min');
  });
});
