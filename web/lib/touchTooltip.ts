// Shared touch-accessible tooltip logic (#349): pure positioning math, interaction state machine, and attribute
// helpers used by components/TouchTooltip.tsx. Kept framework-free so every edge case (phone viewports, mouse hover,
// touch tap-to-toggle, keyboard focus, outside dismiss, Escape) can be unit-tested directly.

export const TIP_ID = "sw-touch-tooltip";

export interface TipRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface TipSize {
  width: number;
  height: number;
}

export interface TipPosition {
  left: number;
  top: number;
  side: "top" | "bottom";
}

/**
 * Place a floating tooltip in fixed viewport coordinates so it never clips off-screen, even at phone widths
 * (360–390 px). Prefers above the trigger (so a finger tapping on touch doesn't cover it), flipping below when near
 * the top edge, and clamping inside `padding` on all four sides.
 */
export function computeTipPosition(
  anchor: TipRect,
  tip: TipSize,
  viewport: TipSize,
  options: { padding?: number; offset?: number } = {},
): TipPosition {
  const padding = options.padding ?? 12;
  const offset = options.offset ?? 8;

  const maxLeft = Math.max(padding, viewport.width - tip.width - padding);
  const centered = anchor.left + anchor.width / 2 - tip.width / 2;
  const left = Math.round(Math.max(padding, Math.min(centered, maxLeft)));

  const aboveTop = anchor.top - offset - tip.height;
  const belowTop = anchor.bottom + offset;
  const spaceAbove = anchor.top - padding - offset;
  const spaceBelow = viewport.height - anchor.bottom - padding - offset;

  let side: "top" | "bottom";
  let rawTop: number;
  if (aboveTop >= padding) {
    side = "top";
    rawTop = aboveTop;
  } else if (belowTop + tip.height <= viewport.height - padding) {
    side = "bottom";
    rawTop = belowTop;
  } else if (spaceAbove >= spaceBelow) {
    side = "top";
    rawTop = aboveTop;
  } else {
    side = "bottom";
    rawTop = belowTop;
  }

  const maxTop = Math.max(padding, viewport.height - tip.height - padding);
  const top = Math.round(Math.max(padding, Math.min(rawTop, maxTop)));
  return { left, top, side };
}

export interface TipState<T = Element> {
  target: T;
  text: string;
  pinned: boolean;
}

export type TipEvent<T = Element> =
  | { type: "hover_enter"; target: T; text: string }
  | { type: "hover_leave"; target?: T }
  | { type: "focus"; target: T; text: string }
  | { type: "blur"; target: T }
  | { type: "tap"; target: T; text: string }
  | { type: "outside" }
  | { type: "escape" }
  | { type: "scroll" };

/** Pure state transitions for the shared tooltip host. */
export function tipTransition<T>(state: TipState<T> | null, event: TipEvent<T>): TipState<T> | null {
  switch (event.type) {
    case "hover_enter":
      if (!event.text) return state;
      if (state?.pinned && state.target !== event.target) return state;
      return { target: event.target, text: event.text, pinned: state?.pinned ?? false };
    case "hover_leave":
      if (!state || state.pinned) return state;
      if (event.target !== undefined && state.target !== event.target) return state;
      return null;
    case "focus":
      if (!event.text) return state;
      return { target: event.target, text: event.text, pinned: false };
    case "blur":
      if (!state || state.pinned || state.target !== event.target) return state;
      return null;
    case "tap":
      if (!event.text) return null;
      if (state && state.target === event.target && state.pinned) return null;
      return { target: event.target, text: event.text, pinned: true };
    case "outside":
    case "escape":
    case "scroll":
      return null;
  }
}

export interface TipAttrs {
  "data-tip"?: string;
  tabIndex?: number;
}

/**
 * Attribute helper for existing elements (table cells, chips, blocks) where wrapping in an extra DOM node would add
 * DOM weight in high-frequency live tables. Zero hooks, zero extra DOM nodes. Defaults to `focusable = false` so
 * dense streaming tables don't introduce hundreds of keyboard tab stops; explicit interactive triggers use `<InfoTip>`.
 */
export function tipAttrs(text: string | undefined | null, opts?: { focusable?: boolean }): TipAttrs {
  if (!text) return {};
  return opts?.focusable === true ? { "data-tip": text, tabIndex: 0 } : { "data-tip": text };
}

export interface SvgTipAttrs {
  "data-tip"?: string;
  "aria-label"?: string;
  role?: "graphics-symbol";
  style?: { cursor: "help" };
}

/**
 * Attribute helper for SVG shapes/groups/text so hover and touch tap both open the shared tooltip while preserving
 * the accessible name that SVG `<title>` previously provided.
 */
export function svgTipAttrs(text: string | undefined | null): SvgTipAttrs {
  if (!text) return {};
  return {
    "data-tip": text,
    "aria-label": text,
    role: "graphics-symbol",
    style: { cursor: "help" },
  };
}
