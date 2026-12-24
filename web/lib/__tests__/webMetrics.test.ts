/**
 * Web Prometheus metrics (lib/webMetrics.ts, lib/metricsServer.ts, app/api/stream/route.ts):
 * - Exposition format 0.0.4, bounded `mode` labels (default, all, summary), zero gauge drift on double-close.
 * - Dedicated HTTP /metrics server gated behind WEB_METRICS_PORT (off by default), 404/405 for other paths/methods.
 * - End-to-end /api/stream connection lifecycle: connect, abort, cancel, already-aborted, abort-during-subscribe,
 *   RabbitMQ subscribe error, broker loss, and heartbeat enqueue error.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  PROMETHEUS_CONTENT_TYPE,
  STREAM_MODES,
  WebMetrics,
  resetWebMetricsForTests,
  streamModeFromParam,
  webMetrics,
} from '../webMetrics';
import {
  DEFAULT_WEB_METRICS_HOST,
  ensureMetricsServerStarted,
  metricsServerConfig,
  startMetricsServer,
  stopMetricsServerForTests,
} from '../metricsServer';

type OnMessage = (msg: { content: Buffer } | null) => void;

function fakeBroker() {
  const conns: { onClose?: () => void; channel: ReturnType<typeof makeChannel>; close: ReturnType<typeof vi.fn> }[] = [];
  function makeChannel() {
    const ch = {
      onMessage: undefined as OnMessage | undefined,
      assertQueue: vi.fn(async () => ({ queue: 'q' })),
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      bindQueue: vi.fn(async (_q: string, _x: string, _k: string) => {}),
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      consume: vi.fn(async (_q: string, cb: OnMessage, _o?: object) => { ch.onMessage = cb; return { consumerTag: 't' }; }),
      ack: vi.fn(), cancel: vi.fn(async () => {}), deleteQueue: vi.fn(async () => {}), close: vi.fn(async () => {}),
    };
    return ch;
  }
  const create = vi.fn(async (onClose?: () => void) => {
    const c = { onClose, channel: makeChannel(), close: vi.fn(async () => {}) };
    conns.push(c);
    return { channel: c.channel, connection: { close: c.close } };
  });
  return { conns, create };
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, pred: (t: string) => boolean) {
  const decoder = new TextDecoder();
  let text = '';
  while (!pred(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  return text;
}

function httpRequest(
  server: http.Server,
  path: string,
  method = 'GET',
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const addr = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: addr.port, path, method },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function parsePromSamples(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const space = line.lastIndexOf(' ');
    if (space < 0) continue;
    out.set(line.slice(0, space), Number(line.slice(space + 1)));
  }
  return out;
}

describe('streamModeFromParam', () => {
  it('maps query parameter values strictly to bounded modes', () => {
    expect(streamModeFromParam(null)).toBe('default');
    expect(streamModeFromParam('')).toBe('default');
    expect(streamModeFromParam('default')).toBe('default');
    expect(streamModeFromParam('all')).toBe('all');
    expect(streamModeFromParam('summary')).toBe('summary');
    // Unknown / attacker-supplied values collapse to default (no cardinality explosion).
    expect(streamModeFromParam('ALL')).toBe('default');
    expect(streamModeFromParam('foo"bar\n')).toBe('default');
  });
});

describe('WebMetrics', () => {
  beforeEach(() => {
    resetWebMetricsForTests();
  });

  afterEach(() => {
    resetWebMetricsForTests();
  });

  it('renders valid Prometheus text format 0.0.4 with all modes initialized to zero', () => {
    const m = new WebMetrics();
    const text = m.render();
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain('# HELP stratum_web_stream_connections ');
    expect(text).toContain('# TYPE stratum_web_stream_connections gauge\n');
    expect(text).toContain('# HELP stratum_web_stream_connections_opened_total ');
    expect(text).toContain('# TYPE stratum_web_stream_connections_opened_total counter\n');
    expect(text).toContain('# HELP stratum_web_stream_connections_closed_total ');
    expect(text).toContain('# TYPE stratum_web_stream_connections_closed_total counter\n');

    const samples = parsePromSamples(text);
    for (const mode of STREAM_MODES) {
      expect(samples.get(`stratum_web_stream_connections{mode="${mode}"}`)).toBe(0);
      expect(samples.get(`stratum_web_stream_connections_opened_total{mode="${mode}"}`)).toBe(0);
      expect(samples.get(`stratum_web_stream_connections_closed_total{mode="${mode}"}`)).toBe(0);
    }
    expect(samples.size).toBe(STREAM_MODES.length * 3);
  });

  it('tracks open/opened/closed per mode and is idempotent on repeated closes', () => {
    const m = new WebMetrics();
    const c1 = m.openStream('default');
    const c2 = m.openStream('default');
    const c3 = m.openStream('all');
    const c4 = m.openStream('summary');

    expect(m.snapshot()).toEqual({
      open: { default: 2, all: 1, summary: 1 },
      opened: { default: 2, all: 1, summary: 1 },
      closed: { default: 0, all: 0, summary: 0 },
    });

    // Repeated calls to the same close handle must not drift the gauge or double-count closed_total.
    c1();
    c1();
    c1();
    expect(m.snapshot()).toEqual({
      open: { default: 1, all: 1, summary: 1 },
      opened: { default: 2, all: 1, summary: 1 },
      closed: { default: 1, all: 0, summary: 0 },
    });

    c2();
    c3();
    c4();
    c4();
    expect(m.snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 2, all: 1, summary: 1 },
      closed: { default: 2, all: 1, summary: 1 },
    });
  });

  it('shares process-wide state across separate WebMetrics wrappers via globalThis', () => {
    const writer = webMetrics();
    const reader = webMetrics();
    const close = writer.openStream('all');
    expect(reader.snapshot().open.all).toBe(1);
    expect(parsePromSamples(reader.render()).get('stratum_web_stream_connections{mode="all"}')).toBe(1);
    close();
    expect(reader.snapshot().open.all).toBe(0);
    expect(reader.snapshot().closed.all).toBe(1);
  });
});

describe('metricsServer', () => {
  const servers: http.Server[] = [];

  beforeEach(() => {
    resetWebMetricsForTests();
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    await stopMetricsServerForTests();
    resetWebMetricsForTests();
    vi.restoreAllMocks();
  });

  it('is disabled by default and rejects invalid or out-of-range WEB_METRICS_PORT', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(metricsServerConfig({})).toBeNull();
    expect(metricsServerConfig({ WEB_METRICS_PORT: '' })).toBeNull();
    expect(metricsServerConfig({ WEB_METRICS_PORT: '0' })).toBeNull();
    expect(metricsServerConfig({ WEB_METRICS_PORT: '  0  ' })).toBeNull();
    expect(warn).not.toHaveBeenCalled();

    expect(metricsServerConfig({ WEB_METRICS_PORT: '-1' })).toBeNull();
    expect(metricsServerConfig({ WEB_METRICS_PORT: 'abc' })).toBeNull();
    expect(metricsServerConfig({ WEB_METRICS_PORT: '3000.5' })).toBeNull();
    expect(metricsServerConfig({ WEB_METRICS_PORT: '65536' })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('parses valid WEB_METRICS_PORT and optional WEB_METRICS_HOST', () => {
    expect(metricsServerConfig({ WEB_METRICS_PORT: '9100' })).toEqual({
      port: 9100,
      host: DEFAULT_WEB_METRICS_HOST,
    });
    expect(metricsServerConfig({ WEB_METRICS_PORT: '9100', WEB_METRICS_HOST: ' 127.0.0.1 ' })).toEqual({
      port: 9100,
      host: '127.0.0.1',
    });
    expect(metricsServerConfig({ WEB_METRICS_PORT: '9100', WEB_METRICS_HOST: '   ' })).toEqual({
      port: 9100,
      host: DEFAULT_WEB_METRICS_HOST,
    });
  });

  it('serves Prometheus metrics on GET/HEAD /metrics and rejects other paths and methods', async () => {
    const metrics = new WebMetrics();
    const server = await startMetricsServer({ port: 0, host: '127.0.0.1', metrics });
    servers.push(server);

    const closeAll = metrics.openStream('all');
    const getRes = await httpRequest(server, '/metrics');
    expect(getRes.status).toBe(200);
    expect(getRes.headers['content-type']).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(getRes.headers['cache-control']).toBe('no-store');
    expect(parsePromSamples(getRes.body).get('stratum_web_stream_connections{mode="all"}')).toBe(1);

    // Query string on /metrics is tolerated (matching backend/metrics.py).
    const queryRes = await httpRequest(server, '/metrics?format=prom');
    expect(queryRes.status).toBe(200);

    // HEAD returns headers and empty body.
    const headRes = await httpRequest(server, '/metrics', 'HEAD');
    expect(headRes.status).toBe(200);
    expect(headRes.headers['content-type']).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(headRes.body).toBe('');

    // Non-GET/HEAD on /metrics -> 405.
    const postRes = await httpRequest(server, '/metrics', 'POST');
    expect(postRes.status).toBe(405);
    expect(postRes.headers.allow).toBe('GET, HEAD');

    // Non-/metrics paths -> 404.
    for (const p of ['/', '/api/stream', '/api/metrics', '/healthz', '/metrics/extra']) {
      const res = await httpRequest(server, p);
      expect(res.status).toBe(404);
    }

    closeAll();
    const afterRes = await httpRequest(server, '/metrics');
    const samples = parsePromSamples(afterRes.body);
    expect(samples.get('stratum_web_stream_connections{mode="all"}')).toBe(0);
    expect(samples.get('stratum_web_stream_connections_opened_total{mode="all"}')).toBe(1);
    expect(samples.get('stratum_web_stream_connections_closed_total{mode="all"}')).toBe(1);
  });

  it('ensureMetricsServerStarted does nothing when disabled and is idempotent when enabled', async () => {
    expect(await ensureMetricsServerStarted({})).toBeNull();
    expect(await ensureMetricsServerStarted({ WEB_METRICS_PORT: '0' })).toBeNull();

    // Find a free ephemeral port by briefly binding port 0, then start via env.
    const probe = await startMetricsServer({ port: 0, host: '127.0.0.1' });
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = { WEB_METRICS_PORT: String(freePort), WEB_METRICS_HOST: '127.0.0.1' };
    const first = await ensureMetricsServerStarted(env);
    const second = await ensureMetricsServerStarted(env);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(logSpy).toHaveBeenCalledTimes(1);

    const res = await httpRequest(first!, '/metrics');
    expect(res.status).toBe(200);
  });

  it('ensureMetricsServerStarted logs and returns null on bind error (EADDRINUSE) without crashing', async () => {
    const blocker = await startMetricsServer({ port: 0, host: '127.0.0.1' });
    servers.push(blocker);
    const busyPort = (blocker.address() as AddressInfo).port;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await ensureMetricsServerStarted({
      WEB_METRICS_PORT: String(busyPort),
      WEB_METRICS_HOST: '127.0.0.1',
    });
    expect(result).toBeNull();
    expect(errSpy).toHaveBeenCalledWith(
      `[web-metrics] failed to start on 127.0.0.1:${busyPort}:`,
      expect.objectContaining({ code: 'EADDRINUSE' }),
    );
  });
});

describe('/api/stream metrics integration', () => {
  let broker: ReturnType<typeof fakeBroker>;
  let metricsServer: http.Server | null = null;

  beforeEach(() => {
    vi.resetModules();
    resetWebMetricsForTests();
    broker = fakeBroker();
    vi.doMock('../rabbitmq', () => ({ RABBITMQ_EXCHANGES: ['x'], createRabbitmqChannel: broker.create }));
  });

  afterEach(async () => {
    if (metricsServer) {
      await new Promise<void>((resolve) => metricsServer!.close(() => resolve()));
      metricsServer = null;
    }
    vi.useRealTimers();
    vi.doUnmock('../rabbitmq');
    vi.restoreAllMocks();
    resetWebMetricsForTests();
  });

  it('tracks open, opened, and closed streams per mode and exposes them over /metrics', async () => {
    const { GET } = await import('../../app/api/stream/route');
    metricsServer = await startMetricsServer({ port: 0, host: '127.0.0.1' });

    const aDefault = new AbortController();
    const aAll = new AbortController();
    const aSummary = new AbortController();
    const aBogus = new AbortController();

    const rDefault = (await GET(new NextRequest('http://test/api/stream', { signal: aDefault.signal }))).body!.getReader();
    const rAll = (await GET(new NextRequest('http://test/api/stream?connections=all', { signal: aAll.signal }))).body!.getReader();
    const rSummary = (await GET(new NextRequest('http://test/api/stream?connections=summary', { signal: aSummary.signal }))).body!.getReader();
    const rBogus = (await GET(new NextRequest('http://test/api/stream?connections=bogus', { signal: aBogus.signal }))).body!.getReader();

    await Promise.all([rDefault, rAll, rSummary, rBogus].map(r => readUntil(r, t => t.includes('"connected"'))));

    const openScrape = parsePromSamples((await httpRequest(metricsServer, '/metrics')).body);
    expect(openScrape.get('stratum_web_stream_connections{mode="default"}')).toBe(2);
    expect(openScrape.get('stratum_web_stream_connections{mode="all"}')).toBe(1);
    expect(openScrape.get('stratum_web_stream_connections{mode="summary"}')).toBe(1);
    expect(openScrape.get('stratum_web_stream_connections_opened_total{mode="default"}')).toBe(2);
    expect(openScrape.get('stratum_web_stream_connections_opened_total{mode="all"}')).toBe(1);
    expect(openScrape.get('stratum_web_stream_connections_opened_total{mode="summary"}')).toBe(1);

    // Close via abort AND cancel on the same stream -> must decrement once (zero drift).
    aDefault.abort();
    await rDefault.cancel();
    // Close via reader.cancel() alone (without aborting request.signal).
    await rAll.cancel();
    // Close via abort alone.
    aSummary.abort();
    aBogus.abort();

    const closedScrape = parsePromSamples((await httpRequest(metricsServer, '/metrics')).body);
    expect(closedScrape.get('stratum_web_stream_connections{mode="default"}')).toBe(0);
    expect(closedScrape.get('stratum_web_stream_connections{mode="all"}')).toBe(0);
    expect(closedScrape.get('stratum_web_stream_connections{mode="summary"}')).toBe(0);
    expect(closedScrape.get('stratum_web_stream_connections_opened_total{mode="default"}')).toBe(2);
    expect(closedScrape.get('stratum_web_stream_connections_closed_total{mode="default"}')).toBe(2);
    expect(closedScrape.get('stratum_web_stream_connections_opened_total{mode="all"}')).toBe(1);
    expect(closedScrape.get('stratum_web_stream_connections_closed_total{mode="all"}')).toBe(1);
    expect(closedScrape.get('stratum_web_stream_connections_opened_total{mode="summary"}')).toBe(1);
    expect(closedScrape.get('stratum_web_stream_connections_closed_total{mode="summary"}')).toBe(1);
  });

  it('does not open a stream or subscribe when request.signal is already aborted', async () => {
    const { GET } = await import('../../app/api/stream/route');
    const a = new AbortController();
    a.abort();

    const res = await GET(new NextRequest('http://test/api/stream?connections=all', { signal: a.signal }));
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(true);
    expect(broker.create).not.toHaveBeenCalled();
    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 0, all: 0, summary: 0 },
      closed: { default: 0, all: 0, summary: 0 },
    });
  });

  it('cleans up metrics and hub subscription if client aborts while hub.subscribe is pending', async () => {
    let resolveConnect!: () => void;
    const pendingConnect = new Promise<void>((r) => { resolveConnect = r; });
    const realCreate = broker.create;
    broker.create = vi.fn(async (onClose?: () => void) => {
      await pendingConnect;
      return realCreate(onClose);
    });
    vi.doMock('../rabbitmq', () => ({ RABBITMQ_EXCHANGES: ['x'], createRabbitmqChannel: broker.create }));

    const { GET } = await import('../../app/api/stream/route');
    const { streamHub } = await import('../streamHub');

    const a = new AbortController();
    const res = await GET(new NextRequest('http://test/api/stream?connections=summary', { signal: a.signal }));
    expect(webMetrics().snapshot().open.summary).toBe(1);

    a.abort();
    expect(webMetrics().snapshot().open.summary).toBe(0);
    expect(webMetrics().snapshot().closed.summary).toBe(1);

    resolveConnect();
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(true);
    // Allow post-await cleanup microtasks to finish.
    await Promise.resolve();
    expect(streamHub().viewerCount).toBe(0);
    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 0, all: 0, summary: 1 },
      closed: { default: 0, all: 0, summary: 1 },
    });
  });

  it('decrements gauge cleanly when hub.subscribe fails (broker unavailable)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    broker.create.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const { GET } = await import('../../app/api/stream/route');

    const a = new AbortController();
    const res = await GET(new NextRequest('http://test/api/stream', { signal: a.signal }));
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(true);

    expect(errSpy).toHaveBeenCalled();
    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 1, all: 0, summary: 0 },
      closed: { default: 1, all: 0, summary: 0 },
    });
  });

  it('decrements gauge for all viewers when shared RabbitMQ consumer is lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('../../app/api/stream/route');

    const a1 = new AbortController();
    const a2 = new AbortController();
    const r1 = (await GET(new NextRequest('http://test/api/stream', { signal: a1.signal }))).body!.getReader();
    const r2 = (await GET(new NextRequest('http://test/api/stream?connections=all', { signal: a2.signal }))).body!.getReader();
    await Promise.all([r1, r2].map(r => readUntil(r, t => t.includes('"connected"'))));

    expect(webMetrics().snapshot().open).toEqual({ default: 1, all: 1, summary: 0 });

    // Simulate broker disconnect -> hub calls onEnd on every viewer.
    broker.conns[0].onClose!();
    expect((await r1.read()).done).toBe(true);
    expect((await r2.read()).done).toBe(true);

    // Subsequent abort/cancel after onEnd must not double-decrement.
    a1.abort();
    await r2.cancel();

    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 1, all: 1, summary: 0 },
      closed: { default: 1, all: 1, summary: 0 },
    });
  });

  it('decrements gauge cleanly on broker consumer cancellation and on send/enqueue error', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('../../app/api/stream/route');
    const { streamHub } = await import('../streamHub');

    // 1) Broker cancels consumer (msg === null).
    const a1 = new AbortController();
    const r1 = (await GET(new NextRequest('http://test/api/stream', { signal: a1.signal }))).body!.getReader();
    await readUntil(r1, t => t.includes('"connected"'));
    expect(webMetrics().snapshot().open.default).toBe(1);

    broker.conns[0].channel.onMessage!(null);
    expect((await r1.read()).done).toBe(true);
    expect(streamHub().viewerCount).toBe(0);
    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 1, all: 0, summary: 0 },
      closed: { default: 1, all: 0, summary: 0 },
    });

    // 2) Error inside send() (simulated by throwing from TextEncoder.encode) closes stream cleanly.
    const a2 = new AbortController();
    const r2 = (await GET(new NextRequest('http://test/api/stream?connections=summary', { signal: a2.signal }))).body!.getReader();
    await readUntil(r2, t => t.includes('"connected"'));
    expect(webMetrics().snapshot().open.summary).toBe(1);

    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(() => {
      throw new TypeError('Invalid state: Controller is already closed');
    });
    broker.conns[1].channel.onMessage!({ content: Buffer.from(JSON.stringify({ type: 'block', height: 99 })) });
    encodeSpy.mockRestore();

    expect((await r2.read()).done).toBe(true);
    expect(errSpy).toHaveBeenCalledWith('Error enqueueing data:', expect.any(TypeError));
    expect(streamHub().viewerCount).toBe(0);
    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 1, all: 0, summary: 1 },
      closed: { default: 1, all: 0, summary: 1 },
    });
  });

  it('decrements gauge cleanly when heartbeat enqueue fails', async () => {
    vi.useFakeTimers();
    const { HEARTBEAT_MS } = await import('../streamHeartbeat');
    const { GET } = await import('../../app/api/stream/route');
    const { streamHub } = await import('../streamHub');

    const a = new AbortController();
    const reader = (await GET(new NextRequest('http://test/api/stream', { signal: a.signal }))).body!.getReader();
    await readUntil(reader, t => t.includes('"connected"'));
    expect(webMetrics().snapshot().open.default).toBe(1);

    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementationOnce(() => {
      throw new TypeError('Controller is already closed');
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    encodeSpy.mockRestore();

    expect((await reader.read()).done).toBe(true);
    expect(streamHub().viewerCount).toBe(0);
    expect(webMetrics().snapshot()).toEqual({
      open: { default: 0, all: 0, summary: 0 },
      opened: { default: 1, all: 0, summary: 0 },
      closed: { default: 1, all: 0, summary: 0 },
    });
  });

  it('instrumentation register() starts metrics server only in nodejs runtime', async () => {
    const probe = await startMetricsServer({ port: 0, host: '127.0.0.1' });
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('WEB_METRICS_PORT', String(freePort));
    vi.stubEnv('WEB_METRICS_HOST', '127.0.0.1');

    try {
      vi.stubEnv('NEXT_RUNTIME', 'edge');
      const { register } = await import('../../instrumentation');
      await register();
      // Edge runtime must not start the server.
      await expect(fetch(`http://127.0.0.1:${freePort}/metrics`)).rejects.toThrow();

      vi.stubEnv('NEXT_RUNTIME', 'nodejs');
      await register();
      const resp = await fetch(`http://127.0.0.1:${freePort}/metrics`);
      expect(resp.status).toBe(200);
      expect(resp.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE);
      expect(await resp.text()).toContain('stratum_web_stream_connections{mode="default"} 0');
    } finally {
      vi.unstubAllEnvs();
      await stopMetricsServerForTests();
    }
  });
});
