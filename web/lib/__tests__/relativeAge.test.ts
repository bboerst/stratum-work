import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QUIET_FEED_MS,
  ageCellState,
  effectiveClockNow,
  formatUpdatedAge,
  formatUpdatedTitle,
  isQuietFeed,
  latestTimestampMs,
} from "../relativeAge";
import { createSharedClock } from "../useNow";
import PoolTable from "@/components/redesign/home/PoolTable";
import type { SortedRow } from "@/types/tableTypes";

const mockLiveNow = vi.hoisted(() => ({ value: null as number | null }));
vi.mock("@/lib/useNow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../useNow")>();
  return {
    ...actual,
    useNow: (intervalMs?: number, enabled = true) =>
      mockLiveNow.value !== null && enabled ? mockLiveNow.value : actual.useNow(intervalMs, enabled),
  };
});

// Synthetic feeds and pools only (public repository).
const tsHex = (ms: number) => (BigInt(ms) * BigInt(1_000_000)).toString(16);
const mkRow = (pool_name: string, ms: number, overrides: Partial<SortedRow> = {}): SortedRow =>
  ({
    pool_name,
    height: 900_000,
    coinbaseOutputValue: 312_500_000 + 2_000_000,
    coinbaseScriptASCII: "",
    timestamp: tsHex(ms),
    merkle_branches: ["aa"],
    ...overrides,
  }) as SortedRow;

describe("formatUpdatedAge", () => {
  const now = 1_800_000_000_000;

  it("formats sub-second, seconds, minutes, hours, and days compactly", () => {
    expect(formatUpdatedAge(now, now)).toBe("now");
    expect(formatUpdatedAge(now - 999, now)).toBe("now");
    expect(formatUpdatedAge(now + 5_000, now)).toBe("now"); // clock skew clamped to 0
    expect(formatUpdatedAge(now - 1_000, now)).toBe("1s");
    expect(formatUpdatedAge(now - 3_400, now)).toBe("3s");
    expect(formatUpdatedAge(now - 42_000, now)).toBe("42s");
    expect(formatUpdatedAge(now - 59_999, now)).toBe("59s");
    expect(formatUpdatedAge(now - 60_000, now)).toBe("1m");
    expect(formatUpdatedAge(now - 125_000, now)).toBe("2m");
    expect(formatUpdatedAge(now - 3_599_000, now)).toBe("59m");
    expect(formatUpdatedAge(now - 3_600_000, now)).toBe("1h");
    expect(formatUpdatedAge(now - 86_399_000, now)).toBe("23h");
    expect(formatUpdatedAge(now - 86_400_000, now)).toBe("1d");
    expect(formatUpdatedAge(now - 3 * 86_400_000, now)).toBe("3d");
  });

  it("returns an en-dash when timestamp or clock is missing or invalid", () => {
    expect(formatUpdatedAge(null, now)).toBe("–");
    expect(formatUpdatedAge(undefined, now)).toBe("–");
    expect(formatUpdatedAge(0, now)).toBe("–");
    expect(formatUpdatedAge(-100, now)).toBe("–");
    expect(formatUpdatedAge(NaN, now)).toBe("–");
    expect(formatUpdatedAge(now - 1000, null)).toBe("–");
  });
});

describe("isQuietFeed and formatUpdatedTitle", () => {
  const now = 1_800_000_000_000;

  it("flags feeds at or beyond the 3-minute quiet threshold (above healthy slow-pool gaps)", () => {
    expect(QUIET_FEED_MS).toBe(180_000);
    expect(isQuietFeed(now - 120_000, now)).toBe(false);
    expect(isQuietFeed(now - 150_000, now)).toBe(false);
    expect(isQuietFeed(now - (QUIET_FEED_MS - 1), now)).toBe(false);
    expect(isQuietFeed(now - QUIET_FEED_MS, now)).toBe(true);
    expect(isQuietFeed(now - 5 * 60_000, now)).toBe(true);
    expect(isQuietFeed(now - 30_000, now, 20_000)).toBe(true);
    expect(isQuietFeed(0, now)).toBe(false);
    expect(isQuietFeed(now - 5 * 60_000, null)).toBe(false);
  });

  it("produces accessible titles for fresh, quiet, paused, and empty states", () => {
    expect(formatUpdatedTitle(now - 500, now)).toBe("Updated just now");
    expect(formatUpdatedTitle(now - 14_000, now)).toBe("Updated 14s ago");
    expect(formatUpdatedTitle(now - 120_000, now)).toBe("Updated 2m ago");
    expect(formatUpdatedTitle(now - 180_000, now)).toBe("Updated 3m ago (quiet)");
    expect(formatUpdatedTitle(now - 14_000, now, { paused: true })).toBe("Paused · updated 14s ago");
    expect(formatUpdatedTitle(now - 180_000, now, { paused: true })).toBe("Paused · updated 3m ago (quiet)");
    expect(formatUpdatedTitle(0, now)).toBe("No template received yet");
    expect(formatUpdatedTitle(0, now, { paused: true })).toBe("Paused · no template received yet");
  });
});

describe("pause freezing and ageCellState", () => {
  const base = 1_800_000_000_000;

  it("freezes effective clock at pausedAt while paused", () => {
    expect(effectiveClockNow(base + 300_000, null)).toBe(base + 300_000);
    expect(effectiveClockNow(base + 300_000, base + 10_000)).toBe(base + 10_000);
    expect(effectiveClockNow(null, base + 10_000)).toBe(base + 10_000);
  });

  it("does not drift or turn quiet while paused even as wall time advances", () => {
    const state = ageCellState({
      latest: base,
      oldest: base,
      feedCount: 1,
      liveNow: base + 10 * 60_000,
      pausedAt: base + 12_000,
    });
    expect(state.text).toBe("12s");
    expect(state.paused).toBe(true);
    expect(state.quiet).toBe(false);
    expect(state.partialQuiet).toBe(false);
    expect(state.title).toBe("Paused · updated 12s ago");
  });

  it("flags all-quiet rows and partially-quiet multi-feed rows distinctly", () => {
    const allQuiet = ageCellState({
      latest: base - 180_000,
      oldest: base - 240_000,
      feedCount: 2,
      liveNow: base,
      pausedAt: null,
    });
    expect(allQuiet.text).toBe("3m");
    expect(allQuiet.quiet).toBe(true);
    expect(allQuiet.partialQuiet).toBe(false);
    expect(allQuiet.title).toBe("Updated 3m ago (quiet)");

    const partial = ageCellState({
      latest: base - 5_000,
      oldest: base - 240_000,
      feedCount: 2,
      liveNow: base,
      pausedAt: null,
    });
    expect(partial.text).toBe("5s");
    expect(partial.quiet).toBe(false);
    expect(partial.partialQuiet).toBe(true);
    expect(partial.title).toBe("Updated 5s ago · oldest feed 4m ago (quiet)");
  });

  it("computes latestTimestampMs ignoring invalid values", () => {
    expect(latestTimestampMs([null, undefined, 0, -5, NaN])).toBeNull();
    expect(latestTimestampMs([null, 1000, 5000, 3000])).toBe(5000);
  });
});

describe("createSharedClock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares a single interval across all subscribers and clears it when all unsubscribe", () => {
    vi.useFakeTimers();
    let fakeNow = 1_800_000_000_000;
    const clock = createSharedClock(1000, () => fakeNow);

    expect(clock.getServerSnapshot()).toBeNull();
    expect(clock.isRunning).toBe(false);
    expect(clock.subscriberCount).toBe(0);

    const a = vi.fn();
    const b = vi.fn();
    const unsubA = clock.subscribe(a);
    const unsubB = clock.subscribe(b);

    expect(clock.isRunning).toBe(true);
    expect(clock.subscriberCount).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    fakeNow += 1000;
    vi.advanceTimersByTime(1000);
    expect(clock.getSnapshot()).toBe(1_800_000_001_000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    unsubA();
    expect(clock.isRunning).toBe(true);
    expect(clock.subscriberCount).toBe(1);

    fakeNow += 1000;
    vi.advanceTimersByTime(1000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);

    unsubB();
    expect(clock.isRunning).toBe(false);
    expect(clock.subscriberCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Re-subscribing after idle immediately refreshes the snapshot before the next tick.
    fakeNow += 30_000;
    const c = vi.fn();
    const unsubC = clock.subscribe(c);
    expect(clock.getSnapshot()).toBe(1_800_000_032_000);
    expect(clock.isRunning).toBe(true);
    unsubC();
  });
});

describe("PoolTable updated column rendering", () => {
  const now = 1_800_000_000_000;

  afterEach(() => {
    mockLiveNow.value = null;
  });

  it("renders live relative ages, quiet rows, and partial-quiet indicators without a pause button", () => {
    mockLiveNow.value = now;
    const byFeed = new Map([
      ["FeedFresh", { feed: "FeedFresh", pool: "PoolFresh", blocks: 200, paid_fraction: 1 }],
      ["FeedQuiet", { feed: "FeedQuiet", pool: "PoolQuiet", blocks: 150, paid_fraction: 1 }],
      ["FeedMixA", { feed: "FeedMixA", pool: "PoolMix", blocks: 100, paid_fraction: 1 }],
      ["FeedMixB", { feed: "FeedMixB", pool: "PoolMix", blocks: 100, paid_fraction: 1 }],
    ]);
    const rows: SortedRow[] = [
      // Latency-adjusted `timestamp` is 2s earlier, but unadjusted `raw_timestamp` drives the updated age.
      mkRow("FeedFresh", now - 17_000, { raw_timestamp: tsHex(now - 15_000) }),
      mkRow("FeedQuiet", now - 180_000),
      mkRow("FeedMixA", now - 5_000),
      mkRow("FeedMixB", now - 240_000),
    ];

    const html = renderToStaticMarkup(
      React.createElement(PoolTable, {
        rows,
        height: 900_000,
        loading: false,
        shares: { blocks: 2016, from_height: 897_985, to_height: 900_000, not_collected: 0, unidentified: 0, feeds: [] },
        byFeed,
        changes: [],
      }),
    );

    expect(html).toContain(">updated<");
    expect(html).not.toContain(">paused<");
    expect(html).not.toContain("Freeze table updates");
    expect(html).not.toContain("Resume table updates");
    expect(html).not.toContain("aria-pressed");
    expect(html).toContain('aria-label="Updated 15s ago"');
    expect(html).toContain(">15s<");
    expect(html).toContain('aria-label="Updated 3m ago (quiet)"');
    expect(html).toContain(">3m<");
    expect(html).toContain('aria-label="Updated 5s ago · oldest feed 4m ago (quiet)"');
    expect(html).toContain(">5s<");
  });
});
