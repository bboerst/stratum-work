"use client";

import React, { useEffect, useId, useState } from "react";
import { columnStart, type ProviderChart, type Segment } from "@/lib/homeProviders";
import { MINER_BUILT_COLOUR, poolColour, poolFill } from "@/lib/poolPalette";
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
  const cols: React.ReactNode[] = [];
  const counts: React.ReactNode[] = [];
  let prevK: number | null = null;
  let selX: number | null = null;
  chart.columns.forEach((c, i) => {
    const x = L + i * (cw + gap);
    const first = columnStart(c.label);
    if (first !== null && first === selected) selX = x;
    let y = top + ch;
    const rects = c.segments.map((seg, j) => {
      const hh = (seg.n / c.tot) * ch;
      y -= hh;
      const fill = bandFill(seg.kind, seg.band);
      const name = seg.kind === "miner" ? "miner-built templates" : seg.band;
      return (
        <rect key={j} x={x} y={y} width={cw} height={hh} style={{ fill: seg.notCollected ? hatch(fill) : fill }}>
          <title>{`${c.title}\n${name}: ${((seg.n / c.tot) * 100).toFixed(1)}% (${fmt(seg.n)} of ${fmt(c.tot)} blocks)${seg.notCollected ? ", template not collected: credited to the pool the blocks paid" : ""}`}</title>
        </rect>
      );
    });
    cols.push(onPick && first !== null ? (
      <g key={i} className={s.pickCol} onClick={() => onPick(first)}>
        <rect x={x - gap / 2} y={top} width={cw + gap} height={ch} fill="transparent" />
        {rects}
      </g>
    ) : <g key={i}>{rects}</g>);
    if (c.k !== null && c.k !== prevK) {
      counts.push(<text key={`k${i}`} x={x} y={top - 5} className={s.chartDim}><title>{`${c.title}\nthe fewest template providers that built more than half of these blocks: ${c.k}`}</title>{c.k}</text>);
    }
    prevK = c.k;
  });
  const y50 = top + ch / 2, ky = h - 4;
  // the key between the axis labels; on a narrow chart, at the top right instead (the labels would overlap it)
  const narrow = w < 480;
  const kx = narrow ? w - 140 : L + (w - L) / 2 - 70, kyy = narrow ? top - 5 : ky;
  const first = chart.columns[0].label;
  const key = hatch("var(--sw-muted)");
  return (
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
      <line x1={L} x2={w} y1={y50} y2={y50} className={s.half} pointerEvents="none" />
      <text x={0} y={y50 + 4} className={s.halfText}>50%</text>
      <text x={L} y={ky} className={s.chartDim}>since {first}</text>
      <text x={w} y={ky} textAnchor="end" className={s.chartDim}>now</text>
      <rect x={kx} y={kyy - 8} width={9} height={9} style={{ fill: key }} />
      <text x={kx + 14} y={kyy} className={s.chartDim}>template not collected</text>
    </svg>
  );
}
