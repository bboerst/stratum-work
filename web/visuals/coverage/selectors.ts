import type { CoverageBucket, CoverageFeedSummary, CoverageGap, CoverageOutage } from "@/lib/coverage";

// Pure data shaping for Collection coverage (/v/coverage): unit-tested in __tests__/, no React or DOM here.

export type CoverageAxis = "height" | "time";
export type CoverageSort = "coverage" | "gaps" | "name";
export type BucketState = "before" | "after" | "uncounted" | "gap" | "partial" | "full";

export const EPOCH_BLOCKS = 2016;

export interface BucketStatus {
  state: BucketState;
  /** Counted heights expected in this bucket (inside active span for feeds; bucket.counted_heights for All feeds). */
  expected: number;
  covered: number;
  /** Missing counted heights (actual outage/gap): Math.max(0, expected - covered). */
  missing: number;
  /** Uncounted heights in this bucket (never counted as a red gap/outage). */
  uncounted: number;
  ratio: number;
}

export function sortFeeds(feeds: readonly CoverageFeedSummary[], sort: CoverageSort): CoverageFeedSummary[] {
  const out = [...feeds];
  if (sort === "name") {
    out.sort((a, b) => a.feed.localeCompare(b.feed));
  } else if (sort === "gaps") {
    const missingTotal = (f: CoverageFeedSummary) =>
      Math.max(0, f.total_heights_in_span - f.covered_heights) + f.trailing_silent_heights;
    out.sort(
      (a, b) =>
        missingTotal(b) - missingTotal(a) ||
        b.longest_gap_heights - a.longest_gap_heights ||
        b.gap_count - a.gap_count ||
        a.feed.localeCompare(b.feed),
    );
  } else {
    // Active feeds first (most covered heights, then highest coverage %), silent-whole-window feeds at bottom
    // ordered by most recently active first.
    out.sort((a, b) => {
      const aActive = a.covered_heights > 0 ? 1 : 0;
      const bActive = b.covered_heights > 0 ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      if (aActive === 0) return b.global_last_height - a.global_last_height || a.feed.localeCompare(b.feed);
      return b.covered_heights - a.covered_heights || b.coverage_pct - a.coverage_pct || a.feed.localeCompare(b.feed);
    });
  }
  return out;
}

/**
 * Coverage state of a single bucket on the "All feeds" summary bar.
 * Keeps uncounted heights strictly separate from counted outages so mixed buckets never paint uncounted heights as
 * a collection outage notch.
 */
export function allFeedsBucketStatus(bucket: CoverageBucket): BucketStatus {
  const uncounted = Math.max(0, bucket.total_heights - bucket.counted_heights);
  if (bucket.counted_heights <= 0) {
    return { state: "uncounted", expected: 0, covered: 0, missing: 0, uncounted: bucket.total_heights, ratio: 0 };
  }
  const expected = bucket.counted_heights;
  const covered = Math.min(expected, Math.max(0, bucket.covered_heights));
  const missing = Math.max(0, expected - covered);
  if (covered === 0) {
    return { state: "gap", expected, covered: 0, missing, uncounted, ratio: 0 };
  }
  if (missing > 0) {
    return { state: "partial", expected, covered, missing, uncounted, ratio: covered / expected };
  }
  return { state: "full", expected, covered, missing: 0, uncounted, ratio: 1 };
}

/** Coverage state of a single bucket for one feed, respecting its active span [spanStart, last_height]. */
export function feedBucketStatus(
  feed: CoverageFeedSummary,
  bucket: CoverageBucket,
  bucketIndex: number,
  fromHeight: number,
): BucketStatus {
  if (feed.first_height === null || feed.last_height === null || feed.covered_heights === 0) {
    return { state: "after", expected: 0, covered: 0, missing: 0, uncounted: 0, ratio: 0 };
  }
  const spanStart = feed.global_first_height < fromHeight ? fromHeight : feed.first_height;
  const spanEnd = feed.last_height;
  if (bucket.end_height < spanStart) {
    return { state: "before", expected: 0, covered: 0, missing: 0, uncounted: 0, ratio: 0 };
  }
  if (bucket.start_height > spanEnd) {
    return { state: "after", expected: 0, covered: 0, missing: 0, uncounted: 0, ratio: 0 };
  }
  const bucketUncounted = Math.max(0, bucket.total_heights - bucket.counted_heights);
  let expected: number;
  let uncounted: number;
  if (bucket.start_height >= spanStart && bucket.end_height <= spanEnd) {
    expected = bucket.counted_heights;
    uncounted = bucketUncounted;
  } else {
    const overlap = Math.max(0, Math.min(bucket.end_height, spanEnd) - Math.max(bucket.start_height, spanStart) + 1);
    const isStartEdge = spanStart > bucket.start_height && spanStart <= bucket.end_height;
    const exactCounted = isStartEdge ? feed.start_bucket_counted : feed.end_bucket_counted;
    expected = Math.min(overlap, Math.max(0, exactCounted));
    uncounted = Math.max(0, overlap - expected);
  }
  if (expected <= 0) {
    return { state: "uncounted", expected: 0, covered: 0, missing: 0, uncounted, ratio: 0 };
  }
  const covered = Math.min(expected, Math.max(0, feed.bucket_covered[bucketIndex] ?? 0));
  const missing = Math.max(0, expected - covered);
  if (covered === 0) return { state: "gap", expected, covered: 0, missing, uncounted, ratio: 0 };
  if (missing > 0) return { state: "partial", expected, covered, missing, uncounted, ratio: covered / expected };
  return { state: "full", expected, covered, missing: 0, uncounted, ratio: 1 };
}

/** Compact right-side summary label for a feed row, preserving both gap count and trailing silence when both occur. */
export function formatFeedRowSummary(f: CoverageFeedSummary, narrow = false): string {
  if (f.covered_heights === 0) return "0% · silent";
  const parts = [formatCoveragePct(f.coverage_pct)];
  if (f.gap_count > 0) {
    if (f.trailing_silent_heights > 0 || narrow) {
      parts.push(`${f.gap_count}g`);
    } else {
      parts.push(`${f.gap_count}g (max ${f.longest_gap_heights.toLocaleString("en-US")}h)`);
    }
  }
  if (f.trailing_silent_heights > 0) {
    parts.push(`silent ${f.trailing_silent_heights.toLocaleString("en-US")}h`);
  }
  return parts.join(" · ");
}

/** Height ticks inside [from, to]: difficulty epoch multiples for >= 1 epoch, round height steps otherwise. */
export function heightAxisTicks(from: number, to: number, maxTicks = 6): number[] {
  if (from >= to || maxTicks <= 0) return [];
  const span = to - from;
  if (span >= EPOCH_BLOCKS) {
    const firstEpoch = Math.ceil(from / EPOCH_BLOCKS) * EPOCH_BLOCKS;
    const totalEpochs = Math.floor((to - firstEpoch) / EPOCH_BLOCKS) + 1;
    if (totalEpochs <= 0) return [];
    const stepEpochs = Math.max(1, Math.ceil(totalEpochs / maxTicks));
    const step = stepEpochs * EPOCH_BLOCKS;
    const out: number[] = [];
    for (let h = firstEpoch; h <= to; h += step) out.push(h);
    return out;
  }
  const niceSteps = [10, 20, 25, 50, 100, 200, 250, 500, 1000];
  const raw = span / Math.max(1, maxTicks);
  const step = niceSteps.find((s) => s >= raw) ?? 1000;
  const first = Math.ceil(from / step) * step;
  const out: number[] = [];
  for (let h = first; h <= to; h += step) {
    if (h > from && h < to) out.push(h);
  }
  return out;
}

/** Numeric UTC epoch-second domain [min, max] across buckets, or null if timestamps are absent/degenerate. */
export function timeAxisDomain(buckets: readonly CoverageBucket[]): [number, number] | null {
  let minT = Infinity;
  let maxT = -Infinity;
  for (const b of buckets) {
    if (b.start_time_s !== null && b.start_time_s < minT) minT = b.start_time_s;
    if (b.end_time_s !== null && b.end_time_s > maxT) maxT = b.end_time_s;
  }
  if (!Number.isFinite(minT) || !Number.isFinite(maxT) || maxT <= minT) return null;
  return [minT, maxT];
}

const UTC_TICK_STEPS = [
  3600,            // 1 hour
  3 * 3600,        // 3 hours
  6 * 3600,        // 6 hours
  12 * 3600,       // 12 hours
  86400,           // 1 day
  2 * 86400,       // 2 days
  7 * 86400,       // 1 week
  14 * 86400,      // 2 weeks
  30 * 86400,      // ~1 month
  90 * 86400,      // ~3 months
  180 * 86400,     // ~6 months
  365 * 86400,     // ~1 year
];

/** Numeric UTC epoch-second ticks inside [minTimeS, maxTimeS] (never uses d3.scaleTime). */
export function timeAxisTicks(minTimeS: number, maxTimeS: number, maxTicks = 6): number[] {
  if (minTimeS >= maxTimeS || maxTicks <= 0) return [];
  const span = maxTimeS - minTimeS;
  const raw = span / Math.max(1, maxTicks);
  const step = UTC_TICK_STEPS.find((s) => s >= raw) ?? UTC_TICK_STEPS[UTC_TICK_STEPS.length - 1];
  const first = Math.ceil(minTimeS / step) * step;
  const out: number[] = [];
  for (let t = first; t <= maxTimeS; t += step) out.push(t);
  return out;
}

/** Compact UTC axis label matching the span width. */
export function formatUtcTick(timeS: number, spanS: number): string {
  const iso = new Date(timeS * 1000).toISOString();
  if (spanS <= 3 * 86400) return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
  if (spanS <= 120 * 86400) return iso.slice(5, 10);
  return iso.slice(0, 7);
}

/** Full UTC timestamp for hover tooltips and detail tables. */
export function formatUtcFull(timeS: number | null): string {
  if (timeS === null) return "–";
  return `${new Date(timeS * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

/** Format a height or height span with thousands separators. */
export function formatHeightSpan(start: number, end: number): string {
  return start === end ? start.toLocaleString("en-US") : `${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")}`;
}

/** Format coverage percentage without falsely rounding < 100% up to 100%. */
export function formatCoveragePct(pct: number): string {
  if (pct >= 100) return "100%";
  if (pct >= 99.95) return "99.9%";
  if (pct <= 0) return "0%";
  return `${pct.toFixed(1)}%`;
}

/** Pixel [x0, x1] span for a bucket on either the height axis or the linear UTC time axis. */
export function bucketPixelSpan(
  buckets: readonly CoverageBucket[],
  index: number,
  axis: CoverageAxis,
  xHeight: (h: number) => number,
  xTime: ((t: number) => number) | null,
): [number, number] {
  const b = buckets[index];
  if (axis === "time" && xTime !== null) {
    const startT = b.start_time_s;
    const endT = b.end_time_s ?? startT;
    if (startT !== null && endT !== null) {
      const nextT = index + 1 < buckets.length ? buckets[index + 1].start_time_s : null;
      const rightT = nextT !== null && nextT > endT ? nextT : endT;
      const x0 = xTime(Math.min(startT, rightT));
      const x1 = xTime(Math.max(startT, rightT));
      return [x0, Math.max(x0 + 1, x1)];
    }
  }
  const x0 = xHeight(b.start_height - 0.5);
  const x1 = xHeight(b.end_height + 0.5);
  return [x0, Math.max(x0 + 1, x1)];
}

/** Exact gap intervals overlapping [startHeight, endHeight]. */
export function overlappingGaps<T extends CoverageGap>(gaps: readonly T[], startHeight: number, endHeight: number): T[] {
  return gaps.filter((g) => g.start_height <= endHeight && g.end_height >= startHeight);
}

/** Notable multi-height collection-wide outages (excluding uncounted runs) for top-bar callout markers. */
export function notableOutages(outages: readonly CoverageOutage[], maxCount = 8): CoverageOutage[] {
  return [...outages]
    .filter((o) => !o.all_uncounted && o.missing_heights >= 2)
    .sort((a, b) => b.missing_heights - a.missing_heights || b.start_height - a.start_height)
    .slice(0, maxCount)
    .sort((a, b) => a.start_height - b.start_height);
}

/** Find the bucket index covering pixel position `px`, or null if outside [0, innerW]. */
export function bucketIndexAtX(
  buckets: readonly CoverageBucket[],
  px: number,
  axis: CoverageAxis,
  xHeight: (h: number) => number,
  xTime: ((t: number) => number) | null,
): number | null {
  if (buckets.length === 0) return null;
  let bestIdx: number | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < buckets.length; i++) {
    const [x0, x1] = bucketPixelSpan(buckets, i, axis, xHeight, xTime);
    if (px >= x0 && px <= x1) return i;
    const dist = px < x0 ? x0 - px : px - x1;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestDist <= 6 ? bestIdx : null;
}
