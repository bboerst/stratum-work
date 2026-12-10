import { describe, expect, it } from "vitest";
import type { SortedRow } from "@/types/tableTypes";
import { SET_COLOURS, assignSetSlots, feedsBySet, setKey, setNote, slotColour, sinceFirst, sortLiveRows, txRange, txUpperBound } from "../liveTable";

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
  it("a slot's colour is its theme variable; no slot, no colour", () => {
    expect(slotColour(0)).toBe("var(--sw-set-1)");
    expect(slotColour(SET_COLOURS - 1)).toBe(`var(--sw-set-${SET_COLOURS})`);
    expect(slotColour(undefined)).toBeNull();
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
  it("with connections: another connection's row counts for its pool, a pool once", () => {
    const rows = [row("P1", { merkle_branches: ["x"] }), row("P1", { connection: "b" }), row("P2"), row("P2", { connection: "b" })];
    expect(feedsBySet(rows, 100).get("b1,b2")).toEqual(["P2"]);
    expect(feedsBySet(rows, 100, true).get("b1,b2")).toEqual(["P1", "P2"]);
  });
  it("hover: why a set has its colour or none", () => {
    expect(setNote(["P1"], false, true)).toBe("A set for the previous height, not compared.");
    expect(setNote(undefined, false)).toMatch(/^Only this feed has this set now/);
    expect(setNote(["P1"], false)).toMatch(/^Only this feed/);
    expect(setNote(["P1", "P2"], true)).toBe("Received by P1, P2. Each colour is one exact set, shared by two or more feeds right now.");
    expect(setNote(["P1", "P2"], false)).toMatch(new RegExp(`^Received by P1, P2\\. More than ${SET_COLOURS} sets are shared`));
  });
});

describe("assignSetSlots", () => {
  const sets = (o: Record<string, string[]>) => new Map(Object.entries(o));
  const slotsOf = (st: ReturnType<typeof assignSetSlots>) => Object.fromEntries(st.slots);

  it("gives each set two or more feeds share its own slot, none to a set only one feed carries", () => {
    const st = assignSetSlots(null, sets({ x: ["P1", "P2", "P3"], y: ["P4", "P5"], z: ["P6"] }));
    expect(slotsOf(st)).toEqual({ x: 0, y: 1 });
  });
  it("distinct slots for every shared set on screen, up to the palette, none past it", () => {
    const many = sets(Object.fromEntries(Array.from({ length: SET_COLOURS + 2 }, (_, i) => [`s${i}`, [`A${i}`, `B${i}`]])));
    const st = assignSetSlots(null, many);
    const used = [...st.slots.values()];
    expect(used.length).toBe(SET_COLOURS);
    expect(new Set(used).size).toBe(SET_COLOURS);
    expect(used.every(v => v >= 0 && v < SET_COLOURS)).toBe(true);
  });
  it("a set keeps its slot across updates while it stays shared, whatever else comes and goes", () => {
    let st = assignSetSlots(null, sets({ x: ["P1", "P2"], y: ["P3", "P4"] }));
    const y = st.slots.get("y");
    st = assignSetSlots(st, sets({ y: ["P3", "P4", "P1"], w: ["P2", "P5"] }));
    expect(st.slots.get("y")).toBe(y);
    st = assignSetSlots(st, sets({ y: ["P3", "P4"], w: ["P2", "P5"], v: ["P6", "P7"] }));
    expect(st.slots.get("y")).toBe(y);
    expect(new Set(st.slots.values()).size).toBe(3);
  });
  it("gives the slot up when the set is left with one feed, and reuses the slot free the longest", () => {
    let st = assignSetSlots(null, sets({ x: ["P1", "P2"], y: ["P3", "P4"] }));
    expect(slotsOf(st)).toEqual({ x: 0, y: 1 });
    st = assignSetSlots(st, sets({ x: ["P1"], y: ["P3", "P4"] }));
    expect(slotsOf(st)).toEqual({ y: 1 });
    // slot 0 was just given up: a new set takes a slot never used yet first
    st = assignSetSlots(st, sets({ x: ["P1"], y: ["P3", "P4"], n: ["P2", "P5"] }));
    expect(st.slots.get("n")).toBe(2);
  });
  it("returns the previous state when nothing changed", () => {
    const st = assignSetSlots(null, sets({ x: ["P1", "P2"] }));
    expect(assignSetSlots(st, sets({ x: ["P2", "P1"], z: ["P9"] }))).toBe(st);
  });
  it("a new height: every set new, slots handed out again", () => {
    let st = assignSetSlots(null, sets({ x: ["P1", "P2"] }));
    st = assignSetSlots(st, new Map());
    expect(st.slots.size).toBe(0);
    st = assignSetSlots(st, sets({ q: ["P1", "P2"] }));
    expect(st.slots.get("q")).toBe(1);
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
