import { describe, expect, it } from 'vitest';
import { raceRows } from '../forkRaces';
import { groupOf, laneRuns, roleOf, type ForkEpisode } from '../forksPage';

const ep = (parent: string, height: number, kind: ForkEpisode['kind'], pools: string[], o: Partial<ForkEpisode> = {}): ForkEpisode => ({
  parent, height, heights: [height], kind,
  pools: pools.map(pool => ({ pool, connections: ['a'], templates: 3 })),
  first_ms: height * 1000, last_ms: height * 1000 + 5000, duration_ms: 5000, from_ms: height * 1000, templates: 3 * pools.length,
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
  it('reads an unknown parent without a kind as undetermined', () => {
    expect(roleOf({ status: 'unknown', kind: null })).toBe('undetermined');
  });
});
