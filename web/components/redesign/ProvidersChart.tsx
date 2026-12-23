"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { columnStart, placeTip, segmentInfo, type ProviderChart, type Segment, type SegmentInfo } from "@/lib/homeProviders";
import { MINER_BUILT_COLOUR, poolColour, poolFill } from "@/lib/poolPalette";
import { columnAt, pathsByKey, type Box } from "@/lib/svgBands";
import s from "./home/Home.module.css";

// The Template providers chart (lib/homeProviders.ts), one component for the Home tile (./home/ProvidersTile.tsx) and
// the Template providers page (./ProvidersPage.tsx): one stacked bar per difficulty epoch since the data starts, each
// provider in its own fixed colour (lib/poolPalette.ts), blocks whose template we didn't collect hatched in the colour
// of the pool they paid, a dashed 50% line, and the fewest providers above half written where it changes. Details in
// the hovers. The page passes `selected` and `onPick`: a column is then clickable and the selected one outlined.
// Colours come from the --home-* variables of home/Home.module.css's .page.

const fmt = (n: number) => n.toLocaleString("en-US");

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
  if (kind === "unidentified") return "var(--home-unid)";
  return "var(--home-others)";
}

export default function ProvidersChart({ chart, w, h, selected = null, onPick }: {
  chart: ProviderChart; w: number; h: number;
  /** The selected epoch's first height (outlined), and what a click on a column does. */
  selected?: number | null; onPick?: (first: number) => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [hover, setHover] = useState<{ i: number; j: number; pick: number; x: number; y: number } | null>(null);
  const n = chart.columns.length;
  if (!n || w < 120 || h < 80) return null;
  const L = 30, gap = n > 60 ? 1 : 2, top = 16, ch = h - top - 20;
  const cw = Math.max(1, (w - L - gap * (n - 1)) / n);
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
  const counts: React.ReactNode[] = [];
  let prevK: number | null = null;
  let selX: number | null = null;
  chart.columns.forEach((c, i) => {
    const x = L + i * (cw + gap);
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
    if (c.k !== null && c.k !== prevK) {
      counts.push(<text key={`k${i}`} x={x} y={top - 5} className={s.chartDim}><title>{`${c.title}\nthe fewest template providers that built more than half of these blocks: ${c.k}`}</title>{c.k}</text>);
    }
    prevK = c.k;
  });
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
  const cols = (
    <g key="cols">
      {[...paths].map(([fill, d]) => <path key={fill} d={d} style={{ fill }} />)}
      {/* the column a click would pick, dimmed as a hovered column was (0.8 opacity over the card) */}
      {hoverPick >= 0 && (
        <rect x={L + hoverPick * (cw + gap)} y={top} width={cw} height={ch} style={{ fill: "var(--sw-card)" }} opacity={0.2} pointerEvents="none" />
      )}
      {/* the hovered pool's bar, outlined */}
      {hover && hover.j >= 0 && segBoxes[hover.i]?.[hover.j] && (() => { const b = segBoxes[hover.i][hover.j];
        return <rect x={b.x + 0.5} y={b.y + 0.5} width={Math.max(0, b.w - 1)} height={Math.max(0, b.h - 1)} fill="none"
          style={{ stroke: "var(--sw-text)" }} strokeWidth={1} pointerEvents="none" />; })()}
      <rect x={L - gap / 2} y={top} width={Math.max(0, w - L + gap / 2)} height={ch} fill="transparent"
        className={hoverPick >= 0 ? s.pickCol : undefined}
        onPointerMove={e => {
          const p = at(e);
          const i = columnAt(p.x, L, cw, gap, n), j = segAt(i, p.y);
          const pick = columnAt(p.x, L, cw, gap, n, true);
          setHover({ i, j, pick, x: p.x, y: p.y });
        }}
        onPointerLeave={() => setHover(null)}
        onClick={e => {
          const first = pickable(columnAt(at(e).x, L, cw, gap, n, true));
          if (first !== null && onPick) onPick(first);
        }} />
    </g>
  );
  const y50 = top + ch / 2, ky = h - 4;
  // the key between the axis labels; on a narrow chart, at the top right instead (the labels would overlap it)
  const narrow = w < 480;
  const kx = narrow ? w - 140 : L + (w - L) / 2 - 70, kyy = narrow ? top - 5 : ky;
  const first = chart.columns[0].label;
  const key = hatch("var(--sw-muted)");
  const fill = info && hover && hover.j >= 0 ? (() => { const sg = chart.columns[hover.i].segments[hover.j]; return bandFill(sg.kind, sg.band); })() : "";
  return (
    <div className={s.chartWrap} style={{ width: w, height: h }}>
      <svg width={w} height={h} shapeRendering="crispEdges" className={s.chart} role="img"
        aria-label={`Template providers' share of blocks per difficulty epoch since ${first}`}>
        <defs>
          {[...patterns].map(([fill, id]) => (
            <pattern key={id} id={id} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="4" height="4" style={{ fill }} />
              <rect width="1" height="4" style={{ fill: "var(--sw-card)" }} opacity="0.45" />
            </pattern>
          ))}
        </defs>
        {cols}
        {selX !== null && (
          <rect x={selX - 2.5} y={top - 2.5} width={cw + 5} height={ch + 5} fill="none" stroke="var(--sw-text)" strokeWidth={1} pointerEvents="none" />
        )}
        {counts}
        <text x={0} y={top - 5} className={s.chartDim}>
          <title>Fewest template providers needed to reach 50% of blocks in each epoch</title>
          ≥50%
        </text>
        <line x1={L} x2={w} y1={y50} y2={y50} className={s.half} pointerEvents="none" />
        <text x={0} y={y50 + 4} className={s.halfText}>50%</text>
        <text x={L} y={ky} className={s.chartDim}>since {first}</text>
        <text x={w} y={ky} textAnchor="end" className={s.chartDim}>now</text>
        <rect x={kx} y={kyy - 8} width={9} height={9} style={{ fill: key }} />
        <text x={kx + 14} y={kyy} className={s.chartDim}>template not collected</text>
      </svg>
      {info && hover && <ChartTip info={info} fill={fill} x={hover.x} y={hover.y} w={w} h={h} pick={!!onPick} />}
    </div>
  );
}

const sign = (d: number) => (d > 0 ? "+" : d < 0 ? "−" : "±");
const list = (xs: [string, number][], max: number) => {
  const shown = xs.slice(0, max).map(([p, c]) => `${p} ${fmt(c)}`).join(" · ");
  return xs.length > max ? `${shown} · +${xs.length - max} more` : shown;
};

/** The hover: the provider and its share of the epoch, how that moved, who is in it, and the epoch. */
function ChartTip({ info, fill, x, y, w, h, pick }: { info: SegmentInfo; fill: string; x: number; y: number; w: number; h: number; pick: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  // initial estimate before paint, refined with the tooltip's real box in useLayoutEffect so it stays strictly inside [0, w] × [0, h]
  const init = placeTip(x, y, Math.min(320, w), Math.min(180, h), w, h);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pos = placeTip(x, y, el.offsetWidth, el.offsetHeight, w, h);
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }, [x, y, w, h, info]);
  const grouped = info.kind === "provider" && !info.notCollected && info.pools.length > 1;
  return (
    <div ref={ref} className={s.tip} style={{ left: init.left, top: init.top }} role="tooltip">
      <div className={s.tipHead}>
        <i style={{ background: fill }} className={info.notCollected ? s.tipHatch : undefined} />
        <b>{info.name}</b>
        <span className={s.tipShare}>{info.share.toFixed(1)}%</span>
      </div>
      <div className={s.tipSub}>
        {fmt(info.n)} of {fmt(info.tot)} blocks
        {info.delta !== null && info.kind === "provider" && info.epoch !== null && <><br />{sign(info.delta)}{Math.abs(info.delta).toFixed(1)} pts from epoch {info.epoch - 1}</>}
      </div>
      {info.notCollected && <div className={s.tipNote}>Template not collected: credited to the pool these blocks paid</div>}
      {info.kind === "provider" && !info.notCollected && (
        <dl className={s.tipList}>
          <dt>{grouped ? "one provider for" : "pays"}</dt><dd>{list(info.pools, 4)}</dd>
          {info.feeds.length > 0 && <><dt>feeds</dt><dd>{info.feeds.join(", ")}</dd></>}
        </dl>
      )}
      {(info.notCollected || info.kind === "others") && info.pools.length > 0 && (
        <dl className={s.tipList}><dt>{info.notCollected ? "paid" : "providers"}</dt><dd>{list(info.pools, 5)}</dd></dl>
      )}
      {info.kind === "miner" && (
        <dl className={s.tipList}>
          {info.creators.length > 0 && <><dt>built by</dt><dd>{list(info.creators, 4)}</dd></>}
          {info.pools.length > 0 && <><dt>via</dt><dd>{list(info.pools, 3)}</dd></>}
        </dl>
      )}
      <div className={s.tipFoot}>
        Epoch {info.epoch ?? "–"}{info.dates ? ` · ${info.dates}` : ""}
        {info.k !== null && <><br />fewest providers above half: {info.k}</>}
        {pick && <><br /><span className={s.tipAct}>click to open this epoch</span></>}
      </div>
    </div>
  );
}
