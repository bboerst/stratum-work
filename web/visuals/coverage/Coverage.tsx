"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import * as d3 from "d3";
import { useTheme } from "next-themes";
import type { SettingsOf, VisualProps } from "../framework/types";
import { useCoverage } from "../framework/data";
import { poolColor } from "../framework/poolColors";
import { useElementWidth } from "../framework/useElementWidth";
import { VisualMessage } from "../framework/VisualFrame";
import { svgTipAttrs, tipAttrs } from "@/lib/touchTooltip";
import { usePerfGateHandle } from "@/lib/perfReady";
import type { CoverageFeedSummary, CoverageRange } from "@/lib/coverage";
import {
  allFeedsBucketStatus,
  bucketIndexAtX,
  bucketPixelSpan,
  feedBucketStatus,
  formatCoveragePct,
  formatFeedRowSummary,
  formatHeightSpan,
  formatUtcFull,
  formatUtcTick,
  heightAxisTicks,
  notableOutages,
  overlappingGaps,
  sortFeeds,
  timeAxisDomain,
  timeAxisTicks,
  type CoverageAxis,
  type CoverageSort,
} from "./selectors";
import type { coverageSettings } from "./settings";

type Settings = SettingsOf<typeof coverageSettings>;

const TOP_PAD = 22;           // room for top outage callout ticks / site-change markers
const ALL_ROW_H = 30;         // "All feeds" summary bar height
const DIVIDER_H = 14;         // space between "All feeds" and per-feed rows
const FEED_ROW_H = 26;
const FEED_ROW_H_NARROW = 40; // narrow screens: feed label sits above its bar
const BAR_H = 14;
const ALL_BAR_H = 16;
const BOTTOM_PAD = 30;        // X-axis labels
const LABEL_W = 140;
const SUM_W = 168;
const SUM_W_NARROW = 116;
const NARROW = 580;

const ALL_COLOR = "#0ea5e9";
const GAP_COLOR = "#e15759";
const SITE_COLOR = "#f59e0b";

interface HoverTarget {
  /** -1 = "All feeds" top bar; >= 0 = index into sorted `feeds`. */
  rowIndex: number;
  bucketIndex: number;
  x: number;
  y: number;
}

const EMPTY_CAVEAT =
  "Counts non-empty Bitcoin-parent templates (template_set_feeds); a height where a feed sent only empty templates reads as a 1-height gap.";

export default function Coverage({ settings, instanceKey }: VisualProps<typeof coverageSettings>) {
  const s = settings as Settings;
  const range = s.range as CoverageRange;
  const sort = s.sort as CoverageSort;
  const requestedAxis = s.axis as CoverageAxis;

  const { data, loading, error, retry } = useCoverage(range);
  const { ref, width } = useElementWidth<HTMLDivElement>();
  const { resolvedTheme } = useTheme();
  const setPerfReady = usePerfGateHandle("coverage");
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [hover, setHover] = useState<HoverTarget | null>(null);
  // Selected row key: "__all__" for All feeds, or feed name; null when collapsed.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const feeds = useMemo(() => (data ? sortFeeds(data.feeds, sort) : []), [data, sort]);
  const timeDomain = useMemo(() => (data ? timeAxisDomain(data.buckets) : null), [data]);
  const axis: CoverageAxis = requestedAxis === "time" && timeDomain !== null ? "time" : "height";

  const narrow = width > 0 && width < NARROW;
  const labelW = narrow ? 0 : LABEL_W;
  const sumW = narrow ? SUM_W_NARROW : SUM_W;
  const rowH = narrow ? FEED_ROW_H_NARROW : FEED_ROW_H;
  const innerW = Math.max(120, width - labelW - sumW);

  const feedTopY = TOP_PAD + ALL_ROW_H + DIVIDER_H;
  const plotBottomY = feedTopY + feeds.length * rowH;
  const totalHeight = plotBottomY + BOTTOM_PAD;

  const fromHeight = data?.from_height ?? 0;
  const toHeight = data?.to_height ?? 0;

  const xHeight = useMemo(
    () => d3.scaleLinear().domain([fromHeight - 0.5, toHeight + 0.5]).range([0, innerW]),
    [fromHeight, toHeight, innerW],
  );
  const xTime = useMemo(
    () => (timeDomain ? d3.scaleLinear().domain(timeDomain).range([0, innerW]) : null),
    [timeDomain, innerW],
  );

  const hasChart = !loading && !error && data !== null && data.buckets.length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedKey(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (loading) {
      setPerfReady(false);
      return;
    }
    if (!hasChart || !data) {
      setPerfReady(true);
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(innerW * dpr);
    canvas.height = Math.round(plotBottomY * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerW, plotBottomY);

    const fg = getComputedStyle(canvas).color || "#888888";
    const buckets = data.buckets;

    const drawBar = (
      x0: number,
      w: number,
      barY: number,
      barH: number,
      color: string,
      status: ReturnType<typeof allFeedsBucketStatus>,
    ) => {
      if (status.state === "before" || status.state === "after") return;
      if (status.state === "uncounted") {
        ctx.fillStyle = fg;
        ctx.globalAlpha = 0.16;
        ctx.fillRect(x0, barY, w, barH);
        return;
      }
      if (status.state === "full") {
        if (status.uncounted > 0) {
          // Mixed counted/uncounted bucket with 0 counted outages: subtle neutral uncounted cap (never a red gap notch).
          const uncountedH = Math.max(2, Math.min(4, Math.round(barH * 0.25)));
          ctx.fillStyle = fg;
          ctx.globalAlpha = 0.24;
          ctx.fillRect(x0, barY, w, uncountedH);
          ctx.fillStyle = color;
          ctx.globalAlpha = 0.86;
          ctx.fillRect(x0, barY + uncountedH, w, barH - uncountedH);
        } else {
          ctx.fillStyle = color;
          ctx.globalAlpha = 0.86;
          ctx.fillRect(x0, barY, w, barH);
        }
        return;
      }
      if (status.state === "gap") {
        ctx.fillStyle = GAP_COLOR;
        ctx.globalAlpha = 0.34;
        ctx.fillRect(x0, barY, w, barH);
        ctx.globalAlpha = 0.92;
        ctx.fillRect(x0, barY, w, 2);
        ctx.fillRect(x0, barY + barH - 2, w, 2);
        return;
      }
      // Partial bucket: cap covered fill at 72% height so even a 1-height miss leaves a clear visual notch.
      const fillH = Math.max(2, Math.min(barH * 0.72, barH * status.ratio));
      const gapH = Math.max(2, barH - fillH);
      ctx.fillStyle = GAP_COLOR;
      ctx.globalAlpha = 0.42;
      ctx.fillRect(x0, barY, w, gapH);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(x0, barY, w, 2);
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.82;
      ctx.fillRect(x0, barY + gapH, w, barH - gapH);
    };

    // 1. "All feeds" track + buckets
    const allBarY = TOP_PAD + (ALL_ROW_H - ALL_BAR_H) / 2;
    ctx.fillStyle = fg;
    ctx.globalAlpha = 0.08;
    ctx.fillRect(0, allBarY, innerW, ALL_BAR_H);

    for (let bi = 0; bi < buckets.length; bi++) {
      const [x0, x1] = bucketPixelSpan(buckets, bi, axis, xHeight, xTime);
      const w = Math.max(1, x1 - x0);
      drawBar(x0, w, allBarY, ALL_BAR_H, ALL_COLOR, allFeedsBucketStatus(buckets[bi]));
    }

    // 2. Per-feed tracks + buckets (identical encoding for every feed)
    feeds.forEach((f, fi) => {
      const rowTop = feedTopY + fi * rowH;
      const barY = narrow ? rowTop + 18 : rowTop + (rowH - BAR_H) / 2;
      // Subtle baseline track across full width so active span start/end and trailing silence read clearly
      ctx.fillStyle = fg;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(0, barY + BAR_H / 2 - 0.5, innerW, 1);

      const color = poolColor(f.feed);
      for (let bi = 0; bi < buckets.length; bi++) {
        const st = feedBucketStatus(f, buckets[bi], bi, fromHeight);
        if (st.state === "before" || st.state === "after") continue;
        const [x0, x1] = bucketPixelSpan(buckets, bi, axis, xHeight, xTime);
        const w = Math.max(1, x1 - x0);
        drawBar(x0, w, barY, BAR_H, color, st);
      }
    });

    ctx.globalAlpha = 1;
    setPerfReady(true);
  }, [loading, hasChart, data, feeds, axis, xHeight, xTime, width, innerW, plotBottomY, feedTopY, rowH, narrow, fromHeight, resolvedTheme, setPerfReady]);

  // Always mount the measured wrapper so useElementWidth binds on first render.
  if (loading) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>Loading collection coverage…</VisualMessage>
      </div>
    );
  }
  if (error || !data || data.buckets.length === 0) {
    return (
      <div ref={ref} className="w-full">
        <VisualMessage>
          <div className="flex flex-col items-center gap-2 text-center" role={error ? "alert" : undefined}>
            <span>{error ?? "No counted heights available yet."}</span>
            {error && (
              <button
                type="button"
                onClick={retry}
                className="border border-border px-2.5 py-1 text-xs text-foreground hover:bg-muted"
              >
                Retry
              </button>
            )}
          </div>
        </VisualMessage>
      </div>
    );
  }

  const buckets = data.buckets;
  const maxTicks = narrow ? 3 : 6;
  const hTicks = axis === "height" ? heightAxisTicks(fromHeight, toHeight, maxTicks) : [];
  const tTicks = axis === "time" && timeDomain ? timeAxisTicks(timeDomain[0], timeDomain[1], maxTicks) : [];
  const timeSpanS = timeDomain ? timeDomain[1] - timeDomain[0] : 0;
  const outagesMarked = notableOutages(data.all_feeds.outages, 8);
  const descId = `${instanceKey}-desc`;

  const xOfHeight = (h: number, tS: number | null) =>
    axis === "time" && xTime !== null && tS !== null ? xTime(tS) : xHeight(h);

  const hitTest = (e: React.MouseEvent<SVGRectElement>): HoverTarget | null => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    if (px < 0 || px > innerW) return null;
    const bi = bucketIndexAtX(buckets, px, axis, xHeight, xTime);
    if (bi === null) return null;
    if (py >= TOP_PAD && py <= TOP_PAD + ALL_ROW_H) {
      return { rowIndex: -1, bucketIndex: bi, x: px, y: TOP_PAD + ALL_ROW_H / 2 };
    }
    if (py >= feedTopY && py < plotBottomY) {
      const fi = Math.floor((py - feedTopY) / rowH);
      if (fi >= 0 && fi < feeds.length) {
        return { rowIndex: fi, bucketIndex: bi, x: px, y: feedTopY + fi * rowH + rowH / 2 };
      }
    }
    return null;
  };

  const onMove = (e: React.MouseEvent<SVGRectElement>) => setHover(hitTest(e));
  const onClick = (e: React.MouseEvent<SVGRectElement>) => {
    const hit = hitTest(e);
    if (!hit) return;
    const key = hit.rowIndex === -1 ? "__all__" : feeds[hit.rowIndex].feed;
    setSelectedKey((prev) => (prev === key ? null : key));
  };

  const toggleRow = (key: string) => setSelectedKey((prev) => (prev === key ? null : key));
  const selectedFeed: CoverageFeedSummary | null =
    selectedKey && selectedKey !== "__all__" ? feeds.find((f) => f.feed === selectedKey) ?? null : null;
  const showAllDetail = selectedKey === "__all__";

  const hoverBucket = hover ? buckets[hover.bucketIndex] : null;
  const hoverFeed = hover && hover.rowIndex >= 0 ? feeds[hover.rowIndex] : null;
  const hoverStatus =
    hover && hoverBucket
      ? hover.rowIndex === -1
        ? allFeedsBucketStatus(hoverBucket)
        : feedBucketStatus(hoverFeed!, hoverBucket, hover.bucketIndex, fromHeight)
      : null;
  const hoverOverlaps =
    hover && hoverBucket
      ? hover.rowIndex === -1
        ? overlappingGaps(data.all_feeds.outages, hoverBucket.start_height, hoverBucket.end_height)
        : overlappingGaps(hoverFeed!.gaps, hoverBucket.start_height, hoverBucket.end_height)
      : [];

  const uncountedAtTip = Math.max(0, data.tip_height - data.to_height);
  const maxLabelChars = narrow ? 20 : 16;
  const trunc = (name: string) => (name.length > maxLabelChars ? `${name.slice(0, maxLabelChars - 1)}…` : name);

  return (
    <div ref={ref} className="relative w-full">
      {/* Compact legend & notable summary */}
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2.5 w-3 rounded-[2px]" style={{ background: ALL_COLOR, opacity: 0.86 }} />
          covered
        </span>
        <span className="inline-flex items-center gap-1" {...tipAttrs("Bucket contains at least one missing height; the top notch marks the gap.")}>
          <span className="inline-flex h-2.5 w-3 flex-col overflow-hidden rounded-[2px]">
            <span className="h-1 w-full" style={{ background: GAP_COLOR }} />
            <span className="h-1.5 w-full" style={{ background: ALL_COLOR, opacity: 0.82 }} />
          </span>
          partial (has gap)
        </span>
        <span className="inline-flex items-center gap-1">
          <span
            className="inline-block h-2.5 w-3 rounded-[2px] border-y-2"
            style={{ background: "rgba(225, 87, 89, 0.34)", borderColor: GAP_COLOR }}
          />
          gap / outage
        </span>
        {data.all_feeds.uncounted_heights > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-3 rounded-[2px] bg-foreground/20" />
            uncounted ({data.all_feeds.uncounted_heights.toLocaleString("en-US")})
          </span>
        )}
        {data.site_changes.length > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-3 w-0 border-l border-dashed" style={{ borderColor: SITE_COLOR }} />
            collector site added
          </span>
        )}
        <span className="ml-auto tabular-nums">
          {axis === "height" ? "Height axis" : "UTC time axis"}
          {data.bucket_size > 1 ? ` · ${data.bucket_size.toLocaleString("en-US")} heights/bucket` : " · 1 height/bucket"}
        </span>
      </div>

      {/* Main Canvas + SVG timeline */}
      <div className="relative select-none" style={{ height: totalHeight }}>
        <canvas
          ref={canvasRef}
          className="pointer-events-none absolute text-foreground"
          aria-hidden
          style={{ left: labelW, top: 0, width: innerW, height: plotBottomY }}
        />

        <svg
          width={Math.max(width, labelW + innerW + sumW)}
          height={totalHeight}
          role="img"
          aria-labelledby={descId}
          className="absolute left-0 top-0 text-foreground"
        >
          <desc id={descId}>
            Collection coverage across heights {fromHeight.toLocaleString("en-US")} to {toHeight.toLocaleString("en-US")}:
            All feeds covered {formatCoveragePct(data.all_feeds.coverage_pct)} of{" "}
            {data.all_feeds.counted_heights.toLocaleString("en-US")} counted heights
            {data.all_feeds.uncounted_heights > 0
              ? ` (${data.all_feeds.uncounted_heights.toLocaleString("en-US")} not yet counted)`
              : ""}{" "}
            with {data.all_feeds.outage_count} collection-wide outages, across {feeds.length} feeds. Click any row to
            inspect exact gap intervals.
          </desc>

          {/* Vertical gridlines & axis ticks */}
          <g transform={`translate(${labelW},0)`} className="text-muted-foreground">
            {axis === "height"
              ? hTicks.map((h) => {
                  const gx = xHeight(h - 0.5);
                  return (
                    <g key={h}>
                      <line x1={gx} x2={gx} y1={TOP_PAD} y2={plotBottomY} stroke="currentColor" strokeOpacity={0.14} strokeDasharray="2 3" />
                      {gx > 46 && gx < innerW - 46 && (
                        <text x={gx} y={plotBottomY + 16} textAnchor="middle" fontSize={10} fill="currentColor" className="tabular-nums">
                          {h.toLocaleString("en-US")}
                        </text>
                      )}
                    </g>
                  );
                })
              : tTicks.map((t) => {
                  const gx = xTime!(t);
                  return (
                    <g key={t}>
                      <line x1={gx} x2={gx} y1={TOP_PAD} y2={plotBottomY} stroke="currentColor" strokeOpacity={0.14} strokeDasharray="2 3" />
                      {gx > 52 && gx < innerW - 52 && (
                        <text x={gx} y={plotBottomY + 16} textAnchor="middle" fontSize={10} fill="currentColor" className="tabular-nums">
                          {formatUtcTick(t, timeSpanS)}
                        </text>
                      )}
                    </g>
                  );
                })}

            {/* Axis endpoints */}
            <text x={0} y={plotBottomY + 16} textAnchor="start" fontSize={10} fill="currentColor" className="tabular-nums">
              {axis === "height"
                ? fromHeight.toLocaleString("en-US")
                : timeDomain
                  ? formatUtcTick(timeDomain[0], timeSpanS)
                  : ""}
            </text>
            <text x={innerW} y={plotBottomY + 16} textAnchor="end" fontSize={10} fill="currentColor" className="tabular-nums">
              {axis === "height"
                ? toHeight.toLocaleString("en-US")
                : timeDomain
                  ? formatUtcTick(timeDomain[1], timeSpanS)
                  : ""}
            </text>

            {/* Optional data-driven collector site-change markers */}
            {data.site_changes.map((sc) => {
              const mx = xOfHeight(sc.height, sc.time_s);
              if (mx < 0 || mx > innerW) return null;
              return (
                <g key={`${sc.site}-${sc.height}`}>
                  <line
                    x1={mx}
                    x2={mx}
                    y1={TOP_PAD - 6}
                    y2={plotBottomY}
                    stroke={SITE_COLOR}
                    strokeWidth={1.25}
                    strokeDasharray="3 3"
                    strokeOpacity={0.85}
                  />
                  <polygon
                    points={`${mx - 4},${TOP_PAD - 12} ${mx + 4},${TOP_PAD - 12} ${mx},${TOP_PAD - 6}`}
                    fill={SITE_COLOR}
                    {...svgTipAttrs(
                      `Collector site added: ${sc.site} around height ${sc.height.toLocaleString("en-US")} (${formatUtcFull(sc.time_s)})`,
                    )}
                  />
                </g>
              );
            })}

            {/* Notable multi-height collection-wide outage markers above the All feeds bar */}
            {outagesMarked.map((o) => {
              const midH = (o.start_height + o.end_height) / 2;
              const midT =
                o.start_time_s !== null && o.end_time_s !== null
                  ? (o.start_time_s + o.end_time_s) / 2
                  : o.start_time_s;
              const ox = Math.max(4, Math.min(innerW - 4, xOfHeight(midH, midT)));
              const tip = `Collection-wide outage: ${formatHeightSpan(o.start_height, o.end_height)} (${o.missing_heights.toLocaleString("en-US")} heights · ${formatUtcFull(o.start_time_s)} to ${formatUtcFull(o.end_time_s)})`;
              return (
                <g key={`${o.start_height}-${o.end_height}`}>
                  <polygon
                    points={`${ox - 3.5},${TOP_PAD - 9} ${ox + 3.5},${TOP_PAD - 9} ${ox},${TOP_PAD - 3}`}
                    fill={GAP_COLOR}
                    {...svgTipAttrs(tip)}
                  />
                </g>
              );
            })}

            {/* Divider between All feeds and per-feed rows */}
            <line
              x1={-labelW}
              x2={innerW + sumW}
              y1={TOP_PAD + ALL_ROW_H + DIVIDER_H / 2}
              y2={TOP_PAD + ALL_ROW_H + DIVIDER_H / 2}
              stroke="currentColor"
              strokeOpacity={0.2}
            />

            {/* Selected row highlight */}
            {showAllDetail && (
              <rect
                x={-labelW}
                y={TOP_PAD}
                width={labelW + innerW + sumW}
                height={ALL_ROW_H}
                fill="currentColor"
                fillOpacity={0.05}
                pointerEvents="none"
              />
            )}
            {selectedFeed && (
              <rect
                x={-labelW}
                y={feedTopY + feeds.indexOf(selectedFeed) * rowH}
                width={labelW + innerW + sumW}
                height={rowH}
                fill="currentColor"
                fillOpacity={0.05}
                pointerEvents="none"
              />
            )}

            {/* Hover crosshair */}
            {hover && (
              <line
                x1={hover.x}
                x2={hover.x}
                y1={TOP_PAD}
                y2={plotBottomY}
                stroke="currentColor"
                strokeOpacity={0.45}
                strokeWidth={1}
                pointerEvents="none"
              />
            )}

            {/* Interactive hit overlay for the bars */}
            <rect
              x={0}
              y={TOP_PAD}
              width={innerW}
              height={plotBottomY - TOP_PAD}
              fill="transparent"
              style={{ cursor: "pointer" }}
              onMouseMove={onMove}
              onMouseLeave={() => setHover(null)}
              onClick={onClick}
            />
          </g>

          {/* Left labels & right summaries — "All feeds" row */}
          <g onClick={() => toggleRow("__all__")} style={{ cursor: "pointer" }}>
            {!narrow ? (
              <text
                x={labelW - 10}
                y={TOP_PAD + ALL_ROW_H / 2}
                dy="0.35em"
                textAnchor="end"
                fontSize={12}
                fontWeight={600}
                fill="currentColor"
              >
                All feeds
              </text>
            ) : (
              <text x={0} y={TOP_PAD - 5} fontSize={11} fontWeight={600} fill="currentColor">
                All feeds
              </text>
            )}
            <text
              x={labelW + innerW + 8}
              y={TOP_PAD + ALL_ROW_H / 2}
              dy="0.35em"
              fontSize={11}
              fontWeight={600}
              fill="currentColor"
              className="tabular-nums"
            >
              {formatCoveragePct(data.all_feeds.coverage_pct)}
              {data.all_feeds.outage_count > 0
                ? ` · ${data.all_feeds.outage_count} ${data.all_feeds.outage_count === 1 ? "outage" : "outages"}`
                : " · no outages"}
            </text>
          </g>

          {/* Left labels & right summaries — per-feed rows */}
          {feeds.map((f, fi) => {
            const rowTop = feedTopY + fi * rowH;
            const cy = narrow ? rowTop + 18 + BAR_H / 2 : rowTop + rowH / 2;
            const color = poolColor(f.feed);
            const summaryText = formatFeedRowSummary(f, narrow);
            const labelTip =
              f.covered_heights === 0
                ? `${f.feed}: silent across this window (last seen at height ${f.global_last_height.toLocaleString("en-US")}, ${f.trailing_silent_heights.toLocaleString("en-US")} counted heights without non-empty templates). Click for details.`
                : `${f.feed}: ${f.covered_heights.toLocaleString("en-US")} of ${f.total_heights_in_span.toLocaleString("en-US")} counted heights (${formatCoveragePct(f.coverage_pct)}), first ${f.first_height!.toLocaleString("en-US")}, last ${f.last_height!.toLocaleString("en-US")}, ${f.gap_count} gaps (longest ${f.longest_gap_heights.toLocaleString("en-US")} heights)${f.trailing_silent_heights > 0 ? `, silent last ${f.trailing_silent_heights.toLocaleString("en-US")} heights` : ""}. Click for gap list.`;
            return (
              <g key={f.feed} onClick={() => toggleRow(f.feed)} style={{ cursor: "pointer" }}>
                {!narrow ? (
                  <>
                    <circle cx={labelW - 14} cy={cy} r={3.5} fill={color} fillOpacity={f.covered_heights === 0 ? 0.4 : 1} />
                    <text
                      x={labelW - 22}
                      y={cy}
                      dy="0.35em"
                      textAnchor="end"
                      fontSize={12}
                      fill="currentColor"
                      opacity={f.covered_heights === 0 ? 0.65 : 1}
                      {...svgTipAttrs(labelTip)}
                    >
                      {trunc(f.feed)}
                    </text>
                  </>
                ) : (
                  <>
                    <circle cx={4} cy={rowTop + 8} r={3} fill={color} fillOpacity={f.covered_heights === 0 ? 0.4 : 1} />
                    <text x={11} y={rowTop + 11} fontSize={11} fill="currentColor" opacity={f.covered_heights === 0 ? 0.65 : 1}>
                      {trunc(f.feed)}
                    </text>
                  </>
                )}
                <text
                  x={labelW + innerW + 8}
                  y={cy}
                  dy="0.35em"
                  fontSize={11}
                  fill="currentColor"
                  opacity={f.covered_heights === 0 ? 0.65 : 0.82}
                  className="tabular-nums"
                >
                  {summaryText}
                </text>
              </g>
            );
          })}
        </svg>

        {/* Floating hover tooltip */}
        {hover && hoverBucket && hoverStatus && (
          <div
            className="pointer-events-none absolute z-10 rounded-md border border-border bg-card px-2.5 py-2 text-xs shadow-md"
            style={{
              left: Math.min(labelW + hover.x + 12, Math.max(4, width - 264)),
              top: Math.max(4, Math.min(hover.y - 44, totalHeight - 130)),
              width: Math.min(256, Math.max(180, width - 8)),
            }}
          >
            <div className="font-medium">
              {hover.rowIndex === -1 ? "All feeds" : hoverFeed!.feed}
            </div>
            <div className="text-muted-foreground tabular-nums">
              Height {formatHeightSpan(hoverBucket.start_height, hoverBucket.end_height)}
            </div>
            {hoverBucket.start_time_s !== null && (
              <div className="text-muted-foreground tabular-nums">
                {hoverBucket.start_height === hoverBucket.end_height
                  ? formatUtcFull(hoverBucket.start_time_s)
                  : `${formatUtcFull(hoverBucket.start_time_s)} – ${formatUtcFull(hoverBucket.end_time_s)}`}
              </div>
            )}
            <div className="mt-1 tabular-nums">
              {hoverStatus.state === "before" ? (
                <span className="text-muted-foreground">
                  Before this feed&apos;s first collected height ({hoverFeed!.first_height!.toLocaleString("en-US")})
                </span>
              ) : hoverStatus.state === "after" ? (
                <span className="text-muted-foreground">
                  {hoverFeed!.last_height === null
                    ? `No non-empty templates in this window (last seen at height ${hoverFeed!.global_last_height.toLocaleString("en-US")}; silent for ${hoverFeed!.trailing_silent_heights.toLocaleString("en-US")} counted heights)`
                    : `No non-empty templates after height ${hoverFeed!.last_height.toLocaleString("en-US")} (${hoverFeed!.trailing_silent_heights.toLocaleString("en-US")} silent heights to window end)`}
                </span>
              ) : hoverStatus.state === "uncounted" ? (
                <span className="text-muted-foreground">
                  {hoverStatus.uncounted.toLocaleString("en-US")}{" "}
                  {hoverStatus.uncounted === 1 ? "height" : "heights"} not yet counted
                </span>
              ) : (
                <>
                  Covered {hoverStatus.covered.toLocaleString("en-US")} / {hoverStatus.expected.toLocaleString("en-US")} counted heights
                  {hoverStatus.missing > 0 && (
                    <span className="ml-1 font-medium" style={{ color: GAP_COLOR }}>
                      ({hoverStatus.missing.toLocaleString("en-US")} missing)
                    </span>
                  )}
                  {hoverStatus.uncounted > 0 && (
                    <div className="text-muted-foreground">
                      {hoverStatus.uncounted.toLocaleString("en-US")}{" "}
                      {hoverStatus.uncounted === 1 ? "height" : "heights"} not yet counted
                    </div>
                  )}
                </>
              )}
            </div>
            {hoverStatus.state !== "before" && hoverStatus.state !== "after" && hoverStatus.state !== "uncounted" && (
              <div className="text-muted-foreground tabular-nums">
                {(hover.rowIndex === -1
                  ? hoverBucket.templates
                  : hoverFeed!.bucket_templates[hover.bucketIndex] ?? 0
                ).toLocaleString("en-US")}{" "}
                non-empty templates
              </div>
            )}
            {hoverOverlaps.length > 0 && (
              <div className="mt-1 border-t border-border/60 pt-1 space-y-0.5 tabular-nums">
                {hoverOverlaps.slice(0, 3).map((g) => {
                  const isUncounted = "all_uncounted" in g && g.all_uncounted;
                  return (
                    <div key={`${g.start_height}-${g.end_height}-${isUncounted ? "u" : "g"}`}>
                      <span
                        className={isUncounted ? "text-muted-foreground font-medium" : "font-medium"}
                        style={isUncounted ? undefined : { color: GAP_COLOR }}
                      >
                        {isUncounted ? "Uncounted" : hover.rowIndex === -1 ? "Outage" : "Gap"}{" "}
                        {formatHeightSpan(g.start_height, g.end_height)}
                      </span>{" "}
                      ({g.missing_heights.toLocaleString("en-US")}h)
                    </div>
                  );
                })}
                {hoverOverlaps.length > 3 && (
                  <div className="text-muted-foreground">+{hoverOverlaps.length - 3} more intervals in this bucket</div>
                )}
              </div>
            )}
            {hover.rowIndex >= 0 && hoverStatus.missing > 0 && (
              <div className="mt-1 text-[11px] text-muted-foreground">
                Non-empty Bitcoin-parent templates only; empty-only heights read as 1-height gaps.
              </div>
            )}
          </div>
        )}
      </div>

      {/* Click-to-inspect detail panel for selected feed or All feeds */}
      {(showAllDetail || selectedFeed) && (
        <div className="mt-3 rounded-md border border-border bg-muted/20 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold text-sm flex items-center gap-2">
              {selectedFeed ? (
                <>
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: poolColor(selectedFeed.feed) }} />
                  {selectedFeed.feed}
                </>
              ) : (
                "All feeds (collection-wide outages)"
              )}
            </div>
            <button
              type="button"
              onClick={() => setSelectedKey(null)}
              className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
            >
              Close
            </button>
          </div>

          {selectedFeed ? (
            <>
              <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3 lg:grid-cols-6 tabular-nums">
                <div>
                  <dt className="text-muted-foreground">First height</dt>
                  <dd className="font-medium">
                    {selectedFeed.first_height !== null ? (
                      <Link href={`/height/${selectedFeed.first_height}`} className="underline underline-offset-2 hover:text-foreground">
                        {selectedFeed.first_height.toLocaleString("en-US")}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">none in window</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Last height</dt>
                  <dd className="font-medium">
                    {selectedFeed.last_height !== null ? (
                      <Link href={`/height/${selectedFeed.last_height}`} className="underline underline-offset-2 hover:text-foreground">
                        {selectedFeed.last_height.toLocaleString("en-US")}
                      </Link>
                    ) : (
                      <Link href={`/height/${selectedFeed.global_last_height}`} className="underline underline-offset-2 hover:text-foreground">
                        {selectedFeed.global_last_height.toLocaleString("en-US")} (prior)
                      </Link>
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Covered / span</dt>
                  <dd className="font-medium">
                    {selectedFeed.covered_heights === 0
                      ? "0 (silent all window)"
                      : `${selectedFeed.covered_heights.toLocaleString("en-US")} / ${selectedFeed.total_heights_in_span.toLocaleString("en-US")} (${formatCoveragePct(selectedFeed.coverage_pct)})`}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Gaps in span</dt>
                  <dd className="font-medium">{selectedFeed.gap_count.toLocaleString("en-US")}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Longest gap</dt>
                  <dd className="font-medium">
                    {selectedFeed.longest_gap_heights > 0
                      ? `${selectedFeed.longest_gap_heights.toLocaleString("en-US")} heights`
                      : "none"}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Trailing silence</dt>
                  <dd className="font-medium">
                    {selectedFeed.trailing_silent_heights > 0
                      ? `${selectedFeed.trailing_silent_heights.toLocaleString("en-US")} heights`
                      : "active at end"}
                  </dd>
                </div>
              </dl>

              {selectedFeed.gaps.length > 0 ? (
                <div className="mt-2 max-h-48 overflow-y-auto">
                  {selectedFeed.gap_count > selectedFeed.gaps.length && (
                    <p className="mb-1 text-muted-foreground">
                      Showing {selectedFeed.gaps.length} largest of {selectedFeed.gap_count.toLocaleString("en-US")} gaps.
                    </p>
                  )}
                  <table className="w-full text-left tabular-nums">
                    <thead>
                      <tr className="border-b border-border text-muted-foreground">
                        <th className="py-1 pr-3 font-normal">Heights</th>
                        <th className="py-1 pr-3 font-normal">Missing</th>
                        <th className="py-1 pr-3 font-normal">Start (UTC)</th>
                        <th className="py-1 font-normal">End (UTC)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedFeed.gaps.map((g) => (
                        <tr key={`${g.start_height}-${g.end_height}`} className="border-b border-border/40">
                          <td className="py-1 pr-3">
                            <Link href={`/height/${g.start_height}`} className="underline underline-offset-2 hover:text-foreground">
                              {formatHeightSpan(g.start_height, g.end_height)}
                            </Link>
                          </td>
                          <td className="py-1 pr-3">{g.missing_heights.toLocaleString("en-US")}</td>
                          <td className="py-1 pr-3 text-muted-foreground">{formatUtcFull(g.start_time_s)}</td>
                          <td className="py-1 text-muted-foreground">{formatUtcFull(g.end_time_s)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-2 text-muted-foreground">
                  {selectedFeed.first_height === null
                    ? "Silent across the entire selected window (no non-empty templates recorded)."
                    : "No missing heights inside this feed's active span."}
                </p>
              )}
              <p className="mt-2 text-[11px] text-muted-foreground">{EMPTY_CAVEAT}</p>
            </>
          ) : (
            <>
              <p className="mt-1 text-muted-foreground tabular-nums">
                {data.all_feeds.covered_heights.toLocaleString("en-US")} of {data.all_feeds.counted_heights.toLocaleString("en-US")}{" "}
                counted heights had at least one non-empty template ({formatCoveragePct(data.all_feeds.coverage_pct)})
                {data.all_feeds.uncounted_heights > 0
                  ? `, ${data.all_feeds.uncounted_heights.toLocaleString("en-US")} not yet counted`
                  : ""}
                ; {data.all_feeds.outage_count.toLocaleString("en-US")}{" "}
                {data.all_feeds.outage_count === 1 ? "outage" : "outages"}
                {data.all_feeds.longest_outage_heights > 0
                  ? ` (longest ${data.all_feeds.longest_outage_heights.toLocaleString("en-US")} heights)`
                  : ""}
                .
              </p>
              {data.all_feeds.outages.length > 0 ? (
                <div className="mt-2 max-h-48 overflow-y-auto">
                  {data.all_feeds.outage_run_count > data.all_feeds.outages.length && (
                    <p className="mb-1 text-muted-foreground">
                      Showing {data.all_feeds.outages.length} of{" "}
                      {data.all_feeds.outage_run_count.toLocaleString("en-US")} intervals (largest outages first).
                    </p>
                  )}
                  <table className="w-full text-left tabular-nums">
                    <thead>
                      <tr className="border-b border-border text-muted-foreground">
                        <th className="py-1 pr-3 font-normal">Heights</th>
                        <th className="py-1 pr-3 font-normal">Missing</th>
                        <th className="py-1 pr-3 font-normal">Kind</th>
                        <th className="py-1 pr-3 font-normal">Start (UTC)</th>
                        <th className="py-1 font-normal">End (UTC)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.all_feeds.outages.map((o) => (
                        <tr key={`${o.start_height}-${o.end_height}`} className="border-b border-border/40">
                          <td className="py-1 pr-3">
                            <Link href={`/height/${o.start_height}`} className="underline underline-offset-2 hover:text-foreground">
                              {formatHeightSpan(o.start_height, o.end_height)}
                            </Link>
                          </td>
                          <td className="py-1 pr-3">{o.missing_heights.toLocaleString("en-US")}</td>
                          <td className="py-1 pr-3 text-muted-foreground">
                            {o.all_uncounted ? "not yet counted" : "zero non-empty templates"}
                          </td>
                          <td className="py-1 pr-3 text-muted-foreground">{formatUtcFull(o.start_time_s)}</td>
                          <td className="py-1 text-muted-foreground">{formatUtcFull(o.end_time_s)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-2 text-muted-foreground">No collection-wide outages in this range.</p>
              )}
            </>
          )}
        </div>
      )}

      {/* Coverage footer (matching Fee revenue, Connections, and Unseen transactions) */}
      <p
        className="mt-2 text-xs text-muted-foreground tabular-nums"
        {...tipAttrs(
          `${EMPTY_CAVEAT} Closed heights are counted once their 2-hour receive window closes.` +
            (data.requested_from < data.record_from
              ? ` Counted history starts at height ${data.record_from.toLocaleString("en-US")}.`
              : ""),
        )}
      >
        Heights {fromHeight.toLocaleString("en-US")}–{toHeight.toLocaleString("en-US")}: {feeds.length}{" "}
        {feeds.length === 1 ? "feed" : "feeds"}
        {(() => {
          const silentCount = feeds.filter((f) => f.covered_heights === 0).length;
          return silentCount > 0 ? ` (${silentCount} silent across window)` : "";
        })()}
        {data.all_feeds.uncounted_heights > 0
          ? `, ${data.all_feeds.uncounted_heights.toLocaleString("en-US")} uncounted heights`
          : ""}
        {uncountedAtTip > 0
          ? ` · ${uncountedAtTip.toLocaleString("en-US")} recent ${uncountedAtTip === 1 ? "height" : "heights"} below tip still inside receive window`
          : ""}
        . Click any row for exact gaps.
      </p>
    </div>
  );
}
