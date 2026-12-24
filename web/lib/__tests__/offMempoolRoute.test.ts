/**
 * /api/off-mempool route: validation, disabled flag, range defaults/clamping, policy_split: false, provider grouping,
 * graceful 42P01 fallback, position runs, chunked 15-day tail resync watermark, true single-flight concurrency, and
 * non-fatal resync timeout handling (resync_checked: false, Cache-Control: no-store).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OFF_STATE, type ChainBlock, type RecordedBlock } from "../offMempool";
import { EPOCH_BLOCKS } from "../templateProviders";

const DAY_MS = 86_400_000;
const LOOKBACK_MS = 15 * DAY_MS;
const CHUNK_MS = 5 * DAY_MS;
const BASE_NOW_MS = Date.UTC(2026, 11, 24, 18, 0, 0);

const mocks = vi.hoisted(() => ({
  enabled: true,
  tip: 978_010 as number | null,
  recordFrom: 978_000 as number | null,
  chain: [] as ChainBlock[],
  recorded: new Map<string, RecordedBlock>(),
  syncs: [] as number[],
  positions: [] as number[],
  providerInputs: { counted: [] as { epoch: number; heights: number }[], nodes: [] as never[], pairs: [] as never[], blocks: [] as never[], poolNames: new Map<number, string>() },
  providerError: null as (Error & { code?: string }) | null,
  getResyncTimes: vi.fn<
    (since: number, from?: number, before?: number, opts?: { firstSeenToMs?: number; timeoutMs?: number }) => Promise<number[]>
  >(async () => []),
  getChainBlocks: vi.fn(async () => mocks.chain),
  getRecordedBlocks: vi.fn(async () => mocks.recorded),
  getOffPositions: vi.fn(async () => mocks.positions),
}));

vi.mock("../db/blocks", () => ({ get enableHistoricalData() { return mocks.enabled; } }));
vi.mock("../db/unknown-parents", () => ({ getBestTipHeight: vi.fn(async () => mocks.tip) }));
vi.mock("../db/off-mempool", () => ({
  RESYNC_LOOKBACK_MS: LOOKBACK_MS,
  RESYNC_CHUNK_MS: CHUNK_MS,
  RESYNC_CHUNK_TIMEOUT_MS: 8_000,
  getRecordFrom: vi.fn(async () => mocks.recordFrom),
  getChainBlocks: mocks.getChainBlocks,
  getRecordedBlocks: mocks.getRecordedBlocks,
  getResyncTimes: mocks.getResyncTimes,
  getOffPositions: mocks.getOffPositions,
}));
vi.mock("../db/template-providers", () => ({
  getTemplateProviderInputs: vi.fn(async () => {
    if (mocks.providerError) throw mocks.providerError;
    return mocks.providerInputs;
  }),
}));

const req = (qs = "") => new Request(`http://localhost/api/off-mempool${qs ? `?${qs}` : ""}`);
const hash = (h: number) => h.toString(16).padStart(64, "0");

async function loadGet() {
  const g = globalThis as Record<string, unknown>;
  delete g.__offMempool;
  vi.resetModules();
  return (await import("../../app/api/off-mempool/route")).GET;
}

describe("GET /api/off-mempool", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW_MS);
    mocks.enabled = true;
    mocks.tip = 978_010;
    mocks.recordFrom = 978_000;
    const baseSec = Math.floor((BASE_NOW_MS - 11 * 600_000) / 1000);
    mocks.chain = Array.from({ length: 11 }, (_, i) => ({
      height: 978_000 + i,
      hash: hash(978_000 + i),
      pool: "Pool A",
      time_s: baseSec + i * 600,
    }));
    mocks.recorded = new Map(
      mocks.chain.map((b, i) => [b.hash, { hash: b.hash, seen_ms: (baseSec + i * 600) * 1000, tx_count: 101, off_mempool: i, checked: true }]),
    );
    mocks.syncs = [];
    mocks.positions = [1, 2, 3, 9];
    mocks.providerInputs = { counted: [], nodes: [], pairs: [], blocks: [], poolNames: new Map() };
    mocks.providerError = null;
    mocks.getResyncTimes.mockReset().mockImplementation(async () => mocks.syncs);
    mocks.getChainBlocks.mockClear();
    mocks.getRecordedBlocks.mockClear();
    mocks.getOffPositions.mockClear();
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

  it("rejects invalid range and height parameters", async () => {
    const GET = await loadGet();
    expect((await GET(req("range=99e"))).status).toBe(400);
    expect((await GET(req("height=abc"))).status).toBe(400);
    expect((await GET(req("height=-5"))).status).toBe(400);
    expect((await GET(req("height=9999999999"))).status).toBe(400);
  });

  it("returns empty rows cleanly when nothing is recorded yet", async () => {
    mocks.recordFrom = null;
    const GET = await loadGet();
    const body = await (await GET(req())).json();
    expect(body).toMatchObject({
      enabled: true,
      supported: true,
      range: "1e",
      record_from: null,
      policy_split: false,
      resync_checked: true,
      rows: [],
      providers: [],
      row_provider: [],
    });
  });

  it("defaults to 1e (2,016 blocks), clamps to record_from, marks start gap, and sets policy_split: false", async () => {
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    const body = await res.json();
    expect(body.range).toBe("1e");
    expect(body.policy_split).toBe(false);
    expect(body.resync_checked).toBe(true);
    expect(body.from_height).toBe(mocks.tip! - EPOCH_BLOCKS + 1);
    expect(body.record_from).toBe(978_000);
    expect(body.rows).toHaveLength(11);
    expect(body.rows.slice(0, 6).every((r: unknown[]) => r[4] === OFF_STATE.afterGap && r[3] === null)).toBe(true);
    expect(body.rows.slice(6).every((r: unknown[]) => r[4] === OFF_STATE.measured)).toBe(true);
  });

  it("returns grouped position runs for ?height=<n>", async () => {
    const GET = await loadGet();
    const res = await GET(req("height=978008"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ height: 978008, runs: [[1, 3], [9, 9]] });
    expect(mocks.getOffPositions).toHaveBeenCalledWith(978008);
  });

  it("survives missing template_set tables (42P01) with null row_provider", async () => {
    mocks.providerError = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    const GET = await loadGet();
    const res = await GET(req("range=all"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.providers).toEqual([]);
    expect(body.row_provider).toEqual(Array(11).fill(null));
  });

  it("scans in bounded 5-day chunks and reuses cached resyncs across ranges", async () => {
    const GET = await loadGet();
    await GET(req("range=1e"));
    const coldCalls = mocks.getResyncTimes.mock.calls.length;
    expect(coldCalls).toBeGreaterThanOrEqual(3);
    for (const [, fromMs, , opts] of mocks.getResyncTimes.mock.calls) {
      if (opts?.firstSeenToMs !== undefined && fromMs !== undefined) {
        expect(opts.firstSeenToMs - fromMs).toBeLessThanOrEqual(CHUNK_MS);
      }
      expect(opts?.timeoutMs).toBe(8_000);
    }
    await GET(req("range=6e"));
    expect(mocks.getResyncTimes).toHaveBeenCalledTimes(coldCalls);
  });

  it("uses full 15-day first_seen lookback when advancing the 10-minute resync tail watermark", async () => {
    const GET = await loadGet();
    await GET(req("range=1e"));
    mocks.getResyncTimes.mockClear();

    // Advance past SYNCS_MS (10 min) so the active tail refreshes
    const refreshTime = BASE_NOW_MS + 11 * 60_000;
    vi.setSystemTime(refreshTime);
    // First call triggers background SWR refresh (serves previous settled immediately); flush microtasks
    await GET(req("range=1e"));
    await vi.runOnlyPendingTimersAsync();

    expect(mocks.getResyncTimes.mock.calls.length).toBeGreaterThanOrEqual(3);
    const minFirstSeen = Math.min(...mocks.getResyncTimes.mock.calls.map((c) => c[1] as number));
    // Must cover full RESYNC_LOOKBACK_MS (15 days) before the prior watermark (BASE_NOW_MS), never just 1 hour
    expect(minFirstSeen).toBe(BASE_NOW_MS - LOOKBACK_MS);
    expect(mocks.getResyncTimes.mock.calls.every((c) => c[0] === BASE_NOW_MS)).toBe(true);
  });

  it("single-flights concurrent cold requests without stampeding the DB pool", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mocks.getChainBlocks.mockImplementationOnce(async () => {
      await gate;
      return mocks.chain;
    });
    const GET = await loadGet();
    const pending = Promise.all([GET(req("range=1e")), GET(req("range=1e")), GET(req("range=1e")), GET(req("range=1e"))]);
    release();
    const responses = await pending;
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(mocks.getChainBlocks).toHaveBeenCalledTimes(1);
    expect(mocks.getRecordedBlocks).toHaveBeenCalledTimes(1);
  });

  it("returns 200 with resync_checked: false and no-store on resync chunk failure, then recovers", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.getResyncTimes.mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
      const GET = await loadGet();
      const degraded = await GET(req("range=1e"));
      expect(degraded.status).toBe(200);
      expect(degraded.headers.get("Cache-Control")).toBe("no-store");
      const degradedBody = await degraded.json();
      expect(degradedBody.resync_checked).toBe(false);
      expect(degradedBody.rows).toHaveLength(11);

      // Next request retries cleanly because the degraded response was not pinned in the SWR cache
      mocks.getResyncTimes.mockResolvedValue([]);
      const recovered = await GET(req("range=1e"));
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get("Cache-Control")).toContain("max-age=60");
      expect((await recovered.json()).resync_checked).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });
});
