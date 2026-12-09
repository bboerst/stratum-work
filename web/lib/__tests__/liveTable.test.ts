import { describe, expect, it } from "vitest";
import type { SortedRow } from "@/types/tableTypes";
import { feedsBySet, setColour, setKey, sinceFirst, sortLiveRows, txRange, txUpperBound } from "../liveTable";

// synthetic rows only (public repository): pools P1…, made-up branches
const ns = (ms: number) => (BigInt(ms) * BigInt(1_000_000)).toString(16);
function row(pool: string, o: Partial<SortedRow> = {}): SortedRow {
  return {
    pool_name: pool, timestamp: ns(1_000_000), raw_timestamp: ns(1_000_000), height: 100, prev_hash: "aa", version: "20000000",
    coinbase1: "", coinbase2: "", extranonce1: "", extranonce2_length: 4, clean_jobs: true, first_transaction: "", fee_rate: "",
    merkle_branches: ["b1", "b2"], coinbaseRaw: "", coinbaseScriptASCII: "", coinbaseOutputValue: 0, feeRateComputed: "",
    coinbase_outputs: [], ...o,
  };
}

describe("transaction bound", () => {
  it("b branches allow 2^(b-1)+1 to 2^b transactions, coinbase included", () => {
    expect(txRange(1)).toEqual([2, 2]);
    expect(txRange(12)).toEqual([2049, 4096]);
    expect(txUpperBound(12)).toBe(4096);
  });
  it("no branches: the coinbase alone", () => {
    expect(txRange(0)).toEqual([1, 1]);
    expect(txUpperBound(0)).toBe(1);
  });
});

describe("transaction sets", () => {
  it("are the exact branches; an empty template has none", () => {
    expect(setKey(["a", "b"])).toBe("a,b");
    expect(setKey(["a", "b"])).not.toBe(setKey(["b", "a"]));
    expect(setKey([])).toBe("");
  });
  it("colour by branches, the same every time, none for an empty template", () => {
    expect(setColour("a,b")).toBe(setColour("a,b"));
    expect(setColour("a,b")).not.toBe(setColour("b,a"));
    expect(setColour("")).toBeNull();
  });
  it("feeds per set at the current height only, without extra connection rows", () => {
    const m = feedsBySet([
      row("P1"), row("P2"), row("P3", { merkle_branches: ["c"] }), row("P4", { height: 99 }),
      row("P1", { connection: "b" }), row("P5", { merkle_branches: [] }),
    ], 100);
    expect(m.get("b1,b2")).toEqual(["P1", "P2"]);
    expect(m.get("c")).toEqual(["P3"]);
    expect(m.size).toBe(2);
  });
});

describe("sortLiveRows", () => {
  const share = (blocks: Record<string, number>) => (f: string) => blocks[f] ?? null;
  it("share: biggest first, no share last, older heights after the current one", () => {
    const rows = [row("A"), row("B"), row("C"), row("D", { height: 99 })];
    const out = sortLiveRows(rows, "share", share({ A: 5, B: 50, D: 99 }), 100).map(r => r.pool_name);
    expect(out).toEqual(["B", "A", "C", "D"]);
  });
  it("set: the set most feeds carry first, empty templates after full ones", () => {
    const rows = [row("A", { merkle_branches: ["x"] }), row("B"), row("C"), row("E", { merkle_branches: [] })];
    const out = sortLiveRows(rows, "set", share({ A: 90 }), 100).map(r => r.pool_name);
    expect(out).toEqual(["B", "C", "A", "E"]);
  });
  it("received: newest first; pool: by name", () => {
    const rows = [row("b", { timestamp: ns(1000) }), row("A", { timestamp: ns(3000) }), row("c", { timestamp: ns(2000) })];
    expect(sortLiveRows(rows, "received", () => null, 100).map(r => r.pool_name)).toEqual(["A", "c", "b"]);
    expect(sortLiveRows(rows, "pool", () => null, 100).map(r => r.pool_name)).toEqual(["A", "b", "c"]);
  });
  it("another connection's row follows its pool's row, in letter order, while it is at least at its height", () => {
    const rows = [row("A"), row("B"), row("A", { connection: "c" }), row("A", { connection: "b" }), row("B", { connection: "b", height: 99 })];
    const out = sortLiveRows(rows, "share", share({ A: 1, B: 2 }), 100).map(r => `${r.pool_name}${r.connection ?? ""}`);
    expect(out).toEqual(["B", "A", "Ab", "Ac"]);
  });
});

describe("received", () => {
  it("relative to the height's first template", () => {
    const first = 5000;
    expect(sinceFirst(6240, first)).toBe("+1.24 s");
    expect(sinceFirst(1900, first)).toBe("−3.10 s");
    expect(sinceFirst(5000 + 123_456, first)).toBe("+123 s");
    expect(sinceFirst(6000, null)).toBeNull();
  });
});
