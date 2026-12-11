import { describe, expect, it } from 'vitest';
import { raceRows } from '../forkRaces';
import {
  evidence, groupOf, hasInvalidCoinbase, headerSource, heightMiners, lastParents, sides, laneRuns, onFork, roleOf, runAt, type ForkEpisode,
} from '../forksPage';

const ep = (parent: string, height: number, kind: ForkEpisode['kind'], pools: string[], o: Partial<ForkEpisode> = {}): ForkEpisode => ({
  parent, height, heights: [height], kind,
  pools: pools.map(pool => ({ pool, connections: ['a'], templates: 3 })),
  first_ms: height * 1000, last_ms: height * 1000 + 5000, duration_ms: 5000, templates: 3 * pools.length,
  facts: {
    tip_at_first: height - 1, nbits: ['17023a04'], bitcoin_bits: '17023a04', bitcoin_difficulty: true, pow_ok: true,
    pow_bits: '17023a04', stale_block: kind === 'stale' ? { height: height - 1, header_source: null, miner: 'Pool M', prev: null } : null,
  },
  invalid_coinbase: null,
  ...o,
});

describe('groups', () => {
  it('puts both kinds of invalid work in one group, and keeps a race with an invalid coinbase a race', () => {
    const [a] = raceRows([ep('p1', 100, 'invalid_parent', ['A'])]);
    const [b] = raceRows([ep('p2', 100, 'invalid_coinbase', ['A'])]);
    const [c] = raceRows([ep('p3', 100, 'stale', ['A'], { invalid_coinbase: { height: 100, pools: [{ pool: 'A', templates: 1, total_sats: 1, subsidy_sats: 0 }] } })]);
    expect([groupOf(a), groupOf(b), groupOf(c)]).toEqual(['invalid', 'invalid', 'stale']);
    expect(hasInvalidCoinbase(c)).toBe(true);
    expect(hasInvalidCoinbase(a)).toBe(false);
  });
});

describe('runs', () => {
  const parents = [
    { status: 'canonical' as const, kind: null },
    { status: 'stale' as const, kind: null },
    { status: 'previous' as const, kind: null },
    { status: 'unknown' as const, kind: 'other_chain' as const },
  ];
  it('ends each run at the next one, the last at the lane end', () => {
    const runs = laneRuns({ runs: [[0, 1, 0, 1], [400, 1, 0, 0], [900, 0, 1, 0]], end: 5000 }, parents);
    expect(runs.map(r => [r.from, r.to, r.role, r.invalid, r.empty])).toEqual([
      [0, 400, 'stale', false, true], [400, 900, 'stale', false, false], [900, 5000, 'canonical', true, false],
    ]);
  });
  it('tells which lanes worked on another parent, and finds the run at a time', () => {
    const forked = laneRuns({ runs: [[0, 0, 0, 0], [10, 3, 0, 0]], end: 50 }, parents);
    const home = laneRuns({ runs: [[0, 2, 0, 0], [10, 0, 0, 0]], end: 50 }, parents);
    expect([onFork(forked), onFork(home)]).toEqual([true, false]);
    expect(runAt(forked, 20)?.role).toBe('other_chain');
    expect(runAt(forked, 60)).toBeNull();
  });
  it('reads an unknown parent without a kind as undetermined', () => {
    expect(roleOf({ status: 'unknown', kind: null })).toBe('undetermined');
  });
});

describe('evidence', () => {
  it('names the recorded stale block and its miner, and says when a kind is inferred', () => {
    expect(evidence(ep('p', 1000, 'stale', ['A']))).toBe('Built on a stale block we recorded at 999, mined by Pool M.');
    expect(evidence(ep('p', 1000, 'bitcoin_block', ['A']))).toMatch(/inferred/);
    expect(evidence(ep('p', 1000, 'other_chain', ['A'], { facts: { ...ep('p', 1000, 'other_chain', []).facts, tip_at_first: 1500, nbits: ['1a00ffff'] } })))
      .toMatch(/1a00ffff.*Inferred\. Its height, 999, is 501 blocks below our tip then\./);
  });
  it('says who an invalid coinbase paid, against the subsidy', () => {
    const e = ep('p', 1000, 'invalid_coinbase', ['A'], { invalid_coinbase: { height: 1000, pools: [{ pool: 'A', templates: 1, total_sats: 400_000_000, subsidy_sats: 312_500_000 }] } });
    expect(evidence(e)).toContain('A 4.00000000 BTC against a subsidy of 3.12500000 BTC');
  });
});

describe('heightMiners', () => {
  it('names the active chain block\'s miner and the stale block\'s, falling back to the summary\'s record', () => {
    const [row] = raceRows([ep('s', 1000, 'stale', ['A'])]);
    const m = heightMiners([
      { hash: 'best', height: 999, best: true, miner: 'Pool W' },
      { hash: 's', height: 999, best: false, miner: null },
      { hash: 'next', height: 1000, best: true, miner: 'Pool N' },
    ], row);
    expect(m).toEqual({ active: { miner: 'Pool W', hash: 'best' }, stale: [{ miner: 'Pool M', hash: 's' }] });
  });
  it('has the stale block from the summary before the timeline is read', () => {
    const [row] = raceRows([ep('s', 1000, 'stale', ['A'])]);
    expect(heightMiners(null, row)).toEqual({ active: null, stale: [{ miner: 'Pool M', hash: 's' }] });
  });
});

describe('headerSource', () => {
  it('links the public stale-blocks dataset and words our node plainly', () => {
    expect(headerSource('bitcoin-data/stale-blocks')).toEqual({ text: 'bitcoin-data/stale-blocks', href: 'https://github.com/bitcoin-data/stale-blocks' });
    expect(headerSource('node')).toEqual({ text: 'our node' });
    expect(headerSource(null)).toBeNull();
  });
});

describe('sides', () => {
  const parents = [
    { hash: 'best', status: 'canonical' as const, kind: null },
    { hash: 'stale', status: 'stale' as const, kind: null },
    { hash: 'prev', status: 'previous' as const, kind: null },
  ];
  const lane = (pool: string, runs: [number, number][]) => ({ pool, runs: laneRuns({ runs: runs.map(([a, p]) => [a, p, 0, 0] as [number, number, 0, 0]), end: 1000 }, parents) });
  it('counts pools per block (a switcher on both), and their providers, with unknown ones apart', () => {
    const s = sides([lane('A', [[0, 1]]), lane('B', [[0, 1]]), lane('C', [[0, 0], [10, 1]]), lane('D', [[0, 2], [5, 0]])], parents, [['A', 'B', 'X'], ['D']]);
    expect(s.map(x => [x.role, x.pools, x.providers, x.unknown])).toEqual([
      ['canonical', ['C', 'D'], [['D']], ['C']],
      ['stale', ['A', 'B', 'C'], [['A', 'B']], ['C']],
    ]);
  });
  it('treats every pool as an unknown provider when the epoch has no grouping', () => {
    expect(sides([lane('A', [[0, 1]])], parents, null)[0].unknown).toEqual(['A']);
  });
});

describe('lastParents', () => {
  const parents = [
    { status: 'canonical' as const, kind: null },
    { status: 'stale' as const, kind: null },
    { status: 'previous' as const, kind: null },
  ];
  const lane = (pool: string, runs: [number, number][]) => ({ pool, runs: laneRuns({ runs: runs.map(([a, p]) => [a, p, 0, 0] as [number, number, 0, 0]), end: 1000 }, parents) });
  it('places each pool on its last parent, and marks a switch between blocks but not going back', () => {
    const m = lastParents([lane('A', [[0, 1]]), lane('B', [[0, 0], [5, 1]]), lane('C', [[0, 1], [9, 2]])]);
    expect([...m.entries()]).toEqual([
      ['A', { parent: 1, switched: false }], ['B', { parent: 1, switched: true }], ['C', { parent: 2, switched: false }],
    ]);
  });
});
