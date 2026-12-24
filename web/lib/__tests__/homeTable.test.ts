import { describe, expect, it } from "vitest";
import type { SortedRow } from "@/types/tableTypes";
import { arrivalMs, btc4, feeRiseText, feesOf, filterForeignLiveRows, poolRows, sortPoolRows, subsidyAt } from "../homeTable";
import type { PoolAddressMap } from "../poolAddresses";

// synthetic feeds and pools only (public repository)
const ts = (ms: number) => (BigInt(ms) * BigInt(1_000_000)).toString(16);
const row = (pool_name: string, o: Partial<SortedRow> = {}) => ({
  pool_name, height: 900_000, coinbaseOutputValue: 312_500_000 + 1_000_000, coinbaseScriptASCII: "", timestamp: ts(1000), ...o,
}) as SortedRow;

describe("pool rows", () => {
  it("subsidy and fees", () => {
    expect(subsidyAt(840_000)).toBe(312_500_000);
    expect(subsidyAt(839_999)).toBe(625_000_000);
    expect(feesOf(row("F"))).toBe(1_000_000);
    expect(feesOf(row("F", { coinbaseOutputValue: NaN }))).toBeNull();
    expect(btc4(4_900_000)).toBe("0.0490");
  });

  it("one row per pool paid; a feed paying no known pool is its own row", () => {
    const pay: Record<string, { pool: string | null; blocks: number | null }> = {
      F1: { pool: "PA", blocks: 504 }, F2: { pool: "PA", blocks: 504 }, F3: { pool: null, blocks: null },
    };
    const rows = poolRows([
      row("F2", { coinbaseScriptASCII: "/b/", coinbaseOutputValue: 312_500_000 + 3_000_000, timestamp: ts(5000) }),
      row("F1", { coinbaseScriptASCII: "/a/" }),
      row("F3"), row("F4"),
      row("F1", { connection: "b" }),
    ], f => pay[f], 2016);
    expect(rows.map(r => [r.pool, r.share, r.feeds.map(f => f.pool_name), r.tags, r.fees, r.latest, r.oldest])).toEqual([
      ["PA", 25, ["F1", "F2"], ["/a/", "/b/"], 3_000_000, 5000, 1000],
      ["F3", null, ["F3"], [], 1_000_000, 1000, 1000],
      ["F4", null, ["F4"], [], 1_000_000, 1000, 1000],
    ]);
    expect(sortPoolRows(rows, "share").map(r => r.pool)).toEqual(["PA", "F3", "F4"]);
    rows[2].latest = 9000;
    expect(sortPoolRows(rows, "latest").map(r => r.pool)).toEqual(["F4", "PA", "F3"]);
  });

  it("uses unadjusted collector arrival time (received_timestamp ?? raw_timestamp) over latency-shifted timestamp", () => {
    expect(arrivalMs(row("F", { timestamp: ts(1000), raw_timestamp: ts(2000) }))).toBe(2000);
    expect(arrivalMs(row("F", { timestamp: ts(1000), raw_timestamp: ts(2000), received_timestamp: ts(3000) }))).toBe(3000);
    expect(arrivalMs(row("F", { timestamp: ts(1000) }))).toBe(1000);
    const [r] = poolRows([row("F", { timestamp: ts(1000), raw_timestamp: ts(2500) })], () => undefined, 2016);
    expect([r.latest, r.oldest]).toEqual([2500, 2500]);
  });
});

describe("feeRiseText", () => {
  it("shows the rise of the displayed values", () => {
    expect(feeRiseText(4_980_000, 4_990_000)).toBe("+0.0001");
    expect(feeRiseText(4_900_000, 5_012_345)).toBe("+0.0011");
  });
  it("shows nothing when the displayed value didn't rise", () => {
    expect(feeRiseText(4_980_000, 4_984_000)).toBeNull(); // both 0.0498
    expect(feeRiseText(5_000_000, 4_990_000)).toBeNull();
  });
});

describe("filterForeignLiveRows", () => {
  const map: PoolAddressMap = { addrA: { pool: "PA" }, addrB: { pool: "PB" }, addrNH: { pool: "NiceHash" } };
  const usual: Record<string, string | null> = { F1: "PA", F2: "PA", F3: null };

  it("leaves out feeds whose latest template pays another identified pool while keeping matching, unknown and NiceHash rows", () => {
    const out = filterForeignLiveRows(
      [
        row("F1", { coinbase_outputs: [{ address: "addrA", value: 1, type: "address" }] }),
        row("F2", { coinbase_outputs: [{ address: "addrB", value: 1, type: "address" }] }), // foreign
        row("F3", { coinbase_outputs: [{ address: "addrB", value: 1, type: "address" }] }), // unidentified usual pool
        row("F4", { coinbase_outputs: [{ address: "addrUnknown", value: 1, type: "address" }] }),
        row("F1", { coinbase_outputs: [{ address: "addrNH", value: 1, type: "address" }], connection: "b" }),
      ],
      f => usual[f],
      map,
    );
    expect(out.rows.map(r => [r.pool_name, r.connection ?? null])).toEqual([
      ["F1", null],
      ["F3", null],
      ["F4", null],
      ["F1", "b"],
    ]);
    expect(out.excluded).toEqual([{ feed: "F2", paid: "PB" }]);
  });

  it("does not filter when poolAddresses has not loaded yet", () => {
    const input = [row("F2", { coinbase_outputs: [{ address: "addrB", value: 1, type: "address" }] })];
    const out = filterForeignLiveRows(input, f => usual[f], null);
    expect(out.rows).toHaveLength(1);
    expect(out.excluded).toEqual([]);
  });
});
