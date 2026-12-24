/**
 * The realtime table's per-connection rows (#321): the browser's store (lib/connectionRows.ts), the pre-fill's replay
 * of stored rows (lib/connectionPrefill.ts, checked against what the live stream sent for the same sequence), the
 * pre-fill route's `?connections=all`, and the client's opt-in.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConnectionRows, compareLetters, CONNECTION_ROW_SILENCE_MS } from '../connectionRows';
import { distinctConnections, REPLAY_MS, type ConnectionKeyRow } from '../connectionPrefill';
import { prefillTemplateBuffer } from '../prefill';

const tpl = (pool: string, replica: string, ntime = '01') => ({ pool_name: pool, site: 's', replica, height: 10, ntime });

describe('ConnectionRows', () => {
  it('adds a row on connection_template, removes it on connection_copy, and learns the letter', () => {
    const r = new ConnectionRows();
    r.applyStream({ type: 'connection_template', connection: 'b', data: tpl('P', 'b') }, 0);
    expect([...r.byPool().get('P')!].map(x => x.connection)).toEqual(['b']);
    expect(r.letterOf('P', 's', 'b')).toBe('b');
    const v = r.version;
    r.applyStream({ type: 'connection_copy', pool_name: 'P', connection: 'b', height: 10 }, 1);
    expect(r.byPool().size).toBe(0);
    expect(r.version).toBeGreaterThan(v);
  });

  it('drops a row after 90 s without news, on its own clock', () => {
    const r = new ConnectionRows();
    r.applyStream({ type: 'connection_template', connection: 'c', data: tpl('P', 'c') }, 1_000);
    r.prune(1_000 + CONNECTION_ROW_SILENCE_MS);
    expect(r.byPool().size).toBe(1);
    r.prune(1_001 + CONNECTION_ROW_SILENCE_MS);
    expect(r.byPool().size).toBe(0);
  });

  it('seeds from the pre-fill with its age, but never over what the stream said in this live run', () => {
    const r = new ConnectionRows();
    const prefill = {
      connections: [{ connection: 'b', age_ms: 80_000, template: tpl('P', 'b') }, { connection: 'b', age_ms: 1_000, template: tpl('Q', 'b') }],
      letters: [{ pool_name: 'P', site: 's', replica: 'a', connection: 'a' }],
    };
    r.applyStream({ type: 'connection_copy', pool_name: 'Q', connection: 'b' }, 100_000); // the stream removed Q's b
    r.applyPrefill(prefill, 100_000);
    expect([...r.byPool().keys()]).toEqual(['P']);
    expect(r.letterOf('P', 's', 'a')).toBe('a');
    r.prune(100_000 + 10_001); // P's row was 80 s old: 90 s from when the stream sent it
    expect(r.byPool().size).toBe(0);
    // After a gap, the pre-fill is trusted again.
    r.gap();
    r.applyPrefill(prefill, 200_000);
    expect([...r.byPool().keys()].sort()).toEqual(['P', 'Q']);
  });

  it('after a gap, a pre-fill drops rows it no longer lists (their notice was missed)', () => {
    const r = new ConnectionRows();
    r.applyStream({ type: 'connection_template', connection: 'b', data: tpl('P', 'b') }, 0);
    r.applyStream({ type: 'connection_template', connection: 'c', data: tpl('P', 'c') }, 0);
    r.applyPrefill({ connections: [] }, 1_000);   // same live run: the stream's rows stay
    expect(r.byPool().get('P')!.length).toBe(2);
    r.gap();
    r.applyPrefill({ connections: [{ connection: 'c', age_ms: 0, template: tpl('P', 'c', '02') }] }, 2_000);
    expect(r.byPool().get('P')!.map(x => [x.connection, x.data.ntime])).toEqual([['c', '02']]);
    r.applyPrefill({}, 3_000);                    // a response without the state changes nothing
    expect(r.byPool().get('P')!.length).toBe(1);
  });

  it('orders letters as connectionLabel does', () => {
    expect(['c27', 'b', 'z', 'a'].sort(compareLetters)).toEqual(['a', 'b', 'z', 'c27']);
  });

  it('learns shown connection letters from connection_letters without pre-fill and updates on new (site, replica) (#357)', () => {
    const r = new ConnectionRows();
    // Without any pre-fill call, stream delivers connection_letters for the shown connection
    const v0 = r.version;
    r.applyStream({
      type: 'connection_letters',
      letters: [
        { pool_name: 'P', site: 's1', replica: 'a', connection: 'a' },
        { pool_name: 'P', site: 's1', replica: 'b', connection: 'b' },
      ],
    }, 0);
    expect(r.letterOf('P', 's1', 'a')).toBe('a');
    expect(r.letterOf('P', 's1', 'b')).toBe('b');
    expect(r.version).toBeGreaterThan(v0);

    // Identical letter update does not bump version
    const v1 = r.version;
    r.applyStream({
      type: 'connection_letters',
      letters: [{ pool_name: 'P', site: 's1', replica: 'a', connection: 'a' }],
    }, 10);
    expect(r.version).toBe(v1);

    // Mid-session new (site, replica) arrives and updates letter map
    r.applyStream({
      type: 'connection_letters',
      letters: [{ pool_name: 'P', site: 's2', replica: 'a', connection: 'c' }],
    }, 20);
    expect(r.letterOf('P', 's2', 'a')).toBe('c');
    expect(r.version).toBeGreaterThan(v1);
  });
});

describe('distinctConnections (the pre-fill replay)', () => {
  const row = (ms: number, replica: string, o: Partial<ConnectionKeyRow> = {}): ConnectionKeyRow => ({
    received_us: String(ms * 1000), source_id: replica.charCodeAt(0), name: 'P', site: 's', replica,
    conn: replica.charCodeAt(0) - 96, height: 10, prev_hash: 'aa', branches: 'x', version: '1', nbits: '1', ntime: '1', ...o,
  });
  const NOW = 1_000_000;
  const start = NOW - REPLAY_MS;

  it('gives each connection whose last judgement was distinct work, with its age', () => {
    const rows = [row(start + 1_000, 'a'), row(NOW - 60_000, 'a', { ntime: '2' }), row(NOW - 59_000, 'b', { ntime: '3' })];
    expect(distinctConnections(rows, NOW, { windowStartMs: start }).map(d => [d.row.replica, d.ageMs]))
      .toEqual([['b', 49_000]]);
  });

  it('nothing for a copy, for work back to a copy, for work older than 90 s or not yet judged', () => {
    const a = (ms: number, nt: string) => row(ms, 'a', { ntime: nt });
    const b = (ms: number, nt: string) => row(ms, 'b', { ntime: nt });
    const at = (rows: ConnectionKeyRow[]) => distinctConnections(rows, NOW, { windowStartMs: start }).map(d => d.row.replica);
    expect(at([a(start + 1_000, '0'), a(NOW - 50_000, '1'), b(NOW - 49_000, '1')])).toEqual([]);
    expect(at([a(start + 1_000, '0'), b(NOW - 70_000, '2'), a(NOW - 40_000, '3'), b(NOW - 39_000, '3')])).toEqual([]);
    expect(at([a(start + 1_000, '0'), a(NOW - 105_000, '1'), b(NOW - 104_000, '2')])).toEqual([]);
    expect(at([a(start + 1_000, '0'), a(NOW - 5_000, '1'), b(NOW - 4_000, '2')])).toEqual([]);
  });

  it('ignores rows written after its moment (they would hide the last real judgement)', () => {
    const rows = [row(start + 1_000, 'a'), row(NOW - 60_000, 'a', { ntime: '2' }), row(NOW - 59_000, 'b', { ntime: '3' }),
      row(NOW - 5_000, 'b', { ntime: '6' }),   // not judged yet at NOW
      row(NOW + 6_000, 'a', { ntime: '4' })];  // written while the read ran
    expect(distinctConnections(rows, NOW, { windowStartMs: start }).map(d => d.row.ntime)).toEqual(['3']);
  });

  it('agrees with what the live stream sent for the recorded multi-source sequence', () => {
    const fx = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'stream-multi-source.json'), 'utf8')) as
      { t0: number; blacklist: string; events: { at: number; kind: string; body?: Record<string, unknown> }[] };
    const golden = readFileSync(join(__dirname, 'fixtures', 'stream-multi-source.connections-all.golden.txt'), 'utf8')
      .split('=== second viewer ===')[0];
    const letter = (site: string, replica: string) => ({ site1a: 1, site1b: 2, site2a: 3 } as Record<string, number>)[site + replica];
    const rows: ConnectionKeyRow[] = fx.events.flatMap(e => {
      const b = e.body;
      if (e.kind !== 'message' || !b || b.type !== undefined || typeof b.site !== 'string' || b.pool_name === fx.blacklist) return [];
      return [{ received_us: String((fx.t0 + e.at) * 1000), source_id: 0, name: String(b.pool_name), site: b.site,
        replica: String(b.replica), conn: letter(b.site, String(b.replica)), height: Number(b.height),
        prev_hash: String(b.prev_hash), branches: JSON.stringify(b.merkle_branches), version: String(b.version),
        nbits: String(b.nbits), ntime: String(b.ntime) }];
    });
    // At the end of the sequence, the stream's last word per connection: a template under 90 s old, not followed by a copy.
    const end = fx.t0 + 245_000;
    const expected = new Map<string, string>();
    for (const line of golden.split('\n')) {
      if (!line.startsWith('data: {"type":"connection_')) continue;
      const m = JSON.parse(line.slice(6));
      const pool = m.pool_name ?? m.data?.pool_name;
      if (m.type === 'connection_template') expected.set(`${pool}/${m.connection}`, m.data.ntime);
      if (m.type === 'connection_copy') expected.delete(`${pool}/${m.connection}`);
    }
    const got = distinctConnections(rows, end, { windowStartMs: fx.t0 });
    const byKey = new Map(got.map(d => [`${d.row.name}/${'abc'[d.row.conn - 1]}`, d.row.ntime]));
    // The stream's rows that are still fresh at the end (judged within the last 90 s).
    expect(byKey.size).toBeGreaterThan(0);
    for (const [k, nt] of byKey) expect(expected.get(k), k).toBe(nt);
  });
});

describe('the pre-fill route and client with ?connections=all', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const m of ['../db/blocks', '../db/mining-notify', '../db/connection-prefill']) vi.doUnmock(m);
  });

  async function loadRoute() {
    vi.resetModules();
    vi.stubEnv('POOL_BLACKLIST', 'Private');
    const now = Date.now();
    const getConnectionKeyRows = vi.fn(async () => [
      { received_us: String((now - 150_000) * 1000), source_id: 1, name: 'Public', site: 's', replica: 'a', conn: 2,
        height: 101, prev_hash: 'aa', branches: 'x', version: '1', nbits: '1', ntime: '0' },
      { received_us: String((now - 30_000) * 1000), source_id: 1, name: 'Public', site: 's', replica: 'a', conn: 2,
        height: 101, prev_hash: 'aa', branches: 'x', version: '1', nbits: '1', ntime: '1' },
      { received_us: String((now - 29_000) * 1000), source_id: 2, name: 'Public', site: 's', replica: 'b', conn: 3,
        height: 101, prev_hash: 'aa', branches: 'y', version: '1', nbits: '1', ntime: '1' },
    ]);
    const getConnectionTemplates = vi.fn(async (rows: { source_id: number; received_us: string }[]) => rows.map(r => ({
      pool_name: 'Public', source_id: r.source_id, received_timestamp: (BigInt(r.received_us) * BigInt(1000)).toString(16),
      timestamp: (BigInt(r.received_us) * BigInt(1000)).toString(16), site: 's', replica: 'b', height: 101, extranonce1: 'deadbeef' })));
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true, getHighestBlock: async () => ({ height: 100, timestamp: 0 }) }));
    vi.doMock('../db/mining-notify', () => ({ fetchMiningNotifyAtHeights: async () => [] }));
    vi.doMock('../db/connection-prefill', () => ({ getConnectionKeyRows, getConnectionTemplates }));
    const route = await import('../../app/api/realtime-prefill/route');
    const { NextRequest } = await import('next/server');
    return { route, NextRequest, getConnectionKeyRows };
  }

  it('adds the connections and letters only when asked, cached separately; templates masked', async () => {
    const { route, NextRequest, getConnectionKeyRows } = await loadRoute();
    const plain = await (await route.GET(new NextRequest('http://t/api/realtime-prefill'))).json();
    expect(plain).toEqual({ enabled: true, tip: { height: 100, timestamp: 0 }, heights: [101, 100, 99], templates: [] });
    expect(getConnectionKeyRows).not.toHaveBeenCalled();
    const all = await (await route.GET(new NextRequest('http://t/api/realtime-prefill?connections=all'))).json();
    expect(getConnectionKeyRows.mock.calls[0].slice(0, 2)).toEqual([99, 101]);
    expect(all.connections.map((c: { connection: string; age_ms: number }) => [c.connection, Math.round(c.age_ms / 1000)]))
      .toEqual([['c', 19]]);
    expect(all.connections[0].template.extranonce1).not.toBe('deadbeef');
    expect(all.letters.map((l: { replica: string; connection: string }) => `${l.replica}=${l.connection}`).sort()).toEqual(['a=b', 'b=c']);
  });

  it('the client asks for them only with a connections callback', async () => {
    const urls: string[] = [];
    const fetchFn = (async (u: string) => { urls.push(u); return new Response(JSON.stringify({ enabled: true, tip: null, templates: [], connections: [] })); }) as unknown as typeof fetch;
    const buffer = { setTip: () => {}, add: () => 0 };
    await prefillTemplateBuffer(buffer, { historicalDataEnabled: true, fetchFn });
    const got: unknown[] = [];
    await prefillTemplateBuffer(buffer, { historicalDataEnabled: true, fetchFn, onConnections: b => got.push(b) });
    expect(urls).toEqual(['/api/realtime-prefill', '/api/realtime-prefill?connections=all']);
    expect(got).toEqual([{ connections: [], letters: undefined }]);
  });
});
