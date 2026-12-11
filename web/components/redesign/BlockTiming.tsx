"use client";

import React, { useState } from "react";
import type { EmptyFirst, FirstTemplates } from "@/lib/blockPage";
import { AXIS_MIN_MS, linearTicks, logAxis, logGrid, shortSpan, tickLabel } from "@/lib/blockPage";
import { useElementWidth } from "@/visuals/framework/useElementWidth";
import b from "./BlockPage.module.css";

// The Block page's timing (#459; docs/methodology.md, "The Block page"): per feed, its first template at the height and
// its first with transactions, after the earliest reliable feed's first template (receive times, not latency adjusted);
// and how long the feeds whose first template was empty sent only empty ones. Plain SVG charts with gridlines at 1, 2
// and 5 of each step, so a value can be read off the axis; hovering (or tapping) a row reads it out exactly. One
// encoding for every feed; the names are labels only.

const fmt = (n: number) => n.toLocaleString("en-US");
const CLOCKS = "Two of our machines' clocks can differ by about 11 ms (up to 36 ms), so a difference under that isn't meaningful.";
const ROW = 22;
const AXIS = 24;
/** Approximate width of one character of the chart's labels (monospace, 12 px). */
const CH = 7.3;

/** Of labels at x positions (left to right), the ones that don't overlap the one kept before them. */
function spaced<T>(items: readonly T[], x: (t: T) => number, text: (t: T) => string): T[] {
  const out: T[] = [];
  let right = -Infinity;
  for (const it of items) {
    const w = text(it).length * 6.6 + 10;
    const first = out.length === 0;   // the first label is anchored at its start, the others at their middle
    const left = x(it) - (first ? 0 : w / 2);
    if (left < right) continue;
    out.push(it);
    right = x(it) + (first ? w : w / 2);
  }
  return out;
}

const fit = (name: string, px: number) => {
  const n = Math.max(3, Math.floor(px / CH));
  return name.length <= n ? name : `${name.slice(0, n - 1)}…`;
};

function columns(width: number) {
  const narrow = width < 640;
  const label = narrow ? 84 : 136;
  const value = narrow ? 64 : 176;
  return { narrow, label, value, x0: label + 8, x1: Math.max(label + 60, width - value - 8) };
}

function readout(r: FirstTemplates["rows"][number], h: number): string {
  const first = r.firstMs === 0 ? "first template was the earliest" : `first template +${shortSpan(r.firstMs)}`;
  const tx = r.emptyMs === null ? "it was empty, and so was every later one"
    : r.emptyMs > 0 ? `it was empty; first with transactions +${shortSpan(r.withTxMs as number)} (${shortSpan(r.emptyMs)} later)`
    : "it carried transactions";
  const usual = r.usualFirstMs !== null ? ` · usually first +${shortSpan(r.usualFirstMs)}${r.usualEmptyMs ? `, empty for ${shortSpan(r.usualEmptyMs)}` : ""}` : "";
  return `${r.feed} at ${fmt(h)}: ${first}; ${tx}${usual}`;
}

/** Time to first template: one row per reliable feed, on a log axis; the feeds connected mid-height listed below. */
export function FirstTemplateChart({ data, height }: { data: FirstTemplates; height: number }) {
  const { ref, width } = useElementWidth<HTMLDivElement>(900);
  const [hover, setHover] = useState<{ row: number | null; ms: number | null }>({ row: null, ms: null });
  if (data.rows.length === 0) {
    return (
      <p className={b.msg}>
        {data.midHeight.length
          ? "Every feed's collector may have connected after this height started (no template from it at the height before), so no first template can be placed."
          : "No templates were collected for this height."}
      </p>
    );
  }
  const c = columns(width);
  const max = Math.max(...data.rows.map(r => Math.max(r.firstMs, r.withTxMs ?? 0, r.usualFirstMs ?? 0)));
  const ax = logAxis(max);
  const X = (ms: number) => c.x0 + (ax.x(ms) / 100) * (c.x1 - c.x0);
  const msAt = (px: number) => AXIS_MIN_MS * (ax.topMs / AXIS_MIN_MS) ** Math.min(1, Math.max(0, (px - c.x0) / (c.x1 - c.x0)));
  const grid = logGrid(ax.topMs);
  // label every gridline when they have room, else the decades only
  const tickText = (ms: number) => (ms === AXIS_MIN_MS ? `≤ ${tickLabel(ms)}` : tickLabel(ms));
  // the decades first, then the 2s and 5s where they fit
  const majors = spaced(grid.filter(g => g.major), g => X(g.ms), g => tickText(g.ms));
  const half = (ms: number) => (tickText(ms).length * 6.6 + 10) / 2;
  const labelled = [...majors];
  for (const g of grid) {
    if (g.major) continue;
    const mid = (ms: number) => X(ms) + (ms === AXIS_MIN_MS ? half(ms) : 0);
    if (labelled.every(k => Math.abs(mid(k.ms) - mid(g.ms)) > half(k.ms) + half(g.ms))) labelled.push(g);
  }
  const h = data.rows.length * ROW + AXIS + 4;
  const sel = hover.row !== null ? data.rows[hover.row] : null;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const row = Math.floor((py - 2) / ROW);
    setHover({ row: row >= 0 && row < data.rows.length ? row : null, ms: px >= c.x0 && px <= c.x1 ? msAt(px) : null });
  };

  return (
    <div className={b.body} ref={ref}>
      <p className={b.readout} aria-live="polite">
        {sel ? readout(sel, height) : "Hover or tap a row for its exact times."}
      </p>
      <svg width={width} height={h} className={b.chart} onPointerMove={onMove} onPointerDown={onMove}
        onPointerLeave={() => setHover({ row: null, ms: null })} role="img"
        aria-label={`Time to first template at ${fmt(height)}, per feed, on a log time axis`}>
        {grid.map(g => (
          <line key={g.ms} x1={X(g.ms)} x2={X(g.ms)} y1={0} y2={h - AXIS} className={g.major ? b.gridMajor : b.gridMinor} />
        ))}
        {labelled.map(g => (
          <text key={g.ms} x={X(g.ms)} y={h - AXIS + 15} className={b.tick} textAnchor={g.ms === AXIS_MIN_MS ? "start" : "middle"}>
            {tickText(g.ms)}
          </text>
        ))}
        {data.rows.map((r, i) => {
          const y = 2 + i * ROW + ROW / 2;
          const empty = r.emptyMs !== 0;
          const end = r.withTxMs ?? ax.topMs;
          return (
            <g key={r.feed} className={hover.row === i ? b.rowOn : undefined}>
              {hover.row === i && <rect x={0} y={y - ROW / 2} width={width} height={ROW} className={b.rowBg} />}
              <text x={0} y={y + 4} className={b.name}>{fit(r.feed, c.label)}</text>
              <title>{`${readout(r, height)}. ${CLOCKS}`}</title>
              <line x1={c.x0} x2={X(r.firstMs)} y1={y} y2={y} className={b.lead} />
              {empty && <rect x={X(r.firstMs)} y={y - 4} width={Math.max(1, X(end) - X(r.firstMs))} height={8} className={r.withTxMs === null ? b.spanOpen : b.span} />}
              {r.usualFirstMs !== null && <line x1={X(r.usualFirstMs)} x2={X(r.usualFirstMs)} y1={y - 8} y2={y + 8} className={b.usualMk} />}
              {empty && <circle cx={X(r.firstMs)} cy={y} r={4.5} className={b.mkEmpty} />}
              {r.withTxMs !== null && <circle cx={X(r.withTxMs)} cy={y} r={4.5} className={b.mkTx} />}
              <text x={width} y={y + 4} textAnchor="end" className={b.val}>
                {r.firstMs === 0 ? "first" : `+${shortSpan(r.firstMs)}`}
                {c.narrow ? null : r.emptyMs === null ? <tspan className={b.valDim}> → none</tspan>
                  : r.emptyMs > 0 ? <tspan className={b.valDim}> → +{shortSpan(r.withTxMs as number)}</tspan> : null}
              </text>
            </g>
          );
        })}
        {hover.ms !== null && (
          <g pointerEvents="none">
            <line x1={X(hover.ms)} x2={X(hover.ms)} y1={0} y2={h - AXIS} className={b.guide} />
            <rect x={X(hover.ms) - 34} y={h - AXIS + 3} width={68} height={16} className={b.guideBox} />
            <text x={X(hover.ms)} y={h - AXIS + 15} textAnchor="middle" className={b.guideText}>+{shortSpan(hover.ms)}</text>
          </g>
        )}
      </svg>
      {data.midHeight.length > 0 && (
        <p className={b.mid} title="We have no template from these feeds at the height before: our collector may have connected after this height started, so their first template here is only an upper bound.">
          Connected mid-height, not placed ({data.midHeight.length}): {data.midHeight.join(", ")}
        </p>
      )}
    </div>
  );
}

export function FirstTemplateLegend() {
  return (
    <div className={b.legend}>
      <span><svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4.5" className={b.mkEmpty} /></svg>Empty template</span>
      <span><svg width="20" height="12" aria-hidden="true"><rect x="0" y="2" width="20" height="8" className={b.span} /></svg>Only empty templates</span>
      <span><svg width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4.5" className={b.mkTx} /></svg>With transactions</span>
      <span title="The feed's median over the 20 heights before"><svg width="6" height="14" aria-hidden="true"><line x1="3" x2="3" y1="0" y2="14" className={b.usualMk} /></svg>Usual</span>
    </div>
  );
}

/** Empty templates first: how long each such feed sent only empty templates, as bars on a linear axis. */
export function EmptyFirstBars({ data, height }: { data: EmptyFirst; height: number }) {
  const { ref, width } = useElementWidth<HTMLDivElement>(900);
  const [hover, setHover] = useState<number | null>(null);
  if (data.rows.length === 0 && data.onlyEmpty.length === 0) {
    return <p className={b.msg}>No feed&apos;s first template for {fmt(height)} was empty{data.of ? ` (of ${data.of} feeds placed)` : ""}.</p>;
  }
  const c = columns(width);
  const vw = width < 640 ? 64 : 80;
  const x1 = width - vw - 8;
  const { topMs, ticks } = linearTicks(Math.max(data.maxMs, ...data.rows.map(r => r.usualEmptyMs ?? 0)), c.narrow ? 2 : 5);
  const X = (ms: number) => c.x0 + (Math.min(ms, topMs) / topMs) * (x1 - c.x0);
  const h = data.rows.length * ROW + AXIS + 4;
  const sel = hover !== null ? data.rows[hover] : null;
  return (
    <div className={b.body} ref={ref}>
      {data.rows.length > 0 && (
        <>
          <p className={b.readout} aria-live="polite">
            {sel ? `${sel.feed} at ${fmt(height)}: only empty templates for ${shortSpan(sel.emptyMs)}${sel.usualEmptyMs !== null ? ` · usually ${sel.usualEmptyMs ? shortSpan(sel.usualEmptyMs) : "none"}` : ""}`
              : `${data.rows.length} of ${data.of} feeds placed sent an empty template first. Hover or tap a row for its exact time.`}
          </p>
          <svg width={width} height={h} className={b.chart} role="img" aria-label={`How long each feed sent only empty templates at ${fmt(height)}`}
            onPointerMove={e => { const row = Math.floor((e.clientY - e.currentTarget.getBoundingClientRect().top - 2) / ROW); setHover(row >= 0 && row < data.rows.length ? row : null); }}
            onPointerDown={e => { const row = Math.floor((e.clientY - e.currentTarget.getBoundingClientRect().top - 2) / ROW); setHover(row >= 0 && row < data.rows.length ? row : null); }}
            onPointerLeave={() => setHover(null)}>
            {ticks.map((t, i) => (
              <g key={t}>
                <line x1={X(t)} x2={X(t)} y1={0} y2={h - AXIS} className={i === 0 ? b.gridMajor : b.gridMinor} />
                <text x={X(t)} y={h - AXIS + 15} textAnchor={i === 0 ? "start" : "middle"} className={b.tick}>{tickLabel(t)}</text>
              </g>
            ))}
            {data.rows.map((r, i) => {
              const y = 2 + i * ROW + ROW / 2;
              return (
                <g key={r.feed}>
                  {hover === i && <rect x={0} y={y - ROW / 2} width={width} height={ROW} className={b.rowBg} />}
                  <title>{`${r.feed}: its first template for ${fmt(height)} was empty (coinbase only); its first with transactions came ${shortSpan(r.emptyMs)} later. What made it send empty work first isn't recorded.`}</title>
                  <text x={0} y={y + 4} className={b.name}>{fit(r.feed, c.label)}</text>
                  <rect x={c.x0} y={y - 5} width={Math.max(1, X(r.emptyMs) - c.x0)} height={10} className={b.bar} />
                  {r.usualEmptyMs ? <line x1={X(r.usualEmptyMs)} x2={X(r.usualEmptyMs)} y1={y - 8} y2={y + 8} className={b.usualMk} /> : null}
                  <text x={width} y={y + 4} textAnchor="end" className={b.val}>{shortSpan(r.emptyMs)}</text>
                </g>
              );
            })}
          </svg>
        </>
      )}
      {data.onlyEmpty.length > 0 && (
        <p className={b.mid}>Only empty templates at this height: {data.onlyEmpty.join(", ")}</p>
      )}
    </div>
  );
}
