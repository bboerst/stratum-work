"use client";

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computeTipPosition, TIP_ID, tipTransition, type TipState } from "@/lib/touchTooltip";

// Shared touch-accessible tooltip host and inline trigger (#349):
// - One portal-rendered floating tooltip at the app root (RootLayout), zero per-cell state or React context
//   subscriptions so high-frequency streaming tables (Home PoolTable, /table) pay zero per-row overhead.
// - Desktop mouse: hover opens after a calm delay, swaps immediately between adjacent targets, closes after grace.
// - Keyboard: focus opens (with grace against browser scroll-into-view); Escape or blur dismisses.
// - Touch: tapping any [data-tip] or <InfoTip> toggles it open; tapping outside, tapping again, Escape, or scrolling
//   dismisses it cleanly. Never clips off-screen at 360–390 px phone widths.

export const HOVER_OPEN_MS = 160;
export const HOVER_CLOSE_MS = 90;
export const FOCUS_SCROLL_GRACE_MS = 150;
const INTERACTIVE_SELECTOR = "a[href], button, input, select, textarea, summary";

function stopClick(e: React.MouseEvent) {
  e.stopPropagation();
}

/** Find the nearest [data-tip] element for an event target, skipping if an inner interactive control was hit. */
export function findTipTarget(raw: EventTarget | null): Element | null {
  if (!raw || typeof (raw as Element).closest !== "function") return null;
  const el = raw as Element;
  const tipEl = el.closest("[data-tip]");
  if (!tipEl) return null;
  const text = tipEl.getAttribute("data-tip");
  if (!text) return null;
  const inner = el.closest(INTERACTIVE_SELECTOR);
  if (inner && inner !== tipEl && tipEl.contains(inner)) return null;
  return tipEl;
}

export interface InfoTipProps {
  /** Explanation text. When empty/undefined, renders children plainly (or nothing if iconOnly). */
  text?: string | null;
  children?: React.ReactNode;
  className?: string;
  /** Render a compact ⓘ button beside an already-interactive header or control (never nests buttons). */
  iconOnly?: boolean;
  /** Accessible label when iconOnly is true (e.g. "About Merge Mining"). */
  label?: string;
  /** Use "span" only when already inside an interactive control (<button>, <a>, <label>) where <button> is invalid HTML. */
  as?: "button" | "span";
  /** Dotted underline cue (default true for text triggers, false when the trigger already has a badge/dot shape). */
  underline?: boolean;
}

/** Semantic inline trigger for informational tooltips; touch-tappable, keyboard-focusable, mouse-hoverable. */
export function InfoTip({
  text,
  children,
  className = "",
  iconOnly = false,
  label,
  as = "button",
  underline = true,
}: InfoTipProps) {
  if (!text) return iconOnly ? null : <>{children}</>;
  if (iconOnly) {
    return (
      <button
        type="button"
        data-tip={text}
        data-tip-trigger=""
        aria-label={label ?? "More information"}
        onClick={stopClick}
        className={`sw-tip-icon ${className}`.trim()}
      >
        i
      </button>
    );
  }
  if (as === "span") {
    return (
      <span
        data-tip={text}
        className={`${underline ? "sw-tip-span" : "sw-tip-span-plain"} ${className}`.trim()}
      >
        {children}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-tip={text}
      data-tip-trigger=""
      onClick={stopClick}
      className={`${underline ? "sw-tip-trigger" : "sw-tip-trigger-plain"} ${className}`.trim()}
    >
      {children}
    </button>
  );
}

export interface TooltipEventSource {
  addEventListener: (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: EventListener, options?: boolean | EventListenerOptions) => void;
}

export interface AttachTooltipOptions {
  doc: TooltipEventSource;
  win: TooltipEventSource;
  getPopoverEl: () => Element | null;
  onChange: (next: TipState<Element> | null) => void;
  now?: () => number;
  hoverOpenMs?: number;
  hoverCloseMs?: number;
  focusScrollGraceMs?: number;
}

/**
 * Attach delegated tooltip listeners to `doc`/`win`. Extracted from `TouchTooltipHost` so unit tests can exercise
 * real event sequences (touch tap, desktop hover & adjacent target swap, keyboard focus/scroll race, Escape).
 */
export function attachTooltipListeners({
  doc,
  win,
  getPopoverEl,
  onChange,
  now = () => Date.now(),
  hoverOpenMs = HOVER_OPEN_MS,
  hoverCloseMs = HOVER_CLOSE_MS,
  focusScrollGraceMs = FOCUS_SCROLL_GRACE_MS,
}: AttachTooltipOptions): () => void {
  let current: TipState<Element> | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPointerType = "mouse";
  let lastFocusInAt = -Infinity;

  const clearTimers = () => {
    if (openTimer) { clearTimeout(openTimer); openTimer = null; }
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
  };

  const apply = (next: TipState<Element> | null) => {
    if (next === current) return;
    current = next;
    onChange(next);
  };

  const onPointerDown = (raw: Event) => {
    const e = raw as PointerEvent;
    lastPointerType = e.pointerType || "mouse";
    if (!current) return;
    const pop = getPopoverEl();
    const node = e.target as Node | null;
    if (node && pop?.contains(node)) return;
    const target = findTipTarget(e.target);
    if (target && target === current.target) return;
    clearTimers();
    apply(tipTransition(current, { type: "outside" }));
  };

  const onPointerOver = (raw: Event) => {
    const e = raw as PointerEvent;
    if (e.pointerType === "touch" || e.pointerType === "pen") return;
    const target = findTipTarget(e.target);
    if (!target) return;
    const text = target.getAttribute("data-tip") ?? "";
    if (!text) return;
    clearTimers();
    // Already showing an unpinned hover tip: swap immediately so moving across adjacent SVG/table marks feels fluid.
    if (current && !current.pinned) {
      apply(tipTransition(current, { type: "hover_enter", target, text }));
      return;
    }
    if (hoverOpenMs <= 0) {
      apply(tipTransition(current, { type: "hover_enter", target, text }));
      return;
    }
    openTimer = setTimeout(() => {
      openTimer = null;
      apply(tipTransition(current, { type: "hover_enter", target, text }));
    }, hoverOpenMs);
  };

  const onPointerOut = (raw: Event) => {
    const e = raw as PointerEvent;
    if (e.pointerType === "touch" || e.pointerType === "pen") return;
    const target = findTipTarget(e.target);
    if (!target) return;
    const pop = getPopoverEl();
    const next = e.relatedTarget as Node | null;
    if (next && (target.contains(next) || pop?.contains(next))) return;
    clearTimers();
    if (hoverCloseMs <= 0) {
      apply(tipTransition(current, { type: "hover_leave", target }));
      return;
    }
    closeTimer = setTimeout(() => {
      closeTimer = null;
      apply(tipTransition(current, { type: "hover_leave", target }));
    }, hoverCloseMs);
  };

  const onClick = (raw: Event) => {
    const e = raw as MouseEvent;
    const target = findTipTarget(e.target);
    if (!target) return;
    const isTrigger = target.hasAttribute("data-tip-trigger");
    const isTouch = lastPointerType === "touch" || lastPointerType === "pen";
    if (!isTrigger && !isTouch) return;
    const text = target.getAttribute("data-tip") ?? "";
    if (!text) return;
    // Two-tap pass-through for non-trigger [data-tip] cells inside clickable rows (e.g. RealtimeTableRow,
    // BlockRawList): first touch tap pins the tooltip and stops row activation; second tap on the already-pinned
    // cell closes the tooltip and lets the click reach the row handler.
    const alreadyPinned = Boolean(current && current.target === target && current.pinned);
    if (isTouch && !isTrigger && !alreadyPinned) e.stopPropagation();
    clearTimers();
    apply(tipTransition(current, { type: "tap", target, text }));
  };

  const onFocusIn = (raw: Event) => {
    if (lastPointerType === "touch" || lastPointerType === "pen") return;
    const target = findTipTarget(raw.target);
    if (!target) return;
    if (typeof target.matches === "function") {
      try {
        if (!target.matches(":focus-visible")) return;
      } catch {
        // Environments without :focus-visible support still open on focus.
      }
    }
    const text = target.getAttribute("data-tip") ?? "";
    if (!text) return;
    lastFocusInAt = now();
    clearTimers();
    apply(tipTransition(current, { type: "focus", target, text }));
  };

  const onFocusOut = (raw: Event) => {
    const target = findTipTarget(raw.target);
    if (!target) return;
    clearTimers();
    apply(tipTransition(current, { type: "blur", target }));
  };

  const onKeyDown = (raw: Event) => {
    const e = raw as KeyboardEvent;
    // Reset pointer type on keyboard input so touchscreen laptops reopen on Tab after a touch.
    lastPointerType = "keyboard";
    if (e.key === "Escape" && current) {
      clearTimers();
      apply(tipTransition(current, { type: "escape" }));
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      const target = findTipTarget(e.target);
      if (!target || target.hasAttribute("data-tip-trigger")) return;
      if (target.tagName === "A" || target.tagName === "BUTTON") return;
      const text = target.getAttribute("data-tip") ?? "";
      if (!text) return;
      e.preventDefault();
      clearTimers();
      apply(tipTransition(current, { type: "tap", target, text }));
    }
  };

  const onScroll = (raw: Event) => {
    if (!current) return;
    const pop = getPopoverEl();
    const node = raw.target as Node | null;
    if (node && pop?.contains(node)) return;
    // Ignore browser scroll-into-view fired immediately after keyboard focusin on an off-screen trigger.
    if (!current.pinned && now() - lastFocusInAt < focusScrollGraceMs) return;
    clearTimers();
    apply(tipTransition(current, { type: "scroll" }));
  };

  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointerover", onPointerOver);
  doc.addEventListener("pointerout", onPointerOut);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("focusin", onFocusIn);
  doc.addEventListener("focusout", onFocusOut);
  doc.addEventListener("keydown", onKeyDown);
  win.addEventListener("scroll", onScroll, { passive: true, capture: true });

  return () => {
    clearTimers();
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("pointerover", onPointerOver);
    doc.removeEventListener("pointerout", onPointerOut);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("focusin", onFocusIn);
    doc.removeEventListener("focusout", onFocusOut);
    doc.removeEventListener("keydown", onKeyDown);
    win.removeEventListener("scroll", onScroll, { capture: true });
  };
}

/** Mounted once in RootLayout to render and manage the single shared floating tooltip. */
export function TouchTooltipHost() {
  const [tip, setTip] = useState<TipState<Element> | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; side: "top" | "bottom" } | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const prevTarget = useRef<{ el: Element; prevDescribedBy: string | null } | null>(null);

  // Sync aria-describedby and open-state marker on the active trigger without per-trigger React state.
  useEffect(() => {
    const prev = prevTarget.current;
    if (prev && prev.el !== tip?.target) {
      if (prev.prevDescribedBy === null) prev.el.removeAttribute("aria-describedby");
      else prev.el.setAttribute("aria-describedby", prev.prevDescribedBy);
      prev.el.removeAttribute("data-tip-open");
      prevTarget.current = null;
    }
    if (tip && (!prevTarget.current || prevTarget.current.el !== tip.target)) {
      const el = tip.target;
      const prevDescribedBy = el.getAttribute("aria-describedby");
      el.setAttribute("aria-describedby", prevDescribedBy ? `${prevDescribedBy} ${TIP_ID}` : TIP_ID);
      el.setAttribute("data-tip-open", "true");
      prevTarget.current = { el, prevDescribedBy };
    }
  }, [tip]);

  useEffect(() => {
    return () => {
      const prev = prevTarget.current;
      if (prev) {
        if (prev.prevDescribedBy === null) prev.el.removeAttribute("aria-describedby");
        else prev.el.setAttribute("aria-describedby", prev.prevDescribedBy);
        prev.el.removeAttribute("data-tip-open");
        prevTarget.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return attachTooltipListeners({
      doc: document,
      win: window,
      getPopoverEl: () => popRef.current,
      onChange: setTip,
    });
  }, []);

  // Measure and clamp the tooltip inside the viewport before paint whenever the active tip changes.
  useLayoutEffect(() => {
    if (!tip || !popRef.current) return;
    if (!tip.target.isConnected) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTip(null);
      return;
    }
    const anchor = tip.target.getBoundingClientRect();
    const rect = popRef.current.getBoundingClientRect();
    setPos(computeTipPosition(anchor, { width: rect.width, height: rect.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [tip]);

  if (!tip || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={popRef}
      id={TIP_ID}
      role="tooltip"
      data-side={pos?.side ?? "top"}
      className="sw-tip-pop"
      style={pos ? { left: pos.left, top: pos.top, visibility: "visible" } : { left: 0, top: 0, visibility: "hidden" }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
