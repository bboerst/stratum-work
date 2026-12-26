import { describe, expect, it } from "vitest";
import { columnAtLayout, layoutProvidersChart } from "../redesign/ProvidersChart";

const overlaps = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

describe("layoutProvidersChart", () => {
  // 20 epochs, mostly "3", switching to a late-epoch "2–3" range on column 18
  const cols = Array.from({ length: 20 }, (_, i) => ({
    k: 3,
    kLabel: i >= 18 ? "2–3" : "3",
  }));

  it.each([320, 390, 480, 900])("keeps count labels (including late-epoch 2–3) clear of the hatch key and each other at w=%d", (w) => {
    const h = w < 480 ? 240 : 340;
    const layout = layoutProvidersChart(cols, w, h);

    // Both the initial "3" and the late-epoch "2–3" label are shown
    expect(layout.countLabels.map(l => l.label)).toEqual(["3", "2–3"]);
    expect(layout.breakMarkers).toEqual([]);
    expect(layout.breakKeyBox).toBeNull();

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

  it.each([320, 390, 480, 900])("places feed-loss break markers and the break key without colliding with labels or axis at w=%d", (w) => {
    const h = w < 480 ? 240 : 340;
    const withBreaks = Array.from({ length: 20 }, (_, i) => ({
      k: 3,
      kLabel: i >= 18 ? "2–3" : "3",
      feedLossBreak: i === 6 || i === 18,
    }));
    const layout = layoutProvidersChart(withBreaks, w, h);

    expect(layout.breakMarkers.map(b => b.i)).toEqual([6, 18]);
    expect(layout.breakKeyBox).not.toBeNull();
    expect(overlaps(layout.keyBox, layout.breakKeyBox!)).toBe(false);
    expect(layout.breakKeyBox!.x + layout.breakKeyBox!.w).toBeLessThanOrEqual(w);

    // Axis label boxes: "since 977,760" (~78px) at L, and "now" (~20px) at w
    const sinceBox = { x: layout.L, y: layout.axisY - 9, w: 78, h: 11 };
    const nowBox = { x: w - 20, y: layout.axisY - 9, w: 20, h: 11 };
    expect(overlaps(layout.keyBox, sinceBox)).toBe(false);
    expect(overlaps(layout.keyBox, nowBox)).toBe(false);
    expect(overlaps(layout.breakKeyBox!, sinceBox)).toBe(false);
    expect(overlaps(layout.breakKeyBox!, nowBox)).toBe(false);

    for (const b of layout.breakMarkers) {
      // Break line sits strictly centered inside the widened gap between col i-1 and col i
      const prevRight = layout.colX[b.i - 1] + layout.cw;
      const curLeft = layout.colX[b.i];
      expect(curLeft - prevRight).toBeGreaterThan(layout.gap);
      expect(b.x).toBeCloseTo((prevRight + curLeft) / 2, 5);
      // Never overlaps top count labels, bottom keys, or axis labels
      expect(overlaps(b.box, layout.keyBox)).toBe(false);
      expect(overlaps(b.box, layout.breakKeyBox!)).toBe(false);
      expect(overlaps(b.box, sinceBox)).toBe(false);
      expect(overlaps(b.box, nowBox)).toBe(false);
      for (const cl of layout.countLabels) {
        const labelBox = { x: cl.x, y: cl.y - 9, w: cl.w, h: 11 };
        expect(overlaps(b.box, labelBox)).toBe(false);
      }
    }

    // Last column fits within chart width
    const last = layout.colX.length - 1;
    expect(layout.colX[last] + layout.cw).toBeLessThanOrEqual(w + 1e-6);
  });

  it("maps pointer x across normal gaps and widened break gaps with columnAtLayout", () => {
    const withBreak = Array.from({ length: 6 }, (_, i) => ({
      k: 3,
      kLabel: "3",
      feedLossBreak: i === 3,
    }));
    const layout = layoutProvidersChart(withBreak, 600, 300);
    // Inside each bar
    for (let i = 0; i < withBreak.length; i++) {
      const mid = layout.colX[i] + layout.cw / 2;
      expect(columnAtLayout(mid, layout, false)).toBe(i);
      expect(columnAtLayout(mid, layout, true)).toBe(i);
    }
    // Inside the widened break gap between column 2 and column 3
    const brk = layout.breakMarkers[0];
    expect(columnAtLayout(brk.x, layout, false)).toBe(-1);
    expect(columnAtLayout(brk.x - 0.5, layout, true)).toBe(2);
    expect(columnAtLayout(brk.x + 0.5, layout, true)).toBe(3);
    // Outside chart bounds
    expect(columnAtLayout(0, layout, true)).toBe(-1);
    expect(columnAtLayout(650, layout, true)).toBe(-1);
  });
});
