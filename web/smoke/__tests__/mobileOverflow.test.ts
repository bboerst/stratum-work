import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MOBILE_OVERFLOW_ALLOW,
  MOBILE_OVERFLOW_TOLERANCE_PX,
  MOBILE_VIEWPORT,
  collectMobileOverflow,
  evaluateMobileOverflow,
  isMobileOverflowAllowed,
} from "../mobileOverflow.mjs";
import * as smokeRun from "../run.mjs";

type FakeStyle = Partial<{
  display: string;
  visibility: string;
  overflowX: string;
  overflowY: string;
  position: string;
  clip: string;
  clipPath: string;
}>;

type FakeRect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

interface FakeElement {
  tagName: string;
  id: string;
  className: string;
  classList: string[];
  namespaceURI: string;
  textContent: string;
  clientWidth: number;
  scrollWidth: number;
  parentElement: FakeElement | null;
  _style: FakeStyle;
  _rect: FakeRect;
  _role?: string;
  getBoundingClientRect(): FakeRect;
}

function makeEl(opts: {
  tag: string;
  id?: string;
  classes?: string[];
  text?: string;
  rect: { left: number; width: number; top?: number; height?: number };
  clientWidth?: number;
  scrollWidth?: number;
  style?: FakeStyle;
  parent?: FakeElement | null;
  namespaceURI?: string;
  role?: string;
}): FakeElement {
  const top = opts.rect.top ?? 0;
  const height = opts.rect.height ?? 20;
  const rect: FakeRect = {
    left: opts.rect.left,
    right: opts.rect.left + opts.rect.width,
    top,
    bottom: top + height,
    width: opts.rect.width,
    height,
  };
  const classes = opts.classes ?? [];
  return {
    tagName: opts.tag.toUpperCase(),
    id: opts.id ?? "",
    className: classes.join(" "),
    classList: classes,
    namespaceURI: opts.namespaceURI ?? "http://www.w3.org/1999/xhtml",
    textContent: opts.text ?? "",
    clientWidth: opts.clientWidth ?? opts.rect.width,
    scrollWidth: opts.scrollWidth ?? opts.rect.width,
    parentElement: opts.parent ?? null,
    _style: {
      display: "block",
      visibility: "visible",
      overflowX: "visible",
      overflowY: "visible",
      position: "static",
      clip: "auto",
      clipPath: "none",
      ...opts.style,
    },
    _rect: rect,
    _role: opts.role,
    getBoundingClientRect() {
      return this._rect;
    },
  };
}

function stubFakeDom(opts: { viewportWidth: number; docScrollWidth: number; elements: FakeElement[] }) {
  const docEl = makeEl({
    tag: "html",
    rect: { left: 0, width: opts.viewportWidth, height: 800 },
    clientWidth: opts.viewportWidth,
    scrollWidth: opts.docScrollWidth,
  });
  const body = makeEl({
    tag: "body",
    rect: { left: 0, width: opts.viewportWidth, height: 800 },
    parent: docEl,
  });
  for (const el of opts.elements) {
    if (el.parentElement === null) el.parentElement = body;
  }
  const fakeBody = {
    ...body,
    querySelectorAll(sel: string) {
      return sel === "*" ? opts.elements : [];
    },
  };
  const fakeDoc = {
    documentElement: docEl,
    body: fakeBody,
    querySelectorAll(sel: string) {
      if (sel.includes("th")) {
        return opts.elements.filter((e) => e.tagName === "TH" || e._role === "columnheader");
      }
      return [];
    },
  };
  vi.stubGlobal("document", fakeDoc);
  vi.stubGlobal("getComputedStyle", (el: FakeElement) => el._style);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mobileOverflow helpers", () => {
  it("targets a phone viewport inside the 700px breakpoint", () => {
    expect(MOBILE_VIEWPORT.width).toBeLessThanOrEqual(400);
    expect(MOBILE_VIEWPORT.width).toBeGreaterThanOrEqual(320);
  });

  it("matches allowlist entries against route pathname (ignoring query string)", () => {
    const allow = [{ match: /^\/wide(\/|$)/, reason: "intentional wide table" }];
    expect(isMobileOverflowAllowed("/wide", allow)).toBe(true);
    expect(isMobileOverflowAllowed("/wide?tab=all", allow)).toBe(true);
    expect(isMobileOverflowAllowed("/wide/123", allow)).toBe(true);
    expect(isMobileOverflowAllowed("/wider", allow)).toBe(false);
    expect(isMobileOverflowAllowed("/", allow)).toBe(false);
  });

  it("passes clean pages and tolerates <= 1px subpixel rounding", () => {
    expect(
      evaluateMobileOverflow({
        viewportWidth: 360,
        docScrollWidth: 360,
        docOffenders: [],
        clippedHeaders: [],
      }),
    ).toEqual([]);

    expect(
      evaluateMobileOverflow({
        viewportWidth: 360,
        docScrollWidth: 360 + MOBILE_OVERFLOW_TOLERANCE_PX,
        docOffenders: [],
        clippedHeaders: [],
      }),
    ).toEqual([]);
  });

  it("reports document-level overflow with the worst offending visible element", () => {
    const main = makeEl({ tag: "main", classes: ["shell"], rect: { left: 0, width: 420, height: 600 } });
    const table = makeEl({
      tag: "table",
      classes: ["tbl"],
      text: "wide data",
      rect: { left: 0, width: 420, height: 200 },
      parent: main,
    });
    const scrolledWrapper = makeEl({
      tag: "div",
      classes: ["scrollWrap"],
      rect: { left: 0, width: 360, height: 100 },
      style: { overflowX: "auto" },
    });
    const scrolledChild = makeEl({
      tag: "div",
      classes: ["insideScroll"],
      rect: { left: 0, width: 900, height: 80 },
      parent: scrolledWrapper,
    });
    stubFakeDom({
      viewportWidth: 360,
      docScrollWidth: 420,
      elements: [main, table, scrolledWrapper, scrolledChild],
    });

    const measurement = collectMobileOverflow(1);
    expect(measurement.docOffenders[0].selector).toBe("table.tbl");
    expect(measurement.docOffenders.some((o) => o.selector.includes("insideScroll"))).toBe(false);

    const errs = evaluateMobileOverflow(measurement);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("document scrollWidth 420px > clientWidth 360px");
    expect(errs[0]).toContain("table.tbl");
  });

  it("catches #546-style clipped table header even when a card has overflow-x: hidden", () => {
    // Document itself does not overflow because the card clips overflow-x: hidden,
    // yet th.ageCol ('updated') collapsed to 12px wide with scrollWidth 54px.
    const card = makeEl({
      tag: "div",
      classes: ["card"],
      rect: { left: 0, width: 360, height: 300 },
      style: { overflowX: "hidden" },
    });
    const thUpdated = makeEl({
      tag: "th",
      classes: ["ageCol"],
      text: "updated",
      rect: { left: 348, width: 12, height: 16 },
      clientWidth: 12,
      scrollWidth: 54,
      parent: card,
    });
    stubFakeDom({
      viewportWidth: 360,
      docScrollWidth: 360,
      elements: [card, thUpdated],
    });

    const measurement = collectMobileOverflow(1);
    expect(measurement.docOffenders).toEqual([]);
    expect(measurement.clippedHeaders).toHaveLength(1);
    expect(measurement.clippedHeaders[0].selector).toBe("th.ageCol");

    const errs = evaluateMobileOverflow(measurement);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('th.ageCol "updated"');
    expect(errs[0]).toContain("scrollWidth 54px > clientWidth 12px");
    expect(errs[0]).toContain("div.card");
  });

  it("catches a table header extending past the viewport right edge", () => {
    const thPays = makeEl({
      tag: "th",
      text: "pays",
      rect: { left: 330, width: 62, height: 16 },
      clientWidth: 62,
      scrollWidth: 62,
    });
    stubFakeDom({
      viewportWidth: 360,
      docScrollWidth: 360,
      elements: [thPays],
    });

    const errs = evaluateMobileOverflow(collectMobileOverflow(1));
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain('th "pays"');
    expect(errs[0]).toContain("right 392px > viewport 360px");
  });

  it("ignores table headers inside intentionally horizontally scrollable containers", () => {
    for (const overflowX of ["auto", "scroll"]) {
      const scroller = makeEl({
        tag: "div",
        classes: ["tableScroll"],
        rect: { left: 0, width: 360, height: 200 },
        style: { overflowX },
      });
      const wideTh = makeEl({
        tag: "th",
        text: "extra wide column",
        rect: { left: 420, width: 140, height: 18 },
        clientWidth: 140,
        scrollWidth: 140,
        parent: scroller,
      });
      stubFakeDom({
        viewportWidth: 360,
        docScrollWidth: 360,
        elements: [scroller, wideTh],
      });

      expect(evaluateMobileOverflow(collectMobileOverflow(1))).toEqual([]);
    }
  });

  it("ignores hidden headers and headers within 1px subpixel tolerance", () => {
    const collapsed = makeEl({
      tag: "div",
      classes: ["accordion"],
      rect: { left: 0, width: 360, height: 0 },
      style: { overflowY: "hidden" },
    });
    const hiddenByDisplay = makeEl({
      tag: "th",
      text: "hashrate",
      rect: { left: 0, width: 0, height: 0 },
      style: { display: "none" },
    });
    const hiddenByAccordion = makeEl({
      tag: "th",
      text: "collapsed",
      rect: { left: 340, width: 80, height: 16 },
      parent: collapsed,
    });
    const subpixelOk = makeEl({
      tag: "th",
      text: "fees",
      rect: { left: 280, width: 50, height: 16 },
      clientWidth: 50,
      scrollWidth: 51,
    });
    stubFakeDom({
      viewportWidth: 360,
      docScrollWidth: 360,
      elements: [collapsed, hiddenByDisplay, hiddenByAccordion, subpixelOk],
    });

    expect(evaluateMobileOverflow(collectMobileOverflow(1))).toEqual([]);
  });

  it("summarizes when more than three headers clip and re-exports helpers from run.mjs", () => {
    const clipped = Array.from({ length: 5 }, (_, i) => ({
      selector: `th.col${i}`,
      text: `col ${i}`,
      reasons: ["scrollWidth 80px > clientWidth 12px"],
    }));
    const errs = evaluateMobileOverflow({
      viewportWidth: 360,
      docScrollWidth: 360,
      docOffenders: [],
      clippedHeaders: clipped,
    });
    expect(errs).toHaveLength(4);
    expect(errs[3]).toContain("+2 more");

    expect(smokeRun.MOBILE_VIEWPORT).toEqual(MOBILE_VIEWPORT);
    expect(smokeRun.MOBILE_OVERFLOW_ALLOW).toBe(MOBILE_OVERFLOW_ALLOW);
    expect(smokeRun.collectMobileOverflow).toBe(collectMobileOverflow);
    expect(smokeRun.evaluateMobileOverflow).toBe(evaluateMobileOverflow);
    expect(smokeRun.isMobileOverflowAllowed).toBe(isMobileOverflowAllowed);
  });
});
