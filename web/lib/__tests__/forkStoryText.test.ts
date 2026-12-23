import { describe, expect, it } from 'vitest';
import { feedStories, forkStoryText, subsidy } from '../forkStoryText';
import type { Drill, Episode, UnknownParentTemplate } from '../unknownParents';

const T0 = Date.UTC(2026, 9, 13, 3, 33, 10, 894);
const OLD = 'a'.repeat(64), BAD = 'f'.repeat(64), NEW = 'b'.repeat(64);
let n = 0;
const tpl = (pool: string, dt: number, parent: 'this' | 'best', prev: string, height: number, o: Partial<UnknownParentTemplate> = {}) => ({
  id: `t${n++}`, pool_name: pool, parent, connections: ['a'], height, received_at: T0 + dt, received_us: String((T0 + dt) * 1000), copies: 1,
  prev_hash: prev, version: '20000000', nbits: '17021ef0', ntime: '0', clean_jobs: true, extranonce1: '', extranonce2_length: 8,
  merkle_branches: parent === 'this' ? 0 : 12, coinbase1: '', coinbase2: '', coinbase_ok: true, scriptsig_height: height, coinbase_tags: '',
  auxpow: false, auxpow_root: null, auxpow_merkle_size: null, outputs: [], output_total: 312_500_000, ...o,
}) as UnknownParentTemplate;

const drill: Drill = {
  from_ms: T0 - 300_000, to_ms: T0 + 1_300_000, truncated: false, clipped: false,
  blocks: [{ hash: NEW, height: 971_184, arrival_ms: T0 + 940_000, best: true, miner: 'Foundry USA' }],
  templates: [
    tpl('Quick', -5_000, 'best', OLD, 971_184), tpl('Quick', 0, 'this', BAD, 971_185), tpl('Quick', 24_500, 'best', OLD, 971_184),
    tpl('Stuck', -4_000, 'best', OLD, 971_184), tpl('Stuck', 200, 'this', BAD, 971_185),
    tpl('Stuck', 900_000, 'this', BAD, 971_185, { output_total: 318_000_000 }), tpl('Stuck', 950_000, 'best', NEW, 971_185),
    tpl('Quick', 946_000, 'best', NEW, 971_185),
  ],
};
const episode = {
  parent: BAD, height: 971_185, heights: [971_185], pools: [{ pool: 'Quick', connections: ['a'], templates: 1 }, { pool: 'Stuck', connections: ['a'], templates: 2 }],
  first_ms: T0, last_ms: T0 + 900_000, duration_ms: 900_000, from_ms: T0, to_ms: T0 + 900_000, templates: 3, auxpow_templates: null, auxpow_share: null,
  facts: { tip_at_first: 971_183, tip_at_last: 971_184, tip_offset: 1, nbits: [], bitcoin_bits: null, bitcoin_bits_at: null, bitcoin_difficulty: true,
    pow_ok: false, pow_bits: '17021ef0', in_stale_blocks: false, stale_block: null },
  kind: 'invalid_parent', invalid_coinbase: null, providers: null, provider_groups: [],
} as Episode;

describe('/llms/forks/<height>: one episode, feed by feed', () => {
  it('finds each feed\'s work before, on and after the parent', () => {
    const [quick, stuck] = feedStories(drill);
    expect(quick.feed).toBe('Quick');
    expect([quick.count, quick.after?.prev_hash]).toEqual([1, OLD]);
    expect([stuck.count, stuck.empty, stuck.after?.prev_hash]).toEqual([2, 2, NEW]);
    expect(stuck.overpaid).toEqual({ on: 1, elsewhere: 0, most: 318_000_000 });
  });

  const text = forkStoryText({ origin: 'https://example.org', episode, drill, pagePath: '/forks/971185', others: [], tipHeight: 979_170, generatedAt: T0 + 1e9 });

  it('tells who went back, who moved on, and how long after the first feed', () => {
    expect(text).toContain('| Quick | block 971,183 (the active chain) | +0.0 s | 1 (1) | +0.0 s | +24.5 s: back to the work it had before |');
    expect(text).toContain('+950 s: block 971,184 (Foundry USA), 4.0 s after the first of these feeds');
    expect(text).toContain('- **Went back to their previous work** (1): Quick at +24.5 s.');
    expect(text).toContain('- **Moved to block 971,184 (Foundry USA)** (1): Stuck at +950 s.');
    expect(text).toContain('the first of these feeds built on it at 03:48:56.894 UTC (+946 s)');
  });

  it('marks the overpaying empty templates, and links the page, never localhost', () => {
    expect(text).toContain('1 on the episode\'s parent; up to 3.18 BTC |');
    expect(text).toContain('Page (cite this): https://example.org/forks/971185');
    expect(text).not.toContain('/api/');
  });

  it('knows the subsidy by height', () => {
    expect(subsidy(0)).toBe(5_000_000_000);
    expect(subsidy(971_185)).toBe(312_500_000);
    expect(subsidy(64 * 210_000)).toBe(0);
  });

  it('detects non-empty signed-negative and cancelling-pair coinbases with signed totals', () => {
    const CB1 = '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff0c0340420f';
    const le64 = (v: bigint) => {
      const u = v < BigInt(0) ? v + (BigInt(1) << BigInt(64)) : v;
      const buf = new ArrayBuffer(8);
      new DataView(buf).setBigUint64(0, u, true);
      return Buffer.from(buf).toString('hex');
    };
    const cb2Neg = 'ffffffff01' + le64(BigInt(-1)) + '015100000000';
    const cb2Cancel = 'ffffffff02' + le64(BigInt(-1)) + '0151' + le64(BigInt(312_500_100)) + '015100000000';
    const d: Drill = {
      ...drill,
      templates: [
        tpl('Neg', 0, 'this', BAD, 971_185, { merkle_branches: 5, coinbase1: CB1, extranonce1: 'aabbccdd', extranonce2_length: 4, coinbase2: cb2Neg }),
        tpl('Cancel', 100, 'this', BAD, 971_185, { merkle_branches: 5, coinbase1: CB1, extranonce1: 'aabbccdd', extranonce2_length: 4, coinbase2: cb2Cancel }),
      ],
    };
    const stories = feedStories(d);
    expect(stories.find(s => s.feed === 'Neg')!.overpaid).toEqual({ on: 1, elsewhere: 0, most: -1, outOfBounds: true });
    expect(stories.find(s => s.feed === 'Cancel')!.overpaid).toEqual({ on: 1, elsewhere: 0, most: 312_500_099, outOfBounds: true });
    const epCancel: Episode = {
      ...episode,
      invalid_coinbase: { height: 971_185, pools: [
        { pool: 'Cancel', templates: 1, total_sats: 312_500_099, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
      ] },
    };
    const out = forkStoryText({ origin: 'https://example.org', episode: epCancel, drill: d, pagePath: '/forks/971185', others: [], tipHeight: 979_170, generatedAt: T0 + 1e9 });
    expect(out).toContain('| Invalid coinbase templates |');
    expect(out).toContain('1 on the episode\'s parent; out-of-bounds (total -0.00000001 BTC) |');
    expect(out).toContain('Cancel 1 (largest 3.12500099 BTC, out-of-bounds output)');
    expect(out).not.toContain('18446744073709552000');
  });
});
