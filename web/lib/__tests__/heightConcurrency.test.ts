/**
 * Per-process concurrency limiter for full-height template routes (lib/heightConcurrency.ts; #366):
 * config parsing, semaphore cap, strict FIFO ordering, release on sync/async error, AbortSignal while queued or
 * pre-aborted, 503 with Retry-After when the queue saturates, and route integration across /api/analysis-data,
 * /api/mining-notify (including cache-hit bypass), and /api/forks?parent=.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import {
  CONCURRENCY_RETRY_AFTER_S,
  DEFAULT_HEIGHT_CONCURRENCY_LIMIT,
  DEFAULT_HEIGHT_CONCURRENCY_QUEUE_MAX,
  HeightConcurrencyAbortedError,
  HeightConcurrencyBusyError,
  HeightConcurrencyLimiter,
  heightConcurrencyConfig,
  resetHeightConcurrencyForTests,
  withHeightConcurrency,
} from '../heightConcurrency';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(r => setTimeout(r, 0));

describe('heightConcurrencyConfig', () => {
  it('defaults to limit 2 and maxQueue 16 when unset or invalid', () => {
    expect(heightConcurrencyConfig({})).toEqual({
      limit: DEFAULT_HEIGHT_CONCURRENCY_LIMIT,
      maxQueue: DEFAULT_HEIGHT_CONCURRENCY_QUEUE_MAX,
    });
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: '', HEIGHT_CONCURRENCY_QUEUE_MAX: ' ' })).toEqual({
      limit: 2,
      maxQueue: 16,
    });
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: '-3', HEIGHT_CONCURRENCY_QUEUE_MAX: '-1' })).toEqual({
      limit: 2,
      maxQueue: 16,
    });
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: 'abc', HEIGHT_CONCURRENCY_QUEUE_MAX: 'xyz' })).toEqual({
      limit: 2,
      maxQueue: 16,
    });
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: '0.5' })).toEqual({ limit: 2, maxQueue: 16 });
  });

  it('disables the limit when HEIGHT_CONCURRENCY_LIMIT is 0', () => {
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: '0' })).toBeNull();
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: ' 0 ' })).toBeNull();
  });

  it('accepts custom positive limits and non-negative queue sizes (floored)', () => {
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: '4', HEIGHT_CONCURRENCY_QUEUE_MAX: '0' })).toEqual({
      limit: 4,
      maxQueue: 0,
    });
    expect(heightConcurrencyConfig({ HEIGHT_CONCURRENCY_LIMIT: '3.9', HEIGHT_CONCURRENCY_QUEUE_MAX: '7.8' })).toEqual({
      limit: 3,
      maxQueue: 7,
    });
  });
});

describe('HeightConcurrencyLimiter', () => {
  it('caps active tasks at limit and drains queued callers in FIFO order', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 2, maxQueue: 10 });
    const gates = Array.from({ length: 5 }, () => deferred<void>());
    const started: number[] = [];
    let active = 0;
    let maxActive = 0;

    const tasks = gates.map((g, i) =>
      limiter.run(async () => {
        started.push(i);
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await g.promise;
          return i;
        } finally {
          active -= 1;
        }
      }),
    );

    await tick();
    expect(started).toEqual([0, 1]);
    expect(limiter.activeCount).toBe(2);
    expect(limiter.queuedCount).toBe(3);

    // Release slot 0: waiter 2 must enter next, even if a new task arrives immediately before microtasks flush.
    gates[0].resolve();
    const lateGate = deferred<void>();
    const lateTask = limiter.run(async () => {
      started.push(99);
      await lateGate.promise;
      return 99;
    });

    await tick();
    expect(started).toEqual([0, 1, 2]);
    expect(limiter.activeCount).toBe(2);
    expect(limiter.queuedCount).toBe(3); // waiters 3, 4, 99

    gates[1].resolve();
    await tick();
    expect(started).toEqual([0, 1, 2, 3]);

    gates[2].resolve();
    gates[3].resolve();
    gates[4].resolve();
    lateGate.resolve();

    expect(await Promise.all([...tasks, lateTask])).toEqual([0, 1, 2, 3, 4, 99]);
    expect(maxActive).toBe(2);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  it('always releases slots when fn throws synchronously or rejects asynchronously', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 1, maxQueue: 4 });
    const gate = deferred<void>();

    const first = limiter.run(async () => {
      await gate.promise;
      throw new Error('async boom');
    });
    const second = limiter.run(() => {
      throw new Error('sync boom');
    });
    const third = limiter.run(async () => 'recovered');

    await tick();
    expect(limiter.activeCount).toBe(1);
    expect(limiter.queuedCount).toBe(2);

    gate.resolve();
    await expect(first).rejects.toThrow('async boom');
    await expect(second).rejects.toThrow('sync boom');
    await expect(third).resolves.toBe('recovered');
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  it('ignores duplicate release calls', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 1, maxQueue: 2 });
    const release = await limiter.acquire();
    expect(limiter.activeCount).toBe(1);
    release();
    release();
    expect(limiter.activeCount).toBe(0);
  });

  it('rejects pre-aborted signals immediately without taking a slot or running fn', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 1, maxQueue: 2 });
    const ac = new AbortController();
    ac.abort();
    const fn = vi.fn(async () => 'never');

    await expect(limiter.run(fn, ac.signal)).rejects.toBeInstanceOf(HeightConcurrencyAbortedError);
    expect(fn).not.toHaveBeenCalled();
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  it('removes aborted queued callers immediately and frees their queue slot', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 1, maxQueue: 1 });
    const gate = deferred<void>();
    const activeTask = limiter.run(async () => {
      await gate.promise;
      return 'active';
    });

    const ac = new AbortController();
    const abortedFn = vi.fn(async () => 'aborted');
    const queuedAborted = limiter.run(abortedFn, ac.signal);

    await tick();
    expect(limiter.activeCount).toBe(1);
    expect(limiter.queuedCount).toBe(1);

    // Queue is currently full (maxQueue = 1): another caller gets busy.
    await expect(limiter.run(async () => 'overflow')).rejects.toBeInstanceOf(HeightConcurrencyBusyError);

    // Aborting the queued caller drops it from the queue immediately, opening the queue slot again.
    ac.abort();
    await expect(queuedAborted).rejects.toBeInstanceOf(HeightConcurrencyAbortedError);
    expect(abortedFn).not.toHaveBeenCalled();
    expect(limiter.queuedCount).toBe(0);

    const replacement = limiter.run(async () => 'replacement');
    expect(limiter.queuedCount).toBe(1);

    gate.resolve();
    expect(await activeTask).toBe('active');
    expect(await replacement).toBe('replacement');
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  it('releases transferred slot if a waiter aborts between handoff and execution', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 1, maxQueue: 3 });
    const releaseFirst = await limiter.acquire();
    const ac = new AbortController();
    const abortedFn = vi.fn(async () => 'should not run');
    const waiter1 = limiter.run(abortedFn, ac.signal);
    const waiter2 = limiter.run(async () => 'waiter2-ok');

    // Release hands slot to waiter1 synchronously; aborting before microtasks flush must still release to waiter2.
    releaseFirst();
    ac.abort();

    await expect(waiter1).rejects.toBeInstanceOf(HeightConcurrencyAbortedError);
    expect(abortedFn).not.toHaveBeenCalled();
    await expect(waiter2).resolves.toBe('waiter2-ok');
    expect(limiter.activeCount).toBe(0);
    expect(limiter.queuedCount).toBe(0);
  });

  it('rejects with HeightConcurrencyBusyError when queue depth is exceeded (including maxQueue = 0)', async () => {
    const limiter = new HeightConcurrencyLimiter({ limit: 1, maxQueue: 0 });
    const gate = deferred<void>();
    const first = limiter.run(async () => {
      await gate.promise;
      return 'ok';
    });
    const busy = limiter.run(async () => 'rejected');
    await expect(busy).rejects.toMatchObject({
      name: 'HeightConcurrencyBusyError',
      retryAfterSeconds: CONCURRENCY_RETRY_AFTER_S,
    });
    gate.resolve();
    await expect(first).resolves.toBe('ok');
    expect(limiter.activeCount).toBe(0);
  });
});

describe('withHeightConcurrency', () => {
  beforeEach(() => resetHeightConcurrencyForTests());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetHeightConcurrencyForTests();
  });

  it('returns 503 with Retry-After and no-store when saturated, and 499 when aborted while queued', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '1');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const gate = deferred<void>();
    const p1 = withHeightConcurrency(undefined, async () => {
      await gate.promise;
      return NextResponse.json({ ok: 1 });
    });

    const ac = new AbortController();
    const pQueued = withHeightConcurrency(ac.signal, async () => NextResponse.json({ ok: 2 }));

    // Queue full: two overflows -> both 503, warning logged once (throttled)
    const busy1 = await withHeightConcurrency(undefined, async () => NextResponse.json({ ok: 3 }));
    const busy2 = await withHeightConcurrency(undefined, async () => NextResponse.json({ ok: 4 }));
    expect(busy1.status).toBe(503);
    expect(busy2.status).toBe(503);
    expect(busy1.headers.get('retry-after')).toBe(String(CONCURRENCY_RETRY_AFTER_S));
    expect(busy1.headers.get('cache-control')).toBe('no-store');
    expect(await busy1.json()).toEqual({
      error: `Server busy loading block templates; try again in ${CONCURRENCY_RETRY_AFTER_S} s.`,
      retry_after_s: CONCURRENCY_RETRY_AFTER_S,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    ac.abort();
    const aborted = await pQueued;
    expect(aborted.status).toBe(499);
    expect(aborted.headers.get('cache-control')).toBe('no-store');

    gate.resolve();
    expect((await p1).status).toBe(200);
  });

  it('bypasses the semaphore when HEIGHT_CONCURRENCY_LIMIT=0', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '0');
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
    let active = 0;
    let maxActive = 0;

    const runs = gates.map(g =>
      withHeightConcurrency(undefined, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await g.promise;
        active -= 1;
        return NextResponse.json({ ok: true });
      }),
    );

    await tick();
    expect(maxActive).toBe(3);
    for (const g of gates) g.resolve();
    const results = await Promise.all(runs);
    expect(results.map(r => r.status)).toEqual([200, 200, 200]);
  });

  it('matches cross-chunk busy and aborted errors by Error.name when globalThis holds another bundle instance', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '2');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '16');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Simulate another Next.js route bundle owning globalThis.__heightConcurrency and throwing its own Error class.
    const foreignBusy = Object.assign(new Error('foreign busy'), {
      name: 'HeightConcurrencyBusyError',
      retryAfterSeconds: 7,
    });
    const foreignAborted = Object.assign(new Error('foreign aborted'), {
      name: 'HeightConcurrencyAbortedError',
    });
    const g = globalThis as { __heightConcurrency?: { key: string; limiter: { run: () => Promise<never> } } };

    g.__heightConcurrency = { key: '2/16', limiter: { run: async () => { throw foreignBusy; } } };
    const busyRes = await withHeightConcurrency(undefined, async () => NextResponse.json({ ok: true }));
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get('retry-after')).toBe('7');
    expect(busyRes.headers.get('cache-control')).toBe('no-store');

    g.__heightConcurrency = { key: '2/16', limiter: { run: async () => { throw foreignAborted; } } };
    const abortRes = await withHeightConcurrency(undefined, async () => NextResponse.json({ ok: true }));
    expect(abortRes.status).toBe(499);
    expect(abortRes.headers.get('cache-control')).toBe('no-store');
  });
});

describe('route concurrency integration', () => {
  beforeEach(() => {
    vi.resetModules();
    resetHeightConcurrencyForTests();
    delete (globalThis as { __forksSummaries?: unknown }).__forksSummaries;
    delete (globalThis as { __forksNeverAppeared?: unknown }).__forksNeverAppeared;
    vi.stubEnv('EXTRANONCE1_MASK_KEY', 'concurrency-test-key');
    vi.stubEnv('POOL_BLACKLIST', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const m of ['../db/blocks', '../db/mining-notify', '../db/unknown-parents', '../db/postgres', '../db/template-providers', '../forkLanes', '../forksShare']) {
      vi.doUnmock(m);
    }
    resetHeightConcurrencyForTests();
  });

  it('/api/analysis-data caps concurrent height loads, releases slots on failure, returns 503 on overflow, and leaves ?interesting=true ungated', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '2');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '2');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const gates = new Map<number, ReturnType<typeof deferred<void>>>();
    let active = 0;
    let maxActive = 0;

    const getAllMiningNotifyAtHeight = vi.fn(async (height: number) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const g = gates.get(height);
        if (g) await g.promise;
        if (height === 900_002) throw new Error('db failure');
        return [];
      } finally {
        active -= 1;
      }
    });

    vi.doMock('../db/blocks', () => ({
      getBlockByHeight: vi.fn(async () => null),
      getInterestingBlocks: vi.fn(async () => [{ height: 900_000 }]),
      getHighestBlock: vi.fn(async () => ({ height: 900_100 })),
      knownBlockHashes: vi.fn(async () => new Set()),
    }));
    vi.doMock('../db/mining-notify', () => ({ getAllMiningNotifyAtHeight }));
    vi.doMock('../db/unknown-parents', () => ({ getDrillBlocks: vi.fn(async () => []) }));

    const { GET } = await import('../../app/api/analysis-data/route');

    // Start 4 heights (2 active + 2 queued): 900_002 will fail to verify no slot leak.
    for (const h of [900_001, 900_002, 900_003, 900_004]) gates.set(h, deferred<void>());
    const reqs = [900_001, 900_002, 900_003, 900_004].map(h =>
      GET(new NextRequest(`http://test/api/analysis-data?height=${h}`)),
    );

    await tick();
    expect(active).toBe(2);
    expect(maxActive).toBe(2);

    // 5th height exceeds limit(2) + maxQueue(2) -> 503 immediately without touching DB.
    const overflow = await GET(new NextRequest('http://test/api/analysis-data?height=900005'));
    expect(overflow.status).toBe(503);
    expect(overflow.headers.get('retry-after')).toBe(String(CONCURRENCY_RETRY_AFTER_S));
    expect(overflow.headers.get('cache-control')).toBe('no-store');

    // ?interesting=true does not load templates and must respond immediately even while all slots are busy.
    const interesting = await GET(new NextRequest('http://test/api/analysis-data?interesting=true'));
    expect(interesting.status).toBe(200);
    expect(await interesting.json()).toEqual({ items: [{ height: 900_000 }] });

    // Release 900_002 (fails with 500) -> slot must be released so 900_003 starts immediately.
    gates.get(900_002)!.resolve();
    await tick();
    expect(active).toBe(2);
    expect(maxActive).toBe(2);

    // Release the rest.
    gates.get(900_001)!.resolve();
    gates.get(900_003)!.resolve();
    gates.get(900_004)!.resolve();

    const responses = await Promise.all(reqs);
    expect(responses.map(r => r.status)).toEqual([200, 500, 200, 200]);
    expect(maxActive).toBe(2);
    expect(getAllMiningNotifyAtHeight).toHaveBeenCalledTimes(4);
  });

  it('/api/mining-notify gates uncached reads across routes while serving cached heights immediately', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '1');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '4');

    const gates = new Map<number, ReturnType<typeof deferred<void>>>();
    let active = 0;
    let maxActive = 0;

    const templatesAtHeight = vi.fn(async (height: number) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const g = gates.get(height);
        if (g) await g.promise;
        return [{
          id: `1-${height}-abc`, height, pool_name: 'PoolA', coinbase1: '01', coinbase2: '02',
          merkle_branches: [], version: '20000000', prev_hash: '00'.repeat(32),
          timestamp: '1000', received_timestamp: '1000', source_id: 1,
          nbits: '17034219', ntime: '66000000', clean_jobs: true, extranonce1: 'deadbeef',
          extranonce2_length: 4, lat_ms: null, lat_m: null,
        }];
      } finally {
        active -= 1;
      }
    });

    const allTemplatesAtHeight = vi.fn(async (height: number) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const g = gates.get(height);
        if (g) await g.promise;
        return [];
      } finally {
        active -= 1;
      }
    });

    vi.doMock('../db/postgres', () => ({
      isHeightFinal: vi.fn(async () => true),
      templatesAtHeight,
      templatesAtHeightAllConnections: templatesAtHeight,
      allTemplatesAtHeight,
    }));
    vi.doMock('../db/blocks', () => ({
      enableHistoricalData: true,
      getBlockByHeight: vi.fn(async () => null),
      getInterestingBlocks: vi.fn(async () => []),
      getHighestBlock: vi.fn(async () => ({ height: 900_100 })),
      knownBlockHashes: vi.fn(async () => new Set()),
    }));
    vi.doMock('../db/unknown-parents', () => ({ getDrillBlocks: vi.fn(async () => []) }));

    const notifyRoute = await import('../../app/api/mining-notify/route');
    const analysisRoute = await import('../../app/api/analysis-data/route');

    // Warm height 800_000 in the past-height LRU cache.
    const warm = await notifyRoute.GET(new NextRequest('http://test/api/mining-notify?height=800000'));
    expect(warm.status).toBe(200);
    expect(templatesAtHeight).toHaveBeenCalledTimes(1);

    // Occupy the single process-wide concurrency slot with a slow /api/analysis-data read.
    const slowAnalysis = deferred<void>();
    gates.set(800_001, slowAnalysis);
    const analysisReq = analysisRoute.GET(new NextRequest('http://test/api/analysis-data?height=800001'));
    await tick();
    expect(active).toBe(1);

    // A cached /api/mining-notify height must NOT block behind the busy slot.
    const cachedHit = await notifyRoute.GET(new NextRequest('http://test/api/mining-notify?height=800000'));
    expect(cachedHit.status).toBe(200);
    expect(templatesAtHeight).toHaveBeenCalledTimes(1); // warm only (cache hit)
    expect(allTemplatesAtHeight).toHaveBeenCalledTimes(1);

    // An uncached /api/mining-notify height DOES wait behind the shared slot.
    const uncachedNotify = notifyRoute.GET(new NextRequest('http://test/api/mining-notify?height=800002'));
    await tick();
    expect(active).toBe(1);
    expect(maxActive).toBe(1);
    expect(templatesAtHeight).toHaveBeenCalledTimes(1); // 800_002 hasn't started yet

    // Client abort while queued drops an uncached request without touching Postgres.
    const ac = new AbortController();
    const abortedReq = notifyRoute.GET(new NextRequest('http://test/api/mining-notify?height=800003', { signal: ac.signal }));
    await tick();
    ac.abort();
    expect((await abortedReq).status).toBe(499);

    slowAnalysis.resolve();
    expect((await analysisReq).status).toBe(200);
    expect((await uncachedNotify).status).toBe(200);
    expect(maxActive).toBe(1);
    expect(templatesAtHeight).toHaveBeenCalledTimes(2); // warm + 800_002; 800_003 was never read
  });

  it('/api/forks?parent= gates uncached drill-ins and serves cached drill-ins without waiting', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '1');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '4');

    const P1 = '00'.repeat(10) + '12'.repeat(22);
    const P2 = '00'.repeat(10) + '34'.repeat(22);
    const BITS = 0x17034219;
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    let active = 0;
    let maxActive = 0;

    const getDrillRows = vi.fn(async (q: { parent: string }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        const g = gates.get(q.parent);
        if (g) await g.promise;
        return { truncated: false, blocks: [], templates: [] };
      } finally {
        active -= 1;
      }
    });

    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true }));
    vi.doMock('../forkLanes', () => ({ getForkLanes: vi.fn(async () => ({ parents: [] })) }));
    vi.doMock('../db/template-providers', () => ({
      getEpochGroupInputs: vi.fn(async () => ({ nodes: [], pairs: [], counted: [] })),
    }));
    vi.doMock('../db/unknown-parents', async importOriginal => ({
      ...(await importOriginal<object>()),
      getBestTipHeight: vi.fn(async () => 900_010),
      getStaleEpisodePoolRows: vi.fn(async () => []),
      getInvalidCoinbaseFlags: vi.fn(async () => []),
      getParentVersions: vi.fn(async () => []),
      getEpisodePoolRows: vi.fn(async () => [
        { parent: P1, pool: 'P', n: '1', first_ms: '1000', last_ms: '2000', from_ms: '1000', to_ms: '2000', auxpow: '0', conns: [1], heights: { 900001: 1 }, nbits: { [BITS]: 1 } },
        { parent: P2, pool: 'P', n: '1', first_ms: '3000', last_ms: '4000', from_ms: '3000', to_ms: '4000', auxpow: '0', conns: [1], heights: { 900002: 1 }, nbits: { [BITS]: 1 } },
      ]),
      getEpisodeFacts: vi.fn(async (qs: unknown[]) => qs.map((_, i) => ({
        i: i + 1, tip: 900_000, tip_last: 900_001, bits_prev: String(BITS), bits_at: String(BITS),
        in_stale: false, stale_height: null, stale_header_source: null, stale_miner: null,
      }))),
      getDrillRows,
    }));

    const { GET } = await import('../../app/api/forks/route');

    // Warm P1 in the drill cache.
    expect((await GET(new Request(`http://test/api/forks?parent=${P1}`))).status).toBe(200);
    expect(getDrillRows).toHaveBeenCalledTimes(1);

    // Block the single slot with an uncached P2 drill-in.
    const p2Gate = deferred<void>();
    gates.set(P2, p2Gate);
    const p2Req = GET(new Request(`http://test/api/forks?parent=${P2}`));
    await tick();
    expect(active).toBe(1);

    // Cached P1 must not wait behind P2.
    expect((await GET(new Request(`http://test/api/forks?parent=${P1}`))).status).toBe(200);
    expect(getDrillRows).toHaveBeenCalledTimes(2);

    p2Gate.resolve();
    expect((await p2Req).status).toBe(200);
    expect(maxActive).toBe(1);
  });

  it('/api/forks?parent= sends concurrent requests for the same in-flight drill through the gate (coalescing DB reads) and bypasses only once settled', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '2');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '1');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const P1 = '00'.repeat(10) + '12'.repeat(22);
    const P2 = '00'.repeat(10) + '34'.repeat(22);
    const P3 = '00'.repeat(10) + '56'.repeat(22);
    const BITS = 0x17034219;
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();

    const getDrillRows = vi.fn(async (q: { parent: string }) => {
      const g = gates.get(q.parent);
      if (g) await g.promise;
      return { truncated: false, blocks: [], templates: [] };
    });

    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true }));
    vi.doMock('../forkLanes', () => ({ getForkLanes: vi.fn(async () => ({ parents: [] })) }));
    vi.doMock('../db/template-providers', () => ({
      getEpochGroupInputs: vi.fn(async () => ({ nodes: [], pairs: [], counted: [] })),
    }));
    vi.doMock('../db/unknown-parents', async importOriginal => ({
      ...(await importOriginal<object>()),
      getBestTipHeight: vi.fn(async () => 900_010),
      getStaleEpisodePoolRows: vi.fn(async () => []),
      getInvalidCoinbaseFlags: vi.fn(async () => []),
      getParentVersions: vi.fn(async () => []),
      getEpisodePoolRows: vi.fn(async () => [
        { parent: P1, pool: 'P', n: '1', first_ms: '1000', last_ms: '2000', from_ms: '1000', to_ms: '2000', auxpow: '0', conns: [1], heights: { 900001: 1 }, nbits: { [BITS]: 1 } },
        { parent: P2, pool: 'P', n: '1', first_ms: '3000', last_ms: '4000', from_ms: '3000', to_ms: '4000', auxpow: '0', conns: [1], heights: { 900002: 1 }, nbits: { [BITS]: 1 } },
        { parent: P3, pool: 'P', n: '1', first_ms: '5000', last_ms: '6000', from_ms: '5000', to_ms: '6000', auxpow: '0', conns: [1], heights: { 900003: 1 }, nbits: { [BITS]: 1 } },
      ]),
      getEpisodeFacts: vi.fn(async (qs: unknown[]) => qs.map((_, i) => ({
        i: i + 1, tip: 900_000, tip_last: 900_001, bits_prev: String(BITS), bits_at: String(BITS),
        in_stale: false, stale_height: null, stale_header_source: null, stale_miner: null,
      }))),
      getDrillRows,
    }));

    const { GET } = await import('../../app/api/forks/route');
    // Warm the summary cache first so all drill-in requests hit the drill path simultaneously.
    expect((await GET(new Request('http://test/api/forks'))).status).toBe(200);

    const p1Gate = deferred<void>();
    gates.set(P1, p1Gate);

    // Fire 4 overlapping requests for the SAME uncached parent P1 with limit=2, maxQueue=1:
    // - 2 active in the gate (coalescing onto one getDrillRows call),
    // - 1 queued in the gate,
    // - 4th overflows the queue and gets 503 (proving in-flight drills do NOT bypass the gate).
    const r1 = GET(new Request(`http://test/api/forks?parent=${P1}`));
    await tick();
    const r2 = GET(new Request(`http://test/api/forks?parent=${P1}`));
    const r3 = GET(new Request(`http://test/api/forks?parent=${P1}`));
    await tick();
    const r4 = await GET(new Request(`http://test/api/forks?parent=${P1}`));

    const state = (globalThis as { __heightConcurrency?: { limiter: HeightConcurrencyLimiter } }).__heightConcurrency!.limiter;
    expect(r4.status).toBe(503);
    expect(r4.headers.get('retry-after')).toBe(String(CONCURRENCY_RETRY_AFTER_S));
    expect(state.activeCount).toBe(2);
    expect(state.queuedCount).toBe(1);
    expect(getDrillRows).toHaveBeenCalledTimes(1);

    p1Gate.resolve();
    const settled = await Promise.all([r1, r2, r3]);
    expect(settled.map(r => r.status)).toEqual([200, 200, 200]);
    expect(getDrillRows).toHaveBeenCalledTimes(1);
    expect(state.activeCount).toBe(0);
    expect(state.queuedCount).toBe(0);

    // Now occupy both slots with uncached P2 and P3; settled P1 must bypass the gate immediately.
    const p2Gate = deferred<void>();
    const p3Gate = deferred<void>();
    gates.set(P2, p2Gate);
    gates.set(P3, p3Gate);
    const rP2 = GET(new Request(`http://test/api/forks?parent=${P2}`));
    const rP3 = GET(new Request(`http://test/api/forks?parent=${P3}`));
    await tick();
    expect(state.activeCount).toBe(2);

    const cachedP1 = await GET(new Request(`http://test/api/forks?parent=${P1}`));
    expect(cachedP1.status).toBe(200);
    expect(getDrillRows).toHaveBeenCalledTimes(3); // P1 once + P2 + P3

    p2Gate.resolve();
    p3Gate.resolve();
    expect((await Promise.all([rP2, rP3])).map(r => r.status)).toEqual([200, 200]);
  });

  it('/llms/forks/<height> gates uncached/in-flight drill-ins with plain-text 503 on overflow and bypasses settled cache hits', async () => {
    vi.stubEnv('HEIGHT_CONCURRENCY_LIMIT', '1');
    vi.stubEnv('HEIGHT_CONCURRENCY_QUEUE_MAX', '1');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const P1 = '00'.repeat(10) + '12'.repeat(22);
    const P2 = '00'.repeat(10) + '34'.repeat(22);
    const BITS = 0x17034219;
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();

    const getDrillRows = vi.fn(async (q: { parent: string }) => {
      const g = gates.get(q.parent);
      if (g) await g.promise;
      return { truncated: false, blocks: [], templates: [] };
    });

    vi.doMock('../db/blocks', () => ({ enableHistoricalData: true }));
    vi.doMock('../forkLanes', async importOriginal => ({
      ...(await importOriginal<object>()),
      getForkLanes: vi.fn(async () => ({ parents: [] })),
    }));
    vi.doMock('../forksShare', () => ({ siteOrigin: async () => new URL('https://example.org') }));
    vi.doMock('../db/template-providers', () => ({
      getEpochGroupInputs: vi.fn(async () => ({ nodes: [], pairs: [], counted: [] })),
    }));
    vi.doMock('../db/unknown-parents', async importOriginal => ({
      ...(await importOriginal<object>()),
      getBestTipHeight: vi.fn(async () => 900_010),
      getStaleEpisodePoolRows: vi.fn(async () => []),
      getInvalidCoinbaseFlags: vi.fn(async () => []),
      getParentVersions: vi.fn(async () => []),
      getEpisodePoolRows: vi.fn(async () => [
        { parent: P1, pool: 'P', n: '1', first_ms: '1000', last_ms: '2000', from_ms: '1000', to_ms: '2000', auxpow: '0', conns: [1], heights: { 900001: 1 }, nbits: { [BITS]: 1 } },
        { parent: P2, pool: 'P', n: '1', first_ms: '3000', last_ms: '4000', from_ms: '3000', to_ms: '4000', auxpow: '0', conns: [1], heights: { 900002: 1 }, nbits: { [BITS]: 1 } },
      ]),
      getEpisodeFacts: vi.fn(async (qs: unknown[]) => qs.map((_, i) => ({
        i: i + 1, tip: 900_000, tip_last: 900_001, bits_prev: String(BITS), bits_at: String(BITS),
        in_stale: false, stale_height: null, stale_header_source: null, stale_miner: null,
      }))),
      getDrillRows,
    }));

    const { GET } = await import('../../app/llms/forks/[...path]/route');
    const call = (height: number) => GET(
      new Request(`http://test/llms/forks/${height}`),
      { params: Promise.resolve({ path: [String(height)] }) },
    );

    // Warm summary + start uncached height 900001.
    const p1Gate = deferred<void>();
    gates.set(P1, p1Gate);
    const r1 = call(900_001);
    await tick();

    // Second request for the same in-flight height queues (does not bypass); third overflows with plain-text 503.
    const r2 = call(900_001);
    await tick();
    const r3 = await call(900_001);
    expect(r3.status).toBe(503);
    expect(r3.headers.get('content-type')).toContain('text/plain');
    expect(r3.headers.get('retry-after')).toBe(String(CONCURRENCY_RETRY_AFTER_S));
    expect(r3.headers.get('cache-control')).toBe('no-store');
    expect(await r3.text()).toContain('try again in');

    p1Gate.resolve();
    expect((await Promise.all([r1, r2])).map(r => r.status)).toEqual([200, 200]);
    expect(getDrillRows).toHaveBeenCalledTimes(1);

    // Block the single slot with uncached 900002; settled 900001 must bypass the gate immediately.
    const p2Gate = deferred<void>();
    gates.set(P2, p2Gate);
    const rP2 = call(900_002);
    await tick();

    const cached = await call(900_001);
    expect(cached.status).toBe(200);
    expect(cached.headers.get('content-type')).toContain('text/plain');
    expect(getDrillRows).toHaveBeenCalledTimes(2);

    p2Gate.resolve();
    expect((await rP2).status).toBe(200);
  });
});
