import { describe, expect, it } from "vitest";
import { feedShares } from "../feedShares";

// synthetic pools and feeds only (public repository)
const W = { from_height: 1000, to_height: 3015 };

describe("feedShares", () => {
  const blocks = [
    { pool: "Pool A", blocks: 1000 }, { pool: "Pool B", blocks: 600 }, { pool: "Pool C", blocks: 300 },
    { pool: "Unknown", blocks: 16 }, { pool: null, blocks: 100 },
  ];

  it("a feed gets the share of the pool its templates pay in most sets", () => {
    const r = feedShares(W, blocks, [
      { feed: "a-feed", pool: "Pool A", sets: 900 }, { feed: "a-feed", pool: "Pool B", sets: 100 },
      { feed: "proxy", pool: "Pool A", sets: 50 },
    ]);
    expect(r.blocks).toBe(2016);
    expect(r.feeds).toEqual([
      { feed: "a-feed", pool: "Pool A", blocks: 1000, paid_fraction: 0.9 },
      { feed: "proxy", pool: "Pool A", blocks: 1000, paid_fraction: 1 },
    ]);
  });

  it("a paid pool that mined nothing has 0 blocks; an unidentified payer has no share", () => {
    const r = feedShares(W, blocks, [{ feed: "f1", pool: "Pool D", sets: 10 }, { feed: "f2", pool: null, sets: 10 }]);
    expect(r.feeds.find(f => f.feed === "f1")).toMatchObject({ pool: "Pool D", blocks: 0 });
    expect(r.feeds.find(f => f.feed === "f2")).toMatchObject({ pool: null, blocks: null });
  });

  it("coverage: blocks of pools no feed pays, and of unidentified pools", () => {
    const r = feedShares(W, blocks, [{ feed: "a", pool: "Pool A", sets: 1 }, { feed: "x", pool: "Pool B", sets: 0 }]);
    // Pool B's only feed row has 0 sets: not counted as paid
    expect(r.not_collected).toBe(900);
    expect(r.unidentified).toBe(116);
  });

  it("ties go to the pool name, so the answer is stable", () => {
    const r = feedShares(W, blocks, [{ feed: "t", pool: "Pool C", sets: 5 }, { feed: "t", pool: "Pool B", sets: 5 }]);
    expect(r.feeds[0].pool).toBe("Pool B");
  });
});

describe("feedShares with hidden feeds", () => {
  it("leaves a hidden feed out of the answer, but its pool still counts as collected", () => {
    const r = feedShares(W, [{ pool: "Pool A", blocks: 10 }, { pool: "Pool B", blocks: 5 }],
      [{ feed: "shown", pool: "Pool A", sets: 3 }, { feed: "hidden", pool: "Pool B", sets: 3 }], new Set(["hidden"]));
    expect(r.feeds.map(f => f.feed)).toEqual(["shown"]);
    expect(r.not_collected).toBe(0);
  });
});
