"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import * as d3 from "d3";
import type { OffMempoolView } from "../framework/data";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGateHandle } from "@/lib/perfReady";
import { BlockTip, COMBINED_CAVEAT_TIP, CoverageFooter, pct, useDwellPositions, viewEmpty } from "./shared";
import { jitter, offMempoolLayout, providerRows, type OffPoint } from "./selectors";

const ROW = 26;
const TOP = 20;               // the share axis labels
const R = 2.5;
const LABEL_W = 150;          // provider names, left
const SUM_W = 156;            // share, block count, and gap indicator, right
const SUM_W_NARROW = 136;
const NARROW = 560;

const blocksLabel = (n: number) => `${n.toLocaleString("en-US")} block${n === 1 ? "" : "s"}`;

function rowDotY(i: number, h: number, narrow: boolean): number {
  const rowH = narrow ? ROW + 16 : ROW;
  return TOP + i * rowH + (narrow ? 16 : 0) + ROW / 2 + jitter(h) * (ROW / 2 - R - 2);
}

interface ActiveDot {
  p: OffPoint;
  x: number;
  y: number;
  row: number;
}

/**
 * One row per template provider (grouped as on the Template providers page), a dot per measured block at its
 * off-mempool share, jittered within the row; on the right the provider's share over all its measured blocks plus
 * visible no-data/gap indicators (never 0%). Neutral uniform encoding for every row; hover or tap a dot for details.
 */
export default function ByProvider({ view, instanceKey }: { view: OffMempoolView; instanceKey: string }) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const setPerfReady = usePerfGateHandle("off-mempool");
  const canvas = useRef<HTMLCanvasElement>(null);
  const rows = useMemo(() => providerRows(view.rows, view.rowProvider, view.providers), [view.rows, view.rowProvider, view.providers]);
  const { coverage } = useMemo(() => offMempoolLayout(view.rows), [view.rows]);
  const narrow = width < NARROW;
  const labelW = narrow ? 0 : LABEL_W;
  const sumW = narrow ? SUM_W_NARROW : SUM_W;
  const rowH = narrow ? ROW + 16 : ROW;             // narrow: the name sits above the dots
  const innerW = Math.max(120, width - labelW - sumW);
  const height = TOP + rows.length * rowH + 4;
  const x = useMemo(() => d3.scaleLinear().domain([0, 1]).range([R + 1, innerW - R - 1]), [innerW]);
  const [hover, setHover] = useState<ActiveDot | null>(null);
  const [pinned, setPinned] = useState<ActiveDot | null>(null);
  const active = pinned ?? hover;
  const positions = useDwellPositions(active?.p ?? null);

  const hasChart = !view.loading && !view.error && view.recordFrom !== null && rows.length > 0;

  useEffect(() => {
    if (view.loading) {
      setPerfReady(false);
      return;
    }
    if (!hasChart) {
      setPerfReady(true);
      return;
    }
    const c = canvas.current;
    if (!c || width <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(innerW * dpr);
    c.height = Math.round(height * dpr);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerW, height);
    ctx.fillStyle = getComputedStyle(c).color;
    ctx.globalAlpha = 0.6;
    ctx.beginPath();
    rows.forEach((r, i) => {
      for (const p of r.points) {
        const cx = x(p.share);
        const cy = rowDotY(i, p.height, narrow);
        ctx.moveTo(cx + R, cy);
        ctx.arc(cx, cy, R, 0, 2 * Math.PI);
      }
    });
    ctx.fill();
    setPerfReady(true);
  }, [view.loading, hasChart, rows, x, width, innerW, height, narrow, setPerfReady]);

  const empty = viewEmpty(view);
  if (empty !== null) return <div ref={ref} className="w-full">{empty}</div>;
  if (rows.length === 0) return <div ref={ref} className="w-full"><VisualMessage>No blocks in this range yet.</VisualMessage></div>;

  const hitTest = (e: React.MouseEvent<SVGRectElement>, radius: number): ActiveDot | null => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top + TOP;
    const i = Math.floor((py - TOP) / rowH);
    const row = rows[i];
    let best: OffPoint | null = null;
    let bestD = radius * radius;
    for (const p of row?.points ?? []) {
      const dx = x(p.share) - px;
      const dy = rowDotY(i, p.height, narrow) - py;
      const d = dx * dx + dy * dy;
      if (d <= bestD) { bestD = d; best = p; }
    }
    return best ? { p: best, x: x(best.share), y: rowDotY(i, best.height, narrow), row: i } : null;
  };

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    if (pinned) return;
    setHover(hitTest(e, 8));
  };

  const onClick = (e: React.MouseEvent<SVGRectElement>) => {
    const hit = hitTest(e, 14);
    if (!hit) { setPinned(null); return; }
    setPinned((prev) => (prev?.p.height === hit.p.height ? null : hit));
  };

  const descId = `${instanceKey}-prov-desc`;
  const recordStarts = view.fromHeight !== null && view.recordFrom !== null && view.recordFrom > view.fromHeight;
  const activeRow = active ? rows[active.row] : undefined;

  return (
    <div ref={ref} className="relative w-full">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-sky-500 align-middle" />measured block</span>
        <span>
          <span className="mr-1 inline-block h-1.5 w-3 rounded-sm bg-muted-foreground/45 align-middle" />
          no data{coverage.noData > 0 ? ` (${coverage.noData.toLocaleString("en-US")})` : ""}
        </span>
        {!view.policySplit && (
          <span className="underline decoration-dotted underline-offset-2" {...tipAttrs(COMBINED_CAVEAT_TIP)}>
            combined: includes below default relay policy (not yet split)
          </span>
        )}
        {!view.resyncChecked && (
          <span className="text-amber-600 dark:text-amber-400">checking recorder resyncs…</span>
        )}
        {recordStarts && <span>record starts at {view.recordFrom!.toLocaleString("en-US")}</span>}
      </div>
      <div className="relative" style={{ height }}>
        <canvas ref={canvas} className="absolute top-0 text-sky-500" aria-hidden style={{ left: labelW, width: innerW, height }} />
        <svg width={width} height={height} role="img" aria-labelledby={descId} className="absolute left-0 top-0">
          <desc id={descId}>
            Off-mempool share of each block by template provider (combined total including below-default-relay-policy transactions):{" "}
            {rows.map((r) => `${r.name} ${r.pooled === null ? "no data" : pct(r.pooled)} (${r.points.length}/${r.blocks} measured)`).join(", ")}.
          </desc>
          <g transform={`translate(${labelW},0)`} className="text-muted-foreground">
            {(narrow ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((v) => (
              <g key={v}>
                <line x1={x(v)} x2={x(v)} y1={TOP - 4} y2={height - 4} stroke="currentColor" strokeOpacity={0.15} />
                <text x={x(v)} y={12} textAnchor={v === 0 ? "start" : v === 1 ? "end" : "middle"} fontSize={11} fill="currentColor">
                  {v * 100}%
                </text>
              </g>
            ))}
          </g>
          {rows.map((r, i) => {
            const top = TOP + i * rowH;
            const mid = top + (narrow ? 16 : 0) + ROW / 2;
            const tip =
              `${r.name}: ${r.points.length.toLocaleString("en-US")} of ${r.blocks.toLocaleString("en-US")} blocks measured` +
              (r.noDataBlocks > 0 ? ` (${r.noDataBlocks.toLocaleString("en-US")} no data — excluded from share, never 0%)` : "") +
              (r.pooled !== null ? `, pooled ${pct(r.pooled)}` : "") +
              (r.pools.length > 0 ? `\nPools: ${r.pools.join(", ")}` : "");
            const gapTip = `${r.noDataBlocks.toLocaleString("en-US")} of ${r.blocks.toLocaleString("en-US")} blocks have no data (missed, unchecked, after a gap, or coinbase-only) and never count as 0%`;
            return (
              <g key={r.name} className="text-muted-foreground">
                {i > 0 && <line x1={0} x2={width} y1={top} y2={top} stroke="currentColor" strokeOpacity={0.08} />}
                {r.pooled === null && (
                  <line
                    x1={labelW + 4}
                    x2={labelW + innerW - 4}
                    y1={mid}
                    y2={mid}
                    stroke="currentColor"
                    strokeOpacity={0.3}
                    strokeWidth={3}
                    strokeDasharray="4 4"
                    {...svgTipAttrs(gapTip)}
                  />
                )}
                <text
                  x={narrow ? 0 : labelW - 10}
                  y={narrow ? top + 12 : mid + 4}
                  textAnchor={narrow ? "start" : "end"}
                  fontSize={12}
                  className={r.kind === "producer" || r.kind === "miner" ? "fill-foreground" : ""}
                  fill="currentColor"
                  {...svgTipAttrs(tip)}
                >
                  {r.name.length > 20 && !narrow ? `${r.name.slice(0, 19)}…` : r.name}
                </text>
                <text x={labelW + innerW + 10} y={mid + 4} fontSize={11} fill="currentColor" className="tabular-nums"
                  {...svgTipAttrs(r.noDataBlocks > 0 ? gapTip : tip)}>
                  <tspan className="fill-foreground">{r.pooled === null ? "no data" : pct(r.pooled)}</tspan>
                  {r.noDataBlocks > 0 ? (
                    <>
                      <tspan dx={5} fillOpacity={0.75}>
                        {r.points.length.toLocaleString("en-US")}/{r.blocks.toLocaleString("en-US")}
                      </tspan>
                      <tspan dx={4} fillOpacity={0.55}>
                        ({r.noDataBlocks} gap{r.noDataBlocks === 1 ? "" : "s"})
                      </tspan>
                    </>
                  ) : (
                    <tspan dx={6} fillOpacity={0.7}>{blocksLabel(r.blocks)}</tspan>
                  )}
                </text>
              </g>
            );
          })}
          {active && (
            <circle cx={labelW + active.x} cy={active.y} r={R + 2.5} fill="none" stroke="currentColor" strokeWidth={1.5} className="text-foreground" />
          )}
          <rect
            x={labelW}
            y={TOP}
            width={innerW}
            height={height - TOP}
            fill="transparent"
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            onClick={onClick}
          />
        </svg>
        {active && activeRow && (
          <div
            className="pointer-events-none absolute z-10 rounded-md border border-border bg-card px-2 py-1.5 text-xs shadow-md"
            style={{
              left: Math.min(labelW + active.x + 12, Math.max(0, width - 232)),
              top: Math.min(active.y + 10, Math.max(0, height - 80)),
              width: Math.min(224, Math.max(160, width - 8)),
            }}
          >
            <BlockTip p={active.p} runs={positions?.runs} providerName={activeRow.name} policySplit={view.policySplit} />
          </div>
        )}
      </div>
      <CoverageFooter view={view} coverage={coverage} />
    </div>
  );
}
