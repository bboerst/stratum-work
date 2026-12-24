import { describe, expect, it } from "vitest";
import { feedShares, type FeedPoolRow } from "../feedShares";
import { EPOCH_BLOCKS } from "../templateProviders";

// synthetic pools and feeds only (public repository)
const W = { from_height: 1000, to_height: 3015 };

describe("feedShares", () => {
  const blocks = [
    { pool: "Pool A", blocks: 1000 }, { pool: "Pool B", blocks: 600 }, { pool: "Pool C", blocks: 300 },
    { pool: "Unknown", blocks: 16 }, { pool: null, blocks: 100 },
  ];

  it("leaves out foreign rows paying another identified pool while keeping unidentified rows in paid_fraction", () => {
    const r = feedShares(W, blocks, [
      { feed: "a-feed", pool: "Pool A", sets: 950 },
      { feed: "a-feed", pool: "Pool B", sets: 100 }, // foreign: left out
      { feed: "a-feed", pool: null, sets: 50 },      // unidentified: preserved
      { feed: "proxy", pool: "Pool A", sets: 50 },
    ]);
    expect(r.blocks).toBe(2016);
    expect(r.feeds).toEqual([
      { feed: "a-feed", pool: "Pool A", blocks: 1000, paid_fraction: 0.95, foreign_sets: 100 },
      { feed: "proxy", pool: "Pool A", blocks: 1000, paid_fraction: 1 },
    ]);
    // Pool B was only paid on a foreign row, so it does not count as collected.
    expect(r.not_collected).toBe(900);
  });

  it("preserves NiceHash rows in paid_fraction without marking them foreign", () => {
    const r = feedShares(W, blocks, [
      { feed: "a-feed", pool: "Pool A", sets: 900 },
      { feed: "a-feed", pool: "NiceHash", sets: 100 },
    ]);
    expect(r.feeds).toEqual([
      { feed: "a-feed", pool: "Pool A", blocks: 1000, paid_fraction: 0.9 },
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

  it("records foreign episodes from per-height rows and moves paid_fraction when foreign rows are excluded", () => {
    const H0 = 400 * EPOCH_BLOCKS;
    const rows: FeedPoolRow[] = [];
    for (let i = 0; i < 300; i++) {
      rows.push({ height: H0 + i, feed: "feed-x", pool: "Pool A", sets: 19, templates: 38 });
      rows.push({ height: H0 + i, feed: "feed-x", pool: null, sets: 1, templates: 2 });
    }
    for (let i = 100; i < 120; i++) {
      rows.push({ height: H0 + i, feed: "feed-x", pool: "Pool B", sets: 25, templates: 50 });
    }
    const r = feedShares({ from_height: H0, to_height: H0 + 299 }, blocks, rows);
    expect(r.feeds).toEqual([
      {
        feed: "feed-x",
        pool: "Pool A",
        blocks: 1000,
        paid_fraction: 0.95,
        foreign_sets: 500,
        foreign_episodes: [
          { pool: "Pool B", start_height: H0 + 100, end_height: H0 + 119, heights: 20, sets: 500, templates: 1000 },
        ],
      },
    ]);
  });

  it("handles a legitimate pool migration across epochs without dropping post-migration rows", () => {
    const E0 = 400 * EPOCH_BLOCKS;
    const E1 = 401 * EPOCH_BLOCKS;
    const rows: FeedPoolRow[] = [];
    for (let i = 0; i < 1600; i++) {
      rows.push({ height: E0 + 416 + i, feed: "migrated", pool: "Pool A", sets: 10, templates: 20 });
    }
    for (let i = 0; i < 416; i++) {
      rows.push({ height: E1 + i, feed: "migrated", pool: "Pool B", sets: 10, templates: 20 });
    }
    const r = feedShares({ from_height: E0 + 416, to_height: E1 + 415 }, blocks, rows);
    expect(r.feeds).toEqual([
      { feed: "migrated", pool: "Pool B", blocks: 600, paid_fraction: 1 },
    ]);
    // Both Pool A (pre-migration) and Pool B (post-migration) were genuinely collected in the window.
    expect(r.not_collected).toBe(300);
  });

  it("preserves a short 15-height previous-epoch slice on an epoch-boundary switch when prior epoch context is given", () => {
    const E0 = 400;
    const H1 = (E0 + 1) * EPOCH_BLOCKS;
    const from = H1 - 15;
    const rows: FeedPoolRow[] = [];
    for (let i = 0; i < 15; i++) rows.push({ height: from + i, feed: "edge-mig", pool: "Pool A", sets: 10, templates: 20 });
    for (let i = 0; i < 2001; i++) rows.push({ height: H1 + i, feed: "edge-mig", pool: "Pool B", sets: 10, templates: 20 });
    const r = feedShares(
      { from_height: from, to_height: H1 + 2000 },
      blocks,
      rows,
      new Set(),
      { epochContext: [{ epoch: E0, feed: "edge-mig", pool: "Pool A", heights: 2001, sets: 20010, templates: 40020 }] },
    );
    expect(r.feeds).toEqual([
      { feed: "edge-mig", pool: "Pool B", blocks: 600, paid_fraction: 1 },
    ]);
    // Pool A (15 heights in E0) was NOT dropped as foreign, so both Pool A and Pool B count as collected.
    expect(r.not_collected).toBe(300);
  });
});

describe("feedShares with hidden feeds", () => {
  it("omits hidden feeds, redacts hidden pools from both feeds[].pool and foreign_episodes, and still counts them as collected", () => {
    const H0 = 400 * EPOCH_BLOCKS;
    const rows: FeedPoolRow[] = [];
    for (let i = 0; i < 150; i++) {
      rows.push({ height: H0 + i, feed: "shown", pool: "Pool A", sets: 10, templates: 10 });
      rows.push({ height: H0 + i, feed: "proxy-to-hidden", pool: "HiddenPool", sets: 10, templates: 10 });
    }
    rows.push({ height: H0 + 10, feed: "shown", pool: "HiddenPool", sets: 5, templates: 5 });
    rows.push({ height: H0, feed: "HiddenPool", pool: "HiddenPool", sets: 10, templates: 10 });

    const r = feedShares(
      { from_height: H0, to_height: H0 + 149 },
      [{ pool: "Pool A", blocks: 10 }, { pool: "HiddenPool", blocks: 5 }],
      rows,
      new Set(["HiddenPool"]),
    );
    expect(JSON.stringify(r)).not.toContain("HiddenPool");
    expect(r.feeds).toEqual([
      { feed: "proxy-to-hidden", pool: null, blocks: null, paid_fraction: 1 },
      {
        feed: "shown",
        pool: "Pool A",
        blocks: 10,
        paid_fraction: 1,
        foreign_sets: 5,
        foreign_episodes: [
          { pool: null, start_height: H0 + 10, end_height: H0 + 10, heights: 1, sets: 5, templates: 5 },
        ],
      },
    ]);
    expect(r.not_collected).toBe(0);
  });
});
