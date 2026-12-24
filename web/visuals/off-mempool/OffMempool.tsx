"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import * as d3 from "d3";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useOffMempool, type OffMempoolView } from "../framework/data";
import { useElementWidth } from "../framework/useElementWidth";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGateHandle } from "@/lib/perfReady";
import { NO_DATA_LABEL, epochTicks, nearestPoint, offMempoolLayout, type OffPoint } from "./selectors";
import type { offMempoolSettings } from "./settings";
import ByProvider from "./ByProvider";
import { BlockTip, COMBINED_CAVEAT_TIP, CoverageFooter, useDwellPositions, viewEmpty } from "./shared";

type Settings = SettingsOf<typeof offMempoolSettings>;

const HEIGHT = 320;
const M = { top: 10, right: 12, bottom: 34, left: 44 };
const STRIP = 5;          // the no-data strip under the plot
const R = 2.5;            // dot radius
const NARROW = 520;

interface ActiveHeightDot {
  p: OffPoint;
  x: number;
  y: number;
}

/** One data read; by template provider (default) or by block height. */
export default function OffMempool({ settings, instanceKey }: VisualProps<typeof offMempoolSettings>) {
  const s = settings as Settings;
  const view = useOffMempool(s.range);
  return s.view === "height" ? <ByHeight view={view} instanceKey={instanceKey} /> : <ByProvider view={view} instanceKey={instanceKey} />;
}

/**
 * One dot per measured block at its off-mempool share, on a block-height axis with difficulty epochs; blocks with no
 * data as grey marks on a strip below (never 0%). Dots on a canvas (tens of thousands over 26 epochs), axes in SVG.
 * Hover or tap any dot for miner, counts, date, and off-mempool transaction positions.
 */
function ByHeight({ view, instanceKey }: { view: OffMempoolView; instanceKey: string }) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const setPerfReady = usePerfGateHandle("off-mempool");
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<ActiveHeightDot | null>(null);
  const [pinned, setPinned] = useState<ActiveHeightDot | null>(null);
  const active = pinned ?? hover;
  const positions = useDwellPositions(active?.p ?? null);

  const layout = useMemo(() => offMempoolLayout(view.rows), [view.rows]);
  const narrow = width < NARROW;
  const left = narrow ? 36 : M.left;
  const innerW = Math.max(180, width - left - M.right);
  const innerH = HEIGHT - M.top - M.bottom - STRIP - 4;
  // the axis starts where the range does, or where the record does if later: no blocks before it have data
  const from = Math.max(view.fromHeight ?? 0, view.recordFrom ?? 0);
  const to = view.tipHeight ?? from;
  const x = useMemo(() => d3.scaleLinear().domain([from - 0.5, to + 0.5]).range([0, innerW]), [from, to, innerW]);
  const y = useMemo(() => d3.scaleLinear().domain([0, 1]).range([innerH, 0]), [innerH]);

  const hasChart = !view.loading && !view.error && view.recordFrom !== null;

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
    c.height = Math.round(innerH * dpr);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerW, innerH);
    ctx.fillStyle = getComputedStyle(c).color;
    ctx.globalAlpha = 0.75;
    ctx.beginPath();
    for (const p of layout.points) {
      const cx = x(p.height);
      const cy = y(p.share);
      ctx.moveTo(cx + R, cy);
      ctx.arc(cx, cy, R, 0, 2 * Math.PI);
    }
    ctx.fill();
    setPerfReady(true);
  }, [view.loading, hasChart, layout.points, x, y, width, innerW, innerH, setPerfReady]);

  // the measured wrapper is always mounted, so its width is known when the data arrives
  const empty = viewEmpty(view);
  if (empty !== null) return <div ref={ref} className="w-full">{empty}</div>;

  const ticks = epochTicks(from, to);
  const stripY = innerH + 4;
  const recordStarts = view.fromHeight !== null && view.recordFrom !== null && view.recordFrom > view.fromHeight;
  const activeRow = active ? layout.byHeight.get(active.p.height) : undefined;
  const descId = `${instanceKey}-desc`;

  const hitTest = (e: React.MouseEvent<SVGRectElement>, radius: number): ActiveHeightDot | null => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    const p = nearestPoint(layout.points, x, y, px, py, radius);
    return p ? { p, x: x(p.height), y: y(p.share) } : null;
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

  return (
    <div ref={ref} className="relative w-full">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-sky-500 align-middle" />measured block</span>
        <span>
          <span className="mr-1 inline-block h-1.5 w-3 rounded-sm bg-muted-foreground/45 align-middle" />
          no data{layout.coverage.noData > 0 ? ` (${layout.coverage.noData.toLocaleString("en-US")})` : ""}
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
      <div className="relative" style={{ height: HEIGHT }}>
        <canvas
          ref={canvas}
          className="absolute text-sky-500"
          aria-hidden
          style={{ left, top: M.top, width: innerW, height: innerH }}
        />
        <svg width={innerW + left + M.right} height={HEIGHT} role="img" aria-labelledby={descId} className="absolute left-0 top-0">
          <desc id={descId}>
            Off-mempool share of each block from height {from} to {to} (combined total including below-default-relay-policy transactions):{" "}
            {layout.points.length} measured blocks, {layout.coverage.noData} with no data.
          </desc>
          <g transform={`translate(${left},${M.top})`} className="text-muted-foreground">
            {(narrow ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((v) => (
              <g key={v}>
                <line x1={0} x2={innerW} y1={y(v)} y2={y(v)} stroke="currentColor" strokeOpacity={0.15} />
                <text x={-6} y={y(v) + 4} textAnchor="end" fontSize={11} fill="currentColor" className="tabular-nums">
                  {v * 100}%
                </text>
              </g>
            ))}
            {ticks.map((h) => (
              <g key={h}>
                <line x1={x(h - 0.5)} x2={x(h - 0.5)} y1={0} y2={stripY + STRIP} stroke="currentColor" strokeOpacity={0.25} strokeDasharray="2 3" />
                {x(h) > 64 && x(h) < innerW - 64 && (
                  <text x={x(h - 0.5) + 3} y={stripY + STRIP + 16} fontSize={11} fill="currentColor" className="tabular-nums">
                    {h.toLocaleString("en-US")}
                  </text>
                )}
              </g>
            ))}
            <text x={0} y={stripY + STRIP + 16} fontSize={11} fill="currentColor" className="tabular-nums">
              {from.toLocaleString("en-US")}
            </text>
            <text x={innerW} y={stripY + STRIP + 16} fontSize={11} fill="currentColor" textAnchor="end" className="tabular-nums">
              {to.toLocaleString("en-US")}
            </text>
            {layout.noData.map((n) => {
              const span = n.from === n.to ? n.from.toLocaleString("en-US") : `${n.from.toLocaleString("en-US")}–${n.to.toLocaleString("en-US")}`;
              const label = `${span}: ${NO_DATA_LABEL[n.state] ?? "no data"}`;
              return (
                <rect
                  key={n.from}
                  x={x(n.from - 0.5)}
                  y={stripY}
                  width={Math.max(2.5, x(n.to + 0.5) - x(n.from - 0.5))}
                  height={STRIP}
                  rx={1}
                  fill="currentColor"
                  fillOpacity={0.45}
                  {...svgTipAttrs(label)}
                />
              );
            })}
            {active && (
              <circle cx={active.x} cy={active.y} r={R + 2.5} fill="none" stroke="currentColor" strokeWidth={1.5} className="text-foreground" />
            )}
            <rect
              x={0}
              y={0}
              width={innerW}
              height={innerH}
              fill="transparent"
              onMouseMove={onMove}
              onMouseLeave={() => setHover(null)}
              onClick={onClick}
            />
          </g>
        </svg>
        {active && activeRow && (
          <div
            className="pointer-events-none absolute z-10 rounded-md border border-border bg-card px-2 py-1.5 text-xs shadow-md"
            style={{
              left: Math.min(left + active.x + 12, Math.max(0, width - 232)),
              top: Math.max(0, M.top + active.y - 68),
              width: Math.min(224, Math.max(160, width - 8)),
            }}
          >
            <BlockTip p={active.p} runs={positions?.runs} policySplit={view.policySplit} />
          </div>
        )}
      </div>
      <CoverageFooter view={view} coverage={layout.coverage} />
    </div>
  );
}
