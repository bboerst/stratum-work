/**
 * Collection coverage per feed (#147; the /v/coverage visual, /api/coverage; docs/methodology.md, "Collection
 * coverage"). Pure types and assembly helpers, unit-tested in lib/__tests__/coverage.test.ts.
 *
 * Counts come from `template_set_heights` (every closed height that has been counted, including heights with 0
 * non-empty templates) and `template_set_feeds` (aggregated across `pool_id` per `(height, feed)`). Only closed
 * heights at or below our active-chain tip are included: this is history, so every feed is measured like any other.
 *
 * Because `template_set_feeds` counts non-empty Bitcoin-parent templates inside each height's receive window, a height
 * where a feed sent only empty templates (or built only on another parent) appears here as a 1-height non-empty gap.
 */

export const COVERAGE_RANGES = ["144", "2016", "10080", "all"] as const;
export type CoverageRange = (typeof COVERAGE_RANGES)[number];
export const DEFAULT_COVERAGE_RANGE: CoverageRange = "2016";

export const COVERAGE_RANGE_BLOCKS: Record<CoverageRange, number | null> = {
  "144": 144,
  "2016": 2016,
  "10080": 10080,
  all: null,
};

/** Target display bucket ceiling so any range (up to 135k+ heights) returns a compact payload. */
export const MAX_BUCKETS = 300;
/** Cap per-feed gap intervals returned in the payload (exact gap_count and longest_gap_heights are always exact). */
export const MAX_GAPS_PER_FEED = 50;
/** Cap collection-wide outage intervals returned in the payload. */
export const MAX_OUTAGES = 200;

export interface CoverageGap {
  start_height: number;
  end_height: number;
  missing_heights: number;
  start_time_s: number | null;
  end_time_s: number | null;
}

export interface CoverageOutage extends CoverageGap {
  /** True when none of the heights in this outage have a template_set_heights row yet. */
  all_uncounted: boolean;
}

export interface CoverageBucket {
  start_height: number;
  end_height: number;
  start_time_s: number | null;
  end_time_s: number | null;
  total_heights: number;
  counted_heights: number;
  covered_heights: number;
  templates: number;
}

export interface CoverageFeedSummary {
  feed: string;
  /** First height with >= 1 non-empty template for this feed in the displayed window (null if silent all window). */
  first_height: number | null;
  /** Last height with >= 1 non-empty template for this feed in the displayed window (null if silent all window). */
  last_height: number | null;
  /** Earliest height recorded for this feed across all counted history. */
  global_first_height: number;
  /** Latest height recorded for this feed across all counted history (<= tip). */
  global_last_height: number;
  first_time_s: number | null;
  last_time_s: number | null;
  /** Distinct counted heights where this feed had >= 1 non-empty template in the window. */
  covered_heights: number;
  /** Counted heights in the feed's active span within the window: [span_start, last_height] (0 when silent all window). */
  total_heights_in_span: number;
  /** covered_heights / total_heights_in_span * 100 (0..100; 0 when silent all window). */
  coverage_pct: number;
  total_templates: number;
  /** Exact total count of contiguous gaps inside the feed's active span in the window. */
  gap_count: number;
  /** Exact longest gap (in counted heights) inside the feed's active span in the window. */
  longest_gap_heights: number;
  /** Counted heights in (last_height, to_height] after this feed's last collected template (all counted heights if silent all window). */
  trailing_silent_heights: number;
  /** Exact counted heights inside the overlap of this feed's active span with its first displayed bucket (0 when silent all window). */
  start_bucket_counted: number;
  /** Exact counted heights inside the overlap of this feed's active span with its last displayed bucket (0 when silent all window). */
  end_bucket_counted: number;
  /** Per-bucket covered height count (length === buckets.length). */
  bucket_covered: number[];
  /** Per-bucket non-empty template count (length === buckets.length). */
  bucket_templates: number[];
  /** Up to MAX_GAPS_PER_FEED largest/most-recent exact gaps, sorted chronologically by start_height. */
  gaps: CoverageGap[];
}

export interface SiteChangeMarker {
  site: string;
  height: number;
  time_s: number;
}

export interface CoverageResponse {
  range: CoverageRange;
  tip_height: number;
  record_from: number;
  requested_from: number;
  from_height: number;
  to_height: number;
  bucket_size: number;
  total_feeds_in_history: number;
  all_feeds: {
    total_heights: number;
    counted_heights: number;
    covered_heights: number;
    uncounted_heights: number;
    coverage_pct: number;
    outage_count: number;
    /** Total outage + uncounted runs in the window (for accurate truncation notices when capped at MAX_OUTAGES). */
    outage_run_count: number;
    longest_outage_heights: number;
    outages: CoverageOutage[];
  };
  buckets: CoverageBucket[];
  feeds: CoverageFeedSummary[];
  site_changes: SiteChangeMarker[];
  generated_at: number;
}

export interface FeedBucketRow {
  feed: string;
  bucket: number;
  covered_heights: number;
  templates: number;
}

export interface FeedStatsRow {
  feed: string;
  first_height: number;
  last_height: number;
  first_seq: number;
  last_seq: number;
  first_time_s: number | null;
  last_time_s: number | null;
  covered_heights: number;
  total_templates: number;
  total_counted: number;
  gap_count: number;
  longest_gap_heights: number;
  start_bucket_counted: number;
  end_bucket_counted: number;
  gaps: CoverageGap[];
}

export interface GlobalFeedBounds {
  first_height: number;
  last_height: number;
}

export interface CoverageInputs {
  range: CoverageRange;
  tip_height: number;
  record_from: number;
  requested_from: number;
  from_height: number;
  to_height: number;
  bucket_size: number;
  buckets: CoverageBucket[];
  outages: CoverageOutage[];
  outage_count: number;
  outage_run_count?: number;
  longest_outage_heights: number;
  feed_stats: FeedStatsRow[];
  feed_buckets: FeedBucketRow[];
  global_bounds: ReadonlyMap<string, GlobalFeedBounds>;
  site_changes: SiteChangeMarker[];
}

export function isCoverageRange(v: string): v is CoverageRange {
  return (COVERAGE_RANGES as readonly string[]).includes(v);
}

/** Heights per display bucket so [from, to] fits within MAX_BUCKETS buckets (always >= 1). */
export function computeBucketSize(fromHeight: number, toHeight: number, maxBuckets = MAX_BUCKETS): number {
  const span = Math.max(1, toHeight - fromHeight + 1);
  return Math.max(1, Math.ceil(span / Math.max(1, maxBuckets)));
}

/** Compute the effective [requested_from, from_height, to_height, bucket_size] for a range. */
export function resolveCoverageWindow(
  range: CoverageRange,
  tipHeight: number,
  minCounted: number,
  maxCounted: number,
): { requested_from: number; from_height: number; to_height: number; bucket_size: number } | null {
  const toHeight = Math.min(maxCounted, tipHeight);
  if (toHeight < minCounted) return null;
  const blocks = COVERAGE_RANGE_BLOCKS[range];
  const requestedFrom = blocks === null ? minCounted : Math.max(0, toHeight - blocks + 1);
  const fromHeight = Math.max(minCounted, requestedFrom);
  if (fromHeight > toHeight) return null;
  return {
    requested_from: requestedFrom,
    from_height: fromHeight,
    to_height: toHeight,
    bucket_size: computeBucketSize(fromHeight, toHeight),
  };
}

/** Assemble the API response from bounded SQL query outputs. */
export function assembleCoverage(input: CoverageInputs, generatedAt = Date.now()): CoverageResponse {
  const bucketCount = input.buckets.length;
  let totalHeights = 0;
  let countedHeights = 0;
  let coveredHeights = 0;
  for (const b of input.buckets) {
    totalHeights += b.total_heights;
    countedHeights += b.counted_heights;
    coveredHeights += b.covered_heights;
  }
  const uncountedHeights = Math.max(0, totalHeights - countedHeights);
  // Divide by counted heights (matching per-feed %), keeping uncounted_heights explicitly separate ("couldn't see").
  const allCoveragePct = countedHeights > 0 ? (coveredHeights / countedHeights) * 100 : 0;

  // Group per-feed bucket counts into dense fixed-length arrays matching input.buckets.
  const bucketsByFeed = new Map<string, { covered: number[]; templates: number[] }>();
  for (const row of input.feed_buckets) {
    if (row.bucket < 0 || row.bucket >= bucketCount) continue;
    let arr = bucketsByFeed.get(row.feed);
    if (!arr) {
      arr = {
        covered: new Array<number>(bucketCount).fill(0),
        templates: new Array<number>(bucketCount).fill(0),
      };
      bucketsByFeed.set(row.feed, arr);
    }
    arr.covered[row.bucket] = row.covered_heights;
    arr.templates[row.bucket] = row.templates;
  }

  const seenFeeds = new Set<string>();
  const feeds: CoverageFeedSummary[] = input.feed_stats.map((s) => {
    seenFeeds.add(s.feed);
    const gb = input.global_bounds.get(s.feed);
    const globalFirst = gb ? gb.first_height : s.first_height;
    const globalLast = gb ? gb.last_height : s.last_height;
    const preexisting = globalFirst < input.from_height;
    const spanStartSeq = preexisting ? 1 : s.first_seq;
    const totalInSpan = Math.max(s.covered_heights, s.last_seq - spanStartSeq + 1);
    const coveragePct = totalInSpan > 0 ? (s.covered_heights / totalInSpan) * 100 : 0;
    const trailingSilent = Math.max(0, s.total_counted - s.last_seq);
    const arr = bucketsByFeed.get(s.feed);
    return {
      feed: s.feed,
      first_height: s.first_height,
      last_height: s.last_height,
      global_first_height: globalFirst,
      global_last_height: globalLast,
      first_time_s: s.first_time_s,
      last_time_s: s.last_time_s,
      covered_heights: s.covered_heights,
      total_heights_in_span: totalInSpan,
      coverage_pct: Math.round(coveragePct * 100) / 100,
      total_templates: s.total_templates,
      gap_count: s.gap_count,
      longest_gap_heights: s.longest_gap_heights,
      trailing_silent_heights: trailingSilent,
      start_bucket_counted: s.start_bucket_counted,
      end_bucket_counted: s.end_bucket_counted,
      bucket_covered: arr ? arr.covered : new Array<number>(bucketCount).fill(0),
      bucket_templates: arr ? arr.templates : new Array<number>(bucketCount).fill(0),
      gaps: s.gaps,
    };
  });

  // Include feeds recorded earlier (global_first_height <= to_height) that had 0 covered heights in this window so a
  // silent feed reads as offline rather than vanishing.
  for (const [feed, gb] of input.global_bounds) {
    if (seenFeeds.has(feed) || gb.first_height > input.to_height) continue;
    feeds.push({
      feed,
      first_height: null,
      last_height: null,
      global_first_height: gb.first_height,
      global_last_height: gb.last_height,
      first_time_s: null,
      last_time_s: null,
      covered_heights: 0,
      total_heights_in_span: 0,
      coverage_pct: 0,
      total_templates: 0,
      gap_count: 0,
      longest_gap_heights: 0,
      trailing_silent_heights: countedHeights,
      start_bucket_counted: 0,
      end_bucket_counted: 0,
      bucket_covered: new Array<number>(bucketCount).fill(0),
      bucket_templates: new Array<number>(bucketCount).fill(0),
      gaps: [],
    });
  }

  // Default stable order: active feeds first (most covered heights, then highest coverage %), silent-whole-window feeds
  // at the bottom (most recently active first), then feed name.
  feeds.sort((a, b) => {
    const aActive = a.covered_heights > 0 ? 1 : 0;
    const bActive = b.covered_heights > 0 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (aActive === 0) return b.global_last_height - a.global_last_height || a.feed.localeCompare(b.feed);
    return b.covered_heights - a.covered_heights || b.coverage_pct - a.coverage_pct || a.feed.localeCompare(b.feed);
  });

  return {
    range: input.range,
    tip_height: input.tip_height,
    record_from: input.record_from,
    requested_from: input.requested_from,
    from_height: input.from_height,
    to_height: input.to_height,
    bucket_size: input.bucket_size,
    total_feeds_in_history: Math.max(input.global_bounds.size, feeds.length),
    all_feeds: {
      total_heights: totalHeights,
      counted_heights: countedHeights,
      covered_heights: coveredHeights,
      uncounted_heights: uncountedHeights,
      coverage_pct: Math.round(allCoveragePct * 100) / 100,
      outage_count: input.outage_count,
      outage_run_count: input.outage_run_count ?? Math.max(input.outage_count, input.outages.length),
      longest_outage_heights: input.longest_outage_heights,
      outages: input.outages,
    },
    buckets: input.buckets,
    feeds,
    site_changes: input.site_changes,
    generated_at: generatedAt,
  };
}
