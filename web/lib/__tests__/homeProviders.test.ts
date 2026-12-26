import { describe, expect, it } from "vitest";
import type { GroupColumn, TemplateGroup } from "../templateProviders";
import { NOT_ON_FEEDS, SEVERAL_PROVIDERS, UNIDENTIFIED } from "../templateProviders";
import { baseName, coalitionTipText, feedLossNote, feedLossPhrase, placeTip, poolShareAt, providerChart, segmentInfo, shortDates } from "../homeProviders";
import { coalition } from "../cooperate";
import { POOL_COLOURS, SPARE_COLOURS, poolColour, poolFill } from "../poolPalette";

// synthetic groups only (public repository): providers P…, pools X…
function g(kind: TemplateGroup["kind"], name: string, n: number, o: Partial<TemplateGroup> = {}): TemplateGroup {
  return { name, n, colour: "#123456", hatched: false, pools: [name], payers: [name], feeds: [], kind, creators: [], via: [], ...o };
}
const col = (label: string, groups: TemplateGroup[]): GroupColumn => ({ label, title: label, tot: groups.reduce((s, x) => s + x.n, 0), groups });
const mkCol = (
  epoch: number,
  groups: TemplateGroup[],
  extra: Partial<GroupColumn> = {},
): GroupColumn => {
  const start = epoch * 2016;
  const label = start.toLocaleString("en-US");
  return {
    label,
    title: `blocks ${label}–${(start + 2015).toLocaleString("en-US")}`,
    tot: groups.reduce((s, x) => s + x.n, 0),
    groups,
    ...extra,
  };
};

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

describe("feed-loss detection and copy", () => {
  it("marks a major (>=10%) previously collected pool drop with a break at the transition only, carrying since_height into continuing epochs", () => {
    const e0 = mkCol(484, [g("producer", "PA", 450), g("producer", "PB", 350), g("producer", "PC", 200)]);
    const e1 = mkCol(485, [
      g("producer", "PA", 450),
      g("producer", "PB", 350),
      g("other", NOT_ON_FEEDS, 200, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 200]] }),
    ], { uncollected_since: { PC: 484 * 2016 + 1801 } });
    const e2 = mkCol(486, [
      g("producer", "PA", 450),
      g("producer", "PB", 350),
      g("other", NOT_ON_FEEDS, 200, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 200]] }),
    ], { uncollected_since: { PC: 484 * 2016 + 1801 } });

    // Coalition counting math is strictly unchanged by uncollected_since
    const e1WithoutMeta: GroupColumn = { label: e1.label, title: e1.title, tot: e1.tot, groups: e1.groups };
    expect(coalition(e1)).toEqual(coalition(e1WithoutMeta));

    const chart = providerChart([e0, e1, e2]);
    expect(chart.columns[0].feedLossBreak).toBe(false);
    expect(chart.columns[0].feedLosses).toEqual([]);

    // E1: transition boundary -> chart break + exact sinceHeight
    expect(chart.columns[1].feedLossBreak).toBe(true);
    expect(chart.columns[1].feedLosses).toEqual([{
      pool: "PC",
      blocks: 200,
      share: 20,
      sinceHeight: 484 * 2016 + 1801,
      fromEpochHeight: 485 * 2016,
      transition: true,
      widensRange: true,
    }]);

    // E2: continuing gap -> no second break line, still carries feedLosses with original sinceHeight
    expect(chart.columns[2].feedLossBreak).toBe(false);
    expect(chart.columns[2].feedLosses).toEqual([{
      pool: "PC",
      blocks: 200,
      share: 20,
      sinceHeight: 484 * 2016 + 1801,
      fromEpochHeight: 485 * 2016,
      transition: false,
      widensRange: true,
    }]);

    // Hover info and coalition tooltip carry the plain-words collection-gap explanation
    const pcHatchedIdx = chart.columns[1].segments.findIndex(s => s.band === "PC" && s.notCollected);
    const paIdx = chart.columns[1].segments.findIndex(s => s.band === "PA" && !s.notCollected);
    expect(segmentInfo(chart, 1, pcHatchedIdx)!.segmentFeedLosses).toHaveLength(1);
    expect(segmentInfo(chart, 1, paIdx)!.segmentFeedLosses).toEqual([]);
    expect(segmentInfo(chart, 1, paIdx)!.feedLosses).toHaveLength(1);
    expect(coalitionTipText(chart.columns[1])).toContain(
      `PC not on our feeds since block ${(484 * 2016 + 1801).toLocaleString("en-US")} — collection gap widens the range without a change on Bitcoin`,
    );
  });

  it("falls back to epoch-level 'from block <epochStart>' when uncollected_since is absent, and tracks recovery + second drop", () => {
    const e0 = mkCol(10, [g("producer", "PA", 500), g("producer", "PB", 300), g("producer", "PC", 200)]);
    const e1 = mkCol(11, [
      g("producer", "PA", 500),
      g("producer", "PB", 300),
      g("other", NOT_ON_FEEDS, 200, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 200]] }),
    ]);
    const e2 = mkCol(12, [
      g("producer", "PA", 500),
      g("producer", "PB", 300),
      g("other", NOT_ON_FEEDS, 200, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 200]] }),
    ]);
    const e3 = mkCol(13, [g("producer", "PA", 500), g("producer", "PB", 300), g("producer", "PC", 200)]);
    const e4 = mkCol(14, [
      g("producer", "PA", 500),
      g("producer", "PB", 300),
      g("other", NOT_ON_FEEDS, 200, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 200]] }),
    ], { uncollected_since: { PC: 13 * 2016 + 1900 } });

    const chart = providerChart([e0, e1, e2, e3, e4]);
    expect(chart.columns.map(c => c.feedLossBreak)).toEqual([false, true, false, false, true]);
    expect(feedLossPhrase(chart.columns[1].feedLosses[0])).toBe(`PC not on our feeds from block ${(11 * 2016).toLocaleString("en-US")}`);
    // Continuing epoch without uncollected_since still points to the epoch where the drop began (epoch 11)
    expect(feedLossPhrase(chart.columns[2].feedLosses[0])).toBe(`PC not on our feeds from block ${(11 * 2016).toLocaleString("en-US")}`);
    expect(chart.columns[3].feedLosses).toEqual([]);
    expect(feedLossPhrase(chart.columns[4].feedLosses[0])).toBe(`PC not on our feeds since block ${(13 * 2016 + 1900).toLocaleString("en-US")}`);
  });

  it("flags 5%–10% dropped pools only when they widen k50 (individually or jointly), and ignores never-collected or tiny pools", () => {
    // 1) 7% drop widens k50: PA 260, PB 220, PC 220, PD 70 (drops), PE 230 -> top 2 = 480 (<=500), with PD unplaced: 260+70+220=550 -> 2–3
    const basePrev = mkCol(20, [
      g("producer", "PA", 260), g("producer", "PB", 220), g("producer", "PC", 220), g("producer", "PD", 70), g("producer", "PE", 230),
    ]);
    const widens = mkCol(21, [
      g("producer", "PA", 260), g("producer", "PB", 220), g("producer", "PC", 220), g("producer", "PE", 230),
      g("other", NOT_ON_FEEDS, 70, { pools: [NOT_ON_FEEDS], payers: [], via: [["PD", 70]] }),
    ]);
    const cWidens = providerChart([basePrev, widens]);
    expect(cWidens.columns[1].kLabel).toBe("2–3");
    expect(cWidens.columns[1].feedLossBreak).toBe(true);
    expect(cWidens.columns[1].feedLosses.map(f => f.pool)).toEqual(["PD"]);

    // 2) 7% drop does NOT widen k50: PA 300, PB 280, PC 250, PD 70 (drops), PE 100 -> top 2 = 580 (>500), k50 stays firm 2
    const firmPrev = mkCol(30, [
      g("producer", "PA", 300), g("producer", "PB", 280), g("producer", "PC", 250), g("producer", "PD", 70), g("producer", "PE", 100),
    ]);
    const firmCur = mkCol(31, [
      g("producer", "PA", 300), g("producer", "PB", 280), g("producer", "PC", 250), g("producer", "PE", 100),
      g("other", NOT_ON_FEEDS, 70, { pools: [NOT_ON_FEEDS], payers: [], via: [["PD", 70]] }),
    ]);
    const cFirm = providerChart([firmPrev, firmCur]);
    expect(cFirm.columns[1].kLabel).toBe("2");
    expect(cFirm.columns[1].feedLossBreak).toBe(false);
    expect(cFirm.columns[1].feedLosses).toEqual([]);

    // 3) Never-collected pool (20%) and tiny dropped pool (2%) never trigger feed-loss breaks
    const neverPrev = mkCol(40, [
      g("producer", "PA", 400), g("producer", "PB", 380), g("producer", "PS", 20),
      g("other", NOT_ON_FEEDS, 200, { pools: [NOT_ON_FEEDS], payers: [], via: [["PZ", 200]] }),
    ]);
    const neverCur = mkCol(41, [
      g("producer", "PA", 400), g("producer", "PB", 380),
      g("other", NOT_ON_FEEDS, 220, { pools: [NOT_ON_FEEDS], payers: [], via: [["PZ", 200], ["PS", 20]] }),
    ]);
    const cNever = providerChart([neverPrev, neverCur]);
    expect(cNever.columns[1].feedLossBreak).toBe(false);
    expect(cNever.columns[1].feedLosses).toEqual([]);

    // 4) Two 6% pools drop together and jointly widen k50 (PA 250, PB 190, PC 190, PD 150, PE 100, PF 60, PG 60)
    // Top 2 = 440; placing one 60 still leaves 60 unplaced (440+60=500, NOT >500 -> firm 3!), so placing EITHER alone
    // narrows 2–3 to 3–3; test stricter joint case where 445 + 60 = 505 (>500) so placing only one still leaves 2–3,
    // while placing BOTH narrows 2–3 to 3–3:
    const jointPrev = mkCol(50, [
      g("producer", "PA", 255), g("producer", "PB", 190), g("producer", "PC", 190), g("producer", "PD", 150),
      g("producer", "PE", 95), g("producer", "PF", 60), g("producer", "PG", 60),
    ]);
    const jointCur = mkCol(51, [
      g("producer", "PA", 255), g("producer", "PB", 190), g("producer", "PC", 190), g("producer", "PD", 150),
      g("producer", "PE", 95),
      g("other", NOT_ON_FEEDS, 120, { pools: [NOT_ON_FEEDS], payers: [], via: [["PF", 60], ["PG", 60]] }),
    ]);
    const cJoint = providerChart([jointPrev, jointCur]);
    expect(cJoint.columns[1].kLabel).toBe("2–3");
    expect(cJoint.columns[1].feedLossBreak).toBe(true);
    expect(cJoint.columns[1].feedLosses.map(f => f.pool)).toEqual(["PF", "PG"]);
  });

  it("suppresses small-sample noise in brand-new partial current epochs, and detects once the epoch has enough blocks", () => {
    const prev = mkCol(60, [g("producer", "PA", 800), g("producer", "PB", 800), g("producer", "PC", 416)]);
    // Brand-new partial epoch: 20 blocks total (< 36), PC has 4 blocks (20%) -> suppressed
    const tooEarly = mkCol(61, [
      g("producer", "PA", 8), g("producer", "PB", 8),
      g("other", NOT_ON_FEEDS, 4, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 4]] }),
    ]);
    expect(providerChart([prev, tooEarly]).columns[1].feedLossBreak).toBe(false);

    // 40 blocks total (>= 36), but PC has only 4 blocks (< 5) -> suppressed
    const tooFewPoolBlocks = mkCol(61, [
      g("producer", "PA", 18), g("producer", "PB", 18),
      g("other", NOT_ON_FEEDS, 4, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 4]] }),
    ]);
    expect(providerChart([prev, tooFewPoolBlocks]).columns[1].feedLossBreak).toBe(false);

    // 80 blocks total (>= 36) and PC has 16 blocks (>= 5, 20%) -> detected
    const partialReal = mkCol(61, [
      g("producer", "PA", 32), g("producer", "PB", 32),
      g("other", NOT_ON_FEEDS, 16, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 16]] }),
    ]);
    const chart = providerChart([prev, partialReal]);
    expect(chart.columns[1].feedLossBreak).toBe(true);
    expect(chart.columns[1].feedLosses[0]).toMatchObject({ pool: "PC", blocks: 16, transition: true });
  });

  it("uses non-causal wording when a >=10% feed loss does not widen the coalition ranges (both firm and already-open ranges)", () => {
    // 1) Firm range (1–1 before and after)
    const prev = mkCol(70, [g("producer", "PA", 600), g("producer", "PB", 250), g("producer", "PC", 150)]);
    const cur = mkCol(71, [
      g("producer", "PA", 600), g("producer", "PB", 250),
      g("other", NOT_ON_FEEDS, 150, { pools: [NOT_ON_FEEDS], payers: [], via: [["PC", 150]] }),
    ]);
    const chart = providerChart([prev, cur]);
    expect(chart.columns[1].feedLossBreak).toBe(true);
    expect(chart.columns[1].feedLosses[0].widensRange).toBe(false);
    expect(chart.columns[1].coalition.k50.lo).toBe(1);
    expect(chart.columns[1].coalition.k50.hi).toBe(1);
    expect(chart.columns[1].coalition.k33.lo).toBe(1);
    expect(chart.columns[1].coalition.k33.hi).toBe(1);
    expect(feedLossNote(chart.columns[1].feedLosses)).toBe(
      `PC not on our feeds from block ${(71 * 2016).toLocaleString("en-US")} — collection gap, not a change on Bitcoin`,
    );

    // 2) Already-open range: never-collected PZ (330) already leaves k50 = 1–2 and k33 = 1–2 both before and after
    // PC (110, 11%) drops off (PA 300, PB 260 -> before PC drops: 300+330=630, 300+260=560 => k50=1..2, k33=1..2;
    // after PC drops: 300+440=740, 300+260=560 => k50=1..2, k33=1..2; lo and hi unchanged!). Copy must NOT claim
    // PC widened the range.
    const openPrev = mkCol(486, [
      g("producer", "PA", 300), g("producer", "PB", 260), g("producer", "PC", 110),
      g("other", NOT_ON_FEEDS, 330, { pools: [NOT_ON_FEEDS], payers: [], via: [["PZ", 330]] }),
    ]);
    const openCur = mkCol(487, [
      g("producer", "PA", 300), g("producer", "PB", 260),
      g("other", NOT_ON_FEEDS, 440, { pools: [NOT_ON_FEEDS], payers: [], via: [["PZ", 330], ["PC", 110]] }),
    ], { uncollected_since: { PC: 981_089 } });
    const openChart = providerChart([openPrev, openCur]);
    expect(openChart.columns[0].coalition.k50).toMatchObject({ lo: 1, hi: 2 });
    expect(openChart.columns[1].coalition.k50).toMatchObject({ lo: 1, hi: 2 });
    expect(openChart.columns[0].coalition.k33).toMatchObject({ lo: 1, hi: 2 });
    expect(openChart.columns[1].coalition.k33).toMatchObject({ lo: 1, hi: 2 });
    expect(openChart.columns[1].feedLossBreak).toBe(true);
    expect(openChart.columns[1].feedLosses[0]).toMatchObject({
      pool: "PC",
      sinceHeight: 981_089,
      transition: true,
      widensRange: false,
    });
    expect(feedLossNote(openChart.columns[1].feedLosses)).toBe(
      "PC not on our feeds since block 981,089 — collection gap, not a change on Bitcoin",
    );
    expect(coalitionTipText(openChart.columns[1])).not.toContain("widens the range");
    expect(coalitionTipText(openChart.columns[1])).toContain(
      "PC not on our feeds since block 981,089 — collection gap, not a change on Bitcoin",
    );
  });
});

describe("uncollected pool band mapping", () => {
  it("keeps an uncollected pool's hatched blocks in its own band and rank even when unrelated providers match 1–2 of its blocks", () => {
    const since = 484 * 2016 + 1900;
    const e0 = mkCol(484, [
      g("producer", "PoolAlpha", 600),
      g("producer", "PoolBeta", 400),
      g("producer", "PoolGamma", 200),
      g("producer", "PoolDelta", 100),
    ]);
    // PoolAlpha is no longer on our feeds (600 hatched blocks), while PoolBeta and PoolGamma each matched 1 block
    // paying PoolAlpha by exact tx set (so PoolAlpha appears in their `pools`, NOT their `payers`).
    const e1 = mkCol(485, [
      g("producer", "PoolBeta", 400, { pools: ["PoolBeta", "PoolAlpha"], pool_n: [399, 1], payers: ["PoolBeta"] }),
      g("producer", "PoolGamma", 200, { pools: ["PoolGamma", "PoolAlpha"], pool_n: [199, 1], payers: ["PoolGamma"] }),
      g("producer", "PoolDelta", 100),
      g("other", NOT_ON_FEEDS, 600, { pools: [NOT_ON_FEEDS], payers: [], via: [["PoolAlpha", 600]] }),
    ], { uncollected_since: { PoolAlpha: since } });
    // Next epoch: only PoolGamma matches 1 PoolAlpha block; PoolAlpha must stay in its own band (never jump colours).
    const e2 = mkCol(486, [
      g("producer", "PoolBeta", 400),
      g("producer", "PoolGamma", 200, { pools: ["PoolGamma", "PoolAlpha"], pool_n: [199, 1], payers: ["PoolGamma"] }),
      g("producer", "PoolDelta", 100),
      g("other", NOT_ON_FEEDS, 600, { pools: [NOT_ON_FEEDS], payers: [], via: [["PoolAlpha", 600]] }),
    ], { uncollected_since: { PoolAlpha: since } });

    const chart = providerChart([e0, e1, e2]);
    // Global bottom-up band order stays ranked by collected + own-uncollected blocks: PoolAlpha (1800) stays #1.
    expect(chart.bands).toEqual(["PoolAlpha", "PoolBeta", "PoolGamma", "PoolDelta"]);

    for (const colIdx of [1, 2]) {
      expect(chart.columns[colIdx].segments).toEqual([
        { band: "PoolAlpha", kind: "provider", n: 600, notCollected: true },
        { band: "PoolBeta", kind: "provider", n: 400, notCollected: false },
        { band: "PoolGamma", kind: "provider", n: 200, notCollected: false },
        { band: "PoolDelta", kind: "provider", n: 100, notCollected: false },
      ]);
    }

    // Hover details on epoch 485 (transition) and 486 (continuing): PoolAlpha hatched segment carries its pools & feed loss.
    const alpha1 = segmentInfo(chart, 1, 0)!;
    expect(alpha1).toMatchObject({
      name: "PoolAlpha",
      kind: "provider",
      notCollected: true,
      n: 600,
      pools: [["PoolAlpha", 600]],
      feeds: [],
    });
    expect(alpha1.delta).toBeCloseTo(0);
    expect(alpha1.segmentFeedLosses).toEqual([expect.objectContaining({
      pool: "PoolAlpha",
      blocks: 600,
      sinceHeight: since,
      transition: true,
    })]);

    const alpha2 = segmentInfo(chart, 2, 0)!;
    expect(alpha2).toMatchObject({
      name: "PoolAlpha",
      notCollected: true,
      n: 600,
      pools: [["PoolAlpha", 600]],
    });
    expect(alpha2.segmentFeedLosses).toEqual([expect.objectContaining({
      pool: "PoolAlpha",
      blocks: 600,
      sinceHeight: since,
      transition: false,
    })]);

    // Unrelated providers keep their exact-matched PoolAlpha block in collected pools without hijacking hatched blocks or feed losses.
    const beta1 = segmentInfo(chart, 1, 1)!;
    expect(beta1).toMatchObject({
      name: "PoolBeta",
      notCollected: false,
      n: 400,
      pools: [["PoolBeta", 399], ["PoolAlpha", 1]],
      segmentFeedLosses: [],
    });
    const gamma1 = segmentInfo(chart, 1, 2)!;
    expect(gamma1).toMatchObject({
      name: "PoolGamma",
      notCollected: false,
      n: 200,
      pools: [["PoolGamma", 199], ["PoolAlpha", 1]],
      segmentFeedLosses: [],
    });
  });

  it("keeps a never-collected pool ranked #1 at the bottom and puts sub-1% uncollected pools in 'others' despite cross-pool exact matches", () => {
    const single = mkCol(490, [
      g("producer", "PoolBeta", 500, { pools: ["PoolBeta", "PoolAlpha", "PoolTiny"], pool_n: [498, 1, 1], payers: ["PoolBeta"] }),
      g("producer", "PoolGamma", 295, { pools: ["PoolGamma", "PoolAlpha"], pool_n: [294, 1], payers: ["PoolGamma"] }),
      g("other", NOT_ON_FEEDS, 605, { pools: [NOT_ON_FEEDS], payers: [], via: [["PoolAlpha", 600], ["PoolTiny", 5]] }),
    ]);

    const chart = providerChart([single]);
    expect(chart.bands).toEqual(["PoolAlpha", "PoolBeta", "PoolGamma"]);
    expect(chart.columns[0].segments).toEqual([
      { band: "PoolAlpha", kind: "provider", n: 600, notCollected: true },
      { band: "PoolBeta", kind: "provider", n: 500, notCollected: false },
      { band: "PoolGamma", kind: "provider", n: 295, notCollected: false },
      { band: "others", kind: "others", n: 5, notCollected: true },
    ]);
    expect(segmentInfo(chart, 0, 0)).toMatchObject({
      name: "PoolAlpha",
      notCollected: true,
      n: 600,
      pools: [["PoolAlpha", 600]],
    });
    expect(segmentInfo(chart, 0, 3)).toMatchObject({
      name: "Other providers",
      kind: "others",
      notCollected: true,
      n: 5,
      pools: [["PoolTiny", 5]],
    });
  });
});
