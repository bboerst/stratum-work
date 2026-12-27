"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { coalitionTipText, columnStart, feedLossNote, placeTip, segmentInfo, type ProviderChart, type Segment, type SegmentInfo } from "@/lib/homeProviders";
import { countText, marginText } from "@/lib/cooperate";
import { MINER_BUILT_COLOUR, poolColour, poolFill } from "@/lib/poolPalette";
import { columnAt, pathsByKey, type Box } from "@/lib/svgBands";
import { svgTipAttrs } from "@/lib/touchTooltip";
import s from "./home/Home.module.css";

// The Template providers chart (lib/homeProviders.ts), one component for the Home tile (./home/ProvidersTile.tsx) and
// the Template providers page (./ProvidersPage.tsx): one stacked bar per difficulty epoch since the data starts, each
// provider in its own fixed colour (lib/poolPalette.ts), blocks whose template we didn't collect hatched in the colour
// of the pool they paid, a dashed 50% line, and the fewest modelled operators above half written where it changes.
// Details on hover, and tap-to-pin on touch (#349); a click (or second tap / button inside the pinned tip) opens that
// epoch. Colours come from the --home-* variables of home/Home.module.css's .page.

const fmt = (n: number) => n.toLocaleString("en-US");

export interface ChartHoverState {
  i: number;
  j: number;
  pick: number;
  x: number;
  y: number;
  pinned: boolean;
}

export type ChartTipAction =
  | { type: "hover_move"; i: number; j: number; pick: number; x: number; y: number }
  | { type: "hover_leave" }
  | { type: "touch_tap"; i: number; j: number; pick: number; x: number; y: number; canPick: boolean }
  | { type: "dismiss" };

/**
 * Pure state machine for ProvidersChart's ChartTip: desktop hover follows pointer and leaves cleanly; touch taps pin
 * the tapped segment open, switch when another segment is tapped, and dismiss (plus open epoch when `canPick`) on a
 * second tap of the same segment or on outside tap / Escape / scroll.
 */
export function providersChartTipTransition(
  state: ChartHoverState | null,
  action: ChartTipAction,
): { next: ChartHoverState | null; openEpoch: boolean } {
  switch (action.type) {
    case "hover_move":
      if (state?.pinned) return { next: state, openEpoch: false };
      return {
        next: { i: action.i, j: action.j, pick: action.pick, x: action.x, y: action.y, pinned: false },
        openEpoch: false,
      };
    case "hover_leave":
      if (state?.pinned) return { next: state, openEpoch: false };
      return { next: null, openEpoch: false };
    case "touch_tap":
      if (action.i < 0 || action.j < 0) return { next: null, openEpoch: false };
      if (state?.pinned && state.i === action.i && state.j === action.j) {
        return { next: null, openEpoch: action.canPick };
      }
      return {
        next: { i: action.i, j: action.j, pick: action.pick, x: action.x, y: action.y, pinned: true },
        openEpoch: false,
      };
    case "dismiss":
      return { next: null, openEpoch: false };
  }
}

/** An element's size, followed with a ResizeObserver (a callback ref: the element may mount after the first render). */
export function useBox<T extends HTMLElement>() {
  const [el, ref] = useState<T | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setBox({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return { ref, ...box };
}

/** A band's fill: a kept provider in its pool colour (blended with the card), the rest in the theme's neutrals. */
export function bandFill(kind: Segment["kind"], band: string): string {
  if (kind === "provider") return poolFill(poolColour(band));
  if (kind === "miner") return `var(--home-miner, ${MINER_BUILT_COLOUR})`;
  if (kind === "several") return "var(--home-several)";
  if (kind === "unidentified") return "var(--home-unid)";
  return "var(--home-others)";
}

export const PROVIDERS_CHART_MIN_W = 120;
export const PROVIDERS_CHART_MIN_H = 80;
/** Width of the "template not collected" hatch swatch + label in the SVG key. */
const HATCH_KEY_W = 140;
const HATCH_KEY_H = 11;

export interface CountLabelLayout {
  i: number;
  label: string;
  x: number;
  y: number;
  w: number;
}

export interface ProvidersChartLayout {
  L: number;
  top: number;
  ch: number;
  gap: number;
  cw: number;
  /** Left X edge of each column (uniform `gap` spacing across all columns). */
  colX: number[];
  y50: number;
  axisY: number;
  keyX: number;
  keyY: number;
  keyBox: Box;
  countLabels: CountLabelLayout[];
}

/**
 * Pure geometry for ProvidersChart's bars, top-row coalition counts, bottom axis labels, and bottom key ("template not
 * collected"). On narrow viewports (`w < 480`), the key moves onto its own row below the axis labels so it never
 * overlaps axis labels or top-row `>50%` coalition count/range labels.
 */
export function layoutProvidersChart(
  columns: readonly { k: number | null; kLabel: string }[],
  w: number,
  h: number,
): ProvidersChartLayout {
  const n = columns.length;
  const L = 30;
  const top = 16;
  const narrow = w < 480;
  const bottom = narrow ? 34 : 20;
  const ch = Math.max(1, h - top - bottom);
  const gap = n > 60 ? 1 : 2;
  const avail = w - L - gap * Math.max(0, n - 1);
  const cw = n > 0 ? Math.max(1, avail / n) : 0;
  const colX = Array.from({ length: n }, (_, i) => L + i * (cw + gap));

  const y50 = top + ch / 2;
  const axisY = top + ch + 16;
  const keyY = narrow ? h - 4 : axisY;
  const keyX = narrow
    ? L
    : Math.max(L, Math.min(w - HATCH_KEY_W, L + (w - L) / 2 - HATCH_KEY_W / 2));
  const keyBox: Box = { x: keyX, y: keyY - HATCH_KEY_H + 2, w: HATCH_KEY_W, h: HATCH_KEY_H };

  const countLabels: CountLabelLayout[] = [];
  let prevLabel: string | null = null;
  let lastLabelEnd = -Infinity;
  columns.forEach((c, i) => {
    const x = colX[i];
    if (c.k !== null && c.kLabel !== prevLabel) {
      const estW = Math.max(10, c.kLabel.length * 6.5);
      const lx = Math.min(x, Math.max(L, w - estW));
      if (lx >= lastLabelEnd + 4) {
        countLabels.push({ i, label: c.kLabel, x: lx, y: top - 5, w: estW });
        lastLabelEnd = lx + estW;
      }
    }
    prevLabel = c.k !== null ? c.kLabel : null;
  });

  return { L, top, ch, gap, cw, colX, y50, axisY, keyX, keyY, keyBox, countLabels };
}

export default function ProvidersChart({ chart, w, h, selected = null, onPick }: {
  chart: ProviderChart; w: number; h: number;
  /** The selected epoch's first height (outlined), and what a click on a column does. */
  selected?: number | null; onPick?: (first: number) => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [hover, setHover] = useState<ChartHoverState | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const lastPointerType = useRef<string>("mouse");

  // Dismiss a touch-pinned chart tooltip on outside tap, Escape, or page scroll.
  const isPinned = Boolean(hover?.pinned);
  useEffect(() => {
    if (!isPinned) return;
    const dismiss = () => setHover(null);
    const onDown = (e: PointerEvent) => {
      const node = e.target as Node | null;
      if (node && wrapRef.current?.contains(node)) return;
      dismiss();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") dismiss(); };
    const onScroll = (e: Event) => {
      const node = e.target as Node | null;
      if (node && tipRef.current?.contains(node)) return;
      dismiss();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [isPinned]);

  const n = chart.columns.length;
  if (!n || w < PROVIDERS_CHART_MIN_W || h < PROVIDERS_CHART_MIN_H) return null;
  const layout = layoutProvidersChart(chart.columns, w, h);
  const { L, top, ch, gap, cw, colX, y50, axisY, keyX, keyY, countLabels } = layout;
  // one hatch pattern per fill: the fill with thin card-coloured diagonal lines
  const patterns = new Map<string, string>();
  const hatch = (fill: string) => {
    if (!patterns.has(fill)) patterns.set(fill, `hp${uid}${patterns.size}`);
    return `url(#${patterns.get(fill)})`;
  };
  // one path per fill across all columns (not a rect and a title per segment); the hover finds the column and segment
  // under the pointer (lib/svgBands.ts)
  const fills: { key: string; box: Box }[] = [];
  const segBoxes: Box[][] = []; // per column, per segment: where it's drawn (the hovered one gets an outline)
  let selX: number | null = null;
  chart.columns.forEach((c, i) => {
    const x = colX[i];
    const first = columnStart(c.label);
    if (first !== null && first === selected) selX = x;
    let y = top + ch;
    const boxes: Box[] = [];
    for (const seg of c.segments) {
      const hh = (seg.n / c.tot) * ch;
      y -= hh;
      const fill = bandFill(seg.kind, seg.band);
      const box = { x, y, w: cw, h: hh };
      boxes.push(box);
      fills.push({ key: seg.notCollected ? hatch(fill) : fill, box });
    }
    segBoxes.push(boxes);
  });
  const counts = countLabels.map(cl => (
    <text key={`k${cl.i}`} x={cl.x} y={cl.y} className={s.chartDim}
      {...svgTipAttrs(coalitionTipText(chart.columns[cl.i]))}>
      {cl.label}
    </text>
  ));
  const paths = pathsByKey(fills);
  const at = (e: React.PointerEvent<SVGRectElement> | React.MouseEvent<SVGRectElement>) => {
    const r = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const pickable = (i: number) => (i >= 0 && onPick ? columnStart(chart.columns[i].label) : null);
  // the segment of column i under y: segments stack up from the bottom
  const segAt = (i: number, y: number) => {
    if (i < 0) return -1;
    const c = chart.columns[i];
    let bottom = top + ch;
    for (let j = 0; j < c.segments.length; j++) {
      const hh = (c.segments[j].n / c.tot) * ch;
      if (y >= bottom - hh && y <= bottom) return j;
      bottom -= hh;
    }
    return -1;
  };
  const info = hover && hover.i >= 0 && hover.i < n && hover.j >= 0 ? segmentInfo(chart, hover.i, hover.j) : null;
  const hoverPick = hover && hover.pick >= 0 && pickable(hover.pick) !== null ? hover.pick : -1;
  const pickedFirst = hover ? pickable(hover.pick) : null;
  const cols = (
    <g key="cols">
      {[...paths].map(([fill, d]) => <path key={fill} d={d} style={{ fill }} />)}
      {/* the column a click would pick, dimmed as a hovered column was (0.8 opacity over the card) */}
      {hoverPick >= 0 && (
        <rect x={colX[hoverPick]} y={top} width={cw} height={ch} style={{ fill: "var(--sw-card)" }} opacity={0.2} pointerEvents="none" />
      )}
      {/* the hovered pool's bar, outlined */}
      {hover && hover.j >= 0 && segBoxes[hover.i]?.[hover.j] && (() => { const b = segBoxes[hover.i][hover.j];
        return <rect x={b.x + 0.5} y={b.y + 0.5} width={Math.max(0, b.w - 1)} height={Math.max(0, b.h - 1)} fill="none"
          style={{ stroke: "var(--sw-text)" }} strokeWidth={1} pointerEvents="none" />; })()}
      <rect x={L - gap / 2} y={top} width={Math.max(0, w - L + gap / 2)} height={ch} fill="transparent"
        className={hoverPick >= 0 ? s.pickCol : undefined}
        onPointerDown={e => { lastPointerType.current = e.pointerType || "mouse"; }}
        onPointerMove={e => {
          if (e.pointerType === "touch" || e.pointerType === "pen") return;
          const p = at(e);
          const i = columnAt(p.x, L, cw, gap, n), j = segAt(i, p.y);
          const pick = columnAt(p.x, L, cw, gap, n, true);
          setHover(cur => providersChartTipTransition(cur, { type: "hover_move", i, j, pick, x: p.x, y: p.y }).next);
        }}
        onPointerLeave={e => {
          if (e.pointerType === "touch" || e.pointerType === "pen") return;
          setHover(cur => providersChartTipTransition(cur, { type: "hover_leave" }).next);
        }}
        onClick={e => {
          const p = at(e);
          const i = columnAt(p.x, L, cw, gap, n), j = segAt(i, p.y);
          const pick = columnAt(p.x, L, cw, gap, n, true);
          const first = pickable(pick);
          if (lastPointerType.current === "touch" || lastPointerType.current === "pen") {
            const { next, openEpoch } = providersChartTipTransition(hover, {
              type: "touch_tap", i, j, pick, x: p.x, y: p.y, canPick: first !== null && !!onPick,
            });
            setHover(next);
            if (openEpoch && first !== null && onPick) onPick(first);
            return;
          }
          if (first !== null && onPick) onPick(first);
        }} />
    </g>
  );
  const first = chart.columns[0].label;
  const key = hatch("var(--sw-muted)");
  const fill = info && hover && hover.j >= 0 ? (() => { const sg = chart.columns[hover.i].segments[hover.j]; return bandFill(sg.kind, sg.band); })() : "";
  return (
    <div ref={wrapRef} className={s.chartWrap} style={{ width: w, height: h }}>
      <svg width={w} height={h} shapeRendering="crispEdges" className={s.chart} role="img"
        aria-label={`Template providers' share of blocks per difficulty epoch since ${first}`}>
        <defs>
          {[...patterns].map(([fill, id]) => (
            <pattern key={id} id={id} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="5" height="5" style={{ fill }} opacity="0.82" />
              <rect width="1" height="5" style={{ fill: "var(--sw-card)" }} opacity="0.30" />
            </pattern>
          ))}
        </defs>
        {cols}
        {selX !== null && (
          <rect x={selX - 2.5} y={top - 2.5} width={cw + 5} height={ch + 5} fill="none" stroke="var(--sw-text)" strokeWidth={1} pointerEvents="none" />
        )}
        {counts}
        <text x={0} y={top - 5} className={s.chartDim} {...svgTipAttrs("Fewest modelled operators needed for > 50% of blocks per epoch (range shows unplaced blocks and partially sharing pairs); hover or tap a count for > 1/3, margin, and coverage")}>
          &gt;50%
        </text>
        <line x1={L} x2={w} y1={y50} y2={y50} className={s.half} pointerEvents="none" />
        <text x={0} y={y50 + 4} className={s.halfText}>50%</text>
        <text x={L} y={axisY} className={s.chartDim}>since {first}</text>
        <text x={w} y={axisY} textAnchor="end" className={s.chartDim}>now</text>
        <rect x={keyX} y={keyY - 8} width={9} height={9} style={{ fill: key }} />
        <text x={keyX + 14} y={keyY} className={s.chartDim}>template not collected</text>
      </svg>
      {info && hover && (
        <ChartTip
          tipRef={tipRef}
          info={info}
          fill={fill}
          x={hover.x}
          y={hover.y}
          w={w}
          h={h}
          pick={!!onPick}
          pinned={hover.pinned}
          onOpenEpoch={pickedFirst !== null && onPick ? () => { setHover(null); onPick(pickedFirst); } : undefined}
        />
      )}
    </div>
  );
}

const sign = (d: number) => (d > 0 ? "+" : d < 0 ? "−" : "±");
const list = (xs: [string, number][], max: number) => {
  const shown = xs.slice(0, max).map(([p, c]) => `${p} ${fmt(c)}`).join(" · ");
  return xs.length > max ? `${shown} · +${xs.length - max} more` : shown;
};

/** The hover (or touch-pinned popover): the provider and its share of the epoch, how that moved, who is in it, and the epoch. */
function ChartTip({ tipRef, info, fill, x, y, w, h, pick, pinned, onOpenEpoch }: {
  tipRef: React.RefObject<HTMLDivElement | null>; info: SegmentInfo; fill: string;
  x: number; y: number; w: number; h: number; pick: boolean; pinned: boolean; onOpenEpoch?: () => void;
}) {
  // initial estimate before paint, refined with the tooltip's real box in useLayoutEffect so it stays strictly inside [0, w] × [0, h]
  const init = placeTip(x, y, Math.min(320, w), Math.min(180, h), w, h);
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el) return;
    const pos = placeTip(x, y, el.offsetWidth, el.offsetHeight, w, h);
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }, [x, y, w, h, info, tipRef]);
  const grouped = info.kind === "provider" && !info.notCollected && info.pools.length > 1;
  return (
    <div
      ref={tipRef}
      className={s.tip}
      style={{ left: init.left, top: init.top, pointerEvents: pinned ? "auto" : "none" }}
      role="tooltip"
    >
      <div className={s.tipHead}>
        <i style={{ backgroundColor: fill }} className={info.notCollected ? s.tipHatch : undefined} />
        <b>{info.name}</b>
        <span className={s.tipShare}>{info.share.toFixed(1)}%</span>
      </div>
      <div className={s.tipSub}>
        {fmt(info.n)} of {fmt(info.tot)} blocks
        {info.delta !== null && info.kind === "provider" && info.epoch !== null && <><br />{sign(info.delta)}{Math.abs(info.delta).toFixed(1)} pts from epoch {info.epoch - 1}</>}
      </div>
      {info.notCollected && <div className={s.tipNote}>Template not collected: credited to the pool these blocks paid</div>}
      {info.segmentFeedLosses.length > 0 && (
        <div className={s.tipBreakNote}>{feedLossNote(info.segmentFeedLosses)}</div>
      )}
      {info.kind === "several" && <div className={s.tipNote}>Transaction set matched several providers, none paying these pools</div>}
      {info.kind === "provider" && !info.notCollected && (
        <dl className={s.tipList}>
          <dt>{grouped ? "one provider for" : "pays"}</dt><dd>{list(info.pools, 4)}</dd>
          {info.feeds.length > 0 && <><dt>feeds</dt><dd>{info.feeds.join(", ")}</dd></>}
        </dl>
      )}
      {(info.notCollected || info.kind === "others" || info.kind === "several") && info.pools.length > 0 && (
        <dl className={s.tipList}><dt>{info.notCollected || info.kind === "several" ? "paid" : "providers"}</dt><dd>{list(info.pools, 5)}</dd></dl>
      )}
      {info.kind === "miner" && (
        <dl className={s.tipList}>
          {info.creators.length > 0 && <><dt>built by</dt><dd>{list(info.creators, 4)}</dd></>}
          {info.pools.length > 0 && <><dt>via</dt><dd>{list(info.pools, 3)}</dd></>}
        </dl>
      )}
      <div className={s.tipFoot}>
        Epoch {info.epoch ?? "–"}{info.dates ? ` · ${info.dates}` : ""}
        {info.coalition.k50.k !== null && (
          <>
            <br />
            &gt;50%: {countText(info.coalition.k50)} · &gt;⅓: {countText(info.coalition.k33)} operators
            {(() => {
              const m50 = marginText(info.coalition.k50, info.coalition.tot, "50%");
              return m50 ? <><br />{m50}</> : null;
            })()}
          </>
        )}
        {info.coalition.proven !== null && info.coalition.tot > 0 && (() => {
          const c = info.coalition;
          const unplaced = c.notCollected + c.several + c.unidentified;
          const parts = [`${((c.proven! / c.tot) * 100).toFixed(1)}% proven by exact match`];
          if (c.tiebreak && c.tiebreak > 0) parts.push(`${((c.tiebreak / c.tot) * 100).toFixed(1)}% tiebreak`);
          if (c.byName && c.byName > 0) parts.push(`${((c.byName / c.tot) * 100).toFixed(1)}% by name`);
          if (unplaced > 0) parts.push(`${((unplaced / c.tot) * 100).toFixed(1)}% unplaced`);
          return <><br />{parts.join(" · ")}</>;
        })()}
        {(() => {
          const shownPools = new Set(info.segmentFeedLosses.map(fl => fl.pool));
          const restLosses = info.feedLosses.filter(fl => !shownPools.has(fl.pool));
          return restLosses.length > 0 ? <><br /><span className={s.tipBreakFoot}>{feedLossNote(restLosses)}</span></> : null;
        })()}
        {pick && (
          <>
            <br />
            {pinned && onOpenEpoch ? (
              <button
                type="button"
                className={s.tipAct}
                style={{ background: "none", border: 0, padding: 0, font: "inherit", cursor: "pointer", textDecoration: "underline" }}
                onClick={onOpenEpoch}
              >
                open this epoch ›
              </button>
            ) : (
              <span className={s.tipAct}>click to open this epoch</span>
            )}
          </>
        )}
      </div>
    </div>
  );
}
