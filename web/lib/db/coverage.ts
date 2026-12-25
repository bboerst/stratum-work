/**
 * Postgres reads behind /api/coverage (lib/coverage.ts shapes the response; docs/methodology.md, "Collection
 * coverage"). All aggregation and bucketing runs in SQL over `template_set_heights`, `template_set_feeds`,
 * `blocks_best`, and `sources` (for optional direct-collector site-change markers), so Node receives only <= 300
 * buckets and capped gap intervals per feed, never hundreds of thousands of raw rows.
 *
 * Queries run sequentially using a single scan of `template_set_heights` + `blocks_best` (buckets + outages) and a
 * single scan of `template_set_feeds` (per-feed stats + buckets + top gaps), keeping connection usage to 1 slot of
 * the `max: 5` PG pool even on `range=all`.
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

interface RawBucketJson {
  start_height: number;
  end_height: number;
  start_time_s: number | null;
  end_time_s: number | null;
  total_heights: number;
  counted_heights: number;
  covered_heights: number;
  templates: number;
}

interface RawOutageJson {
  start_height: number;
  end_height: number;
  missing_heights: number;
  start_time_s: number | null;
  end_time_s: number | null;
  all_uncounted: boolean;
}

interface RawFeedBucketJson {
  b: number;
  c: number;
  t: number;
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

  // Fetch global feed bounds (5-min cached) so we know preexisting feeds for leading gaps and silent-window feeds.
  const globalBounds = await getGlobalFeedBounds(tipHeight);
  const preexistingFeeds: string[] = [];
  for (const [feed, b] of globalBounds) {
    if (b.first_height < from_height) preexistingFeeds.push(feed);
  }

  // 1. Single scan of generate_series + template_set_heights + blocks_best for All-feeds buckets AND split outage/uncounted runs.
  const allFeedsRes = await pool.query<{
    buckets: RawBucketJson[];
    outages: RawOutageJson[];
    outage_count: number;
    outage_run_count: number;
    longest_outage: number;
  }>(
    `WITH heights AS (
       SELECT gs AS height,
              ((gs - $1) / $3)::int AS bucket,
              (tsh.height IS NULL) AS uncounted,
              tsh.templates,
              extract(epoch FROM bb.block_time)::bigint AS time_s
         FROM generate_series($1::int, $2::int) AS gs
         LEFT JOIN template_set_heights tsh ON tsh.height = gs
         LEFT JOIN blocks_best bb ON bb.height = gs
     ),
     bucket_rows AS (
       SELECT bucket,
              min(height)::int AS start_height,
              max(height)::int AS end_height,
              count(*)::int AS total_heights,
              count(*) FILTER (WHERE NOT uncounted)::int AS counted_heights,
              count(*) FILTER (WHERE templates > 0)::int AS covered_heights,
              coalesce(sum(templates), 0)::bigint AS templates,
              min(time_s)::bigint AS start_time_s,
              max(time_s)::bigint AS end_time_s
         FROM heights
        GROUP BY bucket
     ),
     missing AS (
       SELECT height,
              uncounted,
              time_s,
              height - row_number() OVER (PARTITION BY uncounted ORDER BY height) AS grp
         FROM heights
        WHERE uncounted OR templates = 0
     ),
     runs AS (
       SELECT min(height)::int AS start_height,
              max(height)::int AS end_height,
              count(*)::int AS missing_heights,
              min(time_s)::bigint AS start_time_s,
              max(time_s)::bigint AS end_time_s,
              uncounted AS all_uncounted
         FROM missing
        GROUP BY uncounted, grp
     ),
     ranked AS (
       SELECT *,
              row_number() OVER (ORDER BY all_uncounted ASC, missing_heights DESC, start_height DESC) AS rn
         FROM runs
     )
     SELECT
       coalesce(
         (SELECT json_agg(
            json_build_object(
              'start_height', start_height,
              'end_height', end_height,
              'start_time_s', start_time_s,
              'end_time_s', end_time_s,
              'total_heights', total_heights,
              'counted_heights', counted_heights,
              'covered_heights', covered_heights,
              'templates', templates
            ) ORDER BY bucket
          ) FROM bucket_rows),
         '[]'::json
       ) AS buckets,
       coalesce(
         (SELECT json_agg(
            json_build_object(
              'start_height', start_height,
              'end_height', end_height,
              'missing_heights', missing_heights,
              'start_time_s', start_time_s,
              'end_time_s', end_time_s,
              'all_uncounted', all_uncounted
            ) ORDER BY start_height
          ) FROM ranked WHERE rn <= $4),
         '[]'::json
       ) AS outages,
       coalesce((SELECT count(*)::int FROM runs WHERE NOT all_uncounted), 0) AS outage_count,
       coalesce((SELECT count(*)::int FROM runs), 0) AS outage_run_count,
       coalesce((SELECT max(missing_heights)::int FROM runs WHERE NOT all_uncounted), 0) AS longest_outage`,
    [from_height, to_height, bucket_size, MAX_OUTAGES],
  );

  // 2. Single scan of template_set_feeds for per-feed stats, per-feed bucket counts, and top-N exact gaps.
  const feedStatsRes = await pool.query<{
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
    start_bucket_counted: number;
    end_bucket_counted: number;
    gaps: CoverageGap[];
    buckets: RawFeedBucketJson[];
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
     feed_bucket_agg AS (
       SELECT feed,
              ((height - $1) / $3)::int AS bucket,
              count(*)::int AS covered_heights,
              sum(templates)::bigint AS templates
         FROM per_height
        GROUP BY feed, 2
     ),
     feed_buckets_json AS (
       SELECT feed,
              json_agg(
                json_build_object('b', bucket, 'c', covered_heights, 't', templates)
                ORDER BY bucket
              ) AS buckets
         FROM feed_bucket_agg
        GROUP BY feed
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
          AND fs.feed = ANY($4::text[])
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
        WHERE rn <= $5
        GROUP BY feed
     ),
     feed_span AS (
       SELECT fs.*,
              CASE WHEN fs.feed = ANY($4::text[]) THEN $1 ELSE fs.first_height END AS span_start,
              fs.last_height AS span_end,
              ((CASE WHEN fs.feed = ANY($4::text[]) THEN $1 ELSE fs.first_height END - $1) / $3)::int AS start_bucket,
              ((fs.last_height - $1) / $3)::int AS end_bucket
         FROM feed_stats fs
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
            (SELECT count(*)::int FROM counted c
              WHERE c.height BETWEEN GREATEST($1 + fs.start_bucket * $3, fs.span_start)
                                 AND LEAST($2, $1 + (fs.start_bucket + 1) * $3 - 1, fs.span_end)) AS start_bucket_counted,
            (SELECT count(*)::int FROM counted c
              WHERE c.height BETWEEN GREATEST($1 + fs.end_bucket * $3, fs.span_start)
                                 AND LEAST($2, $1 + (fs.end_bucket + 1) * $3 - 1, fs.span_end)) AS end_bucket_counted,
            coalesce(tg.gaps, '[]'::json) AS gaps,
            coalesce(fb.buckets, '[]'::json) AS buckets
       FROM feed_span fs
       CROSS JOIN max_seq ms
       LEFT JOIN gap_agg ga ON ga.feed = fs.feed
       LEFT JOIN top_gaps_json tg ON tg.feed = fs.feed
       LEFT JOIN feed_buckets_json fb ON fb.feed = fs.feed
      ORDER BY fs.feed`,
    [from_height, to_height, bucket_size, preexistingFeeds, MAX_GAPS_PER_FEED],
  );

  // 3. Tiny scan of primary direct collector sites (excluding 'vpn' and 'relay' kinds) for site-change markers.
  const siteChangesRes = await pool.query<{ site: string; time_s: string; height: number | null }>(
    `WITH sites AS (
       SELECT site, min(first_seen_at) AS first_seen_at
         FROM sources
        WHERE first_seen_at IS NOT NULL
          AND (kind IS NULL OR kind NOT IN ('vpn', 'relay'))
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
  );

  const allRow = allFeedsRes.rows[0];
  const buckets: CoverageBucket[] = (Array.isArray(allRow?.buckets) ? allRow.buckets : []).map((r) => ({
    start_height: Number(r.start_height),
    end_height: Number(r.end_height),
    start_time_s: toNum(r.start_time_s),
    end_time_s: toNum(r.end_time_s),
    total_heights: Number(r.total_heights),
    counted_heights: Number(r.counted_heights),
    covered_heights: Number(r.covered_heights),
    templates: Number(r.templates),
  }));

  const outages: CoverageOutage[] = (Array.isArray(allRow?.outages) ? allRow.outages : []).map((r) => ({
    start_height: Number(r.start_height),
    end_height: Number(r.end_height),
    missing_heights: Number(r.missing_heights),
    start_time_s: toNum(r.start_time_s),
    end_time_s: toNum(r.end_time_s),
    all_uncounted: Boolean(r.all_uncounted),
  }));

  const outageCount = Number(allRow?.outage_count ?? 0);
  const outageRunCount = Number(allRow?.outage_run_count ?? outages.length);
  const longestOutage = Number(allRow?.longest_outage ?? 0);

  const feedBuckets: FeedBucketRow[] = [];
  const feedStats: FeedStatsRow[] = feedStatsRes.rows.map((r) => {
    if (Array.isArray(r.buckets)) {
      for (const b of r.buckets) {
        feedBuckets.push({
          feed: r.feed,
          bucket: Number(b.b),
          covered_heights: Number(b.c),
          templates: Number(b.t),
        });
      }
    }
    return {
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
      start_bucket_counted: Number(r.start_bucket_counted),
      end_bucket_counted: Number(r.end_bucket_counted),
      gaps: Array.isArray(r.gaps)
        ? r.gaps.map((gap) => ({
            start_height: Number(gap.start_height),
            end_height: Number(gap.end_height),
            missing_heights: Number(gap.missing_heights),
            start_time_s: toNum(gap.start_time_s),
            end_time_s: toNum(gap.end_time_s),
          }))
        : [],
    };
  });

  // Keep only direct-collector site additions whose timestamp falls strictly inside the displayed range's time span.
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
    outage_run_count: outageRunCount,
    longest_outage_heights: longestOutage,
    feed_stats: feedStats,
    feed_buckets: feedBuckets,
    global_bounds: globalBounds,
    site_changes: siteChanges,
  };
}
