/**
 * Pure selectors for /v/off-mempool: synthetic rows only, verifying layout, epoch ticks, nearest-point search,
 * provider aggregation (no-data blocks never count as 0%), and deterministic jitter.
 */
import { describe, expect, it } from "vitest";
import { OFF_STATE, type OffRow } from "@/lib/offMempool";
import { UNCOUNTED, epochTicks, jitter, nearestPoint, offMempoolLayout, providerRows } from "../selectors";

const row = (h: number, pool: string, txs: number | null, off: number | null, state: OffRow[4]): OffRow => [
  h,
  pool,
  txs,
  off,
  state,
  1_790_000_000 + h,
];

describe("offMempoolLayout", () => {
  it("separates measured points from consecutive no-data spans and tracks coverage", () => {
    const rows: OffRow[] = [
      row(100, "Pool A", 100, 20, OFF_STATE.measured),
      row(101, "Pool A", null, null, OFF_STATE.missed),
      row(102, "Pool B", null, null, OFF_STATE.missed),
      row(103, "Pool B", 200, null, OFF_STATE.afterGap),
      row(104, "Pool B", 0, 0, OFF_STATE.coinbaseOnly),
      row(105, "Pool C", 50, 0, OFF_STATE.measured),
    ];
    const { points, noData, coverage } = offMempoolLayout(rows);
    expect(points.map((p) => [p.height, p.share])).toEqual([[100, 0.2], [105, 0]]);
    expect(noData).toEqual([
      { from: 101, to: 102, state: OFF_STATE.missed },
      { from: 103, to: 103, state: OFF_STATE.afterGap },
      { from: 104, to: 104, state: OFF_STATE.coinbaseOnly },
    ]);
    expect(coverage).toEqual({ total: 6, measured: 2, noData: 4, missed: 2, unchecked: 0, afterGap: 1, coinbaseOnly: 1 });
  });
});

describe("epochTicks and nearestPoint", () => {
  it("lists exact 2,016-block epoch boundaries inside [from, to]", () => {
    expect(epochTicks(2016, 6048)).toEqual([2016, 4032, 6048]);
    expect(epochTicks(2017, 4031)).toEqual([]);
    expect(epochTicks(5000, 4000)).toEqual([]);
  });

  it("finds the closest dot within radius using binary search on height", () => {
    const pts = [
      { height: 100, pool: "Pool A", txs: 100, off: 10, share: 0.1, time_s: 1 },
      { height: 200, pool: "Pool B", txs: 100, off: 50, share: 0.5, time_s: 2 },
    ];
    const x = (h: number) => h;
    const y = (s: number) => (1 - s) * 100;
    expect(nearestPoint(pts, x, y, 102, 88)?.height).toBe(100);
    expect(nearestPoint(pts, x, y, 200, 52)?.height).toBe(200);
    expect(nearestPoint(pts, x, y, 150, 50, 8)).toBeNull();
  });
});

describe("providerRows", () => {
  it("computes pooled share over measured blocks only so no-data blocks never count as 0%", () => {
    const providers = [
      { name: "Provider Alpha", kind: "producer" as const, pools: ["Pool A"] },
      { name: "Provider Beta", kind: "producer" as const, pools: ["Pool B"] },
      { name: "not on our feeds", kind: "other" as const, pools: ["Pool Z"] },
    ];
    const rows: OffRow[] = [
      row(1, "Pool A", 100, 10, OFF_STATE.measured),
      row(2, "Pool A", 300, 70, OFF_STATE.measured),
      row(3, "Pool A", null, null, OFF_STATE.missed),
      row(4, "Pool B", 100, null, OFF_STATE.afterGap),
      row(5, "Pool Z", 100, 5, OFF_STATE.measured),
      row(6, "Pool U", 100, 1, OFF_STATE.measured),
    ];
    const out = providerRows(rows, [0, 0, 0, 1, 2, null], providers);
    expect(out.map((r) => r.name)).toEqual(["Provider Alpha", "Provider Beta", "not on our feeds", UNCOUNTED]);
    // Provider Alpha: (10 + 70) / (100 + 300) = 0.2; missed block counts in blocks & noDataBlocks, not pooled share
    expect(out[0]).toMatchObject({ blocks: 3, noDataBlocks: 1, pooled: 0.2 });
    // Provider Beta: only no-data blocks -> pooled is null, never 0
    expect(out[1]).toMatchObject({ blocks: 1, noDataBlocks: 1, pooled: null });
    expect(out[2]).toMatchObject({ kind: "other", pooled: 0.05 });
    expect(out[3]).toMatchObject({ kind: "uncounted", pooled: 0.01 });
  });

  it("produces stable vertical jitter within [-1, 1]", () => {
    for (const h of [0, 1, 976057, 981460]) {
      const j = jitter(h);
      expect(j).toBeGreaterThanOrEqual(-1);
      expect(j).toBeLessThanOrEqual(1);
      expect(jitter(h)).toBe(j);
    }
  });
});
