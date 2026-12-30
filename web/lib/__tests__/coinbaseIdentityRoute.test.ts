/**
 * /api/coinbase-identity route: parameter validation, disabled flag, hourly cache reuse across requests,
 * fail-closed POOL_BLACKLIST when tip is unknown, and graceful 42P01 fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS, type HourConnectionSample, type PoolTagRule } from "../coinbaseIdentity";

const BASE_NOW_MS = Date.UTC(2026, 11, 24, 18, 0, 0);

const mocks = vi.hoisted(() => {
  const baseNow = Date.UTC(2026, 11, 24, 18, 0, 0);
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  return {
    enabled: true,
    blacklist: [] as string[],
    tip: {
      tip_height: 981_490 as number | null,
      tip_ms: (baseNow - 120_000) as number | null,
      earliest_ms: (baseNow - 60 * dayMs) as number | null,
    },
    rulesError: null as (Error & { code?: string }) | null,
    rules: [
      { id: 1, name: "Pool Alpha", tags: ["/Alpha/"], regexes: [] },
      { id: 2, name: "Pool Beta", tags: ["/Beta/"], regexes: [] },
    ] as PoolTagRule[],
    loadHours: vi.fn<
      (
        lo: number,
        hi: number,
        matcher: unknown,
        blacklisted: readonly string[],
        tipHeight: number | null,
        tipMs: number | null,
      ) => Promise<Map<number, HourConnectionSample[]>>
    >(async (lo, hi, _matcher, blacklisted, tipHeight) => {
      const out = new Map<number, HourConnectionSample[]>();
      for (let h = lo; h <= hi; h++) {
        const hMs = h * hourMs;
        const rows: HourConnectionSample[] = [
          {
            source_id: 1,
            feed: "Feed Alpha",
            site: "site-a",
            replica: "a",
            hour_ms: hMs,
            entries: [{ from_ms: hMs + 1000, to_ms: hMs + 3500_000, count: 10, identity: "Pool Alpha", raw_tag: null }],
          },
        ];
        // Simulate SQL blacklist filtering: excluded feed appears only when not blacklisted or when tipHeight !== null
        if (!blacklisted.includes("ExcludedFeed") || tipHeight !== null) {
          rows.push({
            source_id: 2,
            feed: "ExcludedFeed",
            site: "site-a",
            replica: "a",
            hour_ms: hMs,
            entries: [{ from_ms: hMs + 1000, to_ms: hMs + 3500_000, count: 4, identity: "Pool Beta", raw_tag: null }],
          });
        }
        out.set(h, rows);
      }
      return out;
    }),
  };
});

vi.mock("../db/blocks", () => ({ get enableHistoricalData() { return mocks.enabled; } }));
vi.mock("../poolBlacklist", () => ({ blacklistedPoolNames: () => [...mocks.blacklist] }));
vi.mock("../db/coinbase-identity", () => ({
  BATCH_TIMEOUT_MS: 12_000,
  getPoolTagRules: vi.fn(async () => {
    if (mocks.rulesError) throw mocks.rulesError;
    return mocks.rules;
  }),
  getTemplateTipAndBounds: vi.fn(async () => ({ ...mocks.tip })),
  loadCoinbaseIdentityHours: mocks.loadHours,
}));

const req = (qs = "") => new Request(`http://localhost/api/coinbase-identity${qs ? `?${qs}` : ""}`);

async function loadGet() {
  const g = globalThis as Record<string, unknown>;
  delete g.__coinbaseIdentity;
  vi.resetModules();
  return (await import("../../app/api/coinbase-identity/route")).GET;
}

describe("GET /api/coinbase-identity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.enabled = true;
    mocks.blacklist = [];
    mocks.tip = {
      tip_height: 981_490,
      tip_ms: BASE_NOW_MS - 120_000,
      earliest_ms: BASE_NOW_MS - 60 * DAY_MS,
    };
    mocks.rulesError = null;
    mocks.loadHours.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns enabled: false when historical data is disabled", async () => {
    mocks.enabled = false;
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false });
  });

  it("validates from, to, span cap (<= 90d), and buckets bounds", async () => {
    const GET = await loadGet();
    expect((await GET(req("from=abc"))).status).toBe(400);
    expect((await GET(req("buckets=5"))).status).toBe(400);
    expect((await GET(req("buckets=999"))).status).toBe(400);
    expect((await GET(req(`from=${BASE_NOW_MS}&to=${BASE_NOW_MS}`))).status).toBe(400);
    expect((await GET(req(`from=${BASE_NOW_MS - 91 * DAY_MS}&to=${BASE_NOW_MS}`))).status).toBe(400);
  });

  it("caches settled hours across requests and avoids redundant DB queries", async () => {
    const GET = await loadGet();
    const to = BASE_NOW_MS - 2 * DAY_MS;
    const from = to - 2 * DAY_MS;

    const r1 = await GET(req(`from=${from}&to=${to}&buckets=24`));
    expect(r1.status).toBe(200);
    const b1 = await r1.json();
    expect(b1.complete).toBe(true);
    expect(b1.feeds.length).toBe(2);
    expect(r1.headers.get("Cache-Control")).toContain("max-age=60");
    const callsAfterFirst = mocks.loadHours.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Second request with different bucket count over the exact same settled range reuses cached hours
    const r2 = await GET(req(`from=${from}&to=${to}&buckets=48`));
    expect(r2.status).toBe(200);
    const b2 = await r2.json();
    expect(b2.buckets).toBe(48);
    expect(mocks.loadHours.mock.calls.length).toBe(callsAfterFirst);
  });

  it("fails closed when POOL_BLACKLIST is set and tip is unknown", async () => {
    mocks.blacklist = ["ExcludedFeed"];
    mocks.tip = { tip_height: null, tip_ms: null, earliest_ms: null };
    const GET = await loadGet();
    const to = BASE_NOW_MS - HOUR_MS;
    const from = to - 6 * HOUR_MS;

    const res = await GET(req(`from=${from}&to=${to}&buckets=12`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.feeds.map((f: { feed: string }) => f.feed)).toEqual(["Feed Alpha"]);
    expect(mocks.loadHours).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      expect.any(Array),
      ["ExcludedFeed"],
      null,
      null,
      12_000,
    );
  });

  it("returns 404 when database tables do not exist yet (42P01)", async () => {
    mocks.rulesError = Object.assign(new Error("relation pools does not exist"), { code: "42P01" });
    const GET = await loadGet();
    const res = await GET(req(`from=${BASE_NOW_MS - DAY_MS}&to=${BASE_NOW_MS}&buckets=12`));
    expect(res.status).toBe(404);
  });
});
