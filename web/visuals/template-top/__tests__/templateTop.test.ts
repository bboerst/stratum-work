/**
 * Pure selectors for /v/template-top: synthetic feeds only, verifying formatting, divergence ranking,
 * positive log-scale domains, height dip series with explicit undecoded gap spans, and 24 UTC hour bins.
 */
import { describe, expect, it } from "vitest";
import type { FeedPositionStats, FeedTemplateTopSummary, HeightDipPoint, NodeRefPositionSummary } from "@/lib/templateTop";
import {
  feedDipSummary,
  feedDivergenceShare,
  fmtPct,
  fmtRate,
  focusPosition,
  heightDipSeries,
  logTicks,
  positionLogDomain,
  sortFeeds,
  utcHourDipBins,
} from "../selectors";

const posStat = (over: Partial<FeedPositionStats> = {}): FeedPositionStats => ({
  verified: 10,
  coverage: 1,
  measured: 10,
  missing_fee: 0,
  p25: 10,
  p50: 12,
  p75: 15,
  compared: 10,
  below_ref: 0,
  above_ref: 0,
  dip_half: 0,
  ...over,
});

const mkFeed = (
  feed: string,
  sets: number,
  pos1_not_in_mempool = 0,
  p1: Partial<FeedPositionStats> = {},
  p3: Partial<FeedPositionStats> = {},
  p7: Partial<FeedPositionStats> = {},
  p15: Partial<FeedPositionStats> = {},
): FeedTemplateTopSummary => ({
  feed,
  heights_seen: 10,
  sets,
  pos1_not_in_mempool,
  positions: {
    1: posStat(p1),
    3: posStat(p3),
    7: posStat(p7),
    15: posStat(p15),
  },
});

describe("formatting & focus", () => {
  it("formats fee rates, percentages, and focus strings", () => {
    expect(fmtRate(null)).toBe("–");
    expect(fmtRate(0)).toBe("0");
    expect(fmtRate(0.456)).toBe("0.46");
    expect(fmtRate(4.26)).toBe("4.3");
    expect(fmtRate(128.4)).toBe("128");
    expect(fmtPct(null)).toBe("–");
    expect(fmtPct(0)).toBe("0%");
    expect(fmtPct(0.002)).toBe("<1%");
    expect(fmtPct(0.644)).toBe("64%");
    expect(focusPosition("all")).toBeNull();
    expect(focusPosition("15")).toBe(15);
  });
});

describe("divergence & sorting", () => {
  it("ranks higher divergence first while keeping tiny (<3 set) feeds after larger samples", () => {
    const calm = mkFeed("Feed Calm", 50, 0, { dip_half: 0, p50: 20 });
    const dippy = mkFeed("Feed Dippy", 40, 5, { dip_half: 10, p50: 4, coverage: 1 }, { coverage: 0.4 }, { coverage: 0.2 }, { coverage: 0.1 });
    const tiny = mkFeed("Feed Tiny", 2, 1, { dip_half: 2, p50: 1 });

    expect(feedDivergenceShare(dippy, 1)).toBeCloseTo(15 / 15, 5);
    expect(feedDipSummary(dippy, null).dips).toBe(10);

    expect(sortFeeds([calm, tiny, dippy], "divergence", null).map((f) => f.feed)).toEqual(["Feed Dippy", "Feed Calm", "Feed Tiny"]);
    expect(sortFeeds([calm, tiny, dippy], "sets", null).map((f) => f.feed)).toEqual(["Feed Calm", "Feed Dippy", "Feed Tiny"]);
    expect(sortFeeds([calm, tiny, dippy], "median", 1).map((f) => f.feed)).toEqual(["Feed Tiny", "Feed Dippy", "Feed Calm"]);
    expect(sortFeeds([calm, tiny, dippy], "coverage", null).map((f) => f.feed)).toEqual(["Feed Calm", "Feed Tiny", "Feed Dippy"]);
    expect(sortFeeds([calm, tiny, dippy], "name", null).map((f) => f.feed)).toEqual(["Feed Calm", "Feed Dippy", "Feed Tiny"]);
  });

  it("places null medians last when sorting by median", () => {
    const a = mkFeed("Feed A", 10, 0, { p50: null, measured: 0 });
    const b = mkFeed("Feed B", 10, 0, { p50: 5 });
    expect(sortFeeds([a, b], "median", 1).map((f) => f.feed)).toEqual(["Feed B", "Feed A"]);
  });
});

describe("positionLogDomain & logTicks", () => {
  it("builds a strictly positive log domain even with zero-fee rates or empty data", () => {
    const ref: NodeRefPositionSummary = { heights: 10, p25: 10, p50: 15, p75: 25 };
    const zeroFeed = mkFeed("Feed Zero", 10, 0, { p25: 0, p50: 0, p75: 2 });
    const [lo, hi] = positionLogDomain([zeroFeed], ref, 1);
    expect(lo).toBeGreaterThan(0);
    expect(hi).toBeGreaterThan(25);
    const ticks = logTicks([lo, hi], 5);
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.every((t) => t >= lo && t <= hi)).toBe(true);

    expect(positionLogDomain([], { heights: 0, p25: null, p50: null, p75: null }, 15)).toEqual([0.5, 50]);
  });
});

describe("heightDipSeries & utcHourDipBins", () => {
  it("groups contiguous undecoded height gaps and computes per-height and 24 UTC hour dip shares", () => {
    const t03 = Math.floor(Date.UTC(2026, 11, 24, 3, 15, 0) / 1000);
    const t14 = Math.floor(Date.UTC(2026, 11, 24, 14, 45, 0) / 1000);
    const heights: HeightDipPoint[] = [
      { h: 100, t: t03, ref: [50, 20, 15, 10], dips: [2, 1, 0, 0], compared: [10, 10, 8, 4], pos1_missing: 1, sets: 11 },
      { h: 103, t: t14, ref: [40, 18, 12, 8], dips: [5, 0, 0, 0], compared: [10, 10, 8, 4], pos1_missing: 0, sets: 10 },
    ];
    const { points, gaps } = heightDipSeries(heights, [101, 102, 105], 1);
    expect(points.map((p) => [p.h, p.dipShare])).toEqual([
      [100, 0.2],
      [103, 0.5],
    ]);
    expect(gaps).toEqual([
      { from: 101, to: 102 },
      { from: 105, to: 105 },
    ]);

    const bins = utcHourDipBins(heights, 1);
    expect(bins).toHaveLength(24);
    expect(bins[3]).toMatchObject({ hour: 3, heights: 1, dips: 2, compared: 10, dipShare: 0.2, pos1Missing: 1 });
    expect(bins[14]).toMatchObject({ hour: 14, heights: 1, dips: 5, compared: 10, dipShare: 0.5, pos1Missing: 0 });
    expect(bins[0].dipShare).toBeNull();
  });
});
