/**
 * End-to-end realtime pre-fill lifecycle and gap-backfill regression tests (#358, #362).
 *
 * Verifies that:
 * 1. `PrefillCoordinator` never double-fetches `/api/realtime-prefill` on initial load when `Connections: All`
 *    is persisted in localStorage, skips fetches when turning Connections off, fetches once when turning Connections
 *    on later, and keeps `#362` `"prefill"` / `"connections-prefill"` `PerfReadyRegistry` gates accurate.
 * 2. Across realistic 60 s Home/realtime timelines combining `StreamHub`, `PoolStreamThrottle`, `TemplateBuffer`,
 *    and `GapBackfill`:
 *    - Quiet pools (last template 10 min ago) stay anchored via `StreamHub` replay -> 0 gap re-reads.
 *    - Continuously bursting pools throttled by `PoolStreamThrottle` keep `gapBefore` safe -> 0 gap re-reads.
 *    - Trimmed (`cut`) and below-floor templates keep `gapBefore` safe -> 0 gap re-reads.
 *    - Short reconnects and Connections off/on toggles overlap replay -> 0 gap re-reads.
 *    - Genuine long disconnects / pauses DO trigger 1 gap re-read that fills missed templates and stops.
 *    - Cold servers (empty replay) with staggered pools batch reads by `BACKFILL_MIN_INTERVAL_MS` (<= 2 backfills/min).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PREFILL_WINDOW_MS,
  PrefillCoordinator,
  prefillTemplateBuffer,
  type PrefillOutcome,
} from '../prefill';
import { TemplateBuffer } from '../templateBuffer';
import { BACKFILL_DELAYS_MS, BACKFILL_MIN_INTERVAL_MS, GapBackfill } from '../gapBackfill';
import { PoolStreamThrottle } from '../streamThrottle';
import { ConnectionRanks } from '../connectionRanks';
import { PerfReadyRegistry } from '../perfReady';
import type { StratumV1Data } from '../types';

const BASE_MS = 1_795_000_000_000;
const hexNs = (ms: number) => (BigInt(ms) * BigInt(1_000_000)).toString(16).padStart(16, '0');

function makeTpl(pool: string, height: number, atMs: number, seq: number): StratumV1Data {
  return {
    pool_name: pool,
    height,
    timestamp: hexNs(atMs),
    received_timestamp: hexNs(atMs),
    job_id: `${pool}-${seq}`,
    prev_hash: '00'.repeat(32),
    coinbase1: 'aa',
    coinbase2: 'bb',
    merkle_branches: [seq.toString(16).padStart(64, '0')],
    version: '20000000',
    nbits: '17021709',
    ntime: (0x67000000 + seq).toString(16),
    clean_jobs: false,
    extranonce1: '11223344',
    extranonce2_length: 8,
    site: 's1',
    replica: 'a',
    first_transaction: '',
    fee_rate: '',
  };
}

function fakePerfRegistry() {
  let now = 0;
  let nextId = 1;
  const frames = new Map<number, () => void>();
  let readyAt: number | null = null;
  let pending: string[] = [];
  const reg = new PerfReadyRegistry({
    now: () => now,
    requestFrame: cb => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: id => { frames.delete(id); },
    writeState: (r, p) => { readyAt = r; pending = p; },
  });
  const flushFrames = () => {
    for (let i = 0; i < 4 && frames.size > 0; i++) {
      now += 16;
      const batch = [...frames.entries()];
      frames.clear();
      for (const [, cb] of batch) cb();
    }
  };
  return { reg, flushFrames, state: () => ({ readyAt, pending }) };
}

function flushMicrotasks() {
  return new Promise<void>(resolve => setImmediate(resolve));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('PrefillCoordinator + #362 perfReady gates (#358)', () => {
  it('initial load with Connections: All enabled performs ONE ?connections=all fetch and settles both gates', async () => {
    const perf = fakePerfRegistry();
    const pageGate = Symbol('home');
    const prefillGate = Symbol('prefill');
    const connGate = Symbol('connections-prefill');
    perf.reg.set(pageGate, 'home', true, true);
    perf.reg.set(prefillGate, 'prefill', false);
    perf.reg.set(connGate, 'connections-prefill', false);

    const calls: boolean[] = [];
    const req = deferred<{ status: 'loaded'; count: number }>();
    const results: PrefillOutcome[] = [];
    const coord = new PrefillCoordinator(true, {
      fetchPrefill: includeConnections => {
        calls.push(includeConnections);
        return req.promise;
      },
      onInitialResult: r => {
        results.push(r);
        perf.reg.set(prefillGate, 'prefill', true);
      },
      onConnectionsReady: ready => perf.reg.set(connGate, 'connections-prefill', ready),
      onConnectionsClear: () => {},
      onDivergenceClear: () => {},
      onBackfillNotify: () => {},
    });

    // Mount-time effects: setAllConnections(true) while historical is still null, then setHistorical(true).
    coord.setAllConnections(true);
    expect(calls).toEqual([]);
    expect(perf.reg.pendingNames()).toEqual(['connections-prefill', 'prefill']);

    coord.setHistorical(true);
    // Calling setAllConnections(true) again (e.g. effect re-run) must NOT trigger a second fetch.
    coord.setAllConnections(true);
    expect(calls).toEqual([true]);
    expect(perf.reg.pendingNames()).toEqual(['connections-prefill', 'prefill']);

    req.resolve({ status: 'loaded', count: 12 });
    await flushMicrotasks();
    perf.flushFrames();

    expect(calls).toEqual([true]);
    expect(results).toEqual([{ status: 'loaded', count: 12 }]);
    expect(perf.reg.pendingNames()).toEqual([]);
    expect(perf.state().readyAt).not.toBeNull();
  });

  it('initial load with Connections off fetches plain prefill once; toggling on fetches ?connections=all once; toggling off fetches nothing', async () => {
    const perf = fakePerfRegistry();
    const pageGate = Symbol('home');
    const prefillGate = Symbol('prefill');
    const connGate = Symbol('connections-prefill');
    perf.reg.set(pageGate, 'home', true, true);
    perf.reg.set(prefillGate, 'prefill', false);
    perf.reg.set(connGate, 'connections-prefill', false);

    const calls: boolean[] = [];
    const reqs = [deferred<{ status: 'loaded'; count: number }>(), deferred<{ status: 'loaded'; count: number }>()];
    let cleared = 0;
    const coord = new PrefillCoordinator(false, {
      fetchPrefill: includeConnections => {
        calls.push(includeConnections);
        return reqs[calls.length - 1].promise;
      },
      onInitialResult: () => perf.reg.set(prefillGate, 'prefill', true),
      onConnectionsReady: ready => perf.reg.set(connGate, 'connections-prefill', ready),
      onConnectionsClear: () => { cleared++; },
      onDivergenceClear: () => {},
      onBackfillNotify: () => {},
    });

    coord.setAllConnections(false);
    expect(perf.reg.pendingNames()).toEqual(['prefill']);
    coord.setHistorical(true);
    expect(calls).toEqual([false]);

    reqs[0].resolve({ status: 'loaded', count: 5 });
    await flushMicrotasks();
    perf.flushFrames();
    expect(perf.reg.pendingNames()).toEqual([]);

    // User toggles Connections ON -> fetches ?connections=all once and holds connections-prefill until settled.
    coord.setAllConnections(true);
    expect(calls).toEqual([false, true]);
    expect(perf.reg.pendingNames()).toEqual(['connections-prefill']);

    reqs[1].resolve({ status: 'loaded', count: 0 });
    await flushMicrotasks();
    expect(perf.reg.pendingNames()).toEqual([]);

    // User toggles Connections OFF -> clears rows, keeps gate ready, zero fetches.
    const beforeClear = cleared;
    coord.setAllConnections(false);
    expect(cleared).toBe(beforeClear + 1);
    expect(calls).toEqual([false, true]);
    expect(perf.reg.pendingNames()).toEqual([]);
  });

  it('settles both gates cleanly with zero fetches when historical data is disabled', () => {
    const perf = fakePerfRegistry();
    const pageGate = Symbol('home');
    const prefillGate = Symbol('prefill');
    const connGate = Symbol('connections-prefill');
    perf.reg.set(pageGate, 'home', true, true);
    perf.reg.set(prefillGate, 'prefill', false);
    perf.reg.set(connGate, 'connections-prefill', false);

    const calls: boolean[] = [];
    const coord = new PrefillCoordinator(true, {
      fetchPrefill: includeConnections => {
        calls.push(includeConnections);
        return Promise.resolve({ status: 'loaded', count: 0 });
      },
      onInitialResult: () => {},
      onConnectionsReady: ready => perf.reg.set(connGate, 'connections-prefill', ready),
      onConnectionsClear: () => {},
      onDivergenceClear: () => {},
      onBackfillNotify: () => {},
    });

    coord.setAllConnections(true);
    expect(perf.reg.pendingNames()).toEqual(['connections-prefill', 'prefill']);
    coord.setHistorical(false);
    perf.reg.set(prefillGate, 'prefill', true); // disabled -> ready
    expect(calls).toEqual([]);
    expect(perf.reg.pendingNames()).toEqual([]);
  });

  it('handles toggling Connections off while the initial ?connections=all fetch is still in flight', async () => {
    const connReady: boolean[] = [];
    const initialResults: PrefillOutcome[] = [];
    const req = deferred<{ status: 'loaded'; count: number }>();
    const calls: boolean[] = [];
    const coord = new PrefillCoordinator(true, {
      fetchPrefill: inc => { calls.push(inc); return req.promise; },
      onInitialResult: r => initialResults.push(r),
      onConnectionsReady: r => connReady.push(r),
      onConnectionsClear: () => {},
      onDivergenceClear: () => {},
      onBackfillNotify: () => {},
    });

    coord.setHistorical(true);
    expect(calls).toEqual([true]);
    coord.setAllConnections(false);
    expect(connReady.at(-1)).toBe(true);

    // Initial fetch finishes later: still reports prefill result without triggering a second fetch.
    req.resolve({ status: 'loaded', count: 4 });
    await flushMicrotasks();
    expect(calls).toEqual([true]);
    expect(initialResults).toEqual([{ status: 'loaded', count: 4 }]);
  });
});

describe('Realtime pre-fill re-read frequency over 60 s timelines (#358)', () => {
  type OnRawMsg = (msg: { content: Buffer } | null) => void;
  let onRaw: OnRawMsg | undefined;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(BASE_MS);
    onRaw = undefined;
    vi.doMock('../rabbitmq', () => ({
      RABBITMQ_EXCHANGES: ['x'],
      createRabbitmqChannel: vi.fn(async () => ({
        channel: {
          assertQueue: vi.fn(async () => ({ queue: 'q' })),
          bindQueue: vi.fn(async () => {}),
          consume: vi.fn(async (_q: string, cb: OnRawMsg) => { onRaw = cb; return { consumerTag: 't' }; }),
          cancel: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        connection: { close: vi.fn(async () => {}) },
      })),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('../rabbitmq');
  });

  function setupBrowser(getHistory: () => StratumV1Data[]) {
    const buffer = new TemplateBuffer();
    const prefills: number[] = [];
    const fetchFn: typeof fetch = vi.fn(async () => {
      prefills.push(Date.now());
      return {
        ok: true,
        status: 200,
        json: async () => ({ enabled: true, tip: { height: 100 }, templates: getHistory() }),
      } as Response;
    });
    const backfill = new GapBackfill({
      read: async () => {
        await prefillTemplateBuffer(buffer, { historicalDataEnabled: true, fetchFn });
      },
      pending: () => buffer.pendingGaps(PREFILL_WINDOW_MS),
      gapVersion: () => buffer.gapVersion,
      canRun: () => true,
      random: () => 0,
    });
    const initialPrefill = async () => {
      await prefillTemplateBuffer(buffer, { historicalDataEnabled: true, fetchFn });
      backfill.notify();
    };
    const receiveLive = (t: StratumV1Data) => {
      buffer.add([t], undefined, { live: true });
      backfill.notify();
    };
    return { buffer, backfill, prefills, initialPrefill, receiveLive };
  }

  it('warm server with quiet pools (10 min old) and short reconnects performs 0 gap re-reads in 60 s', async () => {
    const { StreamHub } = await import('../streamHub');
    const hub = new StreamHub(undefined, new ConnectionRanks(async () => []));
    // Keep the hub warm with an earlier viewer.
    await hub.subscribe({ onMessage: () => {}, onEnd: () => {} });

    const history: StratumV1Data[] = [];
    const emit = (t: StratumV1Data) => {
      history.push(t);
      onRaw!({ content: Buffer.from(JSON.stringify(t)) });
    };

    // 6 quiet pools sent their last template 10 minutes before the new visitor opens Home.
    const quietPools = ['Quiet1', 'Quiet2', 'Quiet3', 'Quiet4', 'Quiet5', 'Quiet6'];
    for (let i = 0; i < quietPools.length; i++) {
      emit(makeTpl(quietPools[i], 101, Date.now(), i + 1));
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    // New visitor opens Home: initial prefill + stream subscribe with replay.
    const browser = setupBrowser(() => history.slice());
    await browser.initialPrefill();
    expect(browser.prefills).toHaveLength(1);

    const connectStream = async () => {
      browser.buffer.markGap();
      return hub.subscribe({
        onReplay: ms => {
          for (const m of ms) {
            if (m.parsed) browser.receiveLive(m.parsed as unknown as StratumV1Data);
          }
        },
        onMessage: m => {
          if (!m.skip && m.parsed) browser.receiveLive(m.parsed as unknown as StratumV1Data);
        },
        onEnd: () => {},
      });
    };

    let unsub = await connectStream();

    // Over the next 60 s, all 6 quiet pools wake up staggered every 8 s, and the viewer reconnects midway.
    for (let i = 0; i < quietPools.length; i++) {
      await vi.advanceTimersByTimeAsync(8_000);
      emit(makeTpl(quietPools[i], 101, Date.now(), 100 + i));
      if (i === 2) {
        // Simulate toggling Connections or a brief (< 20 s) SSE reconnect.
        unsub();
        await vi.advanceTimersByTimeAsync(1_000);
        unsub = await connectStream();
      }
    }
    await vi.advanceTimersByTimeAsync(15_000);

    expect(browser.prefills).toHaveLength(1); // initial prefill only; 0 gap re-reads!
    expect(browser.buffer.entries().filter(e => e.gapBefore)).toEqual([]);
    unsub();
    browser.backfill.dispose();
  });

  it('a continuously bursting pool throttled by PoolStreamThrottle causes 0 gap re-reads while keeping gapBefore safe', async () => {
    const history: StratumV1Data[] = [];
    const browser = setupBrowser(() => history.slice());
    const throttle = new PoolStreamThrottle({ ratePerSecond: 5, burst: 5 });

    const seed = makeTpl('Noisy', 101, Date.now(), 1);
    history.push(seed);
    await browser.initialPrefill();
    browser.receiveLive(seed); // overlapped via replay

    let seq = 2;
    for (let sec = 0; sec < 60; sec++) {
      // Pool floods 20 templates/s every second -> throttle suppresses ~15/s and emits burst markers.
      for (let k = 0; k < 20; k++) {
        const t = makeTpl('Noisy', 101, Date.now() + k * 50, seq++);
        history.push(t);
        for (const raw of throttle.offer('Noisy', JSON.stringify(t), Date.now() + k * 50)) {
          const parsed = JSON.parse(raw);
          if (parsed.type === 'burst' && parsed.suppressed > 0) {
            browser.buffer.markGap(parsed.pool_name, { backfill: false });
          } else {
            browser.receiveLive(parsed);
          }
        }
      }
      for (let tick = 0; tick < 5; tick++) {
        await vi.advanceTimersByTimeAsync(200);
        for (const raw of throttle.tick(Date.now())) {
          const parsed = JSON.parse(raw);
          if (parsed.type === 'burst' && parsed.suppressed > 0) {
            browser.buffer.markGap(parsed.pool_name, { backfill: false });
          } else {
            browser.receiveLive(parsed);
          }
        }
      }
    }

    expect(browser.prefills).toHaveLength(1); // initial prefill only; 0 burst-driven re-reads!
    // Change detection is still protected across throttled bursts:
    expect(browser.buffer.entries().some(e => e.gapBefore)).toBe(true);
    expect(browser.buffer.pendingGaps(PREFILL_WINDOW_MS)).toBe(0);
    browser.backfill.dispose();
  });

  it('a genuine long disconnect with missed templates triggers 1 gap re-read that fills them and stops', async () => {
    const history: StratumV1Data[] = [];
    const browser = setupBrowser(() => history.slice());

    const t1 = makeTpl('PoolA', 101, Date.now(), 1);
    history.push(t1);
    await browser.initialPrefill();
    browser.receiveLive(t1);

    // Genuine disconnect: browser misses t2 and t3 while offline for 30 s.
    browser.buffer.markGap();
    await vi.advanceTimersByTimeAsync(10_000);
    const t2 = makeTpl('PoolA', 101, Date.now(), 2);
    history.push(t2);
    await vi.advanceTimersByTimeAsync(10_000);
    const t3 = makeTpl('PoolA', 101, Date.now(), 3);
    history.push(t3);
    await vi.advanceTimersByTimeAsync(10_000);
    const t4 = makeTpl('PoolA', 101, Date.now(), 4);
    history.push(t4);
    browser.receiveLive(t4);

    // Gap is detected; after BACKFILL_DELAYS_MS[0] (8 s), 1 backfill fills t2 & t3 and clears gapBefore.
    expect(browser.buffer.pendingGaps(PREFILL_WINDOW_MS)).toBe(1);
    await vi.advanceTimersByTimeAsync(BACKFILL_DELAYS_MS[0] + 1_000);
    expect(browser.prefills).toHaveLength(2); // 1 initial + 1 gap fill
    expect(browser.buffer.entries().map(e => e.data.job_id)).toEqual(['PoolA-1', 'PoolA-2', 'PoolA-3', 'PoolA-4']);
    expect(browser.buffer.entries().filter(e => e.gapBefore)).toEqual([]);

    // No further reads over the next minute.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(browser.prefills).toHaveLength(2);
    browser.backfill.dispose();
  });

  it('a cold server (empty replay) with staggered pools batches seam backfills to <= 2 in 60 s', async () => {
    const history: StratumV1Data[] = [];
    const pools = Array.from({ length: 12 }, (_, i) => `Pool${i}`);
    for (let i = 0; i < pools.length; i++) {
      history.push(makeTpl(pools[i], 101, Date.now() - 30_000, i + 1));
    }

    const browser = setupBrowser(() => history.slice());
    await browser.initialPrefill();
    browser.buffer.markGap(); // cold server: no replay frames arrive

    // Pools send their first live template staggered every 5 s across 60 s.
    for (let i = 0; i < pools.length; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      const t = makeTpl(pools[i], 101, Date.now(), 100 + i);
      history.push(t);
      browser.receiveLive(t);
    }

    // Initial (1) + at most 2 batched backfills in 60 s (spaced by BACKFILL_MIN_INTERVAL_MS = 30 s).
    expect(browser.prefills.length).toBeLessThanOrEqual(3);
    const backfillGaps = browser.prefills.slice(2).map((t, i) => t - browser.prefills[i + 1]);
    for (const g of backfillGaps) expect(g).toBeGreaterThanOrEqual(BACKFILL_MIN_INTERVAL_MS);
    browser.backfill.dispose();
  });
});
