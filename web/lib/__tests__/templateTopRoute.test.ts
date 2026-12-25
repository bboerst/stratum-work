/**
 * /api/template-top route: validation, disabled flag, range defaults, active-chain tip clamping, graceful 42P01
 * fallback, immutable per-height cache reuse across ranges, cache invalidation when `decoded_at` changes,
 * single-flight concurrency, and non-fatal chunk failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecodedHeightEntry, HeightTemplateTop } from "../templateTop";

const BASE_NOW_MS = Date.UTC(2026, 11, 24, 18, 0, 0);

const mocks = vi.hoisted(() => {
  const decodedAtOverride = new Map<number, number>();
  return {
    enabled: true,
    tip: 981_490 as number | null,
    bounds: { min_height: 976_038 as number | null, max_height: 981_490 as number | null },
    boundsError: null as (Error & { code?: string }) | null,
    decodedAtOverride,
    decodedHeights: vi.fn<(from: number, to: number) => Promise<DecodedHeightEntry[]>>(async (from, to) =>
      Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => {
        const height = from + i;
        return { height, decoded_at_ms: decodedAtOverride.get(height) ?? BASE_NOW_MS - 3_600_000 };
      }),
    ),
    loadChunk: vi.fn<(from: number, to: number, decoded: readonly number[], timeoutMs?: number) => Promise<HeightTemplateTop[]>>(
      async (_from, _to, decoded) =>
        decoded.map((h) => ({
          height: h,
          ref_time_ms: BASE_NOW_MS - (981_490 - h) * 600_000,
          node_ref: { 1: 30, 3: 20, 7: 14, 15: 10 },
          feeds: [
            {
              feed: "Feed A",
              sets: 2,
              pos1_not_in_mempool: 0,
              verified: { 1: 2, 3: 2, 7: 1, 15: 1 },
              missing_fee: { 1: 0, 3: 0, 7: 0, 15: 0 },
              rates: { 1: [30, 10], 3: [20, 19], 7: [14], 15: [10] },
            },
          ],
        })),
    ),
  };
});

vi.mock("../db/blocks", () => ({ get enableHistoricalData() { return mocks.enabled; } }));
vi.mock("../db/unknown-parents", () => ({ getBestTipHeight: vi.fn(async () => mocks.tip) }));
vi.mock("../db/template-top", () => ({
  CHUNK_HEIGHTS: 24,
  CHUNK_TIMEOUT_MS: 15_000,
  getDecodeBounds: vi.fn(async () => {
    if (mocks.boundsError) throw mocks.boundsError;
    return mocks.bounds;
  }),
  getDecodedHeights: mocks.decodedHeights,
  loadTemplateTopChunk: mocks.loadChunk,
}));

const req = (qs = "") => new Request(`http://localhost/api/template-top${qs ? `?${qs}` : ""}`);

async function loadGet() {
  const g = globalThis as Record<string, unknown>;
  delete g.__templateTop;
  vi.resetModules();
  return (await import("../../app/api/template-top/route")).GET;
}

describe("GET /api/template-top", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.enabled = true;
    mocks.tip = 981_490;
    mocks.bounds = { min_height: 976_038, max_height: 981_490 };
    mocks.boundsError = null;
    mocks.decodedAtOverride.clear();
    mocks.decodedHeights.mockClear();
    mocks.loadChunk.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports disabled when historical data is off", async () => {
    mocks.enabled = false;
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false, supported: false });
  });

  it("rejects invalid range parameters", async () => {
    const GET = await loadGet();
    expect((await GET(req("range=99"))).status).toBe(400);
    expect((await GET(req("range=abc"))).status).toBe(400);
    expect((await GET(req("range=-36"))).status).toBe(400);
  });

  it("handles missing template_decode_heights table (42P01) cleanly", async () => {
    mocks.boundsError = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ enabled: true, supported: true, complete: true, feeds: [], heights: [] });
  });

  it("clamps strictly to active-chain tip and chunks reads to <= 24 heights", async () => {
    mocks.tip = 981_480;
    mocks.bounds = { min_height: 976_038, max_height: 981_490 };
    const GET = await loadGet();
    const res = await GET(req("range=36"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    const body = await res.json();
    expect(body.to_height).toBe(981_480);
    expect(body.from_height).toBe(981_445);
    expect(body.complete).toBe(true);
    expect(body.feeds).toHaveLength(1);
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);
    for (const [from, to] of mocks.loadChunk.mock.calls) {
      expect(to - from + 1).toBeLessThanOrEqual(24);
    }
  });

  it("reuses cached closed heights when expanding from 36 to 144 blocks", async () => {
    const GET = await loadGet();
    await GET(req("range=36"));
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);
    mocks.loadChunk.mockClear();

    const res = await GET(req("range=144"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totals.heights_loaded).toBe(144);
    // Only the remaining 108 older heights (5 chunks of <= 24) should be queried
    expect(mocks.loadChunk).toHaveBeenCalledTimes(5);
    const queried = mocks.loadChunk.mock.calls.flatMap((c) => c[2]);
    expect(queried).toHaveLength(108);
    expect(Math.max(...queried)).toBe(981_490 - 36);
  });

  it("invalidates and reloads a cached height when template_decode_heights.decoded_at changes", async () => {
    const GET = await loadGet();
    await GET(req("range=36"));
    mocks.loadChunk.mockClear();

    // Re-decode height 981_490 with a newer decoded_at timestamp and advance past SUMMARY_MS (60 s)
    mocks.decodedAtOverride.set(981_490, BASE_NOW_MS + 120_000);
    vi.setSystemTime(BASE_NOW_MS + 120_000);
    // SWR refresh triggers in background on stale hit; flush microtasks then read fresh summary
    await GET(req("range=36"));
    await vi.runOnlyPendingTimersAsync();

    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);
    expect(mocks.loadChunk.mock.calls[0][2]).toEqual([981_490]);
  });

  it("single-flights concurrent cold requests without stampeding the DB pool", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mocks.loadChunk.mockImplementationOnce(async (_f, _t, decoded) => {
      await gate;
      return decoded.map((h) => ({
        height: h,
        ref_time_ms: BASE_NOW_MS,
        node_ref: { 1: 20, 3: 15, 7: 10, 15: 5 },
        feeds: [],
      }));
    });
    const GET = await loadGet();
    const pending = Promise.all([GET(req("range=36")), GET(req("range=36")), GET(req("range=36"))]);
    release();
    const responses = await pending;
    expect(responses.every((r) => r.status === 200)).toBe(true);
    // 36 heights = 2 chunks total across all 3 concurrent requests
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);
  });

  it("returns complete: true and Cache-Control when a smaller range is fully cached while a wider range is still warming", async () => {
    let releaseChunk2!: () => void;
    let releaseChunk3!: () => void;
    const chunk2Gate = new Promise<void>((r) => { releaseChunk2 = r; });
    const chunk3Gate = new Promise<void>((r) => { releaseChunk3 = r; });
    let call = 0;

    const makeRows = (decoded: readonly number[]): HeightTemplateTop[] =>
      decoded.map((h) => ({
        height: h,
        ref_time_ms: BASE_NOW_MS - (981_490 - h) * 600_000,
        node_ref: { 1: 30, 3: 20, 7: 14, 15: 10 },
        feeds: [],
      }));

    const prevImpl = mocks.loadChunk.getMockImplementation();
    mocks.loadChunk.mockImplementation(async (_from, _to, decoded) => {
      call += 1;
      if (call === 2) await chunk2Gate;
      if (call === 3) await chunk3Gate;
      return makeRows(decoded);
    });

    try {
      const GET = await loadGet();

      // Start range=144 cold: chunk 1 (newest 24 heights) finishes immediately, chunk 2 pauses on chunk2Gate.
      const widePromise = GET(req("range=144"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Start range=36 while only 24 of its 36 heights are cached, so it waits on st.inflight.
      const narrowPromise = GET(req("range=36"));
      await Promise.resolve();
      await Promise.resolve();

      // Finish chunk 2 so all 36 heights for range=36 are now in st.heights, while chunk 3 (older heights)
      // stays blocked past COLD_WAIT_MS.
      releaseChunk2();
      await vi.advanceTimersByTimeAsync(4_500);

      const narrowRes = await narrowPromise;
      expect(narrowRes.status).toBe(200);
      expect(narrowRes.headers.get("Cache-Control")).toBe("public, max-age=60");
      const narrowBody = await narrowRes.json();
      expect(narrowBody.complete).toBe(true);
      expect(narrowBody.totals.heights_decoded).toBe(36);
      expect(narrowBody.totals.heights_loaded).toBe(36);

      const wideRes = await widePromise;
      expect(wideRes.status).toBe(200);
      expect(wideRes.headers.get("Cache-Control")).toBe("no-store");
      expect((await wideRes.json()).complete).toBe(false);

      // Unblock background chunk 3 so the single-flight chain finishes cleanly.
      releaseChunk3();
      await vi.runOnlyPendingTimersAsync();
    } finally {
      if (prevImpl) mocks.loadChunk.mockImplementation(prevImpl);
    }
  });

  it("returns 200 with complete: false and no-store on chunk failure, then recovers on retry", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.loadChunk.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
      const GET = await loadGet();
      const degraded = await GET(req("range=36"));
      expect(degraded.status).toBe(200);
      expect(degraded.headers.get("Cache-Control")).toBe("no-store");
      const degradedBody = await degraded.json();
      expect(degradedBody.complete).toBe(false);

      // Next request retries cleanly because degraded response was not pinned in SWR cache
      const recovered = await GET(req("range=36"));
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get("Cache-Control")).toContain("max-age=60");
      expect((await recovered.json()).complete).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });
});
