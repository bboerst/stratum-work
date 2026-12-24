/**
 * Realtime pre-fill (#130): which recent templates to send a browser when it opens a realtime view, so the table,
 * timing chart and Sankey are populated before the first stream message. Pure functions, unit-tested in
 * lib/__tests__/prefill.test.ts; the route is app/api/realtime-prefill/route.ts.
 */
import { fetchWithRetry } from './fetchRetry';
import { timestampMicros } from './templateBuffer';
import type { StratumV1Data } from './types';
import type { PrefillConnections } from './connectionRows';

/** The widest window the timing chart offers (its time-window control stops at 300 s). */
export const PREFILL_WINDOW_MS = 300_000;

export interface PrefillTemplate {
  pool_name?: string | null;
  /** First seen: over this row and its copies on other connections (shown). */
  timestamp: string;
  /** This row's own receive time (its connection's order); falls back to timestamp. */
  received_timestamp?: string;
}

/**
 * Heights to read: every height the browser's template buffer keeps (the one being mined, tip + 1, and the two before
 * it; DEFAULT_TEMPLATE_BUFFER_LIMITS), newest first. A pool can still send work for an older height after a block (a
 * slow pool, a race), and the buffer treats a read as having every row of a connection between its first and last: a
 * height left out would be a hole it can't see.
 */
export function prefillHeights(tip: { height: number }): number[] {
  return [tip.height + 1, tip.height, tip.height - 1];
}

/**
 * From the templates at those heights, keep what the visuals use:
 *  - everything received in the last `windowMs` (the timing chart), and
 *  - each pool's latest template before that (the table and Sankey show each pool's latest; the chart needs it as
 *    the start of the bar crossing its left edge).
 * Blacklisted pools are dropped, exactly as the stream route and /api/mining-notify do.
 * The window is cut by each row's own receive time, so each connection's rows stay a contiguous stretch of what it
 * received (first-seen time can be earlier on another connection, out of this connection's order).
 * Output is oldest first.
 */
export function selectPrefillTemplates<T extends PrefillTemplate>(
  records: T[],
  { nowMs, windowMs = PREFILL_WINDOW_MS, isBlacklisted }: {
    nowMs: number;
    windowMs?: number;
    isBlacklisted: (poolName: string | null | undefined) => boolean;
  },
): T[] {
  const cutoffUs = BigInt(Math.floor(nowMs - windowMs)) * BigInt(1000);
  const withTime: { rec: T; us: bigint }[] = [];
  for (const rec of records) {
    if (!rec.pool_name || isBlacklisted(rec.pool_name)) continue;
    const us = timestampMicros(rec.received_timestamp ?? rec.timestamp);
    if (us === null) continue;
    withTime.push({ rec, us });
  }
  withTime.sort((a, b) => (a.us < b.us ? -1 : a.us > b.us ? 1 : 0));

  const lastBefore = new Map<string, { rec: T; us: bigint }>();
  const inWindow: { rec: T; us: bigint }[] = [];
  for (const item of withTime) {
    if (item.us >= cutoffUs) inWindow.push(item);
    else lastBefore.set(item.rec.pool_name!, item);
  }
  return [...lastBefore.values(), ...inWindow]
    .sort((a, b) => (a.us < b.us ? -1 : a.us > b.us ? 1 : 0))
    .map(item => item.rec);
}

export const PREFILL_ENDPOINT = '/api/realtime-prefill';

export interface PrefillResult {
  status: 'loaded' | 'disabled';
  /** Templates added to the buffer (after de-duplication against anything the stream already delivered). */
  count: number;
}

/** What the browser needs from TemplateBuffer, so this can be tested without the class. */
export interface PrefillTarget {
  setTip(height: number | null | undefined): unknown;
  add(templates: StratumV1Data[]): number;
}

/**
 * Browser side: seed the shared template buffer from /api/realtime-prefill. With historical data disabled, nothing
 * is requested and the visuals fill from the stream only, as before #130. Transient failures (a rate-limited 429
 * during the page-load burst, 502–504, a dropped connection) are retried (lib/fetchRetry.ts); throws on a failed request.
 */
export async function prefillTemplateBuffer(
  buffer: PrefillTarget,
  { historicalDataEnabled, fetchFn = (input, init) => fetchWithRetry(String(input), init), onConnections }: {
    historicalDataEnabled: boolean;
    fetchFn?: typeof fetch;
    /** Asks for the per-connection state too (`?connections=all`, #321) and gets it here; the buffer never does. */
    onConnections?: (body: PrefillConnections) => void;
  },
): Promise<PrefillResult> {
  if (!historicalDataEnabled) return { status: 'disabled', count: 0 };

  const response = await fetchFn(onConnections ? `${PREFILL_ENDPOINT}?connections=all` : PREFILL_ENDPOINT, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Pre-fill request failed: ${response.status}`);
  const body = await response.json() as { enabled?: boolean; tip?: { height: number } | null; templates?: StratumV1Data[] }
    & PrefillConnections;
  if (body.enabled === false) return { status: 'disabled', count: 0 };
  onConnections?.({ connections: body.connections, letters: body.letters });

  buffer.setTip(body.tip?.height);
  const count = buffer.add(Array.isArray(body.templates) ? body.templates : []);
  return { status: 'loaded', count };
}

export type PrefillOutcome = PrefillResult | { status: 'error'; count: number };

export interface PrefillCoordinatorDeps {
  /** Fetches `/api/realtime-prefill` (with `?connections=all` when `includeConnections` is true) and publishes. */
  fetchPrefill: (includeConnections: boolean) => Promise<PrefillResult>;
  onInitialResult: (result: PrefillOutcome) => void;
  onConnectionsReady: (ready: boolean) => void;
  onConnectionsClear: () => void;
  onDivergenceClear: () => void;
  onBackfillNotify: () => void;
  onError?: (kind: 'initial' | 'connections', error: unknown) => void;
}

/**
 * Coordinates the initial history pre-fill and the "Connections: All" pre-fill (#358) while maintaining the `#362`
 * `"prefill"` and `"connections-prefill"` readiness gates.
 *
 * When `allConnections` is already on at load (restored from localStorage), the initial pre-fill fetches
 * `?connections=all` in a single request instead of firing `/api/realtime-prefill` and
 * `/api/realtime-prefill?connections=all` in parallel. Subsequent `false -> true` toggles fetch `?connections=all`
 * once; `true -> false` toggles clear the rows with zero fetches.
 */
export class PrefillCoordinator {
  private historical: boolean | null = null;
  private allConnections: boolean;
  private initialStarted = false;
  private initialOwnedConnections = false;
  private initialRunId = 0;
  private connectionsRunId = 0;
  private disposed = false;

  constructor(initialAllConnections: boolean, private readonly d: PrefillCoordinatorDeps) {
    this.allConnections = initialAllConnections;
  }

  setHistorical(enabled: boolean): void {
    if (this.disposed) return;
    this.historical = enabled;
    if (!enabled) {
      this.d.onConnectionsReady(true);
      return;
    }
    if (this.initialStarted) return;
    this.initialStarted = true;
    const includeConnections = this.allConnections;
    this.initialOwnedConnections = includeConnections;
    if (includeConnections) {
      this.d.onDivergenceClear();
      this.d.onConnectionsReady(false);
    }
    const runId = ++this.initialRunId;
    this.d.fetchPrefill(includeConnections)
      .then(result => {
        if (this.disposed || this.initialRunId !== runId) return;
        this.d.onInitialResult(result);
        this.d.onBackfillNotify();
      })
      .catch(error => {
        this.d.onError?.('initial', error);
        if (!this.disposed && this.initialRunId === runId) {
          this.d.onInitialResult({ status: 'error', count: 0 });
        }
      })
      .finally(() => {
        if (!this.disposed && this.initialRunId === runId && includeConnections && this.initialOwnedConnections) {
          this.d.onConnectionsReady(true);
        }
      });
  }

  setAllConnections(on: boolean): void {
    if (this.disposed) return;
    const changed = this.allConnections !== on;
    this.allConnections = on;
    if (!on) {
      this.initialOwnedConnections = false;
      this.connectionsRunId++;
      this.d.onConnectionsClear();
      this.d.onConnectionsReady(true);
      return;
    }
    this.d.onDivergenceClear();
    if (this.historical === null) {
      this.d.onConnectionsReady(false);
      return;
    }
    if (!this.historical) {
      this.d.onConnectionsReady(true);
      return;
    }
    // Initial pre-fill already requested `?connections=all` for this on-state and owns the readiness gate.
    if (this.initialOwnedConnections) return;
    if (!changed && this.connectionsRunId > 0) return;
    this.d.onConnectionsReady(false);
    const runId = ++this.connectionsRunId;
    this.d.fetchPrefill(true)
      .catch(error => {
        this.d.onError?.('connections', error);
      })
      .finally(() => {
        if (!this.disposed && this.connectionsRunId === runId) {
          this.d.onConnectionsReady(true);
        }
      });
  }

  dispose(): void {
    this.disposed = true;
    this.initialRunId++;
    this.connectionsRunId++;
  }
}
