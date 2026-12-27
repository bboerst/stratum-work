import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { providerChart } from "@/lib/homeProviders";
import { columnAt } from "@/lib/svgBands";
import { NOT_ON_FEEDS, type GroupColumn, type TemplateGroup } from "@/lib/templateProviders";
import ProvidersChart, { layoutProvidersChart } from "../redesign/ProvidersChart";

const overlaps = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function group(kind: TemplateGroup["kind"], name: string, n: number, o: Partial<TemplateGroup> = {}): TemplateGroup {
  return { name, n, colour: "#123456", hatched: false, pools: [name], payers: [name], feeds: [], kind, creators: [], via: [], ...o };
}

function mkCol(epoch: number, groups: TemplateGroup[], extra: Partial<GroupColumn> = {}): GroupColumn {
  const start = epoch * 2016;
  const label = start.toLocaleString("en-US");
  return {
    label,
    title: `blocks ${label}–${(start + 2015).toLocaleString("en-US")}`,
    tot: groups.reduce((s, x) => s + x.n, 0),
    groups,
    ...extra,
  };
}

describe("layoutProvidersChart", () => {
  // 20 epochs, mostly "3", switching to a late-epoch "2–3" range on column 18
  const cols = Array.from({ length: 20 }, (_, i) => ({
    k: 3,
    kLabel: i >= 18 ? "2–3" : "3",
  }));

  it.each([320, 390, 480, 900])("keeps count labels (including late-epoch 2–3) clear of the hatch key and axis labels at w=%d", (w) => {
    const h = w < 480 ? 240 : 340;
    const layout = layoutProvidersChart(cols, w, h);

    // Both the initial "3" and the late-epoch "2–3" label are shown
    expect(layout.countLabels.map(l => l.label)).toEqual(["3", "2–3"]);

    // Axis label boxes: "since 977,760" (~78px) at L, and "now" (~20px) at w
    const sinceBox = { x: layout.L, y: layout.axisY - 9, w: 78, h: 11 };
    const nowBox = { x: w - 20, y: layout.axisY - 9, w: 20, h: 11 };
    expect(overlaps(layout.keyBox, sinceBox)).toBe(false);
    expect(overlaps(layout.keyBox, nowBox)).toBe(false);
    expect(layout.keyBox.x).toBeGreaterThanOrEqual(layout.L);
    expect(layout.keyBox.x + layout.keyBox.w).toBeLessThanOrEqual(w);

    for (let i = 0; i < layout.countLabels.length; i++) {
      const cl = layout.countLabels[i];
      // Stays strictly inside [L, w]
      expect(cl.x).toBeGreaterThanOrEqual(layout.L);
      expect(cl.x + cl.w).toBeLessThanOrEqual(w);
      // Zero overlap with the "template not collected" hatch key
      const labelBox = { x: cl.x, y: cl.y - 9, w: cl.w, h: 11 };
      expect(overlaps(labelBox, layout.keyBox)).toBe(false);
      // Zero overlap with adjacent count labels
      if (i > 0) {
        const prev = layout.countLabels[i - 1];
        expect(prev.x + prev.w + 4).toBeLessThanOrEqual(cl.x);
      }
    }

    // On narrow widths (w < 480), the hatch key sits cleanly on its own row below the axis labels (never at the top)
    if (w < 480) {
      expect(layout.keyY).toBeGreaterThan(layout.axisY);
      expect(layout.keyBox.y).toBeGreaterThan(layout.top + layout.ch);
    } else {
      expect(layout.keyY).toBe(layout.axisY);
    }

    // Uniform gap spacing across all columns and fits within chart width
    for (let i = 1; i < layout.colX.length; i++) {
      expect(layout.colX[i] - (layout.colX[i - 1] + layout.cw)).toBeCloseTo(layout.gap, 6);
    }
    const last = layout.colX.length - 1;
    expect(layout.colX[last] + layout.cw).toBeLessThanOrEqual(w + 1e-6);
  });

  it("drops colliding count labels when every single column changes on a narrow viewport", () => {
    const busy = Array.from({ length: 20 }, (_, i) => ({
      k: (i % 3) + 1,
      kLabel: i % 2 === 0 ? "2–3" : "3",
    }));
    const layout = layoutProvidersChart(busy, 320, 240);
    expect(layout.countLabels.length).toBeGreaterThan(1);
    for (let i = 1; i < layout.countLabels.length; i++) {
      const prev = layout.countLabels[i - 1];
      const cur = layout.countLabels[i];
      expect(prev.x + prev.w + 4).toBeLessThanOrEqual(cur.x);
    }
    for (const cl of layout.countLabels) {
      expect(overlaps({ x: cl.x, y: cl.y - 9, w: cl.w, h: 11 }, layout.keyBox)).toBe(false);
    }
  });

  it("keeps uniform column spacing and simple columnAt hit-testing even when epochs have feed losses", () => {
    const withLosses = Array.from({ length: 6 }, (_, i) => ({
      k: 3,
      kLabel: "3",
      feedLossBreak: i === 3,
    }));
    const layout = layoutProvidersChart(withLosses, 600, 300);

    for (let i = 0; i < withLosses.length; i++) {
      expect(layout.colX[i]).toBeCloseTo(layout.L + i * (layout.cw + layout.gap), 6);
      const mid = layout.colX[i] + layout.cw / 2;
      expect(columnAt(mid, layout.L, layout.cw, layout.gap, withLosses.length, false)).toBe(i);
      expect(columnAt(mid, layout.L, layout.cw, layout.gap, withLosses.length, true)).toBe(i);
    }
    // Uniform gap between columns 2 and 3 (no widened break gap)
    const gapCenter = layout.colX[2] + layout.cw + layout.gap / 2;
    expect(layout.colX[3] - (layout.colX[2] + layout.cw)).toBeCloseTo(layout.gap, 6);
    expect(columnAt(gapCenter, layout.L, layout.cw, layout.gap, withLosses.length, false)).toBe(-1);
    expect(columnAt(gapCenter - 0.25, layout.L, layout.cw, layout.gap, withLosses.length, true)).toBe(2);
    expect(columnAt(gapCenter + 0.25, layout.L, layout.cw, layout.gap, withLosses.length, true)).toBe(3);
  });

  it("renders softened SVG hatch pattern without vertical dashed break lines or 'feed lost' key", () => {
    const e0 = mkCol(484, [group("producer", "PoolAlpha", 650), group("producer", "PoolBeta", 350)]);
    const e1 = mkCol(485, [
      group("producer", "PoolBeta", 350),
      group("other", NOT_ON_FEEDS, 650, { pools: [NOT_ON_FEEDS], payers: [], via: [["PoolAlpha", 650]] }),
    ], { uncollected_since: { PoolAlpha: 484 * 2016 + 1900 } });
    const chart = providerChart([e0, e1]);
    expect(chart.columns[1].feedLossBreak).toBe(true);
    expect(chart.columns[1].feedLosses).toHaveLength(1);

    const html = renderToStaticMarkup(React.createElement(ProvidersChart, { chart, w: 600, h: 300 }));
    expect(html).toContain("template not collected");
    expect(html).not.toContain("feed lost");
    expect(html).not.toContain("feedBreak");
    // Only the horizontal 50% line is drawn (no vertical break lines)
    expect(html.match(/<line\b/g)?.length).toBe(1);
    // Softened diagonal hatch pattern (5x5 tile, gentle opacity)
    expect(html).toContain('width="5" height="5"');
    expect(html).toContain('opacity="0.82"');
    expect(html).toContain('opacity="0.30"');
  });
});
