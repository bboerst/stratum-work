/**
 * Pure unit tests for lib/coverage.ts: range validation, bucket sizing, window resolution (including tip clamping),
 * and coverage assembly (leading/internal/trailing gaps, uncounted heights, bucket packing).
 */
import { describe, expect, it } from "vitest";
import {
  MAX_BUCKETS,
  assembleCoverage,
  computeBucketSize,
  isCoverageRange,
  resolveCoverageWindow,
  type CoverageInputs,
} from "../coverage";

describe("isCoverageRange and computeBucketSize", () => {
  it("accepts only the four supported ranges", () => {
    expect(isCoverageRange("144")).toBe(true);
    expect(isCoverageRange("2016")).toBe(true);
    expect(isCoverageRange("10080")).toBe(true);
    expect(isCoverageRange("all")).toBe(true);
    expect(isCoverageRange("500")).toBe(false);
    expect(isCoverageRange("")).toBe(false);
  });

  it("picks bucket size 1 for 144 blocks and bounds bucket count <= MAX_BUCKETS for wide spans", () => {
    expect(computeBucketSize(900_000, 900_143)).toBe(1);
    const s2016 = computeBucketSize(900_000, 902_015);
    expect(Math.ceil(2016 / s2016)).toBeLessThanOrEqual(MAX_BUCKETS);
    const sAll = computeBucketSize(846_756, 981_495);
    expect(Math.ceil((981_495 - 846_756 + 1) / sAll)).toBeLessThanOrEqual(MAX_BUCKETS);
  });
});

describe("resolveCoverageWindow", () => {
  it("clamps to_height to tip_height and from_height to minCounted", () => {
    // maxCounted > tipHeight -> clamped to tipHeight
    expect(resolveCoverageWindow("144", 900_100, 899_000, 900_105)).toEqual({
      requested_from: 899_957,
      from_height: 899_957,
      to_height: 900_100,
      bucket_size: 1,
    });
    // requested_from below minCounted -> clamped to minCounted
    expect(resolveCoverageWindow("2016", 900_100, 900_000, 900_090)).toEqual({
      requested_from: 898_075,
      from_height: 900_000,
      to_height: 900_090,
      bucket_size: 1,
    });
    // all history uses [minCounted, min(maxCounted, tip)]
    expect(resolveCoverageWindow("all", 900_100, 850_000, 900_080)).toMatchObject({
      requested_from: 850_000,
      from_height: 850_000,
      to_height: 900_080,
    });
    // tip below minCounted -> null
    expect(resolveCoverageWindow("all", 849_999, 850_000, 850_010)).toBeNull();
  });
});

describe("assembleCoverage", () => {
  it("computes all_feeds totals, dense feed buckets, preexisting span, and trailing silence", () => {
    const inputs: CoverageInputs = {
      range: "144",
      tip_height: 1012,
      record_from: 900,
      requested_from: 1000,
      from_height: 1000,
      to_height: 1005,
      bucket_size: 2,
      buckets: [
        { start_height: 1000, end_height: 1001, start_time_s: 1000, end_time_s: 1600, total_heights: 2, counted_heights: 2, covered_heights: 2, templates: 20 },
        { start_height: 1002, end_height: 1003, start_time_s: 2200, end_time_s: 2800, total_heights: 2, counted_heights: 1, covered_heights: 0, templates: 0 },
        { start_height: 1004, end_height: 1005, start_time_s: 3400, end_time_s: 4000, total_heights: 2, counted_heights: 2, covered_heights: 2, templates: 15 },
      ],
      outages: [
        { start_height: 1002, end_height: 1003, missing_heights: 2, start_time_s: 2200, end_time_s: 2800, all_uncounted: false },
      ],
      outage_count: 1,
      outage_run_count: 2,
      longest_outage_heights: 2,
      feed_stats: [
        // Feed Alpha existed before 1000 (preexisting), missed seq 1 and seq 3 (1002), stopped at seq 4 (1004)
        {
          feed: "Feed Alpha",
          first_height: 1001,
          last_height: 1004,
          first_seq: 2,
          last_seq: 4,
          first_time_s: 1600,
          last_time_s: 3400,
          covered_heights: 2,
          total_templates: 14,
          total_counted: 5,
          gap_count: 2,
          longest_gap_heights: 1,
          start_bucket_counted: 2,
          end_bucket_counted: 1,
          gaps: [
            { start_height: 1000, end_height: 1000, missing_heights: 1, start_time_s: 1000, end_time_s: 1000 },
            { start_height: 1002, end_height: 1002, missing_heights: 1, start_time_s: 2200, end_time_s: 2200 },
          ],
        },
        // Feed Beta started inside the window at 1004 (global_first_height = 1004), covered 1004..1005
        {
          feed: "Feed Beta",
          first_height: 1004,
          last_height: 1005,
          first_seq: 4,
          last_seq: 5,
          first_time_s: 3400,
          last_time_s: 4000,
          covered_heights: 2,
          total_templates: 11,
          total_counted: 5,
          gap_count: 0,
          longest_gap_heights: 0,
          start_bucket_counted: 2,
          end_bucket_counted: 2,
          gaps: [],
        },
      ],
      feed_buckets: [
        { feed: "Feed Alpha", bucket: 0, covered_heights: 1, templates: 7 },
        { feed: "Feed Alpha", bucket: 2, covered_heights: 1, templates: 7 },
        { feed: "Feed Beta", bucket: 2, covered_heights: 2, templates: 11 },
      ],
      global_bounds: new Map([
        ["Feed Alpha", { first_height: 950, last_height: 1004 }],
        ["Feed Beta", { first_height: 1004, last_height: 1005 }],
        ["Feed Retired", { first_height: 900, last_height: 920 }],
      ]),
      site_changes: [{ site: "site-b", height: 1004, time_s: 3400 }],
    };

    const res = assembleCoverage(inputs, 123456);
    expect(res.generated_at).toBe(123456);
    expect(res.total_feeds_in_history).toBe(3);
    // All-feeds coverage_pct divides covered (4) by counted (5) = 80%, keeping uncounted (1) separate
    expect(res.all_feeds).toMatchObject({
      total_heights: 6,
      counted_heights: 5,
      covered_heights: 4,
      uncounted_heights: 1,
      coverage_pct: 80,
      outage_count: 1,
      outage_run_count: 2,
      longest_outage_heights: 2,
    });

    // Active feeds first (Feed Beta 100%, Feed Alpha 50%), silent-whole-window feed (Feed Retired) at bottom with 0%
    expect(res.feeds.map((f) => f.feed)).toEqual(["Feed Beta", "Feed Alpha", "Feed Retired"]);
    const beta = res.feeds[0];
    expect(beta).toMatchObject({
      total_heights_in_span: 2,
      coverage_pct: 100,
      trailing_silent_heights: 0,
      bucket_covered: [0, 0, 2],
      bucket_templates: [0, 0, 11],
    });
    const alpha = res.feeds[1];
    expect(alpha).toMatchObject({
      total_heights_in_span: 4,
      coverage_pct: 50,
      trailing_silent_heights: 1,
      bucket_covered: [1, 0, 1],
      bucket_templates: [7, 0, 7],
    });
    const retired = res.feeds[2];
    expect(retired).toMatchObject({
      first_height: null,
      last_height: null,
      global_first_height: 900,
      global_last_height: 920,
      covered_heights: 0,
      total_heights_in_span: 0,
      coverage_pct: 0,
      trailing_silent_heights: 5,
      bucket_covered: [0, 0, 0],
    });
    expect(res.site_changes).toEqual([{ site: "site-b", height: 1004, time_s: 3400 }]);
  });
});
