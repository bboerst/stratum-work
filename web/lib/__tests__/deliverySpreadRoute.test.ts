/**
 * /api/delivery-spread route tests: validation, disabled flag, fail-closed unknown/empty tip, graceful 42P01/42883
 * handling, <= 24-height chunking, per-height cache reuse across windows (24 -> 72 -> 144), closed vs open height TTL,
 * single-flight concurrency, and non-fatal chunk error handling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HeightDeliveryData } from "../deliverySpread";

const BASE_NOW_MS = Date.UTC(2026, 11, 30, 12, 0, 0);
const BASE_US = BASE_NOW_MS * 1000;

const mocks = vi.hoisted(() => {
  return {
    enabled: true,
    tip: 982_000 as number | null,
    openTip: false,
    chunkError: null as (Error & { code?: string }) | null,
    loadChunk: vi.fn<(from: number, to: number, tip: number, timeoutMs?: number) => Promise<HeightDeliveryData[]>>(
      async (from, to, tip) => {
        if (mocks.chunkError) throw mocks.chunkError;
        const out: HeightDeliveryData[] = [];
        for (let h = from; h <= to; h++) {
          out.push({
            height: h,
            final: !(mocks.openTip && h === tip),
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
      },
    ),
  };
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
    expect(body.pools).toHaveLength(1);
    expect(body.pools[0].raw.spread_median_ms).toBe(35);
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

  it("single-flights concurrent cold requests without stampeding the DB", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mocks.loadChunk.mockImplementationOnce(async (from, to, tip) => {
      await gate;
      return Array.from({ length: to - from + 1 }, (_, i) => ({
        height: from + i,
        final: true,
        vpn_sources_by_pool: {},
        rows: [
          {
            height: from + i, source_id: 1, pool: "Pool A", site: "s1", replica: "0", label: "a",
            received_us: BASE_US - (tip - (from + i)) * 600_000_000, clean_jobs: true, latency_ms: 5,
            is_empty: false, tpl_key: "k", prev_active: true,
          },
          {
            height: from + i, source_id: 2, pool: "Pool A", site: "s1", replica: "1", label: "b",
            received_us: BASE_US - (tip - (from + i)) * 600_000_000 + 20_000, clean_jobs: true, latency_ms: 5,
            is_empty: false, tpl_key: "k", prev_active: true,
          },
        ],
      }));
    });

    const GET = await loadGet();
    const p1 = GET(req("n=24"));
    const p2 = GET(req("n=24"));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(mocks.loadChunk).toHaveBeenCalledTimes(1);
  });

  it("returns complete:false and no-store when a non-schema chunk read fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.chunkError = new Error("statement timeout");
    const GET = await loadGet();
    const res = await GET(req("n=24"));
    errSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(body.complete).toBe(false);
    expect(body.heights_loaded).toBe(0);
  });
});
