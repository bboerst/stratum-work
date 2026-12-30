/**
 * /api/delivery-spread route tests: validation, disabled flag, fail-closed unknown/empty tip, graceful 42P01/42883
 * handling, <= 24-height chunking, per-height cache reuse across windows (24 -> 72 -> 144), closed vs open height TTL,
 * single-flight warmup deduplication across overlapping polls, and 15 s failure cooldown (503 cold / 200 partial).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeightDeliveryData } from "../deliverySpread";

const BASE_NOW_MS = Date.UTC(2026, 11, 30, 12, 0, 0);
const BASE_US = BASE_NOW_MS * 1000;

function mkChunkRows(from: number, to: number, tip: number, openTip: boolean): HeightDeliveryData[] {
  const out: HeightDeliveryData[] = [];
  for (let h = from; h <= to; h++) {
    out.push({
      height: h,
      final: !(openTip && h === tip),
      vpn_sources_by_pool: { "Pool A": [99] },
      rows: [
        {
          height: h,
          source_id: 1,
          pool: "Pool A",
          site: "site-1",
          replica: "0",
          label: "a",
          received_us: BASE_US - (tip - h) * 600_000_000,
          clean_jobs: true,
          latency_ms: 5,
          is_empty: false,
          tpl_key: "same",
          prev_active: true,
        },
        {
          height: h,
          source_id: 2,
          pool: "Pool A",
          site: "site-1",
          replica: "1",
          label: "b",
          received_us: BASE_US - (tip - h) * 600_000_000 + 35_000,
          clean_jobs: true,
          latency_ms: 5,
          is_empty: false,
          tpl_key: "same",
          prev_active: true,
        },
      ],
    });
  }
  return out;
}

const mocks = vi.hoisted(() => {
  const state = {
    enabled: true,
    tip: 982_000 as number | null,
    openTip: false,
    chunkError: null as (Error & { code?: string }) | null,
    loadChunk: vi.fn<(from: number, to: number, tip: number, timeoutMs?: number) => Promise<HeightDeliveryData[]>>(),
  };
  return state;
});

vi.mock("../db/blocks", () => ({ get enableHistoricalData() { return mocks.enabled; } }));
vi.mock("../db/unknown-parents", () => ({ getBestTipHeight: vi.fn(async () => mocks.tip) }));
vi.mock("../db/delivery-spread", () => ({
  CHUNK_HEIGHTS: 24,
  CHUNK_TIMEOUT_MS: 15_000,
  loadDeliverySpreadChunk: mocks.loadChunk,
}));

const req = (qs = "") => new Request(`http://localhost/api/delivery-spread${qs ? `?${qs}` : ""}`);

async function loadGet() {
  const g = globalThis as Record<string, unknown>;
  delete g.__deliverySpread;
  vi.resetModules();
  return (await import("../../app/api/delivery-spread/route")).GET;
}

describe("GET /api/delivery-spread", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.enabled = true;
    mocks.tip = 982_000;
    mocks.openTip = false;
    mocks.chunkError = null;
    mocks.loadChunk.mockReset();
    mocks.loadChunk.mockImplementation(async (from, to, tip) => {
      if (mocks.chunkError) throw mocks.chunkError;
      return mkChunkRows(from, to, tip, mocks.openTip);
    });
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
    expect(mocks.loadChunk).not.toHaveBeenCalled();
  });

  it("rejects invalid n parameters with 400", async () => {
    const GET = await loadGet();
    expect((await GET(req("n=50"))).status).toBe(400);
    expect((await GET(req("n=abc"))).status).toBe(400);
    expect((await GET(req("n=-24"))).status).toBe(400);
  });

  it("fails closed on empty DB / unknown tip without querying templates", async () => {
    mocks.tip = null;
    const GET = await loadGet();
    const res = await GET(req("n=24"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      enabled: true,
      supported: true,
      tip_height: null,
      from_height: null,
      to_height: null,
      complete: true,
      pools: [],
      single_connection_feeds: [],
      uncomparable_multi_feeds: [],
    });
    expect(mocks.loadChunk).not.toHaveBeenCalled();
  });

  it("handles missing DB functions/tables (42P01/42883) cleanly with 200 empty response", async () => {
    mocks.chunkError = Object.assign(new Error("function timing_source does not exist"), { code: "42883" });
    const GET = await loadGet();
    const res = await GET(req("n=24"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ enabled: true, supported: true, complete: true, pools: [] });
  });

  it("defaults to n=72, clamps strictly <= tip, and chunks into <= 24-height reads", async () => {
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    const body = await res.json();
    expect(body.window).toBe(72);
    expect(body.to_height).toBe(982_000);
    expect(body.from_height).toBe(982_000 - 71);
    expect(body.complete).toBe(true);
    expect(body.load_error).toBeNull();
    expect(body.pools).toHaveLength(1);
    expect(body.pools[0].raw.all.spread_median_ms).toBe(35);
    expect(body.vpn_connections_excluded).toBe(1);
    expect(mocks.loadChunk).toHaveBeenCalledTimes(3);
    for (const [from, to, tip] of mocks.loadChunk.mock.calls) {
      expect(to - from + 1).toBeLessThanOrEqual(24);
      expect(to).toBeLessThanOrEqual(tip);
    }
  });

  it("reuses cached closed heights when expanding from 24 to 72 blocks", async () => {
    const GET = await loadGet();
    await GET(req("n=24"));
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);
    mocks.loadChunk.mockClear();

    const res = await GET(req("n=72"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.heights_loaded).toBe(72);
    // Only the 48 older heights (2 chunks of 24) should be loaded
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);
    for (const [, to] of mocks.loadChunk.mock.calls) {
      expect(to).toBeLessThanOrEqual(982_000 - 24);
    }
  });

  it("refreshes open heights after TTL while keeping closed heights cached", async () => {
    mocks.openTip = true;
    const GET = await loadGet();
    await GET(req("n=24"));
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);
    mocks.loadChunk.mockClear();

    vi.setSystemTime(BASE_NOW_MS + 90_000);
    await GET(req("n=24"));
    await vi.runOnlyPendingTimersAsync();
    // Only the single open tip height should be re-queried
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);
    expect(mocks.loadChunk.mock.calls[0].slice(0, 2)).toEqual([982_000, 982_000]);
  });

  it("deduplicates overlapping polls onto the active in-flight warmup without triggering duplicate DB reads", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mocks.loadChunk.mockImplementationOnce(async (from, to, tip) => {
      await gate;
      return mkChunkRows(from, to, tip, false);
    });

    const GET = await loadGet();
    // First cold request waits up to COLD_WAIT_MS (4.5 s) then returns complete:false while warmup keeps running.
    const p1 = GET(req("n=24"));
    await vi.advanceTimersByTimeAsync(4_600);
    const r1 = await p1;
    expect(r1.status).toBe(200);
    const b1 = await r1.json();
    expect(b1.complete).toBe(false);
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);

    // Client polls 3 s later while the first warmup is still in flight: MUST await the same warmup, NOT start another!
    const p2 = GET(req("n=24"));
    release();
    const r2 = await p2;
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2.complete).toBe(true);
    expect(b2.heights_loaded).toBe(24);
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);
  });

  it("returns 503 on cold failure and enforces a 15 s cooldown so repeated requests do not each hit the DB", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.chunkError = new Error("statement timeout");
    const GET = await loadGet();

    const r1 = await GET(req("n=24"));
    expect(r1.status).toBe(503);
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    const b1 = await r1.json();
    expect(b1.load_error).toContain("Database temporarily busy");
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);

    // Repeated requests inside the 15 s cooldown must NOT touch the DB
    vi.setSystemTime(BASE_NOW_MS + 3_000);
    const r2 = await GET(req("n=24"));
    expect(r2.status).toBe(503);
    vi.setSystemTime(BASE_NOW_MS + 10_000);
    const r3 = await GET(req("n=24"));
    expect(r3.status).toBe(503);
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);

    // After the 15 s cooldown expires, DB recovers cleanly
    mocks.chunkError = null;
    vi.setSystemTime(BASE_NOW_MS + 16_000);
    const r4 = await GET(req("n=24"));
    expect(r4.status).toBe(200);
    const b4 = await r4.json();
    expect(b4.complete).toBe(true);
    expect(b4.load_error).toBeNull();
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);
    errSpy.mockRestore();
  });

  it("returns 200 with partial data, load_error, and no-store when an older chunk fails after newer heights loaded", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.loadChunk
      .mockImplementationOnce(async (from, to, tip) => mkChunkRows(from, to, tip, false))
      .mockRejectedValueOnce(new Error("statement timeout"));

    const GET = await loadGet();
    const r1 = await GET(req("n=72"));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    const b1 = await r1.json();
    expect(b1.complete).toBe(false);
    expect(b1.heights_loaded).toBe(24);
    expect(b1.load_error).toContain("Database temporarily busy");
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);

    // A follow-up request inside the 15 s cooldown returns the partial data + load_error without hitting the DB again
    vi.setSystemTime(BASE_NOW_MS + 4_000);
    const r2 = await GET(req("n=72"));
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2.heights_loaded).toBe(24);
    expect(b2.load_error).toContain("Database temporarily busy");
    expect(mocks.loadChunk).toHaveBeenCalledTimes(2);
    errSpy.mockRestore();
  });
});
