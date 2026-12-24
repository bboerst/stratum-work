/**
 * Optional standalone HTTP server for Prometheus /metrics on its own port (off unless WEB_METRICS_PORT is set).
 *
 * Kept off the main Next.js port (3000) so reverse proxies, CDNs and public ingresses forwarding port 3000 can never
 * expose /metrics to the public internet, matching backend/metrics.py (BACKEND_METRICS_PORT) and collector-go/health.go
 * (--http-port).
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { PROMETHEUS_CONTENT_TYPE, webMetrics, type WebMetrics } from './webMetrics';

export const DEFAULT_WEB_METRICS_HOST = '0.0.0.0';

export interface MetricsServerConfig {
  port: number;
  host: string;
}

/**
 * Parses WEB_METRICS_PORT and WEB_METRICS_HOST from the environment.
 * Returns null when disabled (unset, empty, or 0) or invalid (logs a warning instead of crashing startup).
 */
export function metricsServerConfig(
  env: Record<string, string | undefined> = process.env,
): MetricsServerConfig | null {
  const rawPort = env.WEB_METRICS_PORT?.trim();
  if (!rawPort || rawPort === '0') return null;

  if (!/^\d+$/.test(rawPort)) {
    console.warn(`[web-metrics] ignoring invalid WEB_METRICS_PORT=${JSON.stringify(rawPort)} (expected 1..65535 or 0)`);
    return null;
  }
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    console.warn(`[web-metrics] ignoring out-of-range WEB_METRICS_PORT=${JSON.stringify(rawPort)} (expected 1..65535 or 0)`);
    return null;
  }

  const rawHost = env.WEB_METRICS_HOST?.trim();
  const host = rawHost && rawHost.length > 0 ? rawHost : DEFAULT_WEB_METRICS_HOST;
  return { port, host };
}

/** HTTP request handler serving Prometheus text format on /metrics and 404/405 for everything else. */
export function createMetricsHandler(
  metrics: WebMetrics = webMetrics(),
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const pathname = (req.url ?? '/').split('?', 1)[0];
    if (pathname !== '/metrics') {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Not Found\n');
      return;
    }

    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        'Allow': 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Method Not Allowed\n');
      return;
    }

    const body = Buffer.from(metrics.render(), 'utf8');
    res.writeHead(200, {
      'Content-Type': PROMETHEUS_CONTENT_TYPE,
      'Cache-Control': 'no-store',
      'Content-Length': String(body.byteLength),
    });
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  };
}

export interface StartMetricsServerOptions {
  port: number;
  host?: string;
  metrics?: WebMetrics;
}

/**
 * Starts a dedicated HTTP server serving /metrics. Pass `port: 0` to bind an ephemeral port (useful in tests).
 * Calls `server.unref()` so it never blocks graceful shutdown of the Next.js process.
 */
export function startMetricsServer(options: StartMetricsServerOptions): Promise<http.Server> {
  const host = options.host ?? DEFAULT_WEB_METRICS_HOST;
  const server = http.createServer(createMetricsHandler(options.metrics));
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  return new Promise<http.Server>((resolve, reject) => {
    const onInitialError = (err: Error) => {
      reject(err);
    };
    server.once('error', onInitialError);
    server.listen(options.port, host, () => {
      server.removeListener('error', onInitialError);
      server.on('error', (err) => {
        console.error('[web-metrics] server error:', err);
      });
      server.unref();
      resolve(server);
    });
  });
}

interface ServerHolder {
  promise: Promise<http.Server | null>;
  server: http.Server | null;
}

const store = globalThis as { __stratumWebMetricsServer?: ServerHolder };

/**
 * Starts the process-wide metrics server once when WEB_METRICS_PORT is configured.
 * Safe to call repeatedly (e.g., on dev reloads): subsequent calls return the running server.
 * Logs and returns null if binding fails so metrics never prevent the web app from serving traffic.
 */
export function ensureMetricsServerStarted(
  env: Record<string, string | undefined> = process.env,
): Promise<http.Server | null> {
  const cfg = metricsServerConfig(env);
  if (!cfg) return Promise.resolve(null);

  if (store.__stratumWebMetricsServer) {
    return store.__stratumWebMetricsServer.promise;
  }

  const holder: ServerHolder = {
    server: null,
    promise: startMetricsServer({ port: cfg.port, host: cfg.host })
      .then((server) => {
        holder.server = server;
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : cfg.port;
        console.log(`[web-metrics] listening on ${cfg.host}:${boundPort}/metrics`);
        return server;
      })
      .catch((err) => {
        console.error(`[web-metrics] failed to start on ${cfg.host}:${cfg.port}:`, err);
        if (store.__stratumWebMetricsServer === holder) {
          delete store.__stratumWebMetricsServer;
        }
        return null;
      }),
  };
  store.__stratumWebMetricsServer = holder;
  return holder.promise;
}

/** Tests: close the process-wide metrics server if one was started. */
export async function stopMetricsServerForTests(): Promise<void> {
  const holder = store.__stratumWebMetricsServer;
  delete store.__stratumWebMetricsServer;
  if (!holder) return;
  const server = holder.server ?? (await holder.promise);
  if (!server) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}
