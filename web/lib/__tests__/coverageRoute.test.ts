/**
 * /api/coverage route SWR cache TTLs: 60 s for bounded ranges (144/2016/10080) and 300 s (5 min) for range=all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoverageInputs, CoverageRange } from "../coverage";

const BASE_NOW_MS = Date.UTC(2026, 11, 25, 0, 0, 0);

function sampleInputs(range: CoverageRange): CoverageInputs {
  return {
    range,
    tip_height: 981_490,
    record_from: 981_400,
    requested_from: 981_400,
    from_height: 981_490,
    to_height: 981_490,
    bucket_size: 1,
    buckets: [
      {
        start_height: 981_490,
        end_height: 981_490,
        start_time_s: 1_790_000_000,
        end_time_s: 1_790_000_000,
        total_heights: 1,
        counted_heights: 1,
        covered_heights: 1,
        templates: 10,
      },
    ],
    outages: [],
    outage_count: 0,
    outage_run_count: 0,
    longest_outage_heights: 0,
    feed_stats: [
      {
        feed: "Feed A",
        first_height: 981_490,
        last_height: 981_490,
        first_seq: 1,
        last_seq: 1,
        first_time_s: 1_790_000_000,
        last_time_s: 1_790_000_000,
        covered_heights: 1,
        total_templates: 10,
        total_counted: 1,
        gap_count: 0,
        longest_gap_heights: 0,
        start_bucket_counted: 1,
        end_bucket_counted: 1,
        gaps: [],
      },
    ],
    feed_buckets: [{ feed: "Feed A", bucket: 0, covered_heights: 1, templates: 10 }],
    global_bounds: new Map([["Feed A", { first_height: 981_400, last_height: 981_490 }]]),
    site_changes: [],
  };
}

const mocks = vi.hoisted(() => ({
  getCoverageInputs: vi.fn<(range: CoverageRange) => Promise<CoverageInputs | null>>(async (range) =>
    sampleInputs(range),
  ),
}));

vi.mock("../db/blocks", () => ({ enableHistoricalData: true }));
vi.mock("../db/coverage", () => ({ getCoverageInputs: mocks.getCoverageInputs }));

const req = (qs = "") => new Request(`http://localhost/api/coverage${qs ? `?${qs}` : ""}`);

async function loadGet() {
  delete (globalThis as Record<string, unknown>).__coverage;
  vi.resetModules();
  return (await import("../../app/api/coverage/route")).GET;
}

describe("GET /api/coverage SWR cache TTL", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.getCoverageInputs.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refreshes bounded ranges after 60 s", async () => {
    const GET = await loadGet();
    expect((await GET(req("range=144"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 59_000);
    expect((await GET(req("range=144"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 61_000);
    expect((await GET(req("range=144"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(2);
  });

  it("keeps range=all warm for 300 s (5 min) before triggering SWR refresh", async () => {
    const GET = await loadGet();
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 61_000);
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 299_000);
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 301_000);
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getCoverageInputs).toHaveBeenCalledTimes(2);
  });
});
