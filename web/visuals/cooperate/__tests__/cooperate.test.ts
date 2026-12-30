/**
 * Unit tests for /v/cooperate: synthetic operator/pool data only.
 * Verifies whitepaper 99.9% confirmation math (including large-z log-space accuracy and cap), operator grouping
 * parity with web/lib/cooperate.ts, epoch selection rules, tipping-chip detection, coverage counts, and SSR render.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { coalition } from "@/lib/cooperate";
import {
  NOT_ON_FEEDS,
  SEVERAL_PROVIDERS,
  UNIDENTIFIED,
  type GroupColumn,
  type TemplateGroup,
  type TemplateProviders,
} from "@/lib/templateProviders";
import type { TemplateProvidersView } from "../../framework/data";
import {
  CONFIRMATIONS_CAP,
  attackerCatchupProbability,
  contrastTextOnHex,
  defaultCooperateEpoch,
  defaultSelectedIds,
  epochCoverage,
  evaluateCoalition,
  formatConfirmations,
  groupOperators,
  operatorTooltip,
  selectEpochs,
  whitepaperConfirmations,
} from "../selectors";

const mockUseTemplateProviders = vi.fn<() => TemplateProvidersView>();

vi.mock("../../framework/data", () => ({
  useTemplateProviders: () => mockUseTemplateProviders(),
}));

import Cooperate from "../Cooperate";

function makeProducer(over: Partial<TemplateGroup> & { name: string; n: number }): TemplateGroup {
  return {
    colour: "#3b82f6",
    hatched: false,
    pools: [over.name],
    payers: [over.name],
    feeds: [over.name],
    kind: "producer",
    creators: [],
    via: [],
    pool_n: [over.n],
    ...over,
  };
}

function makeColumn(firstHeight: number, tot: number, groups: TemplateGroup[], extra: Partial<GroupColumn> = {}): GroupColumn {
  const end = firstHeight + 2015;
  return {
    label: firstHeight.toLocaleString("en-US"),
    title: `blocks ${firstHeight.toLocaleString("en-US")}–${end.toLocaleString("en-US")}, 2026-11-01 to 2026-11-14`,
    tot,
    groups,
    ...extra,
  };
}

describe("whitepaperConfirmations & attackerCatchupProbability", () => {
  it("matches Satoshi whitepaper Section 11 confirmation counts for P < 0.001 (99.9% safety)", () => {
    const cases: [number, number][] = [
      [0.10, 5],
      [0.15, 8],
      [0.20, 11],
      [0.25, 15],
      [0.30, 24],
      [0.35, 41],
      [0.40, 89],
      [0.45, 340],
    ];
    for (const [q, expectedZ] of cases) {
      expect(whitepaperConfirmations(q)).toEqual({ kind: "exact", z: expectedZ });
      expect(attackerCatchupProbability(q, expectedZ)).toBeLessThan(0.001);
      expect(attackerCatchupProbability(q, expectedZ - 1)).toBeGreaterThanOrEqual(0.001);
    }
  });

  it("handles q <= 0, q >= 0.5, non-finite inputs, and near-0.5 values without underflow", () => {
    expect(whitepaperConfirmations(0)).toEqual({ kind: "exact", z: 0 });
    expect(whitepaperConfirmations(-0.2)).toEqual({ kind: "exact", z: 0 });
    expect(whitepaperConfirmations(Number.NaN)).toEqual({ kind: "exact", z: 0 });

    expect(whitepaperConfirmations(0.5)).toEqual({ kind: "never" });
    expect(whitepaperConfirmations(0.5001)).toEqual({ kind: "never" });
    expect(whitepaperConfirmations(1)).toEqual({ kind: "never" });
    expect(formatConfirmations({ kind: "never" })).toBe("never");

    // Near 0.5 where naive Math.exp(-lambda) underflows (lambda > 745): log-space finds exact z cleanly.
    const at47 = whitepaperConfirmations(0.47);
    expect(at47.kind).toBe("exact");
    if (at47.kind === "exact") {
      expect(at47.z).toBeGreaterThan(800);
      expect(at47.z).toBeLessThan(2000);
      expect(attackerCatchupProbability(0.47, at47.z)).toBeLessThan(0.001);
      expect(attackerCatchupProbability(0.47, at47.z - 1)).toBeGreaterThanOrEqual(0.001);
    }

    // Extremely close to 0.5 hits the safety cap cleanly rather than looping or underflowing.
    const nearHalf = whitepaperConfirmations(1007 / 2016);
    expect(nearHalf).toEqual({ kind: "capped", cap: CONFIRMATIONS_CAP });
    expect(formatConfirmations(nearHalf)).toBe(">10,000");

    // Custom cap respected.
    expect(whitepaperConfirmations(0.45, { cap: 200 })).toEqual({ kind: "capped", cap: 200 });
  });
});

describe("groupOperators parity with web/lib/cooperate.ts", () => {
  it("merges producer groups with the same server `op` index and preserves provenance and partial pairs", () => {
    const col = makeColumn(
      907200,
      2016,
      [
        makeProducer({ name: "Pool Alpha", n: 500, op: 0, proven_n: 480, pools: ["Pool Alpha"], payers: ["Pool Alpha"], feeds: ["Feed Alpha"], pool_n: [500] }),
        makeProducer({ name: "Pool Beta +1", n: 350, op: 1, proven_n: 300, pools: ["Pool Beta", "Pool Gamma"], payers: ["Pool Beta", "Pool Gamma"], feeds: ["Feed Beta", "Feed Gamma"], pool_n: [260, 90] }),
        makeProducer({ name: "Pool Delta", n: 120, op: 1, proven_n: 100, pools: ["Pool Delta", "Pool Beta"], payers: ["Pool Beta", "Pool Delta"], feeds: ["Feed Delta"], pool_n: [100, 20] }),
        makeProducer({ name: "Pool Echo", n: 220, op: 2, proven_n: 200, pools: ["Pool Echo"], payers: ["Pool Echo"], feeds: ["Feed Echo"], pool_n: [220] }),
      ],
      { proven: 1080, tiebreak: 20, by_name: 90, partial_pairs: [[0, 2]] },
    );

    const ops = groupOperators(col);
    const libSummary = coalition(col);

    expect(ops.length).toBe(libSummary.operators);
    expect(ops.map((o) => o.blocks)).toEqual([500, 470, 220]);

    // Operator 1 combines Pool Beta (280) + Pool Delta (100) + Pool Gamma (90) = 470 blocks -> "Pool Beta +2".
    const merged = ops[1];
    expect(merged.name).toBe("Pool Beta +2");
    expect(merged.leadPool).toBe("Pool Beta");
    expect(merged.multiGroup).toBe(true);
    expect(merged.provenBlocks).toBe(400);
    expect(merged.payers).toEqual(["Pool Beta", "Pool Delta", "Pool Gamma"]);
    expect(merged.feeds).toEqual(["Feed Beta", "Feed Delta", "Feed Gamma"]);
    expect(merged.pools).toEqual([
      { name: "Pool Beta", blocks: 280 },
      { name: "Pool Delta", blocks: 100 },
      { name: "Pool Gamma", blocks: 90 },
    ]);

    // Partial pairs wired symmetrically.
    expect(ops[0].partialPartnerIds).toEqual([ops[2].id]);
    expect(ops[2].partialPartnerIds).toEqual([ops[0].id]);

    const tip = operatorTooltip(merged, { blocks: col.tot, operators: ops });
    expect(tip).toContain("Pool Beta (280), Pool Delta (100), Pool Gamma (90)");
    expect(tip).toContain("2 template providers joined into one modelled operator");
  });

  it("falls back to shared-payer union-find when `op` is absent and ignores unidentified payers", () => {
    const col = makeColumn(907200, 1000, [
      makeProducer({ name: "Pool One", n: 300, payers: ["Pool One", "Pool Shared"], pools: ["Pool One"], pool_n: [300] }),
      makeProducer({ name: "Pool Two", n: 200, payers: ["Pool Shared", "Pool Two"], pools: ["Pool Two"], pool_n: [200] }),
      makeProducer({ name: "Feed Unid A", n: 100, payers: [UNIDENTIFIED], pools: [UNIDENTIFIED], feeds: ["Feed Unid A"], pool_n: [100] }),
      makeProducer({ name: "Feed Unid B", n: 80, payers: ["unknown"], pools: ["unknown"], feeds: ["Feed Unid B"], pool_n: [80] }),
    ]);

    const ops = groupOperators(col);
    const libSummary = coalition(col);

    // Pool One + Pool Two merge via "Pool Shared"; the two unidentified groups remain separate.
    expect(ops.length).toBe(libSummary.operators);
    expect(ops.length).toBe(3);
    expect(ops.map((o) => o.blocks)).toEqual([500, 100, 80]);
    expect(ops[0].name).toBe("Pool One +2");
  });
});

describe("selectEpochs, defaultCooperateEpoch, evaluateCoalition, and coverage", () => {
  const fullEpochA = makeColumn(
    905184, // epoch 449
    2016,
    [
      makeProducer({ name: "Pool Alpha", n: 600, op: 0 }),
      makeProducer({ name: "Pool Beta", n: 450, op: 1 }),
      makeProducer({ name: "Pool Gamma", n: 350, op: 2 }),
      makeProducer({ name: "Pool Delta", n: 250, op: 3 }),
      makeProducer({ name: "Pool Echo", n: 150, op: 4 }),
      {
        name: "Miner-built",
        n: 66,
        colour: "#facc15",
        hatched: false,
        pools: ["Miner-built templates"],
        payers: [],
        feeds: [],
        kind: "miner",
        creators: [["Solo Miner 1", 40], ["Solo Miner 2", 26]],
        via: [["Pool Gateway", 66]],
      },
      {
        name: NOT_ON_FEEDS,
        n: 100,
        colour: "#2a2a28",
        hatched: false,
        pools: [NOT_ON_FEEDS],
        payers: [],
        feeds: [],
        kind: "other",
        creators: [],
        via: [["Pool Uncollected", 100]],
      },
      {
        name: UNIDENTIFIED,
        n: 30,
        colour: "#2a2a28",
        hatched: false,
        pools: [UNIDENTIFIED],
        payers: [],
        feeds: [],
        kind: "other",
        creators: [],
        via: [],
      },
      {
        name: SEVERAL_PROVIDERS,
        n: 20,
        colour: "#2a2a28",
        hatched: false,
        pools: [SEVERAL_PROVIDERS],
        payers: [],
        feeds: [],
        kind: "other",
        creators: [],
        via: [],
      },
    ],
    { proven: 1500, tiebreak: 100, by_name: 200 },
  );

  const partialCurrentBig = makeColumn(907200, 300, [
    makeProducer({ name: "Pool Alpha", n: 100, op: 0 }),
    makeProducer({ name: "Pool Beta", n: 90, op: 1 }),
    makeProducer({ name: "Pool Gamma", n: 60, op: 2 }),
  ]);

  const partialCurrentTiny = makeColumn(907200, 40, [
    makeProducer({ name: "Pool Alpha", n: 20, op: 0 }),
    makeProducer({ name: "Pool Beta", n: 20, op: 1 }),
  ]);

  it("defaults to latest complete epoch while offering current epoch if >= 144 blocks (Bitcoin time only)", () => {
    const withBigCurrent = selectEpochs({ columns: [fullEpochA, partialCurrentBig], tip_height: 907499 });
    expect(withBigCurrent.length).toBe(2);
    expect(withBigCurrent[1].complete).toBe(false);
    expect(withBigCurrent[1].label).toContain("(so far)");
    // Bitcoin time only in labels (no calendar YYYY-MM-DD dates), dates kept for hover only.
    for (const ep of withBigCurrent) {
      expect(ep.label).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(ep.shortRange).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(ep.dates).toBe("2026-11-01 to 2026-11-14");
    }
    expect(defaultCooperateEpoch(withBigCurrent)?.first).toBe(905184);

    // Tiny current epoch (< 144 blocks) is omitted when complete epochs exist.
    const withTinyCurrent = selectEpochs({ columns: [fullEpochA, partialCurrentTiny], tip_height: 907239 });
    expect(withTinyCurrent.map((e) => e.first)).toEqual([905184]);

    // Small/seeded DB fallback: when no epoch reaches 144 blocks, keep what exists so the visual still renders.
    const tinyOnly = selectEpochs({ columns: [partialCurrentTiny], tip_height: 907239 });
    expect(tinyOnly.map((e) => e.first)).toEqual([907200]);
    expect(defaultCooperateEpoch(tinyOnly)?.first).toBe(907200);
  });

  it("tracks coverage explicitly across placed, miner-built, and all unplaced categories", () => {
    const cov = epochCoverage(fullEpochA, coalition(fullEpochA));
    expect(cov.totalBlocks).toBe(2016);
    expect(cov.placedOperatorBlocks).toBe(1800);
    expect(cov.minerBuiltBlocks).toBe(66);
    expect(cov.notOnFeedsBlocks).toBe(100);
    expect(cov.unidentifiedBlocks).toBe(30);
    expect(cov.severalProvidersBlocks).toBe(20);
    expect(cov.unplacedBlocks).toBe(150);
    expect(cov.placedOperatorBlocks + cov.minerBuiltBlocks + cov.unplacedBlocks).toBe(cov.totalBlocks);
    expect(cov.provenBlocks).toBe(1500);
    expect(cov.tiebreakBlocks).toBe(100);
    expect(cov.byNameBlocks).toBe(200);
  });

  it("identifies tipping chips strictly past half and handles odd/even epoch totals", () => {
    const [epoch] = selectEpochs({ columns: [fullEpochA], tip_height: 907199 });
    // Default top 2: 600 + 450 = 1050 > 1008 -> already past half by 42 blocks -> no tipping chips, confirmations "never".
    const defIds = new Set(defaultSelectedIds(epoch.operators));
    const evalDef = evaluateCoalition(epoch, defIds);
    expect(evalDef.chosenBlocks).toBe(1050);
    expect(evalDef.pastHalf).toBe(true);
    expect(evalDef.pastHalfBy).toBe(42);
    expect(evalDef.confirmations).toEqual({ kind: "never" });
    expect(evalDef.tippingIds.size).toBe(0);

    // Pick only Pool Alpha (600) + Pool Echo (150) = 750 -> needs 1009 - 750 = 259 blocks to tip strictly past half.
    // Unselected: Beta (450 >= 259 -> tips), Gamma (350 >= 259 -> tips), Delta (250 < 259 -> does NOT tip).
    const subset = new Set([epoch.operators[0].id, epoch.operators[4].id]);
    const evalSub = evaluateCoalition(epoch, subset);
    expect(evalSub.chosenBlocks).toBe(750);
    expect(evalSub.pastHalf).toBe(false);
    expect(evalSub.pastOneThird).toBe(true);
    expect(evalSub.blocksShortOfHalf).toBe(259);
    expect(evalSub.tippingIds.has(epoch.operators[1].id)).toBe(true);
    expect(evalSub.tippingIds.has(epoch.operators[2].id)).toBe(true);
    expect(evalSub.tippingIds.has(epoch.operators[3].id)).toBe(false);
    expect(evalSub.confirmations.kind).toBe("exact");

    // Odd total (2015): 1007 is 1 block short of >1/2 (1008), 1008 is past half by 1 block.
    const oddEpoch = {
      blocks: 2015,
      operators: [
        { ...epoch.operators[0], id: "op-a", blocks: 1007 },
        { ...epoch.operators[1], id: "op-b", blocks: 1 },
      ],
    };
    const oddShort = evaluateCoalition(oddEpoch, new Set(["op-a"]));
    expect(oddShort.pastHalf).toBe(false);
    expect(oddShort.blocksShortOfHalf).toBe(1);
    expect(oddShort.tippingIds.has("op-b")).toBe(true);

    const oddPast = evaluateCoalition(oddEpoch, new Set(["op-a", "op-b"]));
    expect(oddPast.pastHalf).toBe(true);
    expect(oddPast.pastHalfBy).toBe(1);
    expect(oddPast.confirmations).toEqual({ kind: "never" });

    // Exactly at half (1008 / 2016): flagged as exactlyAtHalf, 1 block short of >1/2, confirmations "never".
    const exactHalf = evaluateCoalition(
      {
        blocks: 2016,
        operators: [
          { ...epoch.operators[0], id: "op-a", blocks: 1008 },
          { ...epoch.operators[1], id: "op-b", blocks: 5 },
        ],
      },
      new Set(["op-a"]),
    );
    expect(exactHalf.exactlyAtHalf).toBe(true);
    expect(exactHalf.pastHalf).toBe(false);
    expect(exactHalf.blocksShortOfHalf).toBe(1);
    expect(exactHalf.confirmations).toEqual({ kind: "never" });
    expect(exactHalf.tippingIds.has("op-b")).toBe(true);
  });

  it("picks dark text on bright hex colours and light text on dark colours", () => {
    expect(contrastTextOnHex("#eab308")).toBe("#111111");
    expect(contrastTextOnHex("#3b82f6")).toBe("#ffffff");
    expect(contrastTextOnHex("#6366f1")).toBe("#ffffff");
  });
});

describe("Cooperate component render", () => {
  beforeEach(() => {
    mockUseTemplateProviders.mockReset();
  });

  it("renders loading, missing, and error states cleanly", () => {
    mockUseTemplateProviders.mockReturnValue({ data: null, loading: true, missing: false, error: null, retry: () => {} });
    expect(renderToStaticMarkup(React.createElement(Cooperate, { settings: {}, instanceKey: "c1", standalone: true })))
      .toContain("Loading template providers");

    mockUseTemplateProviders.mockReturnValue({ data: null, loading: false, missing: true, error: null, retry: () => {} });
    expect(renderToStaticMarkup(React.createElement(Cooperate, { settings: {}, instanceKey: "c2", standalone: true })))
      .toContain("No difficulty epoch with counted transaction sets is available yet");

    mockUseTemplateProviders.mockReturnValue({
      data: null,
      loading: false,
      missing: false,
      error: "Couldn't load the template providers",
      retry: () => {},
    });
    expect(renderToStaticMarkup(React.createElement(Cooperate, { settings: {}, instanceKey: "c3", standalone: true })))
      .toContain("Couldn&#x27;t load the template providers");
  });

  it("renders coalition bar, aria-live readouts, required caveat, tipping chips, and explicit coverage", () => {
    const col = makeColumn(
      905184,
      2016,
      [
        makeProducer({ name: "Pool Alpha", n: 480, op: 0, proven_n: 450 }),
        makeProducer({ name: "Pool Beta +1", n: 420, op: 1, proven_n: 400, pools: ["Pool Beta", "Pool Gamma"], payers: ["Pool Beta", "Pool Gamma"], pool_n: [300, 120] }),
        makeProducer({ name: "Pool Delta", n: 320, op: 2, proven_n: 300 }),
        makeProducer({ name: "Pool Echo", n: 90, op: 3, proven_n: 80 }),
        {
          name: "Miner-built",
          n: 56,
          colour: "#facc15",
          hatched: false,
          pools: ["Miner-built templates"],
          payers: [],
          feeds: [],
          kind: "miner",
          creators: [["Solo Miner", 56]],
          via: [["Pool Gateway", 56]],
        },
        {
          name: NOT_ON_FEEDS,
          n: 120,
          colour: "#2a2a28",
          hatched: false,
          pools: [NOT_ON_FEEDS],
          payers: [],
          feeds: [],
          kind: "other",
          creators: [],
          via: [["Pool Away", 120]],
        },
        {
          name: UNIDENTIFIED,
          n: 30,
          colour: "#2a2a28",
          hatched: false,
          pools: [UNIDENTIFIED],
          payers: [],
          feeds: [],
          kind: "other",
          creators: [],
          via: [],
        },
      ],
      { proven: 1230, tiebreak: 20, by_name: 60 },
    );

    const payload: TemplateProviders = {
      columns: [col],
      pies: [],
      legend: [],
      tip_height: 907199,
      from_height: 905184,
      heights_counted: 2016,
    };
    mockUseTemplateProviders.mockReturnValue({ data: payload, loading: false, missing: false, error: null, retry: () => {} });

    const html = renderToStaticMarkup(
      React.createElement(Cooperate, { settings: {}, instanceKey: "coop-test", standalone: true }),
    );

    // Accessible SVG + live readout region + operator toggle buttons
    expect(html).toContain('role="img"');
    expect(html).toContain("<desc");
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');

    // Default top 2: 480 + 420 = 900 / 2016 = 44.6%, 109 blocks short of half
    expect(html).toContain("44.6%");
    expect(html).toContain("109");
    expect(html).toContain("blocks short of half");

    // Required explicit caveat
    expect(html).toContain("assuming template builders also direct the hashrate");

    // Explicit coverage breakdown (miner-built + unplaced categories)
    expect(html).toContain("Miner-built:");
    expect(html).toContain("Unplaced:");
    expect(html).toContain("not on our feeds");
    expect(html).toContain("unidentified");

    // One-third and half reference labels
    expect(html).toContain("one third");
    expect(html).toContain("half");
  });

  it("constrains the epoch picker in Cooperate.module.css so narrow mobile viewports do not overflow VisualFrame", () => {
    const css = readFileSync(join(__dirname, "../Cooperate.module.css"), "utf8");
    const rule = (selector: string) => {
      const m = css.match(new RegExp(`\\.${selector}\\s*\\{([^}]*)\\}`));
      return m?.[1] ?? "";
    };
    for (const sel of ["epochGroup", "epochControls", "epochSelect"]) {
      expect(rule(sel), `.${sel} min-width`).toMatch(/min-width:\s*0\b/);
      expect(rule(sel), `.${sel} max-width`).toMatch(/max-width:\s*100%/);
    }
    expect(rule("stepBtn")).toMatch(/flex-shrink:\s*0\b/);
  });
});
