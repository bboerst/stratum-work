"use client";

import { useSyncExternalStore } from "react";

/**
 * Shared low-overhead clock (#324): one interval per cadence across all mounted subscribers, started on the first
 * subscriber and cleared when the last unsubscribes. Components that don't need ticks (e.g. paused rows) pass
 * `enabled = false` and do not subscribe at all.
 */

export interface SharedClock {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  getServerSnapshot: () => null;
  readonly subscriberCount: number;
  readonly isRunning: boolean;
}

export function createSharedClock(intervalMs = 1000, nowFn: () => number = () => Date.now()): SharedClock {
  const listeners = new Set<() => void>();
  let current = nowFn();
  let timer: ReturnType<typeof setInterval> | null = null;

  const subscribe = (listener: () => void) => {
    if (listeners.size === 0) {
      current = nowFn();
      timer = setInterval(() => {
        current = nowFn();
        for (const l of listeners) l();
      }, intervalMs);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
  };

  const getSnapshot = () => current;
  const getServerSnapshot = () => null;

  return {
    subscribe,
    getSnapshot,
    getServerSnapshot,
    get subscriberCount() { return listeners.size; },
    get isRunning() { return timer !== null; },
  };
}

const clocks = new Map<number, SharedClock>();

function getSharedClock(intervalMs: number): SharedClock {
  let c = clocks.get(intervalMs);
  if (!c) {
    c = createSharedClock(intervalMs);
    clocks.set(intervalMs, c);
  }
  return c;
}

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = () => null;

/**
 * Current wall-clock time in ms, ticking at `intervalMs` via a single shared interval.
 * Returns `null` during SSR or when `enabled` is false.
 */
export function useNow(intervalMs = 1000, enabled = true): number | null {
  const clock = enabled ? getSharedClock(intervalMs) : null;
  return useSyncExternalStore(
    clock ? clock.subscribe : NOOP_SUBSCRIBE,
    clock ? clock.getSnapshot : NULL_SNAPSHOT,
    NULL_SNAPSHOT,
  );
}
