import { describe, expect, it } from "vitest";
import { computeTipPosition, svgTipAttrs, tipAttrs, tipTransition, type TipRect, type TipState } from "../touchTooltip";

const rect = (left: number, top: number, width: number, height: number): TipRect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

describe("computeTipPosition", () => {
  it("places above the trigger when there is room so a finger on touch does not cover it", () => {
    const pos = computeTipPosition(
      rect(140, 260, 80, 20),
      { width: 200, height: 48 },
      { width: 390, height: 844 },
    );
    expect(pos.side).toBe("top");
    expect(pos.top).toBe(260 - 8 - 48);
    expect(pos.left).toBe(80);
  });

  it("flips below the trigger when near the top of the viewport (e.g. TopBar)", () => {
    const pos = computeTipPosition(
      rect(180, 12, 22, 22),
      { width: 220, height: 40 },
      { width: 390, height: 844 },
    );
    expect(pos.side).toBe("bottom");
    expect(pos.top).toBe(12 + 22 + 8);
  });

  it("clamps horizontally within 12 px padding on narrow 360 px phones at both edges", () => {
    const vp = { width: 360, height: 740 };
    const tip = { width: 300, height: 60 };

    const leftEdge = computeTipPosition(rect(4, 200, 40, 20), tip, vp);
    expect(leftEdge.left).toBe(12);
    expect(leftEdge.left + tip.width).toBeLessThanOrEqual(vp.width - 12);

    const rightEdge = computeTipPosition(rect(310, 200, 44, 20), tip, vp);
    expect(rightEdge.left).toBe(360 - 300 - 12);
    expect(rightEdge.left + tip.width).toBeLessThanOrEqual(vp.width - 12);
  });

  it("clamps vertically inside the viewport when neither side has full room", () => {
    const vp = { width: 360, height: 200 };
    const tip = { width: 240, height: 140 };
    const pos = computeTipPosition(rect(100, 90, 60, 20), tip, vp);
    expect(pos.top).toBeGreaterThanOrEqual(12);
    expect(pos.top + tip.height).toBeLessThanOrEqual(vp.height - 12);
  });
});

describe("tipTransition", () => {
  const a = { id: "a" };
  const b = { id: "b" };

  it("opens on desktop mouse hover, swaps cleanly to adjacent targets, and closes on leave", () => {
    const opened = tipTransition(null, { type: "hover_enter", target: a, text: "hello" });
    expect(opened).toEqual({ target: a, text: "hello", pinned: false });
    const swapped = tipTransition(opened, { type: "hover_enter", target: b, text: "next" });
    expect(swapped).toEqual({ target: b, text: "next", pinned: false });
    expect(tipTransition(swapped, { type: "hover_leave", target: a })).toBe(swapped);
    expect(tipTransition(swapped, { type: "hover_leave", target: b })).toBeNull();
  });

  it("opens on keyboard focus and closes on blur or Escape", () => {
    const focused = tipTransition(null, { type: "focus", target: a, text: "keyboard help" });
    expect(focused).toEqual({ target: a, text: "keyboard help", pinned: false });
    expect(tipTransition(focused, { type: "blur", target: a })).toBeNull();
    expect(tipTransition(focused, { type: "escape" })).toBeNull();
  });

  it("toggles pinned open and closed on touch tap and switches cleanly between targets", () => {
    const first = tipTransition(null, { type: "tap", target: a, text: "tip A" });
    expect(first).toEqual({ target: a, text: "tip A", pinned: true });

    // Incidental hover_leave, blur, or hovering another element does not dismiss a pinned touch tip.
    expect(tipTransition(first, { type: "hover_leave", target: a })).toBe(first);
    expect(tipTransition(first, { type: "blur", target: a })).toBe(first);
    expect(tipTransition(first, { type: "hover_enter", target: b, text: "tip B" })).toBe(first);

    // Tapping another trigger switches the pinned tip to it.
    const switched = tipTransition(first, { type: "tap", target: b, text: "tip B" });
    expect(switched).toEqual({ target: b, text: "tip B", pinned: true });

    // Tapping the same trigger again dismisses it.
    expect(tipTransition(switched, { type: "tap", target: b, text: "tip B" })).toBeNull();
  });

  it("dismisses pinned tips on outside tap, Escape, or scroll", () => {
    const pinned: TipState<typeof a> = { target: a, text: "tip A", pinned: true };
    expect(tipTransition(pinned, { type: "outside" })).toBeNull();
    expect(tipTransition(pinned, { type: "escape" })).toBeNull();
    expect(tipTransition(pinned, { type: "scroll" })).toBeNull();
  });

  it("ignores empty tooltip text", () => {
    expect(tipTransition(null, { type: "hover_enter", target: a, text: "" })).toBeNull();
    expect(tipTransition(null, { type: "focus", target: a, text: "" })).toBeNull();
    expect(tipTransition(null, { type: "tap", target: a, text: "" })).toBeNull();
  });
});

describe("attribute helpers", () => {
  it("tipAttrs defaults to non-focusable (no tabIndex bloat) and opts into tabIndex={0} when requested", () => {
    expect(tipAttrs(undefined)).toEqual({});
    expect(tipAttrs(null)).toEqual({});
    expect(tipAttrs("")).toEqual({});
    expect(tipAttrs("Explanation")).toEqual({ "data-tip": "Explanation" });
    expect(tipAttrs("Explanation", { focusable: true })).toEqual({ "data-tip": "Explanation", tabIndex: 0 });
  });

  it("svgTipAttrs preserves SVG accessible name alongside data-tip", () => {
    expect(svgTipAttrs(undefined)).toEqual({});
    expect(svgTipAttrs("12 ms")).toEqual({
      "data-tip": "12 ms",
      "aria-label": "12 ms",
      role: "graphics-symbol",
      style: { cursor: "help" },
    });
  });
});
