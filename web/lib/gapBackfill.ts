/**
 * Filling in gaps from history (TemplateBuffer.gapBefore): after a real gap (a cold-server pre-fill/stream seam,
 * a pause, or a reconnect whose replay did not overlap) the page reads history again, and a read that has both sides
 * of a gap proves nothing was missed there and adds whatever was. Pure TypeScript with injectable timers, unit-tested
 * in lib/__tests__/gapBackfill.test.ts.
 *
 * Timing (measured on dev 2026-11-25): a template was in a history read at most 7 s after it arrived on the stream (the
 * database is about a second behind; the pre-fill response is shared for 5 s). So the first read comes 8 s after the
 * first gap, then retries at 20 s and 45 s while that gap remains unfilled. A pending read is never pushed back by new
 * gaps, reads triggered by separate new gaps are spaced at least BACKFILL_MIN_INTERVAL_MS apart (batching staggered
 * cold-start seam gaps instead of re-reading every few seconds, #358), and gaps arriving while a read is in flight
 * wait for it to settle instead of arming a duplicate timer. The shared response bounds the database to one query per
 * 5 s however many viewers read.
 */
export const BACKFILL_DELAYS_MS = [8_000, 20_000, 45_000];
export const BACKFILL_MIN_INTERVAL_MS = 30_000;
const JITTER_MS = 2_000;

export interface GapBackfillDeps {
  /** Reads history into the buffer (and publishes it). */
  read: () => Promise<void>;
  /** Gaps a read might still fill (recent ones). */
  pending: () => number;
  /** Bumped whenever a gap appears (TemplateBuffer.gapVersion). */
  gapVersion: () => number;
  /** False while paused or hidden: nothing is shown, and the next gap after resuming starts over. */
  canRun: () => boolean;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export class GapBackfill {
  private timer: unknown = null;
  private tries = 0;
  private seen = 0;
  private lastReadAt = -Infinity;
  private running = false;
  private gapDuringRead = false;
  private disposed = false;
  private readonly d: Required<GapBackfillDeps>;

  constructor(deps: GapBackfillDeps) {
    this.d = {
      now: () => Date.now(),
      random: Math.random,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: t => clearTimeout(t as ReturnType<typeof setTimeout>),
      ...deps,
    };
  }

  /** Call after the buffer changes: starts reading if a new fillable gap appeared and no read is pending. */
  notify(): void {
    const v = this.d.gapVersion();
    if (this.disposed || v === this.seen) return;
    this.seen = v;
    if (this.d.pending() === 0) return;
    if (this.running) {
      this.gapDuringRead = true;
      return;
    }
    if (this.timer !== null) return; // keep the pending read where it is
    this.tries = 0;
    this.arm(BACKFILL_DELAYS_MS[0], true);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.d.clearTimer(this.timer);
    this.timer = null;
  }

  private arm(delayMs: number, enforceMinInterval: boolean): void {
    const target = this.d.now() + delayMs + this.d.random() * JITTER_MS;
    const at = enforceMinInterval ? Math.max(target, this.lastReadAt + BACKFILL_MIN_INTERVAL_MS) : target;
    this.timer = this.d.setTimer(() => void this.run(), Math.max(0, at - this.d.now()));
  }

  private async run(): Promise<void> {
    this.timer = null;
    if (this.disposed) return;
    if (!this.d.canRun()) {
      this.seen = -1; // re-armed by the next notify after resuming
      return;
    }
    if (this.d.pending() === 0) return;
    this.tries++;
    this.lastReadAt = this.d.now();
    this.running = true;
    this.gapDuringRead = false;
    try {
      await this.d.read();
    } catch (error) {
      console.error('Error re-reading history to fill a gap', error);
    } finally {
      this.running = false;
    }
    if (this.disposed) return;
    // Gaps the read itself leaves (older than it covers) aren't filled by reading again: only newer ones re-arm.
    this.seen = this.d.gapVersion();
    const pending = this.d.pending();
    if (pending === 0) {
      this.gapDuringRead = false;
      return;
    }
    if (this.timer === null) {
      if (this.gapDuringRead) {
        this.gapDuringRead = false;
        this.tries = 0;
        this.arm(BACKFILL_DELAYS_MS[0], true);
      } else if (this.tries < BACKFILL_DELAYS_MS.length) {
        this.arm(BACKFILL_DELAYS_MS[this.tries] - BACKFILL_DELAYS_MS[this.tries - 1], false);
      }
    }
  }
}
