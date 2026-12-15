"use client";

import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { GroupColumn } from "@/lib/templateProviders";
import { providerChart, type Segment } from "@/lib/homeProviders";
import { MINER_BUILT_COLOUR, poolColour, poolFill } from "@/lib/poolPalette";
import s from "./Home.module.css";

// The Template providers tile on the redesign's Home (#478): one stacked bar per difficulty epoch since the data
// starts (lib/homeProviders.ts), each provider in its own fixed colour, blocks whose template we didn't collect
// hatched in the colour of the pool they paid, a dashed 50% line, and the fewest providers above half written where
// it changes. Details in the hovers.

const fmt = (n: number) => n.toLocaleString("en-US");

function useBox<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setBox({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, ...box };
}

function fillOf(seg: Segment): string {
  if (seg.kind === "provider") return poolFill(poolColour(seg.band));
  if (seg.kind === "miner") return `var(--home-miner, ${MINER_BUILT_COLOUR})`;
  if (seg.kind === "unidentified") return "var(--home-unid)";
  return "var(--home-others)";
}

function Chart({ columns, w, h }: { columns: readonly GroupColumn[]; w: number; h: number }) {
  const chart = useMemo(() => providerChart(columns), [columns]);
  const n = chart.columns.length;
  if (!n || w < 120 || h < 80) return null;
  const L = 30, gap = n > 60 ? 1 : 2, top = 16, ch = h - top - 20;
  const cw = Math.max(1, (w - L - gap * (n - 1)) / n);
  // one hatch pattern per fill: the fill with thin card-coloured diagonal lines
  const patterns = new Map<string, string>();
  const hatch = (fill: string) => {
    if (!patterns.has(fill)) patterns.set(fill, `hp${patterns.size}`);
    return `url(#${patterns.get(fill)})`;
  };
  const rects: React.ReactNode[] = [];
  const counts: React.ReactNode[] = [];
  let prevK: number | null = null;
  chart.columns.forEach((c, i) => {
    const x = L + i * (cw + gap);
    let y = top + ch;
    c.segments.forEach((seg, j) => {
      const hh = (seg.n / c.tot) * ch;
      y -= hh;
      const fill = fillOf(seg);
      const name = seg.kind === "miner" ? "miner-built templates" : seg.band;
      rects.push(
        <rect key={`${i}-${j}`} x={x} y={y} width={cw} height={hh} style={{ fill: seg.notCollected ? hatch(fill) : fill }}>
          <title>{`${c.title}\n${name}: ${((seg.n / c.tot) * 100).toFixed(1)}% (${fmt(seg.n)} of ${fmt(c.tot)} blocks)${seg.notCollected ? ", template not collected: credited to the pool the blocks paid" : ""}`}</title>
        </rect>,
      );
    });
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
      {rects}
      {counts}
      <line x1={L} x2={w} y1={y50} y2={y50} className={s.half} />
      <text x={0} y={y50 + 4} className={s.halfText}>50%</text>
      <text x={L} y={ky} className={s.chartDim}>since {first}</text>
      <text x={w} y={ky} textAnchor="end" className={s.chartDim}>now</text>
      <rect x={kx} y={kyy - 8} width={9} height={9} style={{ fill: key }} />
      <text x={kx + 14} y={kyy} className={s.chartDim}>template not collected</text>
    </svg>
  );
}

function ProvidersTile({ columns, error }: { columns: readonly GroupColumn[] | null; error: string | null }) {
  const { ref: boxRef, w: boxW, h: boxH } = useBox<HTMLDivElement>();
  return (
    <section className={`${s.card} ${s.providers}`} aria-label="Template providers">
      <div className={s.cardHead}>
        <h2>Template providers</h2>
        <Link href="/providers" className={s.more} title="Template providers">›</Link>
      </div>
      <div className={s.chartBox} ref={boxRef}>
        {columns ? <Chart columns={columns} w={boxW} h={boxH} />
          : <p className={s.note}>{error ?? "Loading template providers…"}</p>}
      </div>
    </section>
  );
}

export default memo(ProvidersTile);
