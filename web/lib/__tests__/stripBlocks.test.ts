import { describe, expect, it } from 'vitest';
import { ageLabel, bucketsToFetch, knownPoolName, mergeBlocks, RING_REACH, stripScrollFor, stripTileMax, tipPools, unattributedStatus, type BucketState } from '../stripBlocks';
import type { Block } from '@/types/blockTypes';
import type { BlockCredit } from '../blockProviders';

const blk = (height: number, hash = `h${height}`): Block => ({ height, block_hash: hash, timestamp: 0 });
const credit = (height: number, state: BlockCredit['state'] = 'provider'): BlockCredit =>
  ({ height, hash: `h${height}`, pool: 'Pool A', state, feeds: [], providers: [], epoch: 1 });

describe('mergeBlocks', () => {
  it('keeps one block per height, height descending, and returns the same list when nothing changes', () => {
    const a = mergeBlocks([], [blk(10), blk(12), blk(11)]);
    expect(a.map(b => b.height)).toEqual([12, 11, 10]);
    expect(mergeBlocks(a, [blk(11)])).toBe(a);
  });
  it('replaces a height with a different block (a reorg)', () => {
    const a = mergeBlocks([blk(10)], [blk(10, 'other')]);
    expect(a[0].block_hash).toBe('other');
  });
  it('ignores malformed entries', () => {
    expect(mergeBlocks([], [{ height: 'x' } as unknown as Block])).toEqual([]);
  });
});

describe('bucketsToFetch', () => {
  const state = (credits: BlockCredit[], at: number): BucketState => ({ at, credits });
  it('fetches buckets never read, newest first', () => {
    expect(bucketsToFetch([40, 33, 20], new Map(), new Set(), 0, 1000)).toEqual([32, 16]);
  });
  it('skips buckets in flight and buckets read recently', () => {
    const have = new Map([[32, state([credit(33)], 900)]]);
    expect(bucketsToFetch([33, 34], have, new Set([16]), 1000, 1000)).toEqual([]);
    expect(bucketsToFetch([20], new Map(), new Set([16]), 0, 1000)).toEqual([]);
  });
  it('reads a bucket again after the interval when it lacks a height or holds a pending block', () => {
    const have = new Map([[32, state([credit(33)], 0)], [16, state([credit(20, 'pending')], 0)], [0, state([credit(5)], 0)]]);
    expect(bucketsToFetch([33, 34, 20, 5], have, new Set(), 2000, 1000)).toEqual([32, 16]);
  });
});

describe('tipPools', () => {
  it('marks pools whose latest template is for the height being mined', () => {
    expect(tipPools(new Map([['Pool B', 101], ['Pool A', 100]]), 101)).toEqual([
      { pool: 'Pool A', onTip: false }, { pool: 'Pool B', onTip: true }]);
    expect(tipPools(new Map([['Pool A', 100]]), null)).toEqual([{ pool: 'Pool A', onTip: false }]);
  });
});

describe('ageLabel', () => {
  const now = 1_800_000_000_000;
  it('reads seconds or milliseconds and shortens', () => {
    expect(ageLabel(now / 1000 - 30, now)).toBe('now');
    expect(ageLabel(now - 4 * 60_000, now)).toBe('4m');
    expect(ageLabel(now - 125 * 60_000, now)).toBe('2h 5m');
    expect(ageLabel(now - 120 * 60_000, now)).toBe('2h');
    expect(ageLabel(now - 3 * 86_400_000, now)).toBe('3d');
    expect(ageLabel(now + 60_000, now)).toBe('now');
  });
});

describe('stripScrollFor', () => {
  // a 390 px phone: the strip is 358 px wide and the live tile covers its first 169 px
  const phone = { covered: 169, view: 358, maxScroll: 5000 };
  const visible = (g: Parameters<typeof stripScrollFor>[0]) => {
    const x = stripScrollFor(g);
    return { left: g.tileLeft - x - RING_REACH.left, right: g.tileLeft + g.tileWidth - x + RING_REACH.right };
  };
  it('centres the tile, ring included, in the room right of the live tile', () => {
    const g = { ...phone, tileLeft: 2000, tileWidth: 120 };
    const { left, right } = visible(g);
    expect(left - g.covered).toBe(g.view - right);
    expect(left).toBeGreaterThanOrEqual(g.covered);
  });
  it('keeps a tile wider than the room starting right of the live tile, never under it', () => {
    const g = { ...phone, tileLeft: 2000, tileWidth: 260 };
    expect(visible(g).left).toBe(g.covered);
  });
  it('measures the live tile: a wider one moves the tile right with it', () => {
    for (const covered of [120, 169, 230]) {
      const g = { ...phone, covered, tileLeft: 2000, tileWidth: 110 };
      expect(visible(g).left).toBeGreaterThanOrEqual(covered);
      expect(visible(g).right).toBeLessThanOrEqual(g.view);
    }
  });
  it('stays within the scroll range at both ends of the strip', () => {
    expect(stripScrollFor({ ...phone, tileLeft: 180, tileWidth: 100 })).toBe(0);
    expect(stripScrollFor({ ...phone, maxScroll: 900, tileLeft: 1300, tileWidth: 100 })).toBe(900);
    expect(stripScrollFor({ ...phone, maxScroll: -3, tileLeft: 180, tileWidth: 100 })).toBe(0);
  });
  it('fits a desktop strip the same way', () => {
    const g = { covered: 169, view: 1300, maxScroll: 5000, tileLeft: 3000, tileWidth: 120 };
    const { left, right } = visible(g);
    expect(left - g.covered).toBe(g.view - right);
  });
});

describe('stripTileMax', () => {
  it('leaves room for the ring beside the live tile', () => {
    expect(stripTileMax(169, 358)).toBe(358 - 169 - RING_REACH.left - RING_REACH.right);
  });
  it('never goes under the floor on a very narrow strip', () => {
    expect(stripTileMax(169, 200)).toBe(96);
  });
});

describe('knownPoolName and unattributedStatus', () => {
  it('returns the coinbase-identified pool name and omits Unknown or blank values', () => {
    expect(knownPoolName('Pool A')).toBe('Pool A');
    expect(knownPoolName('  Pool B  ')).toBe('Pool B');
    expect(knownPoolName('Unknown')).toBeNull();
    expect(knownPoolName('unknown')).toBeNull();
    expect(knownPoolName('')).toBeNull();
    expect(knownPoolName('   ')).toBeNull();
    expect(knownPoolName(null)).toBeNull();
    expect(knownPoolName(undefined)).toBeNull();
  });
  it('maps each unattributed credit state to its strip label', () => {
    expect(unattributedStatus('matched')).toBe('no provider');
    expect(unattributedStatus('not_matched')).toBe('not matched');
    expect(unattributedStatus('not_collected')).toBe('pool not collected');
    expect(unattributedStatus('empty')).toBe('empty');
    expect(unattributedStatus('pending')).toBe('matching…');
  });
});
