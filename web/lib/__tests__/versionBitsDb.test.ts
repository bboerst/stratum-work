/**
 * Unit tests for web/lib/db/version-bits.ts: per-epoch in-memory caching, incremental tail refresh
 * (newest 2 epochs), empty-tail fallback to full read, hourly full reconciliation, and stale-on-error fallback.
 * Synthetic pool names only (public repository).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EPOCH_BLOCKS } from "../versionBits";

const BASE_NOW_MS = Date.UTC(2026, 11, 30, 0, 0, 0);

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock("../db/pg", () => ({
  getPgPool: () => ({ query: mocks.query }),
}));

const sqlRow = (epoch: number, pool: string, blocks: number, boundary = 10) => ({
  epoch,
  pool,
  blocks,
  min_height: epoch * EPOCH_BLOCKS,
  max_height: epoch * EPOCH_BLOCKS + blocks - 1,
  first_time_ms: String(BASE_NOW_MS - 1_000_000),
  last_time_ms: String(BASE_NOW_MS),
  missing_version: 0,
  boundary,
  top4: 5,
  single_low: 2,
});

async function loadGetRows() {
  delete (globalThis as Record<string, unknown>).__versionBitsEpochs;
  vi.resetModules();
  return (await import("../db/version-bits")).getVersionBitsRows;
}

describe("getVersionBitsRows per-epoch cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.query.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("performs a full read when cold, then incremental 2-epoch reads until hourly reconciliation", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [sqlRow(484, "Pool A", 2016), sqlRow(485, "Pool A", 2016), sqlRow(486, "Pool A", 100)] })
      .mockResolvedValueOnce({ rows: [sqlRow(485, "Pool A", 2016), sqlRow(486, "Pool A", 150, 15)] })
      .mockResolvedValueOnce({ rows: [sqlRow(484, "Pool A", 2016), sqlRow(485, "Pool A", 2016), sqlRow(486, "Pool A", 200, 20)] });

    const getVersionBitsRows = await loadGetRows();

    // 1. Cold full read from height 0
    const first = await getVersionBitsRows();
    expect(mocks.query).toHaveBeenNthCalledWith(1, expect.stringContaining("FROM blocks_best"), [0]);
    expect(first.map((r) => [r.epoch, r.blocks])).toEqual([[484, 2016], [485, 2016], [486, 100]]);

    // 2. Warm incremental read (5 min later): only queries >= (486 - 1) * 2016
    vi.setSystemTime(BASE_NOW_MS + 5 * 60_000);
    const second = await getVersionBitsRows();
    expect(mocks.query).toHaveBeenNthCalledWith(2, expect.stringContaining("FROM blocks_best"), [485 * EPOCH_BLOCKS]);
    expect(second.map((r) => [r.epoch, r.blocks, r.boundary])).toEqual([
      [484, 2016, 10],
      [485, 2016, 10],
      [486, 150, 15],
    ]);

    // 3. Hourly reconciliation: full read from height 0 again
    vi.setSystemTime(BASE_NOW_MS + 61 * 60_000);
    const third = await getVersionBitsRows();
    expect(mocks.query).toHaveBeenNthCalledWith(3, expect.stringContaining("FROM blocks_best"), [0]);
    expect(third.find((r) => r.epoch === 486)?.blocks).toBe(200);
  });

  it("falls back to a full read when the incremental tail is empty, and serves cached rows on transient DB error", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.query
      .mockResolvedValueOnce({ rows: [sqlRow(485, "Pool A", 2016), sqlRow(486, "Pool A", 50)] })
      .mockResolvedValueOnce({ rows: [] }) // empty tail
      .mockResolvedValueOnce({ rows: [sqlRow(484, "Pool A", 2016)] }) // full fallback
      .mockRejectedValueOnce(new Error("connection reset")); // transient failure

    const getVersionBitsRows = await loadGetRows();
    await getVersionBitsRows();

    vi.setSystemTime(BASE_NOW_MS + 5 * 60_000);
    const afterFallback = await getVersionBitsRows();
    expect(afterFallback.map((r) => r.epoch)).toEqual([484]);

    vi.setSystemTime(BASE_NOW_MS + 10 * 60_000);
    const afterError = await getVersionBitsRows();
    expect(afterError.map((r) => r.epoch)).toEqual([484]);
    errSpy.mockRestore();
  });
});
