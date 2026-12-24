import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { attachTooltipListeners, findTipTarget, InfoTip } from "../TouchTooltip";
import { attachPinnedTooltipDismiss } from "@/components/ui/tooltip";
import { ForkEpisode, forkStepTip } from "@/components/redesign/ForkEpisode";
import { providersChartTipTransition } from "@/components/redesign/ProvidersChart";
import { handleDivergenceBadgeClick } from "@/components/RealtimeTableRow";
import TemplateDetail from "@/components/redesign/TemplateDetail";
import { StatusBadge } from "@/visuals/framework/StatusBadge";
import { formatPrevBlockHash } from "@/utils/formatters";
import type { TipState } from "@/lib/touchTooltip";
import type { ForkView } from "@/lib/homeForks";
import type { SortedRow } from "@/types/tableTypes";

/** Minimal EventTarget + Element harness for exercising real listener wiring in Node. */
class FakeElement {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  focusVisible = true;
  constructor(
    public readonly tag: string,
    public readonly attrs: Record<string, string> = {},
  ) {}
  get tagName(): string {
    return this.tag.toUpperCase();
  }
  append(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }
  contains(other: FakeElement | Node | null): boolean {
    let cur = other as FakeElement | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }
    return false;
  }
  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (s === ":focus-visible") return this.focusVisible;
      if (s === "[data-tip]") return this.hasAttribute("data-tip");
      if (s === "a[href]") return this.tag === "a" && this.hasAttribute("href");
      return this.tag === s;
    });
  }
  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    let cur: FakeElement | null = this.parent;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }
}

class FakeEventBus {
  private map = new Map<string, Set<EventListener>>();
  addEventListener(type: string, listener: EventListener): void {
    let set = this.map.get(type);
    if (!set) this.map.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: EventListener): void {
    this.map.get(type)?.delete(listener);
  }
  emit(type: string, event: Record<string, unknown> = {}): { stopped: boolean; prevented: boolean } {
    const flags = { stopped: false, prevented: false };
    const payload = {
      stopPropagation: () => { flags.stopped = true; },
      preventDefault: () => { flags.prevented = true; },
      ...event,
    };
    for (const fn of [...(this.map.get(type) ?? [])]) {
      fn(payload as unknown as Event);
    }
    return flags;
  }
}

function walkFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return name === "__tests__" || name === "node_modules" ? [] : walkFiles(full);
    }
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe("InfoTip rendering", () => {
  it("renders an accessible touch button trigger without hover-only title= or static aria-expanded", () => {
    const html = renderToStaticMarkup(
      React.createElement(InfoTip, { text: "Explains the metric" }, "share of blocks"),
    );
    expect(html).toContain("<button");
    expect(html).toContain('type="button"');
    expect(html).toContain('data-tip="Explains the metric"');
    expect(html).toContain('data-tip-trigger=""');
    expect(html).not.toContain("aria-expanded=");
    expect(html).not.toContain(" title=");
  });

  it("renders a compact icon-only button for already-interactive headers", () => {
    const html = renderToStaticMarkup(
      React.createElement(InfoTip, { iconOnly: true, label: "About Merge Mining", text: "AuxPoW and OP_RETURN" }),
    );
    expect(html).toContain("<button");
    expect(html).toContain('aria-label="About Merge Mining"');
    expect(html).toContain('data-tip="AuxPoW and OP_RETURN"');
  });

  it("renders plain children when text is absent and non-button span when as='span'", () => {
    expect(renderToStaticMarkup(React.createElement(InfoTip, { text: undefined }, "plain"))).toBe("plain");
    expect(renderToStaticMarkup(React.createElement(InfoTip, { iconOnly: true, text: undefined }))).toBe("");

    const spanHtml = renderToStaticMarkup(
      React.createElement(InfoTip, { as: "span", text: "Inside link" }, "label"),
    );
    expect(spanHtml).toContain("<span");
    expect(spanHtml).not.toContain("<button");
    expect(spanHtml).toContain('data-tip="Inside link"');
  });

  it("StatusBadge renders a touch trigger standalone and a non-button span inside links", () => {
    const standalone = renderToStaticMarkup(React.createElement(StatusBadge, { status: "beta" }));
    expect(standalone).toContain("<button");
    expect(standalone).toContain("data-tip=");

    const insideLink = renderToStaticMarkup(
      React.createElement(StatusBadge, { status: "beta", interactive: false }),
    );
    expect(insideLink).toContain("<span");
    expect(insideLink).not.toContain("<button");
  });
});

describe("findTipTarget", () => {
  it("finds the nearest [data-tip] element across nested non-interactive children", () => {
    const btn = new FakeElement("button", { "data-tip": "Help text" });
    const bold = btn.append(new FakeElement("b"));
    expect(findTipTarget(bold as unknown as EventTarget)).toBe(btn);
    expect(findTipTarget(btn as unknown as EventTarget)).toBe(btn);
  });

  it("does not hijack clicks on inner buttons or links inside a [data-tip] container", () => {
    const cell = new FakeElement("td", { "data-tip": "Cell info" });
    const link = cell.append(new FakeElement("a", { href: "/height/100" }));
    const copyBtn = cell.append(new FakeElement("button"));
    const span = cell.append(new FakeElement("span"));

    expect(findTipTarget(link as unknown as EventTarget)).toBeNull();
    expect(findTipTarget(copyBtn as unknown as EventTarget)).toBeNull();
    expect(findTipTarget(span as unknown as EventTarget)).toBe(cell);
  });

  it("ignores elements with missing or empty data-tip", () => {
    const empty = new FakeElement("span", { "data-tip": "" });
    const plain = new FakeElement("span");
    expect(findTipTarget(empty as unknown as EventTarget)).toBeNull();
    expect(findTipTarget(plain as unknown as EventTarget)).toBeNull();
    expect(findTipTarget(null)).toBeNull();
  });
});

describe("attachTooltipListeners behavioral event sequences", () => {
  it("handles touch pointerdown -> pointerover(touch) -> click toggle and outside/scroll/Escape dismissal", () => {
    const doc = new FakeEventBus();
    const win = new FakeEventBus();
    const pop = new FakeElement("div");
    const cell = new FakeElement("td", { "data-tip": "Cell explanation" });
    const outside = new FakeElement("div");
    const box: { state: TipState<Element> | null } = { state: null };

    const detach = attachTooltipListeners({
      doc,
      win,
      getPopoverEl: () => pop as unknown as Element,
      onChange: (next) => { box.state = next; },
      hoverOpenMs: 0,
      hoverCloseMs: 0,
    });

    // Touch tap sequence: pointerdown(touch) -> pointerover(touch, ignored) -> click
    doc.emit("pointerdown", { pointerType: "touch", target: cell });
    doc.emit("pointerover", { pointerType: "touch", target: cell });
    expect(box.state).toBeNull();

    const firstClick = doc.emit("click", { target: cell });
    expect(firstClick.stopped).toBe(true);
    expect(box.state).toEqual({ target: cell, text: "Cell explanation", pinned: true });

    // Tapping inside the tooltip popover itself keeps it open.
    doc.emit("pointerdown", { pointerType: "touch", target: pop });
    expect(box.state?.pinned).toBe(true);

    // Tapping the same element again closes the tooltip AND lets the click propagate to any parent row onClick
    // (two-tap pass-through for RealtimeTableRow and BlockRawList).
    doc.emit("pointerdown", { pointerType: "touch", target: cell });
    const secondClick = doc.emit("click", { target: cell });
    expect(secondClick.stopped).toBe(false);
    expect(box.state).toBeNull();

    // Re-open on touch, then dismiss via outside pointerdown.
    doc.emit("pointerdown", { pointerType: "touch", target: cell });
    doc.emit("click", { target: cell });
    expect(box.state?.pinned).toBe(true);
    doc.emit("pointerdown", { pointerType: "touch", target: outside });
    expect(box.state).toBeNull();

    // Re-open, then dismiss via Escape.
    doc.emit("pointerdown", { pointerType: "touch", target: cell });
    doc.emit("click", { target: cell });
    expect(box.state?.pinned).toBe(true);
    doc.emit("keydown", { key: "Escape" });
    expect(box.state).toBeNull();

    // Re-open, scroll inside popover (stays open), then page scroll (dismisses).
    doc.emit("pointerdown", { pointerType: "touch", target: cell });
    doc.emit("click", { target: cell });
    win.emit("scroll", { target: pop });
    expect(box.state?.pinned).toBe(true);
    win.emit("scroll", { target: outside });
    expect(box.state).toBeNull();

    detach();
  });

  it("handles desktop hover open, immediate swap across adjacent targets, and leave close", () => {
    vi.useFakeTimers();
    try {
      const doc = new FakeEventBus();
      const win = new FakeEventBus();
      const step1 = new FakeElement("rect", { "data-tip": "0.0 s: 60.0% win" });
      const step2 = new FakeElement("rect", { "data-tip": "1.2 s: 85.0% win" });
      const bg = new FakeElement("div");
      let state: TipState<Element> | null = null;

      const detach = attachTooltipListeners({
        doc,
        win,
        getPopoverEl: () => null,
        onChange: (next) => { state = next; },
        hoverOpenMs: 160,
        hoverCloseMs: 90,
      });

      doc.emit("pointerover", { pointerType: "mouse", target: step1 });
      expect(state).toBeNull();
      vi.advanceTimersByTime(160);
      expect(state).toEqual({ target: step1, text: "0.0 s: 60.0% win", pinned: false });

      // Moving directly to adjacent step2 swaps immediately without flicker or waiting 160ms.
      doc.emit("pointerout", { pointerType: "mouse", target: step1, relatedTarget: step2 });
      doc.emit("pointerover", { pointerType: "mouse", target: step2 });
      expect(state).toEqual({ target: step2, text: "1.2 s: 85.0% win", pinned: false });

      // Leaving step2 to non-tip background closes after grace delay.
      doc.emit("pointerout", { pointerType: "mouse", target: step2, relatedTarget: bg });
      expect(state).not.toBeNull();
      vi.advanceTimersByTime(90);
      expect(state).toBeNull();

      detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets pointer type on keydown and guards focusin against immediate scroll-into-view", () => {
    const doc = new FakeEventBus();
    const win = new FakeEventBus();
    const trigger = new FakeElement("button", { "data-tip": "Keyboard tip", "data-tip-trigger": "" });
    const other = new FakeElement("div");
    let nowMs = 1_000;
    let state: TipState<Element> | null = null;

    const detach = attachTooltipListeners({
      doc,
      win,
      getPopoverEl: () => null,
      onChange: (next) => { state = next; },
      now: () => nowMs,
      focusScrollGraceMs: 150,
    });

    // Simulate touchscreen laptop: user touched screen earlier, then presses Tab.
    doc.emit("pointerdown", { pointerType: "touch", target: other });
    doc.emit("keydown", { key: "Tab" });
    doc.emit("focusin", { target: trigger });
    expect(state).toEqual({ target: trigger, text: "Keyboard tip", pinned: false });

    // Immediate browser scroll-into-view within 150ms must NOT dismiss the focused tooltip.
    nowMs += 40;
    win.emit("scroll", { target: other });
    expect(state).toEqual({ target: trigger, text: "Keyboard tip", pinned: false });

    // Real user scroll after grace window DOES dismiss it.
    nowMs += 200;
    win.emit("scroll", { target: other });
    expect(state).toBeNull();

    detach();
  });

  it("supports two-tap row activation on RealtimeTableRow and BlockRawList tipped cells", () => {
    const doc = new FakeEventBus();
    const win = new FakeEventBus();
    const row = new FakeElement("tr");
    const tippedCell = row.append(new FakeElement("td", { "data-tip": "0000000000000000000abc" }));
    const plainCell = row.append(new FakeElement("td"));
    const box: { state: TipState<Element> | null } = { state: null };
    let rowClicks = 0;

    const detach = attachTooltipListeners({
      doc,
      win,
      getPopoverEl: () => null,
      onChange: (next) => { box.state = next; },
    });

    const tapCell = (el: FakeElement) => {
      doc.emit("pointerdown", { pointerType: "touch", target: el });
      const res = doc.emit("click", { target: el });
      if (!res.stopped) rowClicks += 1;
    };

    // First touch tap on a tipped cell pins its tooltip without triggering row click.
    tapCell(tippedCell);
    expect(box.state).toEqual({ target: tippedCell, text: "0000000000000000000abc", pinned: true });
    expect(rowClicks).toBe(0);

    // Second touch tap on the same pinned cell closes the tooltip AND activates the row handler.
    tapCell(tippedCell);
    expect(box.state).toBeNull();
    expect(rowClicks).toBe(1);

    // Tapping a plain (non-tipped) cell activates the row immediately in one tap.
    tapCell(plainCell);
    expect(rowClicks).toBe(2);

    detach();
  });
});

describe("BlockRawList TemplateDetail, BlockPage hash, and /table +N divergence polish", () => {
  it("renders all 4 BlockRawList hover details visibly inside expanded TemplateDetail", () => {
    const prevHash = "1234567890abcdef".repeat(4);
    const sampleRow: SortedRow = {
      pool_name: "PoolA",
      timestamp: (BigInt(1_797_354_101_566) * BigInt(1_000_000)).toString(16),
      raw_timestamp: (BigInt(1_797_354_101_566) * BigInt(1_000_000)).toString(16),
      height: 900_000,
      prev_hash: prevHash,
      version: "20000000",
      coinbase1: "",
      coinbase2: "",
      extranonce1: "aabbccdd",
      extranonce2_length: 8,
      clean_jobs: true,
      first_transaction: "ff".repeat(32),
      fee_rate: 12,
      merkle_branches: ["aa".repeat(32)],
      coinbaseRaw: "02000000",
      coinbaseScriptASCII: "/PoolA-Tag/",
      coinbaseOutputValue: 312_500_000,
      feeRateComputed: 12,
      coinbase_outputs: [],
      ntime: "6b2c3a75",
      nbits: "17021709",
    };

    const html = renderToStaticMarkup(
      React.createElement(TemplateDetail, {
        row: sampleRow,
        height: 900_000,
        parent: "tip",
        share: undefined,
        shareWindow: null,
        setFeeds: ["PoolA", "PoolB"],
        setSlot: 0,
        poolAddresses: null,
        onClose: () => {},
        context: "block",
      }),
    );

    expect(html).toContain(formatPrevBlockHash(prevHash));
    expect(html).toContain("/PoolA-Tag/");
    expect(html).toContain("Same set at this height as");
    expect(html).toContain("PoolB");
    expect(html).toContain(new Date(0x6b2c3a75 * 1000).toISOString());
    expect(html).toContain("6b2c3a75");
  });

  it("handles /table +N divergence badge clicks differently on touch vs desktop mouse", () => {
    const expand = vi.fn();
    expect(handleDivergenceBadgeClick(true, expand)).toBe("pin_tooltip");
    expect(expand).not.toHaveBeenCalled();

    expect(handleDivergenceBadgeClick(false, expand)).toBe("expand");
    expect(expand).toHaveBeenCalledTimes(1);
  });
});

describe("ForkEpisode bands and ProvidersChart touch interactions", () => {
  const sampleFork: ForkView = {
    height: 900_001,
    firstMs: 1_700_000_000_000,
    end: 10_000,
    endShares: [75, 25],
    winner: { name: "PoolA", hash: "a".repeat(64), arrival: { t: 500, firstWork: false }, credit: undefined },
    other: { kind: "stale", name: "PoolB", hash: "b".repeat(64), recorded: true, arrival: { t: 800, firstWork: false }, credit: undefined },
    next: { name: "PoolA", arrival: { t: 10_000, firstWork: false } },
    steps: [
      { t: 0, win: [40, 10, 0], other: [50, 0, 0] },
      { t: 2_500, win: [75, 0, 0], other: [25, 0, 0] },
    ],
  };

  it("renders per-step accessible hit rects with static data-tip and aria-label in ForkEpisode", () => {
    const html = renderToStaticMarkup(
      React.createElement(ForkEpisode, { v: sampleFork, w: 300, max: 10_000, now: 1_700_060_000_000 }),
    );
    const tip0 = forkStepTip(sampleFork.steps[0], "PoolA");
    const tip1 = forkStepTip(sampleFork.steps[1], "PoolA");
    expect(html).toContain(`data-tip="${tip0}"`);
    expect(html).toContain(`aria-label="${tip0}"`);
    expect(html).toContain(`data-tip="${tip1}"`);
    expect(html).toContain(`aria-label="${tip1}"`);
    expect(html).toContain('role="graphics-symbol"');
  });

  it("handles ProvidersChart touch tap-to-pin, segment switching, second-tap epoch open, and dismiss", () => {
    // Desktop hover opens unpinned and leaves cleanly.
    const h1 = providersChartTipTransition(null, { type: "hover_move", i: 0, j: 1, pick: 0, x: 50, y: 80 });
    expect(h1.next?.pinned).toBe(false);
    expect(providersChartTipTransition(h1.next, { type: "hover_leave" }).next).toBeNull();

    // First touch tap pins segment (0, 1) without prematurely opening the epoch.
    const t1 = providersChartTipTransition(null, { type: "touch_tap", i: 0, j: 1, pick: 0, x: 50, y: 80, canPick: true });
    expect(t1).toEqual({ next: { i: 0, j: 1, pick: 0, x: 50, y: 80, pinned: true }, openEpoch: false });

    // Pointer leave on touch does not dismiss a pinned tip.
    expect(providersChartTipTransition(t1.next, { type: "hover_leave" }).next).toBe(t1.next);

    // Tapping a different segment switches the pinned tip without opening.
    const t2 = providersChartTipTransition(t1.next, { type: "touch_tap", i: 1, j: 0, pick: 1, x: 90, y: 110, canPick: true });
    expect(t2).toEqual({ next: { i: 1, j: 0, pick: 1, x: 90, y: 110, pinned: true }, openEpoch: false });

    // Second tap on the same pinned segment closes it and opens the epoch when pickable.
    const t3 = providersChartTipTransition(t2.next, { type: "touch_tap", i: 1, j: 0, pick: 1, x: 90, y: 110, canPick: true });
    expect(t3).toEqual({ next: null, openEpoch: true });

    // Second tap when not pickable simply dismisses.
    const t4 = providersChartTipTransition(t2.next, { type: "touch_tap", i: 1, j: 0, pick: -1, x: 90, y: 110, canPick: false });
    expect(t4).toEqual({ next: null, openEpoch: false });

    // Outside / Escape / scroll dismisses cleanly.
    expect(providersChartTipTransition(t2.next, { type: "dismiss" })).toEqual({ next: null, openEpoch: false });
  });
});

describe("Radix ui/tooltip pinned dismiss wiring", () => {
  it("dismisses on outside pointerdown, Escape, and page scroll while ignoring trigger/content interactions", () => {
    const doc = new FakeEventBus();
    const win = new FakeEventBus();
    const trigger = new FakeElement("button");
    const content = new FakeElement("div");
    const outside = new FakeElement("div");
    let dismissed = 0;

    const detach = attachPinnedTooltipDismiss({
      doc,
      win,
      getTrigger: () => trigger as unknown as Node,
      getContent: () => content as unknown as Node,
      onDismiss: () => { dismissed += 1; },
    });

    doc.emit("pointerdown", { target: trigger });
    doc.emit("pointerdown", { target: content });
    win.emit("scroll", { target: content });
    expect(dismissed).toBe(0);

    doc.emit("pointerdown", { target: outside });
    expect(dismissed).toBe(1);

    doc.emit("keydown", { key: "Escape" });
    expect(dismissed).toBe(2);

    win.emit("scroll", { target: outside });
    expect(dismissed).toBe(3);

    detach();
  });
});

describe("site-wide touch tooltip coverage (#349)", () => {
  const webRoot = process.cwd();

  it("mounts TouchTooltipHost once in RootLayout", () => {
    const layout = readFileSync(join(webRoot, "app/layout.tsx"), "utf8");
    expect(layout).toContain("<TouchTooltipHost />");
  });

  it("extends Radix Tooltip with touch tap-to-toggle, collisionPadding, Escape, and scroll dismissal", () => {
    const uiTooltip = readFileSync(join(webRoot, "components/ui/tooltip.tsx"), "utf8");
    expect(uiTooltip).toContain('pointerType === "touch"');
    expect(uiTooltip).toContain("collisionPadding");
    expect(uiTooltip).toContain('=== "Escape"');
    expect(uiTooltip).toContain("attachPinnedTooltipDismiss");
  });

  it("leaves no hover-only SVG <title> tags in components or visuals", () => {
    const files = [
      ...walkFiles(join(webRoot, "components")),
      ...walkFiles(join(webRoot, "visuals")),
    ];
    const hits = files
      .filter((f) => readFileSync(f, "utf8").includes("<title>"))
      .map((f) => f.slice(webRoot.length + 1));
    expect(hits).toEqual([]);
  });

  it("uses accessible touch triggers on key pages instead of hover-only title=", () => {
    const checks: [string, string][] = [
      ["components/redesign/home/PoolTable.tsx", "share of blocks</InfoTip>"],
      ["components/redesign/home/PoolTable.tsx", "reported eh/s</InfoTip>"],
      ["components/redesign/home/PoolTable.tsx", "updated</InfoTip>"],
      ["components/redesign/home/ChangeFeed.tsx", "tipAttrs(updatedTitle)"],
      ["components/redesign/ConnectionDot.tsx", "<InfoTip text={WORDS[state]}"],
      ["components/redesign/BlockPage.tsx", "About findings"],
      ["components/redesign/BlockPage.tsx", 'label="Full block hash"'],
      ["components/redesign/BlockRawList.tsx", "transaction set</InfoTip>"],
      ["components/redesign/BlockRawList.tsx", "tipAttrs(x.prevHash)"],
      ["components/redesign/ForksPage.tsx", "only pools we collect</InfoTip>"],
      ["components/redesign/ProvidersPage.tsx", "only pools we collect</InfoTip>"],
      ["components/RealtimeTableHeader.tsx", "About Merge Mining"],
      ["components/RealtimeTableRow.tsx", "Switch to Connections: All"],
      ["components/RealtimeTableRow.tsx", 'label="Full first transaction ID"'],
      ["components/RealtimeTableRow.tsx", "tipAttrs(formatPrevBlockHash(row.prev_hash))"],
      ["components/RealtimeTableSettings.tsx", "Latency adjusted"],
      ["components/TimingPageControls.tsx", "Latency adjusted:"],
      ["visuals/connections/Connections.tsx", "Window scale"],
      ["visuals/fee-revenue/FeeRevenue.tsx", "svgTipAttrs("],
      ["visuals/pool-clocks/PoolClocks.tsx", "svgTipAttrs("],
    ];
    for (const [rel, needle] of checks) {
      const src = readFileSync(join(webRoot, rel), "utf8");
      expect(src, `${rel} should include ${needle}`).toContain(needle);
    }
  });

  it("keeps VisualsIndex card links free of nested buttons while explaining status badges", () => {
    const src = readFileSync(join(webRoot, "components/VisualsIndex.tsx"), "utf8");
    expect(src).toContain("<StatusBadge status={e.status} interactive={false} />");
    expect(src).toContain("early, not yet verified");
    expect(src).toContain("verified, still changing");
  });

  it("does not nest BlockCoinbase Copy button inside InfoTip button", () => {
    const src = readFileSync(join(webRoot, "components/redesign/BlockCoinbase.tsx"), "utf8");
    expect(src).toMatch(/<\/InfoTip>\s*\{cb\.txid && <Copy/);
  });
});
