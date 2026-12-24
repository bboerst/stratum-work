import { describe, expect, it, vi } from 'vitest';
import { BACKFILL_DELAYS_MS, BACKFILL_MIN_INTERVAL_MS, GapBackfill } from '../gapBackfill';

/** A fake clock and timers, and a buffer whose gaps the test sets. */
function harness() {
  let now = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const state = { gapVersion: 0, pending: 0, canRun: true, readsAt: [] as number[], onRead: () => {} };
  const bf = new GapBackfill({
    read: async () => { state.readsAt.push(now); state.onRead(); },
    pending: () => state.pending,
    gapVersion: () => state.gapVersion,
    canRun: () => state.canRun,
    now: () => now,
    random: () => 0,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
    clearTimer: t => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1); },
  });
  /** Advances the clock to `to`, firing due timers in order. */
  const advance = async (to: number) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > to) break;
      timers.shift();
      now = next.at;
      next.fn();
      await vi.waitFor(() => Promise.resolve());
    }
    now = to;
  };
  const gap = () => { state.gapVersion++; state.pending++; bf.notify(); };
  return { bf, state, advance, gap, timers, at: (t: number) => { now = t; } };
}

describe('GapBackfill', () => {
  it('reads 8 s after the first gap, and new gaps do not push the read back', async () => {
    const h = harness();
    h.gap();
    for (let t = 2_000; t <= 30_000; t += 2_000) {
      await h.advance(t);
      h.gap(); // a pool's first live template every 2 s, as at page load
    }
    expect(h.state.readsAt[0]).toBe(BACKFILL_DELAYS_MS[0]);
  });

  it('stops when the gaps are filled', async () => {
    const h = harness();
    h.state.onRead = () => { h.state.pending = 0; };
    h.gap();
    await h.advance(120_000);
    expect(h.state.readsAt).toEqual([BACKFILL_DELAYS_MS[0]]);
  });

  it('tries at 8, 20 and 45 s while gaps remain, then waits for a new gap', async () => {
    const h = harness();
    h.gap();
    await h.advance(200_000);
    expect(h.state.readsAt).toEqual(BACKFILL_DELAYS_MS);
    h.gap(); // a new gap starts over
    await h.advance(300_000);
    expect(h.state.readsAt).toEqual([...BACKFILL_DELAYS_MS, 200_000 + BACKFILL_DELAYS_MS[0], 200_000 + BACKFILL_DELAYS_MS[1], 200_000 + BACKFILL_DELAYS_MS[2]]);
  });

  it('repeated separate gaps cost at most one read per minimum interval', async () => {
    const h = harness();
    h.state.onRead = () => { h.state.pending = 0; };
    for (let t = 0; t <= 120_000; t += 1_000) {
      await h.advance(t);
      h.gap();
    }
    const gaps = h.state.readsAt.slice(1).map((t, i) => t - h.state.readsAt[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(BACKFILL_MIN_INTERVAL_MS);
    expect(h.state.readsAt).toEqual([8_000, 38_000, 68_000, 98_000]);
  });

  it('does not arm a timer when notify sees no pending fillable gaps', async () => {
    const h = harness();
    h.state.gapVersion = 1;
    h.state.pending = 0;
    h.bf.notify();
    expect(h.timers).toHaveLength(0);
    await h.advance(60_000);
    expect(h.state.readsAt).toEqual([]);
  });

  it('does not arm a duplicate read when notify fires while a read is in flight', async () => {
    let now = 0;
    const timers: { at: number; fn: () => void }[] = [];
    const state = { gapVersion: 0, pending: 0, readsAt: [] as number[] };
    let resolveRead: (() => void) | null = null;
    const bf = new GapBackfill({
      read: () => new Promise<void>(resolve => {
        state.readsAt.push(now);
        resolveRead = resolve;
      }),
      pending: () => state.pending,
      gapVersion: () => state.gapVersion,
      canRun: () => true,
      now: () => now,
      random: () => 0,
      setTimer: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
      clearTimer: t => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1); },
    });

    // Gap 1 arms the first read at 8 s.
    state.gapVersion = 1;
    state.pending = 1;
    bf.notify();
    expect(timers).toHaveLength(1);
    const first = timers.shift()!;
    now = first.at;
    first.fn();
    expect(state.readsAt).toEqual([BACKFILL_DELAYS_MS[0]]);

    // While read 1 is still in flight, another gap bumps gapVersion and calls notify().
    now += 200;
    state.gapVersion = 2;
    state.pending = 2;
    bf.notify();
    expect(timers).toHaveLength(0); // never arms a second timer while running

    // When read 1 resolves and fills both gaps, no follow-up timer is armed.
    state.pending = 0;
    resolveRead!();
    await Promise.resolve();
    await Promise.resolve();
    expect(timers).toHaveLength(0);

    // If a gap arrives in flight and remains pending after read resolves, the follow-up respects min interval.
    now = 60_000;
    state.gapVersion = 3;
    state.pending = 1;
    bf.notify();
    const second = timers.shift()!;
    now = second.at;
    second.fn();
    now += 200;
    state.gapVersion = 4;
    state.pending = 1;
    bf.notify();
    expect(timers).toHaveLength(0);
    resolveRead!();
    await Promise.resolve();
    await Promise.resolve();
    expect(timers).toHaveLength(1);
    expect(timers[0].at).toBe(second.at + BACKFILL_MIN_INTERVAL_MS);
  });

  it('does not read while paused or hidden, and starts over on the next gap after resuming', async () => {
    const h = harness();
    h.state.canRun = false;
    h.gap();
    await h.advance(60_000);
    expect(h.state.readsAt).toEqual([]);
    h.state.canRun = true;
    h.state.onRead = () => { h.state.pending = 0; };
    h.gap(); // the next gap after resuming
    await h.advance(120_000);
    expect(h.state.readsAt).toEqual([60_000 + BACKFILL_DELAYS_MS[0]]);
  });

  it('does nothing after dispose', async () => {
    const h = harness();
    h.gap();
    h.bf.dispose();
    await h.advance(60_000);
    expect(h.state.readsAt).toEqual([]);
  });
});
