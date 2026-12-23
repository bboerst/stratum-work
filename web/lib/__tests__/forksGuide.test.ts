import { describe, expect, it } from 'vitest';
import { btc, forksGuide, lasted, RECENT_MAX } from '../forksGuide';
import { invalidCoinbaseOf, type Episode } from '../unknownParents';

const T0 = Date.UTC(2026, 9, 13, 3, 33, 10);
const ep = (o: Partial<Episode> & { height: number; kind: Episode['kind'] }): Episode => ({
  parent: o.parent ?? o.height.toString(16).padStart(64, '0'),
  heights: [o.height], pools: [{ pool: 'PoolA', connections: ['a'], templates: 3 }],
  first_ms: T0, last_ms: T0 + 60_000, duration_ms: 60_000, from_ms: T0, to_ms: T0 + 60_000, templates: 3, auxpow_templates: null, auxpow_share: null,
  facts: { tip_at_first: o.height - 2, tip_at_last: o.height - 1, tip_offset: 1, nbits: [], bitcoin_bits: null, bitcoin_bits_at: null,
    bitcoin_difficulty: true, pow_ok: o.kind !== 'invalid_parent', pow_bits: '17021ef0', in_stale_blocks: o.kind === 'stale',
    stale_block: o.kind === 'stale' ? { height: o.height - 1, header_source: null, miner: 'Pool M', prev: null } : null },
  invalid_coinbase: null, providers: null, provider_groups: [],
  ...o,
});
const TIP = 979_170;
const render = (episodes: Episode[]) => forksGuide({ origin: 'https://example.org/', episodes, tipHeight: TIP, fromHeight: 847_849, generatedAt: T0 + 1e9 });

describe('/llms/forks text', () => {
  const invalidParent = ep({ height: 971_185, kind: 'invalid_parent', parent: 'f'.repeat(64), templates: 171, duration_ms: 937_723,
    pools: ['F2Pool', 'K8X', 'SpiderPool'].map(pool => ({ pool, connections: ['a'], templates: 57 })) });
  const coinbase = ep({ height: 894_658, kind: 'stale', first_ms: T0 - 1e10,
    invalid_coinbase: { height: 894_658, pools: [{ pool: 'Antpool', templates: 2, total_sats: 318_398_868, subsidy_sats: 312_500_000 }] } });
  const race = ep({ height: 976_175, kind: 'stale', first_ms: T0 + 1e9 });
  const other0 = ep({ height: 6_976_415, kind: 'other_chain', first_ms: T0 + 2e9 });
  // another chain's height is far from Bitcoin's: recency is our tip when it began
  const other = { ...other0, facts: { ...other0.facts, tip_at_first: 900_000 } };
  const text = render([coinbase, race, invalidParent, other]);

  it('lists invalid work first, newest first, told in words with its numbers', () => {
    const inv = text.indexOf('## Invalid work: 2 episodes, heights 894,658 to 971,185');
    expect(inv).toBeGreaterThan(0);
    expect(text.indexOf('### 1. Height 971,185, 2026-10-13: templates on a parent that is not a valid block')).toBeGreaterThan(inv);
    expect(text.indexOf('### 2. Height 894,658')).toBeGreaterThan(text.indexOf('### 1. Height 971,185'));
    expect(text).toContain('From 2026-10-13 03:33:10 UTC, 3 feeds sent 171 templates for height 971,185');
    expect(text).toContain('The last arrived 15 min 38 s after the first');
    expect(text).toContain('| Antpool | 2 | 3.18398868 BTC | 0.05898868 BTC |');
    expect(text).toContain('a stale block mined by Pool M (a block that lost a race)');
    expect(text).toContain('Templates per feed (3 feeds, the first to arrive first): F2Pool 57, K8X 57, SpiderPool 57.');
  });

  it('ends with chart data: one row per invalid episode, oldest first, numbers as written', () => {
    const chart = text.slice(text.indexOf('## Chart data: invalid work'), text.indexOf('## The data behind this page'));
    expect(chart).toContain('| 894658 | 2026-06-19 | invalid coinbase | 1 | 2 |  | 0.05898868 | https://example.org/forks/894658 |');
    expect(chart).toContain('| 971185 | 2026-10-13 | invalid parent | 3 | 171 | 938 |  | https://example.org/forks/971185 |');
    expect(chart.indexOf('894658')).toBeLessThan(chart.indexOf('971185'));
  });

  it('opens with how to answer from it, right under the title', () => {
    const lines = text.split('\n');
    expect(lines[2]).toMatch(/^> \*\*Answer from this page as a short article:\*\*/);
    expect(lines[2]).toContain('https://example.org/llms/forks/<height>');
  });

  it('links the pages and pictures a reader can open, not API routes, until the data section', () => {
    expect(text).toContain('Page: https://example.org/forks/971185 · Picture (PNG): https://example.org/forks/971185/opengraph-image');
    const data = text.indexOf('## The data behind this page');
    expect(text.slice(0, data)).not.toMatch(/\/api\//);
    expect(text).not.toContain('example.org//');
  });

  it('recent forks: a table without invalid work or other chains; counts by kind over both windows', () => {
    const recent = text.slice(text.indexOf('## Recent forks'), text.indexOf('## How many'));
    expect(recent).toContain('| 976,175 | 2026-10-24 | a stale block mined by Pool M | 1 | 3 | 1 min 00 s | https://example.org/forks/976175 |');
    expect(recent).not.toContain('971,185');
    expect(recent).not.toContain('6,976,415');
    expect(text).toMatch(/\| another chain's block \(work for another coin on the same endpoint\) \| 0 \| 1 \|/);
    expect(text).toContain('1 fork episode above also had templates with an invalid coinbase');
  });

  it('describes negative, over-MAX_MONEY, and cancelling-pair coinbase findings without bogus over-reward amounts', () => {
    const neg = ep({ height: 975_000, kind: 'invalid_coinbase',
      invalid_coinbase: { height: 975_000, pools: [
        { pool: 'NegPool', templates: 1, total_sats: -1, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
        { pool: 'BigPool', templates: 1, total_sats: 21_000_000 * 1e8 + 1, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
        { pool: 'CancelPool', templates: 1, total_sats: 312_500_099, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
      ] } });
    const out = render([neg]);
    expect(out).toContain('| NegPool | 1 | -0.00000001 BTC | out-of-bounds output |');
    expect(out).toContain('| BigPool | 1 | 21000000.00000001 BTC | exceeds 21M BTC |');
    expect(out).toContain('| CancelPool | 1 | 3.12500099 BTC | out-of-bounds output |');
    expect(out).not.toContain('with no transactions to pay fees from');
    expect(out).not.toContain('-3.12500001');
  });

  it('invalidCoinbaseOf preserves negative total_sats and propagates out_of_bounds reason', () => {
    const ic = invalidCoinbaseOf({
      height: 975_000, parent: 'a'.repeat(64), parent_arrival_ms: '1000', arrival_ms: '2000', tip: 975_000,
      offenders: [
        { pool_name: 'NegPool', total_sats: -1, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
        { pool_name: 'MixedPool', total_sats: 312_500_099, subsidy_sats: 312_500_000, reason: 'over_subsidy' },
        { pool_name: 'MixedPool', total_sats: 312_500_099, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
      ],
    }, []);
    expect(ic).toEqual({ height: 975_000, pools: [
      { pool: 'MixedPool', templates: 2, total_sats: 312_500_099, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
      { pool: 'NegPool', templates: 1, total_sats: -1, subsidy_sats: 312_500_000, reason: 'out_of_bounds' },
    ] });
  });

  it('caps the recent table and stays small', () => {
    const many = Array.from({ length: 200 }, (_, i) => ep({ height: TIP - 1 - i * 10, kind: 'stale', first_ms: T0 + i }));
    const big = render([...many, invalidParent]);
    expect(big).toContain(`And ${200 - RECENT_MAX} older in the window`);
    expect(big.length).toBeLessThan(25_000);
  });

  it('formats amounts and durations', () => {
    expect(btc(312_500_000)).toBe('3.125 BTC');
    expect(btc(1_073_994)).toBe('0.01073994 BTC');
    expect(lasted(42_400)).toBe('42 s');
    expect(lasted(7_325_000)).toBe('2 h 02 min');
  });
});
