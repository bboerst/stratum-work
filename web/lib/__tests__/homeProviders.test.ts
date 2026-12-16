import { describe, expect, it } from "vitest";
import type { GroupColumn, TemplateGroup } from "../templateProviders";
import { NOT_ON_FEEDS, UNIDENTIFIED } from "../templateProviders";
import { baseName, poolShareAt, providerChart } from "../homeProviders";
import { POOL_COLOURS, SPARE_COLOURS, poolColour } from "../poolPalette";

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

  it("writes the fewest providers above half per column", () => {
    const chart = providerChart([col("0", [g("producer", "PA", 60), g("producer", "PB", 40)]), col("2,016", [g("producer", "PA", 40), g("producer", "PB", 35), g("producer", "PC", 25)])]);
    expect(chart.columns.map(c => c.k)).toEqual([1, 2]);
  });

  it("leaves the 'now' column out", () => {
    expect(providerChart([col("0", [g("producer", "PA", 1)]), col("now", [g("producer", "PA", 1)])]).columns).toHaveLength(1);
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
  });
});
