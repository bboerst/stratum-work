import { NextResponse } from "next/server";
// Relative imports so the route can be unit-tested (lib/__tests__/pgCoverage.test.ts)
import { enableHistoricalData } from "../../../lib/db/blocks";
import { getCoverageInputs } from "../../../lib/db/coverage";
import {
  COVERAGE_RANGES,
  DEFAULT_COVERAGE_RANGE,
  assembleCoverage,
  isCoverageRange,
  type CoverageRange,
  type CoverageResponse,
} from "../../../lib/coverage";

export const dynamic = "force-dynamic";

/**
 * Collection coverage per feed, for the /v/coverage visual (#147; lib/coverage.ts; docs/methodology.md, "Collection
 * coverage"):
 *
 *   GET /api/coverage[?range=144|2016|10080|all]
 *       { range, tip_height, record_from, requested_from, from_height, to_height, bucket_size, total_feeds_in_history,
 *         all_feeds: { total_heights, counted_heights, covered_heights, uncounted_heights, coverage_pct, outage_count,
 *                      longest_outage_heights, outages },
 *         buckets: [{ start_height, end_height, start_time_s, end_time_s, total_heights, counted_heights,
 *                     covered_heights, templates }],
 *         feeds: [{ feed, first_height, last_height, global_first_height, global_last_height, first_time_s, last_time_s,
 *                   covered_heights, total_heights_in_span, coverage_pct, total_templates, gap_count,
 *                   longest_gap_heights, trailing_silent_heights, bucket_covered, bucket_templates, gaps }],
 *         site_changes: [{ site, height, time_s }],
 *         generated_at (ms) }
 *       404 while nothing is counted yet, or with historical data disabled.
 *
 * Only closed historical heights at or below our active-chain tip are served, so excluded pools count here like any
 * other feed (docs/methodology.md, "Pools excluded from the live site"). Cached per range with single-flight
 * stale-while-revalidate (CACHE_MS for bounded ranges; CACHE_ALL_MS for range=all).
 */
const CACHE_MS = 60_000;
const CACHE_ALL_MS = 300_000;

interface Entry {
  at: number;
  promise: Promise<CoverageResponse | null>;
  settled: CoverageResponse | null;
}

const store = globalThis as unknown as { __coverage?: Map<CoverageRange, Entry | null> };
const cache = (store.__coverage ??= new Map());

function refresh(range: CoverageRange, now: number): Entry {
  const previous = cache.get(range)?.settled ?? null;
  const promise = getCoverageInputs(range).then((inputs) => (inputs ? assembleCoverage(inputs) : null));
  const entry: Entry = { at: now, settled: previous, promise };
  cache.set(range, entry);
  promise.then(
    (result) => {
      if (cache.get(range) === entry) entry.settled = result;
    },
    () => {
      if (cache.get(range) === entry) {
        cache.set(range, previous ? { at: 0, promise: Promise.resolve(previous), settled: previous } : null);
      }
    },
  );
  return entry;
}

export async function GET(request: Request) {
  if (!enableHistoricalData) return NextResponse.json({ error: "historical data is disabled" }, { status: 404 });
  const rawRange = new URL(request.url).searchParams.get("range") ?? DEFAULT_COVERAGE_RANGE;
  if (!isCoverageRange(rawRange)) {
    return NextResponse.json({ error: `range must be one of ${COVERAGE_RANGES.join(", ")}` }, { status: 400 });
  }
  try {
    const now = Date.now();
    const ttlMs = rawRange === "all" ? CACHE_ALL_MS : CACHE_MS;
    const current = cache.get(rawRange);
    const entry = !current || now - current.at > ttlMs ? refresh(rawRange, now) : current;
    const body = entry.settled ?? (await entry.promise);
    if (!body) return NextResponse.json({ error: "no transaction sets counted yet" }, { status: 404 });
    return NextResponse.json(body, { headers: { "Cache-Control": "public, max-age=60" } });
  } catch (error: unknown) {
    // tables not created yet (migration pending): treat as nothing counted yet
    if ((error as { code?: string })?.code === "42P01") {
      return NextResponse.json({ error: "no transaction sets counted yet" }, { status: 404 });
    }
    console.error("Error reading collection coverage:", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}
