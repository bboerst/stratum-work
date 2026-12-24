import { describe, expect, it } from "vitest";
import type { TemplateGroup } from "../templateProviders";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED } from "../templateProviders";
import { coalition, columnBands, columnFirst, countText, epochColumnsOf, fewestAboveHalf, isComplete } from "../cooperate";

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
