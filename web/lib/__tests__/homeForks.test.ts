import { describe, expect, it } from "vitest";
import { agoText, feedWeights, forkView, logX, tileHeights, type Lanes } from "../homeForks";

// synthetic feeds and pools only (public repository)
const W = "a".repeat(64), L = "b".repeat(64), N = "c".repeat(64), PREV = "d".repeat(64);
const lanes = (o: Partial<Lanes> = {}): Lanes => ({
  height: 101,
  active: W,
  from_ms: 1_000_000,
  parents: [{ hash: W, status: "canonical", kind: null }, { hash: L, status: "stale", kind: null }, { hash: PREV, status: "previous", kind: null }],
  lanes: [
    { pool: "F1", runs: [[0, 0, 0, 1], [100, 0, 0, 0]], end: 5000 },     // on the winner, empty first
    { pool: "F2", runs: [[50, 1, 0, 0], [2000, 0, 0, 0]], end: 5000 },   // on the other, then switches
    { pool: "F3", runs: [[60, 2, 0, 0]], end: 5000 },                    // the block before: not drawn
  ],
  blocks: [
    { hash: W, height: 100, best: true, miner: "MW", seen_ms: 999_000 },
    { hash: L, height: 100, best: false, miner: "ML", seen_ms: null, stale_only: true, work_ms: 1_000_050 },
    { hash: N, height: 101, best: true, miner: "MN", seen_ms: 1_004_000 },
  ],
  ...o,
});
const ep = (o: Partial<{ parent: string; kind: string; height: number; first_ms: number | null }> = {}) => ({ parent: L, height: 101, kind: "stale", first_ms: 1_000_000, ...o });

describe("fork tile rows", () => {
  it("one row per height, newest first, without other chains", () => {
    const rows = tileHeights([ep({ height: 5 }), ep({ height: 9, kind: "other_chain" }), ep({ height: 7 }), ep({ height: 7, kind: "invalid_coinbase", parent: W })]);
    expect(rows.map(r => [r.height, r.episodes.length])).toEqual([[7, 2], [5, 1]]);
  });

  it("weighs each feed by its pool's share, split over the pool's feeds", () => {
    const w = feedWeights(["F1", "F2", "F3", "F4"], f => ({ F1: "PA", F2: "PA", F3: "PB" } as Record<string, string>)[f] ?? null, p => (p === "PA" ? 30 : null));
    expect([...w]).toEqual([["F1", 15], ["F2", 15], ["F3", 0], ["F4", 0]]);
  });

  it("bands from the runs: winner and other by share, empty apart, other parents not drawn, until the next block", () => {
    const v = forkView([ep()], lanes(), new Map([["F1", 20], ["F2", 10], ["F3", 50]]));
    expect(v.winner).toEqual({ hash: W, name: "MW", arrival: { t: -1000, firstWork: false } });
    expect(v.other).toEqual({ hash: L, kind: "stale", name: "ML", arrival: { t: 50, firstWork: true }, recorded: true });
    expect(v.next).toEqual({ name: "MN", arrival: { t: 4000, firstWork: false } });
    expect(v.end).toBe(4000);
    expect(v.steps).toEqual([
      { t: 0, win: [0, 20, 0], other: [0, 0, 0] },
      { t: 50, win: [0, 20, 0], other: [10, 0, 0] },
      { t: 100, win: [20, 0, 0], other: [10, 0, 0] },
      { t: 2000, win: [30, 0, 0], other: [0, 0, 0] },
    ]);
    expect(v.endShares).toEqual([30, 0]);
  });

  it("ends at the first feed moving on when the next block has no time; invalid work counts apart", () => {
    const l = lanes({
      blocks: [],
      lanes: [{ pool: "F1", runs: [[0, 1, 1, 1]], end: 300 }, { pool: "F2", runs: [[10, 0, 0, 0]], end: 900 }],
      parents: [{ hash: W, status: "canonical", kind: null }, { hash: L, status: null, kind: "invalid_parent" }],
    });
    const v = forkView([ep({ kind: "invalid_parent" })], l, new Map([["F1", 5], ["F2", 7]]));
    expect(v.end).toBe(300);
    expect(v.other).toMatchObject({ kind: "invalid_parent", recorded: false, arrival: null, name: null });
    expect(v.steps.at(-1)).toEqual({ t: 10, win: [7, 0, 0], other: [0, 0, 5] });
    expect(v.endShares).toEqual([7, 5]);
  });

  it("an invalid coinbase on our own chain has no other block", () => {
    const v = forkView([ep({ kind: "invalid_coinbase", parent: W })], lanes(), new Map());
    expect(v.other).toMatchObject({ hash: null, kind: "invalid_coinbase" });
  });

  it("log time axis and ages", () => {
    const x = logX(600_000, 300);
    expect(x(0)).toBe(0);
    expect(x(600_000)).toBeCloseTo(300);
    expect(x(1000)).toBeLessThan(x(10_000));
    expect(agoText(0, 29 * 86_400_000 + 5)).toBe("29d");
    expect(agoText(0, 3 * 3_600_000)).toBe("3h");
  });
});
