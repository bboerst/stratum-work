import { describe, expect, it } from "vitest";
import type { SortedRow } from "@/types/tableTypes";
import { assignSetSlots, feedsBySet } from "../liveTable";
import { sameSets } from "../sameSets";

// synthetic rows only (public repository): pools P1…, made-up branches
function row(pool: string, o: Partial<SortedRow> = {}): SortedRow {
  return {
    pool_name: pool, timestamp: "1", raw_timestamp: "1", height: 100, prev_hash: "aa", version: "20000000",
    coinbase1: "", coinbase2: "", extranonce1: "", extranonce2_length: 4, clean_jobs: true, first_transaction: "", fee_rate: "",
    merkle_branches: ["b1", "b2"], coinbaseRaw: "", coinbaseScriptASCII: "", coinbaseOutputValue: 0, feeRateComputed: "",
    coinbase_outputs: [], ...o,
  };
}
const derive = (rows: SortedRow[], height = 100) => {
  const sets = feedsBySet(rows, height, true);
  return sameSets(rows, height, sets, assignSetSlots(null, sets).slots);
};

describe("same transactions, right now", () => {
  it("groups feeds by exact set, most feeds first, with the table's colour slot", () => {
    const r = derive([
      row("P1"), row("P2"), row("P3"),
      row("P4", { merkle_branches: ["c1", "c2", "c3"] }), row("P5", { merkle_branches: ["c1", "c2", "c3"] }),
      row("P6", { merkle_branches: ["d1"] }),
    ]);
    expect(r.shared.map(s => s.feeds)).toEqual([["P1", "P2", "P3"], ["P4", "P5"]]);
    expect(r.shared.map(s => s.branches)).toEqual([2, 3]);
    expect(r.shared.every(s => s.slot !== undefined)).toBe(true);
    expect(r.shared[0].slot).not.toBe(r.shared[1].slot);
    expect(r.solo.map(s => [s.feeds, s.slot])).toEqual([[["P6"], undefined]]);
    expect(r.feeds).toBe(6);
  });

  it("the same slot as the table: the card reuses the table's slots, it doesn't assign its own", () => {
    const rows = [row("P1"), row("P2")];
    const sets = feedsBySet(rows, 100, true);
    const r = sameSets(rows, 100, sets, new Map([["b1,b2", 4]]));
    expect(r.shared[0].slot).toBe(4);
  });

  it("empty templates and feeds still on the previous height have no set to compare", () => {
    const r = derive([row("P1"), row("P2"), row("P3", { merkle_branches: [] }), row("P4", { height: 99 })]);
    expect(r.empty).toEqual(["P3"]);
    expect(r.previous).toEqual(["P4"]);
    expect(r.shared).toHaveLength(1);
    expect(r.solo).toHaveLength(0);
  });

  it("another connection adds its set; its pool counts once and isn't listed as empty", () => {
    const r = derive([
      row("P1", { merkle_branches: [] }), row("P1", { connection: "B", merkle_branches: ["e1"] }),
      row("P2", { merkle_branches: ["e1"] }),
    ]);
    expect(r.shared.map(s => s.feeds)).toEqual([["P1", "P2"]]);
    expect(r.empty).toEqual([]);
    expect(r.feeds).toBe(2);
  });

  it("nothing yet: empty lists", () => {
    expect(sameSets([], null, new Map(), new Map())).toEqual({ height: null, shared: [], solo: [], empty: [], previous: [], feeds: 0 });
  });
});
