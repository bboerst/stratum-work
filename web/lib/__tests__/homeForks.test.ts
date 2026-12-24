import { describe, expect, it } from "vitest";
import { agoText, axisMax, clampLabel, feedWeights, forkView, forkViews, listHeights, logX, poolShares, tileHeights, type Lanes } from "../homeForks";
import type { GroupColumn, TemplateGroup } from "../templateProviders";
import type { FeedShare } from "../feedShares";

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

  it("propagates template-provider credit for both competing blocks (#463)", () => {
    const winCredit = { state: "provider" as const, feeds: ["F1"], providers: [{ name: "PA", feeds: ["F1"] }], epoch: 500 };
    const staleCredit = { state: "header_only" as const, feeds: [], providers: [], epoch: null };
    const l = lanes({
      blocks: [
        { hash: W, height: 100, best: true, miner: "MW", seen_ms: 999_000, credit: winCredit },
        { hash: L, height: 100, best: false, miner: "ML", seen_ms: null, stale_only: true, work_ms: 1_000_050, credit: staleCredit },
        { hash: N, height: 101, best: true, miner: "MN", seen_ms: 1_004_000 },
      ],
    });
    const v = forkView([ep()], l, new Map([["F1", 20], ["F2", 10]]));
    expect(v.winner.credit).toEqual(winCredit);
    expect(v.other.credit).toEqual(staleCredit);
  });

  it("log time axis and ages", () => {
    const x = logX(600_000, 300);
    expect(x(0)).toBe(0);
    expect(x(600_000)).toBeCloseTo(300);
    expect(x(1000)).toBeLessThan(x(10_000));
    expect(agoText(0, 29 * 86_400_000 + 5)).toBe("29d");
    expect(agoText(0, 3 * 3_600_000)).toBe("3h");
  });

  it("clamps SVG labels inside [0, w] so they never spill over adjacent text or past the right edge", () => {
    expect(clampLabel(0, 44, 180)).toEqual({ x: 0, anchor: "start" });
    expect(clampLabel(15, 44, 180)).toEqual({ x: 0, anchor: "start" });
    expect(clampLabel(90, 44, 180)).toEqual({ x: 90, anchor: "middle" });
    expect(clampLabel(170, 44, 180)).toEqual({ x: 180, anchor: "end" });
    expect(clampLabel(10, 80, 60)).toEqual({ x: 0, anchor: "start" });
  });
});

describe("the Forks page's list", () => {
  const eps = [
    ep({ height: 9, kind: "other_chain" }),
    ep({ height: 8, kind: "undetermined" }),
    ep({ height: 7 }), ep({ height: 7, kind: "invalid_coinbase", parent: W }),
    ep({ height: 6, kind: "bitcoin_block", parent: "e".repeat(64) }),
    ep({ height: 6, kind: "bitcoin_block", parent: "f".repeat(64) }),
    ep({ height: 5, kind: "never_appeared" }),
    ep({ height: 4, kind: "invalid_parent" }),
  ];
  it("lists a height when any of its episodes is in a chosen group, with all of its episodes; counts heights and episodes separately", () => {
    const all = listHeights(eps, new Set(["stale", "bitcoin_block", "never_appeared", "invalid", "undetermined"] as const));
    expect(all.rows.map(r => [r.height, r.episodes.length])).toEqual([[8, 1], [7, 2], [6, 2], [5, 1], [4, 1]]);
    expect(all.counts).toEqual({ undetermined: 1, stale: 1, bitcoin_block: 1, invalid: 2, never_appeared: 1 });
    expect(all.episodeCounts).toEqual({ undetermined: 1, stale: 1, bitcoin_block: 2, invalid: 2, never_appeared: 1 });
    expect(all.shownEpisodes).toBe(7);
    const invalid = listHeights(eps, new Set(["invalid"] as const));
    expect(invalid.rows.map(r => [r.height, r.episodes.map(e => e.kind)])).toEqual([[7, ["stale", "invalid_coinbase"]], [4, ["invalid_parent"]]]);
    expect(invalid.counts).toEqual(all.counts);
    expect(invalid.episodeCounts).toEqual(all.episodeCounts);
    expect(invalid.shownEpisodes).toBe(3);
  });

  const feed = (f: string, pool: string | null, blocks: number | null): FeedShare => ({ feed: f, pool, blocks, paid_fraction: 1 });
  const group = (pool: string, n: number): TemplateGroup =>
    ({ name: pool, n, colour: "#123456", hatched: false, pools: [pool], payers: [pool], feeds: [], kind: "producer", creators: [], via: [] });
  const cols: GroupColumn[] = [{ label: "0", title: "0", tot: 100, groups: [group("PA", 40), group("PB", 60)] }];
  const byFeed = new Map([["F1", feed("F1", "PA", 201.6)], ["F2", feed("F2", "PC", 403.2)], ["F3", feed("F3", null, null)]]);

  it("takes a pool's share in the fork's epoch, else of the last 2,016 blocks", () => {
    const share = poolShares(cols, byFeed);
    expect(share(101, "PA")).toBe(40);                    // the epoch holding 100
    expect(share(101, "PC")).toBe(0);                     // no blocks in that epoch
    expect(share(5000, "PA")).toBeCloseTo(10);            // no column for the epoch: the last 2,016 blocks
    expect(share(5000, "PC")).toBeCloseTo(20);
    expect(share(5000, "PZ")).toBeNull();
    expect(poolShares(null, null)(101, "PA")).toBeNull();
  });

  it("views only the rows whose runs were read, on an axis of at least ten minutes", () => {
    const rows = [{ height: 101, episodes: [ep()] }, { height: 99, episodes: [ep({ height: 99 })] }, { height: 98, episodes: [ep({ height: 98 })] }];
    const views = forkViews(rows, new Map([[101, lanes()], [99, null]]), cols, byFeed);
    expect(views.map(v => v.height)).toEqual([101]);
    expect(views[0].endShares[0]).toBe(40);   // F1 (PA, 40 in the epoch) and F2 (PC, none in the epoch)
    expect(axisMax(views)).toBe(600_000);
    expect(axisMax([{ end: 900_000 }])).toBe(900_000);
  });
});
