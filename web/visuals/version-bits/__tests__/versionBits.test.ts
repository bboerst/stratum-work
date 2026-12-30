/**
 * Unit tests for /v/version-bits: synthetic pool data only (public repository).
 * Covers selectors (sorting, minBlocks rollup without silent drops, epoch selection, pool trend gaps, tooltips)
 * and SSR rendering across loading, error, empty, and populated states.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EPOCH_BLOCKS,
  UNKNOWN_POOL,
  type PoolEpochCounts,
  type VersionBitsEpoch,
  type VersionBitsResponse,
} from "@/lib/versionBits";
import type { VersionBitsView } from "../../framework/data";
import {
  buildEpochPoolRows,
  buildEpochTrend,
  classSegmentTooltip,
  defaultVersionBitsEpoch,
  epochBarTooltip,
  poolRowTooltip,
  sliceEpochs,
  trendTickIndices,
} from "../selectors";

const mockUseVersionBits = vi.fn<() => VersionBitsView>();

vi.mock("../../framework/data", () => ({
  useVersionBits: () => mockUseVersionBits(),
}));

import VersionBits from "../VersionBits";

const T0 = Date.UTC(2026, 10, 1, 0, 0, 0);

function makePool(
  pool: string,
  counts: { boundary: number; top4: number; single_low: number; other: number },
  missing_version = 0,
): PoolEpochCounts {
  return {
    pool,
    blocks: counts.boundary + counts.top4 + counts.single_low + counts.other + missing_version,
    missing_version,
    counts,
  };
}

function makeEpoch(epoch: number, pools: PoolEpochCounts[], complete?: boolean): VersionBitsEpoch {
  const counts = { boundary: 0, top4: 0, single_low: 0, other: 0 };
  let blocks = 0;
  let missing_version = 0;
  for (const p of pools) {
    blocks += p.blocks;
    missing_version += p.missing_version;
    counts.boundary += p.counts.boundary;
    counts.top4 += p.counts.top4;
    counts.single_low += p.counts.single_low;
    counts.other += p.counts.other;
  }
  const first_height = epoch * EPOCH_BLOCKS;
  return {
    epoch,
    first_height,
    last_height: first_height + EPOCH_BLOCKS - 1,
    min_height: first_height,
    max_height: first_height + Math.max(0, blocks - 1),
    first_time_ms: T0 + (epoch - 480) * 14 * 86_400_000,
    last_time_ms: T0 + (epoch - 479) * 14 * 86_400_000,
    blocks,
    complete: complete ?? blocks === EPOCH_BLOCKS,
    missing_version,
    counts,
    pools,
  };
}

function makeResponse(epochs: VersionBitsEpoch[]): VersionBitsResponse {
  const counts = { boundary: 0, top4: 0, single_low: 0, other: 0 };
  let total_blocks = 0;
  let missing_version = 0;
  let unidentified_blocks = 0;
  for (const ep of epochs) {
    total_blocks += ep.blocks;
    missing_version += ep.missing_version;
    counts.boundary += ep.counts.boundary;
    counts.top4 += ep.counts.top4;
    counts.single_low += ep.counts.single_low;
    counts.other += ep.counts.other;
    for (const p of ep.pools) {
      if (p.pool === UNKNOWN_POOL) unidentified_blocks += p.blocks;
    }
  }
  return {
    range: "all",
    tip_height: epochs.length ? epochs[epochs.length - 1].max_height : 0,
    from_height: epochs.length ? epochs[0].min_height : 0,
    to_height: epochs.length ? epochs[epochs.length - 1].max_height : 0,
    total_blocks,
    missing_version,
    unidentified_blocks,
    counts,
    epochs,
    generated_at: T0,
  };
}

describe("version-bits selectors", () => {
  it("rolls pools below minBlocks into an explicit 'Smaller pools' row so zero blocks are dropped", () => {
    const ep = makeEpoch(485, [
      makePool("Pool Alpha", { boundary: 100, top4: 50, single_low: 50, other: 800 }), // 1000 blocks, 20% special
      makePool("Pool Beta", { boundary: 150, top4: 150, single_low: 0, other: 700 }), // 1000 blocks, 30% special
      makePool("Pool Tiny 1", { boundary: 4, top4: 2, single_low: 0, other: 4 }), // 10 blocks
      makePool(UNKNOWN_POOL, { boundary: 1, top4: 0, single_low: 1, other: 4 }), // 6 blocks
    ]);

    const { rows, allBlocks, unidentifiedBlocks } = buildEpochPoolRows(ep, "special", 20);
    expect(rows.map((r) => r.label)).toEqual(["Pool Beta", "Pool Alpha", "Smaller pools (<20)"]);
    expect(rows[2].isRollup).toBe(true);
    expect(rows[2].blocks).toBe(16);
    expect(rows[2].rolledPools).toEqual([
      { pool: "Pool Tiny 1", blocks: 10 },
      { pool: UNKNOWN_POOL, blocks: 6 },
    ]);
    expect(rows.reduce((sum, r) => sum + r.blocks, 0)).toBe(allBlocks.blocks);
    expect(unidentifiedBlocks).toBe(6);

    // Sorting by individual class orders correctly
    expect(buildEpochPoolRows(ep, "single_low", 20).rows.slice(0, 2).map((r) => r.label)).toEqual([
      "Pool Alpha",
      "Pool Beta",
    ]);

    // Rollup hover lists included pool names
    const rollupTip = poolRowTooltip(rows[2], ep);
    expect(rollupTip).toContain("Pool Tiny 1 (10)");
    expect(rollupTip).toContain(`${UNKNOWN_POOL} (6)`);
  });

  it("selects newest epoch once it has >= 144 blocks, else latest full epoch before it", () => {
    const full = makeEpoch(485, [makePool("Pool A", { boundary: 500, top4: 500, single_low: 16, other: 1000 })], true);
    const tinyNew = makeEpoch(486, [makePool("Pool A", { boundary: 10, top4: 10, single_low: 5, other: 25 })], false);
    const grownNew = makeEpoch(486, [makePool("Pool A", { boundary: 50, top4: 50, single_low: 10, other: 90 })], false);

    expect(defaultVersionBitsEpoch([full, tinyNew])?.epoch).toBe(485);
    expect(defaultVersionBitsEpoch([full, grownNew])?.epoch).toBe(486);
    expect(defaultVersionBitsEpoch([])).toBeNull();
  });

  it("marks zero-block epochs as explicit gaps when tracking a single pool across epochs", () => {
    const ep1 = makeEpoch(484, [makePool("Pool A", { boundary: 20, top4: 10, single_low: 5, other: 65 })]);
    const ep2 = makeEpoch(485, [makePool("Pool B", { boundary: 30, top4: 10, single_low: 0, other: 60 })]);
    const ep3 = makeEpoch(486, [makePool("Pool A", { boundary: 10, top4: 20, single_low: 5, other: 65 })]);

    const trend = buildEpochTrend([ep1, ep2, ep3], "Pool A");
    expect(trend.map((t) => t.gap)).toEqual([false, true, false]);
    expect(trend[1].blocks).toBe(0);
    expect(epochBarTooltip(trend[1], "Pool A")).toContain("0 blocks mined in this epoch (gap)");
  });

  it("slices ranges, computes non-overlapping tick indices, and formats hover caveats", () => {
    const epochs = Array.from({ length: 10 }, (_, i) =>
      makeEpoch(475 + i, [makePool("Pool A", { boundary: 10, top4: 10, single_low: 5, other: 75 })]),
    );
    expect(sliceEpochs(epochs, "6e")).toHaveLength(6);
    expect(sliceEpochs(epochs, "all")).toHaveLength(10);
    expect(trendTickIndices(26, 4)[0]).toBe(0);
    expect(trendTickIndices(26, 4).at(-1)).toBe(25);

    const { rows } = buildEpochPoolRows(epochs[0], "special", 1);
    const segTip = classSegmentTooltip(rows[0], "boundary", epochs[0]);
    expect(segTip).toContain("0x0000, 0x0007, 0xfff8, 0xffff");
    expect(segTip).toContain("does not identify hardware or firmware");
  });
});

describe("VersionBits SSR rendering", () => {
  const defaultSettings = { range: "26e" as const, sort: "special" as const, minBlocks: "20" as const };

  beforeEach(() => {
    mockUseVersionBits.mockReset();
  });

  it("renders loading, error, and empty states cleanly", () => {
    mockUseVersionBits.mockReturnValue({ data: null, loading: true, missing: false, error: null, retry: vi.fn() });
    expect(renderToStaticMarkup(React.createElement(VersionBits, { settings: defaultSettings, instanceKey: "vb1", standalone: true }))).toContain(
      "Loading block header version classes",
    );

    mockUseVersionBits.mockReturnValue({ data: null, loading: false, missing: false, error: "HTTP 503", retry: vi.fn() });
    const errHtml = renderToStaticMarkup(React.createElement(VersionBits, { settings: defaultSettings, instanceKey: "vb2", standalone: true }));
    expect(errHtml).toContain("HTTP 503");
    expect(errHtml).toContain("Retry");

    mockUseVersionBits.mockReturnValue({ data: null, loading: false, missing: true, error: null, retry: vi.fn() });
    expect(renderToStaticMarkup(React.createElement(VersionBits, { settings: defaultSettings, instanceKey: "vb3", standalone: true }))).toContain(
      "No stored active-chain blocks are available yet",
    );
  });

  it("renders populated per-pool and per-epoch SVGs with role=img, desc, and non-hardware caveat", () => {
    const ep = makeEpoch(
      486,
      [
        makePool("Pool Alpha", { boundary: 120, top4: 80, single_low: 40, other: 760 }),
        makePool("Pool Beta", { boundary: 20, top4: 220, single_low: 10, other: 750 }),
        makePool(UNKNOWN_POOL, { boundary: 2, top4: 1, single_low: 0, other: 13 }),
      ],
      true,
    );
    mockUseVersionBits.mockReturnValue({
      data: makeResponse([ep]),
      loading: false,
      missing: false,
      error: null,
      retry: vi.fn(),
    });

    const html = renderToStaticMarkup(
      React.createElement(VersionBits, { settings: defaultSettings, instanceKey: "vb4", standalone: true }),
    );
    expect(html).toContain('role="img"');
    expect(html).toContain("<desc");
    expect(html).toContain("Pool Alpha");
    expect(html).toContain("Pool Beta");
    expect(html).toContain("All blocks");
    expect(html).toContain("Shows version-bit patterns only — not hardware or firmware.");
    expect(html).toContain("Unidentified pool:");
  });
});
