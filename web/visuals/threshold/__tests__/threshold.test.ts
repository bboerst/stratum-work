/**
 * Unit tests for /v/threshold ("Where would you draw the line?"):
 * synthetic data only (public repository), verifying exact 0–100% threshold sweeps
 * (both below and above 80%), parity with cooperate.ts at 80% under SETS_MIN = 5,
 * minimum-sets filtering with explicit excluded counts, tick mark capping, empty/zero-pair
 * epochs, hover/formatting helpers, and component rendering across states.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { coalition } from "@/lib/cooperate";
import { deriveEvidence, type ProvidersEvidence } from "@/lib/providersEvidence";
import { deriveTemplateProviders, EPOCH_BLOCKS, type GroupColumn } from "@/lib/templateProviders";
import { largeEpoch, smallEpoch } from "@/lib/__tests__/providersEvidenceFixture";
import type { ProvidersEvidenceView, TemplateProvidersView } from "../../framework/data";
import {
  availableEpochs,
  buildTickGroups,
  computeThresholdSweep,
  defaultEpochOption,
  formatNodeLabel,
  formatPairPct,
  formatSharePct,
  formatThresholdRange,
  formatUtcDateRange,
  nearestTickAtX,
  pairsAtOrAbove,
  selectableEpochs,
  stepAtThreshold,
  ticksForThreshold,
  type ComparablePair,
} from "../selectors";

const mockUseTemplateProviders = vi.fn<() => TemplateProvidersView>();
const mockUseProvidersEvidence = vi.fn<(epoch: number | "last" | "current" | null) => ProvidersEvidenceView>();

vi.mock("../../framework/data", () => ({
  useTemplateProviders: () => mockUseTemplateProviders(),
  useProvidersEvidence: (epoch: number | "last" | "current" | null) => mockUseProvidersEvidence(epoch),
}));

import Threshold from "../Threshold";

function makeSyntheticEvidence(overrides: Partial<ProvidersEvidence> = {}): ProvidersEvidence {
  // 5 major pools with >= 1000 sets each + 1 low-set noisy node (8 sets):
  //   Node 0: FeedAlpha -> Pool Alpha (1000 sets) — 420 blocks
  //   Node 1: FeedBeta  -> Pool Beta  (1000 sets) — 260 blocks  (shares 88% with Node 0 -> 1 provider at 80%, splits above 88%)
  //   Node 2: FeedGamma -> Pool Gamma (1000 sets) — 400 blocks
  //   Node 3: FeedDelta -> Pool Delta (1000 sets) — 380 blocks  (shares 25% with Node 2 -> merges at <= 25%)
  //   Node 4: FeedEps   -> Pool Eps   (1000 sets) — 356 blocks  (shares 0% with all others; Node 0 & Node 2 share 2%)
  //   Node 5: FeedTiny  -> Pool Gamma (8 sets)    — shares 50% (4/8) with Node 0 (spurious low-set bridge if minSets = 5!)
  //   Unplaced: 100 not_on_our_feeds + 100 unidentified = 200 -> tot = 2016
  //
  // Expected k50 (strictly > 1008):
  //   At t > 88% (e.g. 95%, 100%): operators are [420, 400, 380, 356, 260] + 200 ones -> 420+400+380 = 1200 > 1008 -> k50 = 3
  //   Wait: make blocks so splitting above 88% actually changes k50 from 3 to 4!
  //   Let's set:
  //     Pool Alpha = 320, Pool Beta = 300 (sum 620 at <=88%)
  //     Pool Gamma = 360, Pool Delta = 350 (sum 710 at <=25%)
  //     Pool Eps   = 340
  //     Pool Zeta  = 346  (Node 6: 1000 sets, shares 0% with everyone)
  //     Total = 320 + 300 + 360 + 350 + 340 + 346 = 2016 (0 unplaced)
  //   Check k50 (> 1008):
  //     t in (88%, 100%]: [360, 350, 346, 340, 320, 300] -> top 3 = 1056 > 1008 -> wait still 3!
  //     To get k50 = 4 at t > 88%: make top 3 <= 1008 when Alpha+Beta splits!
  //     Alpha = 330, Beta = 320 (joined = 650)
  //     Gamma = 336, Delta = 335 (joined = 671)
  //     Eps   = 334, Zeta  = 331, Eta = 30 (unplaced: 30) -> total = 2016
  //     Check:
  //       t in (88%, 100%]: [336, 335, 334, 331, 330, 320] + 30 ones -> top 3 = 1005 <= 1008; top 4 = 1336 > 1008 => k50 = 4!
  //       t in (25%, 88%]:  [650 (A+B), 336, 335, 334, 331] + 30 ones -> top 2 = 986 <= 1008; top 3 = 1321 > 1008 => k50 = 3!
  //       t in (2%, 25%]:   [671 (G+D), 650 (A+B), 334, 331] + 30 ones -> top 2 = 1321 > 1008 => k50 = 2!
  //       t in [0%, 2%]:    [1321 (A+B+G+D), 334, 331] + 30 ones -> top 1 = 1321 > 1008 => k50 = 1!
  return {
    epoch: 485,
    first_height: 485 * EPOCH_BLOCKS,
    last_height: 485 * EPOCH_BLOCKS + EPOCH_BLOCKS - 1,
    heights_counted: EPOCH_BLOCKS,
    blocks: EPOCH_BLOCKS,
    complete: true,
    first_block_ms: Date.UTC(2026, 11, 1, 0, 0, 0),
    last_block_ms: Date.UTC(2026, 11, 14, 12, 0, 0),
    tip_height: 486 * EPOCH_BLOCKS + 100,
    generated_at: Date.UTC(2026, 11, 15, 0, 0, 0),
    share_min: 0.8,
    sets_min: 5,
    nodes: [
      { feed: "FeedAlpha", pool: "Pool Alpha", sets: 1000, templates: 2000, provider: 0 },
      { feed: "FeedBeta", pool: "Pool Beta", sets: 1000, templates: 2000, provider: 0 },
      { feed: "FeedGamma", pool: "Pool Gamma", sets: 1000, templates: 2000, provider: 1 },
      { feed: "FeedDelta", pool: "Pool Delta", sets: 1000, templates: 2000, provider: 2 },
      { feed: "FeedEps", pool: "Pool Eps", sets: 1000, templates: 2000, provider: 3 },
      { feed: "FeedZeta", pool: "Pool Zeta", sets: 1000, templates: 2000, provider: 4 },
      { feed: "FeedTiny", pool: "Pool Gamma", sets: 8, templates: 16, provider: 5 },
    ],
    providers: [
      {
        feeds: ["FeedAlpha", "FeedBeta"],
        payers: ["Pool Alpha", "Pool Beta"],
        nodes: [0, 1],
        blocks: 650,
        block_pools: [
          { pool: "Pool Alpha", blocks: 330 },
          { pool: "Pool Beta", blocks: 320 },
        ],
      },
      {
        feeds: ["FeedGamma"],
        payers: ["Pool Gamma"],
        nodes: [2],
        blocks: 336,
        block_pools: [{ pool: "Pool Gamma", blocks: 336 }],
      },
      {
        feeds: ["FeedDelta"],
        payers: ["Pool Delta"],
        nodes: [3],
        blocks: 335,
        block_pools: [{ pool: "Pool Delta", blocks: 335 }],
      },
      {
        feeds: ["FeedEps"],
        payers: ["Pool Eps"],
        nodes: [4],
        blocks: 334,
        block_pools: [{ pool: "Pool Eps", blocks: 334 }],
      },
      {
        feeds: ["FeedZeta"],
        payers: ["Pool Zeta"],
        nodes: [5],
        blocks: 331,
        block_pools: [{ pool: "Pool Zeta", blocks: 331 }],
      },
      {
        feeds: ["FeedTiny"],
        payers: ["Pool Gamma"],
        nodes: [6],
        blocks: 0,
        block_pools: [],
      },
    ],
    other_blocks: { miner_built: 0, not_on_our_feeds: 20, unidentified: 10 },
    pair_fields: ["a", "b", "shared", "share"],
    pairs: [
      [0, 1, 880, 0.88],
      [0, 6, 4, 0.5], // low-set noisy bridge between Pool Alpha and Pool Gamma
      [2, 3, 250, 0.25],
      [0, 2, 20, 0.02],
    ],
    ...overrides,
  };
}

describe("availableEpochs / selectableEpochs / defaultEpochOption", () => {
  const makeCol = (epoch: number, tot: number): GroupColumn => ({
    label: (epoch * EPOCH_BLOCKS).toLocaleString("en-US"),
    title: `blocks ${epoch * EPOCH_BLOCKS}–${epoch * EPOCH_BLOCKS + EPOCH_BLOCKS - 1}, 2026-12-01 to 2026-12-14`,
    tot,
    groups: [],
  });

  it("orders newest first, formats Bitcoin-time labels without dates, and defaults to latest complete epoch", () => {
    const cols = [makeCol(483, 2016), makeCol(484, 2016), makeCol(485, 400)];
    const all = availableEpochs(cols);
    expect(all.map((e) => e.epoch)).toEqual([485, 484, 483]);
    expect(all[0].complete).toBe(false);
    expect(all[1].complete).toBe(true);
    // Labels use block heights / epoch numbers only — no calendar dates
    for (const opt of all) {
      expect(opt.label).not.toMatch(/2026-\d\d-\d\d/);
    }
    expect(selectableEpochs(all).map((e) => e.epoch)).toEqual([484, 483]);
    expect(defaultEpochOption(all)?.epoch).toBe(484);
  });

  it("falls back to provisional epoch when no finished epoch exists yet", () => {
    const all = availableEpochs([makeCol(485, 312)]);
    expect(selectableEpochs(all).map((e) => e.epoch)).toEqual([485]);
    expect(defaultEpochOption(all)?.epoch).toBe(485);
  });
});

describe("computeThresholdSweep: full 0–100% accuracy and parity with cooperate.ts", () => {
  it("sweeps accurately both above AND below 80%, finding the exact plateau and k33", () => {
    const ev = makeSyntheticEvidence();
    const sweep = computeThresholdSweep(ev, null, 500);

    // 6 nodes >= 500 sets => 15 comparable pairs; 3 nonzero comparable pairs (1 low-set excluded) => 12 zero pairs
    expect(sweep.comparableNodes).toBe(6);
    expect(sweep.excludedLowSetNodes).toBe(1);
    expect(sweep.totalComparablePairs).toBe(15);
    expect(sweep.nonzeroComparablePairs).toHaveLength(3);
    expect(sweep.zeroComparablePairs).toBe(12);
    expect(sweep.excludedLowSetNonzeroPairs).toBe(1);
    expect(sweep.almostNothingCount).toBe(13); // 12 zero + 1 at 2%
    expect(sweep.almostEverythingCount).toBe(1); // 1 at 88%

    // Verify exact k50 transitions across 0–100%:
    //   (88%, 100%] -> 4
    //   (25%, 88%]  -> 3
    //   (2%, 25%]   -> 2
    //   [0%, 2%]    -> 1
    expect(stepAtThreshold(sweep.steps, 1.0)?.k50).toBe(4);
    expect(stepAtThreshold(sweep.steps, 0.95)?.k50).toBe(4);
    expect(stepAtThreshold(sweep.steps, 0.8801)?.k50).toBe(4);
    expect(stepAtThreshold(sweep.steps, 0.88)?.k50).toBe(3);
    expect(stepAtThreshold(sweep.steps, 0.8)?.k50).toBe(3);
    expect(stepAtThreshold(sweep.steps, 0.2501)?.k50).toBe(3);
    expect(stepAtThreshold(sweep.steps, 0.25)?.k50).toBe(2);
    expect(stepAtThreshold(sweep.steps, 0.0201)?.k50).toBe(2);
    expect(stepAtThreshold(sweep.steps, 0.02)?.k50).toBe(1);
    expect(stepAtThreshold(sweep.steps, 0.0)?.k50).toBe(1);

    // Verify k33 (> 672 blocks):
    //   At 95%: 336+335+334 = 1005 > 672 (top 2 = 671 <= 672) => k33 = 3
    //   At 80%: 650+336 = 986 > 672 => k33 = 2
    //   At 25%: 671+650 = 1321 > 672 => k33 = 2
    //   At 2%:  1321 > 672 => k33 = 1
    expect(stepAtThreshold(sweep.steps, 0.95)?.k33).toBe(3);
    expect(stepAtThreshold(sweep.steps, 0.8)?.k33).toBe(2);
    expect(stepAtThreshold(sweep.steps, 0.25)?.k33).toBe(2);
    expect(stepAtThreshold(sweep.steps, 0.02)?.k33).toBe(1);

    // Exact plateau around 80%
    expect(sweep.plateau50).toEqual({
      k50: 3,
      from: 0.25,
      to: 0.88,
      fromInclusive: false,
      toInclusive: true,
      widthPct: 63,
    });
    expect(formatThresholdRange(sweep.plateau50)).toBe(">25%–88%");

    // Monotonicity across every integer percentage 0..100
    let prev50 = 0;
    let prev33 = 0;
    for (let pct = 0; pct <= 100; pct++) {
      const st = stepAtThreshold(sweep.steps, pct / 100)!;
      expect(st.k50!).toBeGreaterThanOrEqual(prev50);
      expect(st.k33!).toBeGreaterThanOrEqual(prev33);
      prev50 = st.k50!;
      prev33 = st.k33!;
    }
  });

  it("shows how lowering minSets to 5 exposes low-set bridges that >= 500 filters out", () => {
    const ev = makeSyntheticEvidence();
    const sweep5 = computeThresholdSweep(ev, null, 5);
    expect(sweep5.excludedLowSetNodes).toBe(0);
    expect(sweep5.excludedLowSetNonzeroPairs).toBe(0);
    // At t = 50%, FeedTiny (8 sets, Pool Gamma) shares 4/8 = 50% with FeedAlpha (Pool Alpha),
    // bridging Pool Alpha+Beta (650) with Pool Gamma (336) => 986 + 335 = 1321 => k50 drops to 2 at 50%!
    expect(stepAtThreshold(sweep5.steps, 0.5)?.k50).toBe(2);
    expect(sweep5.plateau50.from).toBe(0.5);
  });

  it("keeps feeds paying the same identified pool joined as one operator unit even at t = 100%", () => {
    const ev = makeSyntheticEvidence({
      nodes: [
        { feed: "FeedA1", pool: "Pool Alpha", sets: 1000, templates: 2000, provider: 0 },
        { feed: "FeedA2", pool: "Pool Alpha", sets: 1000, templates: 2000, provider: 0 },
        { feed: "FeedB", pool: "Pool Beta", sets: 1000, templates: 2000, provider: 1 },
      ],
      providers: [
        {
          feeds: ["FeedA1", "FeedA2"],
          payers: ["Pool Alpha"],
          nodes: [0, 1],
          blocks: 1200,
          block_pools: [{ pool: "Pool Alpha", blocks: 1200 }],
        },
        {
          feeds: ["FeedB"],
          payers: ["Pool Beta"],
          nodes: [2],
          blocks: 816,
          block_pools: [{ pool: "Pool Beta", blocks: 816 }],
        },
      ],
      other_blocks: { miner_built: 0, not_on_our_feeds: 0, unidentified: 0 },
      pairs: [[0, 1, 850, 0.85]],
    });
    const sweep = computeThresholdSweep(ev, null, 500);
    // Even above 85% (e.g. 100%), FeedA1 and FeedA2 both pay Pool Alpha, so k50 stays 1!
    expect(stepAtThreshold(sweep.steps, 1.0)?.k50).toBe(1);
    expect(stepAtThreshold(sweep.steps, 1.0)?.operators).toBe(2);
    expect(sweep.plateau50.from).toBe(0);
    expect(sweep.plateau50.to).toBe(1);
  });

  it("matches cooperate.ts coalition(col) identically at 80% under SETS_MIN = 5 on synthetic epoch fixtures", () => {
    for (const input of [smallEpoch(), largeEpoch(20)]) {
      const ev = deriveEvidence(input);
      const tp = deriveTemplateProviders({
        nodes: input.nodes,
        pairs: input.pairs,
        counted: [{ epoch: input.epoch, heights: input.heights }],
        blocks: input.blocks,
        poolNames: input.poolNames,
      })!;
      const col = tp.columns[0];
      const colCo = coalition(col);
      const sweep = computeThresholdSweep(ev, col, ev.sets_min);

      expect(sweep.at80.k50).toBe(colCo.k50.k);
      expect(sweep.at80.k33).toBe(colCo.k33.k);
      expect(sweep.at80.matchesSite).toBe(true);
      expect(sweep.coverage.unplacedTotal).toBe(colCo.notCollected + colCo.unidentified + colCo.several);
      expect(sweep.coverage.minerBuilt).toBe(colCo.minerBuilt);
    }
  });

  it("handles 0-share merge at t = 0% and 100%-identical pairs at t = 100%", () => {
    const ev = makeSyntheticEvidence({
      nodes: [
        { feed: "FeedA", pool: "Pool Alpha", sets: 1000, templates: 1000, provider: 0 },
        { feed: "FeedB", pool: "Pool Beta", sets: 1000, templates: 1000, provider: 0 },
        { feed: "FeedC", pool: "Pool Gamma", sets: 1000, templates: 1000, provider: 1 },
      ],
      providers: [
        {
          feeds: ["FeedA", "FeedB"],
          payers: ["Pool Alpha", "Pool Beta"],
          nodes: [0, 1],
          blocks: 1000,
          block_pools: [
            { pool: "Pool Alpha", blocks: 500 },
            { pool: "Pool Beta", blocks: 500 },
          ],
        },
        {
          feeds: ["FeedC"],
          payers: ["Pool Gamma"],
          nodes: [2],
          blocks: 1016,
          block_pools: [{ pool: "Pool Gamma", blocks: 1016 }],
        },
      ],
      other_blocks: { miner_built: 0, not_on_our_feeds: 0, unidentified: 0 },
      // FeedA and FeedB share 100%; FeedC shares 0% with both
      pairs: [[0, 1, 1000, 1.0]],
    });
    const sweep = computeThresholdSweep(ev, null, 500);
    // At t = 1.0, 100% pair (0,1) is STILL active => 2 operators [1016, 1000] => k50 = 1 (1016 > 1008)
    expect(stepAtThreshold(sweep.steps, 1.0)?.operators).toBe(2);
    expect(stepAtThreshold(sweep.steps, 0.001)?.operators).toBe(2);
    // At t = 0.0 exactly, 0-share pairs merge => 1 operator
    expect(stepAtThreshold(sweep.steps, 0)?.operators).toBe(1);
    expect(pairsAtOrAbove(sweep, 1.0)).toBe(1);
    expect(pairsAtOrAbove(sweep, 0.5)).toBe(1);
    expect(pairsAtOrAbove(sweep, 0)).toBe(3);
  });

  it("handles zero-pair and zero-block epochs without throwing", () => {
    const empty = makeSyntheticEvidence({
      blocks: 0,
      heights_counted: 0,
      complete: false,
      nodes: [],
      providers: [],
      other_blocks: { miner_built: 0, not_on_our_feeds: 0, unidentified: 0 },
      pairs: [],
    });
    const sweep = computeThresholdSweep(empty, null, 500);
    expect(sweep.totalComparablePairs).toBe(0);
    expect(sweep.tickGroups).toEqual([]);
    expect(sweep.at80.k50).toBeNull();
    expect(sweep.at80.matchesSite).toBeNull();
    expect(sweep.plateau50.k50).toBeNull();
    expect(pairsAtOrAbove(sweep, 0.8)).toBe(0);
    expect(pairsAtOrAbove(sweep, 0)).toBe(0);
  });

  it("sets matchesSite to null when site k50 is unavailable rather than falsely true", () => {
    const ev = makeSyntheticEvidence({ coalition: undefined });
    const sweep = computeThresholdSweep(ev, null, 500);
    expect(sweep.at80.siteK50).toBeNull();
    expect(sweep.at80.matchesSite).toBeNull();
    expect(sweep.usedUnitFallback).toBe(true);
  });
});

describe("tick grouping, hit testing, and formatting helpers", () => {
  it("caps tick marks to maxMarks while preserving exact pair counts", () => {
    const pairs: ComparablePair[] = Array.from({ length: 800 }, (_, i) => {
      const share = (i + 1) / 800;
      return {
        a: 0,
        b: i + 1,
        shared: i + 1,
        minSets: 800,
        exactShare: share,
        displayPct: Math.floor(share * 10_000) / 100,
        feedA: "FeedA",
        poolA: "Pool A",
        feedB: `Feed${i}`,
        poolB: `Pool ${i}`,
        samePool: false,
        sameProvider80: share >= 0.8,
      };
    });
    const groups = buildTickGroups(pairs, 300);
    expect(groups.length).toBeLessThanOrEqual(300);
    expect(groups.reduce((s, g) => s + g.count, 0)).toBe(800);
    for (const g of groups) {
      expect(g.samplePairs.length).toBeGreaterThan(0);
      expect(g.samplePairs.length).toBeLessThanOrEqual(6);
      expect(g.share).toBeCloseTo((g.minShare + g.maxShare) / 2, 10);
    }

    // Splitting at a threshold that falls inside a multi-pair bin keeps every rendered tick pure on one side
    const straddling = groups.find((g) => g.minShare < g.maxShare)!;
    const midThreshold = (straddling.minShare + straddling.maxShare) / 2;
    const split = ticksForThreshold(pairs, groups, midThreshold);
    expect(split.length).toBe(groups.length + 1);
    expect(split.reduce((s, g) => s + g.count, 0)).toBe(800);
    for (const g of split) {
      expect(g.maxShare < midThreshold || g.minShare >= midThreshold).toBe(true);
    }
  });

  it("finds nearest tick or zero-tick within pixel distance", () => {
    const sweep = computeThresholdSweep(makeSyntheticEvidence(), null, 500);
    const xOf = (s: number) => 10 + s * 500;
    expect(nearestTickAtX(sweep.tickGroups, sweep.zeroComparablePairs, 12, xOf, 12)).toEqual({ kind: "zero" });
    const hit88 = nearestTickAtX(sweep.tickGroups, sweep.zeroComparablePairs, xOf(0.88) + 2, xOf, 12);
    expect(hit88?.kind).toBe("tick");
    if (hit88?.kind === "tick") expect(hit88.tick.share).toBeCloseTo(0.88, 4);
    expect(nearestTickAtX(sweep.tickGroups, sweep.zeroComparablePairs, xOf(0.6), xOf, 12)).toBeNull();
  });

  it("formats percentages, ranges, node labels, and hover UTC dates cleanly", () => {
    expect(formatSharePct(0)).toBe("0%");
    expect(formatSharePct(1)).toBe("100%");
    expect(formatSharePct(0.8)).toBe("80%");
    expect(formatSharePct(0.2043)).toBe("20.4%");
    expect(formatSharePct(0.0002)).toBe("<0.1%");
    expect(formatPairPct(0)).toBe("0%");
    expect(formatPairPct(89.9)).toBe("89.90%");
    expect(formatPairPct(100)).toBe("100%");
    expect(formatThresholdRange({ from: 0, to: 1, fromInclusive: true, toInclusive: true })).toBe("0%–100%");
    expect(formatThresholdRange({ from: 0, to: 1, fromInclusive: false, toInclusive: true })).toBe(">0%–100%");
    expect(formatThresholdRange({ from: 0.2043, to: 1, fromInclusive: false, toInclusive: true })).toBe(">20.4%–100%");
    expect(formatNodeLabel("FeedA", "FeedA")).toBe("FeedA");
    expect(formatNodeLabel("FeedA", "Pool X")).toBe("FeedA → Pool X");
    expect(formatNodeLabel("FeedA", null)).toBe("FeedA (unidentified)");
    expect(formatUtcDateRange(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 14))).toBe("2026-12-01 to 2026-12-14 UTC");
    expect(formatUtcDateRange(null, null)).toBeNull();
  });
});

describe("Threshold component rendering", () => {
  beforeEach(() => {
    mockUseTemplateProviders.mockReset();
    mockUseProvidersEvidence.mockReset();
  });

  it("renders the SVG chart with role='group', accessible slider, modelled copy, and coverage note when loaded", () => {
    const ev = makeSyntheticEvidence();
    mockUseTemplateProviders.mockReturnValue({
      data: {
        columns: [
          {
            label: ev.first_height.toLocaleString("en-US"),
            title: "blocks 977,760–979,775",
            tot: EPOCH_BLOCKS,
            groups: [],
          },
        ],
        pies: [],
        legend: [],
        tip_height: ev.tip_height,
        from_height: ev.first_height,
        heights_counted: EPOCH_BLOCKS,
      },
      loading: false,
      missing: false,
      error: null,
      retry: () => {},
    });
    mockUseProvidersEvidence.mockReturnValue({
      data: ev,
      loading: false,
      missing: false,
      error: null,
      retry: () => {},
    });

    const html = renderToStaticMarkup(
      React.createElement(Threshold, {
        settings: { minSets: "500" },
        instanceKey: "threshold-test",
        standalone: true,
      }),
    );
    expect(html).toContain('role="group"');
    expect(html).not.toContain('role="img"');
    expect(html).toContain("<desc>");
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuenow="80"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Modelled operators for &gt;50%");
    expect(html).toContain("80% plateau");
    expect(html).toContain("30 unplaced");
    expect(html).toContain("1 low-set excluded");

    // Epoch picker stays constrained inside VisualFrame on narrow (360px) screens
    const selectTag = html.match(/<select[^>]*id="threshold-test-epoch"[^>]*>/)?.[0] ?? "";
    expect(selectTag).toContain("min-w-0");
    expect(selectTag).toContain("max-w-full");
    expect(selectTag).toContain("flex-1");
    const olderBtn = html.match(/<button[^>]*aria-label="Older epoch"[^>]*>/)?.[0] ?? "";
    const newerBtn = html.match(/<button[^>]*aria-label="Newer epoch"[^>]*>/)?.[0] ?? "";
    expect(olderBtn).toContain("shrink-0");
    expect(newerBtn).toContain("shrink-0");
  });

  it("waits for /api/template-providers (activeColumn) before rendering k50 even after evidence arrives", () => {
    const ev = makeSyntheticEvidence();
    mockUseTemplateProviders.mockReturnValue({
      data: null,
      loading: true,
      missing: false,
      error: null,
      retry: () => {},
    });
    mockUseProvidersEvidence.mockReturnValue({
      data: ev,
      loading: false,
      missing: false,
      error: null,
      retry: () => {},
    });

    const html = renderToStaticMarkup(
      React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "t-wait", standalone: true }),
    );
    expect(html).toContain("Loading epoch template-sharing evidence");
    expect(html).not.toContain('role="slider"');
    expect(html).not.toContain("80% plateau");
    expect(mockUseProvidersEvidence).toHaveBeenCalledWith(null);
  });

  it("never requests epoch='last': passes null while loading/missing/empty and passes partial epoch number when no full epoch exists", () => {
    // 1. providersLoading -> null (zero evidence fetch)
    mockUseTemplateProviders.mockReturnValue({ data: null, loading: true, missing: false, error: null, retry: () => {} });
    mockUseProvidersEvidence.mockReturnValue({ data: null, loading: false, missing: false, error: null, retry: () => {} });
    renderToStaticMarkup(React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "e1", standalone: true }));
    expect(mockUseProvidersEvidence).toHaveBeenLastCalledWith(null);

    // 2. providersMissing -> null (zero evidence fetch)
    mockUseTemplateProviders.mockReturnValue({ data: null, loading: false, missing: true, error: null, retry: () => {} });
    renderToStaticMarkup(React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "e2", standalone: true }));
    expect(mockUseProvidersEvidence).toHaveBeenLastCalledWith(null);

    // 3. providersData with 0 columns -> null + empty message (never hangs loading)
    mockUseTemplateProviders.mockReturnValue({
      data: { columns: [], pies: [], legend: [], tip_height: null, from_height: null, heights_counted: 0 },
      loading: false,
      missing: false,
      error: null,
      retry: () => {},
    });
    const noEpochHtml = renderToStaticMarkup(
      React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "e3", standalone: true }),
    );
    expect(mockUseProvidersEvidence).toHaveBeenLastCalledWith(null);
    expect(noEpochHtml).toContain("No counted difficulty epoch evidence is available yet");

    // 4. Seeded smoke DB shape (only 1 partial epoch 446, no finished epoch) -> requests 446, never "last"
    const partialFirst = 446 * EPOCH_BLOCKS;
    mockUseTemplateProviders.mockReturnValue({
      data: {
        columns: [{ label: partialFirst.toLocaleString("en-US"), title: "blocks 899,136–901,151", tot: 24, groups: [] }],
        pies: [],
        legend: [],
        tip_height: partialFirst + 23,
        from_height: partialFirst,
        heights_counted: 24,
      },
      loading: false,
      missing: false,
      error: null,
      retry: () => {},
    });
    renderToStaticMarkup(React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "e4", standalone: true }));
    expect(mockUseProvidersEvidence).toHaveBeenLastCalledWith(446);
  });

  it("surfaces /api/template-providers errors with Retry rather than hanging on loading", () => {
    const retryProviders = vi.fn();
    const retryEvidence = vi.fn();
    mockUseTemplateProviders.mockReturnValue({
      data: null,
      loading: false,
      missing: false,
      error: "Couldn't load the template providers (HTTP 502)",
      retry: retryProviders,
    });
    mockUseProvidersEvidence.mockReturnValue({
      data: null,
      loading: false,
      missing: false,
      error: null,
      retry: retryEvidence,
    });

    const html = renderToStaticMarkup(
      React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "t-perr", standalone: true }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Couldn&#x27;t load the template providers (HTTP 502)");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Loading epoch template-sharing evidence");
  });

  it("renders loading, empty, and evidence error states cleanly", () => {
    mockUseTemplateProviders.mockReturnValue({ data: null, loading: true, missing: false, error: null, retry: () => {} });
    mockUseProvidersEvidence.mockReturnValue({ data: null, loading: true, missing: false, error: null, retry: () => {} });
    const loadingHtml = renderToStaticMarkup(
      React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "t1", standalone: true }),
    );
    expect(loadingHtml).toContain("Loading epoch template-sharing evidence");

    mockUseTemplateProviders.mockReturnValue({ data: null, loading: false, missing: true, error: null, retry: () => {} });
    mockUseProvidersEvidence.mockReturnValue({ data: null, loading: false, missing: true, error: null, retry: () => {} });
    const emptyHtml = renderToStaticMarkup(
      React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "t2", standalone: true }),
    );
    expect(emptyHtml).toContain("No counted difficulty epoch evidence is available yet");

    mockUseTemplateProviders.mockReturnValue({ data: null, loading: false, missing: false, error: null, retry: () => {} });
    mockUseProvidersEvidence.mockReturnValue({
      data: null,
      loading: false,
      missing: false,
      error: "HTTP 503",
      retry: () => {},
    });
    const errorHtml = renderToStaticMarkup(
      React.createElement(Threshold, { settings: { minSets: "500" }, instanceKey: "t3", standalone: true }),
    );
    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain("HTTP 503");
    expect(errorHtml).toContain("Retry");
  });
});
