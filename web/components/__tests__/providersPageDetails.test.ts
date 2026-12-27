import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EpochCard, epochBandColours, rowFill, uncollectedRowTip } from "@/components/redesign/ProvidersPage";
import { bandFill } from "@/components/redesign/ProvidersChart";
import { poolColour } from "@/lib/poolPalette";
import { GREY, OTHER_COLOUR, PALETTE, NOT_ON_FEEDS, type TemplateGroup } from "@/lib/templateProviders";
import { epochDetail, type EpochColumn } from "@/lib/providersPage";

const FIRST = 979_776;

const producer = (name: string, n: number, o: Partial<TemplateGroup> = {}): TemplateGroup => ({
  name,
  n,
  colour: GREY,
  hatched: false,
  pools: [name],
  payers: [name],
  feeds: [`feed-${name.toLowerCase()}`],
  kind: "producer",
  creators: [],
  via: [],
  ...o,
});

const mkEpoch = (groups: TemplateGroup[], o: Partial<EpochColumn> = {}): EpochColumn => ({
  first: FIRST,
  last: FIRST + 2015,
  complete: true,
  blocks: groups.reduce((s, g) => s + g.n, 0),
  title: `blocks ${FIRST.toLocaleString("en-US")}–${(FIRST + 2015).toLocaleString("en-US")}, 2026-12-01 to 2026-12-14`,
  groups,
  ...o,
});

describe("ProvidersPage epoch details for uncollected pools", () => {
  it("builds bandColours from chart bands plus any uncollected pool >= 5% of the epoch", () => {
    const col = mkEpoch([
      producer("PoolBeta", 600, { colour: PALETTE[1] }),
      {
        name: NOT_ON_FEEDS,
        n: 400,
        colour: OTHER_COLOUR,
        hatched: false,
        pools: [NOT_ON_FEEDS],
        payers: [],
        feeds: [],
        kind: "other",
        creators: [],
        via: [
          ["PoolAlpha", 320],     // in chart bands (32%)
          ["PoolNewMajor", 60],   // NOT in chart bands, 6% (>= 5%) -> promoted
          ["PoolSmall", 20],      // NOT in chart bands, 2% (< 5%) -> stays in "not on our feeds"
        ],
      },
    ]);
    const bands = new Set(["PoolAlpha", "PoolBeta"]);
    const colours = epochBandColours(col, bands);

    expect(colours.get("PoolAlpha")).toBe(poolColour("PoolAlpha"));
    expect(colours.get("PoolBeta")).toBe(poolColour("PoolBeta"));
    expect(colours.get("PoolNewMajor")).toBe(poolColour("PoolNewMajor"));
    expect(colours.has("PoolSmall")).toBe(false);

    const detail = epochDetail(col, colours);
    expect(detail.rows.map(r => [r.kind, r.name, r.blocks, r.share])).toEqual([
      ["producer", "PoolBeta", 600, "60.0%"],
      ["uncollected", "PoolAlpha", 320, "32.0%"],
      ["uncollected", "PoolNewMajor", 60, "6.0%"],
      ["other", NOT_ON_FEEDS, 20, "2.0%"],
    ]);
    expect(rowFill(detail.rows[1], bands)).toBe(bandFill("provider", "PoolAlpha"));
    expect(rowFill(detail.rows[2], bands)).toBe(bandFill("provider", "PoolNewMajor"));
  });

  it("renders uncollected major pools in true share order with hatched swatch & bar, calm muted copy, and since block H", () => {
    const col = mkEpoch([
      producer("PoolBeta", 620, { colour: PALETTE[1] }),
      producer("PoolGamma", 580, { colour: PALETTE[2] }),
      {
        name: NOT_ON_FEEDS,
        n: 800,
        colour: OTHER_COLOUR,
        hatched: false,
        pools: [NOT_ON_FEEDS],
        payers: [],
        feeds: [],
        kind: "other",
        creators: [],
        via: [
          ["PoolAlpha", 642],    // 32.1% -> rank #1 (with uncollected_since)
          ["PoolDelta", 120],    // 6.0%, not in chart bands -> promoted via >=5% rule (no uncollected_since)
          ["PoolTiny", 38],      // 1.9% -> remains in generic "not on our feeds" at the bottom
        ],
      },
    ], {
      uncollected_since: { PoolAlpha: 981_089, PoolDelta: Number.NaN },
    });

    const html = renderToStaticMarkup(
      React.createElement(EpochCard, {
        col,
        prev: undefined,
        next: undefined,
        bands: new Set(["PoolAlpha", "PoolBeta", "PoolGamma"]),
        onPick: () => {},
      }),
    );

    // No yellow-bordered feedLossNote banner above the table
    expect(html).not.toContain("feedLossNote");
    expect(html).not.toContain("collection gap");

    // Extract tbody rows in rendered order
    const tbody = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
    const rows = [...tbody.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(m => m[1]);
    expect(rows).toHaveLength(5);

    // Rank #1: PoolAlpha (32.1%), hatched swatch & bar, muted "not on our feeds · since block 981,089", pays PoolAlpha
    expect(rows[0]).toContain("PoolAlpha");
    expect(rows[0]).toContain("32.1%");
    expect(rows[0]).toContain("642 blocks");
    expect(rows[0]).toContain("not on our feeds · since block 981,089");
    expect(rows[0]).toContain(uncollectedRowTip(981_089));
    // Both swatch <i> and share bar <span> carry the hatch class and background-color (not shorthand background)
    expect(rows[0]).toMatch(/<i class="[^"]*hatch[^"]*" style="background-color:/);
    expect(rows[0]).toMatch(/<span class="[^"]*bar[^"]*hatch[^"]*" style="width:60px;background-color:/);
    // 4 cells (preserving desktop & 2-column mobile grid)
    expect(rows[0].match(/<td\b/g)?.length).toBe(4);

    // Rank #2: PoolBeta (31.0%, collected producer -> solid swatch & bar, not hatched)
    expect(rows[1]).toContain("PoolBeta");
    expect(rows[1]).toContain("31.0%");
    expect(rows[1]).not.toContain("hatch");

    // Rank #3: PoolGamma (29.0%, collected producer)
    expect(rows[2]).toContain("PoolGamma");
    expect(rows[2]).toContain("29.0%");

    // Rank #4: PoolDelta (6.0%, uncollected via >=5% rule, non-finite since ignored -> no "since block")
    expect(rows[3]).toContain("PoolDelta");
    expect(rows[3]).toContain("6.0%");
    expect(rows[3]).toContain("not on our feeds");
    expect(rows[3]).not.toContain("since block");
    expect(rows[3]).toContain(uncollectedRowTip(null));
    expect(rows[3].match(/<td\b/g)?.length).toBe(4);

    // Rank #5: residual "not on our feeds" with PoolTiny
    expect(rows[4]).toContain(NOT_ON_FEEDS);
    expect(rows[4]).toContain("1.9%");
    expect(rows[4]).toContain("PoolTiny 38");
  });

  it("handles empty epochs and zero-block columns cleanly", () => {
    const empty = mkEpoch([], { blocks: 0 });
    expect(epochBandColours(empty, new Set(["PoolAlpha"])).get("PoolAlpha")).toBe(poolColour("PoolAlpha"));
    const html = renderToStaticMarkup(
      React.createElement(EpochCard, {
        col: empty,
        prev: undefined,
        next: undefined,
        bands: new Set<string>(),
        onPick: () => {},
      }),
    );
    expect(html).toContain("<tbody></tbody>");
  });
});
