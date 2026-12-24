import { describe, expect, it } from "vitest";
import { layoutProvidersChart } from "../redesign/ProvidersChart";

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
});
