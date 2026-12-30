/**
 * /api/tip-disagreement route and DB chunk reader against mocked Postgres:
 *  - historical disabled / invalid window / empty DB (tip unknown -> fail closed 404) / missing table 404 / error retry
 *  - single-flight per-window cache and per-height immutable cache for closed windows
 *  - POOL_BLACKLIST fail-closed when tip is unknown or above tip, included at mined heights <= tip
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TipDisagreementInputs } from "../tipDisagreement";

const SAMPLE_INPUTS: TipDisagreementInputs = {
  from_height: 900_001,
  to_height: 900_024,
  tip_height: 900_024,
  coverage: [{ height: 900_024, pool: "Pool Alpha", timed_conns: 2, vpn_conns: 0, templates: 12 }],
  events: [
    {
      height: 900_024,
      pool: "Pool Alpha",
      conn: 2,
      timing: true,
      kind: "reversion",
      reverted: true,
      lag_ms: 4_100,
      reconnect: false,
      resend: false,
      clean_jobs: true,
      empty: false,
    },
  ],
};

function clearGlobals() {
  const g = globalThis as Record<string, unknown>;
  delete g.__tipDisagreement;
  delete g.__tipDisagreementHeights;
}

async function loadRoute({
  historical = true,
  inputs = SAMPLE_INPUTS as TipDisagreementInputs | null,
  rejectWith,
}: {
  historical?: boolean;
  inputs?: TipDisagreementInputs | null;
  rejectWith?: Error & { code?: string };
} = {}) {
  vi.resetModules();
  clearGlobals();
  const getTipDisagreementInputs = rejectWith
    ? vi.fn().mockRejectedValueOnce(rejectWith).mockResolvedValue(inputs)
    : vi.fn(async () => inputs);
  vi.doMock("../db/blocks", () => ({ enableHistoricalData: historical }));
  vi.doMock("../db/tip-disagreement", () => ({ getTipDisagreementInputs }));
  const route = await import("../../app/api/tip-disagreement/route");
  const get = (qs = "") => route.GET(new Request(`http://localhost/api/tip-disagreement${qs}`));
  return { get, getTipDisagreementInputs };
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearGlobals();
  for (const m of ["../db/blocks", "../db/tip-disagreement", "../db/pg"]) vi.doUnmock(m);
});

describe("GET /api/tip-disagreement", () => {
  it("returns 404 without touching the database when historical data is disabled", async () => {
    const { get, getTipDisagreementInputs } = await loadRoute({ historical: false });
    const res = await get();
    expect(res.status).toBe(404);
    expect(getTipDisagreementInputs).not.toHaveBeenCalled();
  });

  it("rejects invalid window parameters with 400", async () => {
    const { get, getTipDisagreementInputs } = await loadRoute();
    for (const qs of ["?n=0", "?n=12", "?n=-24", "?n=abc", "?n=2016", "?n=24.5"]) {
      expect((await get(qs)).status, qs).toBe(400);
    }
    expect(getTipDisagreementInputs).not.toHaveBeenCalled();
  });

  it("returns 404 cleanly on an empty database (unknown tip -> fail closed, never 500)", async () => {
    const { get } = await loadRoute({ inputs: null });
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "no blocks recorded yet" });
  });

  it("returns 404 when the database schema lacks templates_copies (42883) or tables (42P01)", async () => {
    for (const code of ["42P01", "42883"]) {
      const err = Object.assign(new Error("missing relation/function"), { code });
      const { get } = await loadRoute({ rejectWith: err });
      expect((await get()).status, code).toBe(404);
    }
  });

  it("returns 200 with Cache-Control and deduplicates concurrent/cached requests per window", async () => {
    const { get, getTipDisagreementInputs } = await loadRoute();
    const res1 = await get("?n=24");
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Cache-Control")).toBe("public, max-age=60");
    const body = await res1.json();
    expect(body.from_height).toBe(900_001);
    expect(body.pools[0]).toMatchObject({ pool: "Pool Alpha", affected_heights: 1, max_lag_ms: 4_100 });
    expect(typeof body.generated_at).toBe("number");

    // Second hit for same window served from cache without calling DB again
    const res2 = await get("?n=24");
    expect(res2.status).toBe(200);
    expect(getTipDisagreementInputs).toHaveBeenCalledTimes(1);

    // Different window triggers its own read
    const res72 = await get("?n=72");
    expect(res72.status).toBe(200);
    expect(getTipDisagreementInputs).toHaveBeenCalledTimes(2);
    expect(getTipDisagreementInputs).toHaveBeenLastCalledWith(72);
  });

  it("returns 500 on unexpected DB errors and does not poison the cache", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { get, getTipDisagreementInputs } = await loadRoute({ rejectWith: new Error("statement timeout") });
      expect((await get()).status).toBe(500);
      expect((await get()).status).toBe(200);
      expect(getTipDisagreementInputs).toHaveBeenCalledTimes(2);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("db/tip-disagreement chunk reader & POOL_BLACKLIST fail-closed", () => {
  it("passes blacklisted pools when tip is unknown or chunk exceeds tip, and empty list at mined heights <= tip", async () => {
    vi.resetModules();
    clearGlobals();
    vi.stubEnv("POOL_BLACKLIST", "ExcludedPoolX");
    const queries: { sql: string; params: unknown[] }[] = [];
    vi.doMock("../db/pg", () => ({
      getPgPool: () => ({
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          if (sql.includes("templates_copies")) return { rows: [] };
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
      }),
    }));

    const { readTipDisagreementChunk } = await import("../db/tip-disagreement");

    // Unknown tip -> fail closed: exclude blacklisted pool
    await readTipDisagreementChunk(900_000, 900_005, null);
    const unknownScan = queries.find((q) => q.sql.includes("templates_copies"))!;
    expect(unknownScan.params[4]).toEqual(["ExcludedPoolX"]);
    expect(unknownScan.sql).toContain("bitcoin_parents");
    expect(unknownScan.sql).toContain("blocks_best");

    // Above tip -> fail closed: exclude blacklisted pool
    queries.length = 0;
    await readTipDisagreementChunk(900_001, 900_006, 900_005);
    expect(queries.find((q) => q.sql.includes("templates_copies"))!.params[4]).toEqual(["ExcludedPoolX"]);

    // At or below tip -> history: every pool included
    queries.length = 0;
    await readTipDisagreementChunk(900_000, 900_005, 900_005);
    expect(queries.find((q) => q.sql.includes("templates_copies"))!.params[4]).toEqual([]);
  });

  it("caches finished heights individually and only re-scans open or newly mined heights", async () => {
    vi.resetModules();
    clearGlobals();
    let tip = 900_024;
    const scannedRanges: [number, number][] = [];
    vi.doMock("../db/pg", () => ({
      getPgPool: () => ({
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes("max(height)")) return { rows: [{ tip }] };
          if (sql.includes("templates_copies")) {
            scannedRanges.push([Number(params[5]), Number(params[1])]);
            return {
              rows: [
                {
                  row_kind: "cov",
                  height: Number(params[1]),
                  pool: "Pool Alpha",
                  timed_conns: 2,
                  vpn_conns: 0,
                  templates: 5,
                },
              ],
            };
          }
          if (sql.includes("template_height_windows")) {
            const [from, to] = params as [number, number];
            return {
              rows: Array.from({ length: to - from + 1 }, (_, i) => {
                const h = from + i;
                return {
                  height: h,
                  final: h <= 900_020, // heights <= 900_020 are closed/immutable
                  t_from: "2026-12-01T00:00:00Z",
                  t_to: "2026-12-01T04:00:00Z",
                };
              }),
            };
          }
          return { rows: [] };
        }),
      }),
    }));

    const { getTipDisagreementInputs } = await import("../db/tip-disagreement");
    const first = await getTipDisagreementInputs(24);
    expect(first?.from_height).toBe(900_001);
    expect(first?.to_height).toBe(900_024);
    expect(scannedRanges).toEqual([[900_001, 900_024]]);

    // Advance tip by 1: heights 900_002..900_020 stay cached as final; only 900_021..900_025 are scanned!
    tip = 900_025;
    scannedRanges.length = 0;
    const second = await getTipDisagreementInputs(24);
    expect(second?.to_height).toBe(900_025);
    expect(scannedRanges).toEqual([[900_021, 900_025]]);
  });
});
