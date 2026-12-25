/**
 * Postgres reads behind /api/coverage (lib/coverage.ts shapes the response; docs/methodology.md, "Collection
 * coverage"). All aggregation and bucketing runs in SQL over `template_set_heights`, `template_set_feeds`,
 * `blocks_best`, and `sources` (for optional site-change markers), so Node receives only <= 300 buckets and capped
 * gap intervals per feed, never hundreds of thousands of raw rows.
 *
 * Every row read is at or below our active-chain tip (`to_height <= tip_height`): this is closed history, so excluded
 * pools are counted like any other feed (docs/methodology.md, "Pools excluded from the live site").
 */
import { getPgPool } from "./pg";
import {
  MAX_GAPS_PER_FEED,
  MAX_OUTAGES,
  resolveCoverageWindow,
  type CoverageBucket,
  type CoverageGap,
  type CoverageInputs,
  type CoverageOutage,
  type CoverageRange,
  type FeedBucketRow,
  type FeedStatsRow,
  type GlobalFeedBounds,
  type SiteChangeMarker,
} from "../coverage";

const toNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Global per-feed [first_height, last_height] bounds are shared across all ranges and cached for 5 minutes. */
const BOUNDS_CACHE_MS = 5 * 60_000;

interface BoundsCache {
  at: number;
  tip: number;
  promise: Promise<Map<string, GlobalFeedBounds>>;
  settled: Map<string, GlobalFeedBounds> | null;
}

const g = globalThis as unknown as { __coverageFeedBounds?: BoundsCache | null };

function getGlobalFeedBounds(tipHeight: number): Promise<Map<string, GlobalFeedBounds>> {
  const now = Date.now();
  const cur = g.__coverageFeedBounds;
  if (cur && cur.tip === tipHeight && now - cur.at <= BOUNDS_CACHE_MS) {
    return cur.settled ? Promise.resolve(cur.settled) : cur.promise;
  }
  const previous = cur?.tip === tipHeight ? cur.settled : null;
  const promise = getPgPool()
    .query<{ feed: string; first_height: number; last_height: number }>(
      `SELECT feed, min(height)::int AS first_height, max(height)::int AS last_height
         FROM template_set_feeds
        WHERE height <= $1
        GROUP BY feed`,
      [tipHeight],
    )
    .then(({ rows }) => {
      const m = new Map<string, GlobalFeedBounds>();
      for (const r of rows) {
        m.set(r.feed, { first_height: Number(r.first_height), last_height: Number(r.last_height) });
      }
      return m;
    });
  const entry: BoundsCache = { at: now, tip: tipHeight, promise, settled: previous };
  g.__coverageFeedBounds = entry;
  promise.then(
    (m) => {
      if (g.__coverageFeedBounds === entry) entry.settled = m;
    },
    () => {
      if (g.__coverageFeedBounds === entry) g.__coverageFeedBounds = null;
    },
  );
  return previous ? Promise.resolve(previous) : promise;
}

export async function getCoverageInputs(range: CoverageRange): Promise<CoverageInputs | null> {
  const pool = getPgPool();
  const {
    rows: [bounds],
  } = await pool.query<{ tip_height: number | null; min_counted: number | null; max_counted: number | null }>(
    `SELECT
       (SELECT max(height) FROM blocks_best)::int AS tip_height,
       (SELECT min(height) FROM template_set_heights)::int AS min_counted,
       (SELECT max(height) FROM template_set_heights)::int AS max_counted`,
  );

  if (
    bounds?.tip_height === null ||
    bounds?.tip_height === undefined ||
    bounds.min_counted === null ||
    bounds.min_counted === undefined ||
    bounds.max_counted === null ||
    bounds.max_counted === undefined
  ) {
    return null;
  }

  const tipHeight = Number(bounds.tip_height);
  const recordFrom = Number(bounds.min_counted);
  const maxCounted = Number(bounds.max_counted);
  const win = resolveCoverageWindow(range, tipHeight, recordFrom, maxCounted);
  if (!win) return null;

  const { requested_from, from_height, to_height, bucket_size } = win;

  // Fetch global feed bounds first so we know which feeds existed before from_height (for leading-gap detection).
  const globalBounds = await getGlobalFeedBounds(tipHeight);
  const preexistingFeeds: string[] = [];
  for (const [feed, b] of globalBounds) {
    if (b.first_height < from_height) preexistingFeeds.push(feed);
  }

  const [bucketsRes, outagesRes, feedBucketsRes, feedStatsRes, siteChangesRes] = await Promise.all([
    pool.query<{
      bucket: number;
      start_height: number;
      end_height: number;
      total_heights: number;
      counted_heights: number;
      covered_heights: number;
      templates: string;
      start_time_s: string | null;
      end_time_s: string | null;
    }>(
      `WITH gs AS (
         SELECT h, ((h - $1) / $3)::int AS bucket
           FROM generate_series($1::int, $2::int) AS h
       )
       SELECT gs.bucket,
              min(gs.h)::int AS start_height,
              max(gs.h)::int AS end_height,
              count(*)::int AS total_heights,
              count(tsh.height)::int AS counted_heights,
              count(*) FILTER (WHERE tsh.templates > 0)::int AS covered_heights,
              coalesce(sum(tsh.templates), 0)::bigint AS templates,
              min(extract(epoch FROM bb.block_time))::bigint AS start_time_s,
              max(extract(epoch FROM bb.block_time))::bigint AS end_time_s
         FROM gs
         LEFT JOIN template_set_heights tsh ON tsh.height = gs.h
         LEFT JOIN blocks_best bb ON bb.height = gs.h
        GROUP BY gs.bucket
        ORDER BY gs.bucket`,
      [from_height, to_height, bucket_size],
    ),

    pool.query<{
      start_height: number;
      end_height: number;
      missing_heights: number;
      start_time_s: string | null;
      end_time_s: string | null;
      all_uncounted: boolean;
      total_outages: number;
      longest_outage: number;
    }>(
      `WITH missing AS (
         SELECT gs AS height,
                (tsh.height IS NULL) AS uncounted,
                extract(epoch FROM bb.block_time)::bigint AS time_s,
                gs - row_number() OVER (ORDER BY gs) AS grp
           FROM generate_series($1::int, $2::int) AS gs
           LEFT JOIN template_set_heights tsh ON tsh.height = gs
           LEFT JOIN blocks_best bb ON bb.height = gs
          WHERE tsh.height IS NULL OR tsh.templates = 0
       ),
       runs AS (
         SELECT min(height)::int AS start_height,
                max(height)::int AS end_height,
                count(*)::int AS missing_heights,
                min(time_s)::bigint AS start_time_s,
                max(time_s)::bigint AS end_time_s,
                bool_and(uncounted) AS all_uncounted
           FROM missing
          GROUP BY grp
       ),
       ranked AS (
         SELECT *,
                count(*) OVER ()::int AS total_outages,
                max(missing_heights) OVER ()::int AS longest_outage,
                row_number() OVER (ORDER BY missing_heights DESC, start_height DESC) AS rn
           FROM runs
       )
       SELECT start_height, end_height, missing_heights, start_time_s, end_time_s, all_uncounted,
              total_outages, longest_outage
         FROM ranked
        WHERE rn <= $3
        ORDER BY start_height`,
      [from_height, to_height, MAX_OUTAGES],
    ),

    pool.query<{ feed: string; bucket: number; covered_heights: number; templates: string }>(
      `WITH per_height AS (
         SELECT tsf.height,
                tsf.feed,
                sum(tsf.templates)::bigint AS templates
           FROM template_set_feeds tsf
           JOIN template_set_heights tsh ON tsh.height = tsf.height
          WHERE tsf.height BETWEEN $1 AND $2
          GROUP BY tsf.height, tsf.feed
       )
       SELECT feed,
              ((height - $1) / $3)::int AS bucket,
              count(*)::int AS covered_heights,
              sum(templates)::bigint AS templates
         FROM per_height
        GROUP BY feed, 2
        ORDER BY feed, 2`,
      [from_height, to_height, bucket_size],
    ),

    pool.query<{
      feed: string;
      first_height: number;
      last_height: number;
      first_seq: number;
      last_seq: number;
      first_time_s: string | null;
      last_time_s: string | null;
      covered_heights: number;
      total_templates: string;
      total_counted: number;
      gap_count: number;
      longest_gap_heights: number;
      gaps: CoverageGap[];
    }>(
      `WITH counted AS (
         SELECT tsh.height,
                row_number() OVER (ORDER BY tsh.height)::int AS seq,
                extract(epoch FROM bb.block_time)::bigint AS time_s
           FROM template_set_heights tsh
           LEFT JOIN blocks_best bb ON bb.height = tsh.height
          WHERE tsh.height BETWEEN $1 AND $2
       ),
       max_seq AS (
         SELECT coalesce(max(seq), 0)::int AS total_counted FROM counted
       ),
       per_height AS (
         SELECT tsf.feed,
                c.height,
                c.seq,
                c.time_s,
                sum(tsf.templates)::bigint AS templates
           FROM template_set_feeds tsf
           JOIN counted c ON c.height = tsf.height
          WHERE tsf.height BETWEEN $1 AND $2
          GROUP BY tsf.feed, c.height, c.seq, c.time_s
       ),
       ordered AS (
         SELECT feed, height, seq, time_s, templates,
                lag(seq) OVER (PARTITION BY feed ORDER BY seq) AS prev_seq
           FROM per_height
       ),
       feed_stats AS (
         SELECT o.feed,
                min(o.height)::int AS first_height,
                max(o.height)::int AS last_height,
                min(o.seq)::int AS first_seq,
                max(o.seq)::int AS last_seq,
                min(o.time_s)::bigint AS first_time_s,
                max(o.time_s)::bigint AS last_time_s,
                count(*)::int AS covered_heights,
                sum(o.templates)::bigint AS total_templates
           FROM ordered o
          GROUP BY o.feed
       ),
       internal_gaps AS (
         SELECT feed,
                prev_seq + 1 AS gap_start_seq,
                seq - 1 AS gap_end_seq,
                (seq - prev_seq - 1)::int AS missing_heights
           FROM ordered
          WHERE prev_seq IS NOT NULL AND seq > prev_seq + 1
       ),
       leading_gaps AS (
         SELECT fs.feed,
                1 AS gap_start_seq,
                fs.first_seq - 1 AS gap_end_seq,
                (fs.first_seq - 1)::int AS missing_heights
           FROM feed_stats fs
          WHERE fs.first_seq > 1
            AND fs.feed = ANY($3::text[])
       ),
       all_gaps AS (
         SELECT * FROM internal_gaps
         UNION ALL
         SELECT * FROM leading_gaps
       ),
       gap_agg AS (
         SELECT feed,
                count(*)::int AS gap_count,
                coalesce(max(missing_heights), 0)::int AS longest_gap_heights
           FROM all_gaps
          GROUP BY feed
       ),
       top_gaps AS (
         SELECT g.feed,
                cs.height AS start_height,
                ce.height AS end_height,
                g.missing_heights,
                cs.time_s AS start_time_s,
                ce.time_s AS end_time_s,
                row_number() OVER (PARTITION BY g.feed ORDER BY g.missing_heights DESC, cs.height DESC) AS rn
           FROM all_gaps g
           JOIN counted cs ON cs.seq = g.gap_start_seq
           JOIN counted ce ON ce.seq = g.gap_end_seq
       ),
       top_gaps_json AS (
         SELECT feed,
                json_agg(
                  json_build_object(
                    'start_height', start_height,
                    'end_height', end_height,
                    'missing_heights', missing_heights,
                    'start_time_s', start_time_s,
                    'end_time_s', end_time_s
                  )
                  ORDER BY start_height
                ) AS gaps
           FROM top_gaps
          WHERE rn <= $4
          GROUP BY feed
       )
       SELECT fs.feed,
              fs.first_height,
              fs.last_height,
              fs.first_seq,
              fs.last_seq,
              fs.first_time_s,
              fs.last_time_s,
              fs.covered_heights,
              fs.total_templates,
              ms.total_counted,
              coalesce(ga.gap_count, 0)::int AS gap_count,
              coalesce(ga.longest_gap_heights, 0)::int AS longest_gap_heights,
              coalesce(tg.gaps, '[]'::json) AS gaps
         FROM feed_stats fs
         CROSS JOIN max_seq ms
         LEFT JOIN gap_agg ga ON ga.feed = fs.feed
         LEFT JOIN top_gaps_json tg ON tg.feed = fs.feed
        ORDER BY fs.feed`,
      [from_height, to_height, preexistingFeeds, MAX_GAPS_PER_FEED],
    ),

    pool.query<{ site: string; time_s: string; height: number | null }>(
      `WITH sites AS (
         SELECT site, min(first_seen_at) AS first_seen_at
           FROM sources
          WHERE first_seen_at IS NOT NULL
          GROUP BY site
       ),
       ranked AS (
         SELECT site, first_seen_at,
                row_number() OVER (ORDER BY first_seen_at, site) AS rn
           FROM sites
       )
       SELECT r.site,
              extract(epoch FROM r.first_seen_at)::bigint AS time_s,
              (SELECT bb.height
                 FROM blocks_best bb
                WHERE bb.height BETWEEN $1 AND $2
                  AND bb.block_time >= r.first_seen_at
                ORDER BY bb.height ASC
                LIMIT 1)::int AS height
         FROM ranked r
        WHERE r.rn > 1
        ORDER BY r.first_seen_at`,
      [from_height, to_height],
    ),
  ]);

  const buckets: CoverageBucket[] = bucketsRes.rows.map((r) => ({
    start_height: Number(r.start_height),
    end_height: Number(r.end_height),
    start_time_s: toNum(r.start_time_s),
    end_time_s: toNum(r.end_time_s),
    total_heights: Number(r.total_heights),
    counted_heights: Number(r.counted_heights),
    covered_heights: Number(r.covered_heights),
    templates: Number(r.templates),
  }));

  const outages: CoverageOutage[] = outagesRes.rows.map((r) => ({
    start_height: Number(r.start_height),
    end_height: Number(r.end_height),
    missing_heights: Number(r.missing_heights),
    start_time_s: toNum(r.start_time_s),
    end_time_s: toNum(r.end_time_s),
    all_uncounted: Boolean(r.all_uncounted),
  }));

  const outageCount = outagesRes.rows.length > 0 ? Number(outagesRes.rows[0].total_outages) : 0;
  const longestOutage = outagesRes.rows.length > 0 ? Number(outagesRes.rows[0].longest_outage) : 0;

  const feedBuckets: FeedBucketRow[] = feedBucketsRes.rows.map((r) => ({
    feed: r.feed,
    bucket: Number(r.bucket),
    covered_heights: Number(r.covered_heights),
    templates: Number(r.templates),
  }));

  const feedStats: FeedStatsRow[] = feedStatsRes.rows.map((r) => ({
    feed: r.feed,
    first_height: Number(r.first_height),
    last_height: Number(r.last_height),
    first_seq: Number(r.first_seq),
    last_seq: Number(r.last_seq),
    first_time_s: toNum(r.first_time_s),
    last_time_s: toNum(r.last_time_s),
    covered_heights: Number(r.covered_heights),
    total_templates: Number(r.total_templates),
    total_counted: Number(r.total_counted),
    gap_count: Number(r.gap_count),
    longest_gap_heights: Number(r.longest_gap_heights),
    gaps: Array.isArray(r.gaps)
      ? r.gaps.map((g) => ({
          start_height: Number(g.start_height),
          end_height: Number(g.end_height),
          missing_heights: Number(g.missing_heights),
          start_time_s: toNum(g.start_time_s),
          end_time_s: toNum(g.end_time_s),
        }))
      : [],
  }));

  // Keep only site additions whose timestamp falls strictly inside the displayed range's time span.
  const firstBucketTime = buckets.find((b) => b.start_time_s !== null)?.start_time_s ?? null;
  const lastBucketTime = [...buckets].reverse().find((b) => b.end_time_s !== null)?.end_time_s ?? null;
  const siteChanges: SiteChangeMarker[] = [];
  for (const r of siteChangesRes.rows) {
    const h = toNum(r.height);
    const t = toNum(r.time_s);
    if (h === null || t === null) continue;
    if (firstBucketTime !== null && t < firstBucketTime) continue;
    if (lastBucketTime !== null && t > lastBucketTime) continue;
    siteChanges.push({ site: r.site, height: h, time_s: t });
  }

  return {
    range,
    tip_height: tipHeight,
    record_from: recordFrom,
    requested_from,
    from_height,
    to_height,
    bucket_size,
    buckets,
    outages,
    outage_count: outageCount,
    longest_outage_heights: longestOutage,
    feed_stats: feedStats,
    feed_buckets: feedBuckets,
    global_bounds: globalBounds,
    site_changes: siteChanges,
  };
}
