/**
 * Unit tests for GET /api/version-bits: range validation, empty DB 404, historical-disabled 404,
 * missing-table 404, SWR cache TTL, and error recovery. Synthetic pool names only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EPOCH_BLOCKS, type VersionBitsPoolEpochRow } from "../versionBits";

const BASE_NOW_MS = Date.UTC(2026, 11, 30, 0, 0, 0);

function sampleRows(epochCount = 8): VersionBitsPoolEpochRow[] {
  const rows: VersionBitsPoolEpochRow[] = [];
  for (let i = 0; i < epochCount; i++) {
    const ep = 480 + i;
    rows.push({
      epoch: ep,
      pool: "Pool A",
      blocks: 1200,
      min_height: ep * EPOCH_BLOCKS,
      max_height: ep * EPOCH_BLOCKS + 1199,
      first_time_ms: BASE_NOW_MS - (epochCount - i) * 14 * 86_400_000,
      last_time_ms: BASE_NOW_MS - (epochCount - i - 1) * 14 * 86_400_000,
      missing_version: 0,
      boundary: 150,
      top4: 120,
      single_low: 60,
    });
    rows.push({
      epoch: ep,
      pool: "Pool B",
      blocks: 816,
      min_height: ep * EPOCH_BLOCKS + 1200,
      max_height: (ep + 1) * EPOCH_BLOCKS - 1,
      first_time_ms: BASE_NOW_MS - (epochCount - i) * 14 * 86_400_000 + 60_000,
      last_time_ms: BASE_NOW_MS - (epochCount - i - 1) * 14 * 86_400_000,
      missing_version: 0,
      boundary: 40,
      top4: 180,
      single_low: 20,
    });
  }
  return rows;
}

const mocks = vi.hoisted(() => ({
  enableHistoricalData: true,
  getVersionBitsRows: vi.fn<() => Promise<VersionBitsPoolEpochRow[]>>(async () => sampleRows()),
}));

vi.mock("../db/blocks", () => ({
  get enableHistoricalData() {
    return mocks.enableHistoricalData;
  },
}));
vi.mock("../db/version-bits", () => ({
  getVersionBitsRows: mocks.getVersionBitsRows,
}));

const req = (qs = "") => new Request(`http://localhost/api/version-bits${qs ? `?${qs}` : ""}`);

async function loadGet() {
  delete (globalThis as Record<string, unknown>).__versionBits;
  vi.resetModules();
  return (await import("../../app/api/version-bits/route")).GET;
}

describe("GET /api/version-bits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.enableHistoricalData = true;
    mocks.getVersionBitsRows.mockReset();
    mocks.getVersionBitsRows.mockImplementation(async () => sampleRows());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns 200 with epoch-grouped class counts and slices requested range", async () => {
    const GET = await loadGet();
    const resAll = await GET(req());
    expect(resAll.status).toBe(200);
    expect(resAll.headers.get("Cache-Control")).toBe("public, max-age=60");
    const bodyAll = await resAll.json();
    expect(bodyAll.range).toBe("all");
    expect(bodyAll.epochs).toHaveLength(8);
    expect(bodyAll.total_blocks).toBe(8 * EPOCH_BLOCKS);

    const res6 = await GET(req("range=6e"));
    expect(res6.status).toBe(200);
    const body6 = await res6.json();
    expect(body6.range).toBe("6e");
    expect(body6.epochs).toHaveLength(6);
    expect(body6.epochs[0].epoch).toBe(482);
  });

  it("rejects invalid range parameters with 400", async () => {
    const GET = await loadGet();
    const res = await GET(req("range=99e"));
    expect(res.status).toBe(400);
    expect(mocks.getVersionBitsRows).not.toHaveBeenCalled();
  });

  it("returns 404 cleanly on an empty database or disabled historical data", async () => {
    mocks.getVersionBitsRows.mockResolvedValueOnce([]);
    const GET = await loadGet();
    const emptyRes = await GET(req());
    expect(emptyRes.status).toBe(404);

    mocks.enableHistoricalData = false;
    const disabledRes = await GET(req());
    expect(disabledRes.status).toBe(404);
  });

  it("returns 404 when the blocks table/column does not exist yet (42P01 / 42703)", async () => {
    mocks.getVersionBitsRows.mockRejectedValueOnce(Object.assign(new Error("relation missing"), { code: "42P01" }));
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(404);
  });

  it("caches per range for 5 minutes and triggers SWR refresh after TTL", async () => {
    const GET = await loadGet();
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getVersionBitsRows).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 4 * 60_000);
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getVersionBitsRows).toHaveBeenCalledTimes(1);

    vi.setSystemTime(BASE_NOW_MS + 5 * 60_000 + 1000);
    expect((await GET(req("range=all"))).status).toBe(200);
    expect(mocks.getVersionBitsRows).toHaveBeenCalledTimes(2);
  });
});
