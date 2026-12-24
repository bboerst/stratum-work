/**
 * /api/off-mempool route: validation, disabled flag, range defaults/clamping, policy_split: false, provider grouping,
 * graceful 42P01 fallback, position runs, and incremental resync watermark caching.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OFF_STATE, type ChainBlock, type RecordedBlock } from "../offMempool";
import { EPOCH_BLOCKS } from "../templateProviders";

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
  getResyncTimes: vi.fn(async () => mocks.syncs),
  getChainBlocks: vi.fn(async () => mocks.chain),
  getRecordedBlocks: vi.fn(async () => mocks.recorded),
  getOffPositions: vi.fn(async () => mocks.positions),
}));

vi.mock("../db/blocks", () => ({ get enableHistoricalData() { return mocks.enabled; } }));
vi.mock("../db/unknown-parents", () => ({ getBestTipHeight: vi.fn(async () => mocks.tip) }));
vi.mock("../db/off-mempool", () => ({
  RESYNC_LOOKBACK_MS: 15 * 86_400_000,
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
    mocks.enabled = true;
    mocks.tip = 978_010;
    mocks.recordFrom = 978_000;
    mocks.chain = Array.from({ length: 11 }, (_, i) => ({ height: 978_000 + i, hash: hash(978_000 + i), pool: "Pool A", time_s: 1_790_000_000 + i * 600 }));
    mocks.recorded = new Map(
      mocks.chain.map((b, i) => [b.hash, { hash: b.hash, seen_ms: (1_790_000_000 + i * 600) * 1000, tx_count: 101, off_mempool: i, checked: true }]),
    );
    mocks.syncs = [];
    mocks.positions = [1, 2, 3, 9];
    mocks.providerInputs = { counted: [], nodes: [], pairs: [], blocks: [], poolNames: new Map() };
    mocks.providerError = null;
    mocks.getResyncTimes.mockClear();
    mocks.getChainBlocks.mockClear();
    mocks.getRecordedBlocks.mockClear();
    mocks.getOffPositions.mockClear();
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
    expect(body).toMatchObject({ enabled: true, supported: true, range: "1e", record_from: null, policy_split: false, rows: [], providers: [], row_provider: [] });
  });

  it("defaults to 1e (2,016 blocks), clamps to record_from, marks start gap, and sets policy_split: false", async () => {
    const GET = await loadGet();
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    const body = await res.json();
    expect(body.range).toBe("1e");
    expect(body.policy_split).toBe(false);
    expect(body.from_height).toBe(mocks.tip! - EPOCH_BLOCKS + 1);
    expect(body.record_from).toBe(978_000);
    expect(body.rows).toHaveLength(11);
    // first 6 blocks after record_from are afterGap with null off_mempool count; rest are measured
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

  it("reuses cached resync times across ranges without rescanning the same window", async () => {
    const GET = await loadGet();
    await GET(req("range=1e"));
    await GET(req("range=6e"));
    expect(mocks.getResyncTimes).toHaveBeenCalledTimes(1);
  });
});
