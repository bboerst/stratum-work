import { describe, expect, it } from "vitest";
import {
  classifyFeedHistory,
  foreignPoolFromOutputs,
  foreignPoolFromRawTemplate,
  identifyTemplatePaidPool,
  isForeignPayer,
  MIGRATION_MIN_HEIGHTS,
  pickUsualPool,
  rawTemplateAddresses,
  type FeedCountRow,
} from "../foreignCoinbase";
import { EPOCH_BLOCKS } from "../templateProviders";
import type { PoolAddressMap } from "../poolAddresses";

// Synthetic pools and feeds only (public repository).
const E0 = 400;
const H0 = E0 * EPOCH_BLOCKS;
const H1 = (E0 + 1) * EPOCH_BLOCKS;

function span(feed: string, from: number, count: number, pool: string | null, sets = 10, templates = 20): FeedCountRow[] {
  const out: FeedCountRow[] = [];
  for (let i = 0; i < count; i++) out.push({ height: from + i, feed, pool, sets, templates });
  return out;
}

describe("isForeignPayer and pickUsualPool", () => {
  it("marks identified differing pools as foreign, never null or marketplace pools", () => {
    expect(isForeignPayer("Pool B", "Pool A")).toBe(true);
    expect(isForeignPayer("Pool A", "Pool A")).toBe(false);
    expect(isForeignPayer(null, "Pool A")).toBe(false);
    expect(isForeignPayer("Pool B", null)).toBe(false);
    expect(isForeignPayer("NiceHash", "Pool A")).toBe(false);
    expect(isForeignPayer("Pool B", "NiceHash")).toBe(false);
  });

  it("breaks ties by templates, then identified over null, then pool name", () => {
    const byTemplates = new Map<string | null, { sets: number; templates: number }>([
      ["Pool A", { sets: 10, templates: 15 }],
      ["Pool B", { sets: 10, templates: 25 }],
    ]);
    expect(pickUsualPool(byTemplates)).toBe("Pool B");

    const idOverNull = new Map<string | null, { sets: number; templates: number }>([
      [null, { sets: 10, templates: 10 }],
      ["Pool C", { sets: 10, templates: 10 }],
    ]);
    expect(pickUsualPool(idOverNull)).toBe("Pool C");

    const byName = new Map<string | null, { sets: number; templates: number }>([
      ["Pool C", { sets: 10, templates: 10 }],
      ["Pool B", { sets: 10, templates: 10 }],
    ]);
    expect(pickUsualPool(byName)).toBe("Pool B");
  });
});

describe("classifyFeedHistory", () => {
  it("normal matching feed: keeps every row and reports zero foreign sets", () => {
    const rows = span("feed-a", H0, 300, "Pool A", 10, 30);
    const c = classifyFeedHistory(rows).get("feed-a")!;
    expect(c.currentUsual).toBe("Pool A");
    expect(c.migratedAt).toBeNull();
    expect(c.keptSets).toBe(3000);
    expect(c.currentUsualSets).toBe(3000);
    expect(c.foreignSets).toBe(0);
    expect(c.episodes).toEqual([]);
    expect([...c.paidPools]).toEqual(["Pool A"]);
  });

  it("cross-pool episodic bleed: excludes foreign rows, records maximal episodes, and preserves same-height own work", () => {
    const rows: FeedCountRow[] = [
      ...span("feed-a", H0, 500, "Pool A", 10, 20),
      // Episode 1: 14 heights alongside own work
      ...span("feed-a", H0 + 100, 14, "Pool B", 5, 12),
      // Episode 2: 80 heights (< 144 migration threshold) replacing own work
      ...span("feed-a", H0 + 500, 80, "Pool B", 10, 25),
      // Back to Pool A
      ...span("feed-a", H0 + 580, 420, "Pool A", 10, 20),
      // Unidentified rows scattered across 50 heights: preserved in keptSets
      ...span("feed-a", H0 + 20, 50, null, 4, 8),
    ];
    const c = classifyFeedHistory(rows).get("feed-a")!;
    expect(c.currentUsual).toBe("Pool A");
    expect(c.migratedAt).toBeNull();
    expect(c.foreignSets).toBe(14 * 5 + 80 * 10);
    expect(c.foreignTemplates).toBe(14 * 12 + 80 * 25);
    expect(c.keptSets).toBe((500 + 420) * 10 + 50 * 4);
    expect(c.currentUsualSets).toBe((500 + 420) * 10);
    expect([...c.paidPools]).toEqual(["Pool A"]);
    expect(c.episodes).toEqual([
      { pool: "Pool B", start_height: H0 + 100, end_height: H0 + 113, heights: 14, sets: 70, templates: 168 },
      { pool: "Pool B", start_height: H0 + 500, end_height: H0 + 579, heights: 80, sets: 800, templates: 2000 },
    ]);
  });

  it("unknown-payout rows and unidentified feeds are never marked foreign", () => {
    const mixed: FeedCountRow[] = [
      ...span("feed-a", H0, 200, "Pool A", 9, 9),
      ...span("feed-a", H0, 200, null, 1, 1),
      ...span("feed-u", H0, 200, null, 10, 10),
      ...span("feed-u", H0 + 50, 10, "Pool B", 2, 2), // feed-u has no identified usual pool
    ];
    const out = classifyFeedHistory(mixed);
    const a = out.get("feed-a")!;
    expect(a.currentUsual).toBe("Pool A");
    expect(a.foreignSets).toBe(0);
    expect(a.currentUsualSets / a.keptSets).toBeCloseTo(0.9);

    const u = out.get("feed-u")!;
    expect(u.currentUsual).toBeNull();
    expect(u.foreignSets).toBe(0);
    expect(u.episodes).toEqual([]);
  });

  it("NiceHash rows and NiceHash-usual feeds are never marked foreign", () => {
    const rows: FeedCountRow[] = [
      ...span("feed-a", H0, 200, "Pool A", 9, 9),
      ...span("feed-a", H0 + 10, 20, "NiceHash", 5, 5),
      ...span("feed-nh", H0, 200, "NiceHash", 10, 10),
      ...span("feed-nh", H0 + 20, 30, "Pool B", 5, 5),
    ];
    const out = classifyFeedHistory(rows);
    expect(out.get("feed-a")!.foreignSets).toBe(0);
    expect(out.get("feed-a")!.currentUsual).toBe("Pool A");
    expect(out.get("feed-nh")!.foreignSets).toBe(0);
    expect(out.get("feed-nh")!.currentUsual).toBe("NiceHash");
  });

  it("legitimate pool migration across epochs: keeps both epochs' work and switches current usual pool", () => {
    const rows: FeedCountRow[] = [
      ...span("proxy-1", H0, EPOCH_BLOCKS, "Pool Old", 10, 20),
      ...span("proxy-1", H1, 400, "Pool New", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("proxy-1")!;
    expect(c.currentUsual).toBe("Pool New");
    expect(c.migratedAt).toBe(H1);
    expect(c.foreignSets).toBe(0);
    expect(c.episodes).toEqual([]);
    expect(c.usualByHeight.get(H0)).toBe("Pool Old");
    expect(c.usualByHeight.get(H1 - 1)).toBe("Pool Old");
    expect(c.usualByHeight.get(H1)).toBe("Pool New");
    expect(c.currentUsualSets).toBe(4000);
    expect(c.keptSets).toBe(4000);
    expect([...c.paidPools].sort()).toEqual(["Pool New", "Pool Old"]);
  });

  it("legitimate pool migration mid-epoch (late switch): recognizes the switch after >= 144 heights", () => {
    const switchAt = H0 + 1400;
    const rows: FeedCountRow[] = [
      ...span("proxy-late", H0, 1400, "Pool Old", 10, 20),
      ...span("proxy-late", switchAt, 300, "Pool New", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("proxy-late")!;
    expect(c.currentUsual).toBe("Pool New");
    expect(c.migratedAt).toBe(switchAt);
    expect(c.foreignSets).toBe(0);
    expect(c.usualByHeight.get(switchAt - 1)).toBe("Pool Old");
    expect(c.usualByHeight.get(switchAt)).toBe("Pool New");
  });

  it("legitimate pool migration mid-epoch (early switch): preserves pre-switch prefix as Pool Old", () => {
    const switchAt = H0 + 300;
    const rows: FeedCountRow[] = [
      ...span("proxy-early", H0, 300, "Pool Old", 10, 20),
      ...span("proxy-early", switchAt, 1716, "Pool New", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("proxy-early")!;
    expect(c.currentUsual).toBe("Pool New");
    expect(c.migratedAt).toBe(switchAt);
    expect(c.foreignSets).toBe(0);
    expect(c.usualByHeight.get(H0)).toBe("Pool Old");
    expect(c.usualByHeight.get(switchAt)).toBe("Pool New");
  });

  it("legitimate pool migration straddling an epoch boundary: recognized once >= 144 consecutive heights pass", () => {
    const switchAt = H1 - 80;
    const rows: FeedCountRow[] = [
      ...span("proxy-edge", H0 + 120, EPOCH_BLOCKS - 200, "Pool Old", 10, 20),
      // 80 heights in E0 + 120 heights in E1 = 200 >= 144 consecutive heights of Pool New
      ...span("proxy-edge", switchAt, 200, "Pool New", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("proxy-edge")!;
    expect(c.currentUsual).toBe("Pool New");
    expect(c.migratedAt).toBe(switchAt);
    expect(c.foreignSets).toBe(0);
  });

  it("short foreign bleed at the start of a new epoch (< 144 heights) is NOT mistaken for a migration", () => {
    const rows: FeedCountRow[] = [
      ...span("feed-a", H0, EPOCH_BLOCKS, "Pool A", 10, 20),
      // Only 40 heights into E1, all bleeding Pool B
      ...span("feed-a", H1, 40, "Pool B", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("feed-a")!;
    expect(c.currentUsual).toBe("Pool A");
    expect(c.migratedAt).toBeNull();
    expect(c.foreignSets).toBe(400);
    expect(c.episodes).toEqual([
      { pool: "Pool B", start_height: H1, end_height: H1 + 39, heights: 40, sets: 400, templates: 800 },
    ]);
  });

  it("foreign bleed AFTER a legitimate migration is still excluded against the new usual pool", () => {
    const switchAt = H0 + 1000;
    const rows: FeedCountRow[] = [
      ...span("proxy-bleed", H0, 1000, "Pool Old", 10, 20),
      ...span("proxy-bleed", switchAt, 400, "Pool New", 10, 20),
      ...span("proxy-bleed", switchAt + 400, 15, "Pool Rogue", 10, 20),
      ...span("proxy-bleed", switchAt + 415, 400, "Pool New", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("proxy-bleed")!;
    expect(c.currentUsual).toBe("Pool New");
    expect(c.migratedAt).toBe(switchAt);
    expect(c.foreignSets).toBe(150);
    expect(c.episodes).toEqual([
      { pool: "Pool Rogue", start_height: switchAt + 400, end_height: switchAt + 414, heights: 15, sets: 150, templates: 300 },
    ]);
    expect(MIGRATION_MIN_HEIGHTS).toBe(144);
  });

  it("short left-edge previous-epoch slice (15 heights Pool A + 2,001 heights Pool B) uses full-epoch context and drops 0 rows", () => {
    const leftFrom = H1 - 15;
    const rows: FeedCountRow[] = [
      ...span("edge-mig", leftFrom, 15, "Pool A", 10, 20),
      ...span("edge-mig", H1, 2001, "Pool B", 10, 20),
    ];
    const c = classifyFeedHistory(rows, {
      epochContext: [
        { epoch: E0, feed: "edge-mig", pool: "Pool A", heights: EPOCH_BLOCKS - 15, sets: (EPOCH_BLOCKS - 15) * 10, templates: (EPOCH_BLOCKS - 15) * 20 },
      ],
    }).get("edge-mig")!;
    expect(c.currentUsual).toBe("Pool B");
    expect(c.migratedAt).toBe(H1);
    expect(c.foreignSets).toBe(0);
    expect(c.episodes).toEqual([]);
    expect(c.usualByHeight.get(leftFrom)).toBe("Pool A");
    expect(c.usualByHeight.get(H1 - 1)).toBe("Pool A");
    expect(c.usualByHeight.get(H1)).toBe("Pool B");
    expect([...c.paidPools].sort()).toEqual(["Pool A", "Pool B"]);
  });

  it("sparse feed where no epoch reaches 144 heights (50 Pool A in E0 + 50 Pool B in E1) stays conservative and drops 0 rows", () => {
    const rows: FeedCountRow[] = [
      ...span("sparse-feed", H0, 50, "Pool A", 10, 20),
      ...span("sparse-feed", H1, 50, "Pool B", 10, 20),
    ];
    const c = classifyFeedHistory(rows).get("sparse-feed")!;
    expect(c.foreignSets).toBe(0);
    expect(c.foreignTemplates).toBe(0);
    expect(c.episodes).toEqual([]);
    expect(c.keptSets).toBe(1000);
    expect([...c.paidPools].sort()).toEqual(["Pool A", "Pool B"]);
    expect(c.usualByHeight.get(H0)).toBeNull();
    expect(c.usualByHeight.get(H1)).toBeNull();
  });
});

describe("live template foreign detection", () => {
  const map: PoolAddressMap = {
    addrA: { pool: "Pool A" },
    addrB: { pool: "Pool B" },
    addrNH: { pool: "NiceHash" },
  };

  it("identifies foreign outputs while preserving matching, unknown, multi-output own, and NiceHash outputs", () => {
    expect(identifyTemplatePaidPool([{ address: "addrA" }], map, "Pool A")).toBe("Pool A");
    expect(foreignPoolFromOutputs([{ address: "addrA" }], "Pool A", map)).toBeNull();
    expect(foreignPoolFromOutputs([{ address: "addrB" }], "Pool A", map)).toBe("Pool B");
    // Multi-output paying own pool + another: not foreign
    expect(foreignPoolFromOutputs([{ address: "addrB" }, { address: "addrA" }], "Pool A", map)).toBeNull();
    // Unknown address: not foreign
    expect(foreignPoolFromOutputs([{ address: "addrUnknown" }], "Pool A", map)).toBeNull();
    // NiceHash output: never foreign
    expect(foreignPoolFromOutputs([{ address: "addrNH" }], "Pool A", map)).toBeNull();
    // No usual pool / NiceHash usual pool / unloaded map: never foreign
    expect(foreignPoolFromOutputs([{ address: "addrB" }], null, map)).toBeNull();
    expect(foreignPoolFromOutputs([{ address: "addrB" }], "NiceHash", map)).toBeNull();
    expect(foreignPoolFromOutputs([{ address: "addrB" }], "Pool A", null)).toBeNull();
  });

  it("detects foreign payout directly from raw coinbase bytes", () => {
    const cb1 = "0200000001" + "00".repeat(32) + "ffffffff" + "10" + "031ce40e";
    const en1 = "a1b2c3d4";
    const cb2A = "ffffffff0100f2052a01000000160014" + "11".repeat(20) + "00000000";
    const cb2B = "ffffffff0100f2052a01000000160014" + "22".repeat(20) + "00000000";
    const cb2U = "ffffffff0100f2052a01000000160014" + "33".repeat(20) + "00000000";
    const tplA = { coinbase1: cb1, extranonce1: en1, extranonce2_length: 8, coinbase2: cb2A };
    const tplB = { coinbase1: cb1, extranonce1: en1, extranonce2_length: 8, coinbase2: cb2B };
    const tplU = { coinbase1: cb1, extranonce1: en1, extranonce2_length: 8, coinbase2: cb2U };
    const [addrA] = rawTemplateAddresses(tplA);
    const [addrB] = rawTemplateAddresses(tplB);
    expect(addrA).toBeTruthy();
    expect(addrB).toBeTruthy();
    expect(addrA).not.toBe(addrB);
    const rawMap: PoolAddressMap = { [addrA]: { pool: "Pool A" }, [addrB]: { pool: "Pool B" } };
    expect(foreignPoolFromRawTemplate(tplA, "Pool A", rawMap)).toBeNull();
    expect(foreignPoolFromRawTemplate(tplB, "Pool A", rawMap)).toBe("Pool B");
    expect(foreignPoolFromRawTemplate(tplU, "Pool A", rawMap)).toBeNull();
    expect(foreignPoolFromRawTemplate({ coinbase1: "bad", extranonce1: "", extranonce2_length: 4, coinbase2: "" }, "Pool A", rawMap)).toBeNull();
  });
});
