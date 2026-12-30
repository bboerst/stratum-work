/**
 * /api/tip-disagreement route and DB chunk reader against mocked Postgres:
 *  - historical disabled / invalid window / empty DB (tip unknown -> fail closed 404) / missing table 404
 *  - shared single-flight warmup serialization across windows (24 / 72 / 144)
 *  - 15 s failure cooldown with fixed sanitized `load_error` and partial `complete: false` responses
 *  - per-height immutable cache for closed windows
 *  - POOL_BLACKLIST fail-closed when tip is unknown or above tip, included at mined heights <= tip
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TipDisagreementChunkResult } from "../db/tip-disagreement";

function clearGlobals() {
  const g = globalThis as Record<string, unknown>;
  delete g.__tipDisagreement;
}

function chunkResult(from: number, to: number, finalUntil = to): TipDisagreementChunkResult {
  const finalByHeight = new Map<number, boolean>();
  for (let h = Math.max(0, from - 1); h <= to; h++) finalByHeight.set(h, h <= finalUntil);
  return {
    finalByHeight,
    coverage: Array.from({ length: to - from + 1 }, (_, i) => ({
      height: from + i,
      pool: "Pool Alpha",
      timed_conns: 2,
      vpn_conns: 0,
      templates: 10,
    })),
    events: [
      {
        height: to,
        pool: "Pool Alpha",
        conn: 2,
        timing: true,
        kind: "reversion",
        reverted: true,
        lag_ms: 4_100,
        reconnect: false,
        resend: false,
        delayed_copy: false,
        clean_jobs: true,
        empty: false,
      },
    ],
  };
}

async function loadRoute({
  historical = true,
  tip = 900_024 as number | null,
  readChunk,
}: {
  historical?: boolean;
  tip?: number | null;
  readChunk?: (from: number, to: number, tip: number | null) => Promise<TipDisagreementChunkResult>;
} = {}) {
  vi.resetModules();
  clearGlobals();
  const getActiveTipHeight = vi.fn(async () => tip);
  const readTipDisagreementChunk = vi.fn(
    readChunk ?? (async (from: number, to: number) => chunkResult(from, to)),
  );
  vi.doMock("../db/blocks", () => ({ enableHistoricalData: historical }));
  vi.doMock("../db/tip-disagreement", () => ({
    CHUNK_TIMEOUT_MS: 15_000,
    getActiveTipHeight,
    readTipDisagreementChunk,
  }));
  const route = await import("../../app/api/tip-disagreement/route");
  const get = (qs = "") => route.GET(new Request(`http://localhost/api/tip-disagreement${qs}`));
  return { get, getActiveTipHeight, readTipDisagreementChunk };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  clearGlobals();
  for (const m of ["../db/blocks", "../db/tip-disagreement", "../db/pg"]) vi.doUnmock(m);
});

describe("GET /api/tip-disagreement", () => {
  it("returns 404 without touching the database when historical data is disabled", async () => {
    const { get, getActiveTipHeight } = await loadRoute({ historical: false });
    const res = await get();
    expect(res.status).toBe(404);
    expect(getActiveTipHeight).not.toHaveBeenCalled();
  });

  it("rejects invalid window parameters with 400", async () => {
    const { get, getActiveTipHeight } = await loadRoute();
    for (const qs of ["?n=0", "?n=12", "?n=-24", "?n=abc", "?n=2016", "?n=24.5", "?n=24e0"]) {
      expect((await get(qs)).status, qs).toBe(400);
    }
    expect(getActiveTipHeight).not.toHaveBeenCalled();
  });

  it("returns 404 cleanly on an empty database (unknown tip -> fail closed, never 500)", async () => {
    const { get } = await loadRoute({ tip: null });
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "no blocks recorded yet" });
  });

  it("returns 404 when the database schema lacks required tables or functions (42P01 / 42883)", async () => {
    for (const code of ["42P01", "42883"]) {
      const err = Object.assign(new Error("missing relation/function"), { code });
      const { get } = await loadRoute({
        readChunk: async () => {
          throw err;
        },
      });
      expect((await get()).status, code).toBe(404);
    }
  });

  it("loads newest-first <= 23-height chunks, caches closed heights, and serializes across windows", async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const calledRanges: [number, number][] = [];
    const { get } = await loadRoute({
      tip: 900_144,
      readChunk: async (from, to) => {
        activeCalls++;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        calledRanges.push([from, to]);
        await new Promise((r) => setTimeout(r, 5));
        activeCalls--;
        return chunkResult(from, to, 900_144);
      },
    });

    // Fire 24, 72, and 144 concurrently -> shared single-flight queue must serialize all DB chunk loads!
    const [r24, r72, r144] = await Promise.all([get("?n=24"), get("?n=72"), get("?n=144")]);
    expect(r24.status).toBe(200);
    expect(r72.status).toBe(200);
    expect(r144.status).toBe(200);
    expect(maxConcurrent).toBe(1);
    // Every chunk strictly <= 23 evaluated heights
    for (const [f, t] of calledRanges) {
      expect(t - f + 1).toBeLessThanOrEqual(23);
    }
    const b144 = await r144.json();
    expect(b144.complete).toBe(true);
    expect(b144.loaded_heights).toBe(144);
    expect(b144.load_error).toBeNull();
    expect(r144.headers.get("Cache-Control")).toBe("public, max-age=60");

    // Repeated call is served from cache with 0 additional chunk scans
    const countBefore = calledRanges.length;
    const r144Again = await get("?n=144");
    expect(r144Again.status).toBe(200);
    expect(calledRanges.length).toBe(countBefore);
  });

  it("enforces a 15 s failure cooldown with a fixed sanitized load_error and no-store header", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let calls = 0;
      const { get } = await loadRoute({
        tip: 900_072,
        readChunk: async (from, to) => {
          calls++;
          // First (newest) chunk succeeds, second chunk fails with a raw PG message that must NOT leak
          if (calls === 1) return chunkResult(from, to, 900_072);
          throw new Error("canceling statement due to statement timeout on internal_host_123");
        },
      });

      const res1 = await get("?n=72");
      expect(res1.status).toBe(200);
      expect(res1.headers.get("Cache-Control")).toBe("no-store");
      const b1 = await res1.json();
      expect(b1.complete).toBe(false);
      expect(b1.loaded_heights).toBe(23);
      expect(b1.load_error).toBe("Database read failed while loading older blocks; click Retry to try again.");
      expect(b1.load_error).not.toContain("internal_host_123");

      // Immediate retry during 15 s cooldown must NOT hit the DB again
      const callsAfterFirst = calls;
      const res2 = await get("?n=72");
      expect(res2.status).toBe(200);
      expect(calls).toBe(callsAfterFirst);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("db/tip-disagreement chunk reader & POOL_BLACKLIST fail-closed", () => {
  it("enforces CHUNK_HEIGHTS (23) span guard and POOL_BLACKLIST fail-closed rules", async () => {
    vi.resetModules();
    clearGlobals();
    vi.stubEnv("POOL_BLACKLIST", "ExcludedPoolX");
    const queries: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes("FROM templates t")) return { rows: [] };
        if (sql.includes("template_height_windows")) {
          const [from, to] = params as [number, number];
          return {
            rows: Array.from({ length: to - from + 1 }, (_, i) => ({
              height: from + i,
              final: true,
              t_from: "2026-12-01T00:00:00Z",
              t_to: "2026-12-01T02:00:00Z",
            })),
          };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    vi.doMock("../db/pg", () => ({
      getPgPool: () => ({ connect: vi.fn(async () => client) }),
    }));

    const { readTipDisagreementChunk } = await import("../db/tip-disagreement");

    // Span guard rejects > 23 evaluated heights (so scan including h - 1 never exceeds 24)
    await expect(readTipDisagreementChunk(900_000, 900_023, 900_050)).rejects.toThrow(RangeError);
    await expect(readTipDisagreementChunk(900_005, 900_004, 900_050)).rejects.toThrow(RangeError);

    // Unknown tip -> fail closed: exclude blacklisted pool
    await readTipDisagreementChunk(900_000, 900_005, null);
    const unknownScan = queries.find((q) => q.sql.includes("FROM templates t"))!;
    expect(unknownScan.params[4]).toEqual(["ExcludedPoolX"]);
    expect(unknownScan.sql).toContain("bitcoin_parents");
    expect(unknownScan.sql).toContain("blocks_best");
    expect(unknownScan.sql).toContain("timing_source(kind)");
    expect(queries.some((q) => q.sql === "BEGIN READ ONLY")).toBe(true);
    expect(queries.some((q) => q.sql.startsWith("SET LOCAL statement_timeout"))).toBe(true);

    // Above tip -> fail closed: exclude blacklisted pool
    queries.length = 0;
    await readTipDisagreementChunk(900_001, 900_006, 900_005);
    expect(queries.find((q) => q.sql.includes("FROM templates t"))!.params[4]).toEqual(["ExcludedPoolX"]);

    // At or below tip -> history: every pool included
    queries.length = 0;
    await readTipDisagreementChunk(900_000, 900_005, 900_005);
    expect(queries.find((q) => q.sql.includes("FROM templates t"))!.params[4]).toEqual([]);
  });
});
