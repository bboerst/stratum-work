import { describe, expect, it } from "vitest";
import type { GroupColumn, TemplateGroup } from "../templateProviders";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED } from "../templateProviders";
import { baseName, coalitionTipText, placeTip, poolShareAt, providerChart, segmentInfo, shortDates } from "../homeProviders";
import { POOL_COLOURS, SPARE_COLOURS, poolColour, poolFill } from "../poolPalette";

// synthetic groups only (public repository): providers P…, pools X…
function g(kind: TemplateGroup["kind"], name: string, n: number, o: Partial<TemplateGroup> = {}): TemplateGroup {
  return { name, n, colour: "#123456", hatched: false, pools: [name], payers: [name], feeds: [], kind, creators: [], via: [], ...o };
}
const col = (label: string, groups: TemplateGroup[]): GroupColumn => ({ label, title: label, tot: groups.reduce((s, x) => s + x.n, 0), groups });

describe("provider bands", () => {
  it("strips the payer count from a group's name", () => {
    expect(baseName("PA +2")).toBe("PA");
    expect(baseName("PA")).toBe("PA");
    expect(baseName("P +A")).toBe("P +A");
  });

  it("joins 'X +N' and 'X' into one band, and puts not-collected blocks in the band of the pool they paid", () => {
    const chart = providerChart([
      col("0", [
        g("producer", "PA +1", 500, { pools: ["PA", "XB"], payers: ["PA", "XB"] }),
        g("producer", "PC", 400),
        g("other", NOT_ON_FEEDS, 70, { pools: [NOT_ON_FEEDS], payers: [], via: [["XB", 40], ["XZ", 30]] }),
        g("other", UNIDENTIFIED, 10, { pools: [UNIDENTIFIED], payers: [] }),
        g("miner", "Miner-built", 30, { pools: [], payers: [] }),
      ]),
      col("2,016", [g("producer", "PA", 600), g("producer", "PC", 400)]),
    ]);
    expect(chart.bands).toEqual(["PA", "PC", "XZ"]);
    const [first, second] = chart.columns;
    expect(first.segments).toEqual([
      { band: "PA", kind: "provider", n: 500, notCollected: false },
      { band: "PA", kind: "provider", n: 40, notCollected: true },
      { band: "PC", kind: "provider", n: 400, notCollected: false },
      { band: "XZ", kind: "provider", n: 30, notCollected: true },
      { band: UNIDENTIFIED, kind: "unidentified", n: 10, notCollected: false },
      { band: "miner-built", kind: "miner", n: 30, notCollected: false },
    ]);
    expect(first.segments.reduce((s, x) => s + x.n, 0)).toBe(first.tot);
    expect(second.segments.map(s => s.band)).toEqual(["PA", "PC"]);
  });

  it("keeps bands above 1% of all blocks in a fixed order; the rest is one 'others' band, then unidentified, miner-built", () => {
    const small = (n: number) => g("producer", `PS${n}`, n);
    const chart = providerChart([
      col("0", [g("producer", "PB", 300), g("producer", "PA", 690), small(5), small(4), g("miner", "Miner-built", 1, { pools: [] }),
        g("other", NOT_ON_FEEDS, 3, { via: [["XQ", 3]] })]),
      col("2,016", [g("producer", "PA", 200), g("producer", "PB", 795), small(5)]),
    ]);
    expect(chart.bands).toEqual(["PB", "PA"]);    // most blocks over all columns first, whatever one column says
    expect(chart.columns[0].segments.map(s => [s.band, s.n, s.notCollected])).toEqual([
      ["PB", 300, false], ["PA", 690, false], ["others", 9, false], ["others", 3, true], ["miner-built", 1, false],
    ]);
  });

  it("writes the fewest operators above half per column, with range label and detailed coalition tooltip", () => {
    const chart = providerChart([
      col("0", [g("producer", "PA", 60), g("producer", "PB", 40)]),
      {
        label: "2,016",
        title: "blocks 2,016–4,031, 2026-01-01 to 2026-01-14",
        tot: 100,
        proven: 72,
        tiebreak: 8,
        by_name: 20,
        partial_pairs: [[1, 2]],
        groups: [
          g("producer", "PA", 40, { op: 0, proven_n: 30 }),
          g("producer", "PB", 35, { op: 1, proven_n: 25 }),
          g("producer", "PC", 25, { op: 2, proven_n: 17 }),
        ],
      },
    ]);
    expect(chart.columns.map(c => c.k)).toEqual([1, 2]);
    expect(chart.columns[0].kLabel).toBe("1");
    expect(chart.columns[1].kLabel).toBe("1–2");
    const tip = coalitionTipText(chart.columns[1]);
    expect(tip).toContain("> 1/2: 1–2 operators (top 1: 40.0% (10.0% from 50%))");
    expect(tip).toContain("> 1/3: 1 operator");
    expect(tip).toContain("72.0% proven by exact template match");
    expect(tip).toContain("20.0% by pool name");
    expect(tip).toContain("Modelled:");
  });

  it("leaves non-epoch columns out", () => {
    expect(providerChart([col("0", [g("producer", "PA", 1)]), col("now", [g("producer", "PA", 1)])]).columns).toHaveLength(1);
  });

  it("keeps several-providers blocks separate from template-not-collected hatching and preserves poolShareAt", () => {
    const cols = [col("2,016", [
      g("producer", "PA", 900),
      g("other", SEVERAL_PROVIDERS, 100, { pools: [SEVERAL_PROVIDERS], payers: [], via: [["XZ", 100]] }),
    ])];
    const chart = providerChart(cols);
    expect(chart.columns[0].segments).toEqual([
      { band: "PA", kind: "provider", n: 900, notCollected: false },
      { band: SEVERAL_PROVIDERS, kind: "several", n: 100, notCollected: false },
    ]);
    expect(segmentInfo(chart, 0, 1)).toMatchObject({ name: "Several providers", kind: "several", notCollected: false, n: 100, pools: [["XZ", 100]] });
    expect(poolShareAt(cols, 2500, "XZ")).toBe(10);
  });
});

describe("a pool's share of blocks in an epoch", () => {
  const cols = [col("2,016", [
    g("producer", "PA +1", 70, { pools: ["PA", "XB"], payers: ["PA", "XB"], pool_n: [60, 10] }),
    g("producer", "PC", 20),
    g("other", NOT_ON_FEEDS, 6, { via: [["XB", 4], ["XZ", 2]] }),
    g("miner", "Miner-built", 4, { pools: [], via: [["XZ", 4]] }),
  ])];
  it("counts the pool's own blocks in its provider, plus not-collected and miner-built blocks paying it", () => {
    expect(poolShareAt(cols, 2016, "PA")).toBe(60);
    expect(poolShareAt(cols, 4031, "XB")).toBeCloseTo(14);
    expect(poolShareAt(cols, 3000, "XZ")).toBe(6);
    expect(poolShareAt(cols, 3000, "PC")).toBe(20);
  });
  it("is null outside the columns, or when a group of several pools has no per-pool counts", () => {
    expect(poolShareAt(cols, 4032, "PA")).toBeNull();
    expect(poolShareAt([col("0", [g("producer", "PA +1", 5, { pools: ["PA", "XB"] })])], 1, "PA")).toBeNull();
    expect(poolShareAt([col("0", [g("producer", "PA", 5), g("producer", "PB", 5)])], 1, "PA")).toBe(50);
  });
});

describe("pool colours", () => {
  it("are fixed per name, never orange or red, with a stable spare colour for other pools", () => {
    for (const c of Object.values(POOL_COLOURS)) expect(["#f7931a", "#ef4444", "#f59e0b"]).not.toContain(c);
    expect(poolColour("XQ")).toBe(poolColour("XQ"));
    expect(SPARE_COLOURS).toContain(poolColour("XQ"));
    const named = Object.keys(POOL_COLOURS)[0];
    expect(poolColour(named)).toBe(POOL_COLOURS[named]);
    expect(poolFill("#3b82f6")).toContain("--home-pool-blend");
  });
});

describe("tooltip bounds", () => {
  it("stays strictly inside the chart box at every edge and on narrow screens", () => {
    const inside = (x: number, y: number, tipW: number, tipH: number, w: number, h: number) => {
      const { left, top } = placeTip(x, y, tipW, tipH, w, h);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(left + Math.min(tipW, w)).toBeLessThanOrEqual(w);
      expect(top + Math.min(tipH, h)).toBeLessThanOrEqual(h);
      return { left, top };
    };
    // desktop left side: right of pointer, clamped vertically
    expect(inside(100, 10, 300, 190, 900, 250)).toEqual({ left: 114, top: 0 });
    expect(inside(100, 240, 300, 190, 900, 250)).toEqual({ left: 114, top: 60 });
    // desktop right side: flips left of pointer
    expect(inside(850, 120, 300, 190, 900, 250)).toEqual({ left: 536, top: 25 });
    // narrow mobile box: centered and clamped so it never leaves [0, w]
    expect(inside(180, 110, 300, 180, 330, 220)).toEqual({ left: 30, top: 20 });
    // tip larger than box: pinned to 0, 0
    expect(inside(150, 100, 320, 260, 300, 220)).toEqual({ left: 0, top: 0 });
  });
});

describe("segment hover", () => {
  const chart = providerChart([
    col("0", [g("producer", "PA", 400), g("producer", "PC", 600)]),
    col("2,016", [
      g("producer", "PA +1", 500, { pools: ["PA", "XB"], payers: ["PA", "XB"], feeds: ["fb", "fa"], pool_n: [480, 20] }),
      g("producer", "PC", 400, { feeds: ["fc"] }),
      g("other", NOT_ON_FEEDS, 70, { pools: [NOT_ON_FEEDS], payers: [], via: [["XB", 40], ["XZ", 30]] }),
      g("miner", "Miner-built", 30, { pools: [], payers: [], creators: [["M1", 20], ["M2", 10]], via: [["XO", 30]] }),
    ]),
  ]);
  const at = (band: string, notCollected = false) => chart.columns[1].segments.findIndex(s => s.band === band && s.notCollected === notCollected);

  it("names a grouped provider's pools with their blocks, its feeds, and the band's change from the epoch before", () => {
    const info = segmentInfo(chart, 1, at("PA"))!;
    expect(info).toMatchObject({ name: "PA", n: 500, tot: 1000, share: 50, pools: [["PA", 480], ["XB", 20]], feeds: ["fa", "fb"], epoch: 1 });
    // PA: 40% in the first epoch; 500 collected + 40 not collected of 1,000 in the second
    expect(info.delta).toBeCloseTo(14);
  });

  it("names the pools a not-collected segment's blocks paid, and miner-built blocks' creators", () => {
    expect(segmentInfo(chart, 1, at("PA", true))).toMatchObject({ notCollected: true, n: 40, pools: [["XB", 40]], feeds: [] });
    expect(segmentInfo(chart, 1, at("miner-built"))).toMatchObject({ name: "Miner-built templates", creators: [["M1", 20], ["M2", 10]], pools: [["XO", 30]] });
    expect(segmentInfo(chart, 0, 0)!.delta).toBeNull();
    expect(segmentInfo(chart, 1, 99)).toBeNull();
  });

  it("shortens a column title's dates", () => {
    expect(shortDates("blocks 1–2, 2026-12-12 to 2026-12-16")).toBe("Dec 12 – Dec 16, 2026");
    expect(shortDates("x 2025-12-30 to 2026-01-08")).toBe("Dec 30, 2025 – Jan 8, 2026");
    expect(shortDates("now")).toBe("");
  });
});
