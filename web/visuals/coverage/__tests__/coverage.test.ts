/**
 * Pure selectors for /v/coverage: synthetic feed names only, verifying feed ordering (including silent-whole-window
 * feeds), bucket states (including mixed counted/uncounted buckets with bucket_size = 7), row summary formatting,
 * height & UTC time axis ticks, gap overlap matching, notable outage selection, and percentage formatting.
 */
import { describe, expect, it } from "vitest";
import type { CoverageBucket, CoverageFeedSummary, CoverageOutage } from "@/lib/coverage";
import {
  allFeedsBucketStatus,
  bucketIndexAtX,
  bucketPixelSpan,
  feedBucketStatus,
  formatCoveragePct,
  formatFeedRowSummary,
  formatHeightSpan,
  formatUtcFull,
  formatUtcTick,
  heightAxisTicks,
  notableOutages,
  overlappingGaps,
  sortFeeds,
  timeAxisDomain,
  timeAxisTicks,
} from "../selectors";

const makeFeed = (overrides: Partial<CoverageFeedSummary>): CoverageFeedSummary => ({
  feed: "Feed Alpha",
  first_height: 1000,
  last_height: 1099,
  global_first_height: 900,
  global_last_height: 1099,
  first_time_s: 1_790_000_000,
  last_time_s: 1_790_060_000,
  covered_heights: 100,
  total_heights_in_span: 100,
  coverage_pct: 100,
  total_templates: 500,
  gap_count: 0,
  longest_gap_heights: 0,
  trailing_silent_heights: 0,
  start_bucket_counted: 10,
  end_bucket_counted: 10,
  bucket_covered: [10, 10],
  bucket_templates: [50, 50],
  gaps: [],
  ...overrides,
});

describe("sortFeeds and formatFeedRowSummary", () => {
  const feeds = [
    makeFeed({ feed: "Feed Gamma", covered_heights: 90, total_heights_in_span: 100, coverage_pct: 90, gap_count: 2, longest_gap_heights: 6 }),
    makeFeed({ feed: "Feed Alpha", covered_heights: 100, total_heights_in_span: 100, coverage_pct: 100, gap_count: 0, longest_gap_heights: 0 }),
    makeFeed({ feed: "Feed Beta", covered_heights: 80, total_heights_in_span: 90, coverage_pct: 88.9, gap_count: 1, longest_gap_heights: 10, trailing_silent_heights: 10 }),
    makeFeed({ feed: "Feed Silent", first_height: null, last_height: null, global_last_height: 980, covered_heights: 0, total_heights_in_span: 0, coverage_pct: 0, trailing_silent_heights: 100 }),
  ];

  it("sorts active feeds first in coverage mode, puts silent feeds at bottom, and orders gaps/name cleanly", () => {
    expect(sortFeeds(feeds, "coverage").map((f) => f.feed)).toEqual(["Feed Alpha", "Feed Gamma", "Feed Beta", "Feed Silent"]);
    // Feed Silent has 100 silent; Feed Beta has 10 missing + 10 silent = 20; Feed Gamma has 10; Feed Alpha has 0
    expect(sortFeeds(feeds, "gaps").map((f) => f.feed)).toEqual(["Feed Silent", "Feed Beta", "Feed Gamma", "Feed Alpha"]);
    expect(sortFeeds(feeds, "name").map((f) => f.feed)).toEqual(["Feed Alpha", "Feed Beta", "Feed Gamma", "Feed Silent"]);
  });

  it("shows both gap count and trailing silence when both are non-zero", () => {
    expect(formatFeedRowSummary(feeds[1])).toBe("100%");
    expect(formatFeedRowSummary(feeds[0])).toBe("90.0% · 2g (max 6h)");
    expect(formatFeedRowSummary(feeds[2])).toBe("88.9% · 1g · silent 10h");
    expect(formatFeedRowSummary(feeds[3])).toBe("0% · silent");
  });
});

describe("bucket status classification", () => {
  const buckets: CoverageBucket[] = [
    { start_height: 100, end_height: 109, start_time_s: 1000, end_time_s: 1900, total_heights: 10, counted_heights: 10, covered_heights: 10, templates: 100 },
    { start_height: 110, end_height: 119, start_time_s: 2000, end_time_s: 2900, total_heights: 10, counted_heights: 10, covered_heights: 7, templates: 70 },
    { start_height: 120, end_height: 129, start_time_s: 3000, end_time_s: 3900, total_heights: 10, counted_heights: 10, covered_heights: 0, templates: 0 },
    { start_height: 130, end_height: 139, start_time_s: 4000, end_time_s: 4900, total_heights: 10, counted_heights: 0, covered_heights: 0, templates: 0 },
  ];

  it("classifies All feeds buckets as full, partial, gap, and uncounted", () => {
    expect(allFeedsBucketStatus(buckets[0])).toMatchObject({ state: "full", expected: 10, covered: 10, missing: 0, uncounted: 0, ratio: 1 });
    expect(allFeedsBucketStatus(buckets[1])).toMatchObject({ state: "partial", expected: 10, covered: 7, missing: 3, uncounted: 0, ratio: 0.7 });
    expect(allFeedsBucketStatus(buckets[2])).toMatchObject({ state: "gap", expected: 10, covered: 0, missing: 10, uncounted: 0, ratio: 0 });
    expect(allFeedsBucketStatus(buckets[3])).toMatchObject({ state: "uncounted", expected: 0, covered: 0, missing: 0, uncounted: 10, ratio: 0 });
  });

  it("keeps uncounted heights separate from counted outages in mixed buckets (bucket_size = 7)", () => {
    // 7-height bucket: 5 counted (all 5 covered), 2 not yet counted -> state "full" (NOT "partial" outage!), uncounted = 2
    const mixedFull: CoverageBucket = {
      start_height: 900_000,
      end_height: 900_006,
      start_time_s: 10_000,
      end_time_s: 13_600,
      total_heights: 7,
      counted_heights: 5,
      covered_heights: 5,
      templates: 120,
    };
    expect(allFeedsBucketStatus(mixedFull)).toEqual({
      state: "full",
      expected: 5,
      covered: 5,
      missing: 0,
      uncounted: 2,
      ratio: 1,
    });

    // 7-height bucket: 5 counted (3 covered, 2 real outage), 2 uncounted -> missing = 2 (NOT 4!), uncounted = 2
    const mixedPartial: CoverageBucket = { ...mixedFull, covered_heights: 3 };
    expect(allFeedsBucketStatus(mixedPartial)).toEqual({
      state: "partial",
      expected: 5,
      covered: 3,
      missing: 2,
      uncounted: 2,
      ratio: 3 / 5,
    });

    // Per-feed on mixedFull: feed covered all 5 counted heights -> state "full", missing = 0, uncounted = 2
    const feed = makeFeed({
      first_height: 900_000,
      last_height: 900_006,
      global_first_height: 890_000,
      start_bucket_counted: 5,
      end_bucket_counted: 5,
      bucket_covered: [5],
    });
    expect(feedBucketStatus(feed, mixedFull, 0, 900_000)).toEqual({
      state: "full",
      expected: 5,
      covered: 5,
      missing: 0,
      uncounted: 2,
      ratio: 1,
    });

    // Concrete partial-overlap edge bucket with an uncounted hole inside the overlap:
    // Bucket 100–106 (total=7, counted=6, uncounted hole at 102); feed ends at 104 covering all 4 counted heights
    // {100, 101, 103, 104} -> overlap=5, exact end_bucket_counted=4 -> state="full", missing=0, uncounted=1 (NO fake red gap!)
    const edgeBucket: CoverageBucket = {
      start_height: 100,
      end_height: 106,
      start_time_s: 10_000,
      end_time_s: 13_600,
      total_heights: 7,
      counted_heights: 6,
      covered_heights: 6,
      templates: 100,
    };
    const endEdgeFeed = makeFeed({
      first_height: 100,
      last_height: 104,
      global_first_height: 50,
      start_bucket_counted: 4,
      end_bucket_counted: 4,
      bucket_covered: [4],
    });
    expect(feedBucketStatus(endEdgeFeed, edgeBucket, 0, 100)).toEqual({
      state: "full",
      expected: 4,
      covered: 4,
      missing: 0,
      uncounted: 1,
      ratio: 1,
    });

    // Start-edge partial overlap with uncounted hole at 102: feed starts at 101, continues past 106, covers all 5 counted
    // heights {101, 103, 104, 105, 106} -> overlap=6, exact start_bucket_counted=5 -> state="full", missing=0, uncounted=1
    const startEdgeFeed = makeFeed({
      first_height: 101,
      last_height: 120,
      global_first_height: 101,
      start_bucket_counted: 5,
      end_bucket_counted: 7,
      bucket_covered: [5],
    });
    expect(feedBucketStatus(startEdgeFeed, edgeBucket, 0, 100)).toEqual({
      state: "full",
      expected: 5,
      covered: 5,
      missing: 0,
      uncounted: 1,
      ratio: 1,
    });
  });

  it("respects feed active span boundaries (before, partial edge, gap, after) and silent-whole-window feeds", () => {
    // Feed started at 115 (brand new, global_first_height = 115) and ended at 124
    const f = makeFeed({
      feed: "Feed Delta",
      first_height: 115,
      last_height: 124,
      global_first_height: 115,
      global_last_height: 124,
      start_bucket_counted: 5,
      end_bucket_counted: 5,
      bucket_covered: [0, 5, 0, 0],
      bucket_templates: [0, 25, 0, 0],
    });
    expect(feedBucketStatus(f, buckets[0], 0, 100).state).toBe("before");
    // Bucket 1 [110..119] overlaps [115..124] by 5 heights; 5 covered -> full!
    expect(feedBucketStatus(f, buckets[1], 1, 100)).toMatchObject({ state: "full", expected: 5, covered: 5, missing: 0, uncounted: 0 });
    // Bucket 2 [120..129] overlaps [115..124] by 5 heights; 0 covered -> gap!
    expect(feedBucketStatus(f, buckets[2], 2, 100)).toMatchObject({ state: "gap", expected: 5, covered: 0, missing: 5, uncounted: 0 });
    expect(feedBucketStatus(f, buckets[3], 3, 100).state).toBe("after");

    // Preexisting feed (global_first_height < 100) missing bucket 0 reads as a real gap, not "before"
    const preexisting = makeFeed({
      feed: "Feed Epsilon",
      first_height: 110,
      last_height: 119,
      global_first_height: 50,
      bucket_covered: [0, 8, 0, 0],
    });
    expect(feedBucketStatus(preexisting, buckets[0], 0, 100)).toMatchObject({ state: "gap", expected: 10, missing: 10 });
    expect(feedBucketStatus(preexisting, buckets[1], 1, 100)).toMatchObject({ state: "partial", expected: 10, covered: 8, missing: 2 });

    // Silent-whole-window feed reads as "after" across every bucket
    const silent = makeFeed({ first_height: null, last_height: null, covered_heights: 0, bucket_covered: [0, 0, 0, 0] });
    expect(feedBucketStatus(silent, buckets[0], 0, 100).state).toBe("after");
  });
});

describe("axis ticks, pixel spans, and formatting", () => {
  it("aligns height ticks to 2,016-block epochs on wide spans and nice steps on short spans", () => {
    const wide = heightAxisTicks(900_000, 910_080, 6);
    expect(wide.length).toBeGreaterThan(0);
    expect(wide.every((h) => h % 2016 === 0)).toBe(true);

    const short = heightAxisTicks(900_000, 900_143, 5);
    expect(short.length).toBeGreaterThan(0);
    expect(short.every((h) => h > 900_000 && h < 900_143)).toBe(true);
  });

  it("builds numeric UTC time domain and ticks without d3.scaleTime", () => {
    const t0 = 1_790_000_000;
    const buckets: CoverageBucket[] = [
      { start_height: 1, end_height: 1, start_time_s: t0, end_time_s: t0, total_heights: 1, counted_heights: 1, covered_heights: 1, templates: 1 },
      { start_height: 2, end_height: 2, start_time_s: t0 + 86400 * 10, end_time_s: t0 + 86400 * 10, total_heights: 1, counted_heights: 1, covered_heights: 1, templates: 1 },
    ];
    const dom = timeAxisDomain(buckets);
    expect(dom).toEqual([t0, t0 + 86400 * 10]);
    const ticks = timeAxisTicks(dom![0], dom![1], 5);
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.every((t) => t >= dom![0] && t <= dom![1])).toBe(true);
    expect(formatUtcTick(t0, 86400 * 10)).toMatch(/^\d{2}-\d{2}$/);
    expect(formatUtcFull(t0)).toMatch(/UTC$/);
    expect(formatUtcFull(null)).toBe("–");
  });

  it("maps pixels back to buckets cleanly on both height and time axes", () => {
    const buckets: CoverageBucket[] = [
      { start_height: 100, end_height: 109, start_time_s: 1000, end_time_s: 2000, total_heights: 10, counted_heights: 10, covered_heights: 10, templates: 10 },
      { start_height: 110, end_height: 119, start_time_s: 2000, end_time_s: 3000, total_heights: 10, counted_heights: 10, covered_heights: 10, templates: 10 },
    ];
    const xH = (h: number) => (h - 99.5) * 10;
    const xT = (t: number) => (t - 1000) / 10;
    expect(bucketPixelSpan(buckets, 0, "height", xH, xT)).toEqual([0, 100]);
    expect(bucketPixelSpan(buckets, 1, "time", xH, xT)).toEqual([100, 200]);
    expect(bucketIndexAtX(buckets, 50, "height", xH, xT)).toBe(0);
    expect(bucketIndexAtX(buckets, 150, "time", xH, xT)).toBe(1);
  });

  it("never rounds < 100% coverage up to 100% and excludes uncounted runs from notable outage callouts", () => {
    expect(formatCoveragePct(100)).toBe("100%");
    expect(formatCoveragePct(99.98)).toBe("99.9%");
    expect(formatCoveragePct(98.44)).toBe("98.4%");
    expect(formatCoveragePct(0)).toBe("0%");
    expect(formatHeightSpan(100, 100)).toBe("100");
    expect(formatHeightSpan(100, 120)).toBe("100–120");

    const outages: CoverageOutage[] = [
      { start_height: 10, end_height: 10, missing_heights: 1, start_time_s: null, end_time_s: null, all_uncounted: false },
      { start_height: 30, end_height: 39, missing_heights: 10, start_time_s: null, end_time_s: null, all_uncounted: true },
      { start_height: 50, end_height: 70, missing_heights: 21, start_time_s: null, end_time_s: null, all_uncounted: false },
      { start_height: 20, end_height: 23, missing_heights: 4, start_time_s: null, end_time_s: null, all_uncounted: false },
    ];
    expect(notableOutages(outages, 8).map((o) => o.start_height)).toEqual([20, 50]);
    expect(overlappingGaps(outages, 15, 25).map((o) => o.start_height)).toEqual([20]);
  });
});
