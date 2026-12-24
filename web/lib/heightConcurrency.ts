/**
 * Per-process concurrency limit for routes that load and decode a full height's templates into memory
 * (/api/analysis-data, uncached /api/mining-notify, and uncached /api/forks?parent=<hash> & /llms/forks/<height>
 * drill-ins; #366).
 *
 * A single largest height (~7,400 templates) holds ~80–110 MB of transient heap while decoded and serialized in
 * /api/analysis-data (measured in #363/#366: 5 concurrent requests reached ~200 MB above baseline, on top of the
 * 64 MB past-height LRU cache). Capping concurrent loads to HEIGHT_CONCURRENCY_LIMIT (default 2) bounds peak
 * transient heap while keeping normal browsing snappy.
 *
 * Requests above the active limit wait in a bounded FIFO queue (HEIGHT_CONCURRENCY_QUEUE_MAX, default 16):
 * - Disconnected clients (`AbortSignal`) are removed from the queue immediately without taking a slot or starting
 *   a database read.
 * - If the queue is full, excess requests fail fast with 503 Service Unavailable and Retry-After (the browser's
 *   fetchWithRetry retries 503 and honors Retry-After).
 * - Slots are transferred directly from releasing callers to the next live waiter (preventing barging and keeping
 *   active <= limit under any microtask interleaving) and always released in `finally`, even on throw or abort.
 * - State lives on globalThis so every Next.js route bundle in the process shares one limiter.
 * - Set HEIGHT_CONCURRENCY_LIMIT=0 to disable the limit.
 */
import { NextResponse } from 'next/server';

export const DEFAULT_HEIGHT_CONCURRENCY_LIMIT = 2;
export const DEFAULT_HEIGHT_CONCURRENCY_QUEUE_MAX = 16;
export const CONCURRENCY_RETRY_AFTER_S = 5;
const BUSY_LOG_INTERVAL_MS = 10_000;

export interface HeightConcurrencyConfig {
  /** Max concurrent heavy per-height template loads/decodes in this process. */
  limit: number;
  /** Max requests queued waiting for a slot before excess callers receive 503. */
  maxQueue: number;
}

/**
 * Configuration from the environment, or null when explicitly disabled (`HEIGHT_CONCURRENCY_LIMIT=0`).
 * Read per call so tests can stub environment variables without reloading modules.
 */
export function heightConcurrencyConfig(
  env: Record<string, string | undefined> = process.env,
): HeightConcurrencyConfig | null {
  const rawLimit = env.HEIGHT_CONCURRENCY_LIMIT?.trim();
  let limit = DEFAULT_HEIGHT_CONCURRENCY_LIMIT;
  if (rawLimit !== undefined && rawLimit !== '') {
    const parsed = Number(rawLimit);
    if (parsed === 0) return null;
    if (Number.isFinite(parsed) && parsed >= 1) limit = Math.floor(parsed);
  }

  const rawQueue = env.HEIGHT_CONCURRENCY_QUEUE_MAX?.trim();
  let maxQueue = DEFAULT_HEIGHT_CONCURRENCY_QUEUE_MAX;
  if (rawQueue !== undefined && rawQueue !== '') {
    const parsed = Number(rawQueue);
    if (Number.isFinite(parsed) && parsed >= 0) maxQueue = Math.floor(parsed);
  }

  return { limit, maxQueue };
}

export class HeightConcurrencyBusyError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds = CONCURRENCY_RETRY_AFTER_S) {
    super(`Server busy loading block templates; try again in ${retryAfterSeconds} s.`);
    this.name = 'HeightConcurrencyBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class HeightConcurrencyAbortedError extends Error {
  constructor() {
    super('Request aborted while waiting for a height concurrency slot.');
    this.name = 'HeightConcurrencyAbortedError';
  }
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  cleanup: () => void;
}

export class HeightConcurrencyLimiter {
  private active = 0;
  private queue: Waiter[] = [];

  constructor(private readonly config: HeightConcurrencyConfig) {}

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  private makeReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        next.cleanup();
        if (next.signal?.aborted) {
          next.reject(new HeightConcurrencyAbortedError());
          continue;
        }
        // Transfer the active slot directly to the next FIFO waiter so a newly arriving caller cannot barge ahead
        // and active never exceeds config.limit.
        next.resolve(this.makeReleaser());
        return;
      }
      this.active -= 1;
    };
  }

  /**
   * Acquire a concurrency slot, waiting in FIFO order if all slots are busy.
   * Rejects immediately with HeightConcurrencyAbortedError if `signal` is (or becomes) aborted while queued,
   * or HeightConcurrencyBusyError if the queue is already at `maxQueue`.
   */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new HeightConcurrencyAbortedError());
    }
    if (this.active < this.config.limit) {
      this.active += 1;
      return Promise.resolve(this.makeReleaser());
    }
    if (this.queue.length >= this.config.maxQueue) {
      return Promise.reject(new HeightConcurrencyBusyError(CONCURRENCY_RETRY_AFTER_S));
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        waiter.cleanup();
        reject(new HeightConcurrencyAbortedError());
      };
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        cleanup: () => {
          if (signal) signal.removeEventListener('abort', onAbort);
        },
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  /** Run `fn` while holding a slot; always releases the slot on return, throw, or late abort. */
  async run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      if (signal?.aborted) throw new HeightConcurrencyAbortedError();
      return await fn();
    } finally {
      release();
    }
  }
}

// On globalThis: Next.js bundles each route separately, each with its own copy of this module, and one limiter per
// process is the point. Tests call resetHeightConcurrencyForTests() to start clean.
const store = globalThis as {
  __heightConcurrency?: { key: string; limiter: HeightConcurrencyLimiter };
  __heightConcurrencyBusyLoggedAt?: number;
};

function limiterFor(config: HeightConcurrencyConfig): HeightConcurrencyLimiter {
  const key = `${config.limit}/${config.maxQueue}`;
  if (store.__heightConcurrency?.key !== key) {
    store.__heightConcurrency = { key, limiter: new HeightConcurrencyLimiter(config) };
  }
  return store.__heightConcurrency.limiter;
}

/** Tests: reset the process-wide concurrency limiter and log throttle state. */
export function resetHeightConcurrencyForTests(): void {
  delete store.__heightConcurrency;
  delete store.__heightConcurrencyBusyLoggedAt;
}

/**
 * Match busy/aborted errors by `instanceof` or `Error.name` so separate Next.js route bundles sharing one
 * globalThis limiter never mismatch constructors across chunks.
 */
function isBusyError(error: unknown): error is Error & { retryAfterSeconds?: unknown } {
  return error instanceof HeightConcurrencyBusyError
    || (error instanceof Error && error.name === 'HeightConcurrencyBusyError');
}

function isAbortedError(error: unknown): error is Error {
  return error instanceof HeightConcurrencyAbortedError
    || (error instanceof Error && error.name === 'HeightConcurrencyAbortedError');
}

/**
 * Run a heavy per-height route handler under the process-wide concurrency limit.
 * - When disabled (`HEIGHT_CONCURRENCY_LIMIT=0`), runs `fn` directly (still honoring an already-aborted signal).
 * - When the queue is full, logs a throttled warning and returns 503 with Retry-After and Cache-Control: no-store
 *   (or calls `options.onBusy` for non-JSON routes such as text/plain `/llms/forks/<height>`).
 * - When the client aborts while queued, returns 499 (Client Closed Request) without starting the read.
 * - Errors thrown by `fn` release the slot and propagate to the caller.
 */
export async function withHeightConcurrency<T extends Response = NextResponse>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  options?: { onBusy?: (retryAfterSeconds: number) => T },
): Promise<T | NextResponse> {
  const config = heightConcurrencyConfig();
  if (!config) {
    if (signal?.aborted) return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    return await fn();
  }
  const limiter = limiterFor(config);
  try {
    return await limiter.run(fn, signal);
  } catch (error) {
    if (isBusyError(error)) {
      const retryAfter = typeof error.retryAfterSeconds === 'number' && Number.isFinite(error.retryAfterSeconds)
        ? error.retryAfterSeconds
        : CONCURRENCY_RETRY_AFTER_S;
      const now = Date.now();
      if (!store.__heightConcurrencyBusyLoggedAt || now - store.__heightConcurrencyBusyLoggedAt >= BUSY_LOG_INTERVAL_MS) {
        store.__heightConcurrencyBusyLoggedAt = now;
        console.warn(
          `[height-concurrency] busy (${config.limit} active, ${config.maxQueue} queued): returning 503`,
        );
      }
      if (options?.onBusy) return options.onBusy(retryAfter);
      return NextResponse.json(
        { error: error.message, retry_after_s: retryAfter },
        {
          status: 503,
          headers: {
            'Retry-After': String(retryAfter),
            'Cache-Control': 'no-store',
          },
        },
      );
    }
    if (isAbortedError(error)) {
      return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    }
    throw error;
  }
}
