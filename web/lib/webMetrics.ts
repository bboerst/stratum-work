/**
 * Prometheus metrics for the web process (served on /metrics when WEB_METRICS_PORT is set, lib/metricsServer.ts).
 *
 * Text format 0.0.4, written with no external dependencies (matching backend/metrics.py and collector-go/health.go):
 * a handful of aggregate counters and gauges don't need a client library.
 *
 * Metrics:
 * - stratum_web_stream_connections{mode} (gauge): currently open /api/stream connections by `connections` mode
 *   ("default", "all", or "summary").
 * - stratum_web_stream_connections_opened_total{mode} (counter): total /api/stream connections opened by mode.
 * - stratum_web_stream_connections_closed_total{mode} (counter): total /api/stream connections closed by mode.
 *
 * State lives as a plain object on globalThis so Next.js's separate instrumentation and route bundles share one set of
 * counters in the process.
 */

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const STREAM_MODES = ['default', 'all', 'summary'] as const;
export type StreamMode = (typeof STREAM_MODES)[number];

export interface StreamModeCounts {
  default: number;
  all: number;
  summary: number;
}

export interface WebMetricsState {
  open: StreamModeCounts;
  opened: StreamModeCounts;
  closed: StreamModeCounts;
}

const NS = 'stratum_web_';

/** Maps the `/api/stream?connections=…` query parameter to its bounded Prometheus label value. */
export function streamModeFromParam(param: string | null): StreamMode {
  if (param === 'all') return 'all';
  if (param === 'summary') return 'summary';
  return 'default';
}

function emptyCounts(): StreamModeCounts {
  return { default: 0, all: 0, summary: 0 };
}

function createState(): WebMetricsState {
  return {
    open: emptyCounts(),
    opened: emptyCounts(),
    closed: emptyCounts(),
  };
}

export class WebMetrics {
  private readonly state: WebMetricsState;

  constructor(state: WebMetricsState = createState()) {
    this.state = state;
  }

  /**
   * Records a newly opened `/api/stream` connection and returns an idempotent close callback.
   * Calling the returned callback more than once is a no-op, preventing gauge drift on overlapping
   * abort / cancel / error paths.
   */
  openStream(mode: StreamMode): () => void {
    this.state.open[mode] += 1;
    this.state.opened[mode] += 1;
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      if (this.state.open[mode] > 0) this.state.open[mode] -= 1;
      this.state.closed[mode] += 1;
    };
  }

  /** Defensive copy of the current counters and gauges. */
  snapshot(): WebMetricsState {
    return {
      open: { ...this.state.open },
      opened: { ...this.state.opened },
      closed: { ...this.state.closed },
    };
  }

  /** Renders all metrics in Prometheus text exposition format 0.0.4. */
  render(): string {
    const lines: string[] = [];

    const openName = `${NS}stream_connections`;
    lines.push(
      `# HELP ${openName} Open /api/stream live-stream connections by connections mode.`,
      `# TYPE ${openName} gauge`,
    );
    for (const mode of STREAM_MODES) {
      lines.push(`${openName}{mode="${mode}"} ${this.state.open[mode]}`);
    }

    const openedName = `${NS}stream_connections_opened_total`;
    lines.push(
      `# HELP ${openedName} Live-stream connections opened on /api/stream by connections mode.`,
      `# TYPE ${openedName} counter`,
    );
    for (const mode of STREAM_MODES) {
      lines.push(`${openedName}{mode="${mode}"} ${this.state.opened[mode]}`);
    }

    const closedName = `${NS}stream_connections_closed_total`;
    lines.push(
      `# HELP ${closedName} Live-stream connections closed on /api/stream by connections mode.`,
      `# TYPE ${closedName} counter`,
    );
    for (const mode of STREAM_MODES) {
      lines.push(`${closedName}{mode="${mode}"} ${this.state.closed[mode]}`);
    }

    return `${lines.join('\n')}\n`;
  }
}

// Plain state object on globalThis: Next.js compiles instrumentation.ts and each route handler into separate server
// bundles, so sharing a plain data container guarantees all chunks read and update the same counters.
const store = globalThis as { __stratumWebMetrics?: WebMetricsState };

export function webMetrics(): WebMetrics {
  if (!store.__stratumWebMetrics) {
    store.__stratumWebMetrics = createState();
  }
  return new WebMetrics(store.__stratumWebMetrics);
}

/** Tests: reset the process-wide metrics state to zero. */
export function resetWebMetricsForTests(): void {
  delete store.__stratumWebMetrics;
}
