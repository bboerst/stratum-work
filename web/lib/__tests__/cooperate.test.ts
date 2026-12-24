import { describe, expect, it } from "vitest";
import { NEVER_FOREIGN_POOLS } from "../foreignCoinbase";
import type { TemplateGroup } from "../templateProviders";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED } from "../templateProviders";
import {
  coalition, columnBands, columnFirst, countText, epochColumnsOf, fewestAbove, fewestAboveHalf, isComplete,
  marginText, rangeReason,
} from "../cooperate";

// synthetic groups only (public repository): providers P1…, pools X1…
function g(kind: TemplateGroup["kind"], n: number, o: Partial<TemplateGroup> = {}): TemplateGroup {
  return { name: o.name ?? `P${n}`, n, colour: "#123456", hatched: false, pools: [], payers: [], feeds: [], kind, creators: [], via: [], ...o };
}
const col = (groups: TemplateGroup[], tot = groups.reduce((s, x) => s + x.n, 0)) => ({ tot, groups });

describe("fewest units above half", () => {
  it("is strict: exactly half is not enough", () => {
    expect(fewestAboveHalf([1008, 1008], 2016)).toEqual({ k: 2, top: 2016 });
    expect(fewestAboveHalf([1009, 1007], 2016)).toEqual({ k: 1, top: 1009 });
  });
  it("takes the largest first, in any input order", () => {
    expect(fewestAboveHalf([100, 600, 300, 1000], 2016)).toEqual({ k: 2, top: 1600 });
  });
  it("none when the units can't reach half", () => {
    expect(fewestAboveHalf([], 10)).toBeNull();
    expect(fewestAboveHalf([0, 0], 0)).toBeNull();
  });
});

describe("coalition count per epoch", () => {
  it("counts providers, miner-built per creator, and is firm when nothing is unplaced", () => {
    const c = coalition(col([g("producer", 700), g("producer", 500), g("producer", 400),
      g("miner", 416, { creators: [["c1", 300], ["c2", 116]] })]));
    expect(c).toMatchObject({ k: 2, lo: 2, hi: 2, tot: 2016, top: 1200, minerBuilt: 416, notCollected: 0, unidentified: 0 });
  });

  it("a miner-built group is one unit per creator, never one big unit", () => {
    // as one unit, 1,000 miner-built blocks would make k = 2; split per creator it takes three providers
    const c = coalition(col([g("producer", 400), g("producer", 350), g("producer", 266),
      g("miner", 1000, { creators: Array.from({ length: 40 }, (_, i) => [`c${i}`, 20] as [string, number]) })]));
    // 40 creators listed = 800 blocks; the other 200 (past the server's cap) are one unit each
    expect(c.k).toBe(3);
    expect(c.minerBuilt).toBe(1000);
  });

  it("unplaced blocks give the range: each its own unit, or joined to the largest, or one hidden unit", () => {
    // 2,016 blocks: providers 900, 300, 300, 300; 216 not on our feeds (pools X1 120, X2 96)
    const c = coalition(col([g("producer", 900), g("producer", 300, { name: "A" }), g("producer", 300, { name: "B" }),
      g("producer", 300, { name: "C" }), g("other", 216, { name: NOT_ON_FEEDS, via: [["X1", 120], ["X2", 96]] })]));
    expect(c.k).toBe(2);            // 900 + 300 > 1,008
    expect(c.hi).toBe(2);           // each unplaced block alone changes nothing
    expect(c.lo).toBe(1);           // joined to the largest: 1,116 > 1,008
    expect(countText(c)).toBe("1–2");
    expect(c.notCollected).toBe(216);
  });

  it("unidentified blocks are one unit each in the count, and can all join the largest in the range", () => {
    const c = coalition(col([g("producer", 500), g("producer", 480, { name: "A" }), g("producer", 476, { name: "B" }),
      g("other", 560, { name: UNIDENTIFIED })]));
    // unidentified blocks one each: 500 + 480 = 980 isn't above 1,008, 500 + 480 + 476 is: k = 3
    expect(c.k).toBe(3);
    expect(c.hi).toBe(3);
    expect(c.lo).toBe(1);           // joined: 500 + 560 = 1,060 > 1,008
    expect(c.unidentified).toBe(560);
  });

  it("several-providers unplaced blocks are one unit each and widen the range like unidentified", () => {
    const c = coalition(col([g("producer", 500), g("producer", 480, { name: "A" }), g("producer", 476, { name: "B" }),
      g("other", 560, { name: SEVERAL_PROVIDERS, via: [["X1", 560]] })]));
    expect(c.k).toBe(3);
    expect(c.hi).toBe(3);
    expect(c.lo).toBe(1);
    expect(c.several).toBe(560);
    expect(c.notCollected).toBe(0);
    expect(c.unidentified).toBe(0);
  });

  it("lo <= k <= hi on uneven unplaced blocks", () => {
    const c = coalition(col([g("producer", 600), g("producer", 400, { name: "A" }), g("producer", 300, { name: "B" }),
      g("producer", 200, { name: "C" }), g("other", 300, { name: NOT_ON_FEEDS, via: [["X1", 200], ["X2", 100]] }),
      g("other", 216, { name: UNIDENTIFIED })]));
    expect(c.lo!).toBeLessThanOrEqual(c.k!);
    expect(c.k!).toBeLessThanOrEqual(c.hi!);
    expect(c.tot).toBe(2016);
  });

  it("a partial epoch counts against its blocks so far", () => {
    const c = coalition(col([g("producer", 60), g("producer", 50, { name: "A" }), g("producer", 34, { name: "B" })]));
    expect(c.tot).toBe(144);
    expect(c.k).toBe(2);
  });

  it("no blocks: no count", () => {
    expect(coalition(col([]))).toMatchObject({ k: null, lo: null, hi: null });
    expect(countText({ k: null, lo: null, hi: null })).toBe("–");
  });

  it("fewestAbove computes strict > 1/3 and > 1/2 with top-(k-1) share and exact block margin", () => {
    // 2,016 / 3 = 672 exactly: 672 is not strictly above 1/3, 673 is
    expect(fewestAbove([672, 672, 672], 2016, 1, 3)).toEqual({ k: 2, top: 1344, topMinusOne: 672, margin: 1 });
    expect(fewestAbove([673, 672, 671], 2016, 1, 3)).toEqual({ k: 1, top: 673, topMinusOne: 0, margin: 673 });
    // non-divisible tot = 100: 33 * 3 = 99 <= 100, 34 * 3 = 102 > 100
    expect(fewestAbove([33, 33, 34], 100, 1, 3)).toEqual({ k: 1, top: 34, topMinusOne: 0, margin: 34 });
    expect(fewestAbove([33, 33, 20, 14], 100, 1, 3)).toEqual({ k: 2, top: 66, topMinusOne: 33, margin: 1 });
    // margin to 50% on 2,016 blocks: top 2 = 968 (48.0%), needs 41 more blocks to reach 1,009
    expect(fewestAbove([508, 460, 318, 730], 2016, 1, 2)).toEqual({ k: 2, top: 1238, topMinusOne: 730, margin: 279 });
    expect(fewestAbove([508, 460, 318, 300, 200, 230], 2016, 1, 2)).toEqual({ k: 3, top: 1286, topMinusOne: 968, margin: 41 });
  });

  it("joins template providers paying the same identified pool into one operator unit (excluding unidentified & marketplaces)", () => {
    const marketplace = [...NEVER_FOREIGN_POOLS][0];
    // Two separate providers both pay Pool A -> joined into one 1,050-block operator (> 1/2 on its own -> k50 = 1)
    const joined = coalition(col([
      g("producer", 600, { name: "PA", payers: ["Pool A"] }),
      g("producer", 450, { name: "PA-2", payers: ["Pool A"] }),
      g("producer", 500, { name: "PB", payers: ["Pool B"] }),
      g("producer", 466, { name: "PC", payers: ["Pool C"] }),
    ]));
    expect(joined.operators).toBe(3);
    expect(joined.k50.k).toBe(1);
    expect(joined.k33.k).toBe(1);

    // Transitive join: [A, B] + [B, C] -> 1 operator
    const transitive = coalition(col([
      g("producer", 400, { name: "G1", payers: ["Pool A", "Pool B"] }),
      g("producer", 350, { name: "G2", payers: ["Pool B", "Pool C"] }),
      g("producer", 350, { name: "G3", payers: ["Pool C"] }),
      g("producer", 916, { name: "G4", payers: ["Pool D"] }),
    ]));
    expect(transitive.operators).toBe(2);
    expect(transitive.k50.k).toBe(1);

    // Unidentified / Unknown / marketplace payers never join distinct providers
    const apart = coalition(col([
      g("producer", 600, { name: "G1", payers: [marketplace, UNIDENTIFIED, "Unknown"] }),
      g("producer", 500, { name: "G2", payers: [marketplace, UNIDENTIFIED, "Unknown"] }),
      g("producer", 916, { name: "G3", payers: ["Pool D"] }),
    ]));
    expect(apart.operators).toBe(3);
    expect(apart.k50.k).toBe(2);
  });

  it("applies partial_pairs to produce a 2–3 range when partially sharing operators cross 50%, keeping > 1/3 accurate", () => {
    // Realistic epoch split: op 0 (508), op 1 (460), op 2 (318), op 3 (230), op 4 (168), op 5 (108), op 6 (67), op 7 (157)
    const groups = [
      g("producer", 508, { name: "P0", payers: ["Pool 0"], op: 0, proven_n: 450 }),
      g("producer", 460, { name: "P1", payers: ["Pool 1"], op: 1, proven_n: 360 }),
      g("producer", 318, { name: "P2", payers: ["Pool 2"], op: 2, proven_n: 260 }),
      g("producer", 230, { name: "P3", payers: ["Pool 3"], op: 3, proven_n: 190 }),
      g("producer", 168, { name: "P4", payers: ["Pool 4"], op: 4, proven_n: 120 }),
      g("producer", 108, { name: "P5", payers: ["Pool 5"], op: 5, proven_n: 80 }),
      g("producer", 67, { name: "P6", payers: ["Pool 6"], op: 6, proven_n: 55 }),
      g("producer", 157, { name: "P7", payers: ["Pool 7"], op: 7, proven_n: 100 }),
    ];
    // op 1 shares mined sets with op 5 and op 6 -> joined component = 460 + 108 + 67 = 635; 635 + 508 = 1,143 > 1,008 -> partialLo = 2
    const c = coalition({
      tot: 2016,
      groups,
      proven: 1615,
      tiebreak: 150,
      by_name: 251,
      partial_pairs: [[1, 5], [1, 6], [5, 6]],
    });
    expect(c.operators).toBe(8);
    expect(c.partialPairs).toBe(3);
    expect(c.k50).toMatchObject({ k: 3, unplacedLo: 3, unplacedHi: 3, partialLo: 2, lo: 2, hi: 3, top: 1286, topMinusOne: 968, marginBlocks: 41 });
    expect(c.k50.marginPct).toBeCloseTo(1.984, 2);
    expect(countText(c.k50)).toBe("2–3");
    expect(c.k33).toMatchObject({ k: 2, lo: 2, hi: 2, top: 968, topMinusOne: 508, marginBlocks: 165 });
    expect(countText(c.k33)).toBe("2");
    expect(c.proven).toBe(1615);
    expect(c.tiebreak).toBe(150);
    expect(c.byName).toBe(251);
    // proven-only sensitivity satisfies provenLo <= lo <= k <= hi <= provenHi without double-counting unproven blocks
    expect(c.k50.provenLo!).toBeLessThanOrEqual(c.k50.lo!);
    expect(c.k50.hi!).toBeLessThanOrEqual(c.k50.provenHi!);
    expect(c.k33.provenLo!).toBeLessThanOrEqual(c.k33.lo!);
    expect(c.k33.hi!).toBeLessThanOrEqual(c.k33.provenHi!);
    // margin & range reason text
    expect(marginText(c.k50, c.tot, "50%")).toBe("top 2: 48.0% (2.0% from 50%)");
    expect(rangeReason(c.k50, c.partialPairs)).toContain("partially sharing operator pairs");
    expect(rangeReason(c.k33, c.partialPairs)).toContain("do not move this count");
  });

  it("provenLo equals k equals provenHi when every block is uniquely proven and no partial sharing exists", () => {
    const c = coalition({
      tot: 1000,
      proven: 1000,
      tiebreak: 0,
      by_name: 0,
      groups: [
        g("producer", 400, { name: "A", op: 0, proven_n: 400 }),
        g("producer", 350, { name: "B", op: 1, proven_n: 350 }),
        g("producer", 250, { name: "C", op: 2, proven_n: 250 }),
      ],
    });
    expect(c.k50).toMatchObject({ k: 2, lo: 2, hi: 2, provenLo: 2, provenHi: 2 });
    expect(c.k33).toMatchObject({ k: 1, lo: 1, hi: 1, provenLo: 1, provenHi: 1 });
    expect(marginText(c.k33, c.tot, "33.3%")).toBeNull();
  });

  it("marginText handles exact-half ties cleanly", () => {
    const c = coalition(col([g("producer", 504, { name: "A" }), g("producer", 504, { name: "B" }), g("producer", 1008, { name: "C" })]));
    // top 1 = 1008 (50.0%), needs 1 block to strictly exceed 50%
    expect(c.k50).toMatchObject({ k: 2, topMinusOne: 1008, marginBlocks: 1 });
    expect(marginText(c.k50, c.tot, "50%")).toBe("top 1: 50.0% (1 block from >50%)");
  });
});

describe("columns", () => {
  it("epoch columns keep only height-labelled epoch columns", () => {
    const cols = [{ label: "975,744", title: "", tot: 2016, groups: [] }, { label: "now", title: "", tot: 144, groups: [] }];
    expect(epochColumnsOf(cols).map(c => c.label)).toEqual(["975,744"]);
  });
  it("first height from the label; complete at 2,016 blocks", () => {
    expect(columnFirst({ label: "977,760" })).toBe(977760);
    expect(columnFirst({ label: "now" })).toBeNull();
    expect(isComplete({ tot: 2016 })).toBe(true);
    expect(isComplete({ tot: 1832 })).toBe(false);
  });
  it("bands: named providers largest first, the rest as one grey band, then miner-built, then unplaced", () => {
    const b = columnBands({ groups: [g("producer", 100, { name: "S" }), g("producer", 900, { name: "L" }), g("producer", 50, { name: "T" }),
      g("miner", 30, { colour: "#facc15" }), g("other", 20, { name: NOT_ON_FEEDS }), g("other", 5, { name: UNIDENTIFIED })] }, 2, "#555");
    expect(b.map(x => [x.kind, x.n])).toEqual([["provider", 900], ["provider", 100], ["other", 50], ["miner", 30], ["unplaced", 25]]);
    expect(b[2].colour).toBe("#555");
  });
});
