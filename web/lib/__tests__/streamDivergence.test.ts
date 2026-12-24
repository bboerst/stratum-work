/**
 * Lightweight per-pool connection divergence summaries (#356): server-side change-only tracking
 * (`StreamDivergence`), client store (`ClientDivergenceStore`), tooltip formatting, and `/api/stream?connections=summary`
 * integration (including `POOL_BLACKLIST` exclusion and zero `connection_template` traffic).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  ClientDivergenceStore,
  computeDivergenceEntry,
  describeDivergenceEntry,
  DIVERGENCE_SILENCE_MS,
  formatMerkleSteps,
  StreamDivergence,
  visibleDivergence,
} from '../streamDivergence';
import { ConnectionRanks } from '../connectionRanks';
import { STREAM_LEAD_MS } from '../streamConnections';
import { forwardPausedConnectionMessage, isPauseSafeConnectionMessage } from '../useDataStream';

const T = 1_000_000;
const H = STREAM_LEAD_MS;

describe('computeDivergenceEntry & formatting', () => {
  it('identifies differing merkle steps, parent hash diffs, and empty templates', () => {
    const shown = { height: 100, prev_hash: 'aa', merkle_branches: ['11', '22', '33', '44'] };
    expect(computeDivergenceEntry('b', { height: 100, prev_hash: 'aa', merkle_branches: ['99', '22', '88', '44'] }, shown))
      .toEqual({ connection: 'b', height: 100, merkle_steps: [0, 2], branch_count: 4 });

    expect(computeDivergenceEntry('c', { height: 100, prev_hash: 'bb', merkle_branches: [] }, shown))
      .toEqual({ connection: 'c', height: 100, merkle_steps: [0, 1, 2, 3], branch_count: 0, prev_hash_diff: true, other_empty: true });

    expect(computeDivergenceEntry('b', { height: 100, prev_hash: 'aa', merkle_branches: ['11', '22', '33', '44'] }, shown))
      .toEqual({ connection: 'b', height: 100, merkle_steps: [], branch_count: 4 });
  });

  it('formats consecutive merkle steps into compact ranges and clear tooltip lines', () => {
    expect(formatMerkleSteps([])).toBe('');
    expect(formatMerkleSteps([0])).toBe('0');
    expect(formatMerkleSteps([0, 1])).toBe('0, 1');
    expect(formatMerkleSteps([0, 1, 2])).toBe('0–2');
    expect(formatMerkleSteps([0, 1, 2, 3, 5, 7, 8, 9])).toBe('0–3, 5, 7–9');

    expect(describeDivergenceEntry({ connection: 'b', height: 100, merkle_steps: [0, 1, 2], branch_count: 3 }))
      .toBe('conn b: Merk. 0–2');
    expect(describeDivergenceEntry({ connection: 'c', height: 100, merkle_steps: [0, 1], branch_count: 0, prev_hash_diff: true, other_empty: true }))
      .toBe('conn c: different parent, empty template, Merk. 0, 1');
    expect(describeDivergenceEntry({ connection: 'b', height: 100, merkle_steps: [], branch_count: 2 }))
      .toBe('conn b: same merkle branches (different ntime/header)');
  });
});

describe('StreamDivergence', () => {
  it('emits only on state changes, clears on convergence, and suppresses duplicate diffs', () => {
    const d = new StreamDivergence();
    expect(d.recordShown('P', { height: 10, prev_hash: 'aa', merkle_branches: ['11', '22'] })).toBeNull();

    // First distinct template on b -> emits summary
    const m1 = d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['99', '22'] }, T);
    expect(m1).toEqual({
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [{ connection: 'b', height: 10, merkle_steps: [0], branch_count: 2 }],
    });

    // Repeated distinct template on b with different hash at the same step 0 -> identical summary, zero emit
    expect(d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['88', '22'] }, T + 5_000)).toBeNull();

    // Step 1 also diverges now -> summary changed, emits once
    const m2 = d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['88', '77'] }, T + 10_000);
    expect(m2?.entries).toEqual([{ connection: 'b', height: 10, merkle_steps: [0, 1], branch_count: 2 }]);

    // Second divergent connection c -> sorted by letter
    const m3 = d.applyEvent('P', 'c', { kind: 'template', height: 10, prev_hash: 'bb', merkle_branches: ['11', '22'] }, T + 12_000);
    expect(m3?.entries.map(e => e.connection)).toEqual(['b', 'c']);
    expect(m3?.entries[1].prev_hash_diff).toBe(true);

    // b converges back to a copy -> only c remains
    const m4 = d.applyEvent('P', 'b', { kind: 'copy', height: 10 }, T + 20_000);
    expect(m4?.entries.map(e => e.connection)).toEqual(['c']);

    // c converges -> emits empty entries to clear marker; repeating copy emits nothing
    expect(d.applyEvent('P', 'c', { kind: 'copy', height: 10 }, T + 25_000)).toEqual({
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [],
    });
    expect(d.applyEvent('P', 'c', { kind: 'copy', height: 10 }, T + 30_000)).toBeNull();
  });

  it('hides stale lower-height divergence when the shown row advances to a new block height', () => {
    const d = new StreamDivergence();
    d.recordShown('P', { height: 10, prev_hash: 'aa', merkle_branches: ['11'] });
    expect(d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['22'] }, T)?.entries).toHaveLength(1);

    // Shown connection moves to height 11 -> height 10 entry is hidden immediately
    expect(d.recordShown('P', { height: 11, prev_hash: 'bb', merkle_branches: ['33'] })).toEqual({
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [],
    });

    // b catches up to height 11 with distinct work -> re-emits
    const next = d.applyEvent('P', 'b', { kind: 'template', height: 11, prev_hash: 'bb', merkle_branches: ['44'] }, T + 5_000);
    expect(next?.entries).toEqual([{ connection: 'b', height: 11, merkle_steps: [0], branch_count: 1 }]);
  });

  it('expires silent divergent connections after silenceMs and refreshes seenAt on silent duplicate diffs', () => {
    const d = new StreamDivergence({ silenceMs: DIVERGENCE_SILENCE_MS });
    d.recordShown('P', { height: 10, prev_hash: 'aa', merkle_branches: ['11'] });
    d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['22'] }, T);
    // Refresh seenAt at T + 50s (returns null because summary is unchanged)
    expect(d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['33'] }, T + 50_000)).toBeNull();
    // Still alive at T + 100s (only 50s since last template)
    expect(d.prune(T + 100_000)).toEqual([]);
    // Expires at T + 50s + 90s + 1ms
    expect(d.prune(T + 50_000 + DIVERGENCE_SILENCE_MS + 1)).toEqual([{
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [],
    }]);
  });

  it('snapshot returns current non-empty pools sorted by pool name', () => {
    const d = new StreamDivergence();
    d.recordShown('Q', { height: 10, prev_hash: 'aa', merkle_branches: ['11'] });
    d.recordShown('P', { height: 10, prev_hash: 'aa', merkle_branches: ['11'] });
    d.applyEvent('Q', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['22'] }, T);
    d.applyEvent('P', 'b', { kind: 'template', height: 10, prev_hash: 'aa', merkle_branches: ['33'] }, T);
    expect(d.snapshot(T + 1_000).map(m => m.pool_name)).toEqual(['P', 'Q']);
  });
});

describe('ClientDivergenceStore & visibleDivergence', () => {
  it('tracks per-pool divergence, clears on empty entries or clear(), and filters by height preserving array identity', () => {
    const store = new ClientDivergenceStore();
    expect(store.applyStream({
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [{ connection: 'c', height: 10, merkle_steps: [1], branch_count: 2 }, { connection: 'b', height: 11, merkle_steps: [0], branch_count: 2 }],
    })).toBe(true);
    const v1 = store.version;
    const entries = store.byPool().get('P')!;
    expect(entries.map(e => e.connection)).toEqual(['b', 'c']);
    // Identical update is a no-op
    expect(store.applyStream({
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [{ connection: 'b', height: 11, merkle_steps: [0], branch_count: 2 }, { connection: 'c', height: 10, merkle_steps: [1], branch_count: 2 }],
    })).toBe(false);
    expect(store.version).toBe(v1);

    // Height filtering reuses original array when all entries qualify
    expect(visibleDivergence(entries, 10)).toBe(entries);
    expect(visibleDivergence(entries, 11)?.map(e => e.connection)).toEqual(['b']);
    expect(visibleDivergence(entries, 12)).toBeUndefined();

    // Empty entries clears pool
    expect(store.applyStream({ type: 'connection_divergence', pool_name: 'P', entries: [] })).toBe(true);
    expect(store.byPool().size).toBe(0);

    // clear() resets everything
    store.applyStream({ type: 'connection_divergence', pool_name: 'Q', entries: [{ connection: 'b', height: 10, merkle_steps: [0], branch_count: 1 }] });
    store.clear();
    expect(store.byPool().size).toBe(0);
  });

  it('preserves and updates +N markers across local pause/unpause without reconnect, and clears on real disconnect', () => {
    const store = new ClientDivergenceStore();
    const apply = (m: Record<string, unknown>) => { store.applyStream(m); };

    // Before pause: P and R each have +1 divergence
    apply({ type: 'connection_divergence', pool_name: 'P', entries: [{ connection: 'b', height: 10, merkle_steps: [0], branch_count: 2 }] });
    apply({ type: 'connection_divergence', pool_name: 'R', entries: [{ connection: 'b', height: 10, merkle_steps: [1], branch_count: 2 }] });

    // Global pause (e.g. on /sankey or /infra) triggers onGap(undefined, 'pause'): must NOT wipe divergence store
    store.handleGap(undefined, 'pause');
    expect(store.byPool().get('P')).toHaveLength(1);
    expect(store.byPool().get('R')).toHaveLength(1);

    // While paused:
    // - P stays unchanged (server sends nothing because divergence is change-only)
    // - Q starts diverging (forwarded through pause-safe path)
    // - R converges (forwarded through pause-safe path)
    // - Normal templates and connection_template are ignored while paused
    expect(forwardPausedConnectionMessage(
      JSON.stringify({ type: 'connection_divergence', pool_name: 'Q', entries: [{ connection: 'b', height: 10, merkle_steps: [0, 1], branch_count: 2 }] }),
      apply,
    )).toBe(true);
    expect(forwardPausedConnectionMessage(
      JSON.stringify({ type: 'connection_divergence', pool_name: 'R', entries: [] }),
      apply,
    )).toBe(true);
    expect(forwardPausedConnectionMessage(
      JSON.stringify({ type: 'connection_template', connection: 'b', data: { pool_name: 'Z' } }),
      apply,
    )).toBe(false);
    expect(forwardPausedConnectionMessage(
      JSON.stringify({ pool_name: 'P', height: 10 }),
      apply,
    )).toBe(false);

    // connection_letters is also pause-safe; connection_copy / burst are not
    expect(isPauseSafeConnectionMessage({ type: 'connection_letters' })).toBe(true);
    expect(isPauseSafeConnectionMessage({ type: 'connection_divergence' })).toBe(true);
    expect(isPauseSafeConnectionMessage({ type: 'connection_copy' })).toBe(false);
    expect(isPauseSafeConnectionMessage({ type: 'connection_burst' })).toBe(false);

    // On unpause (no EventSource reconnect): P is preserved, Q is present, R is cleared
    expect([...store.byPool().keys()].sort()).toEqual(['P', 'Q']);
    expect(store.byPool().get('P')![0].merkle_steps).toEqual([0]);
    expect(store.byPool().get('Q')![0].merkle_steps).toEqual([0, 1]);

    // Pool-specific burst gap does not clear divergence
    store.handleGap('P', 'burst');
    expect([...store.byPool().keys()].sort()).toEqual(['P', 'Q']);

    // Real disconnect/reconnect gap DOES clear divergence (server sends a fresh snapshot on reconnect)
    store.handleGap(undefined, 'disconnect');
    expect(store.byPool().size).toBe(0);
  });
});

describe('/api/stream?connections=summary integration', () => {
  type OnMessage = (msg: { content: Buffer } | null) => void;
  let onMessage: OnMessage | undefined;

  const tpl = (replica: string, o: { pool?: string; ntime?: string; branches?: string[]; height?: number; prev_hash?: string } = {}) => ({
    pool_name: o.pool ?? 'P',
    height: o.height ?? 10,
    site: 's1',
    replica,
    prev_hash: o.prev_hash ?? 'aa',
    merkle_branches: o.branches ?? ['11', '22'],
    version: '20000000',
    nbits: '1d00ffff',
    ntime: o.ntime ?? '01',
    extranonce1: 'deadbeef',
  });

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(T);
    const channel = {
      assertQueue: vi.fn(async () => ({ queue: 'q' })),
      bindQueue: vi.fn(async () => {}),
      consume: vi.fn(async (_q: string, cb: OnMessage) => { onMessage = cb; return { consumerTag: 't' }; }),
      cancel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    vi.doMock('../rabbitmq', () => ({
      RABBITMQ_EXCHANGES: ['x'],
      createRabbitmqChannel: vi.fn(async () => ({ channel, connection: { close: vi.fn(async () => {}) } })),
    }));
    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true }));
    vi.doMock('../db/sources', () => ({
      getSourceRanks: vi.fn(async () => [
        { name: 'P', site: 's1', replica: 'a', conn: 1 },
        { name: 'P', site: 's1', replica: 'b', conn: 2 },
        { name: 'Hidden', site: 's1', replica: 'a', conn: 1 },
        { name: 'Hidden', site: 's1', replica: 'b', conn: 2 },
      ]),
    }));
    vi.stubEnv('POOL_BLACKLIST', 'Hidden');
    vi.stubEnv('EXTRANONCE1_MASK_KEY', 'div-test-key');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.doUnmock('../rabbitmq');
    vi.doUnmock('../db/blocks');
    vi.doUnmock('../db/sources');
  });

  function pump(body: ReadableStream<Uint8Array>, out: { text: string }): void {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        out.text += decoder.decode(value);
      }
    })();
  }

  it('sends lightweight divergence events without full connection_template payloads, snapshots late joiners, and excludes blacklisted pools', async () => {
    const { GET } = await import('../../app/api/stream/route');
    const a1 = new AbortController();
    const out1 = { text: '' };
    const r1 = await GET(new NextRequest('http://test/api/stream?connections=summary', { signal: a1.signal }));
    pump(r1.body!, out1);
    await vi.advanceTimersByTimeAsync(0); // let consumer start and record startedAt = T
    await vi.advanceTimersByTimeAsync(H); // move past startup unjudged window

    const send = (o: object) => onMessage!({ content: Buffer.from(JSON.stringify(o)) });
    send(tpl('a', { ntime: '01', branches: ['11', '22'] }));
    send(tpl('b', { ntime: '02', branches: ['99', '22'] }));
    send(tpl('a', { pool: 'Hidden', ntime: '01', branches: ['11'] }));
    send(tpl('b', { pool: 'Hidden', ntime: '02', branches: ['99'] }));
    await vi.advanceTimersByTimeAsync(H + 500);

    // Viewer 1 got connection_divergence for P (step 0), never connection_template, never Hidden
    const msgs1 = out1.text.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    const divs1 = msgs1.filter(m => m.type === 'connection_divergence');
    expect(divs1).toEqual([{
      type: 'connection_divergence',
      pool_name: 'P',
      entries: [{ connection: 'b', height: 10, merkle_steps: [0], branch_count: 2 }],
    }]);
    expect(msgs1.some(m => m.type === 'connection_template')).toBe(false);
    expect(out1.text).not.toContain('Hidden');

    // A second summary viewer joining now immediately receives the snapshot
    const a2 = new AbortController();
    const out2 = { text: '' };
    const r2 = await GET(new NextRequest('http://test/api/stream?connections=summary', { signal: a2.signal }));
    pump(r2.body!, out2);
    await vi.advanceTimersByTimeAsync(0);
    const msgs2 = out2.text.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
    expect(msgs2.filter(m => m.type === 'connection_divergence')).toEqual(divs1);

    // Convergence clears divergence for both viewers
    send(tpl('a', { ntime: '03', branches: ['11', '22'] }));
    send(tpl('b', { ntime: '03', branches: ['11', '22'] }));
    await vi.advanceTimersByTimeAsync(H + 500);
    const divsAfter = out1.text.split('\n\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
      .filter(m => m.type === 'connection_divergence');
    expect(divsAfter.at(-1)).toEqual({ type: 'connection_divergence', pool_name: 'P', entries: [] });

    a1.abort();
    a2.abort();
  });

  it('arms and disarms the hub timer cleanly for summary-only viewers', async () => {
    const { StreamHub } = await import('../streamHub');
    const hub = new StreamHub(60_000, new ConnectionRanks(async () => []));
    const before = vi.getTimerCount();
    const unsub = await hub.subscribe({ onMessage: () => {}, onDivergence: () => {}, onEnd: () => {} });
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    unsub();
    expect(vi.getTimerCount()).toBe(before + 1); // only the linger timer remains
  });
});
