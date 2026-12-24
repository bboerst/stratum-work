/**
 * Next.js server startup hook: starts the optional standalone Prometheus /metrics server when WEB_METRICS_PORT is set
 * (lib/metricsServer.ts). Guarded by NEXT_RUNTIME === 'nodejs' so Next.js strips Node imports from the Edge bundle,
 * and Next.js itself skips register() during `next build`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { ensureMetricsServerStarted } = await import('./lib/metricsServer');
    await ensureMetricsServerStarted();
  }
}
