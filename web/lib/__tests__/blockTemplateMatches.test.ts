import { describe, expect, it } from 'vitest';
import { blockMatches, coinbaseFit, connectionDetailLine, matchesByPool, matchTimeMs } from '../blockTemplateMatches';
import type { MatchBlockSql, MatchRowSql } from '../db/block-template-matches';

const H = 'aa'.repeat(32);
const block = (o: Partial<MatchBlockSql> = {}): MatchBlockSql =>
  ({ block_hash: H, pool: 'Miner', seen_ms: '1000000', branches: 3, coinbase_known: true, ...o });
const row = (o: Partial<MatchRowSql> = {}): MatchRowSql => ({
  block_hash: H, pool: 'P', conn: 1, source_id: 1, first_us: '999000000', n_rows: '2', branches: 3, match_depth: 3,
  full_match: true, coinbase_prefix: true, coinbase_suffix: true, coinbase_layout: true, ...o,
});

describe('coinbaseFit', () => {
  it('brackets > layout > set only; null without the block\'s coinbase bytes', () => {
    expect(coinbaseFit(row(), true)).toBe('coinbase');
    expect(coinbaseFit(row({ coinbase_prefix: false }), true)).toBe('layout');
    expect(coinbaseFit(row({ coinbase_prefix: false, coinbase_layout: false }), true)).toBe('merkle');
    expect(coinbaseFit(row({ coinbase_prefix: null, coinbase_suffix: null, coinbase_layout: null }), false)).toBeNull();
    expect(coinbaseFit(row(), false)).toBeNull();
  });
});

describe('blockMatches', () => {
  it('verified: every full match, by first receive time, with that copy\'s own latency and a connection label', () => {
    const rows = [
      row({ pool: 'B', conn: 2, source_id: 7, first_us: '999500000', coinbase_prefix: false, coinbase_layout: false }),
      row({ pool: 'A', conn: 1, source_id: 3, first_us: '999100000' }),
      row({ pool: 'C', full_match: false, match_depth: 2 }),                     // partial: not listed when verified
    ];
    const [b] = blockMatches([block()], rows, [
      { source_id: 3, at_us: '999100000', latency_ms: 12.5, latency_method: 'tcp' },
      { source_id: 7, at_us: '1', latency_ms: 99, latency_method: 'tcp' },         // another receive time: not B's
    ]);
    expect(b.state).toBe('verified');
    expect(b.matches).toEqual([
      { pool: 'A', connection: 'a', first_us: '999100000', timing: true, lat_ms: 12.5, lat_m: 'tcp', templates: 2, coinbase: 'coinbase' },
      { pool: 'B', connection: 'b', first_us: '999500000', timing: true, lat_ms: null, lat_m: null, templates: 2, coinbase: 'merkle' },
    ]);
    expect(b).toMatchObject({ pool: 'Miner', seen_ms: 1_000_000, closest: null, transactions_known: true });
  });

  it('a kind vpn connection\'s match is listed, after the timeable ones, even when it arrived first', () => {
    const [b] = blockMatches([block()], [
      row({ pool: 'A', conn: 3, source_id: 9, first_us: '998000000', timing: false }),
      row({ pool: 'A', conn: 1, source_id: 3, first_us: '999100000', timing: true }),
    ], []);
    expect(b.state).toBe('verified');
    expect(b.matches.map(m => [m.connection, m.timing])).toEqual([['a', true], ['c', false]]);
  });

  it('a full match needs the block\'s branch count (a template with extra branches is not the block\'s set)', () => {
    const [b] = blockMatches([block()], [row({ branches: 4 })], []);
    expect(b.state).toBe('no_match');
  });

  it('no_match: the closest depth as transactions, with its pools', () => {
    const [b] = blockMatches([block()], [
      row({ pool: 'X', full_match: false, match_depth: 2 }), row({ pool: 'W', full_match: false, match_depth: 2, conn: 2 }),
      row({ pool: 'V', full_match: false, match_depth: 1 }),
    ], []);
    expect(b).toMatchObject({ state: 'no_match', matches: [], closest: { depth: 2, transactions: 3, pools: ['W', 'X'] } });
    expect(blockMatches([block()], [], [])[0]).toMatchObject({ state: 'no_match', closest: null });
  });

  it('empty block proves nothing; a block without its merkle path is unknown', () => {
    expect(blockMatches([block({ branches: 0 })], [row({ branches: 0 })], [])[0]).toMatchObject({ state: 'empty_block', matches: [] });
    expect(blockMatches([block({ branches: null })], [row()], [])[0]).toMatchObject({ state: 'unknown', transactions_known: false });
  });

  it('keeps each block\'s own rows apart', () => {
    const other = 'bb'.repeat(32);
    const out = blockMatches([block(), block({ block_hash: other })], [row(), row({ block_hash: other, full_match: false, match_depth: 1 })], []);
    expect(out.map(b => b.state)).toEqual(['verified', 'no_match']);
  });
});

describe('matchTimeMs', () => {
  it('subtracts the copy\'s own latency only when adjusted and known', () => {
    expect(matchTimeMs({ first_us: '1000000', lat_ms: 10 }, true)).toBe(990);
    expect(matchTimeMs({ first_us: '1000000', lat_ms: 10 }, false)).toBe(1000);
    expect(matchTimeMs({ first_us: '1000000', lat_ms: null }, true)).toBe(1000);
  });
});

describe('matchesByPool', () => {
  const m = (pool: string, connection: string, first_us: string, coinbase: 'coinbase' | 'layout' | 'merkle' | null, lat_ms: number | null = null,
    timing = true) => ({ pool, connection, first_us, timing, lat_ms, lat_m: null, templates: 1, coinbase });
  it('one row per pool: its earliest connection\'s time, the best fit, the rest kept; pools by time', () => {
    const rows = matchesByPool([
      m('A', 'c', '3000000', 'merkle'), m('B', 'b', '2000000', 'layout'), m('A', 'b', '1000000', 'layout'), m('A', 'd', '4000000', 'layout'),
    ], false);
    expect(rows.map(r => [r.pool, r.first.connection, r.t_ms, r.connections.map(c => c.connection), r.coinbase, r.mixed])).toEqual([
      ['A', 'b', 1000, ['b', 'c', 'd'], 'layout', true],
      ['B', 'b', 2000, ['b'], 'layout', false],
    ]);
  });
  it('picks the earliest by the shown (latency adjusted) time; no fit without coinbase bytes', () => {
    const rows = matchesByPool([m('A', 'b', '1000000', null, 0), m('A', 'c', '1005000', null, 10)], true);
    expect([rows[0].first.connection, rows[0].t_ms, rows[0].coinbase, rows[0].mixed]).toEqual(['c', 995, null, false]);
  });
  it('a kind vpn connection is listed but never first, never sets the time; a pool seen only through one has no time, last', () => {
    const rows = matchesByPool([
      m('A', 'c', '500000', 'coinbase', null, false), m('A', 'b', '2000000', 'layout'),
      m('V', 'b', '100000', 'merkle', null, false), m('B', 'a', '3000000', 'merkle'),
    ], true);
    expect(rows.map(r => [r.pool, r.first.connection, r.t_ms, r.connections.map(c => c.connection), r.coinbase])).toEqual([
      ['A', 'b', 2000, ['b', 'c'], 'coinbase'],
      ['B', 'a', 3000, ['a'], 'merkle'],
      ['V', 'b', null, ['b'], 'merkle'],
    ]);
  });
});

describe('connectionDetailLine', () => {
  it('formats time, template count, coinbase fit, VPN, and unadjusted latency notes', () => {
    const base = { connection: 'a', timing: true, first_us: '1700000001500000', lat_ms: 25, templates: 3, coinbase: 'coinbase' as const };
    expect(connectionDetailLine(base, false)).toBe('a: 22:13:21.500, 3 templates, coinbase');
    expect(connectionDetailLine(base, false, { utcSuffix: true })).toBe('a: 22:13:21.500 UTC, 3 templates, coinbase');
    expect(connectionDetailLine(base, true)).toBe('a: 22:13:21.475, 3 templates, coinbase');
    expect(connectionDetailLine({ ...base, lat_ms: null, templates: 1, coinbase: 'merkle' }, true))
      .toBe('a: 22:13:21.500, 1 template, set only (no latency estimate: unadjusted)');
    expect(connectionDetailLine({ ...base, timing: false, lat_ms: null, coinbase: null }, true))
      .toBe('a: VPN, no time, 3 templates');
  });
});
