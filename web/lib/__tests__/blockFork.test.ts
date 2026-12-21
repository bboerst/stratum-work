import { describe, expect, it } from 'vitest';
import { blockForkView, colourOf, placeLabels } from '../blockFork';
import type { LaneParent, LaneRun } from '../forkLanes';
import type { ArrivalBlock } from '../forkTimelineAxis';

// The Block page's fork card (#478): runs coloured by parent, empty runs soft, on the timeline's axis.

const parents: LaneParent[] = [
  { hash: 'win', status: 'canonical', kind: null },
  { hash: 'lose', status: 'stale', kind: null },
  { hash: 'bad', status: null, kind: 'invalid_parent' },
  { hash: 'back', status: 'previous', kind: null },
];
const lanes = (l: { pool: string; runs: LaneRun[]; end: number }[], blocks: ArrivalBlock[] = []) =>
  ({ height: 100, from_ms: 10_000, parents, lanes: l, blocks });

describe('colourOf', () => {
  it('colours by which parent a run built on', () => {
    expect(colourOf('canonical', false)).toBe('active');
    expect(colourOf('stale', false)).toBe('stale');
    expect(colourOf('invalid_parent', false)).toBe('invalid');
    expect(colourOf('previous', false)).toBe('previous');
    expect(colourOf('never_appeared', false)).toBe('unknown');
    expect(colourOf('bitcoin_block', false)).toBe('unknown');
  });
  it('invalid work is invalid whatever its parent', () => {
    expect(colourOf('canonical', true)).toBe('invalid');
  });
});

describe('blockForkView', () => {
  it('builds segments per run, keeping empty apart, shifted onto the timeline zero', () => {
    // the runs' first template is 50 ms after the timeline's zero
    const v = blockForkView(lanes([
      { pool: 'A', runs: [[0, 1, 0, 1], [20, 1, 0, 0], [300, 0, 0, 0]], end: 900 },
      { pool: 'B', runs: [[10, 0, 0, 0]], end: 800 },
    ]), 9_950, 1000);
    expect(v.rows.map(r => r.feed)).toEqual(['A', 'B']);
    expect(v.rows[0].segs.map(s => [s.from, s.to, s.colour, s.empty])).toEqual([
      [50, 70, 'stale', true], [70, 350, 'stale', false], [350, 950, 'active', false],
    ]);
    expect(v.rows[1].segs.map(s => [s.from, s.to, s.colour])).toEqual([[60, 850, 'active']]);
    expect(v.colours).toEqual(['active', 'stale']);
    expect(v.anyEmpty).toBe(true);
  });
  it('clamps to the axis and drops runs wholly outside it', () => {
    // zero 100 ms after the runs' first template: the first 100 ms are before the axis
    const v = blockForkView(lanes([
      { pool: 'A', runs: [[0, 3, 0, 0], [50, 0, 0, 0]], end: 5000 },
    ]), 10_100, 1000);
    expect(v.rows[0].segs.map(s => [s.from, s.to, s.colour])).toEqual([[0, 1000, 'active']]);
    expect(v.colours).toEqual(['active']);
    expect(v.anyEmpty).toBe(false);
  });
  it('colours invalid work and an invalid parent red', () => {
    const v = blockForkView(lanes([{ pool: 'A', runs: [[0, 0, 1, 1], [10, 2, 0, 0]], end: 40 }]), null, 100);
    expect(v.rows[0].segs.map(s => [s.colour, s.invalid, s.empty])).toEqual([['invalid', true, true], ['invalid', false, false]]);
  });
  it('marks the competing blocks and the next one, an arrival before the zero at the left edge', () => {
    const blocks: ArrivalBlock[] = [
      { hash: 'win', height: 99, seen_ms: 9_000, best: true, miner: 'P' },
      { hash: 'lose', height: 99, seen_ms: null, best: false, miner: 'Q', work_ms: 10_400 },
      { hash: 'next', height: 100, seen_ms: 10_600, best: true, miner: null },
    ];
    const v = blockForkView(lanes([{ pool: 'A', runs: [[0, 0, 0, 0]], end: 700 }], blocks), 10_000, 600);
    expect(v.marks.map(m => [m.t, m.before, m.next, m.label])).toEqual([
      [0, true, false, '99 P seen'],
      [400, false, false, '99 Q first built on'],
      [600, false, true, '100 unidentified seen'],
    ]);
  });
});

describe('placeLabels', () => {
  it('puts the next block first, flips a label left at the right edge, drops one with no room', () => {
    const out = placeLabels([
      { x: 10, w: 50, next: false },
      { x: 20, w: 50, next: true },
      { x: 30, w: 50, next: false },
      { x: 190, w: 50, next: false },
    ], 200);
    expect(out).toEqual([{ line: 1, left: false }, { line: 0, left: false }, { line: -1, left: false }, { line: 0, left: true }]);
  });
});
