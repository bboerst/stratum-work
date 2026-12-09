import { describe, expect, it } from 'vitest';
import { ageLabel, bucketsToFetch, mergeBlocks, tipPools, type BucketState } from '../stripBlocks';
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
